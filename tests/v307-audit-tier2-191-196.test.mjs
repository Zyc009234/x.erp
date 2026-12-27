import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { start } from './helpers/open-api.mjs';
import { installCurrencyUI } from './helpers/currency-ui.mjs';

const root = path.resolve(import.meta.dirname, '..');
const html = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');
const serverSrc = fs.readFileSync(path.join(root, 'src/server.js'), 'utf8');
const fnosMainSrc = fs.readFileSync(path.join(root, 'fnos/pkg/cmd/main'), 'utf8');
const xlsxVendorPath = path.join(root, 'src/vendor/xlsx.full.min.js');
const day = () => new Date().toLocaleDateString('en-CA');
const uid = () => crypto.randomUUID();
const extract = (a, b) => {
  const i = html.indexOf(a), j = html.indexOf(b, i);
  assert.ok(i >= 0 && j > i, `missing marker: ${a}`);
  return html.slice(i, j);
};

function loadSheetJS() {
  const code = fs.readFileSync(xlsxVendorPath, 'utf8');
  const ctx = vm.createContext({ console, Uint8Array, ArrayBuffer, DataView, Buffer, Date, Math, Object, Array, String, Number, RegExp, Error, JSON, isNaN, isFinite, parseInt, parseFloat, encodeURIComponent, decodeURIComponent, setTimeout, clearTimeout });
  ctx.global = ctx;
  ctx.window = ctx;
  ctx.self = ctx;
  vm.runInContext(code, ctx);
  return ctx.XLSX;
}

function makeStmtCtx(db) {
  const ctx = vm.createContext({
    db,
    ui: {},
    ORD: {
      sales: { db: 'sales', party: 'customers', partyKey: 'customerId', paidKey: 'received', doc: '销售单', payWord: '收款' },
      salesReturn: { db: 'salesReturns', party: 'customers', partyKey: 'customerId', paidKey: 'refunded', doc: '销售退货单', payWord: '退款' },
      purchase: { db: 'purchases', party: 'suppliers', partyKey: 'supplierId', paidKey: 'paid', doc: '采购单', payWord: '付款' },
      purchaseReturn: { db: 'purchaseReturns', party: 'suppliers', partyKey: 'supplierId', paidKey: 'refunded', doc: '采购退货单', payWord: '退款' },
    },
    sum: (a, f) => a.reduce((s, x) => s + (f(x) || 0), 0),
    byId: (arr, id) => (arr || []).find(x => x.id === id),
    orderTotal: o => (o.items || []).reduce((s, i) => s + i.qty * i.price - (i.lineDiscount || 0), 0) - (o.discount || 0),
    unpaidOf: (k, o) => {
      const C = ctx.ORD[k];
      return +(ctx.orderTotal(o) - (o[C.paidKey] || 0)).toFixed(2);
    },
    prodOf: id => (db.products || []).find(x => x.id === id) || {},
    lineQty: i => i.qty,
    linePrice: i => i.price,
    lineUnit: (i, p) => i.unit || p.unit || '',
    saleItem: i => i,
    normPartyName: o => o.party || '',
    can: () => true,
    acctName: () => '现金',
    ppAllocs: p => p.appliedOrders || [],
    unappliedParty: () => 0,
    grainPartyDue: () => 0,
    repairPartyDue: () => 0,
    grainInCurrency: (_, v) => v,
    esc: v => String(v ?? ''),
    statementPayMeta: () => null,
    statementMatchPayFilter: () => true,
    statementPayCell: () => '',
    statementInvCell: () => '',
    orderInvoiceMeta: () => null,
    grainStatement: () => ({ rows: [] }),
    snText: () => '',
    grainLedger: () => ({ confirmations: new Map(), station: new Map(), customer: new Map(), sales: new Map() }),
  });
  installCurrencyUI(ctx);
  vm.runInContext(extract('// 往来单位的应收', 'const ppAllocs ='), ctx);
  vm.runInContext(extract('const partyDue = ', '\nconst isSalesKind'), ctx);
  vm.runInContext(extract('function statementIdentity(', 'function pageStatement('), ctx);
  vm.runInContext(extract('function statementHtml(', 'function stPrint('), ctx);
  ctx.grainStatement = () => ({ rows: [] });
  return ctx;
}

