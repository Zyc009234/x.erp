import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { start } from './helpers/open-api.mjs';

test('Audit Batch 3 (B06-B11, H09): idempotent adjust, batch-specific remaining, FIFO cost_layers, material summary balance, void guard & reversal, store isolation & masking, JSON backup', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'],
      docApprove: { in: false, out: false }, orderApprove: { purchase: false, sales: false },
      costMethod: 'avg'
    });
    const whs = (await h.ok('GET', '/api/data')).data.warehouses;
    const wh1 = whs[0].id;
    const wh2 = (await h.ok('POST', '/api/warehouses', { name: '分店二仓', isStore: true })).id;
    const sup = await h.ok('POST', '/api/suppliers', { name: '补差供应商' });
    const cust = await h.ok('POST', '/api/customers', { name: '补差客户' });
    const prod = await h.ok('POST', '/api/products', { name: '补差测试件', unit: '个', cost: 10, price: 30 });

    // B06 + B07: Batch 1 buy 100 @ 20 (landed 650), sell all 100, then Batch 2 buy 100 @ 20.
    // Adjust Batch 1 actualFreight=945 (+295) -> 100% goes to cogsDelta (295), 0 to Batch 2 inventory!
    const b1 = await h.ok('POST', '/api/purchase-batches', { name: '批1', code: 'AD01' });
    const po1 = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-01', storeId: wh1, batchId: b1.id,
      items: [{ productId: prod.id, qty: 100, price: 13.5 }]
    });
    await h.ok('POST', `/api/purchase-batches/${b1.id}/allocate-freight`, { freight: 650, method: 'amount' });
    const po1Full = (await h.ok('GET', '/api/data')).data.purchases.find(x => x.id === po1.id);
    const sd1 = await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', wh: wh1, date: '2026-12-02', srcOrderKind: 'purchase', srcOrderId: po1.id,
      items: [{ productId: prod.id, qty: 100, sourceLine: 0, sourceLineId: po1Full.items[0].lineId }]
    });
    // Sell all 100 of Batch 1
    await h.ok('POST', '/api/stockdocs', {
      dir: 'out', type: '销售出库', wh: wh1, date: '2026-12-05',
      items: [{ productId: prod.id, qty: 100, sale: 30 }]
    });
    // Batch 2 buy 100 @ 20
    const po2 = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-10', storeId: wh1,
      items: [{ productId: prod.id, qty: 100, price: 20 }]
    });
    const po2Full = (await h.ok('GET', '/api/data')).data.purchases.find(x => x.id === po2.id);
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', wh: wh1, date: '2026-12-11', srcOrderKind: 'purchase', srcOrderId: po2.id,
      items: [{ productId: prod.id, qty: 100, sourceLine: 0, sourceLineId: po2Full.items[0].lineId }]
    });

    // Adjust Batch 1 actualFreight = 945 -> delta = +295, Batch 1 is 100% sold -> invDelta=0, cogsDelta=295, Batch 2 cost stays 20!
    const adj1 = await h.ok('POST', '/api/landed-cost-adjustments', {
      purchaseId: po1.id, actualFreight: 945, date: '2026-12-15', idempotencyKey: crypto.randomUUID()
    });
    assert.equal(adj1.delta, 295);
    assert.equal(adj1.inventoryDelta, 0);
    assert.equal(adj1.cogsDelta, 295);
    const pAfter1 = (await h.ok('GET', '/api/data')).data.products.find(x => x.id === prod.id);
    assert.equal(pAfter1.cost, 20);

    // B06: Re-submitting same actualFreight=945 MUST be idempotent (no second +295!)
    const adjDup = await h.ok('POST', '/api/landed-cost-adjustments', {
      purchaseId: po1.id, actualFreight: 945, date: '2026-12-15'
    });
    assert.equal(adjDup.idempotent, true);
    assert.equal(adjDup.id, adj1.id);

    // B10: Negative actualFreight must be rejected (400), and voiding receipt with active adjustment must be blocked (409) until voided
    const negRes = await h.admin('POST', '/api/landed-cost-adjustments', { purchaseId: po1.id, actualFreight: -80 });
    assert.equal(negRes.status, 400);
    const voidBlocked = await h.admin('POST', `/api/stockdocs/${sd1.id}/void`, { reason: '测试作废' });
    assert.equal(voidBlocked.status, 409);

    // B08 + B09: FIFO mode cost_layers real update + material summary open + in - out == end
    await h.ok('PUT', '/api/settings', { costMethod: 'fifo' });
    const prodFifo = await h.ok('POST', '/api/products', { name: 'FIFO件', unit: '个', cost: 10, price: 30 });
    const poF = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-16', storeId: wh1,
      items: [{ productId: prodFifo.id, qty: 10, price: 10 }]
    });
    const poFFull = (await h.ok('GET', '/api/data')).data.purchases.find(x => x.id === poF.id);
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', wh: wh1, date: '2026-12-16', srcOrderKind: 'purchase', srcOrderId: poF.id,
      items: [{ productId: prodFifo.id, qty: 10, sourceLine: 0, sourceLineId: poFFull.items[0].lineId }]
    });
    // Adjust +20 on 10 items -> FIFO layer unit becomes 12 (was 10)
    const adjF = await h.ok('POST', '/api/landed-cost-adjustments', { purchaseId: poF.id, actualFreight: 20, date: '2026-12-17' });
    assert.equal(adjF.inventoryDelta, 20);
    const pFifoAfter = (await h.ok('GET', '/api/data')).data.products.find(x => x.id === prodFifo.id);
    assert.equal(pFifoAfter.cost, 12);
    // Sell 1 item under FIFO -> out cost MUST be 12 (NOT 10!)
    const sdOutF = await h.ok('POST', '/api/stockdocs', {
      dir: 'out', type: '销售出库', wh: wh1, date: '2026-12-18',
      items: [{ productId: prodFifo.id, qty: 1, sale: 30 }]
    });
    assert.equal(sdOutF.items[0].price, 12);

    // B09: Material summary must balance: openAmt(0) + inAmt(120) - outAmt(12) == endAmt(108)
    const matSum = await h.ok('GET', `/api/reports/material-summary?from=2026-12-01&to=2026-12-31&wh=${wh1}`);
    const rowF = matSum.rows.find(r => r.productId === prodFifo.id);
    assert.equal(rowF.beginA, 0);
    assert.equal(rowF.inA, 120);
    assert.equal(rowF.outA, 12);
    assert.equal(rowF.endA, 108);

    // B11: Cross-store isolation on landedCostAdjustments + stockLog note has no leaked amount
    const rStore2 = await h.ok('POST', '/api/roles', { name: '二店采购', perms: ['purchase', 'inv.cost', 'inv.view'] });
    const uS2 = await h.ok('POST', '/api/users', { username: 'store2_u', name: '二店采购员', password: 'Password123!', roleId: rStore2.id });
    await h.ok('PUT', '/api/settings/store-scopes', { users: { [uS2.id]: [wh2] } });
    const tokS2 = (await h.ok('POST', '/api/login', { username: 'store2_u', password: 'Password123!' }, null)).token;
    const s2Adjs = await h.ok('GET', '/api/landed-cost-adjustments', undefined, tokS2);
    assert.equal(s2Adjs.length, 0);

    const rNoCost = await h.ok('POST', '/api/roles', { name: '无成本仓管', perms: ['inv.view'] });
    await h.ok('POST', '/api/users', { username: 'nocost_wh', name: '无成本仓管', password: 'Password123!', roleId: rNoCost.id });
    const tokNC = (await h.ok('POST', '/api/login', { username: 'nocost_wh', password: 'Password123!' }, null)).token;
    const ncLogs = (await h.ok('GET', '/api/data', undefined, tokNC)).data.stockLogs.filter(l => l.kind === '到岸成本调整');
    assert.ok(ncLogs.length > 0);
    for (const l of ncLogs) {
      assert.equal(l.valueDelta, undefined);
      assert.equal(l.cogsDelta, undefined);
      assert.ok(!/\+20|\+295/.test(l.note || ''), 'note must not leak monetary amount');
    }

    // H09: Standard JSON backup includes landedCostAdjustments
    const backup = await h.ok('GET', '/api/backup');
    assert.ok(Array.isArray(backup.data.landedCostAdjustments));
    assert.ok(backup.data.landedCostAdjustments.some(a => a.id === adj1.id));
    assert.ok(cust.id);
  } finally {
    await h.close();
  }
});
