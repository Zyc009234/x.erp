import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');

function extract(a, b) {
  const i = html.indexOf(a);
  assert.ok(i >= 0, `start not found: ${a}`);
  const j = html.indexOf(b, i + 1);
  assert.ok(j > i, `end not found: ${b}`);
  return html.slice(i, j);
}

function makeCtx(extraProducts = [], extraCustomDefs = []) {
  const products = [
    { id: 'p1', name: '硬质合金立铣刀', sku: 'D000015', barcode: '6901112220015', spec: 'M10*50', unit: '支', customValues: { mat: '钨钢' } },
    { id: 'p2', name: '高精度钻头', sku: 'Z000008', barcode: '6901112220008', spec: 'D8', unit: '支', customValues: { mat: '高速钢' } },
    ...extraProducts,
  ];
  const ctx = vm.createContext({
    db: {
      settings: { company: '示例商贸有限公司', currency: 'CNY' },
      products,
      customers: [{ id: 'c1', name: '示例科技有限公司' }],
      partyPayments: [],
      finance: [],
      warehouses: [{ id: 'w1', name: '主仓' }],
    },
    META: { defaultWh: 'w1' },
    ORD: { sales: { party: 'customers', partyKey: 'customerId', paidKey: 'received' } },
    SLIP_COLS: { idx: '序号', name: '商品名称', spec: '规格', sku: '编号/货号', barcode: '条形码', qty: '数量', unit: '单位', price: '单价', amount: '金额', note: '备注', color: '颜色', brand: '品牌' },
    PRINT_FONTS: { song: 'serif', simhei: 'sans-serif' },
    esc: x => String(x ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
    sum: (xs, f) => xs.reduce((n, x) => n + f(x), 0),
    byId: (xs, id) => (xs || []).find(x => x.id === id),
    partyById: (col, id) => (ctx.db[col] || []).find(x => x.id === id) || {},
    whName: () => '主仓',
    multiWh: () => false,
    shipText: () => '',
    acctName: () => '微信',
    currencyFor: () => 'CNY',
    currencyUpper: n => `人民币${n.toFixed(2)}元`,
    fmtPrice: n => Number(n || 0).toFixed(2),
    fmtTime: () => '2026-12-30 10:00',
    isCustomPrintCol: k => String(k).startsWith('custom_'),
    customDefs: () => extraCustomDefs,
    customText: (p, f) => (p.customValues && p.customValues[f.code]) || '',
    orderTotal: o => (o.items || []).reduce((n, i) => n + i.qty * i.price, 0) - (o.discount || 0) + (o.shippingFee || 0),
    isReceiptPaper: p => p === 'pos58' || p === 'pos80',
    document: undefined,
  });
  vm.runInContext([
    extract('const SALES_PRINT_COLUMNS=', 'function slipRender('),
    `function slipData(kind, o, showMoney) {
      const party = partyById('customers', o.customerId) || {};
      return {
        meta: {
          no: o.no,
          date: o.date,
          party: ['客户', party.name || ''],
          address: o.address || '',
          contact: o.contact || '',
          wh: o.whName || '',
          express: o.express || '',
        },
        items: (o.items || []).map(it => ({
          p: byId(db.products, it.productId) || { name: it.name || '' },
          qty: it.qty, unit: it.unit || '支', price: it.price, amount: +(it.qty * it.price).toFixed(2),
          note: it.note || '', batch: it.batch || '',
        })),
        creator: '管理员', approver: '', remark: o.remark || '', discount: o.discount || 0, shippingFee: o.shippingFee || 0,
      };
    }`,
  ].join('\n'), ctx);
  return ctx;
}

function subtotalCells(htmlOut) {
  const m = htmlOut.match(/<tfoot><tr>([\s\S]*?)<\/tr><tr>/);
  assert.ok(m, 'tfoot subtotal row present');
  const cells = [...m[1].matchAll(/<td([^>]*)>([\s\S]*?)<\/td>/g)].map(x => {
    const cs = x[1].match(/colspan="(\d+)"/);
    return { attrs: x[1], colspan: cs ? Number(cs[1]) : 1, text: x[2].replace(/<[^>]+>/g, '').trim() };
  });
  return cells;
}

const sampleOrder = {
  id: 'so1', no: 'XSD202612300001', date: '2026-12-30', customerId: 'c1',
  items: [
    { productId: 'p1', qty: 3, price: 100, unit: '支' },
    { productId: 'p2', qty: 2, price: 50, unit: '支' },
  ],
  discount: 0, shippingFee: 0, received: 0, offset: 0,
};

const baseTpl = (cols, meta) => ({
  title: '销售单',
  font: 'song',
  fontSize: 12,
  upper: true,
  printer: true,
  showPageNo: true,
  showPrintTime: true,
  cols,
  meta: meta || { no: true, date: true, party: true, address: false, contact: false, wh: false, express: false },
});

test('小计行 colspan 总和恒等于列数，绝不覆盖数量/金额且单行不折行', () => {
  const ctx = makeCtx([], [{ code: 'mat', name: '材质' }]);
  const cases = [
    ['默认10列', [
      { k: 'idx', on: true }, { k: 'name', on: true }, { k: 'spec', on: true }, { k: 'sku', on: true },
      { k: 'barcode', on: true }, { k: 'qty', on: true }, { k: 'unit', on: true }, { k: 'price', on: true },
      { k: 'amount', on: true }, { k: 'note', on: true },
    ], true, true, 5, '400.00'],
    ['隐藏数量', [
      { k: 'idx', on: true }, { k: 'name', on: true }, { k: 'spec', on: true }, { k: 'amount', on: true },
    ], false, true, null, '400.00'],
    ['隐藏金额', [
      { k: 'idx', on: true }, { k: 'name', on: true }, { k: 'qty', on: true }, { k: 'unit', on: true },
    ], true, false, 5, null],
    ['数量金额都隐藏', [
      { k: 'idx', on: true }, { k: 'name', on: true }, { k: 'spec', on: true },
    ], false, false, null, null],
    ['数量排第0列', [
      { k: 'qty', on: true }, { k: 'name', on: true }, { k: 'spec', on: true }, { k: 'amount', on: true },
    ], true, true, 5, '400.00'],
    ['仅数量和金额两列', [
      { k: 'qty', on: true }, { k: 'amount', on: true },
    ], true, true, 5, '400.00'],
    ['隐藏序号+自定义列', [
      { k: 'name', on: true }, { k: 'custom_1', label: '材质', def: '{{product.mat}}', on: true }, { k: 'qty', on: true }, { k: 'amount', on: true },
    ], true, true, 5, '400.00'],
    ['窄列序号前置', [
      { k: 'idx', on: true, w: 6 }, { k: 'qty', on: true, w: 12 }, { k: 'name', on: true, w: 40 }, { k: 'amount', on: true, w: 18 },
    ], true, true, 5, '400.00'],
  ];

  for (const [label, cols, hasQty, hasAmt, wantQty, wantAmt] of cases) {
    const out = ctx.salesPrintPage(sampleOrder, { showMoney: true, tpl: baseTpl(cols) });
    const hasLabelCol = cols.some(c => c.k !== 'qty' && c.k !== 'amount');
    const tfootM = out.match(/<tfoot>([\s\S]*?)<\/tfoot>/);
    assert.ok(tfootM, `${label}: missing tfoot`);
    const trs = [...tfootM[1].matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/g)].map(m => m[1]);
    const parseRow = r => [...r.matchAll(/<td([^>]*)>([\s\S]*?)<\/td>/g)].map(m => {
      const cs = /colspan="(\d+)"/.exec(m[1]);
      return { attrs: m[1], colspan: cs ? +cs[1] : 1, text: m[2].replace(/<[^>]+>/g, '').trim() };
    });
    const cells = hasLabelCol ? parseRow(trs[0]) : parseRow(trs[1]);
    const labelCells = hasLabelCol ? cells : parseRow(trs[0]);
    const totalSpan = cells.reduce((s, c) => s + c.colspan, 0);
    assert.equal(totalSpan, cols.length, `${label}: colspan sum mismatch`);
    const labelCell = labelCells.find(c => c.text.includes('本页小计'));
    assert.ok(labelCell, `${label}: missing 本页小计 label`);
    assert.match(labelCell.attrs, /sales-subtotal-label/, `${label}: uses label class`);
    if (hasQty) assert.ok(cells.some(c => c.text.includes(String(wantQty))), `${label}: qty preserved`);
    if (hasAmt) assert.ok(cells.some(c => c.text.includes(wantAmt)), `${label}: amount preserved`);
  }
  // CSS enforces white-space: nowrap on label & values
  assert.match(html, /\.sales-print \.sales-table \.sales-subtotal-label\{text-align:left;white-space:nowrap;font-weight:600\}/);
});

