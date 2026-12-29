import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { start } from './helpers/open-api.mjs';

const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
const todayStr = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
const curMonth = todayStr.slice(0, 7);

test('Dot 11 items comprehensive reproduction & verification (items 1–11)', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['dashboard', 'inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports', 'accounting'],
      docApprove: { in: false, out: false },
      orderApprove: { purchase: false, sales: false },
      purchaseRequestFlow: [],
    });

    const wMain = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
    const whA = (await h.ok('POST', '/api/warehouses', { name: '甲仓A', code: 'WA' })).id;
    const whB = (await h.ok('POST', '/api/warehouses', { name: '乙仓B', code: 'WB' })).id;
    const whC = (await h.ok('POST', '/api/warehouses', { name: '丙仓C', code: 'WC' })).id;
    const sup = await h.ok('POST', '/api/suppliers', { name: '合并供应商' });
    const duA = await h.ok('POST', '/api/demand-units', { name: 'A单位', storeId: whA });
    const duB = await h.ok('POST', '/api/demand-units', { name: 'B单位', storeId: whA });

    await h.ok('PUT', '/api/categories', { list: ['设备/ABC', '设备/abc', '金属类', '辅材类'] });
    const p1 = await h.ok('POST', '/api/products', { sku: 'DOT11-01', name: '跨仓物料', unit: '件', category: '金属类', cost: 10, price: 20, supplierPrice: 10 });
    const p2 = await h.ok('POST', '/api/products', { sku: 'DOT11-02', name: '丙仓独有件', unit: 'kg', category: '辅材类', cost: 5, price: 10, supplierPrice: 5 });

    // Stock: p1 = 1 in whA, 3 in whB, 6 in whC (total 10); p2 = 100 in whC
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh: whA, date: todayStr, items: [{ productId: p1.id, qty: 1, price: 10 }] });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh: whB, date: todayStr, items: [{ productId: p1.id, qty: 3, price: 10 }] });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh: whC, date: todayStr, items: [{ productId: p1.id, qty: 6, price: 10 }] });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh: whC, date: todayStr, items: [{ productId: p2.id, qty: 100, price: 5 }] });

    // === Item 1 (P1-1): #158 whAccessScopes user only authorized for whA (1 pc) ===
    const roleNoCost = await h.ok('POST', '/api/roles', { name: '无成本只读仓员', perms: ['inv.view', 'prod.view', 'reports'] });
    await h.ok('POST', '/api/users', { username: 'u_only_a', name: '甲仓只读员', roleId: roleNoCost.id, password: 'Password123!', readWhIds: [whA], writeWhIds: [whA] });
    const tokOnlyA = (await h.ok('POST', '/api/login', { username: 'u_only_a', password: 'Password123!' }, null)).token;

    const dOnlyA = await h.ok('GET', '/api/data', undefined, tokOnlyA);
    const p1SeenByA = dOnlyA.data.products.find(x => x.id === p1.id);
    assert.equal(p1SeenByA.stock, 1, 'Item 1: p1.stock must be strictly 1 (whA only), NOT 10 across 3 warehouses');
    assert.deepEqual(Object.keys(p1SeenByA.wh), [whA]);
    const p2SeenByA = dOnlyA.data.products.find(x => x.id === p2.id);
    assert.equal(p2SeenByA.stock, 0, 'Item 1: p2.stock must be 0 for whA-only user');

    const ovA = await h.ok('GET', `/api/reports/inventory-overview?from=${curMonth}-01&to=${todayStr}`, undefined, tokOnlyA);
    assert.equal(ovA.kpis.endingStock.skuCount, 1, 'Item 1 & Item 8: overview must return 200 (not 403) and count only whA SKU');
    assert.equal(ovA.kpis.endingStock.qtyByUnit.text, '1 件');

    // === Item 8 (P1-5 残余): no-cost user must NOT see unselected whC item in byTopCategory itemCount ===
    const catSum = ovA.byTopCategory.reduce((s, c) => s + c.itemCount, 0);
    assert.equal(catSum, 1, 'Item 8: byTopCategory itemCount must equal 1 (excluding zero-stock whC item)');
    assert.equal(ovA.byTopCategory.some(c => c.topCat === '辅材类'), false, 'Item 8: unselected whC category must not appear');

    // === Item 2 (P1-3): 设备/ABC & 设备/abc both registered ===
    const pvExactUpper = await h.ok('POST', '/api/products/import/preview', {
      strictCategoryMatch: true,
      rows: [{ sku: 'CAT-U', name: '大写设备', category: '设备/ABC', unit: '个' }],
    });
    assert.equal(pvExactUpper.rows[0].matchedCategory, '设备/ABC', 'Item 2: exact uppercase path must stay 设备/ABC');
    assert.equal(pvExactUpper.rows[0].catStatus, 'exact');

    const pvExactLower = await h.ok('POST', '/api/products/import/preview', {
      strictCategoryMatch: true,
      rows: [{ sku: 'CAT-L', name: '小写设备', category: '设备/abc', unit: '个' }],
    });
    assert.equal(pvExactLower.rows[0].matchedCategory, '设备/abc', 'Item 2: exact lowercase path must stay 设备/abc');
    assert.equal(pvExactLower.rows[0].catStatus, 'exact');

    const pvAmbigCase = await h.ok('POST', '/api/products/import/preview', {
      strictCategoryMatch: true,
      rows: [{ sku: 'CAT-M', name: '混写设备', category: '设备/Abc', unit: '个' }],
    });
    assert.equal(pvAmbigCase.rows[0].catStatus, 'ambiguous', 'Item 2: 设备/Abc with both ABC & abc must require manual choice');
    assert.equal(pvAmbigCase.rows[0].catBlocking, true);
    assert.equal(pvAmbigCase.rows[0].matchedCategory, '');

    // === Item 3 (P1-7): consolidated PO for A (5 pcs / 50) & B (7 pcs / 140) in same warehouse ===
    const apprRole = await h.ok('POST', '/api/roles', { name: '采购审批员', perms: ['purchase', 'purchase.request', 'purchase.request.approve', 'inv.view', 'inv.in', 'inv.cost', 'reports'] });
    await h.ok('POST', '/api/users', { username: 'appr_du', name: '单位审批员', roleId: apprRole.id, password: 'Password123!' });
    const tokAppr = (await h.ok('POST', '/api/login', { username: 'appr_du', password: 'Password123!' }, null)).token;

    const pDuA = await h.ok('POST', '/api/products', { sku: 'DU-A', name: 'A专用件', unit: '件', cost: 10, price: 15, supplierPrice: 10 });
    const pDuB = await h.ok('POST', '/api/products', { sku: 'DU-B', name: 'B专用件', unit: '件', cost: 20, price: 30, supplierPrice: 20 });
    const prA = await h.ok('POST', '/api/purchase-requests', { purpose: 'A需求', demandUnitId: duA.id, wh: whA, date: todayStr, planMonth: curMonth, items: [{ productId: pDuA.id, qty: 5, unit: '件', estimatedPrice: 10 }], idempotencyKey: 'dot11-pr-a-01' });
    const subA = await h.ok('POST', `/api/purchase-requests/${prA.id}/actions/submit`, { version: prA.version, steps: [{ mode: 'all', approvers: ['appr_du'] }], idempotencyKey: 'dot11-sub-a-01' });
    const appA = await h.ok('POST', `/api/purchase-requests/${prA.id}/actions/approve`, { version: subA.version, idempotencyKey: 'dot11-app-a-01' }, tokAppr);

    const prB = await h.ok('POST', '/api/purchase-requests', { purpose: 'B需求', demandUnitId: duB.id, wh: whA, date: todayStr, planMonth: curMonth, items: [{ productId: pDuB.id, qty: 7, unit: '件', estimatedPrice: 20 }], idempotencyKey: 'dot11-pr-b-01' });
    const subB = await h.ok('POST', `/api/purchase-requests/${prB.id}/actions/submit`, { version: prB.version, steps: [{ mode: 'all', approvers: ['appr_du'] }], idempotencyKey: 'dot11-sub-b-01' });
    const appB = await h.ok('POST', `/api/purchase-requests/${prB.id}/actions/approve`, { version: subB.version, idempotencyKey: 'dot11-app-b-01' }, tokAppr);

    const mergedPo = await h.ok('POST', '/api/purchase-requests/convert', {
      confirmMode: true, supplierId: sup.id, wh: whA, idempotencyKey: 'dot11-conv-ab-01',
      sources: [
        { requestId: appA.id, lineId: appA.items[0].lineId, version: appA.version, qty: 5, supplierId: sup.id, wh: whA, price: 10 },
        { requestId: appB.id, lineId: appB.items[0].lineId, version: appB.version, qty: 7, supplierId: sup.id, wh: whA, price: 20 },
      ],
    });
    await h.ok('POST', `/api/orders/purchase/${mergedPo.id}/receive`, {
      wh: whA, date: todayStr, idempotencyKey: 'dot11-rcv-ab-01',
      items: [{ productId: pDuA.id, qty: 5, unit: '件' }, { productId: pDuB.id, qty: 7, unit: '件' }],
    });

    const ovDuA = await h.ok('GET', `/api/reports/inventory-overview?from=${curMonth}-01&to=${todayStr}&demandUnitId=${duA.id}`);
    const ovDuB = await h.ok('GET', `/api/reports/inventory-overview?from=${curMonth}-01&to=${todayStr}&demandUnitId=${duB.id}`);
    assert.equal(ovDuA.kpis.purchaseReceipt.qtyByUnit.text, '5 件', 'Item 3: demandUnit A must show 5 pcs, NOT 12');
    assert.equal(ovDuA.kpis.purchaseReceipt.amount, 50, 'Item 3: demandUnit A must show ¥50, NOT ¥190');
    assert.equal(ovDuB.kpis.purchaseReceipt.qtyByUnit.text, '7 件', 'Item 3: demandUnit B must show 7 pcs, NOT 12');
    assert.equal(ovDuB.kpis.purchaseReceipt.amount, 140, 'Item 3: demandUnit B must show ¥140, NOT ¥190');

    // === Item 11 (P2-4): completionMethod & completionMethodLabel on totals ===
    assert.ok(ovDuA.byWarehouseTotal.completionMethod && ovDuA.byWarehouseTotal.completionMethodLabel, 'Item 11: byWarehouseTotal must carry weight label');
    assert.ok(ovDuA.byMonthTotal.completionMethod && ovDuA.byMonthTotal.completionMethodLabel, 'Item 11: byMonthTotal must carry weight label');
    assert.ok(ovDuA.byDemandUnit.every(d => d.completionMethod && d.completionMethodLabel), 'Item 11: byDemandUnit rows must carry weight label');
    assert.match(html, /compMethodTag\(w,\s*true\)|compCellHtml\(w,\s*true\)/);
    assert.match(html, /compMethodTag\(d\)/);
    assert.match(html, /compCellHtml\(m,\s*false\)/);

    // === Item 4 (#156): scrap 10kg in, dispose 6kg OK, dispose 10kg MUST FAIL 409 (no -6kg) ===
    await h.ok('PUT', '/api/settings/scrap-config', { enabled: true, requireApproval: false, valuationMode: 'residual', allowDisposeWithoutReceipt: false });
    const scrapIn = await h.ok('POST', '/api/scrap-records', { dir: 'in', wh: whA, date: todayStr, category: '金属废料', source: '领用退旧', itemName: '废铜线', unit: 'kg', qty: 10, unitValue: 20 });
    await h.ok('POST', '/api/scrap-records', { dir: 'dispose', wh: whA, date: todayStr, category: '金属废料', disposalMethod: '回收变卖', refInId: scrapIn.id, itemName: '废铜线', unit: 'kg', qty: 6, unitValue: 20, disposalIncome: 120 });
    const overDisp = await h.admin('POST', '/api/scrap-records', { dir: 'dispose', wh: whA, date: todayStr, category: '金属废料', disposalMethod: '回收变卖', itemName: '废铜线', unit: 'kg', qty: 10, unitValue: 20, disposalIncome: 200 });
    assert.equal(overDisp.status, 409, 'Item 4: over-disposal 10kg when only 4kg left must be rejected 409');
    const overDispLinked = await h.admin('POST', '/api/scrap-records', { dir: 'dispose', wh: whA, date: todayStr, category: '金属废料', disposalMethod: '回收变卖', refInId: scrapIn.id, itemName: '废铜线', unit: 'kg', qty: 10, unitValue: 20, disposalIncome: 200 });
    assert.equal(overDispLinked.status, 409, 'Item 4: linked over-disposal must also be rejected 409');
    const scrapSum = await h.ok('GET', `/api/scrap-records/summary?wh=${whA}`);
    assert.equal(scrapSum.totals.onHandQty.text, '4 kg', 'Item 4: remaining balance must stay 4 kg, never -6 kg');

    // === Item 5 (#157): warehouse mode splits 1 pc in special wh vs 9 pcs in normal wh ===
    await h.ok('PUT', '/api/settings/special-material-config', { enabled: true, mode: 'warehouse', designatedWhIds: [whA] });
    const pSp = await h.ok('POST', '/api/products', { sku: 'SP-SPLIT', name: '分仓专项件', unit: '件', cost: 10, price: 20, supplierPrice: 10 });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh: whA, date: todayStr, items: [{ productId: pSp.id, qty: 1, price: 10 }] });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh: whB, date: todayStr, items: [{ productId: pSp.id, qty: 9, price: 10 }] });
    const spRep = await h.ok('GET', `/api/reports/special-material-summary?from=${curMonth}-01&to=${todayStr}`);
    const spRow = spRep.rows.find(r => r.productId === pSp.id && r.isSpecial);
    const nmRow = spRep.rows.find(r => r.productId === pSp.id && !r.isSpecial);
    assert.equal(spRow?.endQ, 1, 'Item 5: special warehouse share must be 1, NOT 10');
    assert.equal(nmRow?.endQ, 9, 'Item 5: normal warehouse share must be 9, NOT 0');

    // === Item 6 & Item 7 (#221): small standard book opening bank ¥100, 5601 expense ¥50, close lock ===
    const book = await h.ok('POST', '/api/accounting/books', { code: 'SMALL-DOT', name: '小企业核验账簿', standard: 'small', currency: 'CNY', startDate: `${curMonth}-01`, independentReview: false, idempotencyKey: 'dot11-book-01' });
    const [yy, mm] = curMonth.split('-').map(Number);
    const lastDay = String(new Date(yy, mm, 0).getDate()).padStart(2, '0');
    const period = await h.ok('POST', `/api/accounting/books/${book.id}/periods`, { start: `${curMonth}-01`, end: `${curMonth}-${lastDay}`, idempotencyKey: 'dot11-per-01' });
    await h.ok('PUT', `/api/accounting/books/${book.id}/opening-balances`, {
      idempotencyKey: 'dot11-ob-01',
      items: [
        { subjectCode: '1002', debitCents: 10000, creditCents: 0 },
        { subjectCode: '4001', debitCents: 0, creditCents: 10000 },
      ],
    });
    const stOb = await h.ok('GET', `/api/accounting/books/${book.id}/statements?from=${curMonth}-01&to=${curMonth}-${lastDay}`);
    assert.equal(stOb.cashflow.openingCashCents, 10000, 'Item 6: cashflow opening must include bank opening ¥100');
    assert.equal(stOb.cashflow.endingCashCents, 10000, 'Item 6: cashflow ending must equal ¥100');

    const v = await h.ok('POST', `/api/accounting/books/${book.id}/vouchers`, {
      date: todayStr, summary: '销售费用报销', idempotencyKey: 'dot11-jv-01',
      lines: [
        { subjectCode: '5601', debitCents: 5000, creditCents: 0 },
        { subjectCode: '1002', debitCents: 0, creditCents: 5000 },
      ],
    });
    const va = await h.ok('POST', `/api/accounting/vouchers/${v.id}/actions/approve`, { version: v.version, idempotencyKey: 'dot11-jva-01' });
    await h.ok('POST', `/api/accounting/vouchers/${va.id}/actions/post`, { version: va.version, idempotencyKey: 'dot11-jvp-01' });

    const stExp = await h.ok('GET', `/api/accounting/books/${book.id}/statements?from=${curMonth}-01&to=${curMonth}-${lastDay}`);
    assert.equal(stExp.income.expenseCents, 5000, 'Item 7: 5601 销售费用 ¥50 must appear in income statement expense');
    assert.equal(stExp.income.netProfitCents, -5000, 'Item 7: net profit must be -¥50');
    assert.equal(stExp.balance.totalAssetsCents, 5000, 'Item 7: assets must drop from ¥100 to ¥50 (NOT increase by ¥50!)');
    assert.equal(stExp.balance.balanced, true, 'Item 7: balance sheet must balance');
    assert.equal(stExp.cashflow.endingCashCents, 5000, 'Item 6+7: cashflow ending must drop to ¥50');

    // Period close lock test using a clean historical period with no pending events
    const bookLock = await h.ok('POST', '/api/accounting/books', { code: 'SMALL-LOCK', name: '结账锁期初账簿', standard: 'small', currency: 'CNY', startDate: '2026-12-01', independentReview: false, idempotencyKey: 'dot11-book-lock-01' });
    const periodLock = await h.ok('POST', `/api/accounting/books/${bookLock.id}/periods`, { start: '2025-12-01', end: '2025-12-31', idempotencyKey: 'dot11-per-lock-01' });
    await h.ok('PUT', `/api/accounting/books/${bookLock.id}/opening-balances`, {
      idempotencyKey: 'dot11-ob-lock-01',
      items: [
        { subjectCode: '1002', debitCents: 10000, creditCents: 0 },
        { subjectCode: '4001', debitCents: 0, creditCents: 10000 },
      ],
    });
    await h.ok('POST', `/api/accounting/periods/${periodLock.id}/close`, { version: periodLock.version, idempotencyKey: 'dot11-cls-01' });
    const obLocked = await h.admin('PUT', `/api/accounting/books/${bookLock.id}/opening-balances`, {
      idempotencyKey: 'dot11-ob-lock-02',
      items: [
        { subjectCode: '1002', debitCents: 20000, creditCents: 0 },
        { subjectCode: '4001', debitCents: 0, creditCents: 20000 },
      ],
    });
    assert.equal(obLocked.status, 409, 'Item 6: modifying opening balances after period close must be rejected 409');

    // === Item 10 (P2-2): mixed-unit export API sets grandTotal.mixedUnits & fmtSubQty prints units ===
    const pMixA = await h.ok('POST', '/api/products', { sku: 'MIX-KG', name: '钢材kg', unit: 'kg', category: '混单类', cost: 2, price: 4 });
    const pMixB = await h.ok('POST', '/api/products', { sku: 'MIX-PC', name: '配件件', unit: '件', category: '混单类', cost: 5, price: 10 });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh: wMain, date: todayStr, items: [{ productId: pMixA.id, qty: 100, price: 2 }] });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wMain, date: todayStr, items: [{ productId: pMixB.id, qty: 3, price: 5 }] });
    const expData = await h.ok('GET', `/api/reports/material-summary-export-data?mode=grouped&from=${curMonth}-01&to=${todayStr}&category=${encodeURIComponent('混单类')}`);
    assert.equal(expData.grandTotal.mixedUnits, true, 'Item 10: grandTotal.mixedUnits must be true');
    assert.equal(expData.groups[0].beginQ.text, '100 kg');
    assert.equal(expData.groups[0].inQ.text, '3 件');
    assert.match(html, /const fmtSubQty = \(qObj, isMixed\) => \(isMixed \|\| qObj\?\.mixed\) \? \(qObj\?\.text \|\| '0'\) : \(qObj\?\.num \?\? 0\);/);

    // === Item 9 (P2-1 残余): whScopeModal binds checkbox onchange to rebuild defaultWh options ===
    assert.match(html, /document\.querySelectorAll\('\[data-ws-row\] input\[type="checkbox"\]'\)\.forEach\(chk => \{ chk\.onchange = \(\) => syncRow\(chk\.closest\('tr'\)\); \}\);/);
  } finally {
    await h.close();
  }
});
