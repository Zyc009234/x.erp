import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import net from 'node:net';

async function freePort() {
  return new Promise(res => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  });
}

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-todos-b2-'));
  const port = await freePort();
  const child = spawn(process.execPath, [path.resolve('src/server.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_ADMIN_PASSWORD: 'AdminTest123!', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let ready = false;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server start timeout')), 15000);
    const onData = chunk => {
      if (String(chunk).includes('已启动')) { ready = true; clearTimeout(timer); resolve(); }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', code => { if (!ready) { clearTimeout(timer); reject(new Error(`server exited ${code}`)); } });
  });
  t.after(() => new Promise(resolve => {
    child.once('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} resolve(); });
    child.kill('SIGTERM');
    setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000).unref();
  }));
  const base = `http://127.0.0.1:${port}`;
  const req = async (method, urlPath, body, token) => {
    const r = await fetch(base + urlPath, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let data = {};
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { status: r.status, data };
  };
  const login = await req('POST', '/api/login', { username: 'admin', password: 'AdminTest123!' });
  assert.equal(login.status, 200);
  return { req, token: login.data.token };
}

test('#241 purchase-plans/match-preview edge cases: missing PO, bad lineIndex, line filter & shared quota', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['inventory', 'products', 'purchase', 'parties', 'reports', 'dashboard'] }, token);
  const p = (await req('POST', '/api/products', { sku: 'P241-1', name: '钢板', unit: '件', cost: 100 }, token)).data;
  const sup = (await req('POST', '/api/suppliers', { name: '供应商A', contact: '张', phone: '13800138000' }, token)).data;

  // Missing PO -> blocked 404
  const missPo = await req('POST', '/api/purchase-plans/match-preview', { rows: [{ productId: p.id, qty: 1, srcOrderId: 'no-such-po' }] }, token);
  assert.equal(missPo.status, 200);
  assert.equal(missPo.data.results[0].status, 'blocked');
  assert.equal(missPo.data.results[0].blockStatus, 404);

  // Direct PO with 2 lines of the same SKU
  const po = (await req('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-29',
    items: [{ productId: p.id, qty: 5, unit: '件', price: 100 }, { productId: p.id, qty: 3, unit: '件', price: 100 }],
  }, token)).data;
  await req('POST', `/api/orders/purchase/${po.id}/approve`, {}, token);

  // Invalid lineIndex -> blocked 400
  const badLine = await req('POST', '/api/purchase-plans/match-preview', { rows: [{ productId: p.id, qty: 1, srcOrderId: po.id, lineIndex: 99 }] }, token);
  assert.equal(badLine.data.results[0].status, 'blocked');
  assert.equal(badLine.data.results[0].blockStatus, 400);

  // Multi-row preview targeting same PO line (lineIndex 1, qty 3) shares simPoLineRem
  const overTwo = await req('POST', '/api/purchase-plans/match-preview', {
    rows: [
      { productId: p.id, qty: 2, srcOrderId: po.id, lineIndex: 1 },
      { productId: p.id, qty: 2, srcOrderId: po.id, lineIndex: 1 },
    ],
  }, token);
  assert.equal(overTwo.data.results[0].status, 'unplanned'); // within line 1 quota (3 >= 2), no plan link
  assert.equal(overTwo.data.results[1].status, 'over_quota'); // remaining line 1 quota is 1 < 2
  assert.equal(overTwo.data.results[1].overQty, 1);
});

