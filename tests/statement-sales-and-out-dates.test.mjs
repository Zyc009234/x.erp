import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const HTML = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'index.html'), 'utf8');

function extractFunc(name) {
  const start = HTML.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `function ${name} not found`);
  let pDepth = 0, i = HTML.indexOf('(', start);
  for (; i < HTML.length; i++) {
    if (HTML[i] === '(') pDepth++;
    else if (HTML[i] === ')') { pDepth--; if (pDepth === 0) break; }
  }
  let depth = 0, inStr = '', escCh = false;
  i = HTML.indexOf('{', i);
  for (; i < HTML.length; i++) {
    const c = HTML[i];
    if (inStr) {
      if (escCh) { escCh = false; continue; }
      if (c === '\\') { escCh = true; continue; }
      if (c === inStr) inStr = '';
      continue;
    }
    if (c === "'" || c === '"' || c === '`') { inStr = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return HTML.slice(start, i + 1); }
  }
  throw new Error(`Unclosed function ${name}`);
}

function buildCtx(db) {
  let printed = null, exported = null;
  const ctx = vm.createContext({
    db,
    ui: { stName: '星辰客户', stFrom: '2026-11-01', stTo: '2026-11-30', stBy: 'sale', stDateBy: 'order', stPayFilter: 'all' },
    ME: { name: '管理员' },
    ORD: {
      sales: { db: 'sales', partyKey: 'customerId', doc: '销售订单', payWord: '销售收款' },
      purchase: { db: 'purchases', partyKey: 'supplierId', doc: '采购订单', payWord: '采购付款' },
      salesReturn: { db: 'salesReturns', partyKey: 'customerId', doc: '销售退货单', payWord: '销售退款' },
      purchaseReturn: { db: 'purchaseReturns', partyKey: 'supplierId', doc: '采购退货单', payWord: '采购退款' },
    },
    esc: s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    sum: (a, fn) => (a || []).reduce((s, x) => s + (+fn(x) || 0), 0),
    can: () => true,
    canMoney: () => true,
    canCost: () => true,
    prodOf: id => (db.products || []).find(p => p.id === id) || { id, sku: '', name: '商品', spec: '', unit: '个', price: 0 },
    lineQty: i => +i.qty || 0,
    linePrice: i => +i.price || 0,
    lineUnit: (i, p) => i.unit || p.unit || '个',
    saleItem: i => ({ price: i.sale ?? i.price }),
    salesCurrency: () => 'CNY',
    currencyFor: () => 'CNY',
    convertCurrency: amt => +amt || 0,
    money: n => '¥' + (+n || 0).toFixed(2),
    badge: t => `<span>${t}</span>`,
    snText: () => '',
    acctName: f => f.account || '银行',
    ppAllocs: () => [],
    orderTotal: o => (o.items || []).reduce((s, i) => s + (+i.qty || 0) * (+i.price || 0), 0),
    paidOf: (k, o) => +o.paid || 0,
    normPartyName: o => o.party || '',
    statementIdentity: name => [...(db.customers || []), ...(db.suppliers || [])].find(x => x.name === name) || null,
    grainStatement: () => ({ rows: [] }),
    today: () => '2026-11-30',
    fmtTime: () => '2026-11-30 12:00',
    printFrame: (title, body) => { printed = { title, body }; },
    exportCSV: (name, headers, rows) => { exported = { name, headers, rows }; },
  });
  const funcs = ['statementPayMeta', 'statementPayCell', 'statementMatchPayFilter', 'orderInvoiceMeta', 'statementInvCell', 'statementData', 'buildFilteredStatement', 'statementHtml', 'stPrint', 'stExport'];
  vm.runInContext(funcs.map(extractFunc).join('\n'), ctx);
  return { ctx, getPrinted: () => printed, getExported: () => exported };
}

