import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.js');
const HTML = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');

async function startServer(t, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-dec-'));
  const port = 45000 + Math.floor(Math.random() * 600);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '', ...extraEnv },
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  const req = async (method, p, body, token) => {
    const h = { 'Content-Type': 'application/json' };
    if (token) h.Authorization = 'Bearer ' + token;
    const res = await fetch(base + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, data, text };
  };
  const login = async (username, password) => {
    const r = await req('POST', '/api/login', { username, password });
    assert.equal(r.status, 200, `login ${username} failed: ${r.text}`);
    return r.data.token;
  };
  const adminToken = await login('admin', 'admin123');
  return { req, login, adminToken };
}

test('defaultProductDec: default OFF, admin-only toggle, turning OFF keeps existing products, backup/restore preserves, all creation paths inherit', async t => {
  const { req, login, adminToken } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['dashboard', 'inventory', 'products', 'purchase', 'sales', 'parties', 'reports'] }, adminToken);

  // Non-admin cannot change defaultProductDec
  const viewRole = (await req('POST', '/api/roles', { name: '普通员', perms: ['prod.view', 'inv.view'] }, adminToken)).data;
  await req('POST', '/api/users', { username: 'u_plain', name: '普通', password: 'Password123!', roleId: viewRole.id }, adminToken);
  const plainTok = await login('u_plain', 'Password123!');
  assert.equal((await req('PUT', '/api/settings', { defaultProductDec: true }, plainTok)).status, 403);

  // 1) Default OFF -> new product omitted dec = false, stockDoc import auto-create rejects 1.5
  const d0 = (await req('GET', '/api/data', undefined, adminToken)).data;
  assert.ok(!d0.settings.defaultProductDec);
  const pOff = (await req('POST', '/api/products', { sku: 'D-OFF-1', name: '默认关商品', unit: '个', cost: 10 }, adminToken)).data;
  assert.equal(!!pOff.dec, false);

  const prevOff = (await req('POST', '/api/stockdocs/import/preview', {
    rows: [{ dir: 'in', type: '其他入库', date: '2026-12-28', sku: 'AUTO-OFF', name: '自动建档关', unit: '吨', qty: 1.5, price: 100 }],
  }, adminToken)).data;
  assert.ok((prevOff.rows || [])[0].errs?.some(e => /允许小数/.test(e)), 'When defaultProductDec=false, auto-create import must reject 1.5');

  // 2) Turn ON defaultProductDec -> omitted dec=true, explicit dec:false respected, variants inherit, auto-create allows 1.5
  assert.equal((await req('PUT', '/api/settings', { defaultProductDec: true }, adminToken)).status, 200);
  const pOn = (await req('POST', '/api/products', { sku: 'D-ON-1', name: '默认开商品', unit: '个', cost: 10, stock: 1.25 }, adminToken)).data;
  assert.equal(pOn.dec, true);
  assert.equal(pOn.stock, 1.25);

  const pExpFalse = (await req('POST', '/api/products', { sku: 'D-EXP-F', name: '显式关商品', unit: '个', dec: false, cost: 10 }, adminToken)).data;
  assert.equal(!!pExpFalse.dec, false, 'Explicit dec:false must override defaultProductDec=true');

  // Variants batch generation inherits defaultProductDec
  const varRes = (await req('POST', '/api/products/variants', {
    baseSku: 'VAR-ST', baseName: '钢材变体', unit: '吨', colors: ['Q235', 'Q345'], sizes: ['10mm'],
  }, adminToken)).data;
  assert.equal(varRes.createdCount, 2);
  assert.ok(varRes.created.every(v => v.dec === true), 'All generated variants must inherit defaultProductDec=true');

  // StockDoc import auto-create allows 1.5 and creates product with dec:true
  const impDoc = await req('POST', '/api/stockdocs/import', {
    autoCreateMissing: true,
    rows: [{ dir: 'in', type: '其他入库', date: '2026-12-28', sku: 'AUTO-ON-1', name: '自动建档钢板', unit: '吨', qty: 1.5, price: 3000 }],
  }, adminToken);
  assert.equal(impDoc.status, 200, impDoc.text);
  const dAfterImp = (await req('GET', '/api/data', undefined, adminToken)).data;
  const pAuto = (dAfterImp.products || dAfterImp.data?.products).find(x => x.sku === 'AUTO-ON-1');
  assert.ok(pAuto && pAuto.dec === true && pAuto.stock === 1.5);

  // Purchase request demand import auto-create inherits defaultProductDec=true
  const prImp = await req('POST', '/api/purchase-requests/import', {
    idempotencyKey: crypto.randomUUID(), purpose: '导入需求自动建档小数', autoCreateMissing: true,
    rows: [{ sku: 'PR-AUTO-DEC', name: '导入圆钢', unit: '吨', qty: 2.25 }],
  }, adminToken);
  assert.equal(prImp.status, 200, prImp.text);
  const dAfterPr = (await req('GET', '/api/data', undefined, adminToken)).data;
  const pPrAuto = (dAfterPr.products || dAfterPr.data?.products).find(x => x.sku === 'PR-AUTO-DEC');
  assert.ok(pPrAuto && pPrAuto.dec === true);

  // 3) Backup & restore preserves defaultProductDec
  const bak = (await req('GET', '/api/backup', undefined, adminToken)).data;
  assert.equal(bak.settings.defaultProductDec, true);
  await req('PUT', '/api/settings', { defaultProductDec: false }, adminToken);
  // Turning OFF MUST preserve existing dec:true products!
  const dAfterOff = (await req('GET', '/api/data', undefined, adminToken)).data;
  assert.equal((dAfterOff.products || dAfterOff.data?.products).find(x => x.id === pOn.id).dec, true);
  assert.equal((await req('POST', '/api/restore', bak, adminToken)).status, 200);
  const dAfterRes = (await req('GET', '/api/data', undefined, adminToken)).data;
  assert.equal(dAfterRes.settings.defaultProductDec, true);
});

