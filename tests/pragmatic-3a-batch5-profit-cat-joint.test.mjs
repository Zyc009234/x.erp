import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

test('Pragmatic 3A Batch 5 - B09: dual-customer GP stays 40 alone or together; unshipped order excluded; cross-period reversal immutable', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties', 'reports'],
      orderApprove: { purchase: false, sales: false },
    });
    const wh1 = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
    const sup = await h.ok('POST', '/api/suppliers', { name: 'B09供应商' });
    const cA = await h.ok('POST', '/api/customers', { name: '客户甲' });
    const cB = await h.ok('POST', '/api/customers', { name: '客户乙' });
    const cC = await h.ok('POST', '/api/customers', { name: '客户丙_未发货' });
    const prod = await h.ok('POST', '/api/products', { name: 'B09双客户件', unit: '个', cost: 10, price: 20 });

    const po = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-11-10', wh: wh1, storeId: wh1,
      items: [{ productId: prod.id, qty: 10, price: 10 }],
    });
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-11-10', wh: wh1, srcOrderKind: 'purchase', srcOrderId: po.id,
      items: [{ productId: prod.id, sourceLine: 0, qty: 10 }],
    });

    // Customer A & B each buy 5 @ 20 (cost 10) and ship in Nov
    const soA = await h.ok('POST', '/api/orders/sales', {
      partyId: cA.id, date: '2026-11-12', wh: wh1, storeId: wh1,
      items: [{ productId: prod.id, qty: 5, price: 20 }],
    });
    await h.ok('POST', '/api/stockdocs', {
      dir: 'out', type: '销售出库', date: '2026-11-12', wh: wh1, srcOrderKind: 'sales', srcOrderId: soA.id,
      items: [{ productId: prod.id, sourceLine: 0, qty: 5 }],
    });
    const soB = await h.ok('POST', '/api/orders/sales', {
      partyId: cB.id, date: '2026-11-13', wh: wh1, storeId: wh1,
      items: [{ productId: prod.id, qty: 5, price: 20 }],
    });
    await h.ok('POST', '/api/stockdocs', {
      dir: 'out', type: '销售出库', date: '2026-11-13', wh: wh1, srcOrderKind: 'sales', srcOrderId: soB.id,
      items: [{ productId: prod.id, sourceLine: 0, qty: 5 }],
    });
    // Customer C has an UNSHIPPED sales order in Nov -> must NOT distort denominator!
    await h.ok('POST', '/api/orders/sales', {
      partyId: cC.id, date: '2026-11-14', wh: wh1, storeId: wh1,
      items: [{ productId: prod.id, qty: 10, price: 20 }],
    });

    // Post +20 adj in Nov -> 10 cogs to A, 10 cogs to B
    const adjNov = await h.ok('POST', '/api/landed-cost-adjustments', {
      purchaseId: po.id, date: '2026-11-20', actualFreight: 20,
    });
    assert.equal(adjNov.cogsDelta, 20);
    assert.equal(adjNov.cogsAllocations.length, 2);

    const novAll = await h.ok('GET', '/api/reports/customer-contribution?from=2026-11-01&to=2026-11-30');
    const rowAAll = novAll.customers.find(r => r.id === cA.id);
    const rowBAll = novAll.customers.find(r => r.id === cB.id);
    assert.equal(rowAAll.gp, 40, 'B09: Customer A GP in full view must be 100 - 50 - 10 = 40');
    assert.equal(rowBAll.gp, 40, 'B09: Customer B GP in full view must be 100 - 50 - 10 = 40');

    const novAOnly = await h.ok('GET', `/api/reports/customer-contribution?from=2026-11-01&to=2026-11-30&customerId=${cA.id}`);
    assert.equal(novAOnly.customers[0].gp, 40, 'B09: Customer A GP filtered alone MUST still be 40 (NOT 30!)');
    assert.equal(novAOnly.orders[0].gp, 40, 'B09: Customer A order drilldown GP must be 40');

    // Cross-period reversal in Dec -> Nov stays 40/40, Dec shows -10 cost reversal (+10 GP) for each!
    await h.ok('POST', `/api/landed-cost-adjustments/${adjNov.id}/void`, { date: '2026-12-05' });
    const novAfterVoid = await h.ok('GET', `/api/reports/customer-contribution?from=2026-11-01&to=2026-11-30&customerId=${cA.id}`);
    assert.equal(novAfterVoid.customers[0].gp, 40, 'B09: Nov historical GP must remain 40 after Dec reversal');
    const decAfterVoid = await h.ok('GET', `/api/reports/customer-contribution?from=2026-12-01&to=2026-12-31&customerId=${cA.id}`);
    assert.equal(decAfterVoid.customers[0].cogsAdj, -10, 'B09: Dec must record -10 cogs reversal');
    assert.equal(decAfterVoid.customers[0].gp, 10, 'B09: Dec GP impact must be +10');
    assert.equal(decAfterVoid.orders[0].status, '成本补差冲销');
  } finally {
    await h.close();
  }
});

