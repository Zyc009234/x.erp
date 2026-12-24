import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';

const ROOT = new URL('..', import.meta.url).pathname;
const SERVER = path.join(ROOT, 'src/server.js');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

async function startServer(t, existingDir = null) {
  const dir = existingDir || fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-139-'));
  const port = 19300 + Math.floor(Math.random() * 500);
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, XERP_NO_OPEN: '1' },
    stdio: 'ignore',
  });
  const stop = () => { try { child.kill('SIGTERM'); } catch {} };
  t.after(() => {
    stop();
    if (!existingDir) try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  const req = async (method, p, body, token = '') => {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(base + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const txt = await r.text();
    let data = null;
    try { data = JSON.parse(txt); } catch { data = txt; }
    return { status: r.status, data };
  };
  const login = async (username, password) => {
    const r = await req('POST', '/api/login', { username, password });
    assert.equal(r.status, 200, 'login failed: ' + JSON.stringify(r.data));
    return r.data.token;
  };
  const adminToken = await login('admin', 'admin123');
  if (!existingDir) {
    const s = await req('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'],
      orderApprove: { sales: false, purchase: false },
    }, adminToken);
    assert.equal(s.status, 200);
  }
  return { dir, base, req, login, adminToken, stop };
}

let seq = 1;
const uid = (p = 'k') => `${p}_${Date.now()}_${seq++}`;

test('#139 T01 & T02: supplierPrice=3.8 vs inventoryCost=4.2608 defaults to 3.8; 10 consecutive freighted batches never compound freight into next purchase quote', async t => {
  const { req, adminToken } = await startServer(t);
  const sup = (await req('POST', '/api/suppliers', { name: '稳定供货商A' }, adminToken)).data;
  const prod = (await req('POST', '/api/products', {
    name: '精密电机', sku: 'MTR-139', unit: '个',
    supplierPrice: 3.8, cost: 4.2608, price: 8.5, stock: 100,
  }, adminToken)).data;
  assert.ok(prod.id);

  // T01: quote-preview must return 3.8 (product_supplier_price), NOT 4.2608 (inventoryCost)
  const q0 = await req('POST', '/api/purchase/quote-preview', { productId: prod.id, supplierId: sup.id, unit: '个' }, adminToken);
  assert.equal(q0.status, 200);
  assert.equal(q0.data.items[0].suggestedPrice, 3.8);
  assert.equal(q0.data.items[0].priceSource, 'product_supplier_price');
  assert.equal(q0.data.items[0].inventoryCost, 4.2608);
  assert.equal(q0.data.items[0].salePrice, 8.5);

  // T02: 10 consecutive purchase orders with bare price 3.8 + freight 50 per batch, received into stock
  for (let b = 1; b <= 10; b++) {
    const q = (await req('POST', '/api/purchase/quote-preview', { productId: prod.id, supplierId: sup.id, unit: '个' }, adminToken)).data.items[0];
    assert.equal(q.suggestedPrice, 3.8, `batch ${b}: suggested bare price must remain 3.8, not inflated by prior freight`);
    if (b > 1) assert.equal(q.priceSource, 'last_purchase');

    const poRes = await req('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-23',
      items: [{ productId: prod.id, unit: '个', qty: 100, price: q.suggestedPrice, freight: 50, priceSource: q.priceSource }],
      landedCost: 50, landedMethod: 'qty',
    }, adminToken);
    assert.equal(poRes.status, 200, `batch ${b} PO failed: ${JSON.stringify(poRes.data)}`);
    assert.equal(poRes.data.items[0].supplierUnitPrice, 3.8);

    const inb = await req('POST', `/api/orders/purchase/${poRes.data.id}/inbound`, {}, adminToken);
    assert.equal(inb.status, 200, `batch ${b} inbound failed: ${JSON.stringify(inb.data)}`);
  }

  // Verify inventory cost is indeed > 3.8 (reflecting freight), while next quote is STILL 3.8
  const qAfter = (await req('POST', '/api/purchase/quote-preview', { productId: prod.id, supplierId: sup.id, unit: '个' }, adminToken)).data.items[0];
  assert.ok(qAfter.inventoryCost > 4.2, `expected freighted inventory cost > 4.2, got ${qAfter.inventoryCost}`);
  assert.equal(qAfter.suggestedPrice, 3.8);
});

