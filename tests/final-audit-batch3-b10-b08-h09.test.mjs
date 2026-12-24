import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { start } from './helpers/open-api.mjs';

test('Final Audit B3 - B10 AVG: restock-then-void restores exact -10/-10 split, cost 10.00, endA 100; mixed-out after restock blocks 409', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties', 'reports'],
      orderApprove: { purchase: false, sales: false },
      costMethod: 'avg',
    });
    const wh1 = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
    const sup = await h.ok('POST', '/api/suppliers', { name: 'B10AVG供应商' });
    const cust = await h.ok('POST', '/api/customers', { name: 'B10AVG客户' });
    const p = await h.ok('POST', '/api/products', { name: 'B10AVG件', unit: '个', cost: 10, price: 20 });

    const po1 = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-10', wh: wh1, items: [{ productId: p.id, qty: 10, price: 10 }] });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: '2026-12-10', wh: wh1, srcOrderKind: 'purchase', srcOrderId: po1.id, items: [{ productId: p.id, sourceLine: 0, qty: 10 }] });
    const adj = await h.ok('POST', '/api/landed-cost-adjustments', { purchaseId: po1.id, date: '2026-12-11', actualFreight: 20, idempotencyKey: crypto.randomUUID() });

    const so1 = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-12', wh: wh1, items: [{ productId: p.id, qty: 5, price: 20 }] });
    await h.ok('POST', `/api/orders/sales/${so1.id}/ship`, { date: '2026-12-12', wh: wh1 });

    // Restock 5@10 (stock=10, avg cost=11.00, value=110)
    const po2 = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-13', wh: wh1, items: [{ productId: p.id, qty: 5, price: 10 }] });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: '2026-12-13', wh: wh1, srcOrderKind: 'purchase', srcOrderId: po2.id, items: [{ productId: p.id, sourceLine: 0, qty: 5 }] });

    const voidRes = await h.ok('POST', `/api/landed-cost-adjustments/${adj.id}/void`, { date: '2026-12-14' });
    const rev = voidRes.reversal || voidRes;
    assert.equal(rev.inventoryDelta, -10);
    assert.equal(rev.cogsDelta, -10);
    assert.equal(rev.cogsAllocations.length, 1);
    assert.equal(rev.cogsAllocations[0].salesNo, so1.no);
    assert.equal(rev.cogsAllocations[0].cogsCents, -1000);

    const pAfter = (await h.ok('GET', '/api/data')).data.products.find(x => x.id === p.id);
    assert.equal(Math.round(pAfter.cost * 100) / 100, 10);

    const ms = await h.ok('GET', `/api/reports/material-summary?from=2026-12-01&to=2026-12-31&wh=${wh1}`);
    const row = ms.rows.find(r => r.productId === p.id);
    assert.equal(row.endA, 100);
    assert.equal(row.inA - row.outA, 100);

    // Mixed outbound after restock must return 409 in AVG mode
    const p2 = await h.ok('POST', '/api/products', { name: 'B10AVG混出', unit: '个', cost: 10, price: 20 });
    const poA = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-10', wh: wh1, items: [{ productId: p2.id, qty: 10, price: 10 }] });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: '2026-12-10', wh: wh1, srcOrderKind: 'purchase', srcOrderId: poA.id, items: [{ productId: p2.id, sourceLine: 0, qty: 10 }] });
    const adjA = await h.ok('POST', '/api/landed-cost-adjustments', { purchaseId: poA.id, date: '2026-12-11', actualFreight: 20, idempotencyKey: crypto.randomUUID() });
    const poB = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-12', wh: wh1, items: [{ productId: p2.id, qty: 5, price: 10 }] });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: '2026-12-12', wh: wh1, srcOrderKind: 'purchase', srcOrderId: poB.id, items: [{ productId: p2.id, sourceLine: 0, qty: 5 }] });
    const soB = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-13', wh: wh1, items: [{ productId: p2.id, qty: 2, price: 20 }] });
    await h.ok('POST', `/api/orders/sales/${soB.id}/ship`, { date: '2026-12-13', wh: wh1 });
    const mixVoid = await h.admin('POST', `/api/landed-cost-adjustments/${adjA.id}/void`, { date: '2026-12-14' });
    assert.equal(mixVoid.status, 409);
  } finally {
    await h.close();
  }
});

