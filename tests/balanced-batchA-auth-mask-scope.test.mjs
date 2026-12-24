import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { start } from './helpers/open-api.mjs';

test('Balanced Batch A (B02, H02, B12, H10, M08): masking, idempotent replay, repair delete scope, statement reconcile perms & 20-digit e-invoice isolation', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties', 'repair'],
    });

    const whA = await h.ok('POST', '/api/warehouses', { name: '门店A仓', isStore: true });
    const whB = await h.ok('POST', '/api/warehouses', { name: '门店B仓', isStore: true });
    const sup = await h.ok('POST', '/api/suppliers', { name: 'BatchA供应商' });
    const cust = await h.ok('POST', '/api/customers', { name: 'BatchA客户' });
    const prod = await h.ok('POST', '/api/products', { name: 'BatchA商品', unit: '个', cost: 10, price: 25 });

    // Create a PO in whA with unit price 12.50
    const poA = await h.ok('POST', '/api/orders/purchase', {
      date: '2026-12-23', partyId: sup.id, partyName: sup.name, wh: whA.id, storeId: whA.id,
      items: [{ productId: prod.id, qty: 10, price: 12.5 }],
    });

    // --- B02: purchase-bare-quote requires inv.cost & respects storeScope ---
    const rNoCost = await h.ok('POST', '/api/roles', { name: '无成本采购', perms: ['purchase'] });
    await h.ok('POST', '/api/users', { username: 'u_nocost', name: '无成本员', password: 'Password123!', roleId: rNoCost.id });
    const tokNoCost = (await h.ok('POST', '/api/login', { username: 'u_nocost', password: 'Password123!' }, null)).token;

    const qNoCost = (await h.ok('POST', '/api/purchase/quote-preview', { productId: prod.id, supplierId: sup.id }, tokNoCost)).items[0];
    assert.equal(qNoCost.suggestedPrice, null, 'B02: user without inv.cost must get null suggestedPrice');
    assert.equal(qNoCost.suggestedBasePrice, null, 'B02: user without inv.cost must get null suggestedBasePrice');
    assert.equal(qNoCost.lastPurchaseUnitPrice, null, 'B02: user without inv.cost must get null lastPurchaseUnitPrice');
    assert.equal(qNoCost.priceSource, '', 'B02: user without inv.cost must get empty priceSource');

    const rStoreB = await h.ok('POST', '/api/roles', {
      name: 'B店全权', perms: ['purchase', 'inv.cost', 'repair', 'finance', 'parties'],
    });
    const rStoreA = await h.ok('POST', '/api/roles', {
      name: 'A店全权', perms: ['purchase', 'inv.cost', 'finance', 'parties'],
    });
    await h.ok('PUT', '/api/settings/store-scopes', {
      roles: { [rStoreA.id]: [whA.id], [rStoreB.id]: [whB.id] },
    });
    await h.ok('POST', '/api/users', { username: 'u_storeb', name: 'B店员', password: 'Password123!', roleId: rStoreB.id });
    const tokStoreB = (await h.ok('POST', '/api/login', { username: 'u_storeb', password: 'Password123!' }, null)).token;

    const qStoreB = (await h.ok('POST', '/api/purchase/quote-preview', { productId: prod.id, supplierId: sup.id }, tokStoreB)).items[0];
    assert.equal(qStoreB.lastPurchaseUnitPrice, null, 'B02: Store B must not see Store A supplier quote');

    await h.ok('POST', '/api/users', { username: 'u_storea', name: 'A店员', password: 'Password123!', roleId: rStoreA.id });
    const tokStoreA = (await h.ok('POST', '/api/login', { username: 'u_storea', password: 'Password123!' }, null)).token;

    const qStoreA = (await h.ok('POST', '/api/purchase/quote-preview', { productId: prod.id, supplierId: sup.id }, tokStoreA)).items[0];
    assert.equal(qStoreA.suggestedPrice, 12.5, 'B02: Store A should still see its own quote');

    // --- H02: purchase-requests/convert idempotent replay re-masks top-level cost fields after revoking inv.cost ---
    const rConv = await h.ok('POST', '/api/roles', {
      name: '转单员', perms: ['purchase', 'purchase.request', 'purchase.request.approve', 'inv.cost'],
    });
    await h.ok('POST', '/api/users', { username: 'u_conv', name: '转单员', password: 'Password123!', roleId: rConv.id });
    await h.ok('PUT', '/api/purchase-request-flow', { steps: [{ name: '审批', approvers: ['u_conv'], mode: 'any' }] });
    const tokConv = (await h.ok('POST', '/api/login', { username: 'u_conv', password: 'Password123!' }, null)).token;

    const pr = await h.ok('POST', '/api/purchase-requests', {
      idempotencyKey: crypto.randomUUID(),
      date: '2026-12-23', purpose: 'H02重放脱敏测试',
      items: [{ productId: prod.id, qty: 5, estimatedPrice: 12 }],
    });
    const prSub = await h.ok('POST', `/api/purchase-requests/${pr.id}/actions/submit`, { version: pr.version, idempotencyKey: crypto.randomUUID() });
    const prApp = await h.ok('POST', `/api/purchase-requests/${pr.id}/actions/approve`, { version: prSub.version, idempotencyKey: crypto.randomUUID() }, tokConv);

    const idemKey = crypto.randomUUID();
    const conv1 = await h.ok('POST', '/api/purchase-requests/convert', {
      idempotencyKey: idemKey, confirmMode: true, supplierId: sup.id, date: '2026-12-23',
      sources: [{ requestId: prApp.id, lineId: prApp.items[0].lineId, version: prApp.version, qty: 5, price: 12, freight: 15 }],
    }, tokConv);
    assert.equal(conv1.orders.length, 1);

    // Revoke inv.cost from role
    await h.ok('PUT', `/api/roles/${rConv.id}`, {
      name: '转单员', perms: ['purchase', 'purchase.request', 'purchase.request.approve'],
    });
    const convReplay = await h.ok('POST', '/api/purchase-requests/convert', {
      idempotencyKey: idemKey, confirmMode: true, supplierId: sup.id, date: '2026-12-23',
      sources: [{ requestId: prApp.id, lineId: prApp.items[0].lineId, version: prApp.version, qty: 5, price: 12, freight: 15 }],
    }, tokConv);
    assert.equal(convReplay.orders.length, 1);
    assert.equal(convReplay.id, conv1.orders[0].id, 'H02: idempotent replay must return same PO');
    assert.ok(convReplay.total == null, 'H02: replayed top-level total must be masked');
    assert.ok(convReplay.freight == null, 'H02: replayed top-level freight must be masked');
    assert.equal(convReplay.landedCost, undefined, 'H02: replayed top-level must not leak landedCost');
    assert.equal(convReplay.taxSummary, undefined, 'H02: replayed top-level must not leak taxSummary');
    assert.equal(convReplay.grossCents, undefined, 'H02: replayed top-level must not leak grossCents');
    const maskedPo = convReplay.orders[0];
    assert.ok(maskedPo.total == null, 'H02: replayed PO total must be masked');
    assert.ok(maskedPo.freight == null, 'H02: replayed PO freight must be masked');
    assert.equal(maskedPo.landedCost, undefined, 'H02: replayed PO must not leak top-level landedCost');
    assert.equal(maskedPo.taxSummary, undefined, 'H02: replayed PO must not leak top-level taxSummary');
    assert.equal(maskedPo.grossCents, undefined, 'H02: replayed PO must not leak top-level grossCents');
    assert.ok(maskedPo.items[0].price == null, 'H02: replayed PO item price must be masked');

    // --- B12: Cross-store DELETE /api/repairs/:id blocked with 403 ---
    const repA = await h.ok('POST', '/api/repairs', {
      date: '2026-12-23', customerId: cust.id, customerName: cust.name,
      wh: whA.id, storeId: whA.id, deviceName: '测试设备A', faultDesc: '无法开机',
    });
    const delRepRes = await h.admin('DELETE', `/api/repairs/${repA.id}`, undefined, tokStoreB);
    assert.equal(delRepRes.status, 403, 'B12: Store B must receive 403 when deleting Store A repair');
    const dataAfterDel = await h.ok('GET', '/api/data');
    assert.ok(dataAfterDel.data.repairOrders.some(r => r.id === repA.id), 'B12: Store A repair must remain intact');

    // --- H10: mark-reconciled rejects inv.print+parties without biz perm, and validates partyName & date range ---
    const rPrintParty = await h.ok('POST', '/api/roles', { name: '仅打印和往来', perms: ['inv.print', 'parties'] });
    await h.ok('POST', '/api/users', { username: 'u_printparty', name: '打印员', password: 'Password123!', roleId: rPrintParty.id });
    const tokPrintParty = (await h.ok('POST', '/api/login', { username: 'u_printparty', password: 'Password123!' }, null)).token;

    const rRecForbid = await h.admin('POST', '/api/statements/mark-reconciled', {
      orderRefs: [{ kind: 'purchase', id: poA.id }],
    }, tokPrintParty);
    assert.equal(rRecForbid.status, 403, 'H10: inv.print + parties must NOT grant statement reconcile write');

    const rRecWrongParty = await h.admin('POST', '/api/statements/mark-reconciled', {
      orderRefs: [{ kind: 'purchase', id: poA.id }], partyName: '别的往来单位',
    });
    assert.equal(rRecWrongParty.status, 400, 'H10: mismatched partyName must be rejected with 400');

    const rRecWrongDate = await h.admin('POST', '/api/statements/mark-reconciled', {
      orderRefs: [{ kind: 'purchase', id: poA.id }], partyName: sup.name, from: '2026-12-01', to: '2026-12-10',
    });
    assert.equal(rRecWrongDate.status, 400, 'H10: out-of-range date must be rejected with 400');

    const rRecOk = await h.ok('POST', '/api/statements/mark-reconciled', {
      orderRefs: [{ kind: 'purchase', id: poA.id }], partyName: sup.name, from: '2026-12-01', to: '2026-12-31',
    });
    assert.equal(rRecOk.updated, 1, 'H10: valid finance reconcile should succeed');

    // --- M08: 20-digit e-invoice normalization + standalone cross-store isolation without leakage ---
    const invA = await h.ok('POST', '/api/invoices', {
      dir: 'in', status: '已收票', date: '2026-12-23',
      partyId: sup.id, partyName: sup.name,
      invNo: '25312000000012345678', invCode: '111', amount: 888, taxRate: 13,
    }, tokStoreA);
    assert.equal(invA.storeId, whA.id, 'M08: standalone invoice by Store A must record storeId');

    // Same store tries duplicate with full-width digits, spaces & different invCode -> 409
    const dupSameStore = await h.admin('POST', '/api/invoices', {
      dir: 'in', status: '已收票', date: '2026-12-23',
      partyId: sup.id, partyName: sup.name,
      invNo: '２５３１ ２０００-００００１２３４５６７８', invCode: '999', amount: 100, taxRate: 13,
    }, tokStoreA);
    assert.equal(dupSameStore.status, 409, 'M08: 20-digit e-invoice with spaces/full-width/different code must be detected as duplicate');

    // Store B tries registering same 20-digit e-invoice -> 409 with zero Store A detail leakage
    const dupCrossStore = await h.admin('POST', '/api/invoices', {
      dir: 'in', status: '已收票', date: '2026-12-23',
      partyId: sup.id, partyName: sup.name,
      invNo: '2531 2000000012345678', invCode: '', amount: 100, taxRate: 13,
    }, tokStoreB);
    assert.equal(dupCrossStore.status, 409, 'M08: cross-store 20-digit e-invoice conflict must return 409');
    const errText = JSON.stringify(dupCrossStore.data || {});
    assert.ok(!errText.includes(invA.no), 'M08: cross-store conflict must NOT leak Store A invoice no');
    assert.ok(!errText.includes('888'), 'M08: cross-store conflict must NOT leak Store A invoice amount');

    // Store B cannot see or edit Store A standalone invoice
    const dataB = await h.ok('GET', '/api/data', undefined, tokStoreB);
    assert.ok(!dataB.data.invoices.some(i => i.id === invA.id), 'M08: Store B /api/data must hide Store A standalone invoice');
    const editCross = await h.admin('PUT', `/api/invoices/${invA.id}`, { status: '已作废' }, tokStoreB);
    assert.equal(editCross.status, 403, 'M08: Store B cannot edit Store A standalone invoice');
  } finally {
    await h.close();
  }
});