test('#139 T03 & ordinary PO: supplier quote priority (special > last_purchase > supplierPrice > empty, NEVER p.cost) & manual-edit confirm on supplier switch', async t => {
  const { req, adminToken } = await startServer(t);
  const supA = (await req('POST', '/api/suppliers', { name: '供应商A' }, adminToken)).data;
  const supB = (await req('POST', '/api/suppliers', { name: '供应商B' }, adminToken)).data;
  const supC = (await req('POST', '/api/suppliers', { name: '供应商C' }, adminToken)).data;

  const pWithSup = (await req('POST', '/api/products', {
    name: '带裸价商品', sku: 'P-SUP', unit: '个', supplierPrice: 3.8, cost: 5.5, price: 9,
  }, adminToken)).data;
  const pNoSup = (await req('POST', '/api/products', {
    name: '无裸价商品', sku: 'P-NOSUP', unit: '个', cost: 6.6, price: 12,
  }, adminToken)).data;

  // Set supplier A special price = 3.5 via /api/prices/suppliers/:id
  const upSupA = await req('PUT', `/api/prices/suppliers/${supA.id}`, { prices: { [pWithSup.id]: 3.5 } }, adminToken);
  assert.equal(upSupA.status, 200);

  // Create a valid PO for supplier B at bare price 3.9
  const poB = await req('POST', '/api/orders/purchase', {
    partyId: supB.id, date: '2026-12-23',
    items: [{ productId: pWithSup.id, unit: '个', qty: 10, price: 3.9, priceSource: 'manual' }],
  }, adminToken);
  assert.equal(poB.status, 200);

  const qRes = await req('POST', '/api/purchase/quote-preview', {
    items: [
      { productId: pWithSup.id, supplierId: supA.id, unit: '个' },
      { productId: pWithSup.id, supplierId: supB.id, unit: '个' },
      { productId: pWithSup.id, supplierId: supC.id, unit: '个' },
      { productId: pNoSup.id, supplierId: supC.id, unit: '个' },
    ],
  }, adminToken);
  assert.equal(qRes.status, 200);
  const [qa, qb, qc, qempty] = qRes.data.items;
  assert.equal(qa.suggestedPrice, 3.5);
  assert.equal(qa.priceSource, 'supplier_special');
  assert.equal(qb.suggestedPrice, 3.9);
  assert.equal(qb.priceSource, 'last_purchase');
  assert.equal(qc.suggestedPrice, 3.8);
  assert.equal(qc.priceSource, 'product_supplier_price');
  assert.equal(qempty.suggestedPrice, null, 'product with only p.cost=6.6 and no supplierPrice must stay null');
  assert.equal(qempty.priceSource, '');

  // Ordinary purchase order: zero price rejected when requireZeroPriceReason=true without reason, allowed with reason
  const badZeroPo = await req('POST', '/api/orders/purchase', {
    partyId: supA.id, date: '2026-12-23', requireZeroPriceReason: true,
    items: [{ productId: pNoSup.id, unit: '个', qty: 2, price: 0 }],
  }, adminToken);
  assert.equal(badZeroPo.status, 400);
  assert.match(badZeroPo.data.error, /零价原因/);

  const okZeroPo = await req('POST', '/api/orders/purchase', {
    partyId: supA.id, date: '2026-12-23', requireZeroPriceReason: true,
    items: [{ productId: pNoSup.id, unit: '个', qty: 2, price: 0, zeroPriceReason: '供应商赠品' }],
  }, adminToken);
  assert.equal(okZeroPo.status, 200);
  assert.equal(okZeroPo.data.items[0].zeroPriceReason, '供应商赠品');
  assert.equal(okZeroPo.data.items[0].supplierUnitPrice, 0);
});