test('#191 P1-04: unposted returns do not reduce confirmed AR/AP; posted returns do; pendingReturns exposed consistently', () => {
  const db = {
    settings: {},
    customers: [{ id: 'c1', name: '账期客户', openingBalance: 0 }],
    suppliers: [{ id: 's1', name: '账期供应商', openingBalance: 0 }],
    products: [{ id: 'p1', name: '标准品', sku: 'P1', unit: '个', cost: 10, price: 100 }],
    sales: [{ id: 'so1', no: 'SO1', customerId: 'c1', date: '2026-12-01', status: '已发货', received: 0, items: [{ productId: 'p1', qty: 5, price: 100 }] }],
    salesReturns: [
      { id: 'sr1', no: 'XT1', customerId: 'c1', srcId: 'so1', date: '2026-12-05', status: '待入库', refunded: 0, items: [{ productId: 'p1', qty: 2, price: 100 }] },
      { id: 'sr2', no: 'XT2', customerId: 'c1', srcId: 'so1', date: '2026-12-06', status: '已入库', refunded: 0, items: [{ productId: 'p1', qty: 1, price: 100 }] },
    ],
    purchases: [{ id: 'po1', no: 'PO1', supplierId: 's1', date: '2026-12-01', status: '已入库', paid: 0, items: [{ productId: 'p1', qty: 4, price: 50 }] }],
    purchaseReturns: [
      { id: 'pr1', no: 'CT1', supplierId: 's1', srcId: 'po1', date: '2026-12-05', status: '待出库', refunded: 0, items: [{ productId: 'p1', qty: 1, price: 50 }] },
    ],
    stockDocs: [
      { id: 'd1', no: 'CK1', dir: 'out', status: '正常', date: '2026-12-02', srcOrderId: 'so1', srcOrderKind: 'sales', party: '账期客户', items: [{ productId: 'p1', qty: 5, price: 10, sale: 100 }] },
      { id: 'd2', no: 'RK1', dir: 'in', status: '正常', date: '2026-12-06', srcOrderId: 'sr2', srcOrderKind: 'salesReturn', party: '账期客户', items: [{ productId: 'p1', qty: 1, price: 10, sale: 100 }] },
      { id: 'd3', no: 'RK2', dir: 'in', status: '正常', date: '2026-12-02', srcOrderId: 'po1', srcOrderKind: 'purchase', party: '账期供应商', items: [{ productId: 'p1', qty: 4, price: 50 }] },
    ],
    finance: [],
    partyPayments: [],
    repairOrders: [],
  };
  const ctx = makeStmtCtx(db);
  // Sales AR: 500 - 100 (posted XT2) = 400; pending XT1 (200) must NOT reduce AR
  assert.equal(vm.runInContext("retUnpaid('sales', 'c1')", ctx), 100);
  assert.equal(vm.runInContext("retPendingUnpaid('sales', 'c1')", ctx), 200);
  assert.equal(vm.runInContext("partyDue('sales', 'c1')", ctx), 400);
  // Purchase AP: 200; pending CT1 (50) must NOT reduce AP
  assert.equal(vm.runInContext("retUnpaid('purchase', 's1')", ctx), 0);
  assert.equal(vm.runInContext("retPendingUnpaid('purchase', 's1')", ctx), 50);
  assert.equal(vm.runInContext("partyDue('purchase', 's1')", ctx), 200);

  for (const dateBy of ['order', 'stock']) {
    const st = vm.runInContext(`statementData('账期客户', '2026-12-01', '2026-12-31', 'sale', '${dateBy}', 'all')`, ctx);
    const ar = st.acc.find(a => a.kind === 'sales');
    assert.equal(ar.close, 400, `${dateBy}: confirmed AR close must be 400`);
    assert.equal(ar.pendingReturns.length, 1);
    assert.equal(ar.pendingReturns[0].no, 'XT1');
    assert.equal(ar.pendingReturnTotal, 200);
  }
  const htmlOut = vm.runInContext("statementHtml('账期客户', '2026-12-01', '2026-12-31', true, false)", ctx);
  assert.ok(htmlOut.includes('预计/在途退货'), 'statementHtml must display pending returns section');
  assert.ok(htmlOut.includes('XT1'));
});

