import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { start, root } from './helpers/open-api.mjs';

const HTML = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

test('#62: Stock/purchase Excel import supports per-row freight into inventory weighted cost & preserves 3-col breakdown', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'] });

  const p1 = await h.ok('POST', '/api/products', { sku: 'FR-001', name: '运费测试品A', unit: '个', price: 200, cost: 0 });
  const p2 = await h.ok('POST', '/api/products', { sku: 'FR-002', name: '运费测试品B', unit: '个', price: 100, cost: 0 });
  const p3 = await h.ok('POST', '/api/products', { sku: 'FR-003', name: '无运费兼容品C', unit: '个', price: 100, cost: 0 });
  const sup = await h.ok('POST', '/api/suppliers', { name: '测试供应商F' });

  // 1) Inbound with per-row total freight (10 * 100 + 50 = 105/unit) + unitFreight (5 * 20 + 3/unit = 23/unit) + no freight (10 * 50 = 50/unit)
  const imp = await h.ok('POST', '/api/stockdocs/import', {
    rows: [
      { doc: 'IMP-FR-1', date: '2026-12-17', dir: '入库', type: '采购入库', party: sup.name, sku: 'FR-001', qty: 10, unit: '个', price: 100, freight: 50 },
      { doc: '', date: '', dir: '', type: '', party: '', sku: 'FR-002', qty: 5, unit: '个', price: 20, unitFreight: 3 },
      { doc: '', date: '', dir: '', type: '', party: '', sku: 'FR-003', qty: 10, unit: '个', price: 50 },
    ],
  });
  assert.equal(imp.docs, 1);

  const d = await h.ok('GET', '/api/data');
  const prod1 = d.data.products.find(x => x.id === p1.id);
  const prod2 = d.data.products.find(x => x.id === p2.id);
  const prod3 = d.data.products.find(x => x.id === p3.id);
  assert.equal(prod1.cost, 105);
  assert.equal(prod2.cost, 23);
  assert.equal(prod3.cost, 50);

  const sd = d.data.stockDocs.find(x => x.no === imp.numbers[0]);
  assert.equal(sd.items[0].baseCost, 100);
  assert.equal(sd.items[0].freight, 50);
  assert.equal(sd.items[0].freightUnit, 5);
  assert.equal(sd.items[1].baseCost, 20);
  assert.equal(sd.items[1].freight, 15);
  assert.equal(sd.items[1].freightUnit, 3);
  assert.equal(sd.items[2].freight, undefined);

  // 2) Purchase order import with per-row freight stores landedCost & per-line breakdown
  const impPo = await h.ok('POST', '/api/stockdocs/import', {
    rows: [
      { doc: 'IMP-PO-1', date: '2026-12-17', dir: '采购', party: sup.name, sku: 'FR-001', qty: 4, unit: '个', price: 100, freight: 20 },
    ],
  });
  assert.equal(impPo.docs, 1);
  const d2 = await h.ok('GET', '/api/data');
  const po = d2.data.purchases.find(x => x.no === impPo.numbers[0]);
  assert.equal(po.landedCost, 20);
  assert.equal(po.items[0].freight, 20);
  assert.equal(po.items[0].freightUnit, 5);
  assert.equal(po.items[0].baseCost, 100);

  // 3) Negative freight rejected
  const bad = await fetch(h.base + '/api/stockdocs/import', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + h.token },
    body: JSON.stringify({ rows: [{ doc: 'IMP-BAD', date: '2026-12-17', dir: '入库', sku: 'FR-001', qty: 1, price: 10, freight: -5 }] }),
  });
  assert.equal(bad.status, 400);

  // 4) Frontend preview & detail show 3-column breakdown
  assert.match(HTML, /<th class="num">商品成本<\/th><th class="num">运费分摊<\/th><th class="num">到岸成本<\/th>/);
  assert.match(HTML, /入库到岸成本拆解（商品成本 \+ 运费分摊）/);
});

