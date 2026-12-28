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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-238-239-'));
  const port = 42200 + Math.floor(Math.random() * 600);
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
  await req('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'purchase', 'sales', 'parties', 'finance', 'hr', 'reports'],
  }, adminToken);
  return { req, login, adminToken };
}

test('#238 批量导入选目标仓库: 弹窗默认仓 / 行级覆盖 / 旧模板兼容 / 异常与越权原子回滚 / AVG+FIFO', async t => {
  const { req, login, adminToken } = await startServer(t);
  const b0 = (await req('GET', '/api/backup', undefined, adminToken)).data.data;
  const mainWh = b0.warehouses[0];

  const wh2 = (await req('POST', '/api/warehouses', { name: '二号库房', code: 'WH02' }, adminToken)).data;
  const wh3 = (await req('POST', '/api/warehouses', { name: '三号分仓', code: '003' }, adminToken)).data;
  const whOff = (await req('POST', '/api/warehouses', { name: '停用仓', code: 'WH_OFF' }, adminToken)).data;
  await req('PUT', `/api/warehouses/${whOff.id}`, { name: '停用仓', code: 'WH_OFF', archived: true }, adminToken);

  // 1) 弹窗指定默认仓 wh2 + 行内按编码/名称/ID覆盖 + 空行回落弹窗仓
  const imp = await req('POST', '/api/products/import', {
    wh: wh2.id,
    rows: [
      { sku: 'WIMP-1', name: '商品一', unit: '个', cost: 10, stock: 5, defaultBin: 'A-01' }, // -> wh2 (from modal)
      { sku: 'WIMP-2', name: '商品二', unit: '个', cost: 20, stock: 8, wh: '003', defaultBin: 'B-02' }, // -> wh3 (by code with leading zeros)
      { sku: 'WIMP-3', name: '商品三', unit: '个', cost: 30, stock: 3, wh: '三号分仓' }, // -> wh3 (by name)
      { sku: 'WIMP-4', name: '商品四', unit: '个', cost: 40, stock: 2, wh: mainWh.id }, // -> mainWh (by id)
    ],
  }, adminToken);
  assert.equal(imp.status, 200, imp.text);
  assert.equal(imp.data.created, 4);

  const snap = (await req('GET', '/api/backup', undefined, adminToken)).data.data;
  const p1 = snap.products.find(p => p.sku === 'WIMP-1');
  const p2 = snap.products.find(p => p.sku === 'WIMP-2');
  const p3 = snap.products.find(p => p.sku === 'WIMP-3');
  const p4 = snap.products.find(p => p.sku === 'WIMP-4');
  assert.equal(p1.wh[wh2.id], 5);
  assert.equal(p1.wh[mainWh.id] || 0, 0);
  assert.equal(p1.whBins[wh2.id], 'A-01');
  assert.equal(p2.wh[wh3.id], 8);
  assert.equal(p2.whBins[wh3.id], 'B-02');
  assert.equal(p3.wh[wh3.id], 3);
  assert.equal(p4.wh[mainWh.id], 2);

  // 期初库存流水必须准确记在各自目标仓库
  const log1 = snap.stockLogs.find(l => l.productId === p1.id);
  const log2 = snap.stockLogs.find(l => l.productId === p2.id);
  assert.equal(log1.wh, wh2.id);
  assert.equal(log2.wh, wh3.id);

  // 2) 旧模板兼容（无 wh 列、无 body.wh）-> 默认主仓
  const legacy = await req('POST', '/api/products/import', {
    rows: [{ sku: 'WIMP-OLD', name: '旧模板品', unit: '个', cost: 5, stock: 4 }],
  }, adminToken);
  assert.equal(legacy.status, 200, legacy.text);
  const pOld = (await req('GET', '/api/backup', undefined, adminToken)).data.data.products.find(p => p.sku === 'WIMP-OLD');
  assert.equal(pOld.wh[mainWh.id], 4);

  // 3) 不存在 / 停用仓库 -> 400 且整批原子回滚
  const beforeCount = (await req('GET', '/api/backup', undefined, adminToken)).data.data.products.length;
  const badMiss = await req('POST', '/api/products/import', {
    rows: [
      { sku: 'ROLL-1', name: '正常行', unit: '个', stock: 1 },
      { sku: 'ROLL-2', name: '坏仓行', unit: '个', stock: 1, wh: '不存在仓库' },
    ],
  }, adminToken);
  assert.equal(badMiss.status, 400);
  const badOff = await req('POST', '/api/products/import', {
    wh: whOff.id,
    rows: [{ sku: 'ROLL-3', name: '停用仓行', unit: '个', stock: 1 }],
  }, adminToken);
  assert.equal(badOff.status, 400);
  assert.equal((await req('GET', '/api/backup', undefined, adminToken)).data.data.products.length, beforeCount, 'Batch must roll back atomically on error');

  // 4) 仓库权限隔离: 仅限 wh2 的用户导往 wh3 -> 403 且原子回滚；导往 wh2 -> 200
  const rWh2 = (await req('POST', '/api/roles', { name: '二仓专员', perms: ['prod.view', 'prod.edit', 'inv.view', 'inv.in'] }, adminToken)).data;
  await req('PUT', '/api/settings/store-scopes', { roles: { [rWh2.id]: [wh2.id] } }, adminToken);
  await req('POST', '/api/users', { username: 'u_wh2_imp', name: '二仓员', password: 'Password123!', roleId: rWh2.id }, adminToken);
  const u2Tok = await login('u_wh2_imp', 'Password123!');

  const crossErr = await req('POST', '/api/products/import', {
    rows: [
      { sku: 'SCOPE-OK', name: '合法仓', unit: '个', stock: 2, wh: wh2.id },
      { sku: 'SCOPE-BAD', name: '越权仓', unit: '个', stock: 2, wh: wh3.id },
    ],
  }, u2Tok);
  assert.equal(crossErr.status, 403);
  assert.equal((await req('GET', '/api/backup', undefined, adminToken)).data.data.products.length, beforeCount, '403 must roll back atomically');

  const scopedOk = await req('POST', '/api/products/import', {
    wh: wh2.id,
    rows: [{ sku: 'SCOPE-ONLY2', name: '二仓允许品', unit: '个', stock: 6 }],
  }, u2Tok);
  assert.equal(scopedOk.status, 200, scopedOk.text);

  // 5) FIFO 成本口径兼容
  await req('PUT', '/api/settings', { costMethod: 'fifo' }, adminToken);
  const fifoImp = await req('POST', '/api/products/import', {
    wh: wh3.id,
    rows: [{ sku: 'WIMP-FIFO', name: 'FIFO商品', unit: '个', cost: 15, stock: 7 }],
  }, adminToken);
  assert.equal(fifoImp.status, 200, fifoImp.text);
  const snapFifo = (await req('GET', '/api/backup', undefined, adminToken)).data.data;
  const pFifo = snapFifo.products.find(p => p.sku === 'WIMP-FIFO');
  assert.equal(pFifo.wh[wh3.id], 7);
  assert.ok(snapFifo.costLayers.some(cl => cl.product_id === pFifo.id && cl.wh === wh3.id && cl.qty === 7));
});