test('#139 T04 & T05: warehouse no-price requisition -> approve -> confirm convert (zero-price guard, exchangeRateSnapshot, multi-supplier split, partial convert & boundary guards)', async t => {
  const { req, login, adminToken } = await startServer(t);
  const supA = (await req('POST', '/api/suppliers', { name: '拆单供应商甲' }, adminToken)).data;
  const supB = (await req('POST', '/api/suppliers', { name: '拆单供应商乙' }, adminToken)).data;
  const p1 = (await req('POST', '/api/products', { name: '电阻R1', sku: 'R-01', unit: '个', supplierPrice: 1.2, cost: 1.8, price: 3.0 }, adminToken)).data;
  const p2 = (await req('POST', '/api/products', { name: '电容C1', sku: 'C-01', unit: '个', supplierPrice: 2.5, cost: 3.1, price: 6.0 }, adminToken)).data;

  // Create a warehouse role with ONLY purchase.request + inv.view + prod.view (NO purchase.request.price, NO inv.cost)
  const roleWh = (await req('POST', '/api/roles', {
    name: '无金额请购仓管', perms: ['inv.view', 'prod.view', 'purchase.request'],
  }, adminToken)).data;
  assert.ok(roleWh.id);
  const uWh = await req('POST', '/api/users', { username: 'wh_noprice', name: '仓库小王', password: 'pw123456', roleId: roleWh.id }, adminToken);
  assert.equal(uWh.status, 200);
  const whToken = await login('wh_noprice', 'pw123456');

  // T04: warehouse submits requisition WITHOUT price (even if someone tries to inject estimatedPrice, server strips it!)
  const prCreate = await req('POST', '/api/purchase-requests', {
    purpose: '仓库补货请购', date: '2026-12-23', idempotencyKey: uid('pr'),
    items: [
      { productId: p1.id, qty: 100, estimatedPrice: 999 },
      { productId: p2.id, qty: 50 },
    ],
  }, whToken);
  assert.equal(prCreate.status, 200);
  assert.equal(prCreate.data.priceHidden, true);
  assert.equal(prCreate.data.items[0].estimatedPrice, null);

  // Admin checks DB: injected price 999 was ignored (saved as null)
  const prAdminCheck = (await req('GET', `/api/purchase-requests/${prCreate.data.id}`, undefined, adminToken)).data;
  assert.equal(prAdminCheck.items[0].estimatedPrice, null);
  assert.equal(prAdminCheck.items[1].estimatedPrice, null);

  // Submit & approve
  const sub = await req('POST', `/api/purchase-requests/${prCreate.data.id}/actions/submit`, {
    version: prCreate.data.version, idempotencyKey: uid('sub'), steps: [{ name: '审批', approvers: ['admin'], mode: 'all' }],
  }, whToken);
  assert.equal(sub.status, 200);
  assert.equal(sub.data.priceHidden, true);
  assert.equal(sub.data.items[0].estimatedPrice, null);

  const app = await req('POST', `/api/purchase-requests/${prCreate.data.id}/actions/approve`, {
    version: sub.data.version, idempotencyKey: uid('app'),
  }, adminToken);
  assert.equal(app.status, 200);
  assert.equal(app.data.status, '批准');

  // T04: confirmMode with empty price MUST fail with helpful guidance
  const emptyPriceConv = await req('POST', '/api/purchase-requests/convert', {
    confirmMode: true, supplierId: supA.id, idempotencyKey: uid('conv_empty'),
    sources: [{ requestId: app.data.id, lineId: app.data.items[0].lineId, version: app.data.version, qty: 40, price: '' }],
  }, adminToken);
  assert.equal(emptyPriceConv.status, 400);
  assert.match(emptyPriceConv.data.error, /供应商单价/);

  // T04: confirmMode with 0 price and NO zeroPriceReason MUST fail
  const zeroNoReason = await req('POST', '/api/purchase-requests/convert', {
    confirmMode: true, supplierId: supA.id, idempotencyKey: uid('conv_zero'),
    sources: [{ requestId: app.data.id, lineId: app.data.items[0].lineId, version: app.data.version, qty: 40, price: 0 }],
  }, adminToken);
  assert.equal(zeroNoReason.status, 400);
  assert.match(zeroNoReason.data.error, /零价原因/);

  // T05: Multi-supplier split in ONE convert call + partial qty on p1 (40/100) + full qty on p2 (50/50) + exchangeRateSnapshot 9.65
  const splitConv = await req('POST', '/api/purchase-requests/convert', {
    confirmMode: true, supplierId: supA.id, exchangeRateSnapshot: 9.65, idempotencyKey: uid('conv_split'),
    sources: [
      { requestId: app.data.id, lineId: app.data.items[0].lineId, version: app.data.version, qty: 40, supplierId: supA.id, price: 1.25, priceSource: 'manual', freight: 12 },
      { requestId: app.data.id, lineId: app.data.items[1].lineId, version: app.data.version, qty: 50, supplierId: supB.id, price: 2.4, priceSource: 'manual', freight: 20 },
    ],
  }, adminToken);
  assert.equal(splitConv.status, 200, JSON.stringify(splitConv.data));
  assert.equal(splitConv.data.count, 2);
  assert.equal(splitConv.data.orders.length, 2);
  const po1 = splitConv.data.orders.find(o => o.supplierId === supA.id);
  const po2 = splitConv.data.orders.find(o => o.supplierId === supB.id);
  assert.ok(po1 && po2);
  assert.equal(po1.exchangeRateSnapshot, 9.65);
  assert.equal(po1.items[0].supplierUnitPrice, 1.25);
  assert.equal(po1.items[0].salePriceSnapshot, 3);
  assert.equal(po2.items[0].supplierUnitPrice, 2.4);
  assert.equal(po2.items[0].salePriceSnapshot, 6);

  // Verify remaining quantities: p1 has 60 left, p2 has 0 left
  const prMid = (await req('GET', `/api/purchase-requests/${app.data.id}`, undefined, adminToken)).data;
  assert.equal(prMid.execution, '部分转');
  assert.equal(prMid.items[0].allocatedQty, 40);
  assert.equal(prMid.items[0].remainingQty, 60);
  assert.equal(prMid.items[1].allocatedQty, 50);
  assert.equal(prMid.items[1].remainingQty, 0);

  // Over-allocation must be blocked (trying 61 when only 60 remaining)
  const overConv = await req('POST', '/api/purchase-requests/convert', {
    confirmMode: true, supplierId: supA.id, idempotencyKey: uid('conv_over'),
    sources: [{ requestId: app.data.id, lineId: app.data.items[0].lineId, version: app.data.version, qty: 61, price: 1.25 }],
  }, adminToken);
  assert.equal(overConv.status, 400);

  // Convert remaining 60 as genuine gift with zeroPriceReason
  const restConv = await req('POST', '/api/purchase-requests/convert', {
    confirmMode: true, supplierId: supB.id, idempotencyKey: uid('conv_rest'),
    sources: [{ requestId: app.data.id, lineId: app.data.items[0].lineId, version: app.data.version, qty: 60, price: 0, zeroPriceReason: '供应商赠送样品' }],
  }, adminToken);
  assert.equal(restConv.status, 200);
  assert.equal(restConv.data.items[0].zeroPriceReason, '供应商赠送样品');

  const prDone = (await req('GET', `/api/purchase-requests/${app.data.id}`, undefined, adminToken)).data;
  assert.equal(prDone.execution, '全部转');
  assert.equal(prDone.items[0].remainingQty, 0);

  // Lock protection: after po1 is received, editing price on po1 must be rejected
  const inb1 = await req('POST', `/api/orders/purchase/${po1.id}/inbound`, {}, adminToken);
  assert.equal(inb1.status, 200);
  const editPaidLocked = await req('PUT', `/api/orders/purchase/${po1.id}`, {
    ...po1, version: po1.version,
    items: [{ ...po1.items[0], price: 9.99 }],
  }, adminToken);
  assert.notEqual(editPaidLocked.status, 200);
});

