import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.js');
const HTML = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');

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

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-b1-catmatch-'));
  const port = 43100 + Math.floor(Math.random() * 800);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  const req = async (method, p, body, token) => {
    const h = { 'Content-Type': 'application/json' };
    if (token) h.Authorization = 'Bearer ' + token;
    const res = await fetch(base + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, data, text };
  };
  const login = async (username, password) => {
    const r = await req('POST', '/api/login', { username, password });
    assert.equal(r.status, 200, `login ${username} failed: ${r.text}`);
    return r.data.token;
  };
  const adminToken = await login('admin', 'admin123');
  return { req, login, adminToken };
}

test('Batch1 generic design: no customer hardcoding and no activation gate on new features', () => {
  const serverSrc = fs.readFileSync(SERVER, 'utf8');
  const matcherBlock = serverSrc.slice(serverSrc.indexOf('function splitCatCodeAndName'), serverSrc.indexOf('function rehomeCategoriesByPrefix'));
  assert.doesNotMatch(matcherBlock, /瑞星/);
  assert.doesNotMatch(matcherBlock, /mod_inventory_lite/);
  const ccBlock = HTML.slice(HTML.indexOf('function renderCommandCenterDashboard'), HTML.indexOf('/* ================= 页面：商品 ================= */'));
  assert.doesNotMatch(ccBlock, /瑞星/);
  assert.doesNotMatch(ccBlock, /mod_inventory_lite/);
  assert.doesNotMatch(ccBlock, /13大类|十三类/);
});

