import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import vm from 'node:vm';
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

test('Final Audit B1 - B02: no-cost buyer blocked from copy, price history, supplier prices and 409 conflict total', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'], orderApprove: { purchase: false, sales: false } });
    const wh1 = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
    const sup = await h.ok('POST', '/api/suppliers', { name: 'B02供应商' });
    const prod = await h.ok('POST', '/api/products', { name: 'B02商品', unit: '个', cost: 10, supplierPrice: 8.5, price: 20 });
    await h.ok('PUT', `/api/prices/suppliers/${sup.id}`, { prices: { [prod.id]: 9.25 } });
    const po = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-10', wh: wh1, storeId: wh1, landedCost: 30,
      items: [{ productId: prod.id, qty: 10, price: 12.34 }],
    });
    const uNoCost = await createUser(h, 'buyer_nocost_b1', ['purchase', 'inv.view', 'inv.in', 'parties']);

    const copyRes = await h.admin('GET', `/api/orders/purchase/${po.id}/copy`, undefined, uNoCost.token);
    assert.equal(copyRes.status, 403, 'purchase copy without inv.cost must return 403');
    assert.ok(!JSON.stringify(copyRes.data).includes('12.34'));

    const histRes = await h.admin('GET', `/api/order-price-history?kind=purchase&partyId=${sup.id}&productId=${prod.id}`, undefined, uNoCost.token);
    assert.equal(histRes.status, 403, 'purchase price history without inv.cost must return 403');
    assert.ok(!JSON.stringify(histRes.data).includes('12.34'));

    const dataRes = await h.ok('GET', '/api/data', undefined, uNoCost.token);
    const supInData = dataRes.data.suppliers.find(s => s.id === sup.id);
    assert.equal(supInData.prices, undefined, 'suppliers[].prices must be stripped when lacking inv.cost');

    const stalePut = await h.admin('PUT', `/api/orders/purchase/${po.id}`, {
      version: 999, partyId: sup.id, date: '2026-12-10', items: [{ productId: prod.id, qty: 10, price: 1 }],
    }, uNoCost.token);
    assert.equal(stalePut.status, 409);
    assert.ok(!String(stalePut.data?.error || '').includes('153.40'), `409 conflict message leaked total: ${stalePut.data?.error}`);
    assert.ok(!JSON.stringify(stalePut.data).includes('12.34'), '409 conflict latest payload leaked unit price');
  } finally {
    await h.close();
  }
});

