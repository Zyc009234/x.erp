import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER_PATH = path.join(ROOT, 'src', 'server.js');

function makeEd25519() {
  return crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}
function startMockRedeem(privKeyPem, validCodes) {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/redeem') { res.writeHead(404); return res.end(); }
      const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
        const b = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const code = String(b.code || '').toUpperCase();
        const feat = validCodes[code];
        res.writeHead(feat ? 200 : 404, { 'Content-Type': 'application/json; charset=utf-8' });
        if (!feat) return res.end(JSON.stringify({ ok: false }));
        const payload = JSON.stringify({ installId: String(b.installId || '').toLowerCase(), feature: feat, code, issuedAt: new Date().toISOString() });
        const sig = crypto.sign(null, Buffer.from(payload, 'utf8'), privKeyPem).toString('base64');
        res.end(JSON.stringify({ ok: true, feature: feat, payload, sig }));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}/redeem` }));
  });
}
async function startLiteServer(t) {
  const keys = makeEd25519();
  const CODE = 'XP-SUP0-LITE-0001';
  const mockRedeem = await startMockRedeem(keys.privateKey, { [CODE]: 'mod_inventory_lite' });
  t.after(() => mockRedeem.srv.close());
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-lite-sup-'));
  const port = 45400 + Math.floor(Math.random() * 400);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER_PATH, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '', XERP_FEATURE_PUBKEY: keys.publicKey, XERP_REDEEM_URL: mockRedeem.url },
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
  const ok = async (m, p, b, tok) => {
    const r = await req(m, p, b, tok);
    assert.equal(r.status, 200, `${m} ${p} -> ${r.status}: ${r.text}`);
    return r.data;
  };
  const login = async (u, pw) => (await ok('POST', '/api/login', { username: u, password: pw })).token;
  const adminTok = await login('admin', 'admin123');
  await ok('PUT', '/api/settings', { modules: ['dashboard', 'inventory', 'products', 'purchase', 'parties', 'finance', 'hr', 'reports'] }, adminTok);
  // Seed roles & users BEFORE activating inventory_lite (preserving rawPerms including parties!)
  const rReq = await ok('POST', '/api/roles', { name: '普通请购', perms: ['purchase.request', 'inv.view'] }, adminTok);
  const rAppr = await ok('POST', '/api/roles', { name: '请购审批', perms: ['purchase.request', 'purchase.request.approve', 'inv.view'] }, adminTok);
  const rPur = await ok('POST', '/api/roles', { name: '授权采购', perms: ['purchase', 'inv.view', 'inv.in', 'inv.cost'] }, adminTok);
  const rParty = await ok('POST', '/api/roles', { name: '原供应商维护员', perms: ['parties', 'inv.view'] }, adminTok);

  await ok('POST', '/api/users', { username: 'req_a', name: '普通申请人', password: 'Password123!', roleId: rReq.id }, adminTok);
  await ok('POST', '/api/users', { username: 'appr_1', name: '审批人', password: 'Password123!', roleId: rAppr.id }, adminTok);
  await ok('POST', '/api/users', { username: 'pur_mgr', name: '采购员', password: 'Password123!', roleId: rPur.id }, adminTok);
  await ok('POST', '/api/users', { username: 'party_u', name: '供应商维护员', password: 'Password123!', roleId: rParty.id }, adminTok);

  const prod = await ok('POST', '/api/products', { name: '合成钢材', sku: 'STL-01', unit: '件', cost: 20 }, adminTok);
  const cust = await ok('POST', '/api/customers', { name: '隐藏老客户', phone: '13800001111' }, adminTok);
  assert.ok(cust.id);

  // Activate compact inventory workspace (starting with ZERO suppliers!)
  await ok('POST', '/api/settings/redeem', { code: CODE }, adminTok);

  return {
    req, ok, login, prod,
    tokens: {
      admin: adminTok,
      reqA: await login('req_a', 'Password123!'),
      appr1: await login('appr_1', 'Password123!'),
      purMgr: await login('pur_mgr', 'Password123!'),
      partyU: await login('party_u', 'Password123!'),
    },
  };
}

test('inventory_lite exposes suppliers ONLY to qualified accounts without opening customers/sales/finance/prices', async t => {
  const srv = await startLiteServer(t);

  const dAdm = await srv.ok('GET', '/api/data', undefined, srv.tokens.admin);
  const dPur = await srv.ok('GET', '/api/data', undefined, srv.tokens.purMgr);
  const dParty = await srv.ok('GET', '/api/data', undefined, srv.tokens.partyU);
  const dReq = await srv.ok('GET', '/api/data', undefined, srv.tokens.reqA);

  // Profile metadata & module isolation
  assert.ok(dAdm.settings.workspaceProfile.active.pages.includes('suppliers'));
  assert.ok(!dAdm.settings.workspaceProfile.active.pages.includes('customers'));
  assert.deepEqual(dAdm.settings.modules.sort(), ['dashboard', 'hr', 'inventory', 'products', 'purchase', 'reports']);
  assert.deepEqual(dAdm.data.customers, []);
  assert.deepEqual(dParty.data.customers, []);

  // Exact canManageSuppliers flags (zero permission expansion!)
  assert.equal(dAdm.user.canManageSuppliers, true);
  assert.equal(dPur.user.canManageSuppliers, true);
  assert.equal(dParty.user.canManageSuppliers, true);
  assert.equal(dReq.user.canManageSuppliers, false);

  // Ordinary PR applicant strictly blocked from supplier mutations & imports
  assert.equal((await srv.req('POST', '/api/suppliers', { name: '越权供应商' }, srv.tokens.reqA)).status, 403);
  assert.equal((await srv.req('POST', '/api/import/parties', { type: 'suppliers', rows: [{ name: '越权导入' }] }, srv.tokens.reqA)).status, 403);

  // Supplier-only maintainer (rawPerms has parties, NO purchase) can create/edit suppliers & import suppliers,
  // but CANNOT create/import customers, create POs, or access hidden modules
  const sp = await srv.ok('POST', '/api/suppliers', { name: '维护员建供应商', contact: '李四', phone: '13900002222' }, srv.tokens.partyU);
  await srv.ok('PUT', `/api/suppliers/${sp.id}`, { ...sp, phone: '13900003333' }, srv.tokens.partyU);
  const impSup = await srv.ok('POST', '/api/import/parties', { type: 'suppliers', rows: [{ name: '批量导入供应商', contact: '王五', phone: '13900004444' }] }, srv.tokens.partyU);
  assert.equal(impSup.created, 1);
  // Customer import & hidden endpoints strictly 403 even for parties role or admin
  assert.equal((await srv.req('POST', '/api/import/parties', { type: 'customers', rows: [{ name: '非法客户' }] }, srv.tokens.partyU)).status, 403);
  assert.equal((await srv.req('POST', '/api/import/parties', { type: 'customers', rows: [{ name: '非法客户' }] }, srv.tokens.admin)).status, 403);
  assert.equal((await srv.req('POST', '/api/orders/purchase', {}, srv.tokens.partyU)).status, 403);
  for (const [m, url, body] of [
    ['POST', '/api/customers', { name: '阻断客户' }],
    ['GET', '/api/orders/sales'],
    ['POST', '/api/finance', {}],
    ['GET', '/api/production-orders'],
    ['GET', '/api/price-monitors'],
  ]) {
    assert.equal((await srv.req(m, url, body, srv.tokens.admin)).status, 403, `Expected ${m} ${url} 403`);
  }
});

test('inventory_lite empty-supplier full loop: PR -> fixed approve -> add/edit 2 suppliers -> split PO -> approve -> inbound receipt', async t => {
  const srv = await startLiteServer(t);
  // Enable fixed approval flow with appr_1
  await srv.ok('PUT', '/api/purchase-request-flow', {
    fixedMode: true,
    steps: [{ name: '主管审批', mode: 'all', approvers: ['appr_1'] }],
    fallbackSteps: [],
  }, srv.tokens.admin);

  // Confirm starts with ZERO suppliers
  assert.deepEqual((await srv.ok('GET', '/api/data', undefined, srv.tokens.purMgr)).data.suppliers, []);

  // Ordinary applicant creates & submits PR cleanly with 0 suppliers
  const pr = await srv.ok('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(),
    purpose: '空供应商场景请购',
    items: [{ productId: srv.prod.id, qty: 10 }],
  }, srv.tokens.reqA);
  const sub = await srv.ok('POST', `/api/purchase-requests/${pr.id}/actions/submit`, { idempotencyKey: crypto.randomUUID(), version: pr.version }, srv.tokens.reqA);
  const appr = await srv.ok('POST', `/api/purchase-requests/${pr.id}/actions/approve`, { idempotencyKey: crypto.randomUUID(), version: sub.version }, srv.tokens.appr1);
  assert.equal(appr.status, '批准');

  // Authorized procurement user adds 2 suppliers & edits 1 without leaving inventory_lite
  const s1 = await srv.ok('POST', '/api/suppliers', { name: '合成钢材供应商甲', contact: '张甲', phone: '13700001111' }, srv.tokens.purMgr);
  const s2 = await srv.ok('POST', '/api/suppliers', { name: '合成五金供应商乙', contact: '李乙', phone: '13700002222' }, srv.tokens.purMgr);
  const s1Ed = await srv.ok('PUT', `/api/suppliers/${s1.id}`, { ...s1, phone: '13700009999' }, srv.tokens.purMgr);
  assert.equal(s1Ed.phone, '13700009999');

  // Verify price masking preserved for user without inv.cost (partyU)
  const dParty = await srv.ok('GET', '/api/data', undefined, srv.tokens.partyU);
  assert.equal(dParty.data.suppliers.find(x => x.id === s1.id).prices, undefined);

  // Split approved PR across 2 suppliers (qty 4 + qty 6)
  const po1 = await srv.ok('POST', '/api/purchase-requests/convert', {
    idempotencyKey: crypto.randomUUID(),
    supplierId: s1.id,
    sources: [{ requestId: pr.id, lineId: pr.items[0].lineId, version: appr.version, qty: 4, price: 18, supplierId: s1.id }],
  }, srv.tokens.purMgr);
  const midPr = await srv.ok('GET', `/api/purchase-requests/${pr.id}`, undefined, srv.tokens.purMgr);
  const po2 = await srv.ok('POST', '/api/purchase-requests/convert', {
    idempotencyKey: crypto.randomUUID(),
    supplierId: s2.id,
    sources: [{ requestId: pr.id, lineId: pr.items[0].lineId, version: midPr.version, qty: 6, price: 19, supplierId: s2.id }],
  }, srv.tokens.purMgr);
  assert.equal(po1.supplierId, s1.id);
  assert.equal(po2.supplierId, s2.id);

  // Admin approves both POs (or pur_mgr if purchase.approve granted) & pur_mgr receives inbound stock
  const po1App = await srv.ok('POST', `/api/orders/purchase/${po1.id}/approve`, {}, srv.tokens.admin);
  const po2App = await srv.ok('POST', `/api/orders/purchase/${po2.id}/approve`, {}, srv.tokens.admin);
  assert.equal(po1App.status, '已审核');
  assert.equal(po2App.status, '已审核');
  await srv.ok('POST', `/api/orders/purchase/${po1.id}/receive`, { items: [{ productId: srv.prod.id, qty: 4 }] }, srv.tokens.purMgr);
  await srv.ok('POST', `/api/orders/purchase/${po2.id}/receive`, { items: [{ productId: srv.prod.id, qty: 6 }] }, srv.tokens.purMgr);

  // Verify stock updated accurately to 10 & suppliers preserved
  const dAfter = await srv.ok('GET', '/api/data', undefined, srv.tokens.purMgr);
  const prodAfter = dAfter.data.products.find(x => x.id === srv.prod.id);
  assert.equal(prodAfter.stock, 10);
  assert.equal(dAfter.data.purchases.find(x => x.id === po1.id).supplierId, s1.id);
  assert.equal(dAfter.data.purchases.find(x => x.id === po2.id).supplierId, s2.id);
});

test('inventory_lite multi-company tenant isolation: suppliers do not leak across companies', async t => {
  const srvA = await startLiteServer(t);
  const srvB = await startLiteServer(t);
  await srvA.ok('POST', '/api/suppliers', { name: 'A公司专属供应商', contact: '甲', phone: '13600001111' }, srvA.tokens.purMgr);
  const dB = await srvB.ok('GET', '/api/data', undefined, srvB.tokens.purMgr);
  assert.deepEqual(dB.data.suppliers, []);
});

test('inventory_lite reuses complete original supplier module: special purchase prices allowed for purchase+inv.cost, hidden customer prices/finance stay 403', async t => {
  const srv = await startLiteServer(t);
  // Create a purchase user WITHOUT inv.cost to verify cost permission guard
  const rPurNoCost = await srv.ok('POST', '/api/roles', { name: '无成本采购员', perms: ['purchase', 'inv.view'] }, srv.tokens.admin);
  await srv.ok('POST', '/api/users', { username: 'pur_nocost', name: '无成本采购', password: 'Password123!', roleId: rPurNoCost.id }, srv.tokens.admin);
  const purNoCostTok = await srv.login('pur_nocost', 'Password123!');

  const sup = await srv.ok('POST', '/api/suppliers', { name: '专属价供应商', contact: '赵六', phone: '13500008888' }, srv.tokens.purMgr);
  // Authorized purchase+inv.cost user saves & imports supplier special prices inside inventory_lite
  const putPrice = await srv.ok('PUT', `/api/prices/suppliers/${sup.id}`, { prices: { [srv.prod.id]: 15.5 } }, srv.tokens.purMgr);
  assert.equal(putPrice.prices[srv.prod.id], 15.5);
  const impPrice = await srv.ok('POST', '/api/prices/suppliers/import', {
    rows: [{ party: '专属价供应商', product: 'STL-01', price: 16.25 }],
  }, srv.tokens.admin);
  assert.equal(impPrice.rows, 1);

  // Authorized user sees prices & purchaseParties does NOT leak hidden customers
  const dPur = await srv.ok('GET', '/api/data', undefined, srv.tokens.purMgr);
  assert.equal(dPur.data.suppliers.find(x => x.id === sup.id).prices[srv.prod.id], 16.25);
  assert.deepEqual(dPur.data.purchaseParties || [], [], 'Hidden customers must not leak through purchaseParties in inventory_lite');

  // Purchase user WITHOUT inv.cost gets 403 on supplier special prices & prices stripped from /api/data
  assert.equal((await srv.req('PUT', `/api/prices/suppliers/${sup.id}`, { prices: { [srv.prod.id]: 1 } }, purNoCostTok)).status, 403);
  assert.equal((await srv.req('POST', '/api/prices/suppliers/import', { rows: [{ party: '专属价供应商', product: 'STL-01', price: 1 }] }, purNoCostTok)).status, 403);
  const dNoCost = await srv.ok('GET', '/api/data', undefined, purNoCostTok);
  assert.equal(dNoCost.data.suppliers.find(x => x.id === sup.id).prices, undefined);

  // parties-only user & PR applicant strictly get 403 on supplier special prices
  assert.equal((await srv.req('PUT', `/api/prices/suppliers/${sup.id}`, { prices: { [srv.prod.id]: 1 } }, srv.tokens.partyU)).status, 403);
  assert.equal((await srv.req('POST', '/api/prices/suppliers/import', { rows: [{ party: '专属价供应商', product: 'STL-01', price: 1 }] }, srv.tokens.partyU)).status, 403);
  assert.equal((await srv.req('PUT', `/api/prices/suppliers/${sup.id}`, { prices: { [srv.prod.id]: 1 } }, srv.tokens.reqA)).status, 403);

  // Cross-module endpoints remain strictly 403 even for admin inside inventory_lite
  for (const [m, url, body] of [
    ['PUT', '/api/prices/customers/c1', { prices: {} }],
    ['POST', '/api/prices/customers/import', { rows: [] }],
    ['GET', '/api/price-monitors', undefined],
    ['POST', '/api/party-payments', {}],
    ['POST', '/api/customers', { name: '阻断客户' }],
    ['POST', '/api/import/parties', { type: 'customers', rows: [{ name: '阻断' }] }],
    ['GET', '/api/orders/sales', undefined],
    ['POST', '/api/finance', {}],
    ['GET', '/api/production-orders', undefined],
  ]) {
    assert.equal((await srv.req(m, url, body, srv.tokens.admin)).status, 403, `Expected ${m} ${url} 403 in inventory_lite`);
  }

  // Delete supplier works under original permissions
  const sup2 = await srv.ok('POST', '/api/suppliers', { name: '临时供应商', contact: '钱七', phone: '13500009999' }, srv.tokens.purMgr);
  await srv.ok('DELETE', `/api/suppliers/${sup2.id}`, undefined, srv.tokens.purMgr);
  const dAfter = await srv.ok('GET', '/api/data', undefined, srv.tokens.purMgr);
  assert.ok(!dAfter.data.suppliers.some(x => x.id === sup2.id));
});
