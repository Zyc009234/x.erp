import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { start } from './helpers/open-api.mjs';

const FORBIDDEN_COST_KEY_RE = /^(price|uprice|cost|costAfter|costCents|baseCost|discount|lineDiscount|landedCost|landedMethod|landedSupplierCny|landedCarrierCny|landedCostAdjusted|confirmedFreightTargetCents|freight|freightUnit|freightByLeg|freightLegSummary|freightAllocations|exchangeRateSnapshot|tax|taxSummary|paid|received|shippingFee|total|supplierUnitPrice|priceSource|salePriceSnapshot|zeroPriceReason|carrierFreightUnrefunded|carrierFreightRecoverable|landedCostDelta|pendingDelta|inventoryDelta|cogsDelta|valueDelta|invoicedAmount|orderAmount)$/i;

function assertNoCostKeys(obj, label, seen = new Set()) {
  if (!obj || typeof obj !== 'object') return;
  if (seen.has(obj)) return;
  seen.add(obj);
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => assertNoCostKeys(v, `${label}[${i}]`, seen));
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    assert.ok(!FORBIDDEN_COST_KEY_RE.test(k), `${label}: forbidden cost/price key leaked: ${k} = ${JSON.stringify(v)}`);
    assertNoCostKeys(v, `${label}.${k}`, seen);
  }
}

test('Pragmatic 3A Batch 1 - B02: explicit allowlist masks confirmedFreightTargetCents & pmCost valueDelta/cogsDelta', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties', 'projects'],
    });
    const wh1 = await h.ok('POST', '/api/warehouses', { name: '主仓1', isStore: true });
    const sup = await h.ok('POST', '/api/suppliers', { name: 'B02供应商' });
    const prod = await h.ok('POST', '/api/products', { name: 'B02商品', unit: '个', cost: 10, price: 25 });

    const po = await h.ok('POST', '/api/orders/purchase', {
      date: '2026-12-23', partyId: sup.id, partyName: sup.name, wh: wh1.id, storeId: wh1.id,
      remark: '加急到货备注', handler: '李仓管',
      items: [{ productId: prod.id, qty: 10, price: 10 }],
    });
    await h.ok('POST', `/api/orders/purchase/${po.id}/approve`, {});
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-23', wh: wh1.id, srcOrderKind: 'purchase', srcOrderId: po.id,
      items: [{ productId: prod.id, sourceLine: 0, qty: 10 }],
    });
    const adj = await h.ok('POST', '/api/landed-cost-adjustments', {
      purchaseId: po.id, actualFreight: 51.24, date: '2026-12-23',
      idempotencyKey: crypto.randomUUID(),
    });
    assert.equal(adj.actualFreight, 51.24);

    // User with purchase + inv.view + inv.in, NO inv.cost
    const rNoCost = await h.ok('POST', '/api/roles', {
      name: '仓管采购无成本', perms: ['purchase', 'inv.view', 'inv.in'],
    });
    await h.ok('POST', '/api/users', {
      username: 'u_b02', name: '无成本仓管', password: 'Password123!', roleId: rNoCost.id,
    });
    const tokNoCost = (await h.ok('POST', '/api/login', { username: 'u_b02', password: 'Password123!' }, null)).token;

    const dataRes = await h.ok('GET', '/api/data', undefined, tokNoCost);
    const seenPo = dataRes.data.purchases.find(x => x.id === po.id);
    assert.ok(seenPo, 'B02: operational PO must remain visible');
    assert.equal(seenPo.items[0].qty, 10, 'B02: operational item qty must remain intact');
    assert.equal(seenPo.items[0].productId, prod.id, 'B02: operational productId must remain intact');
    assert.equal(seenPo.no, po.no, 'B02: operational PO no must remain intact');
    assert.equal(seenPo.remark, '加急到货备注', 'B02: operational remark must remain intact');
    assert.equal(seenPo.handler, '李仓管', 'B02: operational handler must remain intact');
    assertNoCostKeys(seenPo, '/api/data.purchases[po]');

    const ordersRes = await h.ok('GET', '/api/orders/purchase', undefined, tokNoCost);
    const listedPo = ordersRes.find(x => x.id === po.id);
    assert.ok(listedPo, 'B02: PO must appear in listOrders');
    assertNoCostKeys(listedPo, '/api/orders/purchase[po]');

    for (const sd of dataRes.data.stockDocs) {
      for (const it of (sd.items || [])) {
        assertNoCostKeys(it, '/api/data.stockDocs.items');
      }
    }
    for (const sl of dataRes.data.stockLogs) {
      assert.equal(sl.valueDelta, undefined, 'B02: stockLogs must not leak valueDelta');
      assert.equal(sl.cogsDelta, undefined, 'B02: stockLogs must not leak cogsDelta');
      assert.equal(sl.cost, undefined, 'B02: stockLogs must not leak cost');
      assert.equal(sl.costAfter, undefined, 'B02: stockLogs must not leak costAfter');
    }

    // Also verify landed-cost-adjustments requires inv.cost
    const adjListForbidden = await h.admin('GET', '/api/landed-cost-adjustments', undefined, tokNoCost);
    assert.equal(adjListForbidden.status, 403, 'B02: user without inv.cost cannot list adjustments');

    // Verify pending PO for inv.in-only user (without purchase perm) also has no confirmedFreightTargetCents
    const poPending = await h.ok('POST', '/api/orders/purchase', {
      date: '2026-12-23', partyId: sup.id, partyName: sup.name, wh: wh1.id, storeId: wh1.id,
      items: [{ productId: prod.id, qty: 3, price: 20 }],
    });
    const rInvOnly = await h.ok('POST', '/api/roles', {
      name: '仅入库仓管', perms: ['inv.in', 'inv.view'],
    });
    await h.ok('POST', '/api/users', {
      username: 'u_invonly', name: '入库员', password: 'Password123!', roleId: rInvOnly.id,
    });
    const tokInvOnly = (await h.ok('POST', '/api/login', { username: 'u_invonly', password: 'Password123!' }, null)).token;
    const invOnlyData = await h.ok('GET', '/api/data', undefined, tokInvOnly);
    const pendingSeen = invOnlyData.data.purchases.find(x => x.id === poPending.id);
    if (pendingSeen) {
      assert.equal(pendingSeen.items[0].qty, 3);
      assertNoCostKeys(pendingSeen, '/api/data.purchases[pending]');
    }
  } finally {
    await h.close();
  }
});

