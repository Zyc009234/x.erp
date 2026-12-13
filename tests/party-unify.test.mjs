import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
import { start } from './helpers/open-api.mjs';

let h, prod, cust, sup;
const today = new Date().toISOString().slice(0, 10);
const key = () => crypto.randomUUID();

before(async () => {
  h = await start();
  await h.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'],
  });
  prod = await h.ok('POST', '/api/products', { name: '互通商品', unit: '个', price: 100, cost: 60 });
  cust = await h.ok('POST', '/api/customers', {
    name: '既是客户也是供应商有限公司',
    contact: '张总',
    phone: '13800138000',
    address: '上海市浦东新区',
    openingBalance: 500,
    prices: { [prod.id]: 95 },
  });
  sup = await h.ok('POST', '/api/suppliers', { name: '普通供应商A' });
});

after(async () => h?.close());

test('customer can be used in purchase order, inbound, return, PR convert, payment and is delete-protected', async () => {
  // 1. Purchase order with customer id as partyId
  const po = await h.ok('POST', '/api/orders/purchase', {
    partyId: cust.id,
    date: today,
    items: [{ productId: prod.id, qty: 10, price: 50 }],
  });
  assert.equal(po.supplierId, cust.id);

  // 2. Approve & inbound
  await h.ok('POST', `/api/orders/purchase/${po.id}/approve`, {});
  const donePo = await h.ok('POST', `/api/orders/purchase/${po.id}/inbound`, {
    lines: [{ idx: 0, qty: 10 }],
  });
  assert.equal(donePo.status, '已入库');
  const dataAfterIn = (await h.ok('GET', '/api/data')).data;
  const inDoc = dataAfterIn.stockDocs.find(d => d.srcOrderId === po.id);
  assert.ok(inDoc, 'expected inbound stockDoc');
  assert.equal(inDoc.party, cust.name);

  // 3. Supplier payment (party-payments) against the customer's purchase order
  const pay = await h.ok('POST', '/api/party-payments', {
    partyType: 'supplier',
    partyId: cust.id,
    orderId: po.id,
    amount: 200,
    date: today,
    note: '采购付款测试',
  });
  assert.equal(pay.partyId, cust.id);
  assert.equal(pay.partyType, 'supplier');
  const poAfterPay = (await h.ok('GET', '/api/data')).data.purchases.find(x => x.id === po.id);
  assert.equal(poAfterPay.paid, 200);

  // 4. Purchase return using customer id
  const prRet = await h.ok('POST', '/api/orders/purchaseReturn', {
    partyId: cust.id,
    srcId: po.id,
    date: today,
    items: [{ productId: prod.id, qty: 2, price: 50 }],
  });
  assert.equal(prRet.supplierId, cust.id);
  const postedRet = await h.ok('POST', `/api/orders/purchaseReturn/${prRet.id}/post`, { note: '质检退回' });
  assert.equal(postedRet.status, '已出库');

  // 5. Purchase request convert using customer id as supplierId
  const reqRole = await h.ok('POST', '/api/roles', { name: '请购员', perms: ['purchase.request'] });
  await h.ok('POST', '/api/users', { username: 'pr_user', name: '请购员', password: 'testing123', roleId: reqRole.id });
  const prTok = (await h.ok('POST', '/api/login', { username: 'pr_user', password: 'testing123' }, null)).token;
  const pr = await h.ok('POST', '/api/purchase-requests', {
    idempotencyKey: key(),
    purpose: '炒货调拨',
    items: [{ productId: prod.id, qty: 4, estimatedPrice: 48 }],
  }, prTok);
  const sub = await h.ok('POST', `/api/purchase-requests/${pr.id}/actions/submit`, {
    idempotencyKey: key(),
    version: pr.version,
    steps: [{ approvers: ['admin'] }],
  }, prTok);
  const app = await h.ok('POST', `/api/purchase-requests/${pr.id}/actions/approve`, {
    idempotencyKey: key(),
    version: sub.version,
  });
  const po2 = await h.ok('POST', '/api/purchase-requests/convert', {
    idempotencyKey: key(),
    supplierId: cust.id,
    sources: [{ requestId: pr.id, lineId: pr.items[0].lineId, version: app.version, qty: 4 }],
  });
  assert.equal(po2.supplierId, cust.id);

  // 6. Delete protection: customer referenced by purchase order cannot be deleted
  const delRes = await h.admin('DELETE', `/api/customers/${cust.id}`);
  assert.equal(delRes.status, 400);
  assert.match(delRes.data?.error || '', /采购单/);

  // 7. Existing supplier still works normally
  const supPo = await h.ok('POST', '/api/orders/purchase', {
    partyId: sup.id,
    date: today,
    items: [{ productId: prod.id, qty: 1, price: 45 }],
  });
  assert.equal(supPo.supplierId, sup.id);
});