test('#139 permission masking: no-price user editing historical priced requisition NEVER wipes existing estimatedPrice; /api/data & /api/purchase-requests strip prices', async t => {
  const { req, login, adminToken } = await startServer(t);
  const p1 = (await req('POST', '/api/products', { name: '保密物料', sku: 'SEC-01', unit: '个', supplierPrice: 15, cost: 18, price: 30 }, adminToken)).data;

  // Create a role WITH purchase.request + purchase.request.price first, create a priced draft, then revoke purchase.request.price
  const roleA = (await req('POST', '/api/roles', {
    name: '可调价请购员', perms: ['inv.view', 'prod.view', 'purchase.request', 'purchase.request.price'],
  }, adminToken)).data;
  const uA = await req('POST', '/api/users', { username: 'req_editor', name: '请购员A', password: 'pw123456', roleId: roleA.id }, adminToken);
  assert.equal(uA.status, 200);
  const tokA = await login('req_editor', 'pw123456');

  const pr = (await req('POST', '/api/purchase-requests', {
    purpose: '带估价历史草稿', date: '2026-12-23', idempotencyKey: uid('pr_hist'),
    items: [{ productId: p1.id, qty: 10, estimatedPrice: 15.5, taxMode: 'inclusive', taxRate: 13, deductible: true }],
  }, tokA)).data;
  assert.equal(pr.items[0].estimatedPrice, 15.5);

  // Now revoke purchase.request.price from roleA
  const updRole = await req('PUT', `/api/roles/${roleA.id}`, {
    name: '可调价请购员', descr: '无价权请购', perms: ['inv.view', 'prod.view', 'purchase.request'],
  }, adminToken);
  assert.equal(updRole.status, 200, JSON.stringify(updRole.data));

  // Check /api/data and /api/purchase-requests both hide estimatedPrice
  const dataRes = await req('GET', '/api/data', undefined, tokA);
  assert.equal(dataRes.status, 200);
  const dataPr = (dataRes.data.data.purchaseRequests || []).find(x => x.id === pr.id);
  if (dataPr) assert.equal(dataPr.items[0].estimatedPrice, undefined);

  const listRes = await req('GET', '/api/purchase-requests', undefined, tokA);
  assert.equal(listRes.status, 200);
  const viewPr = listRes.data.find(x => x.id === pr.id);
  assert.equal(viewPr.priceHidden, true);
  assert.equal(viewPr.items[0].estimatedPrice, null);
  assert.equal(viewPr.items[0].taxMode, undefined);

  // No-price user edits quantity 10 -> 12 without sending price fields
  const edited = await req('PUT', `/api/purchase-requests/${pr.id}`, {
    purpose: '无价权修改数量', date: '2026-12-23', version: viewPr.version, idempotencyKey: uid('pr_edit'),
    items: [{ lineId: viewPr.items[0].lineId, productId: p1.id, qty: 12 }],
  }, tokA);
  assert.equal(edited.status, 200);
  assert.equal(edited.data.items[0].qty, 12);
  assert.equal(edited.data.items[0].estimatedPrice, null);

  // Admin verifies historical estimatedPrice=15.5 and tax settings were PRESERVED!
  const adminView = (await req('GET', `/api/purchase-requests/${pr.id}`, undefined, adminToken)).data;
  assert.equal(adminView.items[0].qty, 12);
  assert.equal(adminView.items[0].estimatedPrice, 15.5);
  assert.equal(adminView.items[0].taxMode, 'inclusive');
  assert.equal(adminView.items[0].taxRate, 13);
  assert.equal(adminView.items[0].deductible, true);
});

