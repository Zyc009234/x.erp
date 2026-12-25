import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { start, root } from './helpers/open-api.mjs';

const HTML = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

function loadListColHelpers(initialStore = {}, userId = 'u1') {
  const startIdx = HTML.indexOf('function listColKey(key)');
  const endIdx = HTML.indexOf('\nfunction mountList(', startIdx);
  assert.ok(startIdx > 0 && endIdx > startIdx, 'list column helpers slice not found');
  const store = { ...initialStore };
  const handlers = {};
  const els = {};
  const ctx = vm.createContext({
    ME: { id: userId },
    LS: {
      get: (k, d) => (k in store ? store[k] : d),
      set: (k, v) => { if (v === null) delete store[k]; else store[k] = v; },
    },
    lists: {},
    esc: s => String(s ?? ''),
    getState: () => ({ sort: 'old' }),
    openModal: () => {},
    modalHead: t => t,
    closeModal: () => {},
    renderList: () => {},
    toast: () => {},
    $: sel => {
      if (!els[sel]) els[sel] = { innerHTML: '', onclick: null };
      return els[sel];
    },
    $$: () => [],
  });
  vm.runInContext(HTML.slice(startIdx, endIdx), ctx);
  return { ctx, store, els, handlers };
}

function loadPageProductsHarness({ products = [], perms = ['prod.view', 'inv.cost', 'inv.price'], currency = 'CNY', rate = 1, colStore = {}, userId = 'u1' } = {}) {
  const colStart = HTML.indexOf('function listColKey(key)');
  const colEnd = HTML.indexOf('\nfunction openListColCfg(', colStart);
  const ppStart = HTML.indexOf('function pageProducts()');
  const ppEnd = HTML.indexOf('\nfunction prodViewModal(', ppStart);
  assert.ok(ppStart > 0 && ppEnd > ppStart, 'pageProducts slice not found');

  const store = { ...colStore };
  let capturedHtml = '';
  let capturedList = null;
  const ctx = vm.createContext({
    ME: { id: userId },
    META: { defaultWh: 'main' },
    LS: {
      get: (k, d) => (k in store ? store[k] : d),
      set: (k, v) => { if (v === null) delete store[k]; else store[k] = v; },
    },
    db: { products, settings: {} },
    customDefs: () => [],
    customText: () => '',
    visibleCustomColumns: () => [],
    cats: () => ['默认'],
    catMatch: () => true,
    stockStatus: () => ['正常', 'green'],
    can: p => perms.includes(p),
    canCost: () => perms.includes('inv.cost'),
    canSalePrice: () => ['inv.price', 'inv.cost', 'sales', 'purchase', 'finance', 'reports', 'dashboard'].some(p => perms.includes(p)),
    salesCurrency: () => currency,
    salesUnitCost: c => +(Number(c || 0) * rate).toFixed(4),
    isAdmin: () => perms.includes('*'),
    pageHead: (t, s) => `<h1>${t}</h1>`,
    kpi: (t, v) => `<kpi data-t="${t}">${v}</kpi>`,
    sum: (arr, fn) => arr.reduce((a, b) => a + Number(fn(b) || 0), 0),
    lowStock: () => products.filter(p => (p.stock || 0) < (p.safety || 0)),
    toolbar: () => '',
    $: () => ({ set innerHTML(v) { capturedHtml = v; }, get innerHTML() { return capturedHtml; } }),
    mountList: (key, cfg) => { capturedList = { key, cfg }; },
    esc: s => String(s ?? ''),
    ic: () => '',
    pimg: () => '',
    prodBin: () => '',
    badge: (t) => String(t ?? ''),
    moneyPrice: v => String(v ?? ''),
    num: v => String(v ?? 0),
    stockText: () => '',
    tbtn: t => t,
    prodMoreItems: () => [],
    unitsToText: () => '',
  });
  vm.runInContext(HTML.slice(colStart, colEnd) + '\n' + HTML.slice(ppStart, ppEnd), ctx);
  ctx.pageProducts();
  const visibleCols = [...ctx.resolveListCols('products', capturedList.cfg.columns)];
  return { ctx, store, html: capturedHtml, cfg: capturedList.cfg, allCols: [...capturedList.cfg.columns], visibleCols };
}