test('Final Audit B1 - H02: po-receive replay after store move & cost revoke returns 403 with zero price leak', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'], orderApprove: { purchase: false, sales: false } });
    const wh1 = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
    const wh2 = (await h.ok('POST', '/api/warehouses', { name: '二店B1', kind: 'store' })).id;
    const sup = await h.ok('POST', '/api/suppliers', { name: 'H02供应商' });
    const prod = await h.ok('POST', '/api/products', { name: 'H02件', unit: '个', cost: 10, price: 20 });
    const po = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-10', storeId: wh1, wh: wh1, items: [{ productId: prod.id, qty: 10, price: 15 }] });
    const u = await createUser(h, 'u_h02_b1', ['purchase', 'inv.in', 'inv.view', 'inv.cost', 'inv.backdate'], [wh1]);
    const key = crypto.randomUUID();
    const first = await h.ok('POST', `/api/orders/purchase/${po.id}/receive`, {
      date: '2026-12-10', wh: wh1, idempotencyKey: key, items: [{ productId: prod.id, sourceLine: 0, qty: 10 }],
    }, u.token);
    assert.equal(first.order.items[0].price, 15);

    // Move user to wh2 and strip inv.cost
    const role2 = await h.ok('POST', '/api/roles', { name: 'r_h02_nocost_b1', perms: ['purchase', 'inv.in', 'inv.view', 'inv.backdate'] });
    await h.ok('PUT', `/api/users/${u.user.id}`, { roleId: role2.id });
    const prev = await h.ok('GET', '/api/settings/store-scopes');
    await h.ok('PUT', '/api/settings/store-scopes', { roles: prev.roles || {}, users: { ...(prev.users || {}), [u.user.id]: [wh2] } });

    // C-01: changing a user's role revokes their existing session immediately (401)
    const staleReplay = await h.admin('POST', `/api/orders/purchase/${po.id}/receive`, {
      date: '2026-12-10', wh: wh1, idempotencyKey: key, items: [{ productId: prod.id, sourceLine: 0, qty: 10 }],
    }, u.token);
    assert.equal(staleReplay.status, 401, 'old session token must be revoked after role change');
    const relogin = await h.ok('POST', '/api/login', { username: 'u_h02_b1', password: 'Password123!' }, null);
    u.token = relogin.token;

    const replay = await h.admin('POST', `/api/orders/purchase/${po.id}/receive`, {
      date: '2026-12-10', wh: wh1, idempotencyKey: key, items: [{ productId: prod.id, sourceLine: 0, qty: 10 }],
    }, u.token);
    assert.equal(replay.status, 403, 'po-receive replay after store move must return 403');
    assert.ok(!JSON.stringify(replay.data).includes('15'));

    // Also verify user staying in wh1 but stripped of inv.cost gets masked replay
    await h.ok('PUT', '/api/settings/store-scopes', { roles: prev.roles || {}, users: { ...(prev.users || {}), [u.user.id]: [wh1] } });
    const maskedReplay = await h.ok('POST', `/api/orders/purchase/${po.id}/receive`, {
      date: '2026-12-10', wh: wh1, idempotencyKey: key, items: [{ productId: prod.id, sourceLine: 0, qty: 10 }],
    }, u.token);
    assert.equal(maskedReplay.order.items[0].price, undefined, 're-masked po-receive replay must hide order item price');
    assert.equal(maskedReplay.doc.items[0].price, undefined, 're-masked po-receive replay must hide doc item price');
  } finally {
    await h.close();
  }
});

