import test from 'node:test';
import assert from 'node:assert/strict';
import { start } from './helpers/open-api.mjs';

test('#58 multi-store scheme A: store metadata, strict per-store isolation across orders/stock/finance/products, and cross-store 403', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'],
    orderApprove: { sales: false, purchase: false },
    docApprove: { in: false, out: false },
  });

  // Create Store A and Store B
  const storeA = await h.ok('POST', '/api/warehouses', { name: '城东门店', kind: 'store', code: 'ST01', address: '东路1号', phone: '13811110001' });
  const storeB = await h.ok('POST', '/api/warehouses', { name: '城西门店', kind: 'store', code: 'ST02', address: '西路2号', phone: '13811110002' });
  assert.equal(storeA.kind, 'store');
  assert.equal(storeA.address, '东路1号');

  // Create product with stock in Store A (10) and Store B (25)
  const prod = await h.ok('POST', '/api/products', { sku: 'ST-P1', name: '门店商品', unit: '个', cost: 10, price: 30, stock: 10, wh: storeA.id });
  await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', date: '2026-12-10', wh: storeB.id, items: [{ productId: prod.id, unit: '个', qty: 25, price: 10 }] });

  const cust = await h.ok('POST', '/api/customers', { name: '通用客户', contact: '李', phone: '13900001234' });
  const soA = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-10', storeId: storeA.id, items: [{ productId: prod.id, unit: '个', qty: 2, price: 30 }] });
  const soB = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-10', storeId: storeB.id, items: [{ productId: prod.id, unit: '个', qty: 3, price: 30 }] });
  await h.ok('POST', '/api/finance', { date: '2026-12-10', type: 'income', category: '其他收入', amount: 100, storeId: storeA.id, note: 'A店杂收' });
  await h.ok('POST', '/api/finance', { date: '2026-12-10', type: 'income', category: '其他收入', amount: 200, storeId: storeB.id, note: 'B店杂收' });

  // Create clerk role & user restricted to Store A
  const role = await h.ok('POST', '/api/roles', {
    name: '门店店员',
    perms: ['inv.view', 'inv.in', 'inv.out', 'prod.view', 'sales', 'parties', 'parties.all', 'finance', 'reports'],
  });
  const user = await h.ok('POST', '/api/users', { username: 'clerk_a', name: '东店小王', password: 'Password123!', roleId: role.id });
  await h.ok('PUT', '/api/settings/store-scopes', { roles: {}, users: { [user.id]: [storeA.id] } });

  // Log in as clerk_a
  const loginRes = await fetch(h.base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'clerk_a', password: 'Password123!' }),
  });
  assert.equal(loginRes.status, 200);
  const clerkToken = (await loginRes.json()).token;

  // 1) Visible data strictly isolated to Store A
  const clerkData = (await h.admin('GET', '/api/data', undefined, clerkToken)).data;
  assert.deepEqual(clerkData.user.allowedStores, [storeA.id]);
  assert.deepEqual(clerkData.data.warehouses.map(w => w.id), [storeA.id]);
  assert.deepEqual(clerkData.data.sales.map(o => o.id), [soA.id]);
  assert.equal(clerkData.data.products.find(p => p.id === prod.id).stock, 10, 'Store A clerk must see only Store A stock (10), not Store B (25)');
  assert.ok(clerkData.data.finance.every(f => f.storeId === storeA.id));
  assert.ok(!clerkData.data.finance.some(f => f.note === 'B店杂收'));

  // 2) Cross-store writes & actions blocked with 403
  const crossOrder = await h.admin('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-10', storeId: storeB.id, items: [{ productId: prod.id, unit: '个', qty: 1, price: 30 }] }, clerkToken);
  assert.equal(crossOrder.status, 403);
  const crossPay = await h.admin('POST', `/api/orders/sales/${soB.id}/pay`, { amount: 10 }, clerkToken);
  assert.equal(crossPay.status, 403);
  const crossDoc = await h.admin('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', date: '2026-12-10', wh: storeB.id, items: [{ productId: prod.id, unit: '个', qty: 1, price: 10 }] }, clerkToken);
  assert.equal(crossDoc.status, 403);
  const crossFin = await h.admin('POST', '/api/finance', { date: '2026-12-10', type: 'income', category: '其他收入', amount: 50, storeId: storeB.id }, clerkToken);
  assert.equal(crossFin.status, 403);

  // 3) Own store writes & pay succeed and tag storeId
  const ownOrder = await h.admin('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-10', items: [{ productId: prod.id, unit: '个', qty: 1, price: 30 }] }, clerkToken);
  assert.equal(ownOrder.status, 200);
  assert.equal(ownOrder.data.storeId, storeA.id);
  const ownPay = await h.admin('POST', `/api/orders/sales/${ownOrder.data.id}/pay`, { amount: 30 }, clerkToken);
  assert.equal(ownPay.status, 200);

  // 4) Admin still sees all stores and combined stock (35)
  const adminData = (await h.ok('GET', '/api/data')).data;
  assert.equal(adminData.products.find(p => p.id === prod.id).stock, 35);
  assert.ok(adminData.sales.some(o => o.id === soB.id));
});
