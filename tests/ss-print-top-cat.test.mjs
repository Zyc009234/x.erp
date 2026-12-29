import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');

function loadPrintVm(products = [], logs = []) {
  const s = HTML.lastIndexOf('<script>');
  const e = HTML.lastIndexOf('</script>');
  const mainScript = HTML.slice(s + 8, e);
  assert.doesNotThrow(() => new vm.Script(mainScript));

  const startIdx = mainScript.indexOf('const isTransferLog =');
  const endIdx = mainScript.indexOf('function ledger(pid)');
  assert.ok(startIdx > 0 && endIdx > startIdx);
  const slice = mainScript.slice(startIdx, endIdx);

  const ctx = {
    db: { settings: { company: '测试公司' }, products, stockLogs: logs, checkDocs: [] },
    META: { defaultWh: 'w1' },
    ME: { name: '管理员' },
    ui: { ssFrom: '2026-12-01', ssTo: '2026-12-31', ssWh: '', ssByTopCat: false },
    lists: { ss: { last: null } },
    logsByProduct: () => {
      const m = {};
      for (const l of logs) (m[l.productId] ||= []).push(l);
      return m;
    },
    whQty: (p, wh) => wh ? ((p.wh && p.wh[wh]) || 0) : (p.stock || 0),
    topCatOf: c => String(c || '').split('/')[0] || '未分类',
    today: () => '2026-12-21',
    fmtDate: dt => dt.toISOString().slice(0, 10),
    fmtTime: () => '2026-12-21 11:00',
    esc: x => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    sum: (arr, fn) => arr.reduce((a, x) => a + (+fn(x) || 0), 0),
    canMoney: () => true,
    multiWh: () => false,
    whName: () => '默认仓',
    agingRows: () => [],
    printFrame: () => {},
  };
  vm.runInNewContext(slice, ctx);
  return ctx;
}