test('#72: Repair AR flows into partyDue, finance AR list, and customer statement with service/labor/other fee breakdown', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'repairs'] });

  const prod = await h.ok('POST', '/api/products', { name: '主板配件', unit: '块', price: 100, cost: 50, stock: 10 });
  const cust = await h.ok('POST', '/api/customers', { name: '维修对账客户' });

  // Repair order for registered customer: parts 100 + service 上门费 80 + labor 50 + other 20 = 250
  const rep = await h.ok('POST', '/api/repairs', {
    date: '2026-12-17', customerId: cust.id, deviceName: '激光打印机',
    parts: [{ productId: prod.id, qty: 1, price: 100 }],
    serviceItems: [{ name: '上门费', amount: 80 }],
    laborFee: 50, otherFee: 20,
  });
  assert.equal(rep.totalAmount, 250);
  // Partial payment 100 -> remaining 150
  await h.ok('POST', `/api/repairs/${rep.id}/pay`, { amount: 100, date: '2026-12-17' });

  // Walk-in repair order (no customerId): total 120, unpaid 120
  const walkIn = await h.ok('POST', '/api/repairs', {
    date: '2026-12-17', customerName: '散客张三', deviceName: '笔记本', laborFee: 120,
  });
  assert.equal(walkIn.totalAmount, 120);

  const d = (await h.ok('GET', '/api/data')).data;

  // Verify frontend repairPartyDue & statementData in VM
  const dueStart = HTML.indexOf('const repairUnpaid =');
  const dueEnd = HTML.indexOf('\nconst isSalesKind =', dueStart);
  const stStart = HTML.indexOf('function statementData(');
  const stEnd = HTML.indexOf('\nfunction pageStatement(', stStart);
  const ctx = vm.createContext({
    db: d,
    ORD: {
      sales: { db: 'sales', doc: '销售单', party: 'customers', partyKey: 'customerId', payWord: '收款', paidKey: 'received' },
      salesReturn: { db: 'salesReturns', doc: '销售退货单', party: 'customers', partyKey: 'customerId', payWord: '退款', paidKey: 'refunded' },
      purchase: { db: 'purchases', doc: '采购单', party: 'suppliers', partyKey: 'supplierId', payWord: '付款', paidKey: 'paid' },
      purchaseReturn: { db: 'purchaseReturns', doc: '采购退货单', party: 'suppliers', partyKey: 'supplierId', payWord: '退款', paidKey: 'refunded' },
    },
    byId: (arr, id) => (arr || []).find(x => x.id === id),
    sum: (arr, fn) => (arr || []).reduce((s, x) => s + (+fn(x) || 0), 0),
    unpaidOf: () => 0,
    retUnpaid: () => 0,
    unappliedParty: () => 0,
    grainPartyDue: () => 0,
    statementIdentity: () => null,
    normPartyName: o => o.party || '',
    prodOf: id => d.products.find(p => p.id === id) || { name: '', unit: '' },
    saleItem: i => i,
    linePrice: i => +(i.sale ?? i.price ?? 0),
    lineQty: i => +i.qty || 0,
    lineUnit: (i, p) => i.unit || p.unit || '',
    salesCurrency: () => 'CNY',
    currencyFor: () => 'CNY',
    orderTotal: () => 0,
    can: () => true,
    acctName: () => '默认账户',
    ppAllocs: () => [],
  });
  const helpers = vm.runInContext(HTML.slice(dueStart, dueEnd) + '\n' + HTML.slice(stStart, stEnd) + '; ({ repairPartyDue, partyDue, statementData })', ctx);

  // Customer AR = 150; Global AR = 150 + 120 = 270 (walk-in does NOT pollute customer)
  assert.equal(helpers.repairPartyDue(cust.id), 150);
  assert.equal(helpers.partyDue('sales', cust.id), 150);
  assert.equal(helpers.partyDue('sales'), 270);

  // Customer statement includes repair AR (250) + repair payment (100) => close 150, plus repairLines with service/labor/other breakdown
  const st = helpers.statementData(cust.name, '2026-12-01', '2026-12-31', 'sale', 'order');
  assert.equal(st.repairLines.length, 1);
  assert.equal(st.repairLines[0].serviceTotal, 80);
  assert.equal(st.repairLines[0].laborFee, 50);
  assert.equal(st.repairLines[0].otherFee, 20);
  const ar = st.acc.find(a => a.title === '应收账款');
  assert.ok(ar);
  assert.equal(ar.close, 150);
  assert.ok(ar.ev.some(e => e.no === rep.no && e.add === 250 && e.text.includes('服务/维修 80.00') && e.text.includes('工时 50.00')));
  assert.ok(ar.ev.some(e => e.no === rep.no && e.sub === 100 && e.text.includes('维修收款')));

  // Finance AR list & statementHtml/stExport wiring verified
  assert.match(HTML, /const repairRows = kind === 'sales'/);
  assert.match(HTML, /repairPay:/);
  assert.match(HTML, /维修工单费用明细（含配件 \/ 服务 \/ 工时 \/ 上门及其他费用）/);
});