test('Batch1 category auto-match: exact/leaf/code/name/ambiguous/conflict/unmatched/empty/atomic rollback', async t => {
  const { req, adminToken } = await startServer(t);
  const tree = [
    '管材管件',
    '管材管件/弯头类',
    '管材管件/弯头类/132902-弯头',
    '电气仪表',
    '电气仪表/控制/0201-开关',
    '五金配件/标准件/螺栓',
    '机械零件/紧固件/螺栓',
  ];
  assert.equal((await req('PUT', '/api/categories', { list: tree }, adminToken)).status, 200);

  // Seed an existing product to verify empty category on update preserves original
  const exProd = (await req('POST', '/api/products', {
    sku: 'EX-001', name: '原有商品', unit: '个', category: '电气仪表/控制/0201-开关', stock: 0, cost: 10,
  }, adminToken)).data;
  assert.ok(exProd.id);

  const testRows = [
    { sku: 'CM-EXACT', name: '完整路径', unit: '个', category: '管材管件/弯头类/132902-弯头' },
    { sku: 'CM-LEAF', name: '叶子同名', unit: '个', category: '132902-弯头' },
    { sku: 'CM-CODE', name: '纯编码', unit: '个', category: '132902' },
    { sku: 'CM-NAME', name: '去编码名', unit: '个', category: '弯头' },
    { sku: 'CM-AMB1', name: '多候选1', unit: '个', category: '螺栓' },
    { sku: 'CM-AMB2', name: '多候选2', unit: '个', category: '螺栓' },
    { sku: 'CM-CONF-A', name: '编码对名错', unit: '个', category: '132902-阀门' },
    { sku: 'CM-CONF-B', name: '名对编码错', unit: '个', category: '999999-弯头' },
    { sku: 'CM-CONF-C', name: '交叉冲突', unit: '个', category: '0201-弯头' },
    { sku: 'CM-UNM', name: '未匹配项', unit: '个', category: '全新测试分类' },
    { sku: 'CM-EMPTY-NEW', name: '空分类新品', unit: '个', category: '' },
    { sku: 'EX-001', name: '原有商品更新', unit: '个', category: '' },
  ];

  // 1) Preview with strictCategoryMatch=true -> auto-matches resolve, ambiguous/conflict/unmatched block
  const pv = await req('POST', '/api/products/import/preview', { rows: testRows, update: true, strictCategoryMatch: true }, adminToken);
  assert.equal(pv.status, 200, pv.text);
  assert.equal(pv.data.canConfirm, false, 'Unresolved ambiguous/conflict/unmatched must block confirm');
  const bySku = new Map(pv.data.rows.map(r => [r.sku, r]));
  assert.equal(bySku.get('CM-EXACT').catStatus, 'exact');
  assert.equal(bySku.get('CM-EXACT').matchedCategory, '管材管件/弯头类/132902-弯头');
  assert.equal(bySku.get('CM-LEAF').catStatus, 'matched_leaf');
  assert.equal(bySku.get('CM-LEAF').matchedCategory, '管材管件/弯头类/132902-弯头');
  assert.equal(bySku.get('CM-CODE').catStatus, 'matched_code');
  assert.equal(bySku.get('CM-CODE').matchedCategory, '管材管件/弯头类/132902-弯头');
  assert.equal(bySku.get('CM-NAME').catStatus, 'matched_name');
  assert.equal(bySku.get('CM-NAME').matchedCategory, '管材管件/弯头类/132902-弯头');
  assert.equal(bySku.get('CM-AMB1').catStatus, 'ambiguous');
  assert.equal(bySku.get('CM-AMB1').catCandidates.length, 2);
  assert.equal(bySku.get('CM-CONF-A').catStatus, 'conflict');
  assert.equal(bySku.get('CM-CONF-B').catStatus, 'conflict');
  assert.equal(bySku.get('CM-CONF-C').catStatus, 'conflict');
  assert.equal(bySku.get('CM-UNM').catStatus, 'unmatched');
  assert.equal(bySku.get('CM-EMPTY-NEW').catStatus, 'empty_new');
  assert.equal(bySku.get('CM-EMPTY-NEW').matchedCategory, '未分类');
  assert.equal(bySku.get('EX-001').catStatus, 'empty_keep');
  assert.equal(bySku.get('EX-001').matchedCategory, '电气仪表/控制/0201-开关');

  // Group check: 螺栓 appears once affecting 2 rows
  const boltGroup = pv.data.categoryGroups.find(g => g.rawCategory === '螺栓');
  assert.ok(boltGroup && boltGroup.count === 2 && boltGroup.blocking === true);

  // 2) Direct commit without resolving must return 400 and leave DB untouched
  const failCommit = await req('POST', '/api/products/import', { rows: testRows, update: true, strictCategoryMatch: true }, adminToken);
  assert.equal(failCommit.status, 400);
  const afterFailRes = (await req('GET', '/api/data', undefined, adminToken)).data;
  const afterFail = afterFailRes.products || afterFailRes.data?.products;
  assert.equal(afterFail.length, 1, 'Failed strict import must roll back atomically');

  // 3) Reject >3 level explicit create
  const badResolutions = { '全新测试分类': { action: 'create', target: 'A/B/C/D' } };
  const bad4 = await req('POST', '/api/products/import/preview', { rows: [{ sku: 'X4', name: '四级', category: '全新测试分类' }], strictCategoryMatch: true, categoryResolutions: badResolutions }, adminToken);
  assert.equal(bad4.data.canConfirm, false);
  assert.match(bad4.data.rows[0].errors.join(''), /三级/);

  // 4) Batch resolve all blocking groups once each -> preview passes & commit persists accurately
  const resolutions = {
    '螺栓': { action: 'map', target: '五金配件/标准件/螺栓' },
    '132902-阀门': { action: 'map', target: '管材管件' },
    '999999-弯头': { action: 'uncategorized' },
    '0201-弯头': { action: 'map', target: '电气仪表/控制/0201-开关' },
    '全新测试分类': { action: 'create', target: '管材管件/全新测试分类' },
  };
  const pvOk = await req('POST', '/api/products/import/preview', { rows: testRows, update: true, strictCategoryMatch: true, categoryResolutions: resolutions }, adminToken);
  assert.equal(pvOk.data.canConfirm, true, JSON.stringify(pvOk.data.rows.filter(r => r.errors.length)));
  const cmOk = await req('POST', '/api/products/import', { rows: testRows, update: true, strictCategoryMatch: true, categoryResolutions: resolutions }, adminToken);
  assert.equal(cmOk.status, 200, cmOk.text);
  assert.equal(cmOk.data.created, 11);
  assert.equal(cmOk.data.updated, 1);
  assert.equal(cmOk.data.createdCategories, 1);

  const dAfterRaw = (await req('GET', '/api/data', undefined, adminToken)).data;
  const pMap = new Map((dAfterRaw.products || dAfterRaw.data?.products).map(p => [p.sku, p]));
  assert.equal(pMap.get('CM-LEAF').category, '管材管件/弯头类/132902-弯头');
  assert.equal(pMap.get('CM-CODE').category, '管材管件/弯头类/132902-弯头');
  assert.equal(pMap.get('CM-NAME').category, '管材管件/弯头类/132902-弯头');
  assert.equal(pMap.get('CM-AMB1').category, '五金配件/标准件/螺栓');
  assert.equal(pMap.get('CM-AMB2').category, '五金配件/标准件/螺栓');
  assert.equal(pMap.get('CM-CONF-A').category, '管材管件');
  assert.equal(pMap.get('CM-CONF-B').category, '');
  assert.equal(pMap.get('CM-CONF-C').category, '电气仪表/控制/0201-开关');
  assert.equal(pMap.get('CM-UNM').category, '管材管件/全新测试分类');
  assert.equal(pMap.get('CM-EMPTY-NEW').category, '');
  assert.equal(pMap.get('EX-001').category, '电气仪表/控制/0201-开关', 'Empty category on update must preserve original category');
  assert.ok(dAfterRaw.settings.categories.includes('管材管件/全新测试分类'), 'Explicit create must register in settings.categories');
});