test('#238 前端源码契约: IMPORT_COLS 与模板含「仓库」，importOpen 含默认仓库下拉', () => {
  assert.ok(HTML.includes("['wh', '仓库'"), 'IMPORT_COLS must include 仓库');
  assert.ok(HTML.includes("id=\"imWh\""), 'importOpen must render #imWh selector');
  assert.ok(HTML.includes("textKeys = new Set(['sku', 'barcode', 'defaultBin', 'regNo', 'prodLicense', 'wh'])"), 'wh column must preserve text format');
});

test('#239 工作台首页指标卡自定义配置: 后端校验/持久化/备份恢复/门店隔离', async t => {
  const { req, login, adminToken } = await startServer(t);
  const mainWh = (await req('GET', '/api/backup', undefined, adminToken)).data.data.warehouses[0];
  const wh2 = (await req('POST', '/api/warehouses', { name: '二号仓库' }, adminToken)).data;

  // 非管理员禁止修改设置
  const invRole = (await req('POST', '/api/roles', { name: '仓管看数', perms: ['inv.view', 'inv.in', 'inv.out', 'dashboard'] }, adminToken)).data;
  await req('PUT', '/api/settings/store-scopes', { roles: { [invRole.id]: [wh2.id] } }, adminToken);
  await req('POST', '/api/users', { username: 'u_inv_dc', name: '仓管员', password: 'Password123!', roleId: invRole.id }, adminToken);
  const invTok = await login('u_inv_dc', 'Password123!');

  const deny = await req('PUT', '/api/settings', { dashboardCards: ['month_in', 'month_out'] }, invTok);
  assert.equal(deny.status, 403);

  // 非法配置 400
  assert.equal((await req('PUT', '/api/settings', { dashboardCards: [] }, adminToken)).status, 400);
  assert.equal((await req('PUT', '/api/settings', { dashboardCards: ['not_a_card'] }, adminToken)).status, 400);
  assert.equal((await req('PUT', '/api/settings', { dashboardCards: ['month_in', 'month_in'] }, adminToken)).status, 400);
  assert.equal((await req('PUT', '/api/settings', { dashboardCards: ['month_sales', 'month_profit', 'receivable', 'stock_value', 'month_in', 'month_out', 'cum_in', 'cum_out', 'low_stock'] }, adminToken)).status, 400);

  // 保存仓储出入库预设
  const custom = ['month_in', 'month_out', 'cum_in', 'cum_out'];
  const ok = await req('PUT', '/api/settings', { dashboardCards: custom }, adminToken);
  assert.equal(ok.status, 200, ok.text);
  const dataAdmin = (await req('GET', '/api/data', undefined, adminToken)).data;
  assert.deepEqual(dataAdmin.settings.dashboardCards, custom);

  // 备份恢复保留配置
  const bak = (await req('GET', '/api/backup', undefined, adminToken)).data;
  await req('PUT', '/api/settings', { dashboardCards: null }, adminToken);
  assert.equal((await req('GET', '/api/data', undefined, adminToken)).data.settings.dashboardCards, undefined);
  const rst = await req('POST', '/api/restore', bak, adminToken);
  assert.equal(rst.status, 200, rst.text);
  assert.deepEqual((await req('GET', '/api/data', undefined, adminToken)).data.settings.dashboardCards, custom);

  // 门店/仓库隔离: 仓管只能看到 wh2 的 stockLogs
  const p = (await req('POST', '/api/products', { sku: 'DC-P1', name: '测试料', unit: '个', stock: 0 }, adminToken)).data;
  await req('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: mainWh.id, date: '2026-12-10', items: [{ productId: p.id, qty: 100, price: 10 }] }, adminToken);
  await req('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wh2.id, date: '2026-12-11', items: [{ productId: p.id, qty: 7, price: 10 }] }, adminToken);
  const invData = (await req('GET', '/api/data', undefined, invTok)).data;
  const invLogs = invData.stockLogs || invData.data?.stockLogs || [];
  const sumIn = invLogs.filter(l => l.productId === p.id && !l.voided && l.qty > 0).reduce((s, l) => s + l.qty, 0);
  assert.equal(sumIn, 7, 'Scoped warehouse user must only see wh2 stockLogs for dashboard metrics');
});

test('#239 前端 VM pageDashboard: 出入库口径过滤(排除作废/调拨/期初)/权限隐藏/金额脱敏', () => {
  const store = new Map();
  const view = { innerHTML: '' };
  const src = `const DASH_MASK = '****';\n` + [
    'dashMoneyKey', 'dashMoneyVisible', 'toggleDashMoneyVisible', 'validSales', 'pageDashboard', 'catStats',
  ].map(extractFn).join('\n');

  const ctx = {
    ME: { id: 'u_wh', role: 'user', perms: ['dashboard', 'inv.view', 'inv.in', 'inv.out'] },
    LS: { get: (k, d) => store.has(k) ? store.get(k) : d, set: (k, v) => store.set(k, v) },
    db: {
      settings: { user: '仓管', dashboardCards: ['month_sales', 'month_in', 'month_out', 'cum_in', 'cum_out'] },
      products: [{ id: 'p1', name: '料A', category: '钢材', stock: 10, safety: 5, cost: 20, price: 30 }],
      sales: [], purchases: [],
      stockLogs: [
        { id: '1', date: '2026-11-05', kind: '采购入库', ref: 'RK-1101', qty: 50 },
        { id: '2', date: '2026-11-10', kind: '销售出库', ref: 'CK-1101', qty: -20 },
        { id: '3', date: '2026-12-01', kind: '期初库存', ref: '', qty: 999 }, // excluded
        { id: '4', date: '2026-12-02', kind: '调拨入库', ref: 'DB-01', qty: 888 }, // excluded
        { id: '5', date: '2026-12-02', kind: '调拨出库', ref: 'DB-01', qty: -888 }, // excluded
        { id: '6', date: '2026-12-03', kind: '货位移位', ref: '', qty: 77 }, // excluded
        { id: '7', date: '2026-12-04', kind: '采购入库', ref: 'RK-1201', qty: 30 },
        { id: '8', date: '2026-12-05', kind: '采购入库', ref: 'RK-1202', qty: 15, voided: true }, // excluded
        { id: '9', date: '2026-12-06', kind: '其他出库', ref: 'CK-1201', qty: -12 },
      ],
    },
    $: sel => sel === '#view' ? view : null,
    isAdmin: () => ctx.ME.role === 'admin',
    can: k => (ctx.ME.perms || []).includes(k),
    canCost: () => false,
    currencyMoney: () => n => `¥${Number(n || 0).toFixed(2)}`,
    globalSalesMoneyK: n => `¥${Number(n || 0).toFixed(2)}`,
    globalCnyMoneyK: n => `¥${Number(n || 0).toFixed(2)}`,
    salesCurrency: () => 'CNY',
    lastMonths: n => ['2026-11', '2026-12'].slice(-n),
    monthKey: d => String(d || '').slice(0, 7),
    sum: (arr, fn) => arr.reduce((s, x) => s + Number(fn(x) || 0), 0),
    orderTotal: o => (o.items || []).reduce((s, i) => s + i.qty * i.price, 0),
    orderCost: o => (o.items || []).reduce((s, i) => s + i.qty * (i.cost || 0), 0),
    unpaidOf: () => 0,
    lowStock: () => [],
    daysBetween: () => 1,
    today: () => '2026-12-28',
    kpi: (title, val, _ic, _c, sub) => `<div class="kpi"><small>${title}</small><b>${val}</b>${sub}</div>`,
    trendHtml: () => '<div class="trend"></div>',
    num: n => String(n),
    ic: () => '',
    esc: s => String(s ?? ''),
    byId: (arr, id) => arr.find(x => x.id === id),
    stockStatus: () => ['正常', 'green'],
    badge: t => `<span>${t}</span>`,
    orderDisplayStatus: (_, o) => o.status,
    mLabel: m => m,
    chart: () => {},
    yMoney: {},
    PALETTE: ['#6366f1'],
    emptySvg: '',
    salesCost: n => n,
    Date, Math, Array, Object, Set, Map, Number, String, JSON,
  };
  vm.createContext(ctx);
  vm.runInContext(src, ctx);
  ctx.pageDashboard();

  // 无 sales 权限的仓管不应看到「本月销售额」
  assert.ok(!view.innerHTML.includes('本月销售额'), 'Warehouse role must not see sales card');
  // 本月入库 = 30，本月出库 = 12，累计入库 = 80，累计出库 = 32（严格排除期初/调拨/货位移位/作废）
  assert.ok(view.innerHTML.includes('<small>本月入库</small><b>30 件</b>'), `Expected month_in 30, got: ${view.innerHTML}`);
  assert.ok(view.innerHTML.includes('<small>本月出库</small><b>12 件</b>'), `Expected month_out 12`);
  assert.ok(view.innerHTML.includes('<small>累计入库</small><b>80 件</b>'), `Expected cum_in 80`);
  assert.ok(view.innerHTML.includes('<small>累计出库</small><b>32 件</b>'), `Expected cum_out 32`);
  // 数量卡不受金额隐藏影响
  assert.ok(!view.innerHTML.includes('****'), 'Qty cards must remain readable even when money mask is default hidden');
  // 设置页卡片具备 data-set-scope="company"
  assert.ok(HTML.includes('id="setDashCards" data-set-scope="company"'), '#setDashCards must declare data-set-scope="company"');
});