test('表头仅单号/客户/日期时默认紧凑一行，开启其他字段时保持原双栏网格', () => {
  const ctx = makeCtx();
  const cols = [{ k: 'idx', on: true }, { k: 'name', on: true }, { k: 'qty', on: true }, { k: 'amount', on: true }];

  // 3-field compact mode
  const h3 = ctx.salesPrintPage(sampleOrder, { showMoney: true, tpl: baseTpl(cols) });
  assert.match(h3, /class="sales-meta sales-meta-compact"/);
  const posNo = h3.indexOf('单据编号：');
  const posParty = h3.indexOf('客户名称：');
  const posDate = h3.indexOf('单据日期：');
  assert.ok(posNo > 0 && posParty > posNo && posDate > posParty, 'order must be no -> party -> date');

  // Enabling address falls back to 2-column grid
  const hAddr = ctx.salesPrintPage(
    { ...sampleOrder, address: '深圳市南山区示例路1号' },
    { showMoney: true, tpl: baseTpl(cols, { no: true, date: true, party: true, address: true, contact: false, wh: false, express: false }) }
  );
  assert.doesNotMatch(hAddr, /class="sales-meta sales-meta-compact"/);
  assert.match(hAddr, /class="sales-meta"/);
  assert.ok(hAddr.includes('收货地址：深圳市南山区示例路1号'));

  // Disabling all meta omits .sales-meta completely
  const hNone = ctx.salesPrintPage(sampleOrder, {
    showMoney: true,
    tpl: baseTpl(cols, { no: false, date: false, party: false, address: false, contact: false, wh: false, express: false }),
  });
  assert.doesNotMatch(hNone, /class="sales-meta/);

  // Explicit metaCols keeps grid mode
  const hGrid = ctx.salesPrintPage(sampleOrder, { showMoney: true, tpl: { ...baseTpl(cols), metaCols: 2 } });
  assert.doesNotMatch(hGrid, /class="sales-meta sales-meta-compact"/);
  assert.match(hGrid, /s-meta-g2/);
});

test('多页重复表头与每页小计及金额计算完全一致', () => {
  const ctx = makeCtx();
  const manyItems = Array.from({ length: 12 }, (_, i) => ({ productId: i % 2 === 0 ? 'p1' : 'p2', qty: 1, price: 10, unit: '支' }));
  const order = { ...sampleOrder, items: manyItems };
  const cols = [{ k: 'idx', on: true }, { k: 'name', on: true }, { k: 'qty', on: true }, { k: 'amount', on: true }];
  const pages = ctx.salesPrintPages(order, {
    showMoney: true,
    tpl: { ...baseTpl(cols), normalPageRows: 5, repeatHeader: true },
    paper: 'a4',
  });
  const subCount = (pages.match(/class="sales-subtotal-label"/g) || []).length;
  assert.equal(subCount, 3, '3 pages -> 3 page subtotals');
  assert.ok(pages.includes('第1页/共3页') && pages.includes('第3页/共3页'));
  assert.ok(pages.includes('合计：120.00'));
});

test('极端窄列边界：仅数量金额两列使用独立小计标签行，极窄单列标签与大数值安全换行且普通配置保持单行', () => {
  const ctx = makeCtx();
  const bigOrder = {
    ...sampleOrder,
    items: [{ productId: 'p1', qty: 123456.78, price: 8100.00, unit: '支' }],
  };

  // Only qty + amount -> dedicated label row above pure numeric cells
  const h2 = ctx.salesPrintPage(bigOrder, {
    showMoney: true,
    tpl: { ...baseTpl([{ k: 'qty', on: true }, { k: 'amount', on: true }]), tableW: 45 },
  });
  assert.match(h2, /<tr class="sales-subtotal-head"><td colspan="2" class="sales-subtotal-label">本页小计<\/td><\/tr>/);
  assert.doesNotMatch(h2, /class="r sales-subtotal-val">本页小计/);
  assert.match(h2, /<td class="r sales-subtotal-val">123,456\.78<\/td>/);
  assert.match(h2, /<td class="r sales-subtotal-val">999,999,918\.00<\/td>/);

  // Ultra-narrow single label col (idx 8mm + qty 14mm + amount 18mm) -> sales-subtotal-wrap
  const hNarrow = ctx.salesPrintPage(bigOrder, {
    showMoney: true,
    tpl: {
      ...baseTpl([
        { k: 'idx', label: '序号', on: true, w: 8 },
        { k: 'qty', label: '数量', on: true, w: 14 },
        { k: 'amount', label: '金额', on: true, w: 18 },
      ]),
      tableW: 40,
    },
  });
  assert.match(hNarrow, /class="sales-subtotal-label sales-subtotal-wrap">本页小计<\/td>/);

  // Normal default config keeps single-line label (NO sales-subtotal-wrap, NO extra label row)
  const hNorm = ctx.salesPrintPage(sampleOrder, {
    showMoney: true,
    tpl: baseTpl([
      { k: 'idx', on: true }, { k: 'name', on: true }, { k: 'spec', on: true },
      { k: 'unit', on: true }, { k: 'qty', on: true }, { k: 'price', on: true }, { k: 'amount', on: true },
    ]),
  });
  assert.doesNotMatch(hNorm, /class="[^"]*sales-subtotal-head/);
  assert.doesNotMatch(hNorm, /class="[^"]*sales-subtotal-wrap/);
  assert.match(hNorm, /class="sales-subtotal-label">本页小计<\/td>/);

  // CSS allows safe wrapping on .sales-subtotal-val and .sales-subtotal-wrap
  assert.match(h2, /\.sales-subtotal-val\{white-space:normal;overflow-wrap:anywhere;word-break:break-word\}/);
  assert.match(h2, /\.sales-subtotal-label\.sales-subtotal-wrap\{white-space:normal;overflow-wrap:anywhere;word-break:break-word\}/);
});