test('importProducts dec compatibility: blank inherits default on new, preserves old.dec on update, explicit overrides & 409 guard', async t => {
  const { req, adminToken } = await startServer(t);
  const oldInt = (await req('POST', '/api/products', { sku: 'IMP-OLD-INT', name: '老整数品', unit: '个', dec: false, cost: 5 }, adminToken)).data;
  const oldDec = (await req('POST', '/api/products', { sku: 'IMP-OLD-DEC', name: '老小数品', unit: '吨', dec: true, cost: 100, stock: 1.5 }, adminToken)).data;

  // Enable defaultProductDec=true
  await req('PUT', '/api/settings', { defaultProductDec: true }, adminToken);

  // Blank/missing dec column: new gets dec=true (allows 1.25 opening), oldInt STAYS false, oldDec STAYS true
  const imp = await req('POST', '/api/products/import', {
    rows: [
      { sku: 'IMP-NEW-BLANK', name: '新留空品', unit: '吨', stock: 1.25 },
      { sku: 'IMP-OLD-INT', name: '老整数品', unit: '个', price: 9 },
      { sku: 'IMP-OLD-DEC', name: '老小数品', unit: '吨', price: 150 },
      { sku: 'IMP-NEW-NO', name: '新显式否', unit: '件', dec: '否' },
      { sku: 'IMP-NEW-ONE', name: '新显式1', unit: '米', dec: '1', stock: 0.75 },
    ],
  }, adminToken);
  assert.equal(imp.status, 200, imp.text);

  const prods = ((await req('GET', '/api/data', undefined, adminToken)).data.data?.products) || (await req('GET', '/api/data', undefined, adminToken)).data.products;
  const bySku = new Map(prods.map(p => [p.sku, p]));
  assert.equal(bySku.get('IMP-NEW-BLANK').dec, true);
  assert.equal(bySku.get('IMP-NEW-BLANK').stock, 1.25);
  assert.equal(!!bySku.get('IMP-OLD-INT').dec, false, 'Blank import must NEVER silently enable old integer product');
  assert.equal(bySku.get('IMP-OLD-DEC').dec, true, 'Blank import must preserve old dec product');
  assert.equal(!!bySku.get('IMP-NEW-NO').dec, false, 'Explicit 否 must override defaultProductDec=true');
  assert.equal(bySku.get('IMP-NEW-ONE').dec, true);
  assert.equal(bySku.get('IMP-NEW-ONE').stock, 0.75);

  // Explicit 否 on existing fractional stock product must still return 409
  const badClose = await req('POST', '/api/products/import', {
    rows: [{ sku: 'IMP-OLD-DEC', name: '老小数品', unit: '吨', dec: '0' }],
  }, adminToken);
  assert.equal(badClose.status, 409, badClose.text);
  assert.equal(oldInt.id !== oldDec.id, true);
});

