import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

test('Balanced Batch C (B01, H01, H03, H06, B03, H05, B05, H04, H07, H08): pack-unit invariance, zero-price, CNY lock, supplier-leg paid, refundMode & same-doc penny tail', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'],
      currency: { purchase: 'CNY', sales: 'PHP', rate: 9.65 },
      orderApprove: { purchase: false, sales: false },
    });
    const sup = await h.ok('POST', '/api/suppliers', { name: 'BatchC供应商' });
    const prodBox = await h.ok('POST', '/api/products', {
      name: '箱装件', unit: '个', cost: 3.8, price: 10,
      units: [{ name: '箱', rate: 10 }, { name: '半个', rate: 0.5 }],
    });
    const prodStd = await h.ok('POST', '/api/products', { name: '标准件', unit: '个', cost: 10, price: 20 });

    // --- H03: CNY-only new purchase order; foreign-currency freight leg allowed ---
    const badFxPo = await h.admin('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-23', currency: 'PHP',
      items: [{ productId: prodStd.id, qty: 1, price: 10 }],
    });
    assert.equal(badFxPo.status, 400, 'H03: non-CNY new purchase order must be blocked with 400');

    // --- H01: tiny positive 0.0000001 rejected without zeroPriceReason ---
    const badTiny = await h.admin('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-23', requireZeroPriceReason: true,
      items: [{ productId: prodStd.id, qty: 1, price: 0.0000001 }],
    });
    assert.equal(badTiny.status, 400, 'H01: 0.0000001 without zeroPriceReason must be rejected');

    // --- B01: rate < 1 convert + repeated batch freight allocation invariance (126 stays 126, clear restores 76) ---
    const rApp = await h.ok('POST', '/api/roles', { name: '审单', perms: ['purchase.request', 'purchase.request.approve', 'purchase', 'inv.cost'] });
    await h.ok('POST', '/api/users', { username: 'c_appr', name: '审单员', password: 'Password123!', roleId: rApp.id });
    await h.ok('PUT', '/api/purchase-request-flow', { steps: [{ name: '审', approvers: ['c_appr'], mode: 'any' }] });
    const tokApp = (await h.ok('POST', '/api/login', { username: 'c_appr', password: 'Password123!' }, null)).token;

    const prHalf = await h.ok('POST', '/api/purchase-requests', {
      idempotencyKey: crypto.randomUUID(), date: '2026-12-23', purpose: '小于1换算率',
      items: [{ productId: prodBox.id, unit: '半个', qty: 2, estimatedPrice: 5 }],
    });
    const prHalfSub = await h.ok('POST', `/api/purchase-requests/${prHalf.id}/actions/submit`, { version: prHalf.version, idempotencyKey: crypto.randomUUID() });
    const prHalfApp = await h.ok('POST', `/api/purchase-requests/${prHalf.id}/actions/approve`, { version: prHalfSub.version, idempotencyKey: crypto.randomUUID() }, tokApp);
    const convHalf = await h.ok('POST', '/api/purchase-requests/convert', {
      idempotencyKey: crypto.randomUUID(), confirmMode: true, supplierId: sup.id, date: '2026-12-23',
      sources: [{ requestId: prHalfApp.id, lineId: prHalfApp.items[0].lineId, version: prHalfApp.version, qty: 1, price: 10, priceMode: 'base', priceUnit: '个' }],
    });
    assert.equal(convHalf.orders[0].items[0].price, 10, 'B01: rate<1 base price must stay 10');

    // Pack-unit PO: 2箱 (=20个) @ 38/箱 (=3.80/个), goods=76
    const batch1 = await h.ok('POST', '/api/purchase-batches', { name: 'B01重复分摊批', date: '2026-12-23' });
    const poBox = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-23', batchId: batch1.id, taxMode: 'inclusive',
      items: [{ productId: prodBox.id, unit: '箱', qty: 2, price: 38 }],
    });
    assert.equal(poBox.taxSummary.grossCents, 7600);

    // Allocate 50.00 freight 3 consecutive times -> MUST stay 12600 every time!
    for (let i = 0; i < 3; i++) {
      await h.ok('POST', `/api/purchase-batches/${batch1.id}/allocate-freight`, { freight: 50, method: 'amount' });
      const curPo = (await h.ok('GET', '/api/data')).data.purchases.find(x => x.id === poBox.id);
      assert.equal(curPo.taxSummary.grossCents, 12600, `B01: iteration ${i + 1} grossCents must stay 12600`);
      assert.equal(curPo.items[0].price, 3.8, `B01: iteration ${i + 1} base price must stay 3.8`);
    }
    // H07: legacy single-freight batch reconcile reports legsTotalCny = 50
    const legRec = await h.ok('GET', `/api/purchase-batches/${batch1.id}/freight-reconcile`);
    assert.equal(legRec.summary.legsTotalCny, 50, 'H07: legacy batch.freight must be included in legsTotalCny');

    // Clear allocation -> restores 7600!
    await h.ok('POST', `/api/purchase-batches/${batch1.id}/allocate-freight`, { freight: 0, method: 'amount' });
    const poCleared = (await h.ok('GET', '/api/data')).data.purchases.find(x => x.id === poBox.id);
    assert.equal(poCleared.taxSummary.grossCents, 7600, 'B01: clearing freight must restore exact 7600');

    // Foreign-currency freight leg still works (PHP 7500 @ 9.65 -> CNY 777.20)
    const fxLegRes = await h.ok('POST', `/api/purchase-batches/${batch1.id}/freight-legs`, {
      stage: 'international', currency: 'PHP', amount: 7500, exchangeRate: 9.65,
      shipMode: '船运', allocationMethod: 'amount',
    });
    assert.equal(fxLegRes.leg.cnyAmount, 777.2, 'H03: foreign-currency freight leg must convert to CNY 777.20');

    // --- B03 & H05: Supplier-collected leg paid state derived from PO paid (goods first, then supplier leg) + lock after pay ---
    const batch2 = await h.ok('POST', '/api/purchase-batches', { name: 'B03代收运费批', date: '2026-12-23' });
    const po2 = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-23', batchId: batch2.id, taxMode: 'inclusive',
      items: [{ productId: prodStd.id, qty: 10, price: 10 }],
    });
    const supLeg = (await h.ok('POST', `/api/purchase-batches/${batch2.id}/freight-legs`, {
      stage: 'domestic', currency: 'CNY', amount: 20, settlementParty: 'supplier', allocationMethod: 'amount',
    })).leg;
    await h.ok('POST', `/api/purchase-batches/${batch2.id}/allocate-freight`, { fromLegs: true });

    // Pay 100 (goods only) -> supplier leg derivedPaidCny = 0
    await h.ok('POST', `/api/orders/purchase/${po2.id}/pay`, { amount: 100, date: '2026-12-23' });
    let rec2 = await h.ok('GET', `/api/purchase-batches/${batch2.id}/freight-reconcile`);
    assert.equal(rec2.legs[0].derivedPaidCny, 0, 'B03: paying goods 100 must leave supplier leg paid = 0');
    assert.equal(rec2.legs[0].paid, false);

    // Clear allocation while paid > 0 -> 409
    const clearAfterPay = await h.admin('POST', `/api/purchase-batches/${batch2.id}/allocate-freight`, { freight: 0, method: 'amount' });
    assert.equal(clearAfterPay.status, 409, 'H05: clearing freight after PO payment must return 409');

    // Pay 15 -> supplier leg derivedPaidCny = 15, paid = false
    await h.ok('POST', `/api/orders/purchase/${po2.id}/pay`, { amount: 15, date: '2026-12-23' });
    rec2 = await h.ok('GET', `/api/purchase-batches/${batch2.id}/freight-reconcile`);
    assert.equal(rec2.legs[0].derivedPaidCny, 15, 'B03: paying 115 must allocate 15 to supplier leg');
    assert.equal(rec2.legs[0].paid, false);

    // Pay final 5 -> supplier leg derivedPaidCny = 20, paid = true
    await h.ok('POST', `/api/orders/purchase/${po2.id}/pay`, { amount: 5, date: '2026-12-23' });
    rec2 = await h.ok('GET', `/api/purchase-batches/${batch2.id}/freight-reconcile`);
    assert.equal(rec2.legs[0].derivedPaidCny, 20);
    assert.equal(rec2.legs[0].paid, true, 'B03: paying full 120 must mark supplier leg paid = true');

    // --- B05: Purchase return freightRefundMode (none default / supplier_leg / all) + proportional landedCents ---
    const batch3 = await h.ok('POST', '/api/purchase-batches', { name: 'B05退货运费批', date: '2026-12-23' });
    const po3 = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-23', batchId: batch3.id, taxMode: 'inclusive',
      items: [{ productId: prodStd.id, qty: 10, price: 10 }],
    });
    await h.ok('POST', `/api/purchase-batches/${batch3.id}/freight-legs`, {
      stage: 'domestic', currency: 'CNY', amount: 10, settlementParty: 'supplier', allocationMethod: 'amount',
    });
    await h.ok('POST', `/api/purchase-batches/${batch3.id}/freight-legs`, {
      stage: 'international', currency: 'CNY', amount: 20, settlementParty: 'carrier', allocationMethod: 'amount',
    });
    await h.ok('POST', `/api/purchase-batches/${batch3.id}/allocate-freight`, { fromLegs: true });
    // Receive all 10
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-23', srcOrderKind: 'purchase', srcOrderId: po3.id,
      items: [{ productId: prodStd.id, sourceLine: 0, qty: 10 }],
    });
    // Return 3 with default mode (none) -> refund 30.00 (bare goods), landedCents = 900 (30% of 3000)
    const retNone = await h.ok('POST', '/api/orders/purchaseReturn', {
      partyId: sup.id, date: '2026-12-23', srcId: po3.id,
      items: [{ productId: prodStd.id, srcLine: 0, qty: 3, price: 13 }],
    });
    assert.equal(retNone.taxSummary.grossCents, 3000, 'B05: default freightRefundMode=none must refund bare goods 30.00');
    assert.equal(retNone.items[0].tax.landedCents, 900, 'B05: partial return landedCents must be proportional (900, not full 3000)');

    // Return 3 with supplier_leg -> refund 33.00 (30 goods + 3 supplier leg)
    const retSup = await h.ok('POST', '/api/orders/purchaseReturn', {
      partyId: sup.id, date: '2026-12-23', srcId: po3.id, freightRefundMode: 'supplier_leg',
      items: [{ productId: prodStd.id, srcLine: 0, qty: 3, price: 13 }],
    });
    assert.equal(retSup.taxSummary.grossCents, 3300, 'B05: supplier_leg must refund 30 goods + 3 supplier leg = 33.00');

    // Return 2 with all -> supplier refund still 22.00 (carrier leg never refunded from supplier), carrierFreightRecoverable = 4.00
    const retAll = await h.ok('POST', '/api/orders/purchaseReturn', {
      partyId: sup.id, date: '2026-12-23', srcId: po3.id, freightRefundMode: 'all',
      items: [{ productId: prodStd.id, srcLine: 0, qty: 2, price: 13 }],
    });
    assert.equal(retAll.taxSummary.grossCents, 2200, 'B05: all mode must NOT refund carrier leg from supplier');
    assert.equal(retAll.items[0].carrierFreightRecoverable, 4, 'B05: all mode must record carrierFreightRecoverable = 4');

    // --- H08: Duplicate lines on SAME stockDoc must split 2x1-cent legs as [1,0] and [0,1] ---
    const batch4 = await h.ok('POST', '/api/purchase-batches', { name: 'H08同单拆行批', date: '2026-12-23' });
    const po4 = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-23', batchId: batch4.id, taxMode: 'inclusive',
      items: [{ productId: prodStd.id, qty: 2, price: 10 }],
    });
    await h.ok('POST', `/api/purchase-batches/${batch4.id}/freight-legs`, {
      stage: 'domestic', currency: 'CNY', amount: 0.01, settlementParty: 'carrier', allocationMethod: 'amount',
    });
    await h.ok('POST', `/api/purchase-batches/${batch4.id}/freight-legs`, {
      stage: 'international', currency: 'CNY', amount: 0.01, settlementParty: 'carrier', allocationMethod: 'amount',
    });
    await h.ok('POST', `/api/purchase-batches/${batch4.id}/allocate-freight`, { fromLegs: true });
    const dupDoc = await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-23', srcOrderKind: 'purchase', srcOrderId: po4.id,
      items: [
        { productId: prodStd.id, sourceLine: 0, qty: 1 },
        { productId: prodStd.id, sourceLine: 0, qty: 1 },
      ],
    });
    const l0 = dupDoc.items[0].tax.freightByLeg.map(x => x.cents);
    const l1 = dupDoc.items[1].tax.freightByLeg.map(x => x.cents);
    assert.deepEqual([l0[0] + l1[0], l0[1] + l1[1]], [1, 1], 'H08: same-doc duplicate lines must sum to exact [1, 1] across both legs');

    // --- H04: Static check that #legManualBox mounts on #mform directly with FX CNY conversion ---
    assert.ok(HTML.includes("const fg = $('#mform');"), 'H04: #legManualBox must mount directly on #mform');
    assert.ok(HTML.includes("const tot = cur !== 'CNY' && fx > 0 ? +(rawAmt / fx).toFixed(2) : rawAmt;"), 'H04: manual diff must convert foreign currency to CNY');
  } finally {
    await h.close();
  }
});