test('product list defaults show 重量 (replacing 毛利率) and hide 毛利率, and save writes known + ver', () => {
  const products = [
    { id: 'p1', sku: 'A', name: '商品A', category: '默认', unit: '个', cost: 60, price: 100, stock: 10, weight: 1.25 },
    { id: 'p2', sku: 'B', name: '商品B', category: '默认', unit: '个', cost: 100, price: 200, stock: 5, weight: 0 },
    { id: 'p3', sku: 'C', name: '商品C', category: '默认', unit: '个', cost: 50, price: 0, stock: 0, weight: null },
  ];
  const h = loadPageProductsHarness({ products });
  const visTitles = h.visibleCols.map(c => c.t);
  assert.ok(visTitles.includes('重量'), '重量 should be visible by default');
  assert.ok(!visTitles.includes('毛利率'), '毛利率 should be hidden by default');
  assert.equal(visTitles.indexOf('重量'), visTitles.indexOf('销售价') + 1, '重量 sits directly after 销售价');
  assert.equal(visTitles.indexOf('库存'), visTitles.indexOf('重量') + 1, '重量 sits directly before 库存');
  assert.ok(h.allCols.some(c => c.t === '重量'), '重量 should be available in column settings');
  assert.ok(h.allCols.some(c => c.t === '毛利率'), '毛利率 should be available for cost+price user');
  assert.ok(!h.allCols.some(c => c.t === '体积'), '体积 column must not be added');

  // Verify 重量 rendering & numeric sort
  const wCol = h.allCols.find(c => c.t === '重量');
  assert.equal(wCol.r(products[0]), '1.25 kg');
  assert.equal(wCol.r(products[1]), '<span class="sub-t">-</span>');
  assert.equal(wCol.r(products[2]), '<span class="sub-t">-</span>');
  assert.equal(wCol.s(products[0]), 1.25);
  assert.equal(wCol.s(products[1]), 0);
  assert.equal(wCol.s(products[2]), 0);

  // Verify 毛利率 rendering & sort (0 price -> '-' and -Infinity)
  const mCol = h.allCols.find(c => c.t === '毛利率');
  assert.equal(mCol.r(products[0]), '40.0%');
  assert.equal(mCol.r(products[1]), '50.0%');
  assert.equal(mCol.r(products[2]), '<span class="sub-t">-</span>');
  assert.equal(mCol.s(products[2]), -Infinity);

  // Verify CSV export includes 重量(kg) and excludes 体积
  const expHeaders = h.cfg.exp.cols.map(x => x[0]);
  assert.ok(expHeaders.includes('重量(kg)'), 'CSV export must include 重量(kg)');
  assert.ok(!expHeaders.some(t => t.includes('体积')), 'CSV export must not add 体积');
  const wExp = h.cfg.exp.cols.find(x => x[0] === '重量(kg)')[1];
  assert.equal(wExp(products[0]), 1.25);
  assert.equal(wExp(products[1]), '');
  assert.equal(wExp(products[2]), '');

  // Verify KPI denominator excludes 0-price products: avg(40%, 50%) = 45.0%
  assert.match(h.html, /<kpi data-t="平均毛利率">45\.0%<\/kpi>/);
});

test('KPI shows "-" when all products lack positive sale price and handles multi-currency', () => {
  const noPrice = loadPageProductsHarness({
    products: [
      { id: 'p1', sku: 'A', name: 'A', category: '默认', unit: '个', cost: 10, price: 0, stock: 1 },
      { id: 'p2', sku: 'B', name: 'B', category: '默认', unit: '个', cost: 20, price: null, stock: 0 },
    ],
  });
  assert.match(noPrice.html, /<kpi data-t="平均毛利率">-<\/kpi>/);

  // Multi-currency: CNY cost 10, rate 8 -> PHP cost 80, price 100 -> margin 20.0%
  const fx = loadPageProductsHarness({
    currency: 'PHP',
    rate: 8,
    products: [
      { id: 'p1', sku: 'A', name: 'A', category: '默认', unit: '个', cost: 10, price: 100, stock: 1 },
      { id: 'p2', sku: 'B', name: 'B', category: '默认', unit: '个', cost: 10, price: 0, stock: 1 },
    ],
  });
  assert.match(fx.html, /<kpi data-t="平均毛利率">20\.0%<\/kpi>/);
});

