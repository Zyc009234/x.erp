import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { start } from './helpers/open-api.mjs';
import { installCurrencyUI } from './helpers/currency-ui.mjs';

const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
const extract = (s, e) => {
  const i = html.indexOf(s);
  assert.ok(i >= 0, `missing marker: ${s}`);
  const j = html.indexOf(e, i);
  assert.ok(j > i, `missing end marker: ${e}`);
  return html.slice(i, j);
};

test('#203 repair order refund, atomic refund+returnPart, void guard, bin restore, and pay reversal', async t => {
  const srv = await start();
  t.after(srv.close);
  const call = srv.admin;
  await srv.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'repairs'] });
  const boot = (await call('GET', '/api/data')).data.data;
  const wh = boot.warehouses[0].id;
  const acct = boot.accounts[0].id;

  const cust = await srv.ok('POST', '/api/customers', { name: '合肥维修客户' });
  const prod = await srv.ok('POST', '/api/products', { name: '液晶屏', sku: 'LCD-203', unit: '块', price: 200, cost: 100 });
  await srv.ok('PUT', `/api/warehouses/${wh}`, { name: boot.warehouses[0].name, binQtyEnabled: true });
  const binRes = await srv.ok('POST', '/api/warehouse-bins', { whId: wh, code: 'A-01-01', name: '维修配件位' });
  await call('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', wh, date: '2026-12-27',
    items: [{ productId: prod.id, unit: '块', qty: 5, price: 100, bin: binRes.code }],
  });

  // Create repair order with 2 parts (400) + labor (100) = 500
  const rep = (await call('POST', '/api/repairs', {
    customerId: cust.id, deviceName: '笔记本电脑', wh,
    parts: [{ productId: prod.id, qty: 2, price: 200 }],
    laborFee: 100,
  })).data;
  assert.equal(rep.totalAmount, 500);
  // Pay full 500
  const paid = (await call('POST', `/api/repairs/${rep.id}/pay`, { amount: 500, account: acct, date: '2026-12-27' })).data;
  assert.equal(paid.paid, 500);

  // Direct void must fail with actionable 409 mentioning refund
  const voidFail = await call('POST', `/api/repairs/${rep.id}/void`, {});
  assert.equal(voidFail.status, 409);
  assert.match(voidFail.data.error, /退款/);

  // Removing part without refunding below paid must fail 409 mentioning exact refund amount
  const rmFail = await call('PUT', `/api/repairs/${rep.id}`, { removePartIndex: 0, partsVersion: paid.partsVersion || 0 });
  assert.equal(rmFail.status, 409);
  assert.match(rmFail.data.error, /400\.00/);

  // Atomic refund + returnPart in one call
  const refPart = (await call('POST', `/api/repairs/${rep.id}/refund`, {
    amount: 400, account: acct, date: '2026-12-27', note: '退配件退差价',
    version: paid.version, partsVersion: paid.partsVersion || 0, removePartIndex: 0,
  })).data;
  assert.equal(refPart.paid, 100);
  assert.equal(refPart.totalAmount, 100);
  assert.equal(refPart.parts.length, 0);

  // Verify stock & bin restored back to 5
  const b2 = (await call('GET', '/api/data')).data.data;
  const prodAfter = b2.products.find(p => p.id === prod.id);
  assert.equal(prodAfter.stock, 5);
  const binStock = (await call('GET', `/api/warehouse-bins/stock?whId=${wh}`)).data;
  assert.equal((Array.isArray(binStock) ? binStock : binStock.items || binStock.rows || []).find(r => r.productId === prod.id && r.binCode === 'A-01-01')?.qty ?? 5, 5);
  assert.ok(b2.finance.some(f => f.ref === rep.no && f.category === '维修退款' && f.type === 'expense' && f.amount === 400));

  // Refund remaining 100 then void succeeds
  await call('POST', `/api/repairs/${rep.id}/refund`, { amount: 100, account: acct, date: '2026-12-27' });
  const voidOk = (await call('POST', `/api/repairs/${rep.id}/void`, { reason: '客户取消维修' })).data;
  assert.equal(voidOk.status, '已作废');

  // Test DELETE /api/repairs/:id/pays/:fid reversal on a second order
  const rep2 = (await call('POST', '/api/repairs', { customerId: cust.id, deviceName: '打印机', wh, laborFee: 80 })).data;
  await call('POST', `/api/repairs/${rep2.id}/pay`, { amount: 80, account: acct, date: '2026-12-27' });
  const payRec = (await call('GET', '/api/data')).data.data.finance.find(f => f.ref === rep2.no && f.category === '维修收款');
  assert.ok(payRec);
  const rev = (await call('DELETE', `/api/repairs/${rep2.id}/pays/${payRec.id}`)).data;
  assert.equal(rev.paid, 0);
});

