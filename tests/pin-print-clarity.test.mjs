import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { start, root } from './helpers/open-api.mjs';

const HTML = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');
function extract(startMark, endMark) {
  const s = HTML.indexOf(startMark);
  assert.ok(s >= 0, `missing startMark: ${startMark}`);
  const e = HTML.indexOf(endMark, s);
  assert.ok(e > s, `missing endMark: ${endMark}`);
  return HTML.slice(s, e);
}

test('Dot-matrix print template persistence: simhei + boldBody saved, old song/12 template untouched', async t => {
  const h = await start();
  t.after(() => h.close());

  // 1) Save new pin template with simhei + 14px + boldBody + 200mm
  await h.ok('PUT', '/api/settings/print', {
    kind: 'sales',
    tpl: { paper: 'half', paperW: 200, font: 'simhei', fontSize: 14, boldBody: true },
  });
  let d = await h.ok('GET', '/api/data');
  let st = d.settings.printTpl.sales;
  assert.equal(st.paper, 'half');
  assert.equal(st.paperW, 200);
  assert.equal(st.font, 'simhei');
  assert.equal(st.fontSize, 14);
  assert.equal(st.boldBody, true);

  // 2) Old saved template with song/12/boldBody:false must NOT be forcibly overwritten
  await h.ok('PUT', '/api/settings/print', {
    kind: 'sales',
    tpl: { paper: 'half', paperW: 215, font: 'song', fontSize: 12, boldBody: false },
  });
  d = await h.ok('GET', '/api/data');
  st = d.settings.printTpl.sales;
  assert.equal(st.font, 'song');
  assert.equal(st.fontSize, 12);
  assert.equal(st.boldBody, false);
  assert.equal(st.paperW, 215);
});