test('POST /api/products/batch-dec: permissions, enable relaxes without touching stock/logs, disable safely skips fractional stock/safety/open docs, audit log', async t => {
  const { req, login, adminToken } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['dashboard', 'inventory', 'products', 'purchase', 'reports'] }, adminToken);

  const noEditRole = (await req('POST', '/api/roles', { name: '只读商品', perms: ['prod.view'] }, adminToken)).data;
  await req('POST', '/api/users', { username: 'u_noedit', name: '无编辑', password: 'Password123!', roleId: noEditRole.id }, adminToken);
  const noEditTok = await login('u_noedit', 'Password123!');

  const pInt = (await req('POST', '/api/products', { sku: 'BD-1', name: '钢材A', unit: '吨', category: '钢材', dec: false, stock: 10, cost: 100 }, adminToken)).data;
  const pFracStock = (await req('POST', '/api/products', { sku: 'BD-2', name: '钢材B', unit: '吨', category: '钢材', dec: true, stock: 1.5, cost: 100 }, adminToken)).data;
  const pFracSafety = (await req('POST', '/api/products', { sku: 'BD-3', name: '钢材C', unit: '吨', category: '钢材', dec: true, stock: 2, safety: 0.5, cost: 100 }, adminToken)).data;
  const pOpenPr = (await req('POST', '/api/products', { sku: 'BD-4', name: '钢材D', unit: '吨', category: '钢材', dec: true, stock: 0, cost: 100 }, adminToken)).data;
  await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: '小数未结清申请', date: '2026-12-28',
    items: [{ productId: pOpenPr.id, qty: 1.2, unit: '吨' }],
  }, adminToken);

  // Non-prod.edit rejected 403
  assert.equal((await req('POST', '/api/products/batch-dec', { ids: [pInt.id], dec: true }, noEditTok)).status, 403);

  // Batch enable pInt + pFracStock (already true)
  const en = await req('POST', '/api/products/batch-dec', { ids: [pInt.id, pFracStock.id], dec: true }, adminToken);
  assert.equal(en.status, 200, en.text);
  assert.equal(en.data.updatedCount, 1);
  assert.equal(en.data.unchangedCount, 1);
  assert.equal(en.data.skippedCount, 0);

  // Verify stock untouched after enabling dec
  const d1 = (await req('GET', '/api/data', undefined, adminToken)).data;
  const p1After = (d1.products || d1.data?.products).find(x => x.id === pInt.id);
  assert.equal(p1After.dec, true);
  assert.equal(p1After.stock, 10);

  // Batch disable all 4: only pInt succeeds; pFracStock, pFracSafety, pOpenPr safely skipped with reasons!
  const dis = await req('POST', '/api/products/batch-dec', { ids: [pInt.id, pFracStock.id, pFracSafety.id, pOpenPr.id], dec: false }, adminToken);
  assert.equal(dis.status, 200, dis.text);
  assert.equal(dis.data.updatedCount, 1);
  assert.equal(dis.data.skippedCount, 3);
  const skipById = new Map(dis.data.skipped.map(s => [s.id, s.reason]));
  assert.ok(skipById.has(pFracStock.id), 'Fractional stock must be skipped');
  assert.match(skipById.get(pFracSafety.id), /安全库存为小数/);
  assert.ok(skipById.has(pOpenPr.id), 'Open fractional PR must be skipped');

  // Audit log recorded
  const logs = (await req('GET', '/api/audit', undefined, adminToken)).data;
  assert.ok(logs.some(l => l.action === '批量开启允许小数'));
  assert.ok(logs.some(l => l.action === '批量关闭允许小数'));
});