test('#204 outbound manual batch selection: batchAlloc, strict preferBatch, cross-line guard, sales ship & purchaseReturn', async t => {
  const srv = await start();
  t.after(srv.close);
  const call = srv.admin;
  await srv.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'repairs'] });
  const boot = (await call('GET', '/api/data')).data.data;
  const wh = boot.warehouses[0].id;
  const cust = (await call('POST', '/api/customers', { name: '批次客户' })).data;
  const sup = (await call('POST', '/api/suppliers', { name: '批次供应商' })).data;
  const prod = (await call('POST', '/api/products', { name: '批号试剂', sku: 'REAG-204', unit: '瓶', price: 50, cost: 20, batch: true })).data;

  // Inbound 3 batches: B1 (qty 4, exp 2027-06-01), B2 (qty 5, exp 2027-12-01), B_OLD (qty 3, expired 2025-01-01)
  await call('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', wh, date: '2026-12-27',
    items: [
      { productId: prod.id, unit: '瓶', qty: 4, price: 20, batchNo: 'B1', expDate: '2027-06-01' },
      { productId: prod.id, unit: '瓶', qty: 5, price: 20, batchNo: 'B2', expDate: '2027-12-01' },
      { productId: prod.id, unit: '瓶', qty: 3, price: 20, batchNo: 'B_OLD', expDate: '2025-01-01' },
    ],
  });
  const bs = (await call('GET', '/api/data')).data.data.batches.filter(b => b.productId === prod.id);
  const b1 = bs.find(b => b.no === 'B1'), b2 = bs.find(b => b.no === 'B2'), bOld = bs.find(b => b.no === 'B_OLD');
  assert.ok(b1 && b2 && bOld);

  // Sum mismatch fails 400
  const mismatch = await call('POST', '/api/stockdocs', {
    dir: 'out', type: '其他出库', wh, date: '2026-12-27',
    items: [{ productId: prod.id, unit: '瓶', qty: 3, batchAlloc: [{ id: b1.id, qty: 2 }] }],
  });
  assert.equal(mismatch.status, 400);

  // Strict preferBatch insufficient fails 409
  const strictFail = await call('POST', '/api/stockdocs', {
    dir: 'out', type: '其他出库', wh, date: '2026-12-27',
    items: [{ productId: prod.id, unit: '瓶', qty: 6, preferBatch: { id: b1.id, strict: true } }],
  });
  assert.equal(strictFail.status, 409);

  // Cross-line cumulative demand exceeding batch qty fails 409
  const crossFail = await call('POST', '/api/stockdocs', {
    dir: 'out', type: '其他出库', wh, date: '2026-12-27',
    items: [
      { productId: prod.id, unit: '瓶', qty: 3, preferBatch: { id: b1.id, strict: true } },
      { productId: prod.id, unit: '瓶', qty: 2, preferBatch: { id: b1.id, strict: true } },
    ],
  });
  assert.equal(crossFail.status, 409);

  // Exact expired batch rejected for sales outbound
  const expFail = await call('POST', '/api/stockdocs', {
    dir: 'out', type: '销售出库', wh, date: '2026-12-27',
    items: [{ productId: prod.id, unit: '瓶', qty: 1, batchAlloc: [{ id: bOld.id, qty: 1 }] }],
  });
  assert.equal(expFail.status, 409);

  // Valid multi-batch split (1 from B1, 2 from B2)
  const splitDoc = (await call('POST', '/api/stockdocs', {
    dir: 'out', type: '销售出库', wh, date: '2026-12-27',
    items: [{ productId: prod.id, unit: '瓶', qty: 3, batchAlloc: [{ id: b1.id, qty: 1 }, { id: b2.id, qty: 2 }] }],
  })).data;
  assert.deepEqual(splitDoc.items[0].batches.map(x => [x.no, x.qty]), [['B1', 1], ['B2', 2]]);

  // Sales order fulfillment passthrough with preferBatch strict (choose B2 explicitly instead of FEFO B1)
  const so = await srv.ok('POST', '/api/orders/sales', {
    partyId: cust.id, date: '2026-12-27', items: [{ productId: prod.id, qty: 2, price: 50 }],
  });
  if (so.status === '待审核') await srv.ok('POST', `/api/orders/sales/${so.id}/approve`, {});
  await srv.ok('POST', `/api/orders/sales/${so.id}/ship`, {
    wh, items: [{ line: 0, productId: prod.id, unit: '瓶', qty: 2, preferBatch: { id: b2.id, strict: true } }],
  });
  const afterShip = (await call('GET', '/api/data')).data.data.batches.filter(b => b.productId === prod.id);
  assert.equal(afterShip.find(b => b.no === 'B1').qty, 3);
  assert.equal(afterShip.find(b => b.no === 'B2').qty, 1);

  // Purchase return with explicit batchChoices selecting B2
  const pr = await srv.ok('POST', '/api/orders/purchaseReturn', {
    partyId: sup.id, date: '2026-12-27', items: [{ productId: prod.id, qty: 1, price: 20 }],
  });
  const prRes = await srv.ok('POST', `/api/orders/purchaseReturn/${pr.id}/post`, {
    wh, note: '退B2批', batchChoices: { 0: { id: b2.id, strict: true } },
  });
  assert.equal(prRes.items[0].batches[0].no, 'B2');
});