test('#139 upgrade migration: existing role with purchase.request + purchase auto-receives purchase.request.price on restart, pure warehouse role does NOT', async t => {
  const s1 = await startServer(t);
  const rLegacyBuyer = (await s1.req('POST', '/api/roles', {
    name: '老采购员角色', perms: ['inv.view', 'prod.view', 'purchase', 'purchase.request'],
  }, s1.adminToken)).data;
  const rPureWh = (await s1.req('POST', '/api/roles', {
    name: '纯仓库请购角色', perms: ['inv.view', 'prod.view', 'purchase.request'],
  }, s1.adminToken)).data;
  s1.stop();
  await new Promise(r => setTimeout(r, 300));

  // Clear migration flag in SQLite to simulate upgrading from v3.0.6 -> new version
  const { DatabaseSync } = await import('node:sqlite');
  const dbPath = path.join(s1.dir, 'erp.db');
  const sqlite = new DatabaseSync(dbPath);
  sqlite.prepare("DELETE FROM meta WHERE key = 'prPricePerm20261223'").run();
  sqlite.close();

  const s2 = await startServer(t, s1.dir);
  const roles = (await s2.req('GET', '/api/roles', undefined, s2.adminToken)).data;
  const buyerAfter = roles.find(r => r.id === rLegacyBuyer.id);
  const whAfter = roles.find(r => r.id === rPureWh.id);
  assert.ok(buyerAfter.perms.includes('purchase.request.price'), 'legacy buyer role should auto-receive purchase.request.price');
  assert.ok(!whAfter.perms.includes('purchase.request.price'), 'pure warehouse request role must NOT receive purchase.request.price');
});

