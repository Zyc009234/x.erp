import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import net from 'node:net';
import { spawn } from 'node:child_process';
import {
  upsertServerHistory,
  pickAutoSwitchCandidate,
} from '../harmony-mobile/entry/src/main/ets/common/HarmonyCoreProtocol.ts';

async function freePort() {
  return new Promise(res => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  });
}

async function startServer(t, opts = {}) {
  const dir = opts.dir || fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-dot6-'));
  const port = await freePort();
  const child = spawn(process.execPath, [path.resolve('src/server.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    env: {
      ...process.env,
      TZ: 'Asia/Shanghai',
      XERP_NO_DEMO: '1',
      XERP_ADMIN_PASSWORD: 'AdminTest123!',
      XERP_COMPANY: opts.company || '我的公司',
      XERP_STATS_URL: '',
      XERP_FEEDBACK_URL: '',
      XERP_CLOUD_URL: '',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let ready = false;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server start timeout')), 15000);
    const onData = chunk => { if (String(chunk).includes('已启动')) { ready = true; clearTimeout(timer); resolve(); } };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', code => { if (!ready) { clearTimeout(timer); reject(new Error(`server exited ${code}`)); } });
  });
  const close = () => new Promise(resolve => {
    if (child.exitCode !== null) { resolve(); return; }
    child.once('exit', () => resolve());
    child.kill('SIGTERM');
    setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000).unref();
  });
  t.after(async () => {
    await close();
    if (!opts.keepDir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
  });
  const base = `http://127.0.0.1:${port}`;
  const req = async (method, urlPath, body, token, rawHeaders = {}) => {
    const r = await fetch(base + urlPath, {
      method,
      headers: { ...(body instanceof Buffer ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: 'Bearer ' + token } : {}), ...rawHeaders },
      body: body === undefined ? undefined : (body instanceof Buffer ? body : JSON.stringify(body)),
    });
    const text = await r.text();
    let data = {};
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { status: r.status, data };
  };
  const login = await req('POST', '/api/login', { username: 'admin', password: 'AdminTest123!' });
  assert.equal(login.status, 200);
  return { req, token: login.data.token, dir, base, close };
}