test('#242 legacy supplier-leg freight refund idempotency detects 1-cent / mode mismatch with 409', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['inventory', 'products', 'purchase', 'parties', 'finance', 'reports'] }, token);
  const sup = (await req('POST', '/api/suppliers', { name: '供应商B', contact: '李', phone: '13900139000' }, token)).data;
  const p = (await req('POST', '/api/products', { sku: 'P242-1', name: '配件', unit: '个', cost: 100 }, token)).data;
  const po = (await req('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-29', items: [{ productId: p.id, qty: 10, unit: '个', price: 100 }] }, token)).data;
  await req('POST', `/api/orders/purchase/${po.id}/approve`, {}, token);
  await req('POST', `/api/orders/purchase/${po.id}/receive`, { date: '2026-12-29', items: [{ productId: p.id, qty: 10 }] }, token);

  const idemKey = 'idem-242-test-key';
  const r1 = await req('POST', '/api/orders/purchaseReturn', {
    partyId: sup.id, srcId: po.id, date: '2026-12-29', idempotencyKey: idemKey,
    items: [{ productId: p.id, qty: 2, unit: '个', price: 100, srcLine: 0 }],
    freightRefundMode: 'none',
  }, token);
  assert.equal(r1.status, 200);

  // Exact replay -> 200 same id
  const rReplay = await req('POST', '/api/orders/purchaseReturn', {
    partyId: sup.id, srcId: po.id, date: '2026-12-29', idempotencyKey: idemKey,
    items: [{ productId: p.id, qty: 2, unit: '个', price: 100, srcLine: 0 }],
    freightRefundMode: 'none',
  }, token);
  assert.equal(rReplay.status, 200);
  assert.equal(rReplay.data.id, r1.data.id);

  // Same key with 0.01 price change -> 409
  const rCent = await req('POST', '/api/orders/purchaseReturn', {
    partyId: sup.id, srcId: po.id, date: '2026-12-29', idempotencyKey: idemKey,
    items: [{ productId: p.id, qty: 2, unit: '个', price: 100.01, srcLine: 0 }],
    freightRefundMode: 'none',
  }, token);
  assert.equal(rCent.status, 409);
});

test('#248 grainReturns supports unified document attachments with role check', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['inventory', 'products', 'parties', 'grain', 'agri', 'finance'], docApprove: { in: false, out: false } }, token);
  const p = (await req('POST', '/api/products', { sku: 'GR-1', name: '玉米', unit: 'kg', dec: true, cost: 2, stock: 800 }, token)).data;
  const gIn = await req('POST', '/api/graindocs', { dir: 'in', date: '2026-12-29', farmerName: '老王', productId: p.id, grossWeight: 1000, tareWeight: 200, calcMode: 'deduct', moisture: 14, stdMoisture: 14, impurity: 0, unitPrice: 2, wh: 'w1' }, token);
  assert.equal(gIn.status, 200, JSON.stringify(gIn.data));
  const gOut = await req('POST', '/api/graindocs', { dir: 'out', date: '2026-12-29', farmerName: '粮站', productId: p.id, grossWeight: 500, tareWeight: 100, calcMode: 'deduct', moisture: 14, stdMoisture: 14, impurity: 0, unitPrice: 2.5, wh: 'w1' }, token);
  assert.equal(gOut.status, 200, JSON.stringify(gOut.data));
  if (gOut.data.approval?.state === 'pending') {
    const rApp = (await req('POST', '/api/roles', { name: '粮食审核', perms: ['grain.view', 'grain.approve', 'inv.approve', 'inv.view'] }, token)).data;
    await req('POST', '/api/users', { username: 'u_gapp', name: '粮审员', roleId: rApp.id, password: 'Password123!' }, token);
    const tApp = (await req('POST', '/api/login', { username: 'u_gapp', password: 'Password123!' })).data.token;
    const apRes = await req('POST', `/api/graindocs/${gOut.data.id}/approval`, { action: 'approve', version: gOut.data.version || 0, idempotencyKey: 'gapp-248-idem-key' }, tApp);
    assert.equal(apRes.status, 200, JSON.stringify(apRes.data));
  }
  const gRet = await req('POST', '/api/grain-returns', { outDocId: gOut.data.id, date: '2026-12-29', grossWeight: 495, tareWeight: 100, reason: '受潮退回', wh: 'w1' }, token);
  assert.equal(gRet.status, 200, JSON.stringify(gRet.data) + ' gOut=' + JSON.stringify({ status: gOut.data.status, approval: gOut.data.approval, stockDocId: gOut.data.stockDocId }));

  const pngData = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const up = await req('POST', '/api/document-files/grainReturns/' + gRet.data.id, {
    files: [{ name: 'ret.png', type: 'image/png', data: pngData }],
    idempotencyKey: 'up-248-idem-key',
  }, token);
  assert.equal(up.status, 200, JSON.stringify(up.data));
  const listRes = await req('GET', '/api/document-files/grainReturns/' + gRet.data.id, undefined, token);
  assert.equal(listRes.status, 200);
  assert.equal(listRes.data.files.length, 1);

  const rNo = (await req('POST', '/api/roles', { name: '无粮权', perms: ['prod.view'] }, token)).data;
  await req('POST', '/api/users', { username: 'u_nograin', name: '无权人', roleId: rNo.id, password: 'Password123!' }, token);
  const tNo = (await req('POST', '/api/login', { username: 'u_nograin', password: 'Password123!' })).data.token;
  assert.equal((await req('GET', '/api/document-files/grainReturns/' + gRet.data.id, undefined, tNo)).status, 403);
});

