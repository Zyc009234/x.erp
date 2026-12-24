import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

test('Pragmatic 3A Batch 3 - H06: remark preserves per_leg, unlocked price edit reallocates atomically, paid/batch-locked returns 409', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'],
      orderApprove: { purchase: false, sales: false },
    });
    const wh = await h.ok('POST', '/api/warehouses', { name: 'H06仓', isStore: true });
    const sup = await h.ok('POST', '/api/suppliers', { name: 'H06供应商' });
    const p1 = await h.ok('POST', '/api/products', { name: 'H06甲', unit: '个', cost: 10, price: 30 });
    const p2 = await h.ok('POST', '/api/products', { name: 'H06乙', unit: '个', cost: 10, price: 30 });

    const batch = await h.ok('POST', '/api/purchase-batches', { name: 'H06批次', code: 'BH06' });
    const po = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-23', wh: wh.id, storeId: wh.id, batchId: batch.id,
      items: [{ productId: p1.id, qty: 1, price: 90 }, { productId: p2.id, qty: 1, price: 10 }],
    });
    await h.ok('POST', `/api/purchase-batches/${batch.id}/freight-legs`, {
      stage: 'domestic', currency: 'CNY', amount: 50, allocationMethod: 'amount', settlementParty: 'supplier',
    });
    await h.ok('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { fromLegs: true });

    const afterAlloc = (await h.ok('GET', '/api/orders/purchase')).find(x => x.id === po.id);
    assert.equal(afterAlloc.landedMethod, 'per_leg');
    assert.equal(afterAlloc.items[0].freight, 45);
    assert.equal(afterAlloc.items[1].freight, 5);

    // 1. Edit remark ONLY -> must preserve per_leg & 45/5
    const afterRemark = await h.ok('PUT', `/api/orders/purchase/${po.id}`, {
      partyId: sup.id, date: '2026-12-23', wh: wh.id, storeId: wh.id, batchId: batch.id,
      remark: '仅改备注测试',
      items: afterAlloc.items.map(it => ({ lineId: it.lineId, productId: it.productId, qty: it.qty, price: it.price })),
    });
    assert.equal(afterRemark.landedMethod, 'per_leg', 'H06: remark edit must preserve per_leg');
    assert.equal(afterRemark.landedCost, 50, 'H06: remark edit must preserve landedCost 50');
    assert.equal(afterRemark.items[0].freight, 45);
    assert.equal(afterRemark.items[1].freight, 5);

    // 2. Unlocked price edit 90/10 -> 10/90 (WITHOUT passing landedCost) -> atomically reallocates to 5/45!
    const afterPrice = await h.ok('PUT', `/api/orders/purchase/${po.id}`, {
      partyId: sup.id, date: '2026-12-23', wh: wh.id, storeId: wh.id, batchId: batch.id,
      remark: '改价重算',
      items: [
        { lineId: afterAlloc.items[0].lineId, productId: p1.id, qty: 1, price: 10 },
        { lineId: afterAlloc.items[1].lineId, productId: p2.id, qty: 1, price: 90 },
      ],
    });
    assert.equal(afterPrice.landedMethod, 'per_leg');
    assert.equal(afterPrice.landedCost, 50, 'H06: unlocked price edit must keep allocated freight 50');
    assert.equal(afterPrice.items[0].freight, 5, 'H06: line 1 freight must recompute to 5');
    assert.equal(afterPrice.items[1].freight, 45, 'H06: line 2 freight must recompute to 45');
    assert.equal(afterPrice.freightLegSummary.reduce((s, x) => s + x.amount, 0), 50);

    // Receive and verify inbound costs are 15 and 135 (total 150)
    const sd = await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-23', wh: wh.id, srcOrderKind: 'purchase', srcOrderId: po.id,
      items: [
        { productId: p1.id, sourceLineId: afterPrice.items[0].lineId, qty: 1 },
        { productId: p2.id, sourceLineId: afterPrice.items[1].lineId, qty: 1 },
      ],
    });
    assert.equal(sd.items[0].price, 15, 'H06: inbound cost line 1 must be 10 + 5 = 15');
    assert.equal(sd.items[1].price, 135, 'H06: inbound cost line 2 must be 90 + 45 = 135');

    // 3. Multi-PO batch lock + paid lock: PO2 paid blocks editing PO1 in same batch!
    const batch2 = await h.ok('POST', '/api/purchase-batches', { name: 'H06双单批次', code: 'BH06B' });
    const poA = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-23', wh: wh.id, storeId: wh.id, batchId: batch2.id,
      items: [{ productId: p1.id, qty: 1, price: 100 }],
    });
    const poB = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-23', wh: wh.id, storeId: wh.id, batchId: batch2.id,
      items: [{ productId: p2.id, qty: 1, price: 380 }],
    });
    await h.ok('POST', `/api/purchase-batches/${batch2.id}/freight-legs`, {
      stage: 'domestic', currency: 'CNY', amount: 15, allocationMethod: 'manual', settlementParty: 'supplier',
      manualOrderAmounts: { [poB.id]: 15 },
    });
    await h.ok('POST', `/api/purchase-batches/${batch2.id}/freight-legs`, {
      stage: 'international', currency: 'CNY', amount: 35, allocationMethod: 'manual', settlementParty: 'carrier',
      manualOrderAmounts: { [poB.id]: 35 },
    });
    await h.ok('POST', `/api/purchase-batches/${batch2.id}/allocate-freight`, { fromLegs: true });
    // Pay poB goods 380 + supplier leg 15 = 395
    await h.ok('POST', `/api/orders/purchase/${poB.id}/pay`, { amount: 395, date: '2026-12-23' });

    // Edit poB price -> 409, freight & reconcile intact!
    const blockedPoB = await h.admin('PUT', `/api/orders/purchase/${poB.id}`, {
      partyId: sup.id, date: '2026-12-23', wh: wh.id, storeId: wh.id, batchId: batch2.id,
      items: [{ lineId: poB.items[0].lineId, productId: p2.id, qty: 1, price: 200 }],
    });
    assert.equal(blockedPoB.status, 409, 'H06: paid PO price edit must be blocked 409');
    const recB2 = await h.ok('GET', `/api/purchase-batches/${batch2.id}/freight-reconcile`);
    assert.equal(recB2.summary.paidCny, 15, 'H06: derived supplier paid freight must stay 15');
    assert.equal(recB2.summary.unpaidCny, 35, 'H06: carrier unpaid freight must stay 35');

    // Edit poB landedMethod from per_leg -> amount -> 409!
    const blockedMethodPoB = await h.admin('PUT', `/api/orders/purchase/${poB.id}`, {
      partyId: sup.id, date: '2026-12-23', wh: wh.id, storeId: wh.id, batchId: batch2.id,
      landedMethod: 'amount',
      items: [{ lineId: poB.items[0].lineId, productId: p2.id, qty: 1, price: 380 }],
    });
    assert.equal(blockedMethodPoB.status, 409, 'H06: changing landedMethod from per_leg to amount on paid PO must return 409');

    // Edit poA (unpaid, unreceived) in SAME batch where poB is paid -> 409 batch-wide lock!
    const blockedPoA = await h.admin('PUT', `/api/orders/purchase/${poA.id}`, {
      partyId: sup.id, date: '2026-12-23', wh: wh.id, storeId: wh.id, batchId: batch2.id,
      items: [{ lineId: poA.items[0].lineId, productId: p1.id, qty: 1, price: 200 }],
    });
    assert.equal(blockedPoA.status, 409, 'H06: editing sibling PO in batch with paid PO must be blocked 409');
  } finally {
    await h.close();
  }
});