test('#247 grain invoice-status enforces warehouse scope and money permission parity with visibleData', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'parties', 'finance', 'agri'],
    agriApproval: { farm: false, grain: false },
  }, token);
  const whA = (await req('POST', '/api/warehouses', { name: '粮仓A', code: 'GA' }, token)).data.id;
  const whB = (await req('POST', '/api/warehouses', { name: '粮仓B', code: 'GB' }, token)).data.id;
  const prod = (await req('POST', '/api/products', { sku: 'G-247', name: '玉米', unit: 'kg', cost: 2, price: 3 }, token)).data;

  const gA = (await req('POST', '/api/graindocs', {
    dir: 'in', productId: prod.id, wh: whA, farmerName: '甲户', categories: ['烘干'],
    grossWeight: 1500, tareWeight: 500, unitPrice: 2, moisture: 20, stdMoisture: 14, grainType: 'wet',
  }, token)).data;
  const gB = (await req('POST', '/api/graindocs', {
    dir: 'in', productId: prod.id, wh: whB, farmerName: '乙户', categories: ['烘干'],
    grossWeight: 2500, tareWeight: 500, unitPrice: 2, moisture: 20, stdMoisture: 14, grainType: 'wet',
  }, token)).data;
  const dB = (await req('POST', '/api/drying-settlements', { docIds: [gB.id], partyName: '乙烘干厂', rate: 100, rateUnit: '元/吨' }, token)).data;
  await req('POST', `/api/drying-settlements/${dB.id}/approve`, {}, token);

  assert.equal((await req('POST', '/api/invoices', {
    dir: 'in', invNo: 'FP-GA-1', partyName: '甲户', amount: gA.totalAmount, status: '已收票',
    orderLinks: [{ orderKind: 'grain', orderId: gA.id }],
  }, token)).status, 200);
  assert.equal((await req('POST', '/api/invoices', {
    dir: 'in', invNo: 'FP-GB-1', partyName: '乙户', amount: gB.totalAmount, status: '已收票',
    orderLinks: [{ orderKind: 'grain', orderId: gB.id }],
  }, token)).status, 200);

  const rNoCost = (await req('POST', '/api/roles', { name: '甲仓无金额粮员', perms: ['grain.view', 'inv.view'] }, token)).data;
  const rFinA = (await req('POST', '/api/roles', { name: '甲仓财务粮员', perms: ['grain.view', 'finance'] }, token)).data;
  assert.equal((await req('POST', '/api/users', { username: 'u_grain_a_nocost', name: '甲粮无金额', roleId: rNoCost.id, password: 'Password123!', readWhIds: [whA] }, token)).status, 200);
  assert.equal((await req('POST', '/api/users', { username: 'u_grain_a_fin', name: '甲粮财务', roleId: rFinA.id, password: 'Password123!', readWhIds: [whA] }, token)).status, 200);
  const tokNoCost = (await req('POST', '/api/login', { username: 'u_grain_a_nocost', password: 'Password123!' })).data.token;
  const tokFinA = (await req('POST', '/api/login', { username: 'u_grain_a_fin', password: 'Password123!' })).data.token;

  const stNoCost = await req('GET', '/api/grain/invoice-status', undefined, tokNoCost);
  assert.equal(stNoCost.status, 200);
  assert.ok(stNoCost.data.grain[gA.id], 'whA grainDoc must be visible');
  assert.equal(stNoCost.data.grain[gB.id], undefined, 'whB grainDoc MUST NOT leak');
  assert.equal(stNoCost.data.drying[dB.id], undefined, 'whB drying settlement MUST NOT leak');
  assert.equal(stNoCost.data.grain[gA.id].amountHidden, true, 'amountHidden must be true without money perm');
  assert.equal(stNoCost.data.grain[gA.id].invoicedAmount, undefined, 'invoicedAmount must be masked');
  assert.equal(stNoCost.data.grain[gA.id].remainingAmount, undefined, 'remainingAmount must be masked');
  assert.equal(stNoCost.data.grain[gA.id].invoices[0].amount, undefined, 'invoice amount must be masked');
  assert.equal(stNoCost.data.grain[gA.id].invoices[0].invNo, 'FP-GA-1');
  assert.equal(stNoCost.data.grain[gA.id].invStatus, '已开票');

  const stFinA = await req('GET', '/api/grain/invoice-status', undefined, tokFinA);
  assert.equal(stFinA.status, 200);
  assert.ok(stFinA.data.grain[gA.id]);
  assert.equal(stFinA.data.grain[gB.id], undefined, 'whB grainDoc MUST NOT leak even with finance');
  assert.equal(stFinA.data.drying[dB.id], undefined, 'whB drying settlement MUST NOT leak even with finance');
  assert.equal(stFinA.data.grain[gA.id].invoicedAmount, gA.totalAmount);
  assert.equal(stFinA.data.grain[gA.id].invoices[0].amount, gA.totalAmount);

  // visibleData parity
  const dNoCost = (await req('GET', '/api/data', undefined, tokNoCost)).data.data;
  assert.ok(dNoCost.grainDocs.some(x => x.id === gA.id));
  assert.ok(!dNoCost.grainDocs.some(x => x.id === gB.id), 'visibleData must exclude whB grainDocs');
  assert.ok(!dNoCost.dryingSettlements.some(x => x.id === dB.id), 'visibleData must exclude whB dryingSettlements');
});

