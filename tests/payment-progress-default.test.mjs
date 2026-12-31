import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const html = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

function extractFunc(name) {
  const start = html.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `function ${name} not found`);
  let depth = 0, inStr = false, quote = '', esc = false, i = start;
  while (i < html.length && html[i] !== '{') i++;
  for (; i < html.length; i++) {
    const ch = html[i];
    if (esc) { esc = false; continue; }
    if (inStr) {
      if (ch === '\\') esc = true;
      else if (ch === quote) inStr = false;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = true; quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return html.slice(start, i + 1);
    }
  }
  throw new Error(`unclosed function ${name}`);
}

function makeHarness(savedCols = {}) {
  const lsStore = { ...savedCols };
  const ordStart = html.indexOf('const ORD = {');
  const ordEnd = html.indexOf('};', ordStart) + 2;
  const ordSrc = html.slice(ordStart, ordEnd);
  const fns = ['listColId', 'tagListCols', 'resolveListColHidden', 'resolveListCols', 'listColSemanticKey']
    .map(extractFunc).join('\n');
  const pageOrdersSrc = extractFunc('pageOrders');
  const mounted = {};
  const ctx = {
    Math, Number, String, Array, Object, Set, Map, JSON,
    LS: { get: (k, d) => (k in lsStore ? lsStore[k] : d), set: (k, v) => { if (v === null) delete lsStore[k]; else lsStore[k] = v; } },
    listColKey: k => `cols:${k}`,
    getListColCfg: k => (lsStore[`cols:${k}`] ?? null),
    ui: { tab: {} },
    ME: { role: 'admin', perms: ['*'] },
    can: () => true,
    canCost: () => true,
    canSalePrice: () => true,
    isAdmin: () => true,
    canGp: () => false,
    db: { sales: [], purchases: [], salesReturns: [], purchaseReturns: [], customers: [], suppliers: [], settings: {} },
    currencyMoney: () => v => `¥${(+v || 0).toFixed(2)}`,
    currencyMoneyK: () => v => `¥${(+v || 0).toFixed(2)}`,
    tabs: () => '',
    monthKey: d => String(d || '').slice(0, 7),
    today: () => '2026-12-31',
    whs: () => [],
    orderApproveOn: () => false,
    partyPool: () => [],
    pageHead: () => '',
    pagePays: () => '',
    uxQuotesPage: () => '',
    uxOrderFilters: () => [],
    orderTotal: o => +o.total || 0,
    unpaidOf: (k, o) => {
      const C = ctx.ORD[k];
      return Math.max(0, (+o.total || 0) - (+o[C.paidKey] || 0));
    },
    partyName: () => 'Test Party',
    byId: () => null,
    prodOf: () => ({ name: 'P', sku: 'S' }),
    poBatchOf: () => null,
    poArrivalStats: () => null,
    poShipModeText: () => '',
    orderDisplayStatus: (k, o) => o.status,
    orderOps: () => '<button>查看</button>',
    orderCost: () => 0,
    orderGp: () => 0,
    orderGpRate: () => 0,
    esc: s => String(s ?? ''),
    ic: () => '',
    kpi: () => '',
    badge: s => `<span>${s}</span>`,
    toolbar: () => '',
    monthOf: () => '2026-12',
    sum: (arr, fn) => arr.reduce((a, x) => a + (+fn(x) || 0), 0),
    pageTitle: () => '',
    uxOrderBatchActions: () => [],
    $: () => ({ innerHTML: '' }),
    $$: () => [],
    mountList: (key, cfg) => { mounted[key] = cfg; },
    activeWp: () => null,
    wpAllowsPage: () => true,
    _lsStore: lsStore,
    mounted,
  };
  vm.createContext(ctx);
  vm.runInContext(`${ordSrc}\n${fns}\n${pageOrdersSrc}`, ctx);
  return ctx;
}

test('payment progress column has no defaultHidden in pageOrders source', () => {
  const pageOrdersSrc = extractFunc('pageOrders');
  const lines = pageOrdersSrc.split('\n');
  const progLine = lines.find(l => l.includes("C.payWord + '进度'"));
  assert.ok(progLine, 'progress column line exists');
  assert.equal(/defaultHidden\s*:\s*true/.test(progLine), false, 'defaultHidden:true must be removed');
});