test('Final Audit B1 - H10/H11: cross-month statement orderRefs strictly match dateBy and mark-reconciled rejects omitted cross-month', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'], orderApprove: { purchase: false, sales: false } });
    const wh1 = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
    const sup = await h.ok('POST', '/api/suppliers', { name: '跨月供应商B1' });
    const prod = await h.ok('POST', '/api/products', { name: 'P_stmt_b1', unit: '个', cost: 10, price: 20 });

    const po1 = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-11-28', wh: wh1, storeId: wh1, items: [{ productId: prod.id, qty: 10, price: 10 }] });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: '2026-11-29', wh: wh1, srcOrderKind: 'purchase', srcOrderId: po1.id, items: [{ productId: prod.id, sourceLine: 0, qty: 10 }] });
    await h.ok('POST', `/api/orders/purchase/${po1.id}/pay`, { date: '2026-12-05', amount: 100 });

    const po2 = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-11-25', wh: wh1, storeId: wh1, items: [{ productId: prod.id, qty: 5, price: 10 }] });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: '2026-12-02', wh: wh1, srcOrderKind: 'purchase', srcOrderId: po2.id, items: [{ productId: prod.id, sourceLine: 0, qty: 5 }] });

    const po3 = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-10', wh: wh1, storeId: wh1, items: [{ productId: prod.id, qty: 3, price: 10 }] });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: '2026-12-10', wh: wh1, srcOrderKind: 'purchase', srcOrderId: po3.id, items: [{ productId: prod.id, sourceLine: 0, qty: 3 }] });

    const dbData = (await h.ok('GET', '/api/data')).data;
    const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
    const sliceFn = (name) => {
      const idx = html.indexOf(`function ${name}(`);
      let depth = 0, i = html.indexOf('{', idx);
      for (; i < html.length; i++) {
        if (html[i] === '{') depth++;
        else if (html[i] === '}') { depth--; if (depth === 0) break; }
      }
      return html.slice(idx, i + 1);
    };
    const ctxObj = {
      db: dbData,
      ORD: { sales: { db: 'sales', partyKey: 'customerId', doc: '销售单', payWord: '收款' }, purchase: { db: 'purchases', partyKey: 'supplierId', doc: '采购单', payWord: '付款' }, salesReturn: { db: 'salesReturns', partyKey: 'customerId', doc: '销售退货' }, purchaseReturn: { db: 'purchaseReturns', partyKey: 'supplierId', doc: '采购退货' } },
      can: () => true,
      normPartyName: o => o.party || '',
      statementIdentity: () => ({ id: sup.id, name: sup.name }),
      prodOf: id => dbData.products.find(p => p.id === id) || {},
      linePrice: i => Number(i.uprice ?? i.price ?? 0),
      lineQty: i => Number(i.uqty ?? i.qty ?? 0),
      lineUnit: (i, p) => i.unit || p.unit || '',
      saleItem: i => i,
      salesCurrency: () => 'CNY',
      currencyFor: () => 'CNY',
      convertCurrency: a => a,
      orderTotal: o => (o.items || []).reduce((s, i) => s + Number(i.qty || 0) * Number(i.price || 0), 0),
      sum: (arr, fn) => arr.reduce((s, x) => s + (+fn(x) || 0), 0),
      acctName: () => '现金',
      ppAllocs: p => p.allocations || [],
    };
    vm.createContext(ctxObj);
    vm.runInContext(sliceFn('statementData') + '\n' + sliceFn('buildFilteredStatement'), ctxObj);

    const byOrder = ctxObj.buildFilteredStatement(ctxObj.statementData('跨月供应商B1', '2026-12-01', '2026-12-31', 'cost', 'order', 'all'), 'all');
    assert.deepEqual([...byOrder.orderRefs.map(r => r.id)], [po3.id], 'dateBy=order must only include PO3');

    const byStock = ctxObj.buildFilteredStatement(ctxObj.statementData('跨月供应商B1', '2026-12-01', '2026-12-31', 'cost', 'stock', 'all'), 'all');
    assert.deepEqual([...byStock.orderRefs.map(r => r.id)].sort(), [po2.id, po3.id].sort(), 'dateBy=stock must include PO2 and PO3 only');

    // Server accepts both exact sets
    await h.ok('POST', '/api/statements/mark-reconciled', { partyName: '跨月供应商B1', from: '2026-12-01', to: '2026-12-31', dateBy: 'order', orderRefs: byOrder.orderRefs });
    await h.ok('POST', '/api/statements/mark-reconciled', { partyName: '跨月供应商B1', from: '2026-12-01', to: '2026-12-31', dateBy: 'stock', orderRefs: byStock.orderRefs });

    // Omitting dateBy defaults strictly to 'order', so PO2 (Nov order, Dec stock) is rejected 400
    const omittedDateBy = await h.admin('POST', '/api/statements/mark-reconciled', { partyName: '跨月供应商B1', from: '2026-12-01', to: '2026-12-31', orderRefs: [{ kind: 'purchase', id: po2.id }] });
    assert.equal(omittedDateBy.status, 400, 'omitted dateBy must default to order and reject Nov order PO2 in Dec');

    const badDateBy = await h.admin('POST', '/api/statements/mark-reconciled', { partyName: '跨月供应商B1', from: '2026-12-01', to: '2026-12-31', dateBy: 'invalid', orderRefs: [{ kind: 'purchase', id: po3.id }] });
    assert.equal(badDateBy.status, 400);
  } finally {
    await h.close();
  }
});

