import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import http from 'node:http';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');
const SERVER = path.join(ROOT, 'src', 'server.js');

const extractBetween = (start, end) => {
  const s = HTML.indexOf(start);
  assert.ok(s >= 0, 'start not found: ' + start);
  const e = HTML.indexOf(end, s);
  assert.ok(e > s, 'end not found: ' + end);
  return HTML.slice(s, e);
};

function makeDashVm(seed = {}) {
  const view = { innerHTML: '' };
  const store = new Map(Object.entries(seed.ls || {}));
  const charts = [];
  const docListeners = new Map();
  const ctx = vm.createContext({
    console, URL, Date, Math, Set, Map, JSON, Number, String, Array, Object, RegExp, Infinity, NaN, isFinite,
    setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    window: { innerWidth: 1440, addEventListener: () => {} },
    navigator: { language: 'zh-CN' },
    document: {
      querySelector: s => (s === '#view' || s === '#invCard' ? view : null),
      querySelectorAll: () => [],
      addEventListener: (k, fn) => docListeners.set(k, fn),
      getElementById: () => null,
      createElement: () => ({ style: {}, classList: { add() {}, remove() {}, toggle() {} }, appendChild() {} }),
    },
    localStorage: {
      getItem: k => store.has(k) ? store.get(k) : null,
      setItem: (k, v) => store.set(k, String(v)),
      removeItem: k => store.delete(k),
    },
    $: s => (s === '#view' || s === '#invCard' ? view : null),
    $$: () => [],
    esc: v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]),
    num: v => {
      const n = Number(v || 0);
      if (!Number.isFinite(n)) return '0';
      return String(Math.round(n * 10000) / 10000);
    },
    sum: (a, f) => (a || []).reduce((s, x) => s + (+f(x) || 0), 0),
    byId: (a, id) => (a || []).find(x => String(x.id) === String(id)) || null,
    today: () => seed.today || '2026-12-30',
    monthKey: d => String(d || '').slice(0, 7),
    lastMonths: n => {
      const res = [];
      const [y, m] = (seed.today || '2026-12-30').split('-').map(Number);
      for (let i = n - 1; i >= 0; i--) {
        const dt = new Date(y, m - 1 - i, 1);
        res.push(`${dt.getFullYear()}-${String(dt.getMonth() + 1).padStart(2, '0')}`);
      }
      return res;
    },
    mLabel: mk => mk,
    daysBetween: (a, b) => Math.max(0, Math.round((new Date(b) - new Date(a)) / 864e5)),
    ic: n => `<i data-ic="${n}"></i>`,
    badge: (t, c) => `<span class="badge ${c || ''}">${t}</span>`,
    kpi: (t, v, i, c, sub) => `<div class="kpi" data-title="${t}"><b>${v}</b><div class="sub">${sub || ''}</div></div>`,
    trendHtml: () => '',
    pageHead: (t, s, r) => `<div class="ph"><h1>${t}</h1>${r || ''}</div>`,
    emptySvg: '',
    PALETTE: ['#2563eb', '#10b981', '#f59e0b', '#ef4444'],
    chart: (id, cfg) => charts.push({ id, cfg }),
    render: () => ctx.pageDashboard(),
    current: () => 'dashboard',
    toast: () => {},
    globalCnyMoneyK: n => `¥${Number(n || 0).toFixed(2)}`,
    globalSalesMoneyK: n => `¥${Number(n || 0).toFixed(2)}`,
    yMoney: n => `¥${Number(n || 0).toFixed(2)}`,
    currencyMoney: () => n => `¥${Number(n || 0).toFixed(2)}`,
    salesCurrency: () => 'CNY',
    orderTotal: o => Number(o.total || 0),
    orderCost: () => 0,
    salesCost: () => 0,
    unpaidOf: () => 0,
    stockStatus: p => Number(p.stock || 0) <= 0 ? ['缺货', 'red'] : ['预警', 'orange'],
    lowStock: () => (ctx.db.products || []).filter(p => Number(p.safety || 0) > 0 && Number(p.stock || 0) < Number(p.safety || 0)),
    whs: () => (ctx.db.warehouses || []).filter(w => w && !w.archived),
    multiWh: () => (ctx.db.warehouses || []).length > 1,
    whName: id => ((ctx.db.warehouses || []).find(w => String(w.id) === String(id)) || {}).name || String(id || ''),
    whQty: (p, wh) => wh ? Number((p.wh && p.wh[wh]) || 0) : Number(p.stock || 0),
    logWh: l => String(l.wh || 'w1'),
    logsByProduct: () => {
      const m = {};
      for (const l of (ctx.db.stockLogs || [])) {
        (m[l.productId] || (m[l.productId] = [])).push(l);
      }
      return m;
    },
    isTransferLog: l => !!(l && (l.kind === '调拨出库' || l.kind === '调拨入库')),
    isVoidedLog: l => !!(l && (l.voided || l.kind === '作废冲回')),
    isOpeningLog: l => !!(l && ['期初库存', '期初入库', '期初冲回'].includes(l.kind)),
    voidedDocNos: () => new Set(),
    topCatOf: s => {
      const v = String(s || '').trim();
      return v ? v.split('/')[0] : '未分类';
    },
    getCatCtx: () => null,
    catMatch: (cat, f) => !f || f === (String(cat || '').trim().split('/')[0] || '未分类'),
    ME: seed.ME || { id: 'u_admin', role: 'admin', name: '管理员', perms: ['*'] },
    isAdmin: () => ctx.ME.role === 'admin',
    can: p => ctx.ME.role === 'admin' || (ctx.ME.perms || []).includes('*') || (ctx.ME.perms || []).includes(p),
    canCost: () => ctx.can('inv.cost'),
    canMoney: () => ctx.can('inv.cost'),
    activeWp: () => seed.wp || null,
    wpAllowsPage: id => !ctx.activeWp() || ctx.activeWp().pages.includes(id),
    wpAllowsInvTab: t => !ctx.activeWp() || ctx.activeWp().invTabs.includes(t),
    PAGES: { sales: { id: 'sales' }, purchase: { id: 'purchase' }, inventory: { id: 'inventory' }, products: { id: 'products' } },
    visiblePage: n => ctx.wpAllowsPage(n.id),
    ui: { dashAlertTab: seed.dashAlertTab || 'low', age: {} },
    db: seed.db || { settings: {}, products: [], stockLogs: [], warehouses: [], sales: [], purchases: [], customers: [], suppliers: [] },
    LS: {
      get: (k, d) => store.has(k) ? JSON.parse(store.get(k)) : d,
      set: (k, v) => store.set(k, JSON.stringify(v)),
    },
  });
  vm.runInContext(extractBetween('const AGE_YEAR_BUCKETS =', '\nfunction invAlertConfigModal('), ctx);
  vm.runInContext(extractBetween('const AGE_BUCKETS =', '\nfunction pageAging('), ctx);
  vm.runInContext(extractBetween('const DASH_MASK =', '\n/* ================= 页面：商品 ================= */'), ctx);
  return { ctx, view, store, charts };
}