test('Final Audit B3 - B10 FIFO: customer 1 (5 orig) and customer 2 (5 orig + 2 restock) each get -10.00 (-1000 cents)', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties', 'reports'],
      orderApprove: { purchase: false, sales: false },
      costMethod: 'fifo',
    });
    const wh1 = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
    const sup = await h.ok('POST', '/api/suppliers', { name: 'B10FIFO供应商' });
    const c1 = await h.ok('POST', '/api/customers', { name: '客户1' });
    const c2 = await h.ok('POST', '/api/customers', { name: '客户2' });
    const p = await h.ok('POST', '/api/products', { name: 'B10FIFO件', unit: '个', cost: 10, price: 20 });

    const po1 = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-10', wh: wh1, items: [{ productId: p.id, qty: 10, price: 10 }] });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: '2026-12-10', wh: wh1, srcOrderKind: 'purchase', srcOrderId: po1.id, items: [{ productId: p.id, sourceLine: 0, qty: 10 }] });
    const adj = await h.ok('POST', '/api/landed-cost-adjustments', { purchaseId: po1.id, date: '2026-12-11', actualFreight: 20, idempotencyKey: crypto.randomUUID() });

    // Customer 1 buys 5 (all from original batch)
    const so1 = await h.ok('POST', '/api/orders/sales', { partyId: c1.id, date: '2026-12-12', wh: wh1, items: [{ productId: p.id, qty: 5, price: 20 }] });
    await h.ok('POST', `/api/orders/sales/${so1.id}/ship`, { date: '2026-12-12', wh: wh1 });

    // Restock 5@10
    const po2 = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-13', wh: wh1, items: [{ productId: p.id, qty: 5, price: 10 }] });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: '2026-12-13', wh: wh1, srcOrderKind: 'purchase', srcOrderId: po2.id, items: [{ productId: p.id, sourceLine: 0, qty: 5 }] });

    // Customer 2 buys 7 (5 original + 2 restock)
    const so2 = await h.ok('POST', '/api/orders/sales', { partyId: c2.id, date: '2026-12-14', wh: wh1, items: [{ productId: p.id, qty: 7, price: 20 }] });
    await h.ok('POST', `/api/orders/sales/${so2.id}/ship`, { date: '2026-12-14', wh: wh1 });

    const voidRes = await h.ok('POST', `/api/landed-cost-adjustments/${adj.id}/void`, { date: '2026-12-15' });
    const rev = voidRes.reversal || voidRes;
    assert.equal(rev.inventoryDelta, 0);
    assert.equal(rev.cogsDelta, -20);
    const a1 = rev.cogsAllocations.find(a => a.salesNo === so1.no);
    const a2 = rev.cogsAllocations.find(a => a.salesNo === so2.no);
    assert.equal(a1.cogsCents, -1000, 'Customer 1 must get exact -10.00');
    assert.equal(a2.cogsCents, -1000, 'Customer 2 must get exact -10.00 (2 restocked units ignored)');
    assert.equal(a2.qty, 5);
  } finally {
    await h.close();
  }
});