test('Pragmatic 3A Batch 1 - H02: transfer to Store 2 blocks convert idempotent replay with 403', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'],
    });
    const wh1 = await h.ok('POST', '/api/warehouses', { name: '门店一仓', isStore: true });
    const wh2 = await h.ok('POST', '/api/warehouses', { name: '门店二仓', isStore: true });
    const sup = await h.ok('POST', '/api/suppliers', { name: 'H02供应商' });
    const prod = await h.ok('POST', '/api/products', { name: 'H02商品', unit: '个', cost: 10, price: 25 });

    const rConv = await h.ok('POST', '/api/roles', {
      name: 'H02转单角色', perms: ['purchase', 'purchase.request', 'purchase.request.approve', 'inv.cost', 'purchase.request.price'],
    });
    await h.ok('POST', '/api/users', { username: 'u_h02', name: 'H02员', password: 'Password123!', roleId: rConv.id });
    await h.ok('PUT', '/api/settings/store-scopes', { roles: { [rConv.id]: [wh1.id] } });
    await h.ok('PUT', '/api/purchase-request-flow', { steps: [{ name: '审批', approvers: ['u_h02'], mode: 'any' }] });
    const tokConv = (await h.ok('POST', '/api/login', { username: 'u_h02', password: 'Password123!' }, null)).token;

    const pr = await h.ok('POST', '/api/purchase-requests', {
      idempotencyKey: crypto.randomUUID(),
      date: '2026-12-23', purpose: 'H02调店测试', wh: wh1.id,
      items: [{ productId: prod.id, qty: 20, estimatedPrice: 42 }],
    });
    const prSub = await h.ok('POST', `/api/purchase-requests/${pr.id}/actions/submit`, { version: pr.version, idempotencyKey: crypto.randomUUID() });
    const prApp = await h.ok('POST', `/api/purchase-requests/${pr.id}/actions/approve`, { version: prSub.version, idempotencyKey: crypto.randomUUID() }, tokConv);

    const convertKey = crypto.randomUUID();
    const convBody = {
      idempotencyKey: convertKey, confirmMode: true, supplierId: sup.id, date: '2026-12-23', wh: wh1.id,
      sources: [{ requestId: prApp.id, lineId: prApp.items[0].lineId, version: prApp.version, qty: 20, price: 10, freight: 15 }],
    };
    const conv1 = await h.ok('POST', '/api/purchase-requests/convert', convBody, tokConv);
    assert.equal(conv1.orders.length, 1);
    const origPoId = conv1.orders[0].id;

    // Step 1: revoke inv.cost -> replay 200 and masked
    await h.ok('PUT', `/api/roles/${rConv.id}`, {
      name: 'H02转单角色', perms: ['purchase', 'purchase.request', 'purchase.request.approve'],
    });
    const replayNoCost = await h.ok('POST', '/api/purchase-requests/convert', convBody, tokConv);
    assert.equal(replayNoCost.id, origPoId);
    assertNoCostKeys(replayNoCost, 'H02 replay without inv.cost');

    // Step 2: transfer user to Store 2 ONLY -> purchase list is 0, replay MUST return 403 and leak nothing!
    await h.ok('PUT', '/api/settings/store-scopes', { roles: { [rConv.id]: [wh2.id] } });
    const listAfterTransfer = await h.ok('GET', '/api/orders/purchase', undefined, tokConv);
    assert.equal(listAfterTransfer.length, 0, 'H02: after transfer to Store 2, PO list must be empty');

    const replayTransferred = await h.admin('POST', '/api/purchase-requests/convert', convBody, tokConv);
    assert.equal(replayTransferred.status, 403, 'H02: replay after transfer to Store 2 must return 403');
    const leaked = JSON.stringify(replayTransferred.data || {});
    assert.ok(!leaked.includes('21500') && !leaked.includes('215'), 'H02: 403 response must not leak PO total');

    // Ensure no new PO was created
    const allPos = await h.ok('GET', '/api/orders/purchase');
    assert.equal(allPos.length, 1, 'H02: replay must not create duplicate PO');
  } finally {
    await h.close();
  }
});

