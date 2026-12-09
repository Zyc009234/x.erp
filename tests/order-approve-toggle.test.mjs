import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { start } from './helpers/open-api.mjs';

let h, prod, cust, sup;
const today = new Date().toISOString().slice(0, 10);

before(async () => {
  h = await start();
  await h.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'],
  });
  prod = await h.ok('POST', '/api/products', { name: '审核开关商品', unit: '个', price: 100, cost: 50, stock: 50 });
  cust = await h.ok('POST', '/api/customers', { name: '测试客户' });
  sup = await h.ok('POST', '/api/suppliers', { name: '测试供应商' });
});

after(async () => h?.close());

test('purchase order approval toggle OFF allows direct inbound without manual approval (new & existing pending)', async () => {
  // Default: purchase approval is ON -> new PO is 待审核 and cannot inbound directly
  const poPending = await h.ok('POST', '/api/orders/purchase', {
    partyId: sup.id,
    date: today,
    items: [{ productId: prod.id, qty: 5, price: 40 }],
  });
  assert.equal(poPending.status, '待审核');
  const blockedIn = await h.admin('POST', `/api/orders/purchase/${poPending.id}/inbound`, {
    lines: [{ idx: 0, qty: 5 }],
  });
  assert.equal(blockedIn.status, 400);

  // Turn OFF purchase approval via orderApprove (docApprove pattern)
  await h.ok('PUT', '/api/settings', { orderApprove: { purchase: false, sales: false } });

  // Existing 待审核 PO can now inbound directly without manual approve
  const doneOld = await h.ok('POST', `/api/orders/purchase/${poPending.id}/inbound`, {
    lines: [{ idx: 0, qty: 5 }],
  });
  assert.equal(doneOld.status, '已入库');

  // Newly created PO starts as 已审核 and can inbound immediately
  const poAuto = await h.ok('POST', '/api/orders/purchase', {
    partyId: sup.id,
    date: today,
    items: [{ productId: prod.id, qty: 6, price: 42 }],
  });
  assert.equal(poAuto.status, '已审核');

  // Editing an 已审核 PO while toggle is OFF keeps it 已审核
  const poEdited = await h.ok('PUT', `/api/orders/purchase/${poAuto.id}`, {
    partyId: sup.id,
    date: today,
    items: [{ productId: prod.id, qty: 8, price: 42 }],
  });
  assert.equal(poEdited.status, '已审核');

  const doneNew = await h.ok('POST', `/api/orders/purchase/${poAuto.id}/inbound`, {
    lines: [{ idx: 0, qty: 8 }],
  });
  assert.equal(doneNew.status, '已入库');

  // Turn ON purchase approval again -> back to 待审核
  await h.ok('PUT', '/api/settings', { orderApprove: { purchase: true, sales: false } });
  const poOn = await h.ok('POST', '/api/orders/purchase', {
    partyId: sup.id,
    date: today,
    items: [{ productId: prod.id, qty: 2, price: 40 }],
  });
  assert.equal(poOn.status, '待审核');
});

test('sales order approval toggle ON blocks ship until approved; turning OFF allows direct ship', async () => {
  // Turn ON sales approval via orderApprove
  await h.ok('PUT', '/api/settings', { orderApprove: { purchase: true, sales: true } });
  const settings = (await h.ok('GET', '/api/data')).settings;
  assert.equal(settings.orderApprove.sales, true);
  assert.equal(settings.salesApproval, true);

  // New sales order starts as 待审核 and cannot ship directly
  const so1 = await h.ok('POST', '/api/orders/sales', {
    partyId: cust.id,
    date: today,
    items: [{ productId: prod.id, qty: 3, price: 100 }],
  });
  assert.equal(so1.status, '待审核');
  const blockedShip = await h.admin('POST', `/api/orders/sales/${so1.id}/ship`, {});
  assert.equal(blockedShip.status, 400);

  // Approving transitions to 待发货 and allows ship
  const approvedSo = await h.ok('POST', `/api/orders/sales/${so1.id}/approve`, {});
  assert.equal(approvedSo.status, '待发货');
  const shippedSo1 = await h.ok('POST', `/api/orders/sales/${so1.id}/ship`, {});
  assert.equal(shippedSo1.status, '已发货');

  // Create another 待审核 sales order, then turn OFF sales approval -> can ship directly
  const so2 = await h.ok('POST', '/api/orders/sales', {
    partyId: cust.id,
    date: today,
    items: [{ productId: prod.id, qty: 2, price: 100 }],
  });
  assert.equal(so2.status, '待审核');

  await h.ok('PUT', '/api/settings', { orderApprove: { purchase: true, sales: false } });
  const shippedSo2 = await h.ok('POST', `/api/orders/sales/${so2.id}/ship`, {});
  assert.equal(shippedSo2.status, '已发货');

  // New sales order while OFF starts as 待发货
  const so3 = await h.ok('POST', '/api/orders/sales', {
    partyId: cust.id,
    date: today,
    items: [{ productId: prod.id, qty: 1, price: 100 }],
  });
  assert.equal(so3.status, '待发货');
});

test('frontend orderApproveOn helper and settings checkboxes match docApprove pattern', () => {
  const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  const m = html.match(/const orderApproveOn = kind => \{[\s\S]*?\n\};/);
  assert.ok(m, 'expected orderApproveOn helper in src/index.html');
  assert.match(html, /id="apPurchase"/);
  assert.match(html, /id="apSales"/);

  const runHelper = settings => {
    const sandbox = { db: { settings } };
    vm.runInNewContext(`${m[0]}; globalThis._fn = orderApproveOn;`, sandbox);
    return sandbox._fn;
  };

  // Defaults: purchase=true, sales=false
  const defFn = runHelper({});
  assert.equal(defFn('purchase'), true);
  assert.equal(defFn('sales'), false);

  // Legacy salesApproval=true fallback
  const legFn = runHelper({ salesApproval: true });
  assert.equal(legFn('purchase'), true);
  assert.equal(legFn('sales'), true);

  // Explicit orderApprove overrides
  const offFn = runHelper({ orderApprove: { purchase: false, sales: false }, salesApproval: true });
  assert.equal(offFn('purchase'), false);
  assert.equal(offFn('sales'), false);
});