test('Batch1 historical rematch API: perm 403, dryRun conflict guard, only modifies category preserving stock/cost/logs', async t => {
  const { req, login, adminToken } = await startServer(t);
  const viewerRole = (await req('POST', '/api/roles', { name: '只读员', perms: ['prod.view', 'inv.view'] }, adminToken)).data;
  await req('POST', '/api/users', { username: 'u_ro_rm', name: '只读', password: 'Password123!', roleId: viewerRole.id }, adminToken);
  const roTok = await login('u_ro_rm', 'Password123!');
  assert.equal((await req('POST', '/api/categories/rematch-products', { dryRun: true }, roTok)).status, 403);

  await req('PUT', '/api/categories', {
    list: ['管材管件/弯头类/132902-弯头', '五金配件/标准件/螺栓', '机械零件/紧固件/螺栓'],
  }, adminToken);

  const p1 = (await req('POST', '/api/products', { sku: 'RM-1', name: '旧弯头', unit: '个', category: '132902-弯头', cost: 12.5, stock: 20 }, adminToken)).data;
  const p2 = (await req('POST', '/api/products', { sku: 'RM-2', name: '冲突件', unit: '个', category: '132902-阀门', cost: 33, stock: 5 }, adminToken)).data;
  const p3 = (await req('POST', '/api/products', { sku: 'RM-3', name: '多候选件', unit: '个', category: '螺栓', cost: 2.2, stock: 100 }, adminToken)).data;
  const p4 = (await req('POST', '/api/products', { sku: 'RM-4', name: '已归位件', unit: '个', category: '管材管件/弯头类/132902-弯头', cost: 15, stock: 8 }, adminToken)).data;

  const beforeSnap = (await req('GET', '/api/backup', undefined, adminToken)).data.data;

  const pre = await req('POST', '/api/categories/rematch-products', { dryRun: true }, adminToken);
  assert.equal(pre.status, 200, pre.text);
  assert.equal(pre.data.groupCount, 3, 'Already-placed canonical multi-level product must be excluded');
  const g1 = pre.data.groups.find(g => g.rawCategory === '132902-弯头');
  const g2 = pre.data.groups.find(g => g.rawCategory === '132902-阀门');
  const g3 = pre.data.groups.find(g => g.rawCategory === '螺栓');
  assert.equal(g1.canAutoApply, true);
  assert.equal(g1.suggestedPath, '管材管件/弯头类/132902-弯头');
  assert.equal(g2.status, 'conflict');
  assert.equal(g2.canAutoApply, false);
  assert.equal(g3.status, 'ambiguous');
  assert.equal(g3.canAutoApply, false);

  const apply = await req('POST', '/api/categories/rematch-products', {
    dryRun: false,
    selections: [
      { rawCategory: '132902-弯头', action: 'map', target: '管材管件/弯头类/132902-弯头' },
      { rawCategory: '132902-阀门', action: 'create', target: '管材管件/132902-阀门' },
      { rawCategory: '螺栓', action: 'map', target: '机械零件/紧固件/螺栓' },
    ],
  }, adminToken);
  assert.equal(apply.status, 200, apply.text);
  assert.equal(apply.data.updatedProducts, 3);
  assert.equal(apply.data.createdCategories, 1);

  const afterSnap = (await req('GET', '/api/backup', undefined, adminToken)).data.data;
  const ap1 = afterSnap.products.find(x => x.id === p1.id);
  const ap2 = afterSnap.products.find(x => x.id === p2.id);
  const ap3 = afterSnap.products.find(x => x.id === p3.id);
  const ap4 = afterSnap.products.find(x => x.id === p4.id);
  assert.equal(ap1.category, '管材管件/弯头类/132902-弯头');
  assert.equal(ap2.category, '管材管件/132902-阀门');
  assert.equal(ap3.category, '机械零件/紧固件/螺栓');
  assert.equal(ap4.category, '管材管件/弯头类/132902-弯头');

  // Strict invariant: stock, wh, cost, stockLogs untouched
  for (const [b, a] of [
    [beforeSnap.products.find(x => x.id === p1.id), ap1],
    [beforeSnap.products.find(x => x.id === p2.id), ap2],
    [beforeSnap.products.find(x => x.id === p3.id), ap3],
  ]) {
    assert.equal(a.stock, b.stock);
    assert.equal(a.cost, b.cost);
    assert.deepEqual(a.wh, b.wh);
  }
  assert.equal(afterSnap.stockLogs.length, beforeSnap.stockLogs.length);
  assert.deepEqual(afterSnap.stockLogs, beforeSnap.stockLogs);
});