function makeRichSeedDb() {
  return {
    settings: {
      company: '合成验证有限公司',
      dashboardCards: ['stock_value', 'aging_over_1y', 'stale_alert', 'low_stock'],
      inventoryAlertConfig: { staleDays: 90, idleDays: 180, catStaleDays: {}, whStaleDays: {} },
    },
    warehouses: [
      { id: 'w1', name: '一号仓' },
      { id: 'w2', name: '二号仓' },
    ],
    products: [
      // Cross-bucket SKU: 4 件 in 1年内 + 6 件 in 2-3年 = 10 件, cost 10 -> 100
      { id: 'p_cross', sku: 'CROSS-1', name: '跨档螺栓', unit: '件', category: '五金/紧固件', cost: 10, stock: 10, safety: 15, wh: { w1: 10, w2: 0 }, createdAt: '2026-12-01' },
      // Multi-unit SKU in 1-2年: 2.5 吨, cost 100 -> 250 (also in w2 via transfer!)
      { id: 'p_ton', sku: 'TON-1', name: '螺纹钢', unit: '吨', category: '钢材/棒材', cost: 100, stock: 2.5, safety: 1, wh: { w1: 1.5, w2: 1 }, createdAt: '2025-06-01' },
      // 3年以上 via initAgeDate, unit 米: 3 米, cost 0.33 -> 0.99 (penny check)
      { id: 'p_old', sku: 'OLD-1', name: '老旧电缆', unit: '米', category: '电气/线缆', cost: 0.33, stock: 3, safety: 0, wh: { w1: 0, w2: 3 }, initAgeDate: '2022-05-01', createdAt: '2026-10-01' },
      // Missing date SKU (no initAgeDate, no createdAt, no valid log date) -> unconfirmed, NOT 3年以上
      { id: 'p_nodate', sku: 'ND-1', name: '无日期老件', unit: '件', category: '五金/杂项', cost: 20, stock: 2, safety: 0, wh: { w1: 2, w2: 0 }, createdAt: '' },
      // Estimated SKU (createdAt present, no logs, no initAgeDate)
      { id: 'p_est', sku: 'EST-1', name: '建档估算件', unit: '件', category: '五金/杂项', cost: 5, stock: 4, safety: 0, wh: { w1: 4, w2: 0 }, createdAt: '2026-11-15' },
      // Zero stock & Negative stock (excluded from aging rows, honestly counted)
      { id: 'p_zero', sku: 'Z-1', name: '零库存件', unit: '件', category: '五金/杂项', cost: 10, stock: 0, safety: 2, wh: { w1: 0, w2: 0 }, createdAt: '2026-01-01' },
      { id: 'p_neg', sku: 'NEG-1', name: '负库存件', unit: '件', category: '五金/杂项', cost: 10, stock: -3, safety: 2, wh: { w1: -3, w2: 0 }, createdAt: '2026-01-01' },
    ],
    stockLogs: [
      // CROSS-1: 6 件 from 2024-05-01 (2-3年), 4 件 from 2026-10-15 (1年内), out 2 件 then return 2 件
      { productId: 'p_cross', kind: '采购入库', qty: 8, date: '2024-05-01', wh: 'w1' },
      { productId: 'p_cross', kind: '销售出库', qty: -2, date: '2026-11-01', wh: 'w1' },
      { productId: 'p_cross', kind: '采购入库', qty: 4, date: '2026-10-15', wh: 'w1' },
      // TON-1: original receipt in w1 on 2025-05-01 (2.5 吨), transfer 1 吨 to w2 on 2026-12-20
      { productId: 'p_ton', kind: '采购入库', qty: 2.5, date: '2025-05-01', wh: 'w1' },
      { productId: 'p_ton', kind: '调拨出库', qty: -1, date: '2026-12-20', wh: 'w1' },
      { productId: 'p_ton', kind: '调拨入库', qty: 1, date: '2026-12-20', wh: 'w2' },
      // OLD-1: opening balance in w2
      { productId: 'p_old', kind: '期初库存', qty: 3, date: '2026-10-01', wh: 'w2' },
    ],
    sales: [], purchases: [], customers: [], suppliers: [],
  };
}

