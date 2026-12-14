import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

function extract(startMarker, endMarker) {
  const s = HTML.indexOf(startMarker);
  assert.ok(s >= 0, 'missing start marker: ' + startMarker);
  const e = HTML.indexOf(endMarker, s);
  assert.ok(e > s, 'missing end marker: ' + endMarker);
  return HTML.slice(s, e);
}

test('响应式 CSS：桌面端显示独立规格型号列，手机窄屏隐藏列并显示商品名下方型号小字', () => {
  assert.match(HTML, /\.spec-sub\{display:none\}/);
  assert.match(HTML, /html\.mobile \.spec-col\{display:none\}/);
  assert.match(HTML, /html\.mobile \.spec-sub\{display:block/);
  assert.match(HTML, /@media screen and \(max-width:720px\)\{\.spec-col\{display:none\}\.spec-sub\{display:block/);
});

test('销售单 / 采购单 / 退货单详情（orderView）明细包含规格型号列与窄屏小字，空型号显示横线', () => {
  const prods = [
    { id: 'p1', sku: 'SKU-1', name: '蓝牙耳机', spec: 'KUKE-BLP837', unit: 'PCS', price: 50, cost: 30 },
    { id: 'p2', sku: 'SKU-2', name: '数据线', spec: '', unit: '条', price: 10, cost: 5 }
  ];
  for (const [kind, dbKey, partyCol, partyKey, title, doc] of [
    ['sales', 'sales', 'customers', 'customerId', '销售订单', '销售单'],
    ['purchase', 'purchases', 'suppliers', 'supplierId', '采购订单', '采购单'],
    ['salesReturn', 'salesReturns', 'customers', 'customerId', '销售退货单', '销售退货'],
    ['purchaseReturn', 'purchaseReturns', 'suppliers', 'supplierId', '采购退货单', '采购退货']
  ]) {
    let htmlOut = '';
    const orderObj = {
      id: 'o1', no: 'NO-001', date: '2026-12-13', status: '已审核',
      [partyKey]: 'party1',
      items: [
        { productId: 'p1', qty: 2, price: 50 },
        { productId: 'p2', qty: 3, price: 10 },
        { productId: 'deleted-prod', qty: 1, price: 5 }
      ]
    };
    const ctx = vm.createContext({
      db: {
        settings: { company: '测试商行' },
        products: prods,
        customers: [{ id: 'party1', name: '示例客户' }],
        suppliers: [{ id: 'party1', name: '示例供应商' }],
        sales: kind === 'sales' ? [orderObj] : [],
        purchases: kind === 'purchase' ? [orderObj] : [],
        salesReturns: kind === 'salesReturn' ? [orderObj] : [],
        purchaseReturns: kind === 'purchaseReturn' ? [orderObj] : [],
        stockDocs: [], finance: [], partyPayments: []
      },
      ORD: {
        [kind]: { db: dbKey, party: partyCol, partyKey, paidKey: 'paid', payWord: '收款', title, doc },
        sales: { db: 'sales', party: 'customers', partyKey: 'customerId', paidKey: 'received', payWord: '收款', title: '销售订单', doc: '销售单' },
        purchase: { db: 'purchases', party: 'suppliers', partyKey: 'supplierId', paidKey: 'paid', payWord: '付款', title: '采购订单', doc: '采购单' }
      },
      CURRENCIES: { CNY: ['人民币', '¥', 'zh-CN'] },
      ME: { username: 'admin', role: 'admin', name: '管理员' },
      currencyMoney: () => n => '¥' + (+n || 0).toFixed(2),
      currencyFor: () => 'CNY',
      byId: (arr, id) => (arr || []).find(x => x.id === id),
      partyById: (col, id) => ({ id, name: '往来单位' }),
      orderTotal: () => 135,
      itemsTotal: () => 135,
      orderCost: () => 65,
      orderGp: () => 70,
      orderGpRate: () => 51.8,
      orderDisplayStatus: () => '已审核',
      badge: s => `<span>${s}</span>`,
      esc: s => String(s ?? ''),
      modalHead: t => `<h3>${t}</h3>`,
      multiWh: () => false,
      lineUnit: (i, p) => i.unit || p.unit || '',
      lineQty: i => i.qty,
      linePrice: i => i.price,
      lineDoneQty: () => 0,
      linePendingQty: () => 0,
      lineLeftQty: (k, o, i) => i.qty,
      inUnit: n => n,
      fmtPrice: n => Number(n || 0).toFixed(2),
      can: () => false,
      canCost: () => false,
      ppAllocs: () => [],
      sum: (arr, fn) => arr.reduce((a, x) => a + (+fn(x) || 0), 0),
      tbtn: () => '',
      ic: () => '',
      prefs: {},
      PAPERS: { a4: ['A4'] },
      tplPickHtml: () => '',
      shipBlock: () => '',
      deliveryBlock: () => '',
      orderOps: () => '',
      soInvBtn: () => '',
      unpaidOf: () => 0,
      toast: () => {},
      openModal: h => { htmlOut = h; },
      $: () => null,
      $$: () => []
    });
    const fnSrc = extract('function orderView(kind, id) {', 'function orderPrint(');
    vm.runInContext(fnSrc, ctx);
    ctx.orderView(kind, 'o1');
    assert.match(htmlOut, /<th class="spec-col">规格型号<\/th>/, kind + ' 缺少规格型号表头');
    assert.match(htmlOut, /<td class="spec-col">KUKE-BLP837<\/td>/, kind + ' 缺少有值型号单元格');
    assert.match(htmlOut, /<div class="sub-t spec-sub">型号：KUKE-BLP837<\/div>/, kind + ' 缺少有值窄屏型号小字');
    assert.match(htmlOut, /<td class="spec-col">-<\/td>/, kind + ' 空型号未显示横线');
    assert.match(htmlOut, /<div class="sub-t spec-sub">型号：-<\/div>/, kind + ' 空型号窄屏小字未显示横线');
  }
});

test('出入库单详情（docView -> slipRender detail 模式）始终显示规格型号列与窄屏小字，打印模式不受影响', () => {
  const docViewSrc = extract('function docView(id) {', 'function docVoid(id)');
  assert.match(docViewSrc, /slipHtml\(o,\s*\{showMoney:mo && prefs\.slipMoney !== false,\s*detail:true\}\)/);
  assert.match(docViewSrc, /slipRender\(o\.dir,\s*o,\s*\{[^}]*detail:true\}\)/);

  const prods = [
    { id: 'p1', sku: 'S1', name: '手机壳', spec: 'TZ-PLP737', unit: 'PCS', price: 20, cost: 10 },
    { id: 'p2', sku: 'S2', name: '通用包装袋', spec: '', unit: '个', price: 1, cost: 0.5 }
  ];
  const ctx = vm.createContext({
    db: { settings: { company: '测试商行', printTpl: {} }, products: prods, warehouses: [], stockDocs: [], finance: [], partyPayments: [] },
    prefs: { paper: 'a4' },
    META: { defaultWh: 'w1' },
    CURRENCIES: { CNY: ['人民币', '¥', 'zh-CN'] },
    byId: (arr, id) => (arr || []).find(x => x.id === id),
    prodOf: id => prods.find(p => p.id === id) || { sku: '', name: '已删除商品', spec: '', unit: '' },
    lineQty: i => i.qty,
    linePrice: i => i.price,
    lineUnit: (i, p) => i.unit || p.unit || '',
    saleItem: i => i,
    estItem: (o, i) => i,
    whName: () => '主仓',
    multiWh: () => false,
    shipOf: () => null,
    snText: () => '',
    esc: s => String(s ?? ''),
    sum: (arr, fn) => arr.reduce((a, x) => a + (+fn(x) || 0), 0),
    fmtPrice: n => Number(n || 0).toFixed(2),
    currencyFor: () => 'CNY',
    currencyUpper: () => '零元整',
    hasFeat: () => false,
    isReceiptPaper: () => false,
    customDefs: () => [],
    customText: () => '',
    slipData: (kind, o) => ({
      meta: { no: o.no, type: o.type, date: o.date, party: o.party },
      items: o.items.map(i => {
        const p = prods.find(x => x.id === i.productId);
        return { p, unit: p.unit, qty: i.qty, price: i.price, amount: i.qty * i.price, note: '', batch: '', regNo: '', regHolder: '', manufacturer: '', expiry: '' };
      }),
      remark: '', creator: '管理员', handler: '管理员', approver: '', voided: '', stamp: '', payInfo: ''
    }),
    SALES_PRINT_COLUMNS: [['idx', '序号'], ['name', '商品名称'], ['qty', '数量'], ['amount', '金额']]
  });
  vm.runInContext(extract('const SLIP_COLS =', 'function slipTpl('), ctx);
  vm.runInContext(extract('function slipTpl(', 'function slipData('), ctx);
  vm.runInContext(extract('function slipRender(', 'const slipHtml ='), ctx);

  for (const dir of ['in', 'out']) {
    // 1) 模板关闭 spec 列且全部商品 spec 为空时，detail 模式仍补出规格型号列并显示横线
    const tplNoSpec = ctx.slipTpl(dir);
    tplNoSpec.cols = tplNoSpec.cols.map(c => c.k === 'spec' ? { ...c, on: false } : c);
    const emptySpecDoc = { id: 'd1', dir, no: 'DOC-1', type: dir === 'in' ? '采购入库' : '销售出库', date: '2026-12-13', party: '往来方', items: [{ productId: 'p2', qty: 5, price: 1 }] };
    const detailEmpty = ctx.slipRender(dir, emptySpecDoc, { showMoney: true, tpl: tplNoSpec, detail: true });
    assert.match(detailEmpty, /<th class="spec-col"[^>]*>规格型号<\/th>/);
    assert.match(detailEmpty, /<td data-col="spec" class="spec-col"[^>]*>-<\/td>/);
    assert.match(detailEmpty, /<div class="sub-t spec-sub">型号：-<\/div>/);

    // 2) 有规格商品在 detail 模式正确渲染具体型号
    const withSpecDoc = { id: 'd2', dir, no: 'DOC-2', type: dir === 'in' ? '采购入库' : '销售出库', date: '2026-12-13', party: '往来方', items: [{ productId: 'p1', qty: 2, price: 20 }] };
    const detailWith = ctx.slipRender(dir, withSpecDoc, { showMoney: true, tpl: tplNoSpec, detail: true });
    assert.match(detailWith, /<td data-col="spec" class="spec-col"[^>]*>TZ-PLP737<\/td>/);
    assert.match(detailWith, /<div class="sub-t spec-sub">型号：TZ-PLP737<\/div>/);

    // 3) 非 detail 打印模式保持原有行为：不输出 .spec-sub，模板关掉 spec 时也不强行插入
    const printOut = ctx.slipRender(dir, withSpecDoc, { showMoney: true, tpl: tplNoSpec, detail: false });
    assert.doesNotMatch(printOut, /spec-sub/);
    assert.doesNotMatch(printOut, /data-col="spec"/);
  }
});
