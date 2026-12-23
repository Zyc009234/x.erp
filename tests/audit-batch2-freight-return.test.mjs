import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

test('Audit Batch 2 (B03-B05, H04-H08): mixed payable, legacy batch compat, tax purchase return, manual UI, leg lock, edit preserve, exact partial reconcile & penny split', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'], docApprove: { in: false, out: false }, orderApprove: { purchase: false } });
    const wh = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
    const sup = await h.ok('POST', '/api/suppliers', { name: '混合运费供应商' });
    const pA = await h.ok('POST', '/api/products', { name: '商品A', unit: '个', cost: 1, price: 100 });
    const pB = await h.ok('POST', '/api/products', { name: '商品B', unit: '个', cost: 1, price: 20 });

    // B03 + B05 + H05 + H06: 100 items @ 3.80 = 380, supplier leg 15, carrier leg 35 -> inventory 430, supplier payable 395
    const b1 = await h.ok('POST', '/api/purchase-batches', { name: '混合测试批', code: 'MX01', shipMode: '船运' });
    const po1 = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-23', storeId: wh, batchId: b1.id, taxMode: 'inclusive',
      items: [{ productId: pA.id, qty: 100, price: 3.8, taxRate: 13 }]
    });
    const legSup = (await h.ok('POST', `/api/purchase-batches/${b1.id}/freight-legs`, {
      stage: 'domestic', currency: 'CNY', amount: 15, allocationMethod: 'amount', settlementParty: 'supplier', carrier: '供应商代付物流'
    })).leg;
    const legCar = (await h.ok('POST', `/api/purchase-batches/${b1.id}/freight-legs`, {
      stage: 'international', currency: 'CNY', amount: 35, allocationMethod: 'amount', settlementParty: 'carrier', carrier: '独立货代'
    })).leg;
    await h.ok('POST', `/api/purchase-batches/${b1.id}/allocate-freight`, { freight: 50, method: 'amount' });

    // B03: Supplier-settled leg MUST NOT be independently payable
    const paySupLeg = await h.admin('POST', `/api/purchase-batches/${b1.id}/freight-legs/${legSup.id}/pay`, { date: '2026-12-23' });
    assert.equal(paySupLeg.status, 400);

    // H05: Changing settlementParty on allocated leg MUST be rejected (409) until allocation is cleared
    const mutLeg = await h.admin('PUT', `/api/purchase-batches/${b1.id}/freight-legs/${legCar.id}`, { settlementParty: 'supplier' });
    assert.equal(mutLeg.status, 409);

    // H06: Editing PO preserves freightByLeg and per_leg landedMethod
    const po1Before = (await h.ok('GET', '/api/data')).data.purchases.find(x => x.id === po1.id);
    assert.equal(po1Before.items[0].freightByLeg.length, 2);
    const po1Edited = await h.ok('PUT', `/api/orders/purchase/${po1.id}`, {
      partyId: sup.id, date: '2026-12-23', storeId: wh, batchId: b1.id, taxMode: 'inclusive',
      remark: '补充备注',
      items: [{ lineId: po1Before.items[0].lineId, productId: pA.id, qty: 100, price: 3.8, taxRate: 13 }]
    });
    assert.equal(po1Edited.items[0].freightByLeg.length, 2);
    assert.equal(po1Edited.landedCarrierCny, 35);

    // Receive all 100, then B05: tax purchase return of 10 items with refundFreight=false -> refund 38.00 (NOT 43.00!)
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', wh, date: '2026-12-23', srcOrderKind: 'purchase', srcOrderId: po1.id,
      items: [{ productId: pA.id, qty: 100, sourceLine: 0, sourceLineId: po1Before.items[0].lineId }]
    });
    const retTax = await h.ok('POST', '/api/orders/purchaseReturn', {
      partyId: sup.id, date: '2026-12-23', storeId: wh, srcId: po1.id, refundFreight: false,
      items: [{ productId: pA.id, qty: 10, price: 3.8, srcLine: 0 }]
    });
    assert.equal(+(retTax.taxSummary.grossCents / 100).toFixed(2), 38);
    assert.equal(retTax.items[0].carrierFreightUnrefunded, 5);

    // B04: Legacy single-lump batch freight (no freightLegs) keeps supplier payable = 50 + 20 = 70 and method = 'qty'
    const bLeg = await h.ok('POST', '/api/purchase-batches', { name: '旧式整批', code: 'LG01' });
    const poLeg = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-23', storeId: wh, batchId: bLeg.id,
      items: [{ productId: pB.id, qty: 10, price: 5 }]
    });
    await h.ok('POST', `/api/purchase-batches/${bLeg.id}/allocate-freight`, { freight: 20, method: 'qty' });
    const poLegAfter = (await h.ok('GET', '/api/data')).data.purchases.find(x => x.id === poLeg.id);
    assert.equal(poLegAfter.landedMethod, 'qty');
    assert.equal(poLegAfter.landedCarrierCny, 0);
    assert.equal(poLegAfter.landedSupplierCny, 20);
    // Pay full 70 to supplier -> must succeed (200)
    const pay70 = await h.ok('POST', `/api/orders/purchase/${poLeg.id}/pay`, { amount: 70, date: '2026-12-23' });
    assert.equal(pay70.paid, 70);

    // H07: Partial receipt reconcile by actual line allocation (A=90, B=10, freight=100 by amount; receive A only -> receivedCostCny=90, pendingCostCny=10, alloc receivedCents=9000)
    const bRec = await h.ok('POST', '/api/purchase-batches', { name: '部分入库对账', code: 'PR01' });
    const poRec = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-23', storeId: wh, batchId: bRec.id,
      items: [
        { productId: pA.id, qty: 1, price: 90 },
        { productId: pB.id, qty: 1, price: 10 }
      ]
    });
    await h.ok('POST', `/api/purchase-batches/${bRec.id}/freight-legs`, {
      stage: 'international', currency: 'CNY', amount: 100, allocationMethod: 'amount', settlementParty: 'carrier'
    });
    await h.ok('POST', `/api/purchase-batches/${bRec.id}/allocate-freight`, { freight: 100, method: 'amount' });
    const poRecFull = (await h.ok('GET', '/api/data')).data.purchases.find(x => x.id === poRec.id);
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', wh, date: '2026-12-23', srcOrderKind: 'purchase', srcOrderId: poRec.id,
      items: [{ productId: pA.id, qty: 1, sourceLine: 0, sourceLineId: poRecFull.items[0].lineId }]
    });
    const recRes = await h.ok('GET', `/api/purchase-batches/${bRec.id}/freight-reconcile`);
    assert.equal(recRes.summary.receivedCostCny, 90);
    assert.equal(recRes.summary.pendingCostCny, 10);
    const allocA = recRes.allocations.find(a => a.productId === pA.id);
    assert.equal(allocA.receivedCents, 9000);

    // H08: Penny split across 2 legs of 0.01 each for 2 items, receiving 1 item -> sum(freightByLeg.cents) === landedCents (1 cent)
    const bPen = await h.ok('POST', '/api/purchase-batches', { name: '分币尾差', code: 'PN01' });
    const poPen = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-23', storeId: wh, batchId: bPen.id,
      items: [{ productId: pB.id, qty: 2, price: 10 }]
    });
    await h.ok('POST', `/api/purchase-batches/${bPen.id}/freight-legs`, { stage: 'domestic', currency: 'CNY', amount: 0.01, allocationMethod: 'amount', settlementParty: 'carrier' });
    await h.ok('POST', `/api/purchase-batches/${bPen.id}/freight-legs`, { stage: 'international', currency: 'CNY', amount: 0.01, allocationMethod: 'amount', settlementParty: 'carrier' });
    await h.ok('POST', `/api/purchase-batches/${bPen.id}/allocate-freight`, { freight: 0.02, method: 'amount' });
    const poPenFull = (await h.ok('GET', '/api/data')).data.purchases.find(x => x.id === poPen.id);
    const sdPen1 = await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', wh, date: '2026-12-23', srcOrderKind: 'purchase', srcOrderId: poPen.id,
      items: [{ productId: pB.id, qty: 1, sourceLine: 0, sourceLineId: poPenFull.items[0].lineId }]
    });
    const fbl1 = sdPen1.items[0].tax.freightByLeg;
    assert.equal(fbl1.reduce((s, x) => s + x.cents, 0), sdPen1.items[0].tax.landedCents);

    // UI checks for B03 & H04
    assert.match(HTML, /landedCarrierCny > 0/, 'B03 frontend orderTotal subtracts landedCarrierCny');
    assert.match(HTML, /id="legManualBox"|legManualBox/, 'H04 manual per-order amount matrix UI');
    assert.match(HTML, /id="pbClearAllocBtn"/, 'H05 clear allocation UI button');
  } finally {
    await h.close();
  }
});