test('agingRows & summarizeAgingYearBuckets: cross-bucket dedup, multi-unit separation, missing dates, transfer-in, zero/neg stock, penny conservation', () => {
  const { ctx } = makeDashVm({ db: makeRichSeedDb() });
  const rows = ctx.agingRows(null);
  const sum = ctx.summarizeAgingYearBuckets(rows, { scopedProducts: ctx.db.products, qtyOf: p => Number(p.stock || 0) });

  // Zero and negative stock excluded from aging rows & counted accurately
  assert.equal(sum.totalSku, 5);
  assert.equal(sum.zeroStockSku, 1);
  assert.equal(sum.negStockSku, 1);

  // Cross-bucket SKU (p_cross): in both 1y (4) and 2_3y (6)
  const cross = rows.find(r => r.p.id === 'p_cross');
  assert.deepEqual([...cross.yBuckets], [4, 0, 6, 0]);
  assert.equal(+(cross.yAmounts.reduce((a, b) => a + b, 0)).toFixed(2), cross.amount);
  assert.equal(sum.crossBucketSkuCount, 1);
  assert.equal(sum.bucketSkuSum, 5, 'p_cross counted in 1y and 2_3y; p_ton in 1_2y; p_old in 3y+; p_est in 1y; p_nodate unconfirmed');

  // Missing date SKU MUST NOT be dumped into 3年以上
  const nd = rows.find(r => r.p.id === 'p_nodate');
  assert.equal(nd.unconfirmedDate, true);
  assert.equal(nd.unconfirmedQty, 2);
  assert.equal(nd.unconfirmedAmount, 40);
  assert.deepEqual([...nd.yBuckets], [0, 0, 0, 0]);
  assert.equal(nd.age, null);
  assert.equal(nd.idle, null);
  assert.equal(nd.stale, false);
  assert.equal(nd.longIdle, false);
  assert.equal(sum.unconfirmedSku, 1);
  assert.equal(sum.unconfirmedQtyText, '2 件');
  assert.equal(sum.estimatedSku, 1);

  // Unit separation (never summing 4 件 + 2.5 吨 + 3 米 blindly!)
  assert.equal(sum.buckets[0].qtyText, '8 件', '1年内: p_cross 4 件 + p_est 4 件');
  assert.equal(sum.buckets[1].qtyText, '2.5 吨');
  assert.equal(sum.buckets[2].qtyText, '6 件');
  assert.equal(sum.buckets[3].qtyText, '3 米');
  assert.equal(sum.over1y.skuCount, 3, 'dedup over1y: p_cross, p_ton, p_old');
  assert.match(sum.over1y.qtyText, /2\.5 吨/);
  assert.match(sum.over1y.qtyText, /6 件/);
  assert.match(sum.over1y.qtyText, /等3种单位/);
  assert.match(sum.over1y.qtyTitle, /2\.5 吨/);
  assert.match(sum.over1y.qtyTitle, /6 件/);
  assert.match(sum.over1y.qtyTitle, /3 米/);

  // Penny conservation: sum(yBuckets amounts) + unconfirmedAmount === totalAmount
  const bucketAmtSum = +(sum.buckets.reduce((s, b) => s + b.amount, 0) + sum.unconfirmedAmount).toFixed(2);
  assert.equal(bucketAmtSum, sum.totalAmount);

  // All-wh view keeps transfer-out/in neutral (TON-1 stays in 1_2y, transferInUsed=false)
  const tonAll = rows.find(r => r.p.id === 'p_ton');
  assert.equal(tonAll.transferInUsed, false);
  assert.equal(tonAll.yBuckets[1], 2.5);

  // Single-wh view (w2) honestly flags transferInUsed on TON-1
  const w2Rows = ctx.agingRows(null, 'w2');
  const tonW2 = w2Rows.find(r => r.p.id === 'p_ton');
  assert.equal(tonW2.stock, 1);
  assert.equal(tonW2.transferInUsed, true);
  const w2Sum = ctx.summarizeAgingYearBuckets(w2Rows, { scopedProducts: ctx.db.products, qtyOf: p => ctx.whQty(p, 'w2') });
  assert.equal(w2Sum.transferInSku, 1);
  assert.equal(w2Sum.totalSku, 2, 'w2 has p_ton (1 吨) and p_old (3 米)');
});

test('3-theme parity (classic / tech / luxury): identical buckets, KPIs, alerts, eye mask, cost perm & dynamic controls', () => {
  const { ctx, view } = makeDashVm({ db: makeRichSeedDb() });
  const results = {};
  for (const theme of ['classic', 'tech', 'luxury']) {
    ctx.setDashTheme(theme);
    // Show money = false (default masked)
    ctx.LS.set('dashMoneyVisible:u_admin', false);
    ctx.pageDashboard();
    const maskedHtml = view.innerHTML;
    assert.ok(maskedHtml.includes('****'), `${theme} must mask amounts when showMoney=false`);
    assert.ok(!maskedHtml.includes('¥410.99'), `${theme} must not leak total amount when masked`);
    assert.ok(maskedHtml.includes('1年以上库龄'), `${theme} must render aging_over_1y KPI`);
    assert.ok(maskedHtml.includes('呆滞预警数'), `${theme} must render stale_alert KPI`);
    assert.ok(maskedHtml.includes('8 件'), `${theme} must show unit-separated 8 件 for 1年内`);
    assert.ok(maskedHtml.includes('2.5 吨'), `${theme} must show unit-separated 2.5 吨 for 1–2年`);
    assert.ok(maskedHtml.includes('6 件'), `${theme} must show unit-separated 6 件 for 2–3年`);
    assert.ok(maskedHtml.includes('3 米'), `${theme} must show unit-separated 3 米 for 3年以上`);
    assert.ok(maskedHtml.includes('缺失日期无法确认 1 SKU'), `${theme} must surface missing-date unconfirmed notice`);
    assert.ok(maskedHtml.includes('低库存 (3)'), `${theme} must show low stock tab count (p_cross, p_zero, p_neg)`);
    assert.ok(maskedHtml.includes('呆滞 (2)'), `${theme} must show stale tab count (p_ton & p_old)`);
    assert.ok(maskedHtml.includes('长期未耗 (1)'), `${theme} must show longIdle tab count (p_ton)`);
    assert.ok(maskedHtml.includes('预警阈值'), `${theme} must keep admin alert threshold button`);
    assert.ok(maskedHtml.includes('导出'), `${theme} must keep alert export button`);

    // Show money = true
    ctx.LS.set('dashMoneyVisible:u_admin', true);
    ctx.pageDashboard();
    const shownHtml = view.innerHTML;
    results[theme] = shownHtml;
    assert.ok(shownHtml.includes('¥310.99'), `${theme} must show exact over1y amount ¥310.99 (250 + 60 + 0.99)`);
    assert.ok(shownHtml.includes('¥410.99'), `${theme} must show exact total amount ¥410.99 (100 + 250 + 0.99 + 40 + 20)`);
  }

  // Dynamic controls preserved in tech/luxury
  assert.ok(results.tech.includes('id="dashLiveBtn"'));
  assert.ok(results.tech.includes('id="dashEcoBtn"'));
  assert.ok(results.luxury.includes('id="dashLiveBtn"'));
  assert.ok(results.luxury.includes('id="dashEcoBtn"'));

  // Warehouse filter in tech reconciles with w2 agingRows
  ctx.setDashTheme('tech');
  vm.runInContext("dashFilter.wh = 'w2'", ctx);
  ctx.pageDashboard();
  assert.ok(view.innerHTML.includes('含本仓调入估算 1 SKU'));
  assert.ok(view.innerHTML.includes('1 吨'));
  assert.ok(view.innerHTML.includes('3 米'));
  assert.ok(!view.innerHTML.includes('缺失日期无法确认'));
  vm.runInContext("dashFilter.wh = ''", ctx);

  // Category filter in luxury reconciles with 钢材
  ctx.setDashTheme('luxury');
  vm.runInContext("dashFilter.cat = '钢材'", ctx);
  ctx.pageDashboard();
  assert.ok(view.innerHTML.includes('在库去重 1 SKU'));
  assert.ok(view.innerHTML.includes('2.5 吨'));
  assert.ok(view.innerHTML.includes('¥250.00'));
  vm.runInContext("dashFilter.cat = ''", ctx);

  // No-cost user never sees monetary amounts even with showMoney=true
  ctx.ME = { id: 'u_nocost', role: 'user', perms: ['dashboard', 'inv.view'] };
  ctx.LS.set('dashMoneyVisible:u_nocost', true);
  ctx.setDashTheme('tech');
  ctx.pageDashboard();
  assert.ok(!view.innerHTML.includes('¥410.99'));
  assert.ok(!view.innerHTML.includes('¥310.99'));
  assert.ok(!view.innerHTML.includes('id="dashEyeBtn"'));
  assert.ok(view.innerHTML.includes('3 项'), 'no-cost user sees SKU count for over1y');
});