test('#139 frontend purchaseSuggestedQuote helper & exportDemandDetailList masking in VM', () => {
  const start = HTML.indexOf('const canPrPrice =');
  const end = HTML.indexOf('async function exportDemandDetailList(', start);
  assert.ok(start > 0 && end > start);
  const src = HTML.slice(start, end);

  const ctx = {
    isAdmin: () => false,
    can: () => false,
    rateOf: (p, u) => (u === '箱' ? 10 : 1),
    specialPrice: (_kind, supId, pid) => (supId === 'supA' && pid === 'p1' ? 3.5 : null),
    db: {
      purchases: [
        { no: 'CG001', date: '2026-12-20', status: '已入库', supplierId: 'supB', items: [{ productId: 'p1', price: 3.9, supplierUnitPrice: 3.9 }] },
        { no: 'CG002', date: '2026-12-22', status: '已作废', supplierId: 'supB', items: [{ productId: 'p1', price: 9.9, supplierUnitPrice: 9.9 }] },
      ],
    },
  };
  vm.createContext(ctx);
  vm.runInContext(src + '\nthis.__exports = { canPrPrice, purchaseSuggestedQuote };', ctx);

  const p1 = { id: 'p1', unit: '个', supplierPrice: 3.8, cost: 4.2608, price: 8 };
  const p2 = { id: 'p2', unit: '个', cost: 4.2608, price: 8 };

  assert.equal(ctx.__exports.canPrPrice(), false);
  assert.equal(ctx.__exports.purchaseSuggestedQuote(p1, '个', 'supA').price, 3.5);
  assert.equal(ctx.__exports.purchaseSuggestedQuote(p1, '箱', 'supA').price, 35);
  assert.equal(ctx.__exports.purchaseSuggestedQuote(p1, '个', 'supB').price, 3.9);
  assert.equal(ctx.__exports.purchaseSuggestedQuote(p1, '个', 'supC').price, 3.8);
  assert.equal(ctx.__exports.purchaseSuggestedQuote(p2, '个', 'supC').price, '', 'must NEVER fall back to p.cost=4.2608');
});

