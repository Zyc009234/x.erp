import {installCurrencyUI} from './helpers/currency-ui.mjs';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
const extract = (start, end) => html.slice(html.indexOf(start), html.indexOf(end, html.indexOf(start)));
const papers = ['a4', 'a4l', 'full', 'half', 'a5', 'pos58', 'pos80'];
const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const tpl = { font: 'song', fontSize: 12, meta: { no: true, party: true }, signs: '签收', upper: true,
  cols: ['idx', 'name', 'spec', 'sku', 'barcode', 'qty', 'unit', 'price', 'amount', 'note'].map(k => ({ k, on: true })) };
const order = count => ({ no: 'XSD202612010001', items: Array.from({ length: count }, (_, n) => ({
  p: { name: `商品${n + 1}`, sku: `P${n + 1}` }, qty: n + 1, price: 10, amount: (n + 1) * 10,
})), discount: 1, shippingFee: 0 });
function context() {
  const ctx = vm.createContext({ esc, ORD: {}, db: { settings: { company: '测试商行' } },
    SLIP_KINDS: Object.fromEntries(['sales', 'out', 'purchase', 'transfer', 'expense'].map(k => [k, { name: k, meta: ['no', 'party'] }])),
    SLIP_META: { no: '单号', party: '客户' }, PRINT_FONTS: { song: "'SimSun','Songti SC','Microsoft YaHei',serif" },
    isReceiptPaper: p => p === 'pos58' || p === 'pos80', hasFeat: () => true,
    fmtTime: () => '2026-12-01 12:00:00', acctName: f => f.account || '—',
    isCustomPrintCol: () => false, colLabel: (_, c) => c.k, fmtPrice: n => n.toFixed(2), rmbUpper: () => '金额大写',
    sum: (rows, fn) => rows.reduce((a, b) => a + fn(b), 0), receiptBarcodeSvg: () => '<svg></svg>',
    slipData: (_, o) => ({ ...o, items: o.items || o.lines || [], meta: { no: o.no, party: '张三' }, voided: '', creator: '管理员' }),
    printHtml: (title, markup) => { ctx.printed = markup; },
  });
  installCurrencyUI(ctx);
  vm.runInContext(extract('const PAPERS =', '\nconst isReceiptPaper'), ctx);
  vm.runInContext(extract('// 普通销售单使用紧凑版式', '\nconst printFoot'), ctx);
  vm.runInContext(extract('function preprintPageMetrics(', '\n// 打印一份完整的 HTML'), ctx);
  return ctx;
}
const detailRows = markup => [...markup.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].filter(m => m[1].includes('data-col=')).map(m => m[0]);

test('P2-34 普通销售单遵守列显隐、顺序、名称、毫米列宽和对齐，动态小计不补空行',()=>{
 const c=context(),custom={...tpl,cols:[{k:'amount',label:'实付金额',on:true,w:30,al:'left'},{k:'name',label:'品名',on:true,w:40,al:'right'},{k:'qty',on:true},{k:'barcode',on:false}]};
 const markup=c.slipPagesHtml('sales',order(2),{showMoney:true,tpl:custom,paper:'half'});
 assert.deepEqual([...markup.matchAll(/<th(?: [^>]*)?>(.*?)<\/th>/g)].map(m=>m[1]),['实付金额','品名','数量']);
 assert.match(markup,/width:30mm/);assert.match(markup,/width:40mm/);assert.match(markup,/data-col="amount" style="text-align:left"/);assert.match(markup,/data-col="name" style="text-align:right"/);
 assert.doesNotMatch(markup,/data-col="barcode"/);assert.equal(detailRows(markup).length,2);assert.match(markup,/colspan="3"/);assert.doesNotMatch(markup,/colspan="5"/);
});