test('sales, purchase, salesReturn, and purchaseReturn show progress, unpaid, and ops by default', () => {
  const cases = [
    ['sales', 'sales', '收款进度'],
    ['purchase', 'purchase', '付款进度'],
    ['sales', 'salesReturn', '退款进度'],
    ['purchase', 'purchaseReturn', '退款进度'],
  ];
  for (const [base, tab, expectedTitle] of cases) {
    const ctx = makeHarness();
    ctx.ui['ordTab_' + base] = tab;
    ctx.pageOrders(base);
    const cfg = ctx.mounted[tab];
    assert.ok(cfg, `mounted config exists for ${tab}`);
    const vis = ctx.resolveListCols(tab, cfg.columns);
    const titles = vis.map(c => c.t);
    assert.ok(titles.includes(expectedTitle), `${tab} should show ${expectedTitle} by default`);
    assert.ok(titles.includes('未结金额'), `${tab} should show 未结金额 by default`);
    assert.ok(titles.includes('操作'), `${tab} should show 操作 by default`);
    assert.equal(titles[titles.length - 1], '操作', `${tab} 操作 column stays pinned last`);
  }
});

test('explicit saved column preferences are preserved (hidden & shown)', () => {
  const ctxHidden = makeHarness({ 'cols:sales': { order: ['单号', '客户', '收款进度', '未结金额', '操作'], hidden: ['收款进度'], known: ['单号', '客户', '收款进度', '未结金额', '操作'] } });
  ctxHidden.pageOrders('sales');
  const visHidden = ctxHidden.resolveListCols('sales', ctxHidden.mounted.sales.columns).map(c => c.t);
  assert.equal(visHidden.includes('收款进度'), false, 'explicit hide preference must be preserved');
  assert.ok(visHidden.includes('未结金额'));
  assert.ok(visHidden.includes('操作'));

  const ctxShown = makeHarness({ 'cols:sales': { order: ['单号', '客户', '收款进度', '未结金额', '操作'], hidden: ['备注'], known: ['单号', '客户', '收款进度', '备注', '未结金额', '操作'] } });
  ctxShown.pageOrders('sales');
  const visShown = ctxShown.resolveListCols('sales', ctxShown.mounted.sales.columns).map(c => c.t);
  assert.ok(visShown.includes('收款进度'), 'explicit show preference must be preserved');

  // Reset restores default visibility
  ctxHidden.LS.set('cols:sales', null);
  const visReset = ctxHidden.resolveListCols('sales', ctxHidden.mounted.sales.columns).map(c => c.t);
  assert.ok(visReset.includes('收款进度'), 'resetting column prefs restores default visible progress');
});

test('progress cell renders 0%, partial, 100%, overpaid clamped bar, voided, refund, and masked states', () => {
  const ctx = makeHarness();
  ctx.pageOrders('sales');
  const sCol = ctx.mounted.sales.columns.find(c => c.t === '收款进度');
  assert.ok(sCol);

  assert.equal(sCol.r({ status: '待发货', total: 100, received: 0 }), '<div class="prog"><div class="bar"><i style="width:0%"></i></div><small>0%</small></div>');
  assert.equal(sCol.r({ status: '已发货', total: 100, received: 40 }), '<div class="prog"><div class="bar"><i style="width:40%"></i></div><small>40%</small></div>');
  assert.equal(sCol.r({ status: '已完成', total: 100, received: 100 }), '<div class="prog"><div class="bar"><i style="width:100%"></i></div><small>100%</small></div>');
  assert.equal(sCol.r({ status: '已完成', total: 100, received: 120 }), '<div class="prog"><div class="bar"><i style="width:100%"></i></div><small>120%</small></div>');
  assert.equal(sCol.r({ status: '待发货', total: 0, received: 0 }), '<div class="prog"><div class="bar"><i style="width:0%"></i></div><small>0%</small></div>');
  assert.equal(sCol.r({ status: '已作废', total: 100, received: 50 }), '-');
  assert.equal(sCol.r({ status: '待发货', total: 100, received: 50, _priceMasked: true }), '<span class="sub-t">无权限</span>');

  // Sales return refund progress
  ctx.ui.ordTab_sales = 'salesReturn';
  ctx.pageOrders('sales');
  const rCol = ctx.mounted.salesReturn.columns.find(c => c.t === '退款进度');
  assert.ok(rCol);
  assert.equal(rCol.r({ status: '已入库', total: 200, refunded: 50 }), '<div class="prog"><div class="bar"><i style="width:25%"></i></div><small>25%</small></div>');
  assert.equal(rCol.r({ status: '已作废', total: 200, refunded: 50 }), '-');
});

test('purchase and sales order semantic column key mapping stays payProg', () => {
  const ctx = makeHarness();
  assert.equal(ctx.listColSemanticKey({ t: '收款进度' }), 'payProg');
  assert.equal(ctx.listColSemanticKey({ t: '付款进度' }), 'payProg');
  assert.equal(ctx.listColSemanticKey({ t: '退款进度' }), 'payProg');
});