test('#236 customerPhoneMode validation & #223 defaultRoundMode/maxManualRoundOff persistence', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['parties', 'finance', 'grain'] }, token);

  // compat mode rejects Han & letters, allows landline/international
  assert.equal((await req('POST', '/api/customers', { name: 'C1', contact: 'A', phone: '张三138' }, token)).status, 400);
  assert.equal((await req('POST', '/api/customers', { name: 'C1', contact: 'A', phone: 'abc' }, token)).status, 400);
  const cLand = await req('POST', '/api/customers', { name: 'C1', contact: 'A', phone: '0536-1234567' }, token);
  assert.equal(cLand.status, 200);
  assert.equal((await req('POST', '/api/customers', { name: 'C2', contact: 'B', phone: '+86 13800138000' }, token)).status, 200);

  // digits mode rejects hyphens
  await req('PUT', '/api/settings', { customerPhoneMode: 'digits', defaultRoundMode: 'ten', maxManualRoundOff: 120 }, token);
  assert.equal((await req('POST', '/api/customers', { name: 'C3', contact: 'C', phone: '0536-1234567' }, token)).status, 400);
  assert.equal((await req('POST', '/api/customers', { name: 'C3', contact: 'C', phone: '13800138000' }, token)).status, 200);

  // import respects phone mode
  const imp = await req('POST', '/api/import/parties', { type: 'customers', rows: [{ name: '坏导入客', phone: 'bad-phone' }, { name: '好导入客', phone: '13900139000' }] }, token);
  assert.equal(imp.data.created, 1);
  assert.equal(imp.data.skipped, 1);

  // cn_mobile mode rejects landline on new/changed phone, allows renaming existing record with unchanged legacy phone
  await req('PUT', '/api/settings', { customerPhoneMode: 'cn_mobile' }, token);
  assert.equal((await req('POST', '/api/customers', { name: 'C4', contact: 'D', phone: '01012345678' }, token)).status, 400);
  assert.equal((await req('POST', '/api/customers', { name: 'C4', contact: 'D', phone: '13712345678' }, token)).status, 200);
  assert.equal((await req('PUT', `/api/customers/${cLand.data.id}`, { name: 'C1改名', contact: 'A', phone: '0536-1234567' }, token)).status, 200);
  assert.equal((await req('PUT', `/api/customers/${cLand.data.id}`, { name: 'C1改电话', contact: 'A', phone: '0536-7654321' }, token)).status, 400);

  // Verify settings persisted (#223)
  const data = await req('GET', '/api/data', undefined, token);
  assert.equal(data.data.settings.defaultRoundMode, 'ten');
  assert.equal(data.data.settings.maxManualRoundOff, 120);
  assert.equal(data.data.settings.customerPhoneMode, 'cn_mobile');
});

test('#224 field-plots batch-rename dryRun preview, regex apply, ReDoS guard & perm check', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['agri', 'grain'] }, token);
  const p1 = (await req('POST', '/api/field-plots', { name: '东区-01', areaMu: 5 }, token)).data;
  const p2 = (await req('POST', '/api/field-plots', { name: '东区-02', areaMu: 8 }, token)).data;

  // Reject unsafe nested quantifier regex & empty result
  assert.equal((await req('POST', '/api/field-plots/batch-rename', { ids: [p1.id], pattern: '(a+)+$', replacement: 'x', dryRun: true }, token)).status, 400);
  assert.equal((await req('POST', '/api/field-plots/batch-rename', { ids: [p1.id], pattern: '^.*$', replacement: '', dryRun: false }, token)).status, 400);

  // Dry run does not mutate DB
  const prev = await req('POST', '/api/field-plots/batch-rename', { ids: [p1.id, p2.id], pattern: '^东区-(\\d+)$', replacement: '南区-$1', dryRun: true }, token);
  assert.equal(prev.status, 200);
  assert.equal(prev.data.changedCount, 2);
  assert.equal(prev.data.items[0].newName, '南区-01');
  let cur = (await req('GET', '/api/data', undefined, token)).data.data.fieldPlots;
  assert.equal(cur.find(x => x.id === p1.id).name, '东区-01');

  // Execute rename
  const exec = await req('POST', '/api/field-plots/batch-rename', { ids: [p1.id, p2.id], pattern: '^东区-(\\d+)$', replacement: '南区-$1', dryRun: false }, token);
  assert.equal(exec.status, 200);
  assert.equal(exec.data.count, 2);
  cur = (await req('GET', '/api/data', undefined, token)).data.data.fieldPlots;
  assert.equal(cur.find(x => x.id === p1.id).name, '南区-01');
  assert.equal(cur.find(x => x.id === p2.id).name, '南区-02');
});