test('Pragmatic 3A Batch 1 - H10: finance+inv.print cannot mark invisible POs; missing scope rejected; mixed batch atomic', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'],
    });
    const wh1 = await h.ok('POST', '/api/warehouses', { name: 'H10主仓', isStore: true });
    const sup = await h.ok('POST', '/api/suppliers', { name: 'H10供应商' });
    const cust = await h.ok('POST', '/api/customers', { name: 'H10客户' });
    const prod = await h.ok('POST', '/api/products', { name: 'H10商品', unit: '个', cost: 10, price: 25 });

    const adminPo = await h.ok('POST', '/api/orders/purchase', {
      date: '2026-12-23', partyId: sup.id, partyName: sup.name, wh: wh1.id, storeId: wh1.id,
      items: [{ productId: prod.id, qty: 5, price: 10 }],
    });
    const adminSo = await h.ok('POST', '/api/orders/sales', {
      date: '2026-12-23', partyId: cust.id, partyName: cust.name, wh: wh1.id, storeId: wh1.id,
      items: [{ productId: prod.id, qty: 2, price: 25 }],
    });

    // finance + inv.print WITHOUT purchase and WITHOUT reports.all
    const rFinPrint = await h.ok('POST', '/api/roles', { name: '财务仅打印', perms: ['finance', 'inv.print'] });
    await h.ok('POST', '/api/users', { username: 'u_finp', name: '财务打印员', password: 'Password123!', roleId: rFinPrint.id });
    const tokFinPrint = (await h.ok('POST', '/api/login', { username: 'u_finp', password: 'Password123!' }, null)).token;

    const finData = await h.ok('GET', '/api/data', undefined, tokFinPrint);
    assert.equal(finData.data.purchases.length, 0, 'H10: finance-only without reports.all should see 0 admin POs in /api/data');
    const finPoList = await h.admin('GET', '/api/orders/purchase', undefined, tokFinPrint);
    assert.equal(finPoList.status, 403, 'H10: finance-only without purchase perm cannot call /api/orders/purchase');

    const finMarkRes = await h.admin('POST', '/api/statements/mark-reconciled', {
      orderRefs: [{ kind: 'purchase', id: adminPo.id }],
      partyName: sup.name, from: '2026-12-01', to: '2026-12-31',
    }, tokFinPrint);
    assert.equal(finMarkRes.status, 403, 'H10: finance+inv.print must get 403 marking invisible PO');

    // Missing partyName or missing date range -> 400
    const noParty = await h.admin('POST', '/api/statements/mark-reconciled', {
      orderRefs: [{ kind: 'purchase', id: adminPo.id }],
      from: '2026-12-01', to: '2026-12-31',
    });
    assert.equal(noParty.status, 400, 'H10: missing partyName must return 400');

    const noDate = await h.admin('POST', '/api/statements/mark-reconciled', {
      orderRefs: [{ kind: 'purchase', id: adminPo.id }],
      partyName: sup.name,
    });
    assert.equal(noDate.status, 400, 'H10: missing date range must return 400');

    // Check dateBy=order vs stock
    const rec = await h.ok('POST', '/api/orders/purchase', {
      date: '2026-11-20', partyId: sup.id, partyName: sup.name, wh: wh1.id, storeId: wh1.id,
      items: [{ productId: prod.id, qty: 2, price: 10 }],
    });
    await h.ok('POST', `/api/orders/purchase/${rec.id}/approve`, {});
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-15', wh: wh1.id, srcOrderKind: 'purchase', srcOrderId: rec.id,
      items: [{ productId: prod.id, sourceLine: 0, qty: 2 }],
    });
    const wrongOrderDateMode = await h.admin('POST', '/api/statements/mark-reconciled', {
      orderRefs: [{ kind: 'purchase', id: rec.id }],
      partyName: sup.name, from: '2026-12-01', to: '2026-12-31', dateBy: 'order',
    });
    assert.equal(wrongOrderDateMode.status, 400, 'H10: dateBy=order must reject Nov order even if Dec received');
    const okStockDateMode = await h.ok('POST', '/api/statements/mark-reconciled', {
      orderRefs: [{ kind: 'purchase', id: rec.id }],
      partyName: sup.name, from: '2026-12-01', to: '2026-12-31', dateBy: 'stock',
    });
    assert.equal(okStockDateMode.updated, 1, 'H10: dateBy=stock must accept Dec received');

    // Mixed batch: 1 visible + 1 invisible -> atomic 403, NEITHER changed
    const rOwnSales = await h.ok('POST', '/api/roles', { name: 'H10业务员', perms: ['sales', 'inv.print', 'parties'] });
    await h.ok('POST', '/api/users', { username: 'u_sal', name: '业务员', password: 'Password123!', roleId: rOwnSales.id });
    const tokSal = (await h.ok('POST', '/api/login', { username: 'u_sal', password: 'Password123!' }, null)).token;
    const custSal = await h.ok('POST', '/api/customers', { name: 'H10自有客户' }, tokSal);
    const ownSo = await h.ok('POST', '/api/orders/sales', {
      date: '2026-12-23', partyId: custSal.id, partyName: custSal.name, wh: wh1.id, storeId: wh1.id,
      items: [{ productId: prod.id, qty: 1, price: 25 }],
    }, tokSal);
    const mixedRes = await h.admin('POST', '/api/statements/mark-reconciled', {
      orderRefs: [{ kind: 'sales', id: ownSo.id }, { kind: 'purchase', id: adminPo.id }],
      partyName: custSal.name, from: '2026-12-01', to: '2026-12-31',
    }, tokSal);
    assert.equal(mixedRes.status, 403, 'H10: mixed authorized + unauthorized batch must fail 403');
    const checkOwn = (await h.ok('GET', '/api/orders/sales')).find(x => x.id === ownSo.id);
    assert.ok(!checkOwn.reconciledAt, 'H10: rejected mixed batch must NOT mutate authorized order');
    const checkAdminPo = (await h.ok('GET', '/api/orders/purchase')).find(x => x.id === adminPo.id);
    assert.ok(!checkAdminPo.reconciledAt, 'H10: admin PO must remain unmarked');
    assert.ok(adminSo.id);
  } finally {
    await h.close();
  }
});