test('goAgingBucket & pageAging filter transfer + FIFO outbound/return accuracy', () => {
  const { ctx, view } = makeDashVm({ db: makeRichSeedDb() });
  // Add sales return on p_cross (+1 件 recent) and verify total stays consistent with FIFO buckets
  ctx.db.products.find(p => p.id === 'p_cross').stock = 11;
  ctx.db.stockLogs.push({ productId: 'p_cross', kind: '销售退货', qty: 1, date: '2026-12-28', wh: 'w1' });
  const rCross = ctx.agingRows(null).find(r => r.p.id === 'p_cross');
  assert.equal(rCross.stock, 11);
  assert.deepEqual([...rCross.yBuckets], [5, 0, 6, 0]);
  assert.equal(+(rCross.yAmounts[0] + rCross.yAmounts[2]).toFixed(2), rCross.amount);

  // Wire minimal pageAging dependencies & test goAgingBucket handler directly
  const agingState = { f: {} };
  let mountedOpts = null;
  let lastGo = '';
  ctx.getState = k => k === 'aging' ? agingState : { f: {} };
  ctx.catFilterOpts = () => ['五金', '钢材', '电气'];
  ctx.cats = () => ['五金', '钢材', '电气'];
  ctx.whOpts = () => '<option value="">全部仓库</option>';
  ctx.toolbar = () => '';
  ctx.mountList = (_id, opts) => { mountedOpts = opts; };
  ctx.money = n => `¥${Number(n || 0).toFixed(2)}`;
  ctx.go = p => { lastGo = p; };
  ctx.document.querySelector = s => {
    if (s === '#view' || s === '#invCard') return view;
    if (s === '#agStale' || s === '#agWh') return { onchange: null };
    return null;
  };
  ctx.$ = ctx.document.querySelector;
  vm.runInContext(extractBetween('function pageAging(', '\n/* ---------- 往来对账单'), ctx);
  const goAgingSrc = extractBetween('  goAgingBucket: key => {', '\n  invAlertConfigModal:');
  const goAgingFn = vm.runInContext(`({ ${goAgingSrc} }).goAgingBucket`, ctx);

  ctx.setDashTheme('tech');
  vm.runInContext("dashFilter.wh = 'w2'; dashFilter.cat = '电气';", ctx);
  goAgingFn('3y_plus');
  assert.equal(lastGo, 'inventory');
  assert.equal(ctx.ui.invTab, 'aging');
  assert.equal(ctx.ui.age.wh, 'w2');
  ctx.pageAging();
  assert.equal(agingState.f.yb, '3y_plus');
  assert.equal(agingState.f.cat, '电气');
  const filtered3y = mountedOpts.rows().filter(r => mountedOpts.filters.every(fl => !agingState.f[fl.key] || fl.test(r, agingState.f[fl.key])));
  assert.equal(filtered3y.length, 1);
  assert.equal(filtered3y[0].p.sku, 'OLD-1');

  // Test over_1y, unconfirmed, stale, idle, and '' (clears sticky filters)
  vm.runInContext("dashFilter.wh = ''; dashFilter.cat = '';", ctx);
  goAgingFn('over_1y');
  ctx.pageAging();
  assert.equal(agingState.f.yb, 'over_1y');
  assert.equal(mountedOpts.rows().filter(r => mountedOpts.filters[1].test(r, agingState.f.yb)).length, 3);

  goAgingFn('unconfirmed');
  ctx.pageAging();
  assert.equal(agingState.f.yb, 'unconfirmed');
  const uncRows = mountedOpts.rows().filter(r => mountedOpts.filters[1].test(r, agingState.f.yb));
  assert.deepEqual(uncRows.map(r => r.p.sku), ['ND-1']);

  goAgingFn('stale');
  ctx.pageAging();
  assert.equal(agingState.f.st, '1');
  assert.equal(agingState.f.yb, undefined);
  assert.equal(mountedOpts.rows().filter(r => mountedOpts.filters[0].test(r, agingState.f.st)).length, 2);

  goAgingFn('idle');
  ctx.pageAging();
  assert.equal(agingState.f.st, 'idle');
  assert.equal(mountedOpts.rows().filter(r => mountedOpts.filters[0].test(r, agingState.f.st)).length, 1);

  goAgingFn('');
  ctx.pageAging();
  assert.equal(agingState.f.st, undefined);
  assert.equal(agingState.f.yb, undefined);
  assert.equal(agingState.f.cat, undefined);
  assert.equal(mountedOpts.rows().length, 5);
});

