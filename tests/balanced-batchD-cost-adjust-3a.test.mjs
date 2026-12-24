import test from 'node:test';
import assert from 'node:assert/strict';
import { start } from './helpers/open-api.mjs';

test('Balanced Batch D (B06-B11, H09): partial-receipt idempotency, 3A ambiguous block, customer GP cogsDelta, post-sale void balance, per-wh store check & v3.0.6 backup restore', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties', 'reports'],
      orderApprove: { purchase: false, sales: false },
    });
    const wh1 = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
    const wh2 = (await h.ok('POST', '/api/warehouses', { name: '二号分仓', isStore: true })).id;
    const sup = await h.ok('POST', '/api/suppliers', { name: 'BatchD供应商' });
    const cust = await h.ok('POST', '/api/customers', { name: 'BatchD客户' });

    // --- B06 & B07 (3A): Partial receipt (2/10) blocked with 409; after full receipt (10/10), repeated actualFreight=20 is 100% idempotent ---
    const pB06 = await h.ok('POST', '/api/products', { name: 'B06件', unit: '个', cost: 10, price: 20 });
    const poB06 = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-23', wh: wh1, storeId: wh1,
      items: [{ productId: pB06.id, qty: 10, price: 10 }],
    });
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-23', wh: wh1, srcOrderKind: 'purchase', srcOrderId: poB06.id,
      items: [{ productId: pB06.id, sourceLine: 0, qty: 2 }],
    });
    const partialBlock = await h.admin('POST', '/api/landed-cost-adjustments', {
      purchaseId: poB06.id, date: '2026-12-23', actualFreight: 20,
    });
    assert.equal(partialBlock.status, 409, 'B07 3A: partial receipt (2/10) must be blocked with 409');
    assert.equal(partialBlock.data.partialReceipt, true);

    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-23', wh: wh1, srcOrderKind: 'purchase', srcOrderId: poB06.id,
      items: [{ productId: pB06.id, sourceLine: 0, qty: 8 }],
    });
    const adj1 = await h.ok('POST', '/api/landed-cost-adjustments', {
      purchaseId: poB06.id, date: '2026-12-23', actualFreight: 20,
    });
    assert.equal(adj1.delta, 20, 'B06: full 10/10 received of 20 freight -> delta 20.00');
    assert.equal(adj1.pendingDelta, 0, 'B06: full receipt leaves pendingDelta 0.00');

    const adj1Replay = await h.ok('POST', '/api/landed-cost-adjustments', {
      purchaseId: poB06.id, date: '2026-12-23', actualFreight: 20,
    });
    assert.equal(adj1Replay.idempotent, true, 'B06: repeating actualFreight=20 must be idempotent');
    assert.equal(adj1Replay.id, adj1.id);

    // --- B07 & B08: Multi-wh consumed ambiguity blocked with 409 + read-only reconciliation ---
    const pAmb = await h.ok('POST', '/api/products', { name: '多仓混同件', unit: '个', cost: 10, price: 20 });
    const poAmb = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-23', wh: wh1, storeId: wh1,
      items: [{ productId: pAmb.id, qty: 10, price: 10 }],
    });
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-23', wh: wh1, srcOrderKind: 'purchase', srcOrderId: poAmb.id,
      items: [{ productId: pAmb.id, sourceLine: 0, qty: 5 }],
    });
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-23', wh: wh2, srcOrderKind: 'purchase', srcOrderId: poAmb.id,
      items: [{ productId: pAmb.id, sourceLine: 0, qty: 5 }],
    });
    await h.ok('POST', '/api/stockdocs', {
      dir: 'out', type: '其他出库', date: '2026-12-23', wh: wh1,
      items: [{ productId: pAmb.id, qty: 3 }],
    });
    const ambRes = await h.admin('POST', '/api/landed-cost-adjustments', {
      purchaseId: poAmb.id, date: '2026-12-23', actualFreight: 30,
    });
    assert.equal(ambRes.status, 409, 'B07/B08: ambiguous multi-wh consumed adjustment must be blocked with 409');
    assert.equal(ambRes.data.ambiguous, true);
    assert.ok(Array.isArray(ambRes.data.reconciliation) && ambRes.data.reconciliation.length === 1);

    // --- B11: Per-receipt-warehouse store permission check ---
    const rWh1 = await h.ok('POST', '/api/roles', { name: '仅一仓采购', perms: ['purchase', 'inv.cost'] });
    await h.ok('POST', '/api/users', { username: 'u_wh1_d', name: '一仓员', password: 'Password123!', roleId: rWh1.id });
    await h.ok('PUT', '/api/settings/store-scopes', { roles: { [rWh1.id]: [wh1] } });
    const tokWh1 = (await h.ok('POST', '/api/login', { username: 'u_wh1_d', password: 'Password123!' }, null)).token;
    // poAmb has a receipt doc in wh2 -> Store 1 user must get 403!
    const crossWhAdj = await h.admin('POST', '/api/landed-cost-adjustments', {
      purchaseId: poAmb.id, date: '2026-12-23', actualFreight: 30,
    }, tokWh1);
    assert.equal(crossWhAdj.status, 403, 'B11: receipt in unauthorized wh2 must be blocked with 403');

    // --- B09: Customer contribution consumes cogsDelta and reverts on void ---
    const pB09 = await h.ok('POST', '/api/products', { name: 'B09毛利件', unit: '个', cost: 10, price: 20 });
    const poB09 = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-23', wh: wh1, storeId: wh1,
      items: [{ productId: pB09.id, qty: 10, price: 10 }],
    });
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-23', wh: wh1, srcOrderKind: 'purchase', srcOrderId: poB09.id,
      items: [{ productId: pB09.id, sourceLine: 0, qty: 10 }],
    });
    const soB09 = await h.ok('POST', '/api/orders/sales', {
      partyId: cust.id, date: '2026-12-23', wh: wh1, storeId: wh1,
      items: [{ productId: pB09.id, qty: 10, price: 20 }],
    });
    await h.ok('POST', '/api/stockdocs', {
      dir: 'out', type: '销售出库', date: '2026-12-23', wh: wh1, srcOrderKind: 'sales', srcOrderId: soB09.id,
      items: [{ productId: pB09.id, sourceLine: 0, qty: 10 }],
    });
    let rpt = await h.ok('GET', `/api/reports/customer-contribution?from=2026-12-01&to=2026-12-31&customerId=${cust.id}`);
    assert.equal(rpt.customers[0].gp, 100, 'B09: initial GP = 200 - 100 = 100');

    const adjB09 = await h.ok('POST', '/api/landed-cost-adjustments', {
      purchaseId: poB09.id, date: '2026-12-23', actualFreight: 20,
    });
    assert.equal(adjB09.cogsDelta, 20, 'B09: all 10 sold -> cogsDelta = 20');
    rpt = await h.ok('GET', `/api/reports/customer-contribution?from=2026-12-01&to=2026-12-31&customerId=${cust.id}`);
    assert.equal(rpt.customers[0].gp, 80, 'B09: GP must drop from 100 to 80 after +20 cogsDelta');

    await h.ok('POST', `/api/landed-cost-adjustments/${adjB09.id}/void`, {});
    rpt = await h.ok('GET', `/api/reports/customer-contribution?from=2026-12-01&to=2026-12-31&customerId=${cust.id}`);
    assert.equal(rpt.customers[0].gp, 100, 'B09: GP must revert to 100 after voiding adjustment');

    // --- B10: Post-sale reversal splits remaining inventory vs post-sale COGS cleanly ---
    const pB10 = await h.ok('POST', '/api/products', { name: 'B10冲销件', unit: '个', cost: 10, price: 20 });
    const poB10 = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-23', wh: wh1, storeId: wh1,
      items: [{ productId: pB10.id, qty: 10, price: 10 }],
    });
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-23', wh: wh1, srcOrderKind: 'purchase', srcOrderId: poB10.id,
      items: [{ productId: pB10.id, sourceLine: 0, qty: 10 }],
    });
    // Adjust +20 while all 10 are in stock -> unit cost becomes 12
    const adjB10 = await h.ok('POST', '/api/landed-cost-adjustments', {
      purchaseId: poB10.id, date: '2026-12-23', actualFreight: 20,
    });
    let pState = (await h.ok('GET', '/api/data')).data.products.find(x => x.id === pB10.id);
    assert.equal(pState.cost, 12, 'B10: cost after +20 on 10 units = 12');

    // Sell 5 units @ 12 (COGS 60, remaining 5 @ 12 = 60)
    await h.ok('POST', '/api/stockdocs', {
      dir: 'out', type: '其他出库', date: '2026-12-23', wh: wh1,
      items: [{ productId: pB10.id, qty: 5 }],
    });
    // Void the +20 adjustment -> only 5 units remain, so inventory reversal = -10 (unit cost restores to 10, NOT 8!)
    await h.ok('POST', `/api/landed-cost-adjustments/${adjB10.id}/void`, {});
    const dataAfterVoid = await h.ok('GET', '/api/data');
    pState = dataAfterVoid.data.products.find(x => x.id === pB10.id);
    assert.equal(pState.stock, 5);
    assert.equal(pState.cost, 10, 'B10: remaining 5 units must have unit cost 10.00 (endA = 50, NOT 40)');
    const voidLog = dataAfterVoid.data.stockLogs.find(l => l.docNo === adjB10.no && l.valueDelta < 0);
    assert.equal(voidLog.valueDelta, -10, 'B10: inventory reversal log must be -10 (not -20)');
    assert.equal(voidLog.cogsDelta, -10, 'B10: post-sale COGS reversal log must be -10');

    // --- H09: Backup schemaVersion=2 + legacy v3.0.6 JSON backup without landedCostAdjustments restores cleanly ---
    const bkp = await h.ok('GET', '/api/backup');
    assert.equal(bkp.schemaVersion, 2, 'H09: new backup must declare schemaVersion=2');

    // Legacy v3.0.6 backup (no schemaVersion, no landedCostAdjustments) -> 200
    const legacyBkp = structuredClone(bkp);
    delete legacyBkp.schemaVersion;
    delete legacyBkp.data.landedCostAdjustments;
    const legacyRestore = await h.admin('POST', '/api/restore', legacyBkp);
    assert.equal(legacyRestore.status, 200, 'H09: legacy v3.0.6 backup without landedCostAdjustments must restore cleanly');

    // New schemaVersion=2 backup missing landedCostAdjustments -> 400
    const brokenV2 = structuredClone(bkp);
    delete brokenV2.data.landedCostAdjustments;
    const v2Restore = await h.admin('POST', '/api/restore', brokenV2);
    assert.equal(v2Restore.status, 400, 'H09: schemaVersion=2 backup missing landedCostAdjustments must be rejected');
  } finally {
    await h.close();
  }
});