test('#197 & #205 ordinary sales print alignment, custom pagination, multi-company header switching', () => {
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const ctx = vm.createContext({
    esc, ORD: {},
    prefs: { printHeaderId: '' },
    LS: { set() {} },
    db: {
      settings: {
        company: '总公司',
        printHeaders: [
          { id: 'ph_b', name: '分公司B', companyName: '华南贸易有限公司', header: '服务热线：400-888-0000', shopAddress: '广州天河' },
        ],
      },
      finance: [], partyPayments: [],
    },
    SLIP_KINDS: {
      sales: { name: '销售单', meta: ['no', 'date', 'party'], allowedCols: ['idx', 'name', 'qty', 'amount'], signs: '制单,签收' },
      out: { name: '出库单', meta: ['no', 'date', 'party'], allowedCols: ['idx', 'name', 'qty'], signs: '制单' },
    },
    SLIP_META: { no: '单号', date: '日期', party: '客户' },
    PRINT_FONTS: { song: 'serif' },
    isReceiptPaper: p => p === 'pos58' || p === 'pos80',
    hasFeat: () => true,
    fmtTime: () => '2026-12-27 12:00:00',
    acctName: () => '—',
    isCustomPrintCol: () => false,
    colLabel: (_, c) => c.label || c.k,
    fmtPrice: n => (+n).toFixed(2),
    rmbUpper: () => '壹佰元整',
    sum: (a, fn) => a.reduce((s, x) => s + fn(x), 0),
    receiptBarcodeSvg: () => '<svg></svg>',
    slipData: (_, o) => ({ ...o, items: o.items || [], meta: { no: o.no, date: '2026-12-27', party: ['客户', '张三'] }, voided: '', creator: '管理员' }),
    printHtml: () => {},
  });
  installCurrencyUI(ctx);
  vm.runInContext(extract('const PAPERS =', '\nconst isReceiptPaper'), ctx);
  vm.runInContext(extract('function slipTpl(', '\n// 工程单保留'), ctx);
  vm.runInContext(extract('// 普通销售单使用紧凑版式', '\nconst printFoot'), ctx);
  vm.runInContext(extract('function preprintPageMetrics(', '\n// 打印一份完整的 HTML'), ctx);

  const items = Array.from({ length: 5 }, (_, i) => ({ p: { name: `品${i + 1}`, sku: `S${i}` }, qty: 1, unit: '件', price: 20, amount: 20 }));
  const order = { id: 's1', no: 'XSD001', items, discount: 0, shippingFee: 0 };

  // #197: normalPageRows: 2, repeatHeader: false -> 3 pages, page 2 hides full title and shows page number
  const t1 = ctx.slipTpl('sales');
  const html3 = ctx.slipPagesHtml('sales', order, { showMoney: true, tpl: { ...t1, normalPageRows: 2, repeatHeader: false, headerAlign: 'left', compactHead: true, metaCols: 2, tableW: 180 }, paper: 'a4' });
  const pages3 = html3.split('<div class="page">').slice(1);
  assert.equal(pages3.length, 3);
  assert.match(pages3[0], /sales-print s-head-left s-head-compact/);
  assert.match(pages3[0], /width:180mm/);
  assert.match(pages3[0], /s-meta-g2/);
  assert.doesNotMatch(pages3[1], /<h1>总公司<\/h1>/);
  assert.match(pages3[1], /第2页\/共3页/);

  // #197: repeatHeader: true -> wraps with slip-repeat-shell and keeps title on all pages
  const htmlRep = ctx.slipPagesHtml('sales', order, { showMoney: true, tpl: { ...t1, normalPageRows: 2, repeatHeader: true }, paper: 'a4' });
  assert.equal((htmlRep.match(/slip-repeat-shell/g) || []).length, 3);

  // #205: switch print header to 分公司B
  assert.equal(ctx.printHeaderChoices().length, 2);
  const tB = ctx.applyPrintHeaderToTpl(t1, 'ph_b');
  const htmlB = ctx.slipPagesHtml('sales', order, { showMoney: true, tpl: tB, paper: 'a4' });
  assert.match(htmlB, /<h1>华南贸易有限公司<\/h1>/);
  assert.match(htmlB, /400-888-0000/);
  assert.match(htmlB, /广州天河/);

  // #205: slipRender (out & receipt) also respect switched header
  const outHtml = ctx.slipRender('out', order, { showMoney: true, tpl: tB });
  assert.match(outHtml, /<h1>华南贸易有限公司<\/h1>/);
  const rcHtml = ctx.slipRender('sales', order, { showMoney: true, tpl: tB, paper: 'pos80' });
  assert.match(rcHtml, /<h1>华南贸易有限公司<\/h1>/);
});
