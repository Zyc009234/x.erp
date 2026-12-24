import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { start } from './helpers/open-api.mjs';

async function createUser(h, username, perms, storeIds = null) {
  const role = await h.ok('POST', '/api/roles', { name: 'r_' + username, perms });
  const u = await h.ok('POST', '/api/users', { username, name: username, password: 'Password123!', roleId: role.id });
  if (storeIds) {
    const prev = await h.ok('GET', '/api/settings/store-scopes');
    await h.ok('PUT', '/api/settings/store-scopes', { roles: prev.roles || {}, users: { ...(prev.users || {}), [u.id]: storeIds } });
  }
  const login = await h.ok('POST', '/api/login', { username, password: 'Password123!' }, null);
  return { user: u, token: login.token };
}

test('Final Audit B2 - B06: stale target replay without poVersion blocked 409; voided idempotencyKey blocked 409', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'], orderApprove: { purchase: false, sales: false } });
    const wh1 = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
    const sup = await h.ok('POST', '/api/suppliers', { name: 'B06供应商' });
    const prod = await h.ok('POST', '/api/products', { name: 'B06件', unit: '个', cost: 10, price: 20 });
    const po = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-10', wh: wh1, storeId: wh1, items: [{ productId: prod.id, qty: 10, price: 10 }] });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: '2026-12-10', wh: wh1, srcOrderKind: 'purchase', srcOrderId: po.id, items: [{ productId: prod.id, sourceLine: 0, qty: 10 }] });

    const a20 = await h.ok('POST', '/api/landed-cost-adjustments', { purchaseId: po.id, date: '2026-12-11', actualFreight: 20, idempotencyKey: crypto.randomUUID() });
    assert.equal(a20.targetCents, 2000);
    const a40 = await h.ok('POST', '/api/landed-cost-adjustments', { purchaseId: po.id, date: '2026-12-11', actualFreight: 40, idempotencyKey: crypto.randomUUID() });
    assert.equal(a40.targetCents, 4000);

    // Replaying target 20 without poVersion (no key & new key) must return 409 and NOT overwrite 4000
    const replayNoKey = await h.admin('POST', '/api/landed-cost-adjustments', { purchaseId: po.id, date: '2026-12-11', actualFreight: 20 });
    assert.equal(replayNoKey.status, 409);
    const replayNewKey = await h.admin('POST', '/api/landed-cost-adjustments', { purchaseId: po.id, date: '2026-12-11', actualFreight: 20, idempotencyKey: crypto.randomUUID() });
    assert.equal(replayNewKey.status, 409);
    assert.equal((await h.ok('GET', `/api/orders/purchase/${po.id}`)).confirmedFreightTargetCents, 4000);

    // Explicit rollback WITH latest poVersion=2 is allowed -> 200
    const rollbackOk = await h.ok('POST', '/api/landed-cost-adjustments', { purchaseId: po.id, date: '2026-12-11', actualFreight: 20, poVersion: 2, idempotencyKey: crypto.randomUUID() });
    assert.equal(rollbackOk.targetCents, 2000);
    assert.equal(rollbackOk.delta, -20);

    // Voided idempotencyKey cannot be resurrected
    const po2 = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-10', wh: wh1, storeId: wh1, items: [{ productId: prod.id, qty: 10, price: 10 }] });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: '2026-12-10', wh: wh1, srcOrderKind: 'purchase', srcOrderId: po2.id, items: [{ productId: prod.id, sourceLine: 0, qty: 10 }] });
    const kVoid = crypto.randomUUID();
    const v1 = await h.ok('POST', '/api/landed-cost-adjustments', { purchaseId: po2.id, date: '2026-12-11', actualFreight: 20, idempotencyKey: kVoid });
    await h.ok('POST', `/api/landed-cost-adjustments/${v1.id}/void`, { date: '2026-12-12' });
    const replayVoided = await h.admin('POST', '/api/landed-cost-adjustments', { purchaseId: po2.id, date: '2026-12-11', actualFreight: 20, idempotencyKey: kVoid });
    assert.equal(replayVoided.status, 409, 'voided idempotencyKey replay must return 409');
  } finally {
    await h.close();
  }
});