test('#151 merged-cell historical Excel import inherits date before defaultDate and preview matches submit', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', {
    modules: ['inventory', 'products'],
    docApprove: { in: false, out: false },
  }, token);
  const todayStr = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
  const histDate = '2026-12-20';
  assert.notEqual(histDate, todayStr);
  const p1 = (await req('POST', '/api/products', { sku: 'M151-1', name: '钢材A', unit: '件', cost: 10, price: 20 }, token)).data;
  const p2 = (await req('POST', '/api/products', { sku: 'M151-2', name: '钢材B', unit: '件', cost: 20, price: 30 }, token)).data;

  // Frontend docSheetToRows VM check
  const html = fs.readFileSync(path.resolve('src/index.html'), 'utf8');
  const colStart = html.indexOf('const DOC_IMPORT_COLS =');
  const colEnd = html.indexOf('async function exportMissingProductsSheet', colStart);
  const ctx = { fmtDate: d => d.toISOString().slice(0, 10) };
  vm.runInNewContext(html.slice(colStart, colEnd) + '\nthis.docSheetToRows = docSheetToRows;', ctx);
  const feRows = ctx.docSheetToRows([
    ['单据编号', '日期', '方向', '商品编码', '数量', '单价'],
    ['HIST-001', histDate, '入库', p1.sku, 2, 10],
    ['', '', '', p2.sku, 3, 20],
  ], { defaultDate: todayStr });
  assert.equal(feRows[0].date, histDate);
  assert.equal(feRows[1].doc, 'HIST-001');
  assert.equal(feRows[1].date, histDate, 'Row 2 must inherit historical date, not defaultDate');
  assert.equal(feRows[1].dir, '入库');

  // Backend preview & submit with raw merged-cell rows (blank doc/date/dir on row 2) + defaultDate=todayStr
  const rawRows = [
    { doc: 'HIST-001', date: histDate, dir: '入库', sku: p1.sku, qty: 2, price: 10, _row: 2 },
    { doc: '', date: '', dir: '', sku: p2.sku, qty: 3, price: 20, _row: 3 },
  ];
  const pv = await req('POST', '/api/stockdocs/import/preview', { rows: rawRows, defaultDate: todayStr }, token);
  assert.equal(pv.status, 200);
  assert.equal(pv.data.summary.error, 0, JSON.stringify(pv.data.rows));
  assert.equal(pv.data.rows[0].date, histDate);
  assert.equal(pv.data.rows[1].date, histDate);

  const imp = await req('POST', '/api/stockdocs/import', { rows: rawRows, defaultDate: todayStr }, token);
  assert.equal(imp.status, 200, JSON.stringify(imp.data));
  const data = (await req('GET', '/api/data', undefined, token)).data.data;
  const created = data.stockDocs.filter(d => d.date === histDate && d.items?.length === 2);
  assert.equal(created.length, 1, 'should write 1 historical stockDoc with 2 items');

  // Negative case: genuinely conflicting explicit dates MUST fail in BOTH preview and submit
  const badRows = [
    { doc: 'BAD-001', date: '2026-12-20', dir: '入库', sku: p1.sku, qty: 1, price: 10, _row: 2 },
    { doc: 'BAD-001', date: '2026-12-21', dir: '入库', sku: p2.sku, qty: 1, price: 20, _row: 3 },
  ];
  const pvBad = await req('POST', '/api/stockdocs/import/preview', { rows: badRows }, token);
  assert.equal(pvBad.status, 200);
  assert.ok(pvBad.data.summary.error > 0, 'preview must flag same-doc date conflict');
  assert.match(pvBad.data.rows[1].errs.join(';'), /日期不一致/);
  assert.equal((await req('POST', '/api/stockdocs/import', { rows: badRows }, token)).status, 400);
});

test('#230 payroll manual override persists across 1st, 2nd, 3rd regenerations until explicit reset', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['hr', 'finance'] }, token);
  const emp = (await req('POST', '/api/employees', {
    name: '参保测试员', position: '技师', payType: '月薪', salary: 1000,
    insured: true, ssBase: 1000, ssEmpPct: 10, ssCoPct: 20, hfBase: 0, hfEmpPct: 0, hfCoPct: 0,
  }, token)).data;

  const g0 = (await req('POST', '/api/payrolls/generate', { month: '2026-12' }, token)).data;
  assert.equal(g0.items[0].ssEmp, 100);
  assert.equal(g0.items[0].netPay, 900);

  // Manual override 100 -> 150 (netPay 850)
  const upd = await req('PUT', `/api/payrolls/${g0.id}`, { deductions: { [emp.id]: { ssEmp: 150 } } }, token);
  assert.equal(upd.status, 200);
  assert.equal(upd.data.items[0].ssEmp, 150);
  assert.equal(upd.data.items[0].netPay, 850);

  // 1st, 2nd, 3rd regenerate must ALL keep 150 / 850
  for (let i = 1; i <= 3; i++) {
    const gi = (await req('POST', '/api/payrolls/generate', { month: '2026-12' }, token)).data;
    assert.equal(gi.items[0].ssEmp, 150, `regenerate #${i} must keep ssEmpOverride=150`);
    assert.equal(gi.items[0].netPay, 850, `regenerate #${i} must keep netPay=850`);
    assert.equal(gi.items[0].ssEmpOverride, 150, `regenerate #${i} must persist ssEmpOverride`);
  }

  // Explicit per-employee reset via PUT null
  const rstPut = await req('PUT', `/api/payrolls/${g0.id}`, { deductions: { [emp.id]: { ssEmp: null } } }, token);
  assert.equal(rstPut.status, 200);
  assert.equal(rstPut.data.items[0].ssEmp, 100);
  assert.equal(rstPut.data.items[0].netPay, 900);
  assert.equal(rstPut.data.items[0].ssEmpOverride, undefined);

  // Override again, then reset via generate({ resetOverrides: true })
  await req('PUT', `/api/payrolls/${g0.id}`, { deductions: { [emp.id]: { ssEmp: 180 } } }, token);
  const rstGen = (await req('POST', '/api/payrolls/generate', { month: '2026-12', resetOverrides: true }, token)).data;
  assert.equal(rstGen.items[0].ssEmp, 100);
  assert.equal(rstGen.items[0].netPay, 900);
  assert.equal(rstGen.items[0].ssEmpOverride, undefined);
});