test('Pragmatic 3A Batch 3 - H07: legacy batch paid freight derived; unshipped returns do NOT deduct received freight', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'],
      orderApprove: { purchase: false, sales: false },
    });
    const wh = await h.ok('POST', '/api/warehouses', { name: 'H07仓', isStore: true });
    const sup = await h.ok('POST', '/api/suppliers', { name: 'H07供应商' });
    const prod = await h.ok('POST', '/api/products', { name: 'H07商品', unit: '个', cost: 10, price: 30 });

    // 1. Legacy batch (no freightLegs, batch.freight = 20), goods 100 + freight 20, paid 120
    const bLegacy = await h.ok('POST', '/api/purchase-batches', { name: 'H07旧批', code: 'BH07L' });
    const poL = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-23', wh: wh.id, storeId: wh.id, batchId: bLegacy.id,
      items: [{ productId: prod.id, qty: 10, price: 10 }],
    });
    await h.ok('POST', `/api/purchase-batches/${bLegacy.id}/allocate-freight`, { freight: 20, method: 'amount' });
    await h.ok('POST', `/api/orders/purchase/${poL.id}/pay`, { amount: 120, date: '2026-12-23' });
    const recLegacy = await h.ok('GET', `/api/purchase-batches/${bLegacy.id}/freight-reconcile`);
    assert.equal(recLegacy.summary.legsTotalCny, 20);
    assert.equal(recLegacy.summary.paidCny, 20, 'H07: legacy batch paid 120 must derive paidCny=20');
    assert.equal(recLegacy.summary.unpaidCny, 0, 'H07: legacy batch paid 120 must derive unpaidCny=0');

    // 2. Freight 50 (15 supplier + 35 carrier), full receipt, 4 returns of 10% each
    const bRet = await h.ok('POST', '/api/purchase-batches', { name: 'H07退货批', code: 'BH07R' });
    const poR = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-23', wh: wh.id, storeId: wh.id, batchId: bRet.id,
      items: [{ productId: prod.id, qty: 100, price: 3.8 }],
    });
    await h.ok('POST', `/api/purchase-batches/${bRet.id}/freight-legs`, {
      stage: 'domestic', currency: 'CNY', amount: 15, allocationMethod: 'amount', settlementParty: 'supplier',
    });
    await h.ok('POST', `/api/purchase-batches/${bRet.id}/freight-legs`, {
      stage: 'international', currency: 'CNY', amount: 35, allocationMethod: 'amount', settlementParty: 'carrier',
    });
    await h.ok('POST', `/api/purchase-batches/${bRet.id}/allocate-freight`, { fromLegs: true });
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-23', wh: wh.id, srcOrderKind: 'purchase', srcOrderId: poR.id,
      items: [{ productId: prod.id, sourceLine: 0, qty: 100 }],
    });

    // Create 4 UNSHIPPED (待出库) returns of 10 pcs each (total freight 20)
    const rets = [];
    for (let i = 0; i < 4; i++) {
      rets.push(await h.ok('POST', '/api/orders/purchaseReturn', {
        partyId: sup.id, srcId: poR.id, date: '2026-12-23', wh: wh.id, storeId: wh.id,
        items: [{ productId: prod.id, srcLine: 0, qty: 10, price: 3.8 }],
      }));
    }
    const recUnshipped = await h.ok('GET', `/api/purchase-batches/${bRet.id}/freight-reconcile`);
    assert.equal(recUnshipped.summary.grossReceivedCostCny, 50);
    assert.equal(recUnshipped.summary.returnedCostCny, 0, 'H07: unshipped returns must NOT deduct freight');
    assert.equal(recUnshipped.summary.receivedCostCny, 50, 'H07: net received freight stays 50 before stock-out');
    assert.equal(recUnshipped.summary.pendingCostCny, 0, 'H07: pending freight must stay 0');

    // Post 1st return stock-out -> returned 5, net received 45, pending 0
    await h.ok('POST', `/api/orders/purchaseReturn/${rets[0].id}/post`, { wh: wh.id, note: 'B3退货出库1' });
    const recAfter1 = await h.ok('GET', `/api/purchase-batches/${bRet.id}/freight-reconcile`);
    assert.equal(recAfter1.summary.grossReceivedCostCny, 50);
    assert.equal(recAfter1.summary.returnedCostCny, 5);
    assert.equal(recAfter1.summary.receivedCostCny, 45);
    assert.equal(recAfter1.summary.pendingCostCny, 0, 'H07: returns must NOT inflate pendingCostCny');

    // Post remaining 3 -> returned 20, net received 30, pending 0
    for (let i = 1; i < 4; i++) await h.ok('POST', `/api/orders/purchaseReturn/${rets[i].id}/post`, { wh: wh.id, note: 'B3退货出库' + (i + 1) });
    const recAfter4 = await h.ok('GET', `/api/purchase-batches/${bRet.id}/freight-reconcile`);
    assert.equal(recAfter4.summary.returnedCostCny, 20);
    assert.equal(recAfter4.summary.receivedCostCny, 30);
    assert.equal(recAfter4.summary.pendingCostCny, 0);
  } finally {
    await h.close();
  }
});