test('Batch1 dashboard VM: default classic + dyn OFF, 3 themes persist & keep filters, slim workspace auto warehouse mode, money mask', () => {
  const store = new Map();
  const view = { innerHTML: '' };
  const chartsMade = [];
  const src = `
const DASH_MASK = '****';
const DASH_THEMES = [['classic', '经典商务'], ['tech', '科技总控'], ['luxury', '极简高级']];
const dashFilter = { range: '6m', wh: '', cat: '', chartMode: 'auto' };
let _dashRefreshTimer = null, _dashClockTimer = null, _dashCarouselTimer = null, _dashCarouselIdx = 0, _dashFullscreen = false, _dashEscBound = false;
` + [
    'dashMoneyKey', 'dashMoneyVisible', 'toggleDashMoneyVisible',
    'dashThemeKey', 'getDashTheme', 'setDashTheme',
    'dashDynKey', 'getDashDyn', 'setDashDyn',
    'stopDashLiveTimers', 'dashThemeSwitcherHtml', 'startDashLiveTimers',
    'validSales', 'pageDashboard', 'catStats', 'renderCommandCenterDashboard',
  ].map(extractFn).join('\n');

  let wpActive = null;
  const ctx = {
    ME: { id: 'u1', role: 'admin', perms: ['dashboard', 'sales', 'purchase', 'finance', 'inv.view', 'inv.in', 'inv.out', 'inv.cost', 'prod.view', 'reports.all'] },
    LS: { get: (k, d) => store.has(k) ? store.get(k) : d, set: (k, v) => store.set(k, v) },
    db: {
      settings: { user: '管理员', company: '测试公司', dashboardCards: ['month_sales', 'month_in', 'month_out', 'stock_value'] },
      warehouses: [{ id: 'w1', name: 'A仓', code: 'A' }, { id: 'w2', name: 'B仓', code: 'B' }],
      products: [
        { id: 'p1', sku: 'S1', name: '弯头A', category: '管材/弯头', unit: '个', stock: 100, safety: 120, cost: 10, price: 20, wh: { w1: 60, w2: 40 } },
        { id: 'p2', sku: 'S2', name: '开关B', category: '电气/开关', unit: '只', stock: 50, safety: 10, cost: 20, price: 40, wh: { w1: 50 } },
      ],
      sales: [{ id: 's1', no: 'XS1', date: '2026-12-15', status: '待发货', items: [{ productId: 'p1', qty: 5, price: 20, cost: 10 }], received: 0 }],
      purchases: [{ id: 'po1', no: 'CG1', date: '2026-12-10', status: '已审核', items: [{ productId: 'p1', qty: 10, price: 10 }] }],
      stockLogs: [
        { id: 'l1', productId: 'p1', wh: 'w1', date: '2026-12-15', kind: '采购入库', ref: 'RK1', qty: 60 },
        { id: 'l2', productId: 'p1', wh: 'w2', date: '2026-12-16', kind: '其他出库', ref: 'CK1', qty: -10 },
      ],
    },
    $: sel => sel === '#view' ? view : null,
    isAdmin: () => ctx.ME.role === 'admin',
    can: k => (ctx.ME.perms || []).includes(k),
    canCost: () => ctx.isAdmin() || (ctx.ME.perms || []).includes('inv.cost'),
    activeWp: () => wpActive,
    wpAllowsPage: p => !wpActive || wpActive.pages.includes(p),
    whs: () => ctx.db.warehouses,
    currencyMoney: () => n => `¥${Number(n || 0).toFixed(2)}`,
    globalSalesMoneyK: n => `¥${Number(n || 0).toFixed(2)}`,
    globalCnyMoneyK: n => `¥${Number(n || 0).toFixed(2)}`,
    salesCurrency: () => 'CNY',
    salesCost: n => n,
    lastMonths: n => ['2026-07', '2026-08', '2026-09', '2026-10', '2026-11', '2026-12'].slice(-n),
    monthKey: d => String(d || '').slice(0, 7),
    mLabel: m => +m.slice(5) + '月',
    sum: (arr, fn) => (arr || []).reduce((s, x) => s + (+fn(x) || 0), 0),
    orderTotal: o => (o.items || []).reduce((s, i) => s + i.qty * i.price, 0),
    orderCost: o => (o.items || []).reduce((s, i) => s + i.qty * (i.cost || 0), 0),
    unpaidOf: (_, o) => Math.max(0, ctx.orderTotal(o) - (o.received || 0)),
    lowStock: () => ctx.db.products.filter(p => p.stock < p.safety),
    daysBetween: () => 2,
    today: () => '2026-12-29',
    kpi: (t, v, _ic, _c, sub = '') => `<div class="kpi" data-title="${t}"><b>${v}</b>${sub}</div>`,
    trendHtml: () => '<div class="trend"></div>',
    ic: () => '',
    esc: s => String(s ?? ''),
    num: n => String(n),
    byId: (arr, id) => (arr || []).find(x => x.id === id),
    topCatOf: c => String(c || '').split('/')[0] || '未分类',
    stockStatus: () => ['偏低', 'orange'],
    badge: t => `[${t}]`,
    partyName: () => '客户A',
    orderDisplayStatus: (_, o) => o.status,
    emptySvg: '',
    yMoney: {},
    PALETTE: ['#6366f1'],
    chart: (id, cfg) => chartsMade.push({ id, cfg }),
    render: () => { chartsMade.length = 0; ctx.pageDashboard(); },
    Date, Math, Array, Object, Set, Map, Number, String, JSON,
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);

  // 1) Defaults: classic theme, dynamic OFF
  assert.equal(ctx.getDashTheme(), 'classic');
  assert.equal(ctx.getDashDyn().live, false);
  ctx.render();
  assert.ok(view.innerHTML.includes('id="dashThemeSeg"'));
  assert.ok(view.innerHTML.includes('data-title="本月销售额"><b>****</b>'), 'Default money mask must stay ON');

  // 2) Switch to tech theme -> persists, shows command-center, keeps money masked
  ctx.setDashTheme('tech');
  assert.equal(store.get('dashTheme:u1'), 'tech');
  assert.ok(view.innerHTML.includes('data-dash-theme="tech"'));
  assert.ok(view.innerHTML.includes('经营运营总控中心'));
  assert.ok(view.innerHTML.includes('****'), 'Money mask must remain active in tech theme');
  assert.ok(view.innerHTML.includes('静态模式（默认关闭动态）'));

  // 3) Set filters and switch tech -> luxury -> tech, verify filters preserved!
  vm.runInContext("dashFilter.wh = 'w1'; dashFilter.range = '3m'; dashFilter.cat = '管材';", ctx);
  ctx.setDashTheme('luxury');
  assert.ok(view.innerHTML.includes('data-dash-theme="luxury"'));
  assert.ok(view.innerHTML.includes('当前仓：A仓'));
  assert.ok(view.innerHTML.includes('大类：管材'));
  assert.equal(vm.runInContext('dashFilter.range', ctx), '3m');
  assert.equal(vm.runInContext('dashFilter.wh', ctx), 'w1');
  assert.equal(vm.runInContext('dashFilter.cat', ctx), '管材');
  assert.ok(view.innerHTML.includes('¥600.00') === false, 'Still masked when eye is OFF');

  // 4) Per-user theme isolation
  ctx.ME = { ...ctx.ME, id: 'u2' };
  assert.equal(ctx.getDashTheme(), 'classic');
  ctx.ME = { ...ctx.ME, id: 'u1' };
  assert.equal(ctx.getDashTheme(), 'luxury');

  // 5) Slim workspace auto-switches to 仓储运营总控中心 with ZERO sales/finance cards
  wpActive = { id: 'inventory_lite', pages: ['dashboard', 'inventory', 'products', 'purchase', 'purchaseRequests', 'employees', 'reports', 'settings'] };
  vm.runInContext("dashFilter.wh = ''; dashFilter.cat = '';", ctx);
  ctx.setDashTheme('tech');
  assert.ok(view.innerHTML.includes('仓储运营总控中心'));
  assert.equal(view.innerHTML.includes('本月销售额'), false, 'Slim workspace must hide sales card');
  assert.equal(view.innerHTML.includes('本月毛利'), false, 'Slim workspace must hide profit card');
  assert.equal(view.innerHTML.includes('应收账款'), false, 'Slim workspace must hide receivable card');
  assert.equal(view.innerHTML.includes('应付账款'), false, 'Slim workspace must hide payable card');
  assert.equal(view.innerHTML.includes('待发货'), false, 'Slim workspace must hide sales shipping todo');
  assert.ok(view.innerHTML.includes('本月入库') && view.innerHTML.includes('本月出库'), 'Configured #239 qty cards must remain');
});