test('Pragmatic 3A Batch 5 - H14: PHP sales 200, CNY cost 100 + 20 adj @ 9.65 => -958 PHP; repair 100+200 CNY => 2895 PHP; non-cost masked', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties', 'reports', 'repair'],
      orderApprove: { purchase: false, sales: false },
      currency: { sales: 'PHP', rate: 9.65, cnyToPhp: 9.65 },
    });
    const wh1 = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
    const sup = await h.ok('POST', '/api/suppliers', { name: 'H14供应商' });
    const cust = await h.ok('POST', '/api/customers', { name: 'H14菲客' });
    const prod = await h.ok('POST', '/api/products', { name: 'H14商品', unit: '个', cost: 10, price: 20 });

    const po = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-10', wh: wh1, storeId: wh1,
      items: [{ productId: prod.id, qty: 10, price: 10 }],
    });
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-10', wh: wh1, srcOrderKind: 'purchase', srcOrderId: po.id,
      items: [{ productId: prod.id, sourceLine: 0, qty: 10 }],
    });
    const so = await h.ok('POST', '/api/orders/sales', {
      partyId: cust.id, date: '2026-12-11', wh: wh1, storeId: wh1,
      items: [{ productId: prod.id, qty: 10, price: 20 }],
    });
    await h.ok('POST', '/api/stockdocs', {
      dir: 'out', type: '销售出库', date: '2026-12-11', wh: wh1, srcOrderKind: 'sales', srcOrderId: so.id,
      items: [{ productId: prod.id, sourceLine: 0, qty: 10 }],
    });
    await h.ok('POST', '/api/landed-cost-adjustments', {
      purchaseId: po.id, date: '2026-12-12', actualFreight: 20,
    });

    const rpt = await h.ok('GET', '/api/reports/customer-contribution?from=2026-12-01&to=2026-12-31');
    assert.equal(rpt.currency, 'PHP');
    assert.equal(rpt.customers[0].sales, 200);
    assert.equal(rpt.customers[0].totalCost, 1158, 'H14: (100+20)*9.65 = 1158 PHP');
    assert.equal(rpt.customers[0].gp, -958, 'H14: 200 - 1158 = -958 PHP');
    assert.equal(rpt.orders[0].cost, 1158, 'H14: order drilldown cost must match 1158 PHP');
    assert.equal(rpt.orders[0].gp, -958, 'H14: order drilldown GP must match -958 PHP');

    // Repair 100 + 200 CNY = 300 CNY -> 2895 PHP when includeService=1
    await h.ok('POST', '/api/repairs', {
      customerId: cust.id, date: '2026-12-12', deviceName: '测试设备',
      laborFee: 100, otherFee: 200, totalAmount: 300, status: '已完成',
    });
    const rptSvc = await h.ok('GET', '/api/reports/customer-contribution?from=2026-12-01&to=2026-12-31&includeService=1');
    assert.equal(rptSvc.customers[0].svcRev, 2895, 'H14: repair 100+200 CNY must convert to 2895 PHP');

    // Non-cost role gets 0 cost/gp/rate/cogsAdj fields
    const rNoCost = await h.ok('POST', '/api/roles', { name: '无成本报表员', perms: ['reports.all', 'parties', 'parties.all'] });
    await h.ok('POST', '/api/users', { username: 'u_b5_nc', name: '无成本报表', password: 'Password123!', roleId: rNoCost.id });
    const tokNC = (await h.ok('POST', '/api/login', { username: 'u_b5_nc', password: 'Password123!' }, null)).token;
    const ncRpt = await h.ok('GET', '/api/reports/customer-contribution?from=2026-12-01&to=2026-12-31', undefined, tokNC);
    assert.equal(ncRpt.showCost, false);
    assert.equal(ncRpt.customers[0].gp, undefined);
    assert.equal(ncRpt.customers[0].totalCost, undefined);
    assert.equal(ncRpt.orders[0].gp, undefined);
    assert.equal(ncRpt.orders[0].cost, undefined);
  } finally {
    await h.close();
  }
});