test('#139 boundaries: cancelled/closed request blocked, deleted product blocked, cross-store isolation enforced', async t => {
  const { req, login, adminToken } = await startServer(t);
  const sup = (await req('POST', '/api/suppliers', { name: '边界供应商' }, adminToken)).data;
  const pDel = (await req('POST', '/api/products', { name: '待删商品', sku: 'DEL-01', unit: '个', supplierPrice: 5 }, adminToken)).data;
  const whA = (await req('POST', '/api/warehouses', { name: '门店仓A' }, adminToken)).data;
  const whB = (await req('POST', '/api/warehouses', { name: '门店仓B' }, adminToken)).data;
  const duA = (await req('POST', '/api/demand-units', { code: 'DUA', name: '门店A需求部', type: '门店', storeId: whA.id }, adminToken)).data;

  // Create & approve a request for pDel tied to store A
  const rWh = (await req('POST', '/api/roles', { name: 'A店请购', perms: ['inv.view', 'prod.view', 'purchase.request'] }, adminToken)).data;
  const rBuyerB = (await req('POST', '/api/roles', { name: 'B店采购', perms: ['inv.view', 'prod.view', 'purchase', 'purchase.request', 'purchase.request.price'] }, adminToken)).data;
  const uA = (await req('POST', '/api/users', { username: 'u_a_req', name: 'A店员', password: 'pw123456', roleId: rWh.id }, adminToken)).data;
  const uB = (await req('POST', '/api/users', { username: 'u_b_buy', name: 'B店采购', password: 'pw123456', roleId: rBuyerB.id }, adminToken)).data;
  const scRes = await req('PUT', '/api/settings/store-scopes', { roles: {}, users: { [uA.id]: [whA.id], [uB.id]: [whB.id] } }, adminToken);
  assert.equal(scRes.status, 200);
  const tokA = await login('u_a_req', 'pw123456');
  const tokB = await login('u_b_buy', 'pw123456');

  const pr = (await req('POST', '/api/purchase-requests', {
    purpose: 'A店补货', demandUnitId: duA.id, date: '2026-12-23', idempotencyKey: uid('pr_a'),
    items: [{ productId: pDel.id, qty: 5 }],
  }, tokA)).data;
  const sub = (await req('POST', `/api/purchase-requests/${pr.id}/actions/submit`, {
    version: pr.version, idempotencyKey: uid('sub_a'), steps: [{ name: '审批', approvers: ['admin'], mode: 'all' }],
  }, tokA)).data;
  const app = (await req('POST', `/api/purchase-requests/${pr.id}/actions/approve`, {
    version: sub.version, idempotencyKey: uid('app_a'),
  }, adminToken)).data;

  // Cross-store isolation: Store B buyer MUST NOT see or convert Store A's request
  const bView = await req('GET', `/api/purchase-requests/${app.id}`, undefined, tokB);
  assert.equal(bView.status, 403);
  const bConv = await req('POST', '/api/purchase-requests/convert', {
    confirmMode: true, supplierId: sup.id, idempotencyKey: uid('conv_b'),
    sources: [{ requestId: app.id, lineId: app.items[0].lineId, version: app.version, qty: 5, price: 5 }],
  }, tokB);
  assert.equal(bConv.status, 403);

  // Cancel request -> convert must be rejected
  const cancelled = (await req('POST', `/api/purchase-requests/${app.id}/actions/cancel`, {
    version: app.version, idempotencyKey: uid('cancel_a'),
  }, adminToken)).data;
  assert.equal(cancelled.status, '取消');
  const convCancelled = await req('POST', '/api/purchase-requests/convert', {
    confirmMode: true, supplierId: sup.id, idempotencyKey: uid('conv_can'),
    sources: [{ requestId: app.id, lineId: app.items[0].lineId, version: cancelled.version, qty: 5, price: 5 }],
  }, adminToken);
  assert.equal(convCancelled.status, 400);
  assert.match(convCancelled.data.error, /未批准或已关闭/);

  // Approved request whose product is deleted -> convert must fail cleanly
  const pr2 = (await req('POST', '/api/purchase-requests', {
    purpose: '删品测试', date: '2026-12-23', idempotencyKey: uid('pr_del'),
    items: [{ productId: pDel.id, qty: 2 }],
  }, tokA)).data;
  const sub2 = (await req('POST', `/api/purchase-requests/${pr2.id}/actions/submit`, {
    version: pr2.version, idempotencyKey: uid('sub_del'), steps: [{ name: '审批', approvers: ['admin'], mode: 'all' }],
  }, tokA)).data;
  const app2 = (await req('POST', `/api/purchase-requests/${pr2.id}/actions/approve`, {
    version: sub2.version, idempotencyKey: uid('app_del'),
  }, adminToken)).data;
  const delP = await req('DELETE', `/api/products/${pDel.id}`, undefined, adminToken);
  if (delP.status === 200) {
    const convDel = await req('POST', '/api/purchase-requests/convert', {
      confirmMode: true, supplierId: sup.id, idempotencyKey: uid('conv_del'),
      sources: [{ requestId: app2.id, lineId: app2.items[0].lineId, version: app2.version, qty: 2, price: 5 }],
    }, adminToken);
    assert.equal(convDel.status, 400);
    assert.match(convDel.data.error, /已删除/);
  }
});