test('compact inventory workspace (inventory_lite): HTTP/SQLite allows aging tab, blocks hidden modules, enforces warehouse scope', async t => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const CODE = 'XP-AGIN-LITE-2026';

  const mockSrv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const b = JSON.parse(raw || '{}');
      const payload = JSON.stringify({ installId: String(b.installId || '').toLowerCase(), feature: 'mod_inventory_lite', code: CODE, issuedAt: new Date().toISOString() });
      const sig = crypto.sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, feature: 'mod_inventory_lite', payload, sig }));
    });
  });
  await new Promise(r => mockSrv.listen(0, '127.0.0.1', r));
  t.after(() => mockSrv.close());
  const mockUrl = `http://127.0.0.1:${mockSrv.address().port}/redeem`;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-aging-lite-'));
  const port = 43800 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      TZ: 'Asia/Shanghai',
      XERP_NO_DEMO: '1',
      XERP_ADMIN_PASSWORD: 'TestPassword123!',
      XERP_FEATURE_PUBKEY: publicKey,
      XERP_REDEEM_URL: mockUrl,
      XERP_STATS_URL: '',
      XERP_FEEDBACK_URL: '',
      XERP_CLOUD_URL: '',
    },
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  const req = async (method, p, body, token = '') => {
    const r = await fetch(base + p, {
      method,
      headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };

  const admTok = (await req('POST', '/api/login', { username: 'admin', password: 'TestPassword123!' })).data.token;
  // Activate inventory_lite
  const red = await req('POST', '/api/settings/redeem', { code: CODE }, admTok);
  assert.equal(red.status, 200, JSON.stringify(red.data));
  assert.equal(red.data.workspaceProfile?.id, 'inventory_lite');

  // Hidden modules stay 403 blocked
  assert.equal((await req('GET', '/api/orders/sales', undefined, admTok)).status, 403);
  assert.equal((await req('POST', '/api/finance', {}, admTok)).status, 403);
  assert.equal((await req('GET', '/api/production-orders', undefined, admTok)).status, 403);

  // Create two warehouses and seed stock in each
  const w1 = (await req('POST', '/api/warehouses', { name: '一仓' }, admTok)).data;
  const w2 = (await req('POST', '/api/warehouses', { name: '二仓' }, admTok)).data;
  await req('POST', '/api/products', { sku: 'W1-OLD', name: '一仓老料', unit: '件', cost: 10, stock: 5, wh: w1.id, initAgeDate: '2023-01-01' }, admTok);
  await req('POST', '/api/products', { sku: 'W2-OLD', name: '二仓老料', unit: '吨', cost: 100, stock: 2, wh: w2.id, initAgeDate: '2022-01-01' }, admTok);

  // Create warehouse-scoped user bound only to w1 without inv.cost
  const roleRes = await req('POST', '/api/roles', { name: '一仓专员', perms: ['dashboard', 'inv.view', 'prod.view'] }, admTok);
  assert.equal(roleRes.status, 200, JSON.stringify(roleRes.data));
  const uW1Res = await req('POST', '/api/users', { username: 'u_w1', name: '一仓管', roleId: roleRes.data.id, password: 'Password123!' }, admTok);
  assert.equal(uW1Res.status, 200, JSON.stringify(uW1Res.data));
  const uW1 = uW1Res.data;
  assert.ok(uW1.id);
  const scRes = await req('PUT', '/api/settings/wh-scopes', {
    roles: {},
    users: { [uW1.id]: { mode: 'selected', whIds: [w1.id], defaultWh: w1.id } },
  }, admTok);
  assert.equal(scRes.status, 200, JSON.stringify(scRes.data));
  const w1Tok = (await req('POST', '/api/login', { username: 'u_w1', password: 'Password123!' })).data.token;
  const dW1 = await req('GET', '/api/data', undefined, w1Tok);
  assert.equal(dW1.status, 200);
  const w1Skus = dW1.data.data.products.filter(p => Number(p.stock || 0) > 0).map(p => p.sku);
  assert.ok(w1Skus.includes('W1-OLD'), 'w1 user must see W1-OLD');
  assert.ok(!w1Skus.includes('W2-OLD'), 'w1 user must not see positive stock from w2');
  assert.equal(dW1.data.data.products.find(p => p.sku === 'W1-OLD').cost, undefined, 'no-cost user must not receive cost');
  assert.ok(dW1.data.settings.workspaceProfile.active.invTabs.includes('aging'), 'inventory_lite must include aging tab');
});