test('销售单：所有纸张的 2/3 行商品只生成实际行，旧 minRows 参数也不能补空行', () => {
  const c = context();
  for (const paper of papers) for (const count of [2, 3]) {
    const markup = c.slipPagesHtml('sales', order(count), { showMoney: true, tpl, paper, minRows: 12 });
    assert.equal(paper.startsWith('pos') ? (markup.match(/class="rc-item"/g) || []).length : detailRows(markup).length, count, `${paper}, ${count} 行`);
    assert.doesNotMatch(markup, /<tr>(?:<td[^>]*>&nbsp;<\/td>)+<\/tr>/);
  }
});
test('各类表格单据直接渲染也不补空行，空明细不制造商品', () => {
  const c = context();
  for (const kind of ['sales', 'out', 'purchase', 'transfer', 'expense']) for (const count of [0, 2, 3]) {
    assert.equal(detailRows(c.slipRender(kind, order(count), { showMoney: true, tpl, minRows: 12 })).length, count, `${kind}, ${count}`);
  }
});
test('预印纸套打保留分页与末页补行，合计及签收位置不变', () => {
  const c = context(), o = order(5), t = { ...tpl, preprint: true, pageRows: 3 };
  const markup = c.slipPagesHtml('sales', o, { showMoney: true, tpl: t, paper: 'half' });
  const pages = markup.split('<div class="page">').slice(1);
  assert.equal(pages.length, 2);
  assert.deepEqual(pages.map(p => detailRows(p).length), [3, 3]);
  assert.match(pages[1], /<tr>(?:<td[^>]*>&nbsp;<\/td>)+<\/tr>/);
  assert.equal((markup.match(/商品/g) || []).length, 5);
  assert.equal((markup.match(/class="s-sign"/g) || []).length, 2);
  assert.match(markup, /-0\.40/);
  assert.match(markup, /-0\.60/);
  assert.match(markup, /合计/);
});
test('预印纸套打保留原有最少行数，功能未激活时不能误用套打补行', () => {
  const c = context(), o = order(2), t = { ...tpl, preprint: true };
  assert.equal(detailRows(c.slipPagesHtml('sales', o, { showMoney: true, tpl: t, paper: 'half', minRows: 6 })).length, 6);
  c.hasFeat = () => false;
  assert.equal(detailRows(c.slipPagesHtml('sales', o, { showMoney: true, tpl: t, paper: 'half', minRows: 6 })).length, 2);
});
test('普通销售单的金额、备注、签收及打印人紧随实际明细', () => {
  const c = context(), o = { ...order(2), remark: '请签收' };
  const markup = c.slipPagesHtml('sales', o, { showMoney: true, tpl, paper: 'a4', foot: '<div class="foot">打印人：管理员</div>' });
  assert.equal(detailRows(markup).length, 2);
  for (const value of ['30.00', '29.00', '请签收', 'class="s-sign"', 'x.erp', '打印时间：']) assert.ok(markup.includes(value), value);
  assert.ok(markup.indexOf('class="s-sign"') < markup.indexOf('class="foot sales-brand"'));
});
test('A4 保持固定纸张，签收后不添加占位区或固定页面高度，不强制多打一页', () => {
  const c = context(), body = c.slipPagesHtml('sales', order(2), { showMoney: true, tpl, paper: 'a4' });
  c.printFrame('销售单', body, 'a4', tpl);
  assert.match(c.printed, /@page\{size:210mm 297mm;/);
  assert.match(c.printed, /\.page:last-child\{page-break-after:auto\}/);
  for (const match of c.printed.matchAll(/(?:^|\n)\s*(?:\.page|\.s-sign|\.foot|body)\{([^}]+)\}/g)) {
    assert.doesNotMatch(match[1], /(?:min-)?height:|position:absolute|bottom:/);
  }
  assert.equal(detailRows(c.printed).length, 2);
  c.printFrame('销售单横版', body, 'a4l', tpl);
  assert.match(c.printed, /@page\{size:297mm 210mm;/);
  c.printFrame('跟随窗口', body, '', tpl);
  assert.match(c.printed, /@page\{margin:8mm 10mm\}/);
  c.printFrame('二等分', body, 'half', tpl);
  assert.match(c.printed, /@page\{margin:6mm 4mm\}/);
  assert.doesNotMatch(c.printed, /@page\{size:215mm 140mm/);
});
test('打印修复保持宋体 12px、纯黑文字、原字重与实线边框', () => {
  const c = context();
  c.printFrame('销售单', c.slipRender('sales', order(2), { showMoney: true, tpl }), 'half', tpl);
  assert.match(c.printed, /font-family:'SimSun','Songti SC','Microsoft YaHei',serif;font-size:12px/);
  assert.match(c.printed, /body\{font-family:"SimSun","Songti SC","Microsoft YaHei",serif;color:#000;font-size:12px\}/);
  assert.match(c.printed, /border:1px solid #000;padding:3px 5px;font-size:1em;line-height:1\.35/);
  assert.match(c.printed, /th\{font-weight:700;text-align:center\}/);
});


test('普通销售单新布局：十列顺序、千分位、页码及来源数据准确，默认简洁隐藏收款行，开启后显示且不泄露隐藏金额', () => {
  const c = context(), o = order(2);
  o.items[0] = { ...o.items[0], qty: 1000, price: 1234.56, amount: 1234560, p: { name: '<script>商品</script>', sku: 'A001', spec: '4L', barcode: '6901234567892' }, unit: '瓶' };
  o.received = 2000;
  c.db.finance = [{ type: 'income', ref: o.no, account: '银行存款' }];
  // Default concise: payment rows hidden even when received/account exist
  const defaultMarkup = c.slipPagesHtml('sales', o, { showMoney: true, tpl: { ...tpl, shopAddress: '店铺地址示例', shopPhone: '13800000000' }, paper: 'a4' });
  assert.ok(!defaultMarkup.includes('银行存款'));
  assert.ok(!defaultMarkup.includes('本单实收'));
  assert.ok(defaultMarkup.includes('本单应收'));
  assert.ok(defaultMarkup.includes('店铺地址示例'));
  assert.ok(defaultMarkup.includes('13800000000'));
  // Explicit ON: full layout with account & received
  const fullTpl = { ...tpl, shopAddress: '店铺地址示例', shopPhone: '13800000000', salesShowAccount: true, salesShowReceived: true };
  const markup = c.slipPagesHtml('sales', o, { showMoney: true, tpl: fullTpl, paper: 'a4' });
  assert.deepEqual([...markup.matchAll(/<th>(.*?)<\/th>/g)].map(m => m[1]), ['序号','商品名称','规格','编号/货号','条形码','数量','单位','单价','金额','备注']);
  for (const value of ['1,000','1,234.56','1,234,560.00','本页小计','合计：','本单应收','银行存款','2,000.00','店铺地址示例','13800000000','第1页/共1页']) assert.ok(markup.includes(value), value);
  assert.ok(!markup.includes('<script>商品</script>'));
  assert.ok(markup.includes('&lt;script&gt;商品&lt;/script&gt;'));
  const hidden = c.slipPagesHtml('sales', o, { showMoney: false, tpl: fullTpl, paper: 'a4' });
  assert.doesNotMatch(hidden, /1,234\.56|1,234,560\.00|2,000\.00|银行存款/);
});
test('新销售单布局仅用于普通表格销售单，套打、其他单据、小票使用原布局', () => {
  const c = context();
  assert.match(c.slipPagesHtml('sales', order(2), { showMoney: true, tpl, paper: 'half' }), /sales-print/);
  for (const [kind,t,paper] of [['sales',{...tpl,preprint:true},'half'],['purchase',tpl,'a4'],['out',tpl,'a4'],['sales',tpl,'pos80']]) {
    assert.doesNotMatch(c.slipPagesHtml(kind, order(2), { showMoney: true, tpl:t, paper }), /sales-print/);
  }
});

test('合计数字和大写对应同一商品合计，优惠运费只在本单应收计算一次', () => {
  const c=context(), o=order(2);o.shippingFee=5;o.discount=1;c.rmbUpper=n=>'UPPER'+n;
  const markup=c.slipPagesHtml('sales',o,{showMoney:true,tpl,paper:'a4'});
  assert.match(markup,/合计：30.00.*大写：UPPER30/);
  assert.match(markup,/本单应收：34.00/);
});

test('P2-13 普通销售单实收排除非现金冲抵，冲抵单列且默认隐藏、开启后显示、金额权限继续生效',()=>{
 const c=context(),o={...order(2),received:30,offset:20};
 const recvTpl={...tpl,salesShowReceived:true};
 for(const paper of ['a4','half']){
  const def=c.slipPagesHtml('sales',o,{showMoney:true,tpl,paper});
  assert.doesNotMatch(def,/本单实收|非现金冲抵/);
  const body=c.slipPagesHtml('sales',o,{showMoney:true,tpl:recvTpl,paper});
  assert.match(body,/本单实收：10\.00/);assert.match(body,/非现金冲抵：20\.00/);
  const masked=c.slipPagesHtml('sales',o,{showMoney:false,tpl:recvTpl,paper});
  assert.doesNotMatch(masked,/10\.00|20\.00|本单实收|非现金冲抵/);
 }
 c.ORD.sales={paidKey:'received'};for(const paper of ['pos58','pos80']){const body=c.slipPagesHtml('sales',o,{showMoney:true,tpl,paper});assert.match(body,/已收\/实收<\/span><span>¥10\.00/);assert.match(body,/非现金冲抵<\/span><span>¥20\.00/);}
});