test('#243 mobile server identity uses stable unique serverId across same-name instances', async t => {
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-dot6-s1-'));
  t.after(() => { try { fs.rmSync(dir1, { recursive: true, force: true }); } catch {} });
  const s1 = await startServer(t, { dir: dir1, keepDir: true, company: '同名公司' });
  const s2 = await startServer(t, { company: '同名公司' });
  const p1 = (await s1.req('GET', '/api/ping')).data;
  const p2 = (await s2.req('GET', '/api/ping')).data;
  assert.ok(p1.serverId && p1.instanceId && p1.serverId === p1.instanceId, 'ping must return serverId/instanceId');
  assert.ok(p2.serverId && p2.instanceId);
  assert.notEqual(p1.serverId, p2.serverId, 'two distinct same-name instances must have different serverIds');

  await s1.close();
  const s1b = await startServer(t, { dir: dir1, keepDir: true, company: '同名公司' });
  const p1b = (await s1b.req('GET', '/api/ping')).data;
  assert.equal(p1b.serverId, p1.serverId, 'restarting server must preserve stable serverId');

  // Harmony protocol matching rejects same companyName with different serverId
  const hist = upsertServerHistory([], 'https://wan.example.com', '同名公司', '2026-12-29T00:00:00Z', 8, 'sid-1');
  assert.equal(hist[0].serverId, 'sid-1');
  assert.equal(pickAutoSwitchCandidate('https://wan.example.com', '同名公司', [
    { url: 'http://192.168.1.99:8686', ok: true, companyName: '同名公司', isLan: true, serverId: 'sid-other', deploymentIdentityCertain: true, autoSwitchAllowed: true },
  ], 'sid-1', true), null);
  const picked = pickAutoSwitchCandidate('https://wan.example.com', '同名公司', [
    { url: 'https://wan2.example.com', ok: true, companyName: '同名公司', isLan: false, serverId: 'sid-1', deploymentIdentityCertain: true, autoSwitchAllowed: true },
    { url: 'http://192.168.1.20:8686', ok: true, companyName: '同名公司', isLan: true, serverId: 'sid-1', deploymentIdentityCertain: true, autoSwitchAllowed: true },
    { url: 'http://192.168.1.99:8686', ok: true, companyName: '同名公司', isLan: true, serverId: 'sid-other', deploymentIdentityCertain: true, autoSwitchAllowed: true },
  ], 'sid-1', true);
  assert.equal(picked?.url, 'http://192.168.1.20:8686');

  // Legacy empty serverId entry must not switch into modern server with non-empty serverId
  assert.equal(pickAutoSwitchCandidate('https://wan.example.com', '同名公司', [
    { url: 'http://192.168.1.20:8686', ok: true, companyName: '同名公司', isLan: true, serverId: 'sid-1', deploymentIdentityCertain: true, autoSwitchAllowed: true },
  ], '', true), null);

  // Android / Android-mobile / Harmony static audit
  for (const rel of [
    'android/src/com/xerp/client/MainActivity.java',
    'android-mobile/src/com/xerp/mobile/MainActivity.java',
    'harmony-mobile/entry/src/main/ets/common/HarmonyConfigStore.ets',
  ]) {
    const code = fs.readFileSync(path.resolve(rel), 'utf8');
    assert.match(code, /serverId/, `${rel} must track serverId`);
  }
});