test('Dot 12:07 P1: category/warehouse custom stale thresholds stay consistent across Dashboard, goAgingBucket, pageAging, and exportDashAlerts; manual override & reset work', () => {
  const seedDb = {
    settings: {
      company: '阈值对账测试',
      dashboardCards: ['stock_value', 'aging_over_1y', 'stale_alert', 'low_stock'],
      inventoryAlertConfig: {
        staleDays: 90,
        idleDays: 180,
        catStaleDays: { '五金': 30 },
        whStaleDays: { w1: 30 },
      },
    },
    warehouses: [
      { id: 'w1', name: '一号仓' },
      { id: 'w2', name: '二号仓' },
    ],
    products: [
      // 45 days idle, category 五金 (custom 30d), stock in w2 only (w2 has no wh override)
      { id: 'p_cat', sku: 'CAT-45', name: '五金45天件', unit: '件', category: '五金/紧固件', cost: 10, stock: 5, safety: 0, wh: { w1: 0, w2: 5 }, createdAt: '2026-11-15' },
      // 45 days idle, category 耗材 (no cat rule -> global 90d), stock in w1 (custom 30d) and w2 (global 90d)
      { id: 'p_wh', sku: 'WH-45', name: '耗材45天件', unit: '件', category: '耗材', cost: 20, stock: 6, safety: 0, wh: { w1: 3, w2: 3 }, createdAt: '2026-11-15' },
      // 10 days idle -> normal everywhere
      { id: 'p_fresh', sku: 'FR-10', name: '新鲜件', unit: '件', category: '五金/紧固件', cost: 5, stock: 4, safety: 0, wh: { w1: 2, w2: 2 }, createdAt: '2026-12-20' },
    ],
    stockLogs: [
      { productId: 'p_cat', kind: '采购入库', qty: 5, date: '2026-11-15', wh: 'w2' },
      { productId: 'p_wh', kind: '采购入库', qty: 3, date: '2026-11-15', wh: 'w1' },
      { productId: 'p_wh', kind: '采购入库', qty: 3, date: '2026-11-15', wh: 'w2' },
      { productId: 'p_fresh', kind: '采购入库', qty: 2, date: '2026-12-20', wh: 'w1' },
      { productId: 'p_fresh', kind: '采购入库', qty: 2, date: '2026-12-20', wh: 'w2' },
    ],
    sales: [], purchases: [], customers: [], suppliers: [],
  };
  const { ctx, view } = makeDashVm({ db: seedDb, today: '2026-12-30' });
  const agingState = { f: {} };
  let mountedOpts = null;
  let lastExport = null;
  const controls = { agStale: { onchange: null }, agStaleReset: { onclick: null }, agWh: { onchange: null } };
  ctx.getState = k => k === 'aging' ? agingState : { f: {} };
  ctx.catFilterOpts = () => ['五金', '耗材'];
  ctx.cats = () => ['五金', '耗材'];
  ctx.whOpts = () => '<option value="">全部仓库</option>';
  ctx.toolbar = () => '';
  ctx.mountList = (_id, opts) => { mountedOpts = opts; };
  ctx.money = n => `¥${Number(n || 0).toFixed(2)}`;
  ctx.go = () => {};
  ctx.exportCSV = (name, headers, rows) => { lastExport = { name, headers, rows }; };
  ctx.document.querySelector = s => {
    if (s === '#view' || s === '#invCard') return view;
    if (s === '#agStale') return controls.agStale;
    if (s === '#agStaleReset') return controls.agStaleReset;
    if (s === '#agWh') return controls.agWh;
    return null;
  };
  ctx.$ = ctx.document.querySelector;
  vm.runInContext(extractBetween('function pageAging(', '\n/* ---------- 往来对账单'), ctx);
  const goAgingSrc = extractBetween('  goAgingBucket: key => {', '\n  invAlertConfigModal:');
  const exportSrc = extractBetween('  exportDashAlerts: () => {', '\n  toggleProdCatTree:');
  const acts = vm.runInContext(`({ ${goAgingSrc}\n  ${exportSrc} })`, ctx);

  // Simulate stale pre-existing ui.age.stale from old sessions -> must NOT override rules
  ctx.ui.age = { stale: 90, wh: '' };

  // 1) All-warehouse view (category rule: 五金=30d, global=90d) across 3 themes
  for (const theme of ['classic', 'tech', 'luxury']) {
    ctx.setDashTheme(theme);
    ctx.ui.dashAlertTab = 'stale';
    vm.runInContext("dashFilter.wh = ''; dashFilter.cat = '';", ctx);
    ctx.pageDashboard();
    assert.ok(view.innerHTML.includes('呆滞 (1)'), `${theme} all-wh dashboard must count CAT-45 as stale (1)`);

    acts.goAgingBucket('stale');
    assert.equal(ctx.ui.age.manualStale, null);
    assert.equal(ctx.ui.age.stale, undefined);
    ctx.pageAging();
    const catRow = mountedOpts.rows().find(r => r.p.sku === 'CAT-45');
    const whRow = mountedOpts.rows().find(r => r.p.sku === 'WH-45');
    assert.equal(catRow.effStale, 30, `${theme} pageAging CAT-45 effStale must be 30`);
    assert.equal(catRow.stale, true, `${theme} pageAging CAT-45 must stay stale`);
    assert.equal(whRow.effStale, 90, `${theme} pageAging WH-45 all-wh effStale must be 90`);
    assert.equal(whRow.stale, false, `${theme} pageAging WH-45 all-wh must stay normal`);
    const staleFiltered = mountedOpts.rows().filter(r => mountedOpts.filters[0].test(r, agingState.f.st));
    assert.deepEqual(staleFiltered.map(r => r.p.sku), ['CAT-45']);
    assert.ok(view.innerHTML.includes('按分类/仓库规则生效'), `${theme} must show rule-active hint`);
    const statusHtml = mountedOpts.columns.find(c => c.t === '状态').r(catRow);
    assert.ok(statusHtml.includes('呆滞 45 天') && statusHtml.includes('规则阈值 30 天'));
    // Export parity
    acts.exportDashAlerts();
    assert.deepEqual(lastExport.rows.map(r => r[0]), ['CAT-45']);
    assert.equal(lastExport.headers.at(-1), '生效呆滞阈值(天)');
    assert.equal(lastExport.rows[0].at(-1), 30);
    const agExpCol = mountedOpts.exp.cols.find(c => c[0] === '生效呆滞阈值（天）');
    assert.ok(agExpCol);
    assert.equal(agExpCol[1](catRow), 30);
  }

  // 2) Single-warehouse view (w1=30d, w2=90d) on tech/luxury
  for (const theme of ['tech', 'luxury']) {
    ctx.setDashTheme(theme);
    ctx.ui.dashAlertTab = 'stale';
    vm.runInContext("dashFilter.wh = 'w1'; dashFilter.cat = '';", ctx);
    ctx.pageDashboard();
    assert.ok(view.innerHTML.includes('呆滞 (1)'), `${theme} w1 dashboard must flag WH-45 as stale`);
    acts.goAgingBucket('stale');
    ctx.pageAging();
    const whRowW1 = mountedOpts.rows().find(r => r.p.sku === 'WH-45');
    assert.equal(whRowW1.effStale, 30);
    assert.equal(whRowW1.stale, true);
    assert.deepEqual(mountedOpts.rows().filter(r => mountedOpts.filters[0].test(r, agingState.f.st)).map(r => r.p.sku), ['WH-45']);
    acts.exportDashAlerts();
    assert.deepEqual(lastExport.rows.map(r => r[0]), ['WH-45']);
    assert.equal(lastExport.rows[0].at(-1), 30);

    // w2 uses global 90d -> WH-45 is normal (only CAT-45 is stale due to category rule 30d)
    vm.runInContext("dashFilter.wh = 'w2'; dashFilter.cat = '';", ctx);
    ctx.pageDashboard();
    assert.ok(view.innerHTML.includes('呆滞 (1)'), `${theme} w2 dashboard must only flag CAT-45`);
    acts.goAgingBucket('stale');
    ctx.pageAging();
    assert.equal(mountedOpts.rows().find(r => r.p.sku === 'WH-45').effStale, 90);
    assert.equal(mountedOpts.rows().find(r => r.p.sku === 'WH-45').stale, false);
    assert.equal(mountedOpts.rows().find(r => r.p.sku === 'CAT-45').effStale, 30);
    assert.equal(mountedOpts.rows().find(r => r.p.sku === 'CAT-45').stale, true);
  }

  // 3) Manual override (#agStale = 60) -> flips 45d items to normal; reset button & empty input & dashboard jump restore rules
  vm.runInContext("dashFilter.wh = ''; dashFilter.cat = '';", ctx);
  acts.goAgingBucket('stale');
  ctx.render = () => ctx.pageAging();
  ctx.pageAging();
  controls.agStale.onchange({ target: { value: '60' } });
  assert.equal(ctx.ui.age.manualStale, 60);
  assert.equal(mountedOpts.rows().find(r => r.p.sku === 'CAT-45').effStale, 60);
  assert.equal(mountedOpts.rows().find(r => r.p.sku === 'CAT-45').stale, false);
  assert.ok(view.innerHTML.includes('id="agStaleReset"'));
  assert.ok(view.innerHTML.includes('当前按手动阈值 60 天覆盖'));

  controls.agStaleReset.onclick();
  assert.equal(ctx.ui.age.manualStale, null);
  assert.equal(mountedOpts.rows().find(r => r.p.sku === 'CAT-45').effStale, 30);
  assert.equal(mountedOpts.rows().find(r => r.p.sku === 'CAT-45').stale, true);

  controls.agStale.onchange({ target: { value: '75' } });
  assert.equal(ctx.ui.age.manualStale, 75);
  controls.agStale.onchange({ target: { value: '' } });
  assert.equal(ctx.ui.age.manualStale, null);
  assert.equal(mountedOpts.rows().find(r => r.p.sku === 'CAT-45').stale, true);

  // Dashboard jump clears manual override too
  controls.agStale.onchange({ target: { value: '120' } });
  assert.equal(ctx.ui.age.manualStale, 120);
  acts.goAgingBucket('stale');
  assert.equal(ctx.ui.age.manualStale, null);
  ctx.pageAging();
  assert.equal(mountedOpts.rows().find(r => r.p.sku === 'CAT-45').effStale, 30);
});