test('Dot-matrix defaults, printStyle right-clipping protection, .foot clarity, and boldBody rendering', () => {
  const ctx = vm.createContext({
    db: { settings: { company: '福安市顺仁工贸有限公司', printTpl: {}, printTplActive: {}, printTplList: {} }, finance: [], partyPayments: [] },
    SLIP_KINDS: {
      sales: { name: '销售单', party: '客户', meta: ['no', 'date', 'party', 'address'], signs: '制单,审核,签收' },
    },
    SLIP_COLS: { idx: '序号', name: '商品名称', spec: '规格', sku: '编号/货号', barcode: '条形码', qty: '数量', unit: '单位', price: '单价', amount: '金额', note: '备注' },
    SALES_PRINT_COLUMNS: [['idx', '序号', 5], ['name', '商品名称', 18], ['spec', '规格', 10], ['sku', '编号/货号', 10], ['barcode', '条形码', 15], ['qty', '数量', 7], ['unit', '单位', 5], ['price', '单价', 9], ['amount', '金额', 10], ['note', '备注', 11]],
    isCustomPrintCol: () => false,
    isReceiptPaper: p => p === 'pos58' || p === 'pos80',
    esc: v => String(v ?? ''),
    sum: (a, f) => a.reduce((s, x) => s + f(x), 0),
    currencyFor: () => 'CNY',
    currencyUpper: () => '人民币壹佰元整',
    acctName: () => '现金',
    fmtPrice: n => Number(n || 0).toFixed(2),
    fmtTime: () => '2026-12-15 10:00',
    slipData: () => ({
      meta: { no: 'XSD202612150001', date: '2026-12-15', party: ['客户', '福安市顺仁工贸有限公司（长客户名称校验）'], address: '福建省福安市' },
      items: [{ p: { name: '六角螺栓', spec: 'M18*1.5-70A', sku: 'M18-70A', barcode: '' }, qty: 10, unit: '个', price: 10, amount: 100, note: '加急发货备注完整' }],
      creator: '管理员', approver: '审核员', remark: '测试备注', discount: 0, shippingFee: 0, stamp: '',
    }),
  });
  vm.runInContext(extract('const PAPERS =', '\nconst isReceiptPaper'), ctx);
  vm.runInContext(extract('const PRINT_FONTS =', '\nconst SLIP_KINDS'), ctx);
  vm.runInContext(extract('function slipTpl(', '\nfunction tplPickHtml('), ctx);
  vm.runInContext(extract('const SALES_PRINT_CSS =', '\nfunction salesPrintPages('), ctx);
  vm.runInContext(extract('function preprintPageMetrics(', '\nfunction printFrame('), ctx);

  // 1) PRINT_FONTS includes simhei
  const pf = vm.runInContext('PRINT_FONTS', ctx);
  assert.ok(pf.simhei && pf.simhei.includes('SimHei'));

  // 2) Fresh pin paper defaults to simhei + 14px; non-pin stays song + 12px; old saved pin template stays song + 12px
  ctx.db.settings.printTpl.sales = { paper: 'half' };
  const freshHalf = ctx.slipTpl('sales');
  assert.equal(freshHalf.font, 'simhei');
  assert.equal(freshHalf.fontSize, 14);

  ctx.db.settings.printTpl.sales = { paper: 'half', font: 'song', fontSize: 12 };
  const oldHalf = ctx.slipTpl('sales');
  assert.equal(oldHalf.font, 'song');
  assert.equal(oldHalf.fontSize, 12);

  ctx.db.settings.printTpl.sales = { paper: 'a4' };
  const freshA4 = ctx.slipTpl('sales');
  assert.equal(freshA4.font, 'song');
  assert.equal(freshA4.fontSize, 12);

  // 3) printStyle for half: @page{margin:6mm 4mm} (no landscape rotation), contentW 190mm (198-4-4, matches preview), min(190mm,100%), .foot 12px #000
  const stHalf = ctx.printStyle('half', { paper: 'half', font: 'simhei', fontSize: 14 });
  assert.equal(stHalf.contentW, 190);
  assert.match(stHalf.css, /@page\{margin:6mm 4mm\}/);
  assert.doesNotMatch(stHalf.css, /@page\{size:215mm 140mm/);
  assert.match(stHalf.css, /width:min\(190mm,100%\)!important;max-width:100%!important;margin:0 auto!important;overflow-x:hidden/);
  assert.match(stHalf.css, /table\{max-width:100%!important\}/);
  assert.match(stHalf.css, /\.foot\{margin-top:6px;font-size:12px;color:#000;text-align:right\}/);

  // 4) printStyle for full: @page size 198mm 280mm, .foot 12px #000
  const stFull = ctx.printStyle('full', { paper: 'full' });
  assert.equal(stFull.contentW, 190);
  assert.match(stFull.css, /@page\{size:198mm 280mm;margin:6mm 4mm\}/);
  assert.match(stFull.css, /\.foot\{margin-top:6px;font-size:12px;color:#000;text-align:right\}/);

  // 5) printStyle for a4 (non-pin): stays SimSun 12px and .foot 10px #444
  const stA4 = ctx.printStyle('a4', { paper: 'a4' });
  assert.equal(stA4.contentW, 190);
  assert.match(stA4.css, /@page\{size:210mm 297mm;margin:8mm 10mm\}/);
  assert.match(stA4.css, /body\{font-family:"SimSun","Songti SC","Microsoft YaHei",serif;color:#000;font-size:12px\}/);
  assert.match(stA4.css, /\.foot\{margin-top:6px;font-size:10px;color:#444;text-align:right\}/);

  // 6) salesPrintPage with boldBody:true emits font-weight:600 and preserves note column & full customer name
  const pageHtml = ctx.salesPrintPage({ id: 'so1', no: 'XSD202612150001' }, {
    showMoney: true,
    tpl: { ...freshHalf, boldBody: true },
  });
  assert.match(pageHtml, /font-family:'SimHei'/);
  assert.match(pageHtml, /font-size:14px;font-weight:600/);
  assert.ok(pageHtml.includes('data-col="note"'), 'note column must be rendered');
  assert.ok(pageHtml.includes('加急发货备注完整'));
  assert.ok(pageHtml.includes('福安市顺仁工贸有限公司（长客户名称校验）'));

  // 7) UI markers & preview width consistency (paperDim uses same 198mm & 4mm L/R margin -> 190mm content)
  assert.ok(HTML.includes('value="simhei"'));
  assert.ok(HTML.includes('id="tpPinTip"'));
  assert.ok(HTML.includes('id="tpApplyPinPreset"'));
  assert.ok(HTML.includes('id="tpBoldBody"'));
  assert.ok(HTML.includes("if (k === 'half') return { w: tpl.paperW || 198, h: 140, pad };"));
  assert.ok(HTML.includes("const mR = tpl.marginRight != null && tpl.marginRight !== '' ? tpl.marginRight : (isP ? 4 : 10);"));
});


test('Print footer .s-sign shifts left to leave signature space after 客户签收 across pin & normal papers while preserving preprint', () => {
  const ctx = vm.createContext({
    db: { settings: { company: '福安市顺仁工贸有限公司', printTpl: {}, printTplActive: {}, printTplList: {} }, finance: [], partyPayments: [] },
    SLIP_KINDS: { sales: { name: '销售单', party: '客户', meta: ['no', 'date', 'party', 'address'], signs: '制单，审核，发货，客户签收' } },
    SLIP_COLS: { idx: '序号', name: '商品名称', spec: '规格', sku: '编号/货号', barcode: '条形码', qty: '数量', unit: '单位', price: '单价', amount: '金额', note: '备注' },
    SALES_PRINT_COLUMNS: [['idx', '序号', 5], ['name', '商品名称', 18], ['spec', '规格', 10], ['sku', '编号/货号', 10], ['barcode', '条形码', 15], ['qty', '数量', 7], ['unit', '单位', 5], ['price', '单价', 9], ['amount', '金额', 10], ['note', '备注', 11]],
    isCustomPrintCol: () => false,
    isReceiptPaper: p => p === 'pos58' || p === 'pos80',
    esc: v => String(v ?? ''),
    sum: (a, f) => a.reduce((s, x) => s + f(x), 0),
    currencyFor: () => 'CNY',
    currencyUpper: () => '人民币壹佰元整',
    acctName: () => '现金',
    fmtPrice: n => Number(n || 0).toFixed(2),
    fmtTime: () => '2026-12-17 16:00',
    slipData: () => ({
      meta: { no: 'SO202612170001', date: '2026-12-17', party: ['客户', '测试客户'], address: '测试地址' },
      items: [{ p: { name: '测试商品', spec: 'M10', sku: 'SKU1', barcode: '' }, qty: 2, unit: '个', price: 50, amount: 100, note: '' }],
      creator: '管理员', approver: '', remark: '', discount: 0, shippingFee: 0, stamp: '',
    }),
  });
  vm.runInContext(extract('const PAPERS =', '\nconst isReceiptPaper'), ctx);
  vm.runInContext(extract('const PRINT_FONTS =', '\nconst SLIP_KINDS'), ctx);
  vm.runInContext(extract('const SALES_PRINT_CSS =', '\nfunction salesPrintPages('), ctx);
  vm.runInContext(extract('function preprintPageMetrics(', '\nfunction printFrame('), ctx);

  const tpl = { font: 'simhei', fontSize: 14, signs: '制单，审核，发货，客户签收', upper: true };
  // 1) Print CSS across pin (half/full) and normal (a4/a4l/a5) papers
  for (const paper of ['half', 'full', 'a4', 'a4l', 'a5']) {
    const st = ctx.printStyle(paper, tpl);
    assert.match(st.css, /\.s-sign\{display:flex;flex-wrap:wrap;gap:4px 12px;margin-top:12px\}/, paper);
    assert.doesNotMatch(st.css, /\}\.s-sign\{[^}]*justify-content:space-between/, paper);
    assert.match(st.css, /\.s-sign>span\{flex:1 1 0;min-width:0;text-align:left\}/, paper);
    assert.match(st.css, /\.s-sign>span:last-child\{flex:1\.4 1 0\}/, paper);
    assert.match(st.css, /\.slip-preprint \.s-sign\{justify-content:space-between\}\.slip-preprint \.s-meta>span,\.slip-preprint \.s-sign>span\{display:inline-block;flex:none\}/, paper);
  }
  // 2) Preview CSS stays aligned with print CSS & preserves preprint
  assert.match(HTML, /\.slip-preview \.s-sign\{display:flex;flex-wrap:wrap;gap:4px 12px;margin-top:14px\}\.slip-preview \.s-sign>span\{flex:1 1 0;min-width:0;text-align:left\}\.slip-preview \.s-sign>span:last-child\{flex:1\.4 1 0\}/);
  assert.match(HTML, /\.slip-preview \.slip-preprint \.s-sign\{justify-content:space-between\}\.slip-preview \.slip-preprint \.s-meta>span,\.slip-preview \.slip-preprint \.s-sign>span\{display:inline-block;flex:none\}/);
  // 3) salesPrintPage renders all 4 sign items in order & embeds digital signature cleanly
  const page = ctx.salesPrintPage({ id: 'so1', no: 'SO202612170001' }, { showMoney: true, tpl, paper: 'half' });
  assert.match(page, /<div class="s-sign"><span>制单：管理员<\/span><span>审核：<\/span><span>发货：<\/span><span>客户签收：<\/span><\/div>/);
  const signedPage = ctx.salesPrintPage({ id: 'so1', no: 'SO202612170001', signature: 'data:image/png;base64,AAAA' }, { showMoney: true, tpl, paper: 'a4' });
  assert.match(signedPage, /<span>客户签收：<img src="data:image\/png;base64,AAAA"/);
});