test('ssPrint: checked byTopCat prints category rollup (mixed units show —, amounts match strictly); unchecked keeps original detail print; handles empty, single-cat, multi-cat, cross-period & no-money masking', () => {
  const products = [
    { id: 'p1', sku: 'T1', name: '剪刀', spec: '大号', unit: '把', category: '工具/手工具', cost: 10, stock: 150 },
    { id: 'p2', sku: 'T2', name: '螺丝盒', spec: 'M6', unit: '箱', category: '工具/紧固件', cost: 50, stock: 20 },
    { id: 'p3', sku: 'F1', name: '矿泉水', spec: '500ml', unit: '箱', category: '食品饮料/饮品', cost: 24, stock: 10 },
  ];
  const logs = [
    { productId: 'p1', date: '2026-12-01', kind: '期初库存', qty: 150, cost: 10, costAfter: 10, wh: 'w1' },
    { productId: 'p2', date: '2026-12-01', kind: '期初库存', qty: 10, cost: 50, costAfter: 50, wh: 'w1' },
    { productId: 'p2', date: '2026-12-10', kind: '采购入库', qty: 15, cost: 50, costAfter: 50, wh: 'w1' },
    { productId: 'p2', date: '2026-12-15', kind: '销售出库', qty: -5, cost: 50, costAfter: 50, wh: 'w1' },
    { productId: 'p3', date: '2026-12-01', kind: '期初库存', qty: 10, cost: 24, costAfter: 24, wh: 'w1' },
  ];
  const ctx = loadPrintVm(products, logs);
  const rows = ctx.stockSummary('2026-12-01', '2026-12-31', '');

  // 1. Unchecked -> no ss-cat-print table
  const htmlOff = ctx.buildSsPrintBody(rows, { byTopCat: false, mo: true });
  assert.ok(!htmlOff.includes('ss-cat-print'));
  assert.ok(!htmlOff.includes('按大类归集汇总'));
  assert.ok(htmlOff.includes('剪刀'));

  // 2. Checked -> prints category rollup + detail table; mixed units ('工具' has 把+箱) show '—' for qty, exact amounts match!
  const htmlOn = ctx.buildSsPrintBody(rows, { byTopCat: true, mo: true });
  assert.ok(htmlOn.includes('ss-cat-print'));
  assert.ok(htmlOn.includes('按大类归集汇总（共 2 个大类'));
  // 工具: 2 items, beginA = 1500 + 500 = 2000.00, inA = 750.00, outA = 250.00, endA = 1500 + 1000 = 2500.00
  assert.ok(htmlOn.includes('<b>工具</b></td><td class="r">2</td><td class="r">—</td><td class="r">2000.00</td><td class="r">—</td><td class="r">750.00</td><td class="r">—</td><td class="r">250.00</td><td class="r">—</td><td class="r">2500.00</td>'));
  // 食品饮料: 1 item (uniform unit 箱), beginQ = 10, beginA = 240.00
  assert.ok(htmlOn.includes('<b>食品饮料</b></td><td class="r">1</td><td class="r">10</td><td class="r">240.00</td>'));
  // Grand total matches screen & export strictly: beginA = 2240.00, inA = 750.00, outA = 250.00, endA = 2740.00
  assert.ok(htmlOn.includes('<b>大类合计</b></td><td class="r"><b>3</b></td><td class="r">—</td><td class="r">2240.00</td><td class="r">—</td><td class="r">750.00</td><td class="r">—</td><td class="r">250.00</td><td class="r">—</td><td class="r">2740.00</td>'));

  // 3. Single category uniform unit -> shows numeric total qty (not '—')
  const singleRows = rows.filter(r => r.p.id === 'p3');
  const htmlSingle = ctx.buildSsPrintBody(singleRows, { byTopCat: true, mo: true });
  assert.ok(htmlSingle.includes('共 1 个大类）'));
  assert.ok(htmlSingle.includes('<b>大类合计</b></td><td class="r"><b>1</b></td><td class="r">10</td><td class="r">240.00</td>'));

  // 4. Empty data -> clean rendering, no NaN
  const htmlEmpty = ctx.buildSsPrintBody([], { byTopCat: true, mo: true });
  assert.ok(htmlEmpty.includes('暂无数据'));
  assert.ok(!htmlEmpty.includes('NaN'));

  // 5. Cross-year (2027-01-01 to 2027-01-31) -> 2026 ending rolls over as 2027 opening (endA = 2740.00 -> beginA = 2740.00, inA = 0.00)
  const rows2027 = ctx.stockSummary('2027-01-01', '2027-01-31', '');
  const html2027 = ctx.buildSsPrintBody(rows2027, { from: '2027-01-01', to: '2027-01-31', byTopCat: true, mo: true });
  assert.ok(html2027.includes('<b>大类合计</b></td><td class="r"><b>3</b></td><td class="r">—</td><td class="r">2740.00</td><td class="r">—</td><td class="r">0.00</td><td class="r">—</td><td class="r">0.00</td><td class="r">—</td><td class="r">2740.00</td>'));

  // 6. Cost-masked user (mo: false) -> hides all amount columns
  const htmlNoMoney = ctx.buildSsPrintBody(rows, { byTopCat: true, mo: false });
  assert.ok(!htmlNoMoney.includes('2240.00'));
  assert.ok(!htmlNoMoney.includes('金额'));
});