test('Final Audit B2 - B11/B09/H14: shared warehouse cross-store blocks Store A with 409 (no leak); admin executes and profit posts to Store B only', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties', 'reports'], orderApprove: { purchase: false, sales: false } });
    const whA = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
    const whB = (await h.ok('POST', '/api/warehouses', { name: 'B店', kind: 'store' })).id;
    const whShared = (await h.ok('POST', '/api/warehouses', { name: '共享仓', kind: 'main', shared: true })).id;

    const uA = await createUser(h, 'storeA_b2', ['purchase', 'sales', 'inv.view', 'inv.in', 'inv.out', 'inv.cost', 'inv.backdate', 'parties', 'parties.all', 'reports', 'reports.all'], [whA]);
    const uB = await createUser(h, 'storeB_b2', ['purchase', 'sales', 'inv.view', 'inv.in', 'inv.out', 'inv.cost', 'inv.backdate', 'parties', 'parties.all', 'reports', 'reports.all'], [whB]);

    const sup = await h.ok('POST', '/api/suppliers', { name: '共享供应商' });
    const custB = await h.ok('POST', '/api/customers', { name: 'B店专属客户' });
    const prod = await h.ok('POST', '/api/products', { name: '共享商品', unit: '个', cost: 10, price: 20 });

    const poA = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-10', storeId: whA, wh: whShared, items: [{ productId: prod.id, qty: 10, price: 10 }] }, uA.token);
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: '2026-12-10', wh: whShared, storeId: whA, srcOrderKind: 'purchase', srcOrderId: poA.id, items: [{ productId: prod.id, sourceLine: 0, qty: 10 }] }, uA.token);
    const soB = await h.ok('POST', '/api/orders/sales', { partyId: custB.id, date: '2026-12-11', storeId: whB, wh: whShared, items: [{ productId: prod.id, qty: 5, price: 20 }] }, uB.token);
    await h.ok('POST', `/api/orders/sales/${soB.id}/ship`, { date: '2026-12-11', wh: whShared }, uB.token);

    // Store A sees 0 sales orders
    assert.equal((await h.ok('GET', '/api/orders/sales', undefined, uA.token)).length, 0);

    // Store A preview & create LCA must return 409 and leak ZERO Store B identifiers
    const prevA = await h.admin('POST', '/api/landed-cost-adjustments/preview', { purchaseId: poA.id, date: '2026-12-12', actualFreight: 20 }, uA.token);
    assert.equal(prevA.status, 409);
    assert.ok(!JSON.stringify(prevA.data).includes(soB.no), 'preview leaked Store B sales no');
    assert.ok(!JSON.stringify(prevA.data).includes(custB.id), 'preview leaked Store B customer id');

    const createA = await h.admin('POST', '/api/landed-cost-adjustments', { purchaseId: poA.id, date: '2026-12-12', actualFreight: 20, idempotencyKey: crypto.randomUUID() }, uA.token);
    assert.equal(createA.status, 409);
    assert.ok(!JSON.stringify(createA.data).includes(soB.no), 'create leaked Store B sales no');

    // Admin executes LCA -> 200
    const admLca = await h.ok('POST', '/api/landed-cost-adjustments', { purchaseId: poA.id, date: '2026-12-12', actualFreight: 20, idempotencyKey: crypto.randomUUID() });
    assert.equal(admLca.cogsAllocations[0].salesNo, soB.no);
    assert.equal(admLca.cogsAllocations[0].storeId, whB);

    // Store A cannot list or void the cross-store adjustment
    const listA = await h.ok('GET', '/api/landed-cost-adjustments', undefined, uA.token);
    assert.equal(listA.length, 0, 'Store A must not list cross-store adjustment containing Store B allocation');
    const voidA = await h.admin('POST', `/api/landed-cost-adjustments/${admLca.id}/void`, { date: '2026-12-13' }, uA.token);
    assert.equal(voidA.status, 403);

    // Profit attribution: Store A has 0 Store B customers/orders; Store B gets the 10 CNY COGS adj (gp=40)
    const ccA = await h.ok('GET', '/api/reports/customer-contribution?from=2026-12-01&to=2026-12-31', undefined, uA.token);
    assert.equal(ccA.customers.length, 0, 'Store A profit report must NOT include Store B customer');
    assert.equal(ccA.orders.length, 0, 'Store A order drilldown must NOT include Store B LCA');

    const ccB = await h.ok('GET', '/api/reports/customer-contribution?from=2026-12-01&to=2026-12-31', undefined, uB.token);
    assert.equal(ccB.customers.length, 1);
    assert.equal(ccB.customers[0].name, 'B店专属客户');
    assert.equal(ccB.customers[0].sales, 100);
    assert.equal(ccB.customers[0].cost, 60);
    assert.equal(ccB.customers[0].cogsAdj, 10);
    assert.equal(ccB.customers[0].gp, 40);
  } finally {
    await h.close();
  }
});