test('#192 P1-05: pre-refund allowed on unposted return with badge & withdraw closes loop', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'], docApprove: { in: false, out: false } });
  const c = await h.ok('POST', '/api/customers', { name: '预退客户' });
  const p = await h.ok('POST', '/api/products', { name: '退货品', unit: '个', stock: 10, cost: 10, price: 100 });
  const so = await h.ok('POST', '/api/orders/sales', { partyId: c.id, date: day(), items: [{ productId: p.id, qty: 2, price: 100 }] });
  await h.ok('POST', `/api/orders/sales/${so.id}/ship`, { wh: 'w1' });
  const ret = await h.ok('POST', '/api/orders/salesReturn', { partyId: c.id, srcId: so.id, date: day(), items: [{ productId: p.id, srcLine: 0, qty: 1, price: 100 }] });

  // Pre-refund while unposted succeeds and sets preRefunded = true
  const preRes = await h.ok('POST', `/api/orders/salesReturn/${ret.id}/pay`, { amount: 100, payKey: uid(), note: '先退货款' });
  assert.equal(preRes.status, '待入库');
  assert.equal(preRes.refunded, 100);
  assert.equal(preRes.preRefunded, true);
  const fin = (await h.ok('GET', '/api/data')).data.finance.find(f => f.id === preRes.lastFinanceId);
  assert.match(fin.note || '', /预退款/);

  // Verify frontend orderDisplayStatus returns '预退款待入库'
  const dispCtx = vm.createContext({
    ORD: { salesReturn: { db: 'salesReturns', paidKey: 'refunded' }, purchaseReturn: { db: 'purchaseReturns', paidKey: 'refunded' } },
    lineDoneQty: () => 0,
    isSalesKind: () => true,
  });
  vm.runInContext(extract('const STATUS_COLOR =', '\n'), dispCtx);
  vm.runInContext(extract('const orderDisplayStatus =', '\nconst orderHasDocs'), dispCtx);
  dispCtx.ret = preRes;
  assert.equal(vm.runInContext("orderDisplayStatus('salesReturn', ret)", dispCtx), '预退款待入库');
  assert.equal(vm.runInContext("STATUS_COLOR['预退款待入库']", dispCtx), 'orange');

  // Cannot cancel while pre-refund exists
  assert.equal((await h.admin('POST', `/api/orders/salesReturn/${ret.id}/cancel`, {})).status, 400);

  // Withdraw pre-refund via DELETE /api/orders/salesReturn/:id/pays/:fid
  const fin0 = (await h.ok('GET', '/api/data')).data.finance.find(f => f.id === preRes.lastFinanceId);
  const afterDel = await h.ok('DELETE', `/api/orders/salesReturn/${ret.id}/pays/${preRes.lastFinanceId}`, { mode: 'preRefund', expectedOrderStatus: ret.status, expectedVersion: fin0.version || 0, expectedAmount: fin0.amount, expectedAccount: fin0.account, expectedCurrency: fin0.currency || 'CNY' });
  assert.equal(afterDel.refunded, 0);
  assert.equal(afterDel.preRefunded, false);

  // Now cancel succeeds cleanly
  const canceled = await h.ok('POST', `/api/orders/salesReturn/${ret.id}/cancel`, {});
  assert.equal(canceled.status, '已作废');
});

test('#193 P1-06: legacy customer-as-supplier renders AP with openingBalance=0 (never borrowing customer AR openingBalance)', () => {
  const db = {
    settings: {},
    customers: [{ id: 'c_dual', name: '历史双角色公司', openingBalance: 5000 }],
    suppliers: [],
    products: [{ id: 'p1', name: '物料', sku: 'M1', unit: '个', cost: 20, price: 100 }],
    sales: [{ id: 's1', no: 'SO1', customerId: 'c_dual', date: '2026-12-02', status: '已发货', received: 0, items: [{ productId: 'p1', qty: 1, price: 100 }] }],
    salesReturns: [],
    purchases: [{ id: 'po1', no: 'PO1', supplierId: 'c_dual', date: '2026-12-03', status: '已入库', paid: 0, items: [{ productId: 'p1', qty: 10, price: 20 }] }],
    purchaseReturns: [],
    stockDocs: [],
    finance: [],
    partyPayments: [],
    repairOrders: [],
  };
  const ctx = makeStmtCtx(db);
  const st = vm.runInContext("statementData('历史双角色公司', '2026-12-01', '2026-12-31', 'sale', 'order', 'all')", ctx);
  const ar = st.acc.find(a => a.kind === 'sales');
  const ap = st.acc.find(a => a.kind === 'purchase');
  assert.ok(ar && ap, 'must include both AR and compatible AP ledgers');
  assert.equal(ar.open, 5000);
  assert.equal(ar.close, 5100);
  assert.equal(ap.open, 0, 'AP opening balance must be 0, NEVER borrowing customer openingBalance 5000');
  assert.equal(ap.close, 200);
  assert.equal(ap.dualRoleCompat, true);
  assert.match(ap.dualRoleNote, /不借用客户应收期初/);
  const rendered = vm.runInContext("statementHtml('历史双角色公司', '2026-12-01', '2026-12-31', true, false)", ctx);
  assert.ok(rendered.includes('不借用客户应收期初'));
});