test('Pragmatic 3A Batch 1 - B11: WH1-only user cannot list, replay, or void cross-WH adjustment', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'],
    });
    const wh1 = await h.ok('POST', '/api/warehouses', { name: '一仓', isStore: true });
    const wh2 = await h.ok('POST', '/api/warehouses', { name: '二仓', isStore: true });
    const sup = await h.ok('POST', '/api/suppliers', { name: 'B11供应商' });
    const prod = await h.ok('POST', '/api/products', { name: 'B11商品', unit: '个', cost: 10, price: 25 });

    const po = await h.ok('POST', '/api/orders/purchase', {
      date: '2026-12-23', partyId: sup.id, partyName: sup.name, wh: wh1.id, storeId: wh1.id,
      remark: '加急到货备注', handler: '李仓管',
      items: [{ productId: prod.id, qty: 10, price: 10 }],
    });
    await h.ok('POST', `/api/orders/purchase/${po.id}/approve`, {});
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-23', wh: wh1.id, srcOrderKind: 'purchase', srcOrderId: po.id,
      items: [{ productId: prod.id, sourceLine: 0, qty: 4 }],
    });
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-23', wh: wh2.id, srcOrderKind: 'purchase', srcOrderId: po.id,
      items: [{ productId: prod.id, sourceLine: 0, qty: 6 }],
    });
    const adjKey = crypto.randomUUID();
    const adj = await h.ok('POST', '/api/landed-cost-adjustments', {
      purchaseId: po.id, actualFreight: 51.24, date: '2026-12-23', idempotencyKey: adjKey,
    });
    assert.deepEqual(new Set(adj.receiptWhs), new Set([wh1.id, wh2.id]));

    const rWh1 = await h.ok('POST', '/api/roles', { name: '一仓成本员', perms: ['purchase', 'inv.cost', 'inv.view'] });
    await h.ok('POST', '/api/users', { username: 'u_wh1', name: '一仓员', password: 'Password123!', roleId: rWh1.id });
    await h.ok('PUT', '/api/settings/store-scopes', { roles: { [rWh1.id]: [wh1.id] } });
    const tokWh1 = (await h.ok('POST', '/api/login', { username: 'u_wh1', password: 'Password123!' }, null)).token;

    const listWh1 = await h.ok('GET', '/api/landed-cost-adjustments', undefined, tokWh1);
    assert.ok(!listWh1.some(x => x.id === adj.id), 'B11: WH1-only user must NOT see cross-WH adjustment in list');

    const replayWh1 = await h.admin('POST', '/api/landed-cost-adjustments', {
      purchaseId: po.id, actualFreight: 51.24, date: '2026-12-23', idempotencyKey: adjKey,
    }, tokWh1);
    assert.equal(replayWh1.status, 403, 'B11: WH1-only user must get 403 replaying cross-WH adjustment key');
    assert.ok(!JSON.stringify(replayWh1.data || {}).includes('51.24'), 'B11: 403 response must not leak 51.24');

    const voidWh1 = await h.admin('POST', `/api/landed-cost-adjustments/${adj.id}/void`, {}, tokWh1);
    assert.equal(voidWh1.status, 403, 'B11: WH1-only user must get 403 voiding cross-WH adjustment');

    // Verify admin still sees it as 正常
    const adminList = await h.ok('GET', '/api/landed-cost-adjustments');
    const stillActive = adminList.find(x => x.id === adj.id);
    assert.equal(stillActive.status, '正常', 'B11: rejected void must leave adjustment active');
  } finally {
    await h.close();
  }
});