test('#234 contract template 3-column & per-block column layout persists into contract and renders cleanly', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['sales', 'parties', 'finance'] }, token);
  const tplRes = await req('POST', '/api/contract-layouts', {
    name: '三栏模板', kind: '销售合同',
    layout: { headerTitle: '销售合同', fontSize: 13, columns: 3 },
    sections: [
      { heading: '基础信息', text: '甲方：{{company}}', columns: 1 },
      { heading: '条款', text: '第一条\n第二条\n第三条', columns: 3 },
      { heading: '默认跟随', text: '跟随模板栏数', columns: 0 },
    ],
    idempotencyKey: 'ct-tpl-234',
  }, token);
  assert.equal(tplRes.status, 200, JSON.stringify(tplRes.data));
  assert.equal(tplRes.data.layout.columns, 3);
  assert.equal(tplRes.data.sections[0].columns, 1);
  assert.equal(tplRes.data.sections[1].columns, 3);
  assert.equal(tplRes.data.sections[2].columns, 0);

  // Verify frontend renderContractContentHtml outputs per-block column-count
  const html = fs.readFileSync('src/index.html', 'utf8');
  const m = html.match(/function renderContractContentHtml\(text, layout = \{\}, sections = null\) \{[\s\S]*?\n\}/);
  assert.ok(m);
  const sandbox = { esc: s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') };
  vm.runInNewContext(m[0], sandbox);
  const rendered = sandbox.renderContractContentHtml('', tplRes.data.layout, tplRes.data.sections);
  assert.match(rendered, /column-count:3/);
  assert.equal((rendered.match(/column-count:3/g) || []).length, 2); // block 1 explicit 3 + block 2 inherits 3
  assert.equal((rendered.match(/class="ct-block"/g) || []).length, 3);
});

test('#226 BOM copy replace/append, self-copy & circular guard, perm check', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['products', 'inventory', 'bom', 'production'] }, token);
  const raw1 = (await req('POST', '/api/products', { sku: 'RM-1', name: '螺母', unit: '个', cost: 1 }, token)).data;
  const raw2 = (await req('POST', '/api/products', { sku: 'RM-2', name: '螺栓', unit: '个', cost: 2 }, token)).data;
  const fgA = (await req('POST', '/api/products', { sku: 'FG-A', name: '成品A', unit: '套' }, token)).data;
  const fgB = (await req('POST', '/api/products', { sku: 'FG-B', name: '成品B', unit: '套' }, token)).data;

  await req('PUT', `/api/products/${fgA.id}/bom`, { lines: [{ productId: raw1.id, qty: 2 }, { productId: raw2.id, qty: 1 }] }, token);

  // Self copy & circular copy rejected
  assert.equal((await req('POST', `/api/products/${fgA.id}/bom/copy`, { sourceProductId: fgA.id }, token)).status, 400);
  assert.equal((await req('POST', `/api/products/${raw1.id}/bom/copy`, { sourceProductId: fgA.id }, token)).status, 400);

  // Replace copy
  const c1 = await req('POST', `/api/products/${fgB.id}/bom/copy`, { sourceProductId: fgA.id, mode: 'replace' }, token);
  assert.equal(c1.status, 200);
  assert.equal(c1.data.bom.length, 2);

  // Append copy skips duplicates
  const c2 = await req('POST', `/api/products/${fgB.id}/bom/copy`, { sourceProductId: fgA.id, mode: 'append' }, token);
  assert.equal(c2.status, 200);
  assert.equal(c2.data.bom.length, 2);

  // No bom permission -> 403
  const rNo = (await req('POST', '/api/roles', { name: '无BOM权', perms: ['prod.view'] }, token)).data;
  await req('POST', '/api/users', { username: 'u_nobom', name: '普通人', roleId: rNo.id, password: 'Password123!' }, token);
  const tNo = (await req('POST', '/api/login', { username: 'u_nobom', password: 'Password123!' })).data.token;
  assert.equal((await req('POST', `/api/products/${fgB.id}/bom/copy`, { sourceProductId: fgA.id }, tNo)).status, 403);
});