test('#194: payroll xlsx export forces text cell type on ID card & bank account columns (18-digit & leading zeros)', () => {
  const X = loadSheetJS();
  const headers = ['周期', '发薪方式', '币种', '姓名', '国籍', '证件号', '部门', '关联项目', '状态', '计薪方式', '临工代表', '开户行', '银行卡号', '出勤天', '基本薪资', '加班', '奖金', '维修提成', '罚款', '实发工资', '备注'];
  const idCard = '110101199003071234';
  const bankAcct = '0062220202000012345';
  const dataRows = [['2026-12', '月结', 'CNY', '张三', '中国大陆', idCard, '工程部', '', '在职', '月薪', '', '工行', bankAcct, 22, 8000, 0, 500, 0, 0, 8500, '']];
  const ws = X.utils.aoa_to_sheet([headers, ...dataRows]);
  for (let r = 1; r <= dataRows.length; r++) {
    for (const c of [5, 12]) {
      const addr = X.utils.encode_cell({ r, c });
      ws[addr] = { t: 's', v: String(dataRows[r - 1][c] ?? ''), z: '@' };
    }
  }
  const wb = X.utils.book_new();
  X.utils.book_append_sheet(wb, ws, '工资表');
  const buf = X.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const wb2 = X.read(buf, { type: 'buffer' });
  const ws2 = wb2.Sheets['工资表'];
  assert.equal(ws2.F2.t, 's', 'ID card column F must stay text');
  assert.equal(ws2.F2.v, idCard, '18-digit ID card must not truncate');
  assert.equal(ws2.M2.t, 's', 'bank account column M must stay text');
  assert.equal(ws2.M2.v, bankAcct, 'leading-zero bank account must stay intact');
  // Verify src/index.html contains the exact same text-cell protection
  assert.match(html, /for \(const c of \[5, 12\]\)/);
  assert.match(html, /t: 's', v: rawVal, z: '@'/);
});

test('#195: server catches os.networkInterfaces() error and fnos start script surfaces real log tail', () => {
  assert.match(serverSrc, /try\s*\{\s*nics = Object\.values\(os\.networkInterfaces\(\)\)/, 'networkInterfaces must be wrapped in try/catch');
  assert.match(serverSrc, /读取本机网卡信息失败/);
  assert.doesNotMatch(fnosMainSrc, /常见原因：端口 \$\{PORT\} 被占用/);
  const bashCheck = execFileSync('bash', ['-n', path.join(root, 'fnos/pkg/cmd/main')], { encoding: 'utf8' });
  assert.equal(bashCheck, '');
  const tmpLog = path.join(os.tmpdir(), `xerp-fnos-test-${uid()}.log`);
  fs.writeFileSync(tmpLog, '\n\nError: SQLITE_CANTOPEN unable to open database file\n\n');
  try {
    const tail = execFileSync('bash', ['-c', `LOG_FILE="$1"; grep -v '^[[:space:]]*$' "$LOG_FILE" 2>/dev/null | tail -n 3 | tr '\\n' ' ' | cut -c1-240`, '--', tmpLog], { encoding: 'utf8' });
    assert.match(tail, /SQLITE_CANTOPEN/);
  } finally {
    fs.rmSync(tmpLog, { force: true });
  }
});

test('#196 P1-07: bundled SheetJS upgraded to 0.20.3 and preserves leading zeros, dates, formulas on xlsx/csv roundtrip', () => {
  const X = loadSheetJS();
  assert.equal(X.version, '0.20.3', 'src/vendor/xlsx.full.min.js must be SheetJS 0.20.3');
  const bufBytes = fs.readFileSync(xlsxVendorPath);
  assert.equal(bufBytes.length, 951904);
  const sha = crypto.createHash('sha256').update(bufBytes).digest('hex');
  assert.equal(sha, 'cc015130aa8521e7f088f88898eba949ccdcbfb38df0bd129b44b7273c3a6f41');

  const ws = X.utils.aoa_to_sheet([
    ['条码', '日期', '数量', '小计'],
    ['0012345', '2026-12-25', 10, null],
    ['0098765', '2026-12-26', 25, null],
  ]);
  ws.A2 = { t: 's', v: '0012345', z: '@' };
  ws.A3 = { t: 's', v: '0098765', z: '@' };
  ws.D2 = { t: 'n', f: 'C2*2', v: 20 };
  ws.D3 = { t: 'n', f: 'SUM(C2:C3)', v: 35 };
  const wb = X.utils.book_new();
  X.utils.book_append_sheet(wb, ws, 'Test');
  const xlsxBuf = X.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const back = X.read(xlsxBuf, { type: 'buffer' }).Sheets.Test;
  assert.equal(back.A2.v, '0012345');
  assert.equal(back.B2.v, '2026-12-25');
  assert.equal(back.D3.f, 'SUM(C2:C3)');
  assert.equal(back.D3.v, 35);
  const csv = X.utils.sheet_to_csv(ws);
  assert.ok(csv.includes('0012345'));
  assert.ok(csv.includes('2026-12-25'));
});