test('Pragmatic 3A Batch 3 - B05: additive bare+leg return cent split prevents 9.99 under-refund', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'],
      orderApprove: { purchase: false, sales: false },
    });
    const wh = await h.ok('POST', '/api/warehouses', { name: 'B05仓', isStore: true });
    const sup = await h.ok('POST', '/api/suppliers', { name: 'B05供应商' });
    const prod = await h.ok('POST', '/api/products', { name: 'B05件', unit: '个', cost: 10, price: 20 });

    const batch = await h.ok('POST', '/api/purchase-batches', { name: 'B05批次', code: 'BB05' });
    const po = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-23', wh: wh.id, storeId: wh.id, batchId: batch.id, taxMode: 'inclusive',
      items: [{ productId: prod.id, qty: 3, price: 10 }],
    });
    await h.ok('POST', `/api/purchase-batches/${batch.id}/freight-legs`, {
      stage: 'domestic', currency: 'CNY', amount: 0.01, allocationMethod: 'amount', settlementParty: 'supplier',
    });
    await h.ok('POST', `/api/purchase-batches/${batch.id}/freight-legs`, {
      stage: 'international', currency: 'CNY', amount: 0.01, allocationMethod: 'amount', settlementParty: 'carrier',
    });
    await h.ok('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { fromLegs: true });
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-23', wh: wh.id, srcOrderKind: 'purchase', srcOrderId: po.id,
      items: [{ productId: prod.id, sourceLine: 0, qty: 3 }],
    });

    const totals = [];
    for (let i = 0; i < 3; i++) {
      const r = await h.ok('POST', '/api/orders/purchaseReturn', {
        partyId: sup.id, srcId: po.id, date: '2026-12-23', wh: wh.id, storeId: wh.id,
        freightRefundMode: 'supplier_leg',
        items: [{ productId: prod.id, srcLine: 0, qty: 1, price: 10 }],
      });
      const amt = +(r.taxSummary.grossCents / 100).toFixed(2);
      assert.ok(amt >= 10, `B05: return #${i + 1} refund ${amt} must NOT drop below bare goods 10.00`);
      totals.push(amt);
    }
    const sum = +totals.reduce((s, x) => s + x, 0).toFixed(2);
    assert.equal(sum, 30.01, `B05: 3 returns must total 30.01 (got ${JSON.stringify(totals)})`);
    assert.equal(totals.filter(x => x === 10.01).length, 1, 'B05: exactly one return gets the 1¢ supplier leg');
  } finally {
    await h.close();
  }
});