test('Slim workspace (inventory_lite) full PR decimal flow: defaultProductDec + decimal qty + approval modal refresh + approve', async t => {
  const keys = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const CODE = 'XP-DECF-FLOW-TEST';
  const mockSrv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const b = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const payload = JSON.stringify({ installId: String(b.installId || '').toLowerCase(), feature: 'mod_inventory_lite', code: CODE, issuedAt: new Date().toISOString() });
      const sig = crypto.sign(null, Buffer.from(payload, 'utf8'), keys.privateKey).toString('base64');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, feature: 'mod_inventory_lite', payload, sig }));
    });
  });
  await new Promise(r => mockSrv.listen(0, '127.0.0.1', r));
  t.after(() => mockSrv.close());

  const { req, login, adminToken } = await startServer(t, {
    XERP_FEATURE_PUBKEY: keys.publicKey,
    XERP_REDEEM_URL: `http://127.0.0.1:${mockSrv.address().port}/redeem`,
  });
  assert.equal((await req('POST', '/api/settings/redeem', { code: CODE }, adminToken)).status, 200);
  assert.equal((await req('PUT', '/api/settings', { defaultProductDec: true }, adminToken)).status, 200);

  const p = (await req('POST', '/api/products', { sku: 'LITE-ST', name: '精简模式钢材', unit: '吨', cost: 4000 }, adminToken)).data;
  assert.equal(p.dec, true);

  const pr = (await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: '精简模式小数请购', date: '2026-12-28',
    items: [{ productId: p.id, qty: 1.5, unit: '吨' }],
  }, adminToken)).data;
  assert.ok(pr.id);

  // Add second approver and submit/approve
  const r2 = (await req('POST', '/api/roles', { name: '精简审批', perms: ['purchase.request', 'purchase.request.approve', 'inv.view'] }, adminToken)).data;
  await req('POST', '/api/users', { username: 'u_lite_app', name: '精简审批人', password: 'Password123!', roleId: r2.id }, adminToken);
  const appTok = await login('u_lite_app', 'Password123!');

  const sub = await req('POST', `/api/purchase-requests/${pr.id}/actions/submit`, {
    idempotencyKey: crypto.randomUUID(), version: pr.version,
    steps: [{ name: '审批', mode: 'all', approvers: ['u_lite_app'] }],
  }, adminToken);
  assert.equal(sub.status, 200, sub.text);
  const app = await req('POST', `/api/purchase-requests/${pr.id}/actions/approve`, {
    idempotencyKey: crypto.randomUUID(), version: sub.data.version,
  }, appTok);
  assert.equal(app.status, 200, app.text);
  assert.equal(app.data.status, '批准');

  // Verify canceled row delete flow
  const pr2 = (await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: '待删取消单', date: '2026-12-28',
    items: [{ productId: p.id, qty: 0.5, unit: '吨' }],
  }, adminToken)).data;
  assert.equal((await req('DELETE', `/api/purchase-requests/${pr2.id}`, undefined, adminToken)).status, 409, 'Draft cannot be deleted directly');
  const cRes = await req('POST', `/api/purchase-requests/${pr2.id}/actions/cancel`, { idempotencyKey: crypto.randomUUID(), version: pr2.version }, adminToken);
  assert.equal(cRes.status, 200);
  assert.equal((await req('DELETE', `/api/purchase-requests/${pr2.id}`, undefined, adminToken)).status, 200);
});

test('UI contracts: defaultProductDec setting, product dec filter/badge/batch actions, mobile inputmode, PR canceled delete button', () => {
  assert.match(HTML, /id="sDefaultProductDec"/);
  assert.match(HTML, /saveDefaultProductDec:/);
  assert.match(HTML, /\{key:'dec', label:'是否允许小数'/);
  assert.match(HTML, /batchSetProductDec\(ids, true\)/);
  assert.match(HTML, /batchSetProductDec\(ids, false\)/);
  assert.match(HTML, /data-pr-del=/);
  assert.match(HTML, /inputmode="\$\{prodOf\(l\.productId\)\?\.dec \? 'decimal' : 'numeric'\}"/);
  assert.match(HTML, /if \(db\.settings\?\.defaultProductDec\) return;/);

  // Verify openForm data initialization sets dec='1' when defaultProductDec is on
  assert.match(HTML, /type === 'products' \? \{ dec: db\.settings\?\.defaultProductDec \? '1' : '' \} : \{\}/);

  // Verify canceled row shows 删除 button in pagePurchaseRequests
  const main = HTML.slice(HTML.lastIndexOf('<script>') + 8, HTML.lastIndexOf('</script>'));
  const fnStart = main.indexOf('async function pagePurchaseRequests()');
  const fnEnd = main.indexOf('function purchaseRequestEdit(');
  let capturedCfg = null;
  const rows = [
    { id: 'r1', no: 'PR1', creatorId: 'u1', status: '草稿', items: [] },
    { id: 'r2', no: 'PR2', creatorId: 'u1', status: '取消', items: [] },
  ];
  const ctx = {
    db: {}, ME: { id: 'u1', username: 'u1' }, ui: {}, lists: {},
    api: async () => rows, can: () => true, isAdmin: () => false,
    esc: x => String(x ?? ''), ic: () => '', pageHead: () => '', toolbar: () => '',
    mountList: (_k, cfg) => { capturedCfg = cfg; },
    $: sel => sel === '#view' ? { innerHTML: '' } : null,
    document: { getElementById: () => ({ onclick: null, contains: () => true }) },
  };
  vm.runInNewContext(main.slice(fnStart, fnEnd) + '\nthis.pagePurchaseRequests=pagePurchaseRequests;', ctx);
  return ctx.pagePurchaseRequests().then(() => {
    const ops = capturedCfg.columns.find(c => c.t === '操作');
    assert.match(ops.r(rows[0]), /data-pr-edit="r1"/);
    assert.match(ops.r(rows[0]), /data-pr-cancel="r1"/);
    assert.doesNotMatch(ops.r(rows[0]), /data-pr-del=/);
    assert.match(ops.r(rows[1]), /data-pr-del="r2"/);
    assert.doesNotMatch(ops.r(rows[1]), /data-pr-edit=/);
  });
});