test('Dot 10:37: 连续两个 5mm 非金额列合并仅 10mm 时小计标签安全换行，普通模板保持单行', () => {
  const ctx = makeCtx();
  const hMerged10 = ctx.salesPrintPage(sampleOrder, {
    showMoney: true,
    tpl: {
      ...baseTpl([
        { k: 'idx', label: '序号', on: true, w: 5 },
        { k: 'unit', label: '单位', on: true, w: 5 },
        { k: 'qty', label: '数量', on: true, w: 80 },
        { k: 'amount', label: '金额', on: true, w: 80 },
      ]),
      tableW: 170,
    },
  });
  assert.match(hMerged10, /<td colspan="2" class="sales-subtotal-label sales-subtotal-wrap">本页小计<\/td>/);

  // Two adjacent columns summing to >=18mm (e.g. 10mm + 12mm = 22mm) stay single-line
  const hMerged22 = ctx.salesPrintPage(sampleOrder, {
    showMoney: true,
    tpl: {
      ...baseTpl([
        { k: 'idx', label: '序号', on: true, w: 10 },
        { k: 'unit', label: '单位', on: true, w: 12 },
        { k: 'qty', label: '数量', on: true, w: 20 },
        { k: 'amount', label: '金额', on: true, w: 20 },
      ]),
      tableW: 62,
    },
  });
  assert.match(hMerged22, /<td colspan="2" class="sales-subtotal-label">本页小计<\/td>/);
});