test('Average age weights partially-dated rows by datedQty and surfaces per-unit breakdown', () => {
  const seedDb = {
    settings: { company: '平均库龄验证', inventoryAlertConfig: { staleDays: 90, idleDays: 180, catStaleDays: {}, whStaleDays: {} } },
    warehouses: [{ id: 'w1', name: '主仓' }],
    products: [
      // 10 件 dated 100d ago + 90 件 unconfirmed-date (total stock 100, datedQty 10)
      { id: 'p_part', sku: 'PART-1', name: '部分缺日期件', unit: '件', cost: 10, stock: 100, safety: 0, wh: { w1: 100 }, createdAt: '' },
      // 10 吨 dated 200d ago (total stock 10, datedQty 10)
      { id: 'p_full', sku: 'FULL-1', name: '完整日期钢', unit: '吨', cost: 100, stock: 10, safety: 0, wh: { w1: 10 }, createdAt: '2026-06-13' },
    ],
    stockLogs: [
      { productId: 'p_part', kind: '采购入库', qty: 10, date: '2026-09-21', wh: 'w1' }, // 100 days before 2026-12-30
      { productId: 'p_full', kind: '采购入库', qty: 10, date: '2026-06-13', wh: 'w1' }, // 200 days before 2026-12-30
    ],
    sales: [], purchases: [], customers: [], suppliers: [],
  };
  const { ctx, view } = makeDashVm({ db: seedDb, today: '2026-12-30' });
  const rows = ctx.agingRows(null);
  const part = rows.find(r => r.p.sku === 'PART-1');
  const full = rows.find(r => r.p.sku === 'FULL-1');
  assert.equal(part.datedQty, 10);
  assert.equal(part.unconfirmedQty, 90);
  assert.equal(part.age, 100);
  assert.equal(full.datedQty, 10);
  assert.equal(full.age, 200);

  ctx.getState = () => ({ f: {} });
  ctx.catFilterOpts = () => [];
  ctx.cats = () => [];
  ctx.whOpts = () => '';
  ctx.toolbar = () => '';
  ctx.mountList = () => {};
  ctx.money = n => `¥${Number(n || 0).toFixed(2)}`;
  ctx.document.querySelector = s => (s === '#view' || s === '#invCard') ? view : { onchange: null };
  ctx.$ = ctx.document.querySelector;
  vm.runInContext(extractBetween('function pageAging(', '\n/* ---------- 往来对账单'), ctx);
  ctx.pageAging();

  // Exact weighted average using datedQty: (100*10 + 200*10) / (10+10) = 150 天 (NOT 109 天)
  assert.ok(view.innerHTML.includes('<b>150 天</b>'), `expected 150 天 headline, got: ${view.innerHTML}`);
  assert.ok(view.innerHTML.includes('分单位：件 100天 · 吨 200天'), 'must show per-unit average age breakdown');
  assert.ok(view.innerHTML.includes('总计按原数加权估算'), 'must disclose raw-qty weighted estimation');
  assert.ok(view.innerHTML.includes('已剔除日期缺失量'), 'must note exclusion of undated qty');
});