test('Pragmatic 3A Batch 1 - M08: rejects zero-width/invisible chars and normalizes full-width dash', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', { modules: ['finance', 'purchase', 'sales', 'parties'] });
    const wh1 = await h.ok('POST', '/api/warehouses', { name: 'M08仓', isStore: true });
    const sup = await h.ok('POST', '/api/suppliers', { name: 'M08供应商' });
    const cust = await h.ok('POST', '/api/customers', { name: 'M08客户' });

    const invBase = await h.ok('POST', '/api/invoices', {
      dir: 'in', status: '已收票', date: '2026-12-23', storeId: wh1.id,
      partyId: sup.id, partyName: sup.name,
      invNo: '25312000000099990001', amount: 500, taxRate: 13,
    });
    assert.ok(invBase.id);

    // Zero-width space U+200B -> 400
    const zwRes = await h.admin('POST', '/api/invoices', {
      dir: 'in', status: '已收票', date: '2026-12-23', storeId: wh1.id,
      partyId: sup.id, partyName: sup.name,
      invNo: '2531200000\u200B0099990001', amount: 500, taxRate: 13,
    });
    assert.equal(zwRes.status, 400, 'M08: zero-width space in invNo must be rejected with 400');

    // BOM U+FEFF in invCode -> 400
    const bomRes = await h.admin('POST', '/api/invoices', {
      dir: 'in', status: '已收票', date: '2026-12-23', storeId: wh1.id,
      partyId: sup.id, partyName: sup.name,
      invNo: '25312000000099990002', invCode: '\uFEFF123', amount: 500, taxRate: 13,
    });
    assert.equal(bomRes.status, 400, 'M08: invisible BOM char in invCode must be rejected with 400');

    // Full-width dash U+FF0D -> normalized & detected as duplicate 409
    const fwDashRes = await h.admin('POST', '/api/invoices', {
      dir: 'in', status: '已收票', date: '2026-12-23', storeId: wh1.id,
      partyId: sup.id, partyName: sup.name,
      invNo: '2531200000\uFF0D0099990001', amount: 500, taxRate: 13,
    });
    assert.equal(fwDashRes.status, 409, 'M08: full-width dash in 20-digit e-invoice must be detected as duplicate 409');

    // Opposite direction (out) allowed 200
    const oppRes = await h.ok('POST', '/api/invoices', {
      dir: 'out', status: '已开具', date: '2026-12-23', storeId: wh1.id,
      partyId: cust.id, partyName: cust.name,
      invNo: '25312000000099990001', amount: 500, taxRate: 13,
    });
    assert.ok(oppRes.id, 'M08: same number in opposite direction must be allowed');
  } finally {
    await h.close();
  }
});