test('topCatOf generic rollup: 27xxxx (剪刀/钳子/钻头) -> 二十七、工具 or 27、工具, other codes, uncoded, unmatched code fallback & consistent stockSummary/print rollup', () => {
  const s = HTML.lastIndexOf('<script>');
  const e = HTML.lastIndexOf('</script>');
  const mainScript = HTML.slice(s + 8, e);
  const fnStart = mainScript.indexOf('const topCatOf =');
  const fnEnd = mainScript.indexOf('const catTopChoices =');
  assert.ok(fnStart > 0 && fnEnd > fnStart);
  const ctx = { cats: () => [] };
  vm.runInNewContext(mainScript.slice(fnStart, fnEnd) + '\nthis.topCatOf = topCatOf;', ctx);

  // 1. User has explicit leaf paths under Chinese-numeral top categories -> resolves via unique leaf mapping
  const zhList = ['一、黑色金属/010203-钢板', '二十一、通用设备及配件/210902-减速器', '二十七、工具/270104-剪刀', '二十七、工具/270320-钳子', '二十七、工具/271102-钻头', '13、电线电缆', '食品饮料/饮品'];
  assert.equal(ctx.topCatOf('270104-剪刀', zhList), '二十七、工具');
  assert.equal(ctx.topCatOf('270320-钳子', zhList), '二十七、工具');
  assert.equal(ctx.topCatOf('271102-钻头', zhList), '二十七、工具');
  assert.equal(ctx.topCatOf('210902-减速器', zhList), '二十一、通用设备及配件');
  assert.equal(ctx.topCatOf('010203-钢板', zhList), '一、黑色金属');

  // 2. User has explicit leaf paths under Arabic-numeral top categories -> resolves via unique leaf mapping
  const arList = ['01、黑色金属', '27、工具/270104-剪刀', '27、工具/270320-钳子', '电子产品/智能手机'];
  assert.equal(ctx.topCatOf('270104-剪刀', arList), '27、工具');
  assert.equal(ctx.topCatOf('270320-钳子', arList), '27、工具');
  assert.equal(ctx.topCatOf('智能手机', arList), '电子产品');

  // 3. Unmapped coded categories must NEVER be guessed by first 2 digits (132902 弯头 != 13、电线电缆)
  assert.equal(ctx.topCatOf('132902 弯头', zhList), '132902 弯头');
  assert.equal(ctx.topCatOf('132902-弯头', zhList), '132902-弯头');
  assert.equal(ctx.topCatOf('880101-未知物资', zhList), '880101-未知物资');
  assert.equal(ctx.topCatOf('日用百货', zhList), '日用百货');
  assert.equal(ctx.topCatOf('食品饮料/饮品', zhList), '食品饮料');
  assert.equal(ctx.topCatOf('', zhList), '未分类');

  // 4. End-to-end rollup & print consistency: 270104-剪刀 (150把@10) + 270320-钳子 (20把@25) + 271102-钻头 (5盒@100)
  //    all roll up into 二十七、工具 (3 items, beginA = 1500+500+500 = 2500.00, mixed units -> qty '—')
  const products = [
    { id: 'p1', sku: 'S1', name: '剪刀', spec: '', unit: '把', category: '270104-剪刀', cost: 10, stock: 150 },
    { id: 'p2', sku: 'S2', name: '钳子', spec: '', unit: '把', category: '270320-钳子', cost: 25, stock: 20 },
    { id: 'p3', sku: 'S3', name: '钻头', spec: '', unit: '盒', category: '271102-钻头', cost: 100, stock: 5 },
  ];
  const logs = [
    { productId: 'p1', date: '2026-12-21', kind: '期初库存', qty: 150, cost: 10, costAfter: 10, wh: 'w1' },
    { productId: 'p2', date: '2026-12-21', kind: '期初库存', qty: 20, cost: 25, costAfter: 25, wh: 'w1' },
    { productId: 'p3', date: '2026-12-21', kind: '期初库存', qty: 5, cost: 100, costAfter: 100, wh: 'w1' },
  ];
  const pCtx = loadPrintVm(products, logs);
  pCtx.topCatOf = cat => ctx.topCatOf(cat, zhList);
  const rows = pCtx.stockSummary('2026-12-01', '2026-12-31', '');
  const gs = pCtx.rollupSummaryByTopCat(rows);
  assert.equal(gs.length, 1);
  assert.equal(gs[0].cat, '二十七、工具');
  assert.equal(gs[0].count, 3);
  assert.equal(gs[0].beginA, 2500);
  assert.equal(gs[0].inA, 0);
  assert.equal(gs[0].endA, 2500);
  const printed = pCtx.buildSsPrintBody(rows, { byTopCat: true, mo: true });
  assert.ok(printed.includes('<b>二十七、工具</b></td><td class="r">3</td><td class="r">—</td><td class="r">2500.00</td>'));
});
