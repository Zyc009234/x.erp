import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.html'), 'utf8');

function loadStatementSandbox(db, ui = {}) {
  const s = html.indexOf('function statementPayMeta(');
  const e = html.indexOf('/* ---------- 序列号查询 ---------- */', s);
  assert.ok(s > 0 && e > s, 'Could not locate statement functions in src/index.html');
  let exported = null;
  let printed = null;
  const ctx = {
    db,
    ui: { stName: '宏达客户', stFrom: '2026-11-01', stTo: '2026-11-30', stBy: 'sale', stDateBy: 'order', stPayFilter: 'all', ...ui },
    ME: { name: '财务小张' },
    ORD: {
      sales: { db: 'sales', partyKey: 'customerId', doc: '销售单', payWord: '收款' },
      salesReturn: { db: 'salesReturns', partyKey: 'customerId', doc: '销售退货' },
      purchase: { db: 'purchases', partyKey: 'supplierId', doc: '采购单', payWord: '付款' },
      purchaseReturn: { db: 'purchaseReturns', partyKey: 'supplierId', doc: '采购退货' },
    },
    can: () => true,
    canMoney: () => true,
    statementIdentity: () => null,
    normPartyName: (o) => o.party || '',
    prodOf: (id) => (db.products || []).find((p) => p.id === id) || { sku: '', name: id, spec: '', unit: '个', price: 0 },
    lineQty: (i) => +i.qty || 0,
    lineUnit: (i, p) => i.unit || p.unit || '个',
    linePrice: (i) => +i.price || 0,
    saleItem: (i) => ({ ...i, price: i.sale }),
    salesCurrency: () => 'CNY',
    currencyFor: () => 'CNY',
    convertCurrency: (v) => v,
    orderTotal: (o) => (o.items || []).reduce((n, i) => n + (+i.qty || 0) * (+i.price || 0), 0) - (+o.discount || 0),
    sum: (arr, fn) => (arr || []).reduce((n, x) => n + (+fn(x) || 0), 0),
    acctName: () => '银行存款',
    ppAllocs: (p) => Array.isArray(p.allocs) ? p.allocs : [],
    esc: (v) => String(v ?? ''),
    badge: (txt, cls) => `<span class="badge ${cls}">${txt}</span>`,
    money: (v) => `¥${Number(v || 0).toFixed(2)}`,
    snText: () => '',
    today: () => '2026-12-18',
    fmtTime: () => '2026-12-18 16:00',
    grainStatement: () => db._grainMock || { rows: [], buy: 0, sale: 0, summary: 0, paid: 0 },
    printFrame: (title, body) => { printed = { title, body }; },
    exportCSV: (name, headers, rows) => { exported = { name, headers, rows }; },
  };
  vm.createContext(ctx);
  vm.runInContext(html.slice(s, e), ctx);
  return { ctx, getExported: () => exported, getPrinted: () => printed };
}