test('#384 project document version delete retries idempotently (200->200) and guards perms/target/users', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['projects'] }, token);
  const proj = (await req('POST', '/api/projects', { name: '文档重试项目', idempotencyKey: 'proj-create-384-01' }, token)).data;
  const content = Buffer.from('%PDF-1.4\nhello pdf doc 384\n%%EOF\n');
  const sha = crypto.createHash('sha256').update(content).digest('hex');
  const up = (await req('POST', `/api/projects/${proj.id}/uploads`, { name: 'spec.pdf', size: content.length, sha256: sha, idempotencyKey: 'up-start-384-01' }, token)).data;
  assert.equal((await req('POST', `/api/projects/${proj.id}/uploads/${up.id}/chunks`, { seq: 0, data: content.toString('base64'), idempotencyKey: 'up-chk-384-0001' }, token)).status, 200);
  const compRes = await req('POST', `/api/projects/${proj.id}/uploads/${up.id}/complete`, { idempotencyKey: 'up-done-384-01' }, token);
  assert.equal(compRes.status, 200, JSON.stringify(compRes.data));
  const comp = compRes.data;
  const docRes = await req('POST', `/api/projects/${proj.id}/documents`, { title: '规格书', revision: 'V1', fileId: comp.id, idempotencyKey: 'doc-new-384-01' }, token);
  assert.equal(docRes.status, 200, JSON.stringify(docRes.data));
  const verId = docRes.data.id;

  const r1 = await req('DELETE', `/api/projects/${proj.id}/document-versions/${verId}`, { idempotencyKey: 'del-doc-384-0001' }, token);
  assert.equal(r1.status, 200, JSON.stringify(r1.data));
  // Same user + same idempotencyKey + same versionId -> 200 replay (NOT 404)
  const r2 = await req('DELETE', `/api/projects/${proj.id}/document-versions/${verId}`, { idempotencyKey: 'del-doc-384-0001' }, token);
  assert.equal(r2.status, 200, JSON.stringify(r2.data));
  assert.deepEqual(r2.data, r1.data);
  // Different idempotencyKey -> 404
  assert.equal((await req('DELETE', `/api/projects/${proj.id}/document-versions/${verId}`, { idempotencyKey: 'del-doc-384-0002' }, token)).status, 404);
  // Same idempotencyKey with different versionId -> 409
  assert.equal((await req('DELETE', `/api/projects/${proj.id}/document-versions/other-ver-id`, { idempotencyKey: 'del-doc-384-0001' }, token)).status, 409);

  // User B with upload permission deleting a doc, then permission revoked before retry -> 403
  const rProj = (await req('POST', '/api/roles', { name: '项目文档员', perms: ['project.view', 'project.all', 'project.document', 'project.upload'] }, token)).data;
  assert.equal((await req('POST', '/api/users', { username: 'u_proj_doc', name: '文档员', roleId: rProj.id, password: 'Password123!' }, token)).status, 200);
  const tokB = (await req('POST', '/api/login', { username: 'u_proj_doc', password: 'Password123!' })).data.token;
  const content2 = Buffer.from('%PDF-1.4\nuser b pdf doc 384\n%%EOF\n');
  const sha2 = crypto.createHash('sha256').update(content2).digest('hex');
  const up2 = (await req('POST', `/api/projects/${proj.id}/uploads`, { name: 'b.pdf', size: content2.length, sha256: sha2, idempotencyKey: 'up-start-384-02' }, tokB)).data;
  assert.equal((await req('POST', `/api/projects/${proj.id}/uploads/${up2.id}/chunks`, { seq: 0, data: content2.toString('base64'), idempotencyKey: 'up-chk-384-0002' }, tokB)).status, 200);
  const comp2Res = await req('POST', `/api/projects/${proj.id}/uploads/${up2.id}/complete`, { idempotencyKey: 'up-done-384-02' }, tokB);
  assert.equal(comp2Res.status, 200, JSON.stringify(comp2Res.data));
  const comp2 = comp2Res.data;
  const doc2 = (await req('POST', `/api/projects/${proj.id}/documents`, { title: 'B文档', revision: 'V1', fileId: comp2.id, idempotencyKey: 'doc-new-384-02' }, tokB)).data;
  assert.equal((await req('DELETE', `/api/projects/${proj.id}/document-versions/${doc2.id}`, { idempotencyKey: 'del-doc-384-userb1' }, tokB)).status, 200);
  // Admin cannot replay User B's key (different user -> 404)
  assert.equal((await req('DELETE', `/api/projects/${proj.id}/document-versions/${doc2.id}`, { idempotencyKey: 'del-doc-384-userb1' }, token)).status, 404);
  // Revoke User B upload permission -> retry MUST be 403
  assert.equal((await req('PUT', `/api/roles/${rProj.id}`, { name: '项目文档员', perms: ['project.view', 'project.all', 'project.document'] }, token)).status, 200);
  assert.equal((await req('DELETE', `/api/projects/${proj.id}/document-versions/${doc2.id}`, { idempotencyKey: 'del-doc-384-userb1' }, tokB)).status, 403);
});