test('Pragmatic 3A Batch 3 - H04: manual freight mismatch rejected on leg create & update (never saved bad config)', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'],
      orderApprove: { purchase: false, sales: false },
      currency: { sales: 'PHP', rate: 9.65, cnyToPhp: 9.65 },
    });
    const wh = await h.ok('POST', '/api/warehouses', { name: 'H04仓', isStore: true });
    const sup = await h.ok('POST', '/api/suppliers', { name: 'H04供应商' });
    const prod = await h.ok('POST', '/api/products', { name: 'H04件', unit: '个', cost: 10, price: 20 });

    const batch = await h.ok('POST', '/api/purchase-batches', { name: 'H04批次', code: 'BH04' });
    const po1 = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-23', wh: wh.id, batchId: batch.id, items: [{ productId: prod.id, qty: 10, price: 50 }] });
    const po2 = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-23', wh: wh.id, batchId: batch.id, items: [{ productId: prod.id, qty: 10, price: 50 }] });
    const po3 = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-23', wh: wh.id, batchId: batch.id, items: [{ productId: prod.id, qty: 10, price: 50 }] });

    // Off by 0.01 (434.99 vs 435.00) -> MUST reject 400 at creation!
    const badLeg = await h.admin('POST', `/api/purchase-batches/${batch.id}/freight-legs`, {
      stage: 'domestic', currency: 'CNY', amount: 435, allocationMethod: 'manual',
      manualOrderAmounts: { [po3.id]: 255.81, [po2.id]: 153.88, [po1.id]: 25.30 },
    });
    assert.equal(badLeg.status, 400, 'H04: mismatched manual freight leg must be rejected 400');
    const bAfterBad = (await h.ok('GET', '/api/data')).data.purchaseBatches.find(x => x.id === batch.id);
    assert.equal((bAfterBad.freightLegs || []).length, 0, 'H04: bad manual leg must NOT be persisted');

    // Exact domestic 435.00 + international PHP 7500 / 9.65 = 777.20
    const legDom = await h.ok('POST', `/api/purchase-batches/${batch.id}/freight-legs`, {
      stage: 'domestic', currency: 'CNY', amount: 435, allocationMethod: 'manual',
      manualOrderAmounts: { [po3.id]: 255.81, [po2.id]: 153.88, [po1.id]: 25.31 },
    });
    const badUpd = await h.admin('PUT', `/api/purchase-batches/${batch.id}/freight-legs/${legDom.leg.id}`, {
      manualOrderAmounts: { [po3.id]: 255.81, [po2.id]: 153.88, [po1.id]: 25.30 },
    });
    assert.equal(badUpd.status, 400, 'H04: mismatched manual update must be rejected 400');

    await h.ok('POST', `/api/purchase-batches/${batch.id}/freight-legs`, {
      stage: 'international', currency: 'PHP', amount: 7500, exchangeRate: 9.65, allocationMethod: 'manual',
      manualOrderAmounts: { [po3.id]: 100, [po2.id]: 200, [po1.id]: 477.20 },
    });
    await h.ok('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { fromLegs: true });
    const pos = (await h.ok('GET', '/api/orders/purchase'));
    assert.equal(pos.find(x => x.id === po3.id).landedCost, 355.81);
    assert.equal(pos.find(x => x.id === po2.id).landedCost, 353.88);
    assert.equal(pos.find(x => x.id === po1.id).landedCost, 502.51);
  } finally {
    await h.close();
  }
});