test('Final Audit B3 - B08 & mixed-wh check: multi-wh 4+6 +20 balances 60/60/120 with AVG note; neg-stock 409; +2/-2 check offset indicator', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties', 'reports'],
      orderApprove: { purchase: false, sales: false },
      costMethod: 'avg',
      allowNegativeStock: true,
    });
    const wh1 = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
    const wh2 = (await h.ok('POST', '/api/warehouses', { name: '二仓', kind: 'main' })).id;
    const sup = await h.ok('POST', '/api/suppliers', { name: 'B08供应商' });
    const p = await h.ok('POST', '/api/products', { name: 'B08件', unit: '个', cost: 10, price: 20 });

    const po1 = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-10', wh: wh1, items: [{ productId: p.id, qty: 4, price: 10 }] });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: '2026-12-10', wh: wh1, srcOrderKind: 'purchase', srcOrderId: po1.id, items: [{ productId: p.id, sourceLine: 0, qty: 4 }] });
    const po2 = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-10', wh: wh2, items: [{ productId: p.id, qty: 6, price: 10 }] });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: '2026-12-10', wh: wh2, srcOrderKind: 'purchase', srcOrderId: po2.id, items: [{ productId: p.id, sourceLine: 0, qty: 6 }] });
    await h.ok('POST', '/api/landed-cost-adjustments', { purchaseId: po1.id, date: '2026-12-11', actualFreight: 20, idempotencyKey: crypto.randomUUID() });

    const m1 = await h.ok('GET', `/api/reports/material-summary?from=2026-12-01&to=2026-12-31&wh=${wh1}`);
    const r1 = m1.rows.find(r => r.productId === p.id);
    assert.equal(r1.inA, 60);
    assert.equal(r1.endA, 60);
    assert.ok(m1.singleWhAvgNote.includes('全库移动加权均价'));

    const m2 = await h.ok('GET', `/api/reports/material-summary?from=2026-12-01&to=2026-12-31&wh=${wh2}`);
    const r2 = m2.rows.find(r => r.productId === p.id);
    assert.equal(r2.inA, 60);
    assert.equal(r2.endA, 60);

    const mAll = await h.ok('GET', '/api/reports/material-summary?from=2026-12-01&to=2026-12-31');
    const rAll = mAll.rows.find(r => r.productId === p.id);
    assert.equal(rAll.inA, 120);
    assert.equal(rAll.endA, 120);
    assert.equal(mAll.singleWhAvgNote, '');

    // Mixed-warehouse check +2/-2 offset indicator
    const c1 = await h.ok('POST', '/api/checkdocs', { wh: wh1, date: '2026-12-15' });
    await h.ok('POST', `/api/checkdocs/${c1.id}/post`, { date: '2026-12-15', lines: [{ productId: p.id, counted: 6 }] });
    const c2 = await h.ok('POST', '/api/checkdocs', { wh: wh2, date: '2026-12-15' });
    await h.ok('POST', `/api/checkdocs/${c2.id}/post`, { date: '2026-12-15', lines: [{ productId: p.id, counted: 4 }] });
    const mAfterChk = await h.ok('GET', '/api/reports/material-summary?from=2026-12-01&to=2026-12-31');
    const rChk = mAfterChk.rows.find(r => r.productId === p.id);
    assert.equal(rChk.checkStatus, '分仓有差异（盈亏互抵）');

    // Blocker 8: cross-wh negative stock offsetting p.stock=0 must return 409 without writing valueDelta
    await h.ok('PUT', '/api/settings', { costMethod: 'fifo', allowNegativeStock: true });
    const pNeg = await h.ok('POST', '/api/products', { name: 'B08负仓', unit: '个', cost: 10, price: 20 });
    const poN = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-10', wh: wh1, items: [{ productId: pNeg.id, qty: 4, price: 10 }] });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: '2026-12-10', wh: wh1, srcOrderKind: 'purchase', srcOrderId: poN.id, items: [{ productId: pNeg.id, sourceLine: 0, qty: 4 }] });
    await h.ok('POST', '/api/stockdocs', { dir: 'out', type: '其他出库', date: '2026-12-10', wh: wh2, items: [{ productId: pNeg.id, qty: 4 }] });

    const beforeLogs = (await h.ok('GET', '/api/data')).data.stockLogs.filter(l => l.productId === pNeg.id && l.kind === '到岸成本调整').length;
    const negRes = await h.admin('POST', '/api/landed-cost-adjustments', { purchaseId: poN.id, date: '2026-12-11', actualFreight: 20, idempotencyKey: crypto.randomUUID() });
    assert.equal(negRes.status, 409);
    const afterLogs = (await h.ok('GET', '/api/data')).data.stockLogs.filter(l => l.productId === pNeg.id && l.kind === '到岸成本调整').length;
    assert.equal(afterLogs, beforeLogs, 'must not write valueDelta on 409');
  } finally {
    await h.close();
  }
});

test('Final Audit B3 - H09: corrupted FIFO backups rejected 400; valid v2 backup restores 200', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'],
      orderApprove: { purchase: false, sales: false },
      costMethod: 'fifo',
    });
    const wh1 = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
    const sup = await h.ok('POST', '/api/suppliers', { name: 'H09供应商' });
    const p = await h.ok('POST', '/api/products', { name: 'H09件', unit: '个', cost: 10, price: 20 });
    const po = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-10', wh: wh1, items: [{ productId: p.id, qty: 10, price: 10 }] });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: '2026-12-10', wh: wh1, srcOrderKind: 'purchase', srcOrderId: po.id, items: [{ productId: p.id, sourceLine: 0, qty: 10 }] });
    await h.ok('POST', '/api/landed-cost-adjustments', { purchaseId: po.id, date: '2026-12-11', actualFreight: 20, idempotencyKey: crypto.randomUUID() });

    const goodBkp = await h.ok('GET', '/api/backup');
    assert.equal(goodBkp.schemaVersion, 2);

    // 1. Broken layerDeltas[].id
    const bad1 = structuredClone(goodBkp);
    bad1.data.landedCostAdjustments[0].lines[0].layerDeltas[0].id = 'broken_layer_id_xyz';
    assert.equal((await h.admin('POST', '/api/restore', bad1)).status, 400);

    // 2. Broken stockDocs.items[].layerId
    const bad2 = structuredClone(goodBkp);
    bad2.data.stockDocs[0].items[0].layerId = 'nonexistent_layer_999';
    assert.equal((await h.admin('POST', '/api/restore', bad2)).status, 400);

    // 3. Empty costLayers while product has positive stock
    const bad3 = structuredClone(goodBkp);
    bad3.data.costLayers = [];
    assert.equal((await h.admin('POST', '/api/restore', bad3)).status, 400);

    // 4. Valid backup restores cleanly -> 200
    assert.equal((await h.admin('POST', '/api/restore', goodBkp)).status, 200);
  } finally {
    await h.close();
  }
});