test('#82 Statement paid badge: full/partial/unpaid, cross-period payment, partyPayment alloc, purchase/repair/grain 4 tables, filter, print & CSV export', () => {
  const db = {
    settings: { company: '顺仁工贸' },
    products: [{ id: 'p1', sku: 'SKU-1', name: '螺杆', spec: 'M18', unit: '个', price: 100 }],
    customers: [{ id: 'c1', name: '宏达客户', openingBalance: 0 }],
    suppliers: [{ id: 's1', name: '宏达供应商', openingBalance: 0 }],
    sales: [
      // 11月订单，12月才全额收款（跨期收款）
      { id: 'so1', no: 'SO-1101', customerId: 'c1', date: '2026-11-05', status: '已发货', received: 500, items: [{ productId: 'p1', qty: 5, price: 100 }] },
      // 11月订单，往来款核销部分收款 200 / 500
      { id: 'so2', no: 'SO-1102', customerId: 'c1', date: '2026-11-10', status: '已发货', received: 200, items: [{ productId: 'p1', qty: 5, price: 100 }] },
      // 11月订单，未收款
      { id: 'so3', no: 'SO-1103', customerId: 'c1', date: '2026-11-15', status: '已发货', received: 0, items: [{ productId: 'p1', qty: 3, price: 100 }] },
    ],
    salesReturns: [],
    purchases: [
      { id: 'po1', no: 'PO-1101', supplierId: 's1', date: '2026-11-08', status: '已入库', paid: 400, items: [{ productId: 'p1', qty: 4, price: 100 }] },
    ],
    purchaseReturns: [],
    stockDocs: [
      { id: 'd1', no: 'CK-1101', dir: 'out', type: '销售出库', status: '正常', date: '2026-11-05', party: '宏达客户', srcOrderKind: 'sales', srcOrderId: 'so1', srcOrderNo: 'SO-1101', items: [{ productId: 'p1', qty: 5, price: 60, sale: 100 }] },
      { id: 'd2', no: 'CK-1102', dir: 'out', type: '销售出库', status: '正常', date: '2026-11-10', party: '宏达客户', srcOrderKind: 'sales', srcOrderId: 'so2', srcOrderNo: 'SO-1102', items: [{ productId: 'p1', qty: 5, price: 60, sale: 100 }] },
      { id: 'd3', no: 'CK-1103', dir: 'out', type: '销售出库', status: '正常', date: '2026-11-15', party: '宏达客户', srcOrderKind: 'sales', srcOrderId: 'so3', srcOrderNo: 'SO-1103', items: [{ productId: 'p1', qty: 3, price: 60, sale: 100 }] },
    ],
    finance: [
      // 跨期收款：2026-12-05 收到 11 月 SO-1101 的 500
      { id: 'f1', date: '2026-12-05', ref: 'SO-1101', category: '销售收款', amount: 500 },
      { id: 'f2', date: '2026-11-20', ref: 'PO-1101', category: '采购付款', amount: 400 },
      { id: 'f3', date: '2026-11-25', ref: 'WX-1101', category: '维修收款', amount: 300 },
    ],
    partyPayments: [
      { id: 'pp1', partyType: 'customer', partyId: 'c1', date: '2026-11-18', amount: 200, allocs: [{ orderId: 'so2', no: 'SO-1102', amount: 200 }] },
    ],
    repairOrders: [
      { id: 'r1', no: 'WX-1101', customerId: 'c1', date: '2026-11-12', status: '已完工', deviceName: '空压机', partsTotal: 100, serviceTotal: 200, laborFee: 0, otherFee: 0, totalAmount: 300, paid: 300 },
      { id: 'r2', no: 'WX-1102', customerId: 'c1', date: '2026-11-18', status: '已完工', deviceName: '水泵', partsTotal: 0, serviceTotal: 0, laborFee: 150, otherFee: 0, totalAmount: 150, paid: 0 },
    ],
    _grainMock: {
      rows: [
        { date: '2026-11-09', no: 'SL-1', kind: '确认销售', desc: '玉米', amount: 1000, paid: 1000, paidDate: '2026-11-11' },
        { date: '2026-11-14', no: 'SG-1', kind: '粮食收购', desc: '小麦', amount: 800, paid: 300, paidDate: '2026-11-16' },
      ],
      buy: 800, sale: 1000, summary: 0, paid: 1300,
    },
  };

  // 1. All bills mode: check cross-period paid, partial (partyPayment), unpaid, purchase paid, repair & grain
  const { ctx, getExported, getPrinted } = loadStatementSandbox(db);
  const dAll = ctx.statementData('宏达客户', '2026-11-01', '2026-11-30', 'sale', 'order', 'all');
  assert.equal(dAll.lines.length, 3);
  assert.equal(dAll.lines[0].payMeta.label, '已收款');
  assert.equal(dAll.lines[0].payMeta.paidDate, '2026-12-05', 'Cross-period payment date must be captured');
  assert.equal(dAll.lines[1].payMeta.label, '部分收款');
  assert.equal(dAll.lines[1].payMeta.paid, 200);
  assert.equal(dAll.lines[1].payMeta.unpaid, 300);
  assert.equal(dAll.lines[1].payMeta.paidDate, '2026-11-18', 'partyPayment alloc date must be captured');
  assert.equal(dAll.lines[2].payMeta.label, '未收款');
  assert.equal(dAll.lines[2].payMeta.paidDate, '');

  // Purchase side label = 已付款
  const poMeta = ctx.statementPayMeta('purchase', db.purchases[0]);
  assert.equal(poMeta.label, '已付款');
  assert.equal(poMeta.paidDate, '2026-11-20');

  // 2. Filter = unpaid (hide paid bills to prevent duplicate reconciliation)
  const dUnpaid = ctx.statementData('宏达客户', '2026-11-01', '2026-11-30', 'sale', 'order', 'unpaid');
  assert.deepEqual(dUnpaid.lines.map((l) => l.o.no), ['CK-1102', 'CK-1103'], 'Paid SO-1101/CK-1101 must be hidden');
  assert.deepEqual(dUnpaid.repairLines.map((r) => r.no), ['WX-1102'], 'Paid repair WX-1101 must be hidden');

  // 3. Filter = paid (paid only)
  const dPaid = ctx.statementData('宏达客户', '2026-11-01', '2026-11-30', 'sale', 'order', 'paid');
  assert.deepEqual(dPaid.lines.map((l) => l.o.no), ['CK-1101']);
  assert.deepEqual(dPaid.repairLines.map((r) => r.no), ['WX-1101']);

  // 4. HTML screen mode vs Print mode
  const screenHtml = ctx.statementHtml('宏达客户', '2026-11-01', '2026-11-30', true, false);
  assert.ok(screenHtml.includes('badge green plain">已收款</span>'));
  assert.ok(screenHtml.includes('2026-12-05'));
  assert.ok(screenHtml.includes('badge orange plain">部分收款</span>'));
  assert.ok(screenHtml.includes('部分付款')); // grain purchase row

  ctx.stPrint();
  const pr = getPrinted();
  assert.ok(pr && pr.body.includes('已收款（2026-12-05）'), 'Print mode must show clear text with payment date');
  assert.ok(pr.body.includes('部分收款（已结 200.00 · 2026-11-18）'));
  assert.equal(pr.body.includes('badge green'), false, 'Print mode must use plain text, not colored UI badges');

  // 5. CSV export includes status, paid, unpaid, paidDate AND receivables ledger block
  ctx.stExport();
  const exp = getExported();
  assert.ok(exp.headers.includes('收款状态') && exp.headers.includes('订单币种') && exp.headers.includes('订单已收/已付') && exp.headers.includes('订单未结金额') && exp.headers.includes('收款日期'));
  const noIdx = exp.headers.indexOf('单号');
  assert.ok(exp.rows.some((r) => r[noIdx] === 'CK-1101' && r.includes('已收款') && r.includes('2026-12-05')));
  assert.ok(exp.rows.some((r) => String(r[0] || '').includes('应收账款')), 'CSV export must include receivables/payables ledger section');
  assert.ok(exp.rows.some((r) => r[1] === 'WX-1101' && r.includes('已收款') && r.includes('2026-11-25')));
  assert.ok(exp.rows.some((r) => r[1] === 'SG-1' && r.includes('部分付款')));
});