test('pure purchase user sees minimal customer info without sales prices/openingBalance and can order', async () => {
  const role = await h.ok('POST', '/api/roles', { name: '纯采购员', perms: ['purchase'] });
  await h.ok('POST', '/api/users', { username: 'buyer_only', name: '采购小王', password: 'testing123', roleId: role.id });
  const buyerTok = (await h.ok('POST', '/api/login', { username: 'buyer_only', password: 'testing123' }, null)).token;

  const res = await h.ok('GET', '/api/data', undefined, buyerTok);
  assert.ok(!res.data.customers.some(c=>c.id===cust.id));
  const visibleCust = res.data.purchaseParties.find(c=>c.id===cust.id);
  assert.ok(visibleCust, 'purchase user should see customers in /api/data');
  assert.equal(visibleCust.name, cust.name);
  assert.deepEqual(Object.keys(visibleCust).sort(), ['id','name']);
  assert.equal(visibleCust.prices, undefined, 'must not leak customer sales prices');
  assert.equal(visibleCust.openingBalance, undefined, 'must not leak customer openingBalance');

  const po = await h.ok('POST', '/api/orders/purchase', {
    partyId: cust.id,
    date: today,
    items: [{ productId: prod.id, qty: 3, price: 52 }],
  }, buyerTok);
  assert.equal(po.supplierId, cust.id);
});

test('frontend partyById / partyPool / partyName resolve customers on procurement side only', () => {
  const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  const m = html.match(/const partyById = [\s\S]*?const partyName = [^\n]+;/);
  assert.ok(m, 'expected partyById/partyPool/partyName helpers in src/index.html');

  const sandbox = {
    db: {
      suppliers: [{ id: 's1', name: '供应商一' }],
      customers: [{ id: 'c1', name: '客户一' }],
    },
    ORD: {
      purchase: { party: 'suppliers', partyKey: 'supplierId' },
      sales: { party: 'customers', partyKey: 'customerId' },
    },
    byId: (arr, id) => (arr || []).find(x => x.id === id) || null,
  };
  vm.runInNewContext(`${m[0]}; globalThis._exports = { partyById, partyPool, partyName };`, sandbox);
  const { partyById, partyPool, partyName } = sandbox._exports;

  // Suppliers pool includes both suppliers and customers (tagged _fromCustomer)
  const supPool = partyPool('suppliers');
  assert.equal(supPool.length, 2);
  assert.equal(supPool[0].id, 's1');
  assert.equal(supPool[0]._fromCustomer, undefined);
  assert.equal(supPool[1].id, 'c1');
  assert.equal(supPool[1]._fromCustomer, true);

  // Customers pool stays customers only
  const custPool = partyPool('customers');
  assert.equal(custPool.length, 1);
  assert.equal(custPool[0].id, 'c1');

  // partyById falls back to customers for suppliers, not vice versa
  assert.equal(partyById('suppliers', 'c1')?.name, '客户一');
  assert.equal(partyById('suppliers', 's1')?.name, '供应商一');
  assert.equal(partyById('customers', 's1'), null);

  // partyName resolves customer on purchase order
  assert.equal(partyName('purchase', { supplierId: 'c1' }), '客户一');
  assert.equal(partyName('purchase', { supplierId: 's1' }), '供应商一');
});