test('Dot 12:36 P2: aging status column renders side-by-side badges for missing-date, stale, longIdle without hiding or mislabeling normal', () => {
  const seedDb = {
    settings: {
      company: '状态并列展示测试',
      inventoryAlertConfig: { staleDays: 90, idleDays: 60, catStaleDays: {}, whStaleDays: {} },
    },
    warehouses: [{ id: 'w1', name: '主仓' }],
    products: [
      // Partially dated (unconfirmedDate=true) AND 100d idle (stale=true & longIdle=true)
      { id: 'p_both', sku: 'BOTH-1', name: '缺日期兼呆滞长期未耗', unit: '件', cost: 10, stock: 10, safety: 0, wh: { w1: 10 }, createdAt: '' },
      // Fully dated, 70d idle: idleDays(60) <= 70 < staleDays(90) -> longIdle=true, stale=false!
      { id: 'p_long_only', sku: 'LONG-1', name: '仅长期未耗', unit: '件', cost: 10, stock: 5, safety: 0, wh: { w1: 5 }, createdAt: '2026-10-21' },
      // Purely unconfirmed (no date anywhere) -> unconfirmedDate=true, stale=false, longIdle=false
      { id: 'p_unc_only', sku: 'UNC-1', name: '纯日期缺失', unit: '件', cost: 10, stock: 3, safety: 0, wh: { w1: 3 }, createdAt: '' },
      // Fresh item -> none -> 正常
      { id: 'p_norm', sku: 'NORM-1', name: '正常件', unit: '件', cost: 10, stock: 2, safety: 0, wh: { w1: 2 }, createdAt: '2026-12-25' },
    ],
    stockLogs: [
      { productId: 'p_both', kind: '采购入库', qty: 4, date: '2026-09-21', wh: 'w1' }, // 100d before 2026-12-30; remaining 6 undated
      { productId: 'p_long_only', kind: '采购入库', qty: 5, date: '2026-10-21', wh: 'w1' }, // 70d before 2026-12-30
      { productId: 'p_norm', kind: '采购入库', qty: 2, date: '2026-12-25', wh: 'w1' }, // 5d before 2026-12-30
    ],
    sales: [], purchases: [], customers: [], suppliers: [],
  };
  const { ctx, view } = makeDashVm({ db: seedDb, today: '2026-12-30' });
  let mountedOpts = null;
  ctx.getState = () => ({ f: {} });
  ctx.catFilterOpts = () => [];
  ctx.cats = () => [];
  ctx.whOpts = () => '';
  ctx.toolbar = () => '';
  ctx.mountList = (_id, opts) => { mountedOpts = opts; };
  ctx.money = n => `¥${Number(n || 0).toFixed(2)}`;
  ctx.document.querySelector = s => (s === '#view' || s === '#invCard') ? view : { onchange: null };
  ctx.$ = ctx.document.querySelector;
  vm.runInContext(extractBetween('function pageAging(', '\n/* ---------- 往来对账单'), ctx);
  ctx.pageAging();

  const statusCol = mountedOpts.columns.find(c => c.t === '状态');
  const bySku = sku => mountedOpts.rows().find(r => r.p.sku === sku);

  const bothHtml = statusCol.r(bySku('BOTH-1'));
  assert.ok(bothHtml.includes('日期缺失'), 'BOTH-1 must show 日期缺失');
  assert.ok(bothHtml.includes('呆滞 100 天'), 'BOTH-1 must show 呆滞 100 天 alongside 日期缺失');
  assert.ok(bothHtml.includes('长期未耗'), 'BOTH-1 must show 长期未耗 alongside 日期缺失');
  assert.ok(!bothHtml.includes('正常'), 'BOTH-1 must not show 正常');

  const longHtml = statusCol.r(bySku('LONG-1'));
  assert.ok(longHtml.includes('长期未耗'), 'LONG-1 must show 长期未耗 even when stale=false');
  assert.ok(!longHtml.includes('呆滞 '), 'LONG-1 must not show 呆滞 when idle < effStale');
  assert.ok(!longHtml.includes('正常'), 'LONG-1 must NOT be mislabeled 正常');

  const uncHtml = statusCol.r(bySku('UNC-1'));
  assert.ok(uncHtml.includes('日期缺失'), 'UNC-1 must show 日期缺失');
  assert.ok(!uncHtml.includes('呆滞 ') && !uncHtml.includes('长期未耗') && !uncHtml.includes('正常'));

  const normHtml = statusCol.r(bySku('NORM-1'));
  assert.ok(normHtml.includes('正常'), 'NORM-1 must show 正常');
  assert.ok(!normHtml.includes('日期缺失') && !normHtml.includes('呆滞 ') && !normHtml.includes('长期未耗'));

  // Confirm filters stay exact and unchanged
  assert.deepEqual(mountedOpts.rows().filter(r => mountedOpts.filters[0].test(r, '1')).map(r => r.p.sku), ['BOTH-1']);
  assert.deepEqual(mountedOpts.rows().filter(r => mountedOpts.filters[0].test(r, 'idle')).map(r => r.p.sku).sort(), ['BOTH-1', 'LONG-1']);
  assert.deepEqual(mountedOpts.rows().filter(r => mountedOpts.filters[1].test(r, 'unconfirmed')).map(r => r.p.sku).sort(), ['BOTH-1', 'UNC-1']);
});
