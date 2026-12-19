import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const HTML = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');

function extractFn(name) {
  const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const m = re.exec(HTML);
  assert.ok(m, `Missing function ${name}`);
  let i = HTML.indexOf('{', m.index), depth = 0, inS = false, inD = false, inT = false, inLC = false, inBC = false, esc = false;
  for (; i < HTML.length; i++) {
    const ch = HTML[i], nx = HTML[i + 1];
    if (inLC) { if (ch === '\n') inLC = false; continue; }
    if (inBC) { if (ch === '*' && nx === '/') { inBC = false; i++; } continue; }
    if (esc) { esc = false; continue; }
    if (inS || inD || inT) {
      if (ch === '\\') { esc = true; continue; }
      if (inS && ch === "'") inS = false;
      else if (inD && ch === '"') inD = false;
      else if (inT && ch === '`') inT = false;
      continue;
    }
    if (ch === '/' && nx === '/') { inLC = true; i++; continue; }
    if (ch === '/' && nx === '*') { inBC = true; i++; continue; }
    if (ch === "'") { inS = true; continue; }
    if (ch === '"') { inD = true; continue; }
    if (ch === '`') { inT = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return HTML.slice(m.index, i + 1); }
  }
  throw new Error(`Unclosed function ${name}`);
}

function makeDashVm() {
  const store = new Map();
  const view = { innerHTML: '' };
  const charted = [];
  const src = `const DASH_MASK = '****';\n` + [
    'dashMoneyKey', 'dashMoneyVisible', 'toggleDashMoneyVisible', 'validSales', 'pageDashboard', 'catStats',
  ].map(extractFn).join('\n');

  const ctx = {
    ME: { id: 'u_admin', role: 'admin', perms: ['dashboard', 'sales', 'purchase', 'finance', 'inv.view', 'inv.cost', 'prod.view', 'reports.all'] },
    LS: {
      get: (k, d) => store.has(k) ? store.get(k) : d,
      set: (k, v) => store.set(k, v),
    },
    db: {
      settings: { user: '老板' },
      products: [{ id: 'p1', name: '热销品A', category: '工具', stock: 20, safety: 30, cost: 50, price: 100 }],
      sales: [
        { id: 's1', no: 'XS-001', date: '2026-12-15', status: '待发货', items: [{ productId: 'p1', qty: 10, price: 100, cost: 50 }], received: 200 },
      ],
      purchases: [{ id: 'po1', no: 'CG-001', date: '2026-12-10', status: '已审核', items: [{ productId: 'p1', qty: 5, price: 50 }] }],
    },
    $: sel => sel === '#view' ? view : null,
    isAdmin: () => ctx.ME.role === 'admin',
    can: k => (ctx.ME.perms || []).includes(k),
    canCost: () => ctx.isAdmin() || (ctx.ME.perms || []).includes('inv.cost'),
    currencyMoney: () => n => `¥${Number(n || 0).toFixed(2)}`,
    globalSalesMoneyK: n => `¥${Number(n || 0).toFixed(2)}`,
    globalCnyMoneyK: n => `¥${Number(n || 0).toFixed(2)}`,
    salesCurrency: () => 'CNY',
    salesCost: n => n,
    lastMonths: n => n === 2 ? ['2026-11', '2026-12'] : ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'],
    monthKey: d => String(d || '').slice(0, 7),
    mLabel: m => +m.slice(5) + '月',
    sum: (arr, fn) => (arr || []).reduce((s, x) => s + (+fn(x) || 0), 0),
    orderTotal: o => (o.items || []).reduce((s, i) => s + i.qty * i.price, 0),
    orderCost: o => (o.items || []).reduce((s, i) => s + i.qty * (i.cost || 0), 0),
    unpaidOf: (_, o) => Math.max(0, ctx.orderTotal(o) - (o.received || 0)),
    lowStock: () => ctx.db.products.filter(p => p.stock < p.safety),
    daysBetween: () => 3,
    today: () => '2026-12-18',
    kpi: (t, v, _ic, _c, sub = '') => `<div class="kpi" data-title="${t}"><b>${v}</b>${sub}</div>`,
    trendHtml: (c, p) => `<div class="trend">cur=${c},prev=${p}</div>`,
    ic: n => `[ic:${n}]`,
    esc: s => String(s ?? ''),
    num: n => String(n),
    byId: (arr, id) => (arr || []).find(x => x.id === id),
    topCatOf: c => c || '未分类',
    stockStatus: () => ['偏低', 'orange'],
    badge: l => `[${l}]`,
    partyName: () => '客户甲',
    orderDisplayStatus: (_, o) => o.status,
    emptySvg: '',
    yMoney: {},
    PALETTE: ['#6366f1'],
    chart: (id, cfg) => charted.push({ id, cfg }),
    render: () => { charted.length = 0; ctx.pageDashboard(); },
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  return { ctx, view, charted, store };
}

test('#83 Dashboard eye toggle: default masked, toggle shows real amounts, per-account preference isolated', () => {
  const { ctx, view, charted, store } = makeDashVm();

  // 1. Default state: masked (****), c1 trend chart not drawn, eye button says 显示金额
  assert.equal(ctx.dashMoneyVisible(), false);
  ctx.render();
  assert.ok(view.innerHTML.includes('id="dashEyeBtn"'));
  assert.ok(view.innerHTML.includes('显示金额'));
  assert.ok(view.innerHTML.includes('<div class="grid g4 mb">'));
  assert.ok(view.innerHTML.includes('data-title="本月销售额"><b>****</b>'));
  assert.ok(view.innerHTML.includes('data-title="本月毛利"><b>****</b>'));
  assert.ok(view.innerHTML.includes('data-title="应收账款"><b>****</b>'));
  assert.ok(view.innerHTML.includes('data-title="库存总值"><b>****</b>'));
  assert.equal(view.innerHTML.includes('¥1000.00'), false, 'Real sales amount must not leak when masked');
  assert.equal(view.innerHTML.includes('¥500.00'), false, 'Real profit must not leak when masked');
  assert.equal(charted.some(c => c.id === 'c1'), false, 'Trend chart c1 must not render when masked');
  assert.equal(charted.some(c => c.id === 'c2'), false, 'Category pie chart c2 must not render when masked (M01)');

  // 2. Toggle ON -> real amounts shown, c1 chart drawn with profit line, persisted per account
  assert.equal(ctx.toggleDashMoneyVisible(), true);
  assert.equal(store.get('dashMoneyVisible:u_admin'), true);
  assert.ok(view.innerHTML.includes('隐藏金额'));
  assert.ok(view.innerHTML.includes('data-title="本月销售额"><b>¥1000.00</b>'));
  assert.ok(view.innerHTML.includes('data-title="本月毛利"><b>¥500.00</b>'));
  assert.ok(view.innerHTML.includes('data-title="应收账款"><b>¥800.00</b>'));
  assert.ok(view.innerHTML.includes('data-title="库存总值"><b>¥1000.00</b>'));
  const c1 = charted.find(c => c.id === 'c1');
  assert.ok(c1 && c1.cfg.data.datasets.some(d => d.label === '毛利'), 'c1 must render with profit line when visible');

  // 3. Switch account -> new account defaults to masked (false), isolated from admin
  ctx.ME = { id: 'u_other', role: 'user', perms: ['dashboard', 'sales', 'inv.cost', 'inv.view'] };
  assert.equal(ctx.dashMoneyVisible(), false);
  ctx.render();
  assert.ok(view.innerHTML.includes('data-title="本月毛利"><b>****</b>'));

  // 4. Switch back to admin -> still remembers true
  ctx.ME = { id: 'u_admin', role: 'admin', perms: ['dashboard', 'sales', 'finance', 'inv.view', 'inv.cost'] };
  assert.equal(ctx.dashMoneyVisible(), true);
  assert.equal(ctx.toggleDashMoneyVisible(), false);
  assert.equal(store.get('dashMoneyVisible:u_admin'), false);
});

test('#83 Dashboard permission-linked whole-card hiding: unauthorized cards omitted & grid adapts', () => {
  const { ctx, view } = makeDashVm();

  // 1. Dashboard-only user (no sales/finance/inv.view/prod.view/reports.all): 0 KPI cards, no eye button, no stock warning
  ctx.ME = { id: 'u_dash_only', role: 'user', perms: ['dashboard'] };
  ctx.render();
  assert.equal(view.innerHTML.includes('data-title="本月销售额"'), false);
  assert.equal(view.innerHTML.includes('data-title="本月毛利"'), false);
  assert.equal(view.innerHTML.includes('data-title="应收账款"'), false);
  assert.equal(view.innerHTML.includes('data-title="库存总值"'), false);
  assert.equal(view.innerHTML.includes('data-title="库存总量"'), false);
  assert.equal(view.innerHTML.includes('id="dashEyeBtn"'), false);
  assert.equal(view.innerHTML.includes('<h3>库存预警</h3>'), false);
  assert.equal(view.innerHTML.includes('<h3>品类销售占比</h3>'), false, 'No-sales user must not see category sales pie (M02)');
  assert.equal(view.innerHTML.includes('<h3>最近销售订单</h3>'), false, 'No-sales user must not see recent sales table (M02)');

  // 2. Sales-only without inv.cost & without inv.view/prod.view: 3 cards (grid g3), no inventory card
  ctx.ME = { id: 'u_sales', role: 'user', perms: ['dashboard', 'sales'] };
  ctx.render();
  assert.ok(view.innerHTML.includes('<div class="grid g3 mb">'));
  assert.ok(view.innerHTML.includes('data-title="本月销售额"><b>****</b>'));
  assert.ok(view.innerHTML.includes('data-title="本月销售单"><b>1 单</b>'));
  assert.ok(view.innerHTML.includes('data-title="应收账款"><b>****</b>'));
  assert.equal(view.innerHTML.includes('data-title="库存总值"'), false);
  assert.equal(view.innerHTML.includes('data-title="库存总量"'), false);
  assert.ok(view.innerHTML.includes('id="dashEyeBtn"'));

  // 3. Inventory-only without inv.cost: 1 non-sensitive card (grid g1), no eye button
  ctx.ME = { id: 'u_inv', role: 'user', perms: ['dashboard', 'inv.view'] };
  ctx.render();
  assert.ok(view.innerHTML.includes('<div class="grid g1 mb">'));
  assert.ok(view.innerHTML.includes('data-title="库存总量"><b>20 件</b>'));
  assert.equal(view.innerHTML.includes('data-title="本月销售额"'), false);
  assert.equal(view.innerHTML.includes('data-title="应收账款"'), false);
  assert.equal(view.innerHTML.includes('id="dashEyeBtn"'), false);

  // 4. Finance-only: 1 sensitive card (应收账款, grid g1) with eye button
  ctx.ME = { id: 'u_fin', role: 'user', perms: ['dashboard', 'finance'] };
  ctx.render();
  assert.ok(view.innerHTML.includes('<div class="grid g1 mb">'));
  assert.ok(view.innerHTML.includes('data-title="应收账款"><b>****</b>'));
  assert.equal(view.innerHTML.includes('data-title="本月销售额"'), false);
  assert.equal(view.innerHTML.includes('data-title="库存总量"'), false);
  assert.ok(view.innerHTML.includes('id="dashEyeBtn"'));
});