test('#242 legacy v1 purchaseReturn retries with cumulative freight rounding (10.00/10.04) return 200 without duplicate accounting', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'purchase', 'parties', 'finance'],
    orderApprove: { purchase: false, sales: false },
    docApprove: { in: false, out: false },
  }, token);
  const sup = (await req('POST', '/api/suppliers', { name: '供242' }, token)).data;
  const p = (await req('POST', '/api/products', { sku: 'P-242', name: '运费品', unit: '个', cost: 10, price: 20, stock: 0 }, token)).data;
  const batch = (await req('POST', '/api/purchase-batches', { name: '批242', code: 'B242' }, token)).data;
  const po = (await req('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-01', batchId: batch.id,
    items: [{ productId: p.id, qty: 3, price: 10 }],
  }, token)).data;
  assert.equal((await req('POST', `/api/purchase-batches/${batch.id}/freight-legs`, { stage: 'domestic', currency: 'CNY', amount: 0.04, settlementParty: 'supplier' }, token)).status, 200);
  assert.equal((await req('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { method: 'amount', fromLegs: true }, token)).status, 200);
  assert.equal((await req('POST', `/api/orders/purchase/${po.id}/inbound`, {}, token)).status, 200);

  const key1 = crypto.randomUUID(), key2 = crypto.randomUUID();
  const body1 = { partyId: sup.id, srcId: po.id, date: '2026-12-02', idempotencyKey: key1, freightRefundMode: 'supplier_leg', items: [{ productId: p.id, qty: 1, unit: '个', price: 10.04, srcLine: 0 }] };
  const body2 = { partyId: sup.id, srcId: po.id, date: '2026-12-03', idempotencyKey: key2, freightRefundMode: 'supplier_leg', items: [{ productId: p.id, qty: 1, unit: '个', price: 10.04, srcLine: 0 }] };
  const r1 = await req('POST', '/api/orders/purchaseReturn', body1, token);
  const r2 = await req('POST', '/api/orders/purchaseReturn', body2, token);
  assert.equal(r1.status, 200, JSON.stringify(r1.data));
  assert.equal(r2.status, 200, JSON.stringify(r2.data));

  // Downgrade both returns to legacy v1 fingerprint via backup/restore
  const v1Hash = b => crypto.createHash('sha256').update(JSON.stringify({
    partyId: b.partyId, srcId: b.srcId, date: b.date,
    items: b.items.map(x => [x.productId, Number(x.qty), x.unit, x.price == null ? null : Number(x.price), x.srcLine ?? null]),
  })).digest('hex');
  const bkp = (await req('GET', '/api/backup', undefined, token)).data;
  const rec1 = bkp.data.purchaseReturns.find(x => x.id === r1.data.id);
  const rec2 = bkp.data.purchaseReturns.find(x => x.id === r2.data.id);
  rec1.idempotencyFingerprint = v1Hash(body1); delete rec1.idempotencyFingerprintVersion;
  rec2.idempotencyFingerprint = v1Hash(body2); delete rec2.idempotencyFingerprintVersion;
  // Also simulate cumulative portion shift (10.00 / 10.04 -> r1 had 10.00, r2 had 10.04)
  assert.equal((await req('POST', '/api/restore', bkp, token)).status, 200);

  // Exact retries MUST return 200 with original IDs (NOT 409!)
  const retry1 = await req('POST', '/api/orders/purchaseReturn', body1, token);
  assert.equal(retry1.status, 200, `ret1 retry failed: ${JSON.stringify(retry1.data)}`);
  assert.equal(retry1.data.id, r1.data.id);
  const retry2 = await req('POST', '/api/orders/purchaseReturn', body2, token);
  assert.equal(retry2.status, 200, `ret2 retry failed: ${JSON.stringify(retry2.data)}`);
  assert.equal(retry2.data.id, r2.data.id);

  // Changing freightRefundMode MUST still return 409
  assert.equal((await req('POST', '/api/orders/purchaseReturn', { ...body1, freightRefundMode: 'none' }, token)).status, 409);
  assert.equal((await req('POST', '/api/orders/purchaseReturn', { ...body2, freightRefundMode: 'none' }, token)).status, 409);

  // Ensure no duplicate returns created
  const allRets = (await req('GET', '/api/data', undefined, token)).data.data.purchaseReturns;
  assert.equal(allRets.length, 2);
});