test('Final Audit B1 - H06/H12/M08/H13: batch-allocated PO cancel 409, transport partial roundOff 400, fullwidth invoice 409, H13 version guard', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties', 'agri', 'hr'], orderApprove: { purchase: false, sales: false }, agriApproval: { farm: false, grain: false } });
    const d0 = (await h.ok('GET', '/api/data')).data;
    const wh1 = d0.warehouses[0].id, acct = d0.accounts[0].id;
    const sup = await h.ok('POST', '/api/suppliers', { name: 'H06供应商' });
    const prod = await h.ok('POST', '/api/products', { name: 'H06件', unit: '个', cost: 10, price: 20, dec: true });

    // H06: cancel allocated PO in batch -> 409; clear allocation -> 200
    const batch = await h.ok('POST', '/api/purchase-batches', { name: 'B_h06_b1', code: 'BH06B1', shipMode: '陆运' });
    const poA = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-10', wh: wh1, storeId: wh1, batchId: batch.id, items: [{ productId: prod.id, qty: 10, price: 10 }] });
    const poB = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-10', wh: wh1, storeId: wh1, batchId: batch.id, items: [{ productId: prod.id, qty: 10, price: 10 }] });
    await h.ok('POST', `/api/purchase-batches/${batch.id}/freight-legs`, { stage: 'domestic', currency: 'CNY', amount: 50, allocationMethod: 'manual', settlementParty: 'carrier', manualOrderAmounts: { [poA.id]: 30, [poB.id]: 20 } });
    await h.ok('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { fromLegs: true });

    const blockedCancel = await h.admin('POST', `/api/orders/purchase/${poA.id}/cancel`, { reason: 'try cancel' });
    assert.equal(blockedCancel.status, 409, 'allocated PO in batch must reject cancel with 409');
    await h.ok('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { freight: 0, method: 'amount' });
    await h.ok('POST', `/api/orders/purchase/${poA.id}/cancel`, { reason: 'cleared then cancel' });

    // H12: grain transport partial pay with <1 roundOff & no roundMode -> 400; full settlement small tail #69 -> 200
    const gd = await h.ok('POST', '/api/graindocs', { dir: 'in', date: '2026-12-10', farmerName: '农户B1', productId: prod.id, wh: wh1, grossWeight: 200, tareWeight: 0, unitPrice: 1 });
    const gt = await h.ok('POST', '/api/grain-transports', { date: '2026-12-10', plateNo: '黑A12345', driverName: '司机A', feeMode: '按趟', unitFee: 100.37, docId: gd.id });
    await h.ok('POST', `/api/grain-transports/${gt.id}/approve`, { note: 'ok' });
    const p1 = await h.admin('POST', `/api/grain-transports/${gt.id}/pay`, { date: '2026-12-10', account: acct, amount: 50, roundOff: 0.37 });
    assert.equal(p1.status, 400, 'partial payment with <1 roundOff must return 400');
    const p2 = await h.admin('POST', `/api/grain-transports/${gt.id}/pay`, { date: '2026-12-10', account: acct, amount: 10, roundOff: 0.99 });
    assert.equal(p2.status, 400, 'partial payment with 0.99 roundOff must return 400');
    const pFull = await h.ok('POST', `/api/grain-transports/${gt.id}/pay`, { date: '2026-12-10', account: acct, amount: 100.34, roundOff: 0.03 });
    assert.equal(pFull.status, '已结算');

    // M08: fullwidth ASCII invoice number normalized
    await h.ok('POST', '/api/invoices', { dir: 'in', date: '2026-12-10', status: '已收票', invNo: 'FP-001', partyName: 'M08甲', amount: 100, taxRate: 0 });
    const fullwidthDup = await h.admin('POST', '/api/invoices', { dir: 'in', date: '2026-12-10', status: '已收票', invNo: 'ＦＰ－００１', partyName: 'M08乙', amount: 100, taxRate: 0 });
    assert.equal(fullwidthDup.status, 409, 'fullwidth letters invoice number must conflict 409');

    // H13: second sync omitting version -> 409
    const emp = await h.ok('POST', '/api/employees', { name: '张三B1', code: 'EB1', baseSalary: 3000 });
    const fl = await h.ok('POST', '/api/farm-logs', { date: '2026-12-10', plot: '东田', task: '施肥', laborEmpId: emp.id, laborCount: 1, laborHours: 8, laborCost: 120 });
    const firstSync = await h.ok('POST', '/api/farm-logs/sync-payroll', { farmLogId: fl.id, workers: [{ employeeId: emp.id, wage: 150 }] });
    assert.ok(firstSync.version > 1);
    const noVerSecond = await h.admin('POST', '/api/farm-logs/sync-payroll', { farmLogId: fl.id, workers: [{ employeeId: emp.id, wage: 200 }] });
    assert.equal(noVerSecond.status, 409, 'second sync-payroll omitting version must return 409');
    const okSecond = await h.ok('POST', '/api/farm-logs/sync-payroll', { farmLogId: fl.id, version: firstSync.version, workers: [{ employeeId: emp.id, wage: 200 }] });
    assert.equal(okSecond.laborCost, 200);
  } finally {
    await h.close();
  }
});
