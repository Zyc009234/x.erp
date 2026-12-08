import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
const extract = (start, end) => {
  const a = html.indexOf(start);
  const b = html.indexOf(end, a);
  assert.ok(a >= 0 && b > a, `missing slice: ${start}`);
  return html.slice(a, b);
};

function makeHarness(initialWh = '') {
  const products = [
    { id: 'p1', sku: 'SKU-A', name: '苹果', spec: '500g', category: '水果', unit: '箱', cost: 10, price: 20, safety: 5, stock: 15, wh: { w1: 10, w2: 5 } },
    { id: 'p2', sku: 'SKU-B', name: '香蕉', spec: '1kg', category: '水果', unit: '箱', cost: 8, price: 15, safety: 5, stock: 12, wh: { w1: 12, w2: 0 } },
    { id: 'p3', sku: 'SKU-C', name: '橙子', spec: '2kg', category: '水果', unit: '箱', cost: 6, price: 12, safety: 5, stock: 3, wh: { w1: 3 } },
    { id: 'p4', sku: 'SKU-D', name: '雪梨', spec: '1kg', category: '水果', unit: '箱', cost: 9, price: 18, safety: 5, stock: -2, wh: { w1: 1, w2: -3 } },
    { id: 'p5', sku: 'SKU-E', name: '空仓商品', spec: '', category: '百货', unit: '件', cost: 5, price: 10, safety: 5, stock: 0, wh: { w1: 0, w2: 0 } },
    { id: 'p6', sku: 'SKU-F', name: '小数葡萄', spec: '', category: '水果', unit: 'kg', cost: 12, price: 24, safety: 2, stock: 1.5, dec: true, wh: { w1: 0, w2: 1.5 } }
  ];
  const warehouses = [
    { id: 'w1', name: '主仓' },
    { id: 'w2', name: '分仓' }
  ];

  const dom = {
    '#invCard': { innerHTML: '' },
    '#invWh': { value: initialWh, onchange: null },
    'list-inv': { innerHTML: '' }
  };
  const stateMap = {};
  const lists = {};
  const exported = [];
  let renderCount = 0;

  const ui = { invTab: 'stock', invWh: initialWh };
  const esc = x => String(x ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
  const byId = (arr, id) => (arr || []).find(x => x.id === id);

  const ctx = vm.createContext({
    db: { products, warehouses, settings: { pageSize: 50 } },
    ui,
    lists,
    exported,
    document: { getElementById: id => dom[id] || null },
    $: s => dom[s] || null,
    esc,
    byId,
    multiWh: () => warehouses.length > 1,
    whName: id => byId(warehouses, id)?.name || '',
    whOpts: (cur, all) => (all ? '<option value="">全部仓库</option>' : '') + warehouses.map(w => `<option value="${w.id}"${w.id === cur ? ' selected' : ''}>${w.name}</option>`).join(''),
    cats: () => ['水果', '百货'],
    catMatch: (a, b) => a === b,
    isAdmin: () => true,
    can: () => true,
    ic: () => '',
    toolbar: () => '',
    pimg: () => '',
    num: x => String(x),
    money: x => String(Number(x).toFixed(2)),
    salesCurrency: () => 'CNY',
    stockText: () => '',
    badge: (t, c) => `[${t}:${c}]`,
    tbtn: l => l,
    emptySvg: '',
    co: true,
    sp: true,
    getState: k => stateMap[k] || (stateMap[k] = { q: '', f: {}, page: 1, sort: null, sel: new Set() }),
    exportCSV: (name, cols, rows) => exported.push({ name, cols, rows }),
    render: () => { renderCount++; runStockTab(); }
  });

  // Load actual production functions from src/index.html
  vm.runInContext(extract('const whQty =', '\nconst whOpts ='), ctx);
  vm.runInContext(extract('const stockStatus =', '\n', ), ctx);
  vm.runInContext(extract('function mountList(', '\nconst tbtn ='), ctx);

  const stockTabCode = extract("  if (ui.invTab === 'stock') {", "  } else if (ui.invTab === 'docs') {") + '\n  }';
  function runStockTab() {
    vm.runInContext(stockTabCode, ctx);
  }
  runStockTab();

  return {
    ctx,
    dom,
    lists,
    exported,
    ui,
    runStockTab,
    getRenderCount: () => renderCount,
    getState: () => ctx.getState('inv')
  };
}

test('选全部仓库时显示全部商品，并保留每仓分数量小字', () => {
  const h = makeHarness('');
  assert.deepEqual(h.lists.inv.last.map(p => p.id), ['p1', 'p2', 'p3', 'p4', 'p5', 'p6']);
  const stockCol = h.lists.inv.columns[1];
  assert.equal(stockCol.t, '当前库存');
  assert.match(stockCol.r(h.ctx.db.products[0]), /主仓 10 · 分仓 5/);
  assert.match(stockCol.r(h.ctx.db.products[4]), /各仓均无库存/);
});

test('选中指定仓库时仅显示该仓非零商品（隐藏 0，负数与小数正数照常显示）', () => {
  const h = makeHarness('w2');
  // w2: p1=5, p2=0(隐藏), p3=undefined->0(隐藏), p4=-3(负数保留), p5=0(隐藏), p6=1.5(小数保留)
  assert.deepEqual(h.lists.inv.last.map(p => p.id), ['p1', 'p4', 'p6']);
  const stockCol = h.lists.inv.columns[1];
  assert.equal(stockCol.t, '分仓库存');
  // 选中单仓后不显示各仓分数量小字
  assert.doesNotMatch(stockCol.r(h.ctx.db.products[0]), /主仓 10/);
  // 负库存商品状态为缺货（红字）
  const stCol = h.lists.inv.columns[6];
  assert.match(stCol.r(h.ctx.db.products[3]), /\[缺货:red\]/);
});

test('选中仓库后：搜索、库存状态筛选、导出均与过滤后的列表一致', () => {
  const h = makeHarness('w2');

  // 1. 搜索在 w2 为 0 的商品（香蕉 p2）应返回空
  h.getState().q = '香蕉';
  h.ctx.renderList('inv');
  assert.deepEqual(h.lists.inv.last.map(p => p.id), []);

  // 2. 搜索在 w2 有负库存的商品（雪梨 p4）应正常命中
  h.getState().q = '雪梨';
  h.ctx.renderList('inv');
  assert.deepEqual(h.lists.inv.last.map(p => p.id), ['p4']);

  // 3. 清空搜索，按库存状态筛选「缺货」：只返回 w2 负库存的 p4，不返回 w2 为 0 的 p2/p3/p5
  h.getState().q = '';
  h.getState().f = { st: '缺货' };
  h.ctx.renderList('inv');
  assert.deepEqual(h.lists.inv.last.map(p => p.id), ['p4']);

  // 4. 筛选「预警」：p6(1.5 < 2)；筛选「正常」：p1(5 >= 5)
  h.getState().f = { st: '预警' };
  h.ctx.renderList('inv');
  assert.deepEqual(h.lists.inv.last.map(p => p.id), ['p6']);

  h.getState().f = { st: '正常' };
  h.ctx.renderList('inv');
  assert.deepEqual(h.lists.inv.last.map(p => p.id), ['p1']);

  // 5. 导出库存：与当前过滤结果（w2 + 正常）完全一致，且文件名带仓库名
  h.ctx.exportList('inv');
  assert.equal(h.exported.length, 1);
  assert.equal(h.exported[0].name, '库存清单_分仓');
  assert.deepEqual(h.exported[0].rows.map(r => r[0]), ['SKU-A']);
  assert.deepEqual(h.exported[0].rows.map(r => r[5]), [5]);

  // 6. 清除状态筛选后导出 w2 全部可见行（含正数、负数、小数，不含 0）
  h.getState().f = {};
  h.ctx.renderList('inv');
  h.ctx.exportList('inv');
  assert.deepEqual(h.exported[1].rows.map(r => r[0]), ['SKU-A', 'SKU-D', 'SKU-F']);
  assert.deepEqual(h.exported[1].rows.map(r => r[5]), [5, -3, 1.5]);
});

test('切换 #invWh 下拉框重置页码并刷新过滤结果', () => {
  const h = makeHarness('');
  h.getState().page = 3;
  h.dom['#invWh'].onchange({ target: { value: 'w1' } });
  assert.equal(h.ui.invWh, 'w1');
  assert.equal(h.getState().page, 1);
  assert.equal(h.getRenderCount(), 1);
  // w1: p1=10, p2=12, p3=3, p4=1, p5=0(隐藏), p6=0(隐藏)
  assert.deepEqual(h.lists.inv.last.map(p => p.id), ['p1', 'p2', 'p3', 'p4']);
});