test('legacy saved listCols cache upgrades safely: shows 重量, hides 毛利率, and persists user hide/opt-in', () => {
  const legacyStore = {
    'listCols:legacy_u:products': {
      order: ['商品编码', '商品名称', '销售价', '毛利率', '库存', '状态', '操作'],
      hidden: ['品牌'],
    },
  };
  const products = [{ id: 'p1', sku: 'A', name: 'A', category: '默认', unit: '个', cost: 60, price: 100, stock: 1, weight: 2.5 }];
  const h = loadPageProductsHarness({ products, colStore: legacyStore, userId: 'legacy_u' });
  const visTitles = h.visibleCols.map(c => c.t);
  assert.ok(visTitles.includes('重量'), '重量 must be visible by default for legacy cache too');
  assert.ok(!visTitles.includes('毛利率'), '毛利率 with defaultHiddenVer=1 must hide for legacy ver=0 cache');
  assert.ok(!visTitles.includes('品牌'), 'existing user-hidden 品牌 must stay hidden');

  // Re-opening and saving via openListColCfg writes known + ver:1
  const helper = loadListColHelpers(legacyStore, 'legacy_u');
  helper.ctx.lists.products = { columns: h.allCols };
  helper.ctx.openListColCfg('products');
  helper.els['#lcSave'].onclick();
  const saved = helper.store['listCols:legacy_u:products'];
  assert.equal(saved.ver, 1);
  assert.ok(Array.isArray(saved.known) && saved.known.includes('重量') && saved.known.includes('毛利率'));

  // After upgrading to ver:1, user explicitly hiding 重量 persists across reload
  const hidWeight = {
    'listCols:legacy_u:products': {
      ...saved,
      hidden: [...new Set([...saved.hidden, '重量'])],
    },
  };
  const hHidden = loadPageProductsHarness({ products, colStore: hidWeight, userId: 'legacy_u' });
  assert.ok(!hHidden.visibleCols.some(c => c.t === '重量'), 'explicitly hidden 重量 must stay hidden');

  // User explicitly enabling 毛利率 persists across reload
  const optedIn = {
    'listCols:legacy_u:products': {
      ...saved,
      hidden: saved.hidden.filter(id => id !== '重量' && id !== '毛利率'),
    },
  };
  const h2 = loadPageProductsHarness({ products, colStore: optedIn, userId: 'legacy_u' });
  assert.ok(h2.visibleCols.some(c => c.t === '重量'));
  assert.ok(h2.visibleCols.some(c => c.t === '毛利率'));

  // Resetting defaults brings back 重量 visible and 毛利率 hidden
  helper.els['#lcReset'].onclick();
  const hReset = loadPageProductsHarness({ products, colStore: helper.store, userId: 'legacy_u' });
  assert.ok(hReset.visibleCols.some(c => c.t === '重量'));
  assert.ok(!hReset.visibleCols.some(c => c.t === '毛利率'));
});

test('cost-only without sale-price permission hides 毛利率 column and KPI; server strips cost fields', async t => {
  const h = await start();
  t.after(() => h.close());

  await h.ok('POST', '/api/products', { sku: 'WT-SEC', name: '脱敏商品', unit: '个', cost: 60, price: 100, weight: 1.5 });
  const role = await h.ok('POST', '/api/roles', { name: '仅商品查看', perms: ['prod.view', 'inv.view'] });
  await h.ok('POST', '/api/users', { username: 'nocost1', name: '无成本账号', roleId: role.id, password: 'Password123' });

  const login = await h.ok('POST', '/api/login', { username: 'nocost1', password: 'Password123', company: 'default' }, null);
  const res = await h.ok('GET', '/api/data', undefined, login.token);
  const prod = (res.data?.products || res.products || []).find(p => p.sku === 'WT-SEC');
  assert.ok(prod, 'product should be visible to prod.view');
  assert.equal('cost' in prod, false, 'server must strip cost');
  assert.equal('supplierPrice' in prod, false, 'server must strip supplierPrice');
  assert.equal('price' in prod, false, 'server must strip price without sale-price perm');
  assert.equal(prod.weight, 1.5, 'weight remains visible');

  // Even with no saved config, nocost sees 重量 and never sees 毛利率/成本价/供应商单价
  const uiDefault = loadPageProductsHarness({ products: [prod], perms: ['prod.view', 'inv.view'], userId: 'u_nocost_def' });
  assert.ok(uiDefault.visibleCols.some(c => c.t === '重量'), '重量 should be visible by default for no-cost user');
  assert.ok(!uiDefault.allCols.some(c => c.t === '毛利率' || c.t === '成本价' || c.t === '供应商单价'));
  assert.match(uiDefault.html, /<kpi data-t="缺货商品">/);

  // Even with forged localStorage containing 毛利率, no-cost user cannot see it
  const forged = { 'listCols:u_nocost:products': { order: ['商品编码', '毛利率', '重量', '操作'], hidden: [], known: ['商品编码', '毛利率', '重量', '操作'], ver: 1 } };
  const ui = loadPageProductsHarness({ products: [prod], perms: ['prod.view', 'inv.view'], colStore: forged, userId: 'u_nocost' });
  assert.ok(!ui.allCols.some(c => c.t === '毛利率' || c.t === '成本价' || c.t === '供应商单价'));
  assert.ok(!ui.visibleCols.some(c => c.t === '毛利率'));
  assert.ok(ui.visibleCols.some(c => c.t === '重量'), 'non-sensitive 重量 stays available');
  assert.match(ui.html, /<kpi data-t="缺货商品">/);

  // Cost-only (without sale-price perm? Note inv.cost implies seesSalePrice in real server, test explicit sp=false guard via mock)
  const ppStart = HTML.indexOf('function pageProducts()');
  const ppEnd = HTML.indexOf('\nfunction prodViewModal(', ppStart);
  assert.match(HTML.slice(ppStart, ppEnd), /co && sp \? kpi\('平均毛利率'/);
  assert.match(HTML.slice(ppStart, ppEnd), /\.\.\.\(co && sp \? \[\{t:'毛利率'/);
});