test('Pragmatic 3A Batch 3 - H08: voiding receipt #1 then receiving remainder settles exact 1¢ per leg', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'],
      orderApprove: { purchase: false, sales: false },
    });
    const wh = await h.ok('POST', '/api/warehouses', { name: 'H08仓', isStore: true });
    const sup = await h.ok('POST', '/api/suppliers', { name: 'H08供应商' });
    const prod = await h.ok('POST', '/api/products', { name: 'H08件', unit: '个', cost: 10, price: 20 });

    const batch = await h.ok('POST', '/api/purchase-batches', { name: 'H08批次', code: 'BH08' });
    const po = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-23', wh: wh.id, storeId: wh.id, batchId: batch.id, taxMode: 'inclusive',
      items: [{ productId: prod.id, qty: 3, price: 10 }],
    });
    await h.ok('POST', `/api/purchase-batches/${batch.id}/freight-legs`, {
      stage: 'domestic', currency: 'CNY', amount: 0.01, allocationMethod: 'amount', settlementParty: 'supplier',
    });
    await h.ok('POST', `/api/purchase-batches/${batch.id}/freight-legs`, {
      stage: 'international', currency: 'CNY', amount: 0.01, allocationMethod: 'amount', settlementParty: 'carrier',
    });
    await h.ok('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { fromLegs: true });

    const sd1 = await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-23', wh: wh.id, srcOrderKind: 'purchase', srcOrderId: po.id,
      items: [{ productId: prod.id, sourceLine: 0, qty: 1 }],
    });
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-23', wh: wh.id, srcOrderKind: 'purchase', srcOrderId: po.id,
      items: [{ productId: prod.id, sourceLine: 0, qty: 1 }],
    });
    await h.ok('POST', `/api/stockdocs/${sd1.id}/void`, {});
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-23', wh: wh.id, srcOrderKind: 'purchase', srcOrderId: po.id,
      items: [{ productId: prod.id, sourceLine: 0, qty: 2 }],
    });

    const rec = await h.ok('GET', `/api/purchase-batches/${batch.id}/freight-reconcile`);
    assert.equal(rec.summary.receivedCostCny, 0.02, 'H08: remaining active receipts must total exact 0.02');
    assert.equal(rec.summary.pendingCostCny, 0, 'H08: pendingCostCny must be 0 after full arrival');
    for (const a of rec.allocations) {
      assert.equal(a.receivedCents, 1, `H08: leg ${a.legId} must have exact 1¢ received`);
    }
  } finally {
    await h.close();
  }
});

test('Pragmatic 3A Batch 3 - H03 & #129/#139 UI: PR convert currency locked to CNY and suppliers exclude pure customers by default', () => {
  assert.ok(HTML.includes("id=\"prcCur\" disabled"), 'H03: PR convert currency select must be disabled/locked to CNY');
  assert.ok(HTML.includes("CNY 人民币（货款固定 CNY；外币运费请在合批登记）"), 'H03: PR convert must explain CNY policy');
  assert.ok(HTML.includes("partyPool('suppliers',{roleOnly:!includeCust})"), '#129/#139: PR convert must default to roleOnly suppliers');
  assert.ok(HTML.includes('id="prcShowCustSup"'), '#129/#139: PR convert must provide opt-in customer toggle');
});