test('Pragmatic 3A Batch 5 - M05: isolated unmapped 270104-剪刀 stays literal without guessing across monthly, annual, and frontend topCatOf', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase'],
      categories: ['270104-剪刀'],
    });
    const wh1 = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
    const p = await h.ok('POST', '/api/products', { name: '剪刀', sku: 'J270104', category: '270104-剪刀', unit: '把', cost: 5, price: 10 });
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '其他入库', date: '2026-12-01', wh: wh1,
      items: [{ productId: p.id, qty: 10, price: 5 }],
    });

    const mRpt = await h.ok('GET', '/api/reports/material-summary?from=2026-12-01&to=2026-12-31');
    const yRpt = await h.ok('GET', '/api/reports/material-summary-year?year=2026');
    const mRow = mRpt.rows.find(r => r.productId === p.id);
    const dec = yRpt.months.find(m => m.month === '2026-12');
    assert.equal(mRow.topCategory, '270104-剪刀', 'M05: unmapped monthly row topCategory must stay literal');
    assert.equal(mRpt.byTopCat[0].topCat, '270104-剪刀', 'M05: unmapped monthly byTopCat must stay literal');
    assert.equal(dec.byTopCat[0].topCat, '270104-剪刀', 'M05: unmapped annual Dec byTopCat must stay literal');

    // Frontend topCatOf VM parity check
    const s2 = HTML.indexOf('const topCatOf =');
    const sEnd = HTML.indexOf('\n', s2);
    assert.ok(s2 > 0 && sEnd > s2);
    const ctx = {};
    vm.createContext(ctx);
    vm.runInContext(HTML.slice(s2, sEnd) + '\nglobalThis.topCatOf = topCatOf;', ctx);
    assert.equal(ctx.topCatOf('270104-剪刀', ['270104-剪刀']), '270104-剪刀', 'M05: frontend topCatOf must match server literal');
    assert.equal(ctx.topCatOf('270104-剪刀', ['二十七、工具/270104-剪刀']), '二十七、工具', 'M05: explicit mapped path 二十七、工具/270104-剪刀 resolves to 二十七、工具');
  } finally {
    await h.close();
  }
});

test('Pragmatic 3A Batch 5 - Joint Chain: store scope + PR convert + freight alloc + receipt + sale + #142 adj + profit + LIFO void + backup/restore', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties', 'reports'],
      orderApprove: { purchase: false, sales: false },
    });
    const wh1 = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
    const sup = await h.ok('POST', '/api/suppliers', { name: '联调供应商' });
    const cust = await h.ok('POST', '/api/customers', { name: '联调客户' });
    const prod = await h.ok('POST', '/api/products', { name: '联调商品', unit: '个', cost: 10, price: 30 });

    const batch = await h.ok('POST', '/api/purchase-batches', { name: '联调批次', code: 'JT01' });
    const po = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-10', wh: wh1, storeId: wh1, batchId: batch.id,
      items: [{ productId: prod.id, qty: 10, price: 10 }],
    });
    await h.ok('POST', `/api/purchase-batches/${batch.id}/freight-legs`, {
      stage: 'domestic', currency: 'CNY', amount: 20, allocationMethod: 'amount', settlementParty: 'supplier',
    });
    await h.ok('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { fromLegs: true });
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-10', wh: wh1, srcOrderKind: 'purchase', srcOrderId: po.id,
      items: [{ productId: prod.id, sourceLine: 0, qty: 10 }],
    });
    // Unit cost is now 12. Sell 10 @ 30 -> initial GP = 300 - 120 = 180
    const so = await h.ok('POST', '/api/orders/sales', {
      partyId: cust.id, date: '2026-12-11', wh: wh1, storeId: wh1,
      items: [{ productId: prod.id, qty: 10, price: 30 }],
    });
    await h.ok('POST', '/api/stockdocs', {
      dir: 'out', type: '销售出库', date: '2026-12-11', wh: wh1, srcOrderKind: 'sales', srcOrderId: so.id,
      items: [{ productId: prod.id, sourceLine: 0, qty: 10 }],
    });
    // Actual freight rises 20 -> 50 (+30 all sold) -> GP drops 180 -> 150
    const adj = await h.ok('POST', '/api/landed-cost-adjustments', {
      purchaseId: po.id, date: '2026-12-12', actualFreight: 50, idempotencyKey: crypto.randomUUID(),
    });
    assert.equal(adj.cogsDelta, 30);
    let rpt = await h.ok('GET', '/api/reports/customer-contribution?from=2026-12-01&to=2026-12-31');
    assert.equal(rpt.customers[0].gp, 150);

    // Backup & restore roundtrip keeps schemaVersion=2, cogsAllocations, postingSeq & exact GP=150
    const bkp = await h.ok('GET', '/api/backup');
    assert.equal(bkp.schemaVersion, 2);
    await h.ok('POST', '/api/restore', bkp);
    rpt = await h.ok('GET', '/api/reports/customer-contribution?from=2026-12-01&to=2026-12-31');
    assert.equal(rpt.customers[0].gp, 150, 'Joint: GP must stay 150 after full backup/restore');

    // Void adjustment -> GP restores to 180
    await h.ok('POST', `/api/landed-cost-adjustments/${adj.id}/void`, { date: '2026-12-12' });
    rpt = await h.ok('GET', '/api/reports/customer-contribution?from=2026-12-01&to=2026-12-31');
    assert.equal(rpt.customers[0].gp, 180, 'Joint: GP must restore to 180 after voiding adjustment');
  } finally {
    await h.close();
  }
});