test('对账单同时展示销售/采购日期与出/入库日期（页面、打印、Excel 导出同步，含分批/未出库/无关联单兼容）', () => {
  const db = {
    settings: { company: '测试商贸' },
    products: [{ id: 'p1', sku: 'S01', name: '测试商品', spec: '标准', unit: '件', price: 100 }],
    customers: [{ id: 'c1', name: '星辰客户', openingBalance: 0 }],
    suppliers: [{ id: 's1', name: '宏源供应商', openingBalance: 0 }],
    sales: [
      { id: 'so1', no: 'XSD001', customerId: 'c1', date: '2026-11-05', status: '已完成', paid: 100, items: [{ lineId: 'l1', productId: 'p1', qty: 1, price: 100 }] },
      { id: 'so2', no: 'XSD002', customerId: 'c1', date: '2026-11-02', status: '已发货', paid: 0, items: [{ lineId: 'l2', productId: 'p1', qty: 2, price: 100 }] },
      { id: 'so3', no: 'XSD003', customerId: 'c1', date: '2026-11-15', status: '待发货', paid: 0, items: [{ lineId: 'l3', productId: 'p1', qty: 1, price: 100 }] },
    ],
    purchases: [
      { id: 'po1', no: 'CGD001', supplierId: 's1', date: '2026-11-03', status: '已入库', paid: 0, items: [{ lineId: 'pl1', productId: 'p1', qty: 3, price: 60 }] },
    ],
    salesReturns: [],
    purchaseReturns: [],
    stockDocs: [
      { id: 'd1', no: 'CK001', dir: 'out', type: '销售出库', status: '正常', date: '2026-11-08', party: '星辰客户', customerId: 'c1', srcOrderKind: 'sales', srcOrderId: 'so1', srcOrderNo: 'XSD001', items: [{ productId: 'p1', qty: 1, price: 60, sale: 100, sourceLineId: 'l1' }] },
      { id: 'd2', no: 'CK002', dir: 'out', type: '销售出库', status: '正常', date: '2026-11-04', party: '星辰客户', customerId: 'c1', srcOrderKind: 'sales', srcOrderId: 'so2', srcOrderNo: 'XSD002', items: [{ productId: 'p1', qty: 1, price: 60, sale: 100, sourceLineId: 'l2' }] },
      { id: 'd3', no: 'CK003', dir: 'out', type: '销售出库', status: '正常', date: '2026-11-09', party: '星辰客户', customerId: 'c1', srcOrderKind: 'sales', srcOrderId: 'so2', srcOrderNo: 'XSD002', items: [{ productId: 'p1', qty: 1, price: 60, sale: 100, sourceLineId: 'l2' }] },
      { id: 'd4', no: 'CK004', dir: 'out', type: '其他出库', status: '正常', date: '2026-11-18', party: '星辰客户', customerId: 'c1', items: [{ productId: 'p1', qty: 1, price: 60, sale: 100 }] },
      { id: 'd5', no: 'RK001', dir: 'in', type: '采购入库', status: '正常', date: '2026-11-06', party: '宏源供应商', supplierId: 's1', srcOrderKind: 'purchase', srcOrderId: 'po1', srcOrderNo: 'CGD001', items: [{ productId: 'p1', qty: 3, price: 60, sourceLineId: 'pl1' }] },
    ],
    finance: [
      { id: 'f1', date: '2026-11-12', ref: 'XSD001', category: '销售收款', amount: 100, account: '银行' },
    ],
    partyPayments: [],
    repairOrders: [],
    invoices: [],
  };

  const { ctx, getPrinted, getExported } = buildCtx(db);

  // 1) 客户侧按订单日期查询
  const dOrder = ctx.statementData('星辰客户', '2026-11-01', '2026-11-30', 'sale', 'order', 'all');
  // 上半部分收发货明细：有源单展示销售日期+出库日期；无源单销售日期为空
  const l1 = dOrder.lines.find(x => x.o.no === 'CK001');
  assert.equal(l1.orderDate, '2026-11-05');
  assert.equal(l1.stockDate, '2026-11-08');
  const l4 = dOrder.lines.find(x => x.o.no === 'CK004');
  assert.equal(l4.orderDate, '');
  assert.equal(l4.stockDate, '2026-11-18');

  // 下半部分应收账款：单次出库/分批出库/未出库/收款流水
  const ar = dOrder.acc[0];
  assert.equal(ar.kind, 'sales');
  const ev1 = ar.ev.find(e => e.no === 'XSD001' && e.add > 0);
  assert.equal(ev1.orderDate, '2026-11-05');
  assert.equal(ev1.stockDate, '2026-11-08');
  const ev2 = ar.ev.find(e => e.no === 'XSD002');
  assert.equal(ev2.orderDate, '2026-11-02');
  assert.equal(ev2.stockDate, '2026-11-04、2026-11-09');
  const ev3 = ar.ev.find(e => e.no === 'XSD003');
  assert.equal(ev3.orderDate, '2026-11-15');
  assert.equal(ev3.stockDate, '');
  const evPay = ar.ev.find(e => e.sub === 100);
  assert.equal(evPay.orderDate, '2026-11-12');
  assert.equal(evPay.stockDate, '');

  // 2) 客户侧按发货日期查询：分批出库拆成两条，每条保留销售日期 + 当次出库日期
  const dStock = ctx.statementData('星辰客户', '2026-11-01', '2026-11-30', 'sale', 'stock', 'all');
  const so2StockEvs = dStock.acc[0].ev.filter(e => e.no === 'XSD002');
  assert.equal(so2StockEvs.length, 2);
  assert.equal(so2StockEvs[0].orderDate, '2026-11-02');
  assert.equal(so2StockEvs[0].stockDate, '2026-11-04');
  assert.equal(so2StockEvs[1].orderDate, '2026-11-02');
  assert.equal(so2StockEvs[1].stockDate, '2026-11-09');

  // 3) 页面与打印 HTML 同时包含双日期列
  const screenHtml = ctx.statementHtml('星辰客户', '2026-11-01', '2026-11-30', true, false);
  assert.match(screenHtml, /<th>销售\/订单日期<\/th><th>出\/入库日期<\/th>/);
  assert.match(screenHtml, /<th>销售\/业务日期<\/th><th>出库日期<\/th>/);
  assert.match(screenHtml, /<td>2026-11-05<\/td><td>2026-11-08<\/td>/);
  assert.match(screenHtml, /<td>—<\/td><td>2026-11-18<\/td>/);

  ctx.stPrint();
  assert.match(getPrinted().body, /<th>销售\/订单日期<\/th><th>出\/入库日期<\/th>/);
  assert.match(getPrinted().body, /<th>销售\/业务日期<\/th><th>出库日期<\/th>/);

  // 4) Excel/CSV 导出同步双日期列
  ctx.stExport();
  const exp = getExported();
  assert.equal(exp.headers[0], '销售/订单日期');
  assert.equal(exp.headers[1], '出/入库日期');
  const ck1Row = exp.rows.find(r => r[2] === 'CK001');
  assert.equal(ck1Row[0], '2026-11-05');
  assert.equal(ck1Row[1], '2026-11-08');
  const ck4Row = exp.rows.find(r => r[2] === 'CK004');
  assert.equal(ck4Row[0], '');
  assert.equal(ck4Row[1], '2026-11-18');
  const arHeaderIdx = exp.rows.findIndex(r => r[0] === '销售/业务日期' && r[1] === '出库日期');
  assert.ok(arHeaderIdx >= 0, 'CSV 应收账款子表头应包含销售/业务日期和出库日期');
  const arRow1 = exp.rows.slice(arHeaderIdx + 1).find(r => r[2] === 'XSD001' && r[5] === '100.00');
  assert.equal(arRow1[0], '2026-11-05');
  assert.equal(arRow1[1], '2026-11-08');

  // 5) 供应商侧：采购/业务日期 + 入库日期
  const supHtml = ctx.statementHtml('宏源供应商', '2026-11-01', '2026-11-30', true, false);
  assert.match(supHtml, /<th>采购\/业务日期<\/th><th>入库日期<\/th>/);
  assert.match(supHtml, /<td>2026-11-03<\/td><td>2026-11-06<\/td>/);
});