test('Pragmatic 3A Batch 1 - M07: edit invoice retries failed attachments without duplicate PUT/409 and refreshes version on change', async () => {
  const htmlPath = path.resolve('src/index.html');
  const html = fs.readFileSync(htmlPath, 'utf8');
  const startIdx = html.indexOf('let savedInvId = x ? x.id :');
  const endIdx = html.indexOf('const collectInvLinks =');
  assert.ok(startIdx > 0 && endIdx > startIdx, 'M07: could not locate doSubmitInv block in src/index.html');
  const snippet = html.slice(startIdx, endIdx);

  const calls = [];
  let failFirstFile = true;
  let closed = false;
  const toasts = [];
  const hintEl = { textContent: '' };
  const x = { id: 'inv1', version: 1 };
  const pendingInvFiles = [{ name: 'fapiao.png', data: 'data:image/png;base64,AA==' }];

  const ctx = {
    x,
    ui: {},
    pendingInvFiles,
    $: sel => (sel === '#ivAutoHint' ? hintEl : null),
    reload: async () => {},
    render: () => {},
    closeModal: () => { closed = true; },
    toast: (msg, type) => toasts.push({ msg, type }),
    confirmBox: () => {},
    esc: s => String(s ?? ''),
    money: v => String(v),
    api: async (method, url, body) => {
      calls.push({ method, url, body: body ? { ...body } : undefined });
      if (method === 'PUT' && url === '/api/invoices/inv1') {
        return { id: 'inv1', version: (body.version || 0) + 1 };
      }
      if (method === 'POST' && url === '/api/invoices/inv1/files') {
        if (failFirstFile) {
          failFirstFile = false;
          throw new Error('HTTP 500 上传失败');
        }
        return { ok: true };
      }
      throw new Error(`unexpected api call: ${method} ${url}`);
    },
  };
  vm.createContext(ctx);
  vm.runInContext(`${snippet}\nthis.__doSubmitInv = doSubmitInv;`, ctx);

  const baseBody = { version: 1, dir: 'in', amount: 100, invNo: '25312000000011112222', note: 'v1' };
  // 1st click: PUT succeeds (version 1 -> 2), attachment POST fails 500
  await ctx.__doSubmitInv(baseBody, []);
  assert.equal(calls.filter(c => c.method === 'PUT').length, 1);
  assert.equal(calls.filter(c => c.method === 'POST').length, 1);
  assert.equal(closed, false, 'M07: modal must stay open after attachment failure');
  assert.equal(pendingInvFiles.length, 1, 'M07: failed file must remain queued');
  assert.equal(x.version, 2, 'M07: x.version must update to server version 2');
  assert.ok(hintEl.textContent.includes('不会改写主票或变更关联'));

  // 2nd click (unchanged body): MUST skip PUT completely (no 409!) and retry only failed attachment
  await ctx.__doSubmitInv(baseBody, []);
  assert.equal(calls.filter(c => c.method === 'PUT').length, 1, 'M07: retry with unchanged body must NOT send duplicate PUT');
  assert.equal(calls.filter(c => c.method === 'POST').length, 2, 'M07: failed attachment must be retried');
  assert.equal(closed, true, 'M07: modal must close after retry succeeds');
  assert.equal(pendingInvFiles.length, 0);

  // Dot 1/4 I03: once main invoice save succeeded, retry stays strictly file-only (never sends PUT even if caller passes mutated body)
  pendingInvFiles.push({ name: 'fapiao2.png', data: 'data:image/png;base64,BB==' });
  failFirstFile = false;
  await ctx.__doSubmitInv({ ...baseBody, version: 1, note: 'edited-after-fail' }, []);
  const putCalls = calls.filter(c => c.method === 'PUT');
  assert.equal(putCalls.length, 1, '1/4 I03: once main invoice saved, subsequent retry must stay strictly file-only');
  assert.equal(calls.filter(c => c.method === 'POST').length, 3, '1/4 I03: queued attachment still uploads');
});
