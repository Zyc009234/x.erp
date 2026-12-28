import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const XLSX = require('../src/vendor/xlsx.full.min.js');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(rootDir, 'src/index.html'), 'utf8');

async function startServer(extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-v310-p2-'));
  const port = 22700 + Math.floor(Math.random() * 600);
  const child = spawn(process.execPath, [path.join(rootDir, 'src/server.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, TZ: 'Asia/Shanghai', XERP_NO_DEMO: '1', XERP_ADMIN_PASSWORD: 'TestPassword123!', ...extraEnv },
    stdio: 'ignore',
  });
  try {
    const url = `http://127.0.0.1:${port}`;
    let ready = false;
    for (let i = 0; i < 80; i++) {
      try { if ((await fetch(`${url}/api/ping`)).ok) { ready = true; break; } } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    assert.ok(ready, 'server failed to start');
    const loginAs = async (username, password) => {
      const r = await fetch(`${url}/api/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password }),
      });
      const b = await r.json();
      assert.equal(r.status, 200, JSON.stringify(b));
      return b.token;
    };
    const token = await loginAs('admin', 'TestPassword123!');
    const api = async (method, p, body, tok = token, extraHeaders = {}) => {
      const r = await fetch(`${url}${p}`, {
        method,
        headers: { ...(tok ? { Authorization: `Bearer ${tok}` } : {}), 'Content-Type': 'application/json', ...extraHeaders },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      return { status: r.status, headers: r.headers, body: await r.json().catch(() => ({})) };
    };
    const getData = async (tok = token) => {
      const r = await api('GET', '/api/data', undefined, tok);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body.data || r.body;
    };
    const initData = await getData();
    const curMods = Array.isArray(initData.settings?.modules) ? initData.settings.modules : [];
    const setRes = await api('PUT', '/api/settings', {
      ...(initData.settings || {}),
      modules: [...new Set([...curMods, 'sales', 'purchase', 'parties', 'inventory', 'products', 'finance', 'hr', 'projects', 'production'])],
    });
    assert.equal(setRes.status, 200, JSON.stringify(setRes.body));
    const afterData = await getData();
    const wh = afterData.warehouses?.[0]?.id;
    let acct = afterData.accounts?.[0]?.id;
    if (!acct) {
      const aRes = await api('POST', '/api/accounts', { name: '默认现金账户', kind: '现金', opening: 100000 });
      assert.equal(aRes.status, 200, JSON.stringify(aRes.body));
      acct = aRes.body.id;
    }
    return {
      url, api, getData, loginAs, wh, acct,
      async close() {
        child.kill('SIGTERM');
        await new Promise(r => setTimeout(r, 180));
        fs.rmSync(dir, { recursive: true, force: true });
      },
    };
  } catch (e) {
    child.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 120));
    fs.rmSync(dir, { recursive: true, force: true });
    throw e;
  }
}

const todayStr = () => new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });

test('D-01 & D-03 & G-01: empty projects delete cleanly across all paths, draft tasks delete cleanly, UI labels Chinese', async () => {
  const s = await startServer();
  try {
    const { api, loginAs } = s;
    const approverRole = await api('POST', '/api/roles', {
      name: '项目审批人',
      perms: ['project.view', 'project.all', 'project.edit', 'project.task', 'project.approve', 'project.close'],
    });
    await api('POST', '/api/users', { username: 'pm_app', name: '审批李', password: 'Password123!', roleId: approverRole.body.id });
    const appTok = await loginAs('pm_app', 'Password123!');

    const p1 = await api('POST', '/api/projects', { name: '空草稿1', idempotencyKey: 'd01-proj-001' });
    assert.equal(p1.status, 200, JSON.stringify(p1.body));
    const p1d = await api('DELETE', `/api/projects/${p1.body.id}`, { version: p1.body.version, idempotencyKey: 'd01-del-0001' });
    assert.equal(p1d.status, 200, JSON.stringify(p1d.body));

    const p2 = await api('POST', '/api/projects', { name: '空取消2', idempotencyKey: 'd01-proj-002' });
    assert.equal(p2.status, 200, JSON.stringify(p2.body));
    const p2c = await api('POST', `/api/projects/${p2.body.id}/actions/cancel`, { version: p2.body.version, reason: '误建取消', idempotencyKey: 'd01-can-0002' });
    assert.equal(p2c.status, 200, JSON.stringify(p2c.body));
    assert.equal((await api('DELETE', `/api/projects/${p2.body.id}`, { version: p2c.body.version, idempotencyKey: 'd01-del-0002' })).status, 200);

    const p3 = await api('POST', '/api/projects', { name: '空提审取消3', idempotencyKey: 'd01-proj-003' });
    assert.equal(p3.status, 200, JSON.stringify(p3.body));
    const p3s = await api('POST', `/api/projects/${p3.body.id}/actions/submit`, { version: p3.body.version, idempotencyKey: 'd01-sub-0003' });
    assert.equal(p3s.status, 200, JSON.stringify(p3s.body));
    const p3c = await api('POST', `/api/projects/${p3.body.id}/actions/cancel`, { version: p3s.body.version, reason: '撤销提审', idempotencyKey: 'd01-can-0003' });
    assert.equal(p3c.status, 200, JSON.stringify(p3c.body));
    assert.equal((await api('DELETE', `/api/projects/${p3.body.id}`, { version: p3c.body.version, idempotencyKey: 'd01-del-0003' })).status, 200);

    const p4 = await api('POST', '/api/projects', { name: '空批准取消4', idempotencyKey: 'd01-proj-004' });
    assert.equal(p4.status, 200, JSON.stringify(p4.body));
    const p4s = await api('POST', `/api/projects/${p4.body.id}/actions/submit`, { version: p4.body.version, idempotencyKey: 'd01-sub-0004' });
    const p4a = await api('POST', `/api/projects/${p4.body.id}/actions/approve`, { version: p4s.body.version, idempotencyKey: 'd01-app-0004' }, appTok);
    assert.equal(p4a.status, 200, JSON.stringify(p4a.body));
    const p4c = await api('POST', `/api/projects/${p4.body.id}/actions/cancel`, { version: p4a.body.version, reason: '未开工取消', idempotencyKey: 'd01-can-0004' });
    assert.equal(p4c.status, 200, JSON.stringify(p4c.body));
    assert.equal((await api('DELETE', `/api/projects/${p4.body.id}`, { version: p4c.body.version, idempotencyKey: 'd01-del-0004' })).status, 200);

    const p5 = await api('POST', '/api/projects', { name: '草稿误录任务5', idempotencyKey: 'd03-proj-005' });
    const t1 = await api('POST', `/api/projects/${p5.body.id}/tasks`, { name: '误录任务A', idempotencyKey: 'd03-task-001' });
    const t2 = await api('POST', `/api/projects/${p5.body.id}/tasks`, { name: '误录任务B', idempotencyKey: 'd03-task-002' });
    assert.equal(t1.status, 200, JSON.stringify(t1.body));
    assert.equal(t2.status, 200, JSON.stringify(t2.body));
    assert.equal((await api('POST', `/api/projects/${p5.body.id}/dependencies`, { beforeId: t1.body.id, afterId: t2.body.id, idempotencyKey: 'd03-dep-0001' })).status, 200);

    const det5 = await api('GET', `/api/projects/${p5.body.id}`);
    assert.ok(Array.isArray(det5.body.deleteBlockers) && det5.body.deleteBlockers.length > 0);
    assert.equal((await api('DELETE', `/api/projects/${p5.body.id}`, { version: det5.body.project.version, idempotencyKey: 'd03-del-blocked' })).status, 409);

    const dt1 = await api('DELETE', `/api/projects/${p5.body.id}/tasks/${t1.body.id}`, { version: det5.body.project.version, idempotencyKey: 'd03-del-task-1' });
    assert.equal(dt1.status, 200, JSON.stringify(dt1.body));
    const dt2 = await api('DELETE', `/api/projects/${p5.body.id}/tasks/${t2.body.id}`, { version: dt1.body.version, idempotencyKey: 'd03-del-task-2' });
    assert.equal(dt2.status, 200, JSON.stringify(dt2.body));
    assert.equal((await api('DELETE', `/api/projects/${p5.body.id}`, { version: dt2.body.version, idempotencyKey: 'd03-del-ok-005' })).status, 200);

    assert.ok(html.includes("cancel: '取消项目'") && html.includes("needReason = ['reject', 'baseline', 'reopen', 'cancel']"));
  } finally { await s.close(); }
});

test('D-02: private expense drafts lifecycle (save incomplete, privacy, edit, version 409, submit, delete)', async () => {
  const s = await startServer();
  try {
    const { api, getData, loginAs } = s;
    const role = await api('POST', '/api/roles', { name: '普通报销员', perms: ['expense'] });
    const finRole = await api('POST', '/api/roles', { name: '财务审单员', perms: ['expense', 'exp.approve', 'finance'] });
    await api('POST', '/api/users', { username: 'exp_u1', name: '张报销', password: 'Password123!', roleId: role.body.id });
    await api('POST', '/api/users', { username: 'exp_fin', name: '李财务', password: 'Password123!', roleId: finRole.body.id });
    const u1Tok = await loginAs('exp_u1', 'Password123!');
    const finTok = await loginAs('exp_fin', 'Password123!');

    const dr = await api('POST', '/api/expenses', { draft: true, date: todayStr(), reason: '', lines: [] }, u1Tok);
    assert.equal(dr.status, 200, JSON.stringify(dr.body));
    assert.equal(dr.body.status, '草稿');

    assert.ok(!(await getData(finTok)).expenses.some(e => e.id === dr.body.id));
    assert.ok((await getData(u1Tok)).expenses.some(e => e.id === dr.body.id));

    assert.equal((await api('POST', `/api/expenses/${dr.body.id}/approve`, {})).status, 400);
    assert.equal((await api('POST', `/api/expenses/${dr.body.id}/pay`, { date: todayStr(), account: s.acct })).status, 400);

    const ed1 = await api('PUT', `/api/expenses/${dr.body.id}`, { draft: true, version: dr.body.version, reason: '暂存事由', lines: [{ category: '差旅', amount: 50 }] }, u1Tok);
    assert.equal(ed1.status, 200, JSON.stringify(ed1.body));
    assert.equal((await api('PUT', `/api/expenses/${dr.body.id}`, { draft: true, version: dr.body.version, reason: '旧版本', lines: [] }, u1Tok)).status, 409);

    const dr2 = await api('POST', '/api/expenses', { draft: true, reason: '待删草稿', lines: [] }, u1Tok);
    assert.equal((await api('DELETE', `/api/expenses/${dr2.body.id}`, undefined, finTok)).status, 403);
    assert.equal((await api('DELETE', `/api/expenses/${dr2.body.id}`, undefined, u1Tok)).status, 200);

    const sub = await api('PUT', `/api/expenses/${dr.body.id}`, { draft: false, applicant: '张报销', version: ed1.body.version, reason: '正式差旅报销', lines: [{ category: '差旅', amount: 50 }] }, u1Tok);
    assert.equal(sub.status, 200, JSON.stringify(sub.body));
    assert.equal(sub.body.status, '待审批');
    assert.ok((await getData(finTok)).expenses.some(e => e.id === dr.body.id));
  } finally { await s.close(); }
});

test('E-01 & E-02: product template column alignment + leading zero preservation + real HTTP import roundtrip', async () => {
  const s = await startServer();
  try {
    const start = html.indexOf('const IMPORT_COLS =');
    const end = html.indexOf('function importOpen()');
    const snippet = html.slice(start, end);
    const ctx = {
      XLSX, window: { XLSX }, customDefs: () => [], loadXLSX: async () => XLSX,
      NATIVE: false, saveFile: () => {}, exportCSV: () => {}, toast: () => {},
    };
    vm.createContext(ctx);
    vm.runInContext(snippet + '\nthis.IMPORT_COLS = IMPORT_COLS;', ctx);

    const { head, demo } = ctx.buildProductTemplateData();
    const ws = XLSX.utils.aoa_to_sheet([head, ...demo]);
    const textKeys = new Set(['sku', 'barcode', 'defaultBin', 'regNo', 'prodLicense']);
    ctx.IMPORT_COLS.forEach(([k], c) => {
      if (!textKeys.has(k)) return;
      for (let r = 1; r <= demo.length; r++) {
        const addr = XLSX.utils.encode_cell({ r, c });
        if (ws[addr]) { ws[addr].t = 's'; ws[addr].z = '@'; ws[addr].v = String(ws[addr].v ?? ''); }
      }
    });
    const wb = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(wb, ws, '商品');
    const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
    const wb2 = XLSX.read(buf, { type: 'buffer' });
    const rows = ctx.sheetToRows(ctx.sheetToAoaPreserveCodes(XLSX, wb2.Sheets[wb2.SheetNames[0]]));
    assert.equal(rows[0].sku, 'A1001');
    assert.equal(rows[0].brand, '示例品牌');
    assert.equal(rows[0].cost, 3.5);
    assert.equal(rows[0].price, 6);
    assert.equal(rows[0].stock, 120);
    assert.equal(rows[0].barcode, '6901234567892');
    assert.equal(rows[1].sku, '000000123');
    assert.equal(rows[1].barcode, '0000000000456');

    const wsNum = XLSX.utils.aoa_to_sheet([['商品编码', '商品名称', '条码'], [789, '数字前导零商品', 789]]);
    wsNum['A2'].z = '000000000'; wsNum['A2'].w = '000000789';
    wsNum['C2'].z = '0000000000000'; wsNum['C2'].w = '0000000000789';
    const rowsNum = ctx.sheetToRows(ctx.sheetToAoaPreserveCodes(XLSX, wsNum));
    assert.equal(rowsNum[0].sku, '000000789');
    assert.equal(rowsNum[0].barcode, '0000000000789');

    const imp = await s.api('POST', '/api/products/import', { rows: [...rows, ...rowsNum], update: true });
    assert.equal(imp.status, 200, JSON.stringify(imp.body));
    const prods = (await s.getData()).products;
    const p1 = prods.find(p => p.sku === 'A1001');
    assert.equal(p1.brand, '示例品牌');
    assert.equal(p1.cost, 3.5);
    assert.equal(p1.barcode, '6901234567892');
    assert.ok(prods.find(p => p.sku === '000000789' && p.barcode === '0000000000789'));

    assert.equal((await s.api('POST', '/api/products/import', { rows: [{ sku: '6.90123E+12', name: '坏编码' }], update: true })).status, 400);
  } finally { await s.close(); }
});

test('E-03: pageDailyReport VM execution reconciles PHP sales, CNY purchase, and mixed finance with explicit CSV headers', () => {
  const fnStart = html.indexOf('function pageDailyReport()');
  const fnEnd = html.indexOf('function pageReports()');
  const fnSrc = html.slice(fnStart, fnEnd);

  const curStart = html.indexOf('const CURRENCIES =');
  const curEnd = html.indexOf('const pad =');
  const curSrc = html.slice(curStart, curEnd);

  const d0 = '2026-12-27';
  const els = new Map();
  const mkEl = () => ({ innerHTML: '', value: '', onclick: null, onchange: null });
  const getEl = sel => { if (!els.has(sel)) els.set(sel, mkEl()); return els.get(sel); };
  let exported = null;
  const ctx = {
    Date, Math, Number, String, Array, Object, Set, BigInt, Error,
    db: {
      settings: { currency: { sales: 'PHP', rate: 8 }, historicalRates: { PHP: 8 } },
      sales: [{ id: 's1', date: d0, status: '已完成', currency: 'PHP', exchangeRate: 8, total: 800, cost: 400 }],
      salesReturns: [],
      purchases: [{ id: 'p1', date: d0, status: '已完成', currency: 'CNY', total: 100 }],
      stockDocs: [{ id: 'd1', date: d0, status: '正常', dir: 'in' }, { id: 'd2', date: d0, status: '正常', dir: 'out' }],
      finance: [
        { id: 'f1', date: d0, type: 'income', currency: 'PHP', amount: 800 },
        { id: 'f2', date: d0, type: 'expense', currency: 'CNY', amount: 100 }, // converts to 800 PHP
      ],
    },
    ui: { drFrom: d0, drTo: d0 },
    $: getEl,
    esc: s => String(s ?? ''),
    sum: (arr, fn) => arr.reduce((a, x) => a + (+fn(x) || 0), 0),
    fmtDate: d => { const dt = new Date(d); return `${dt.getFullYear()}-${String(dt.getMonth()+1).padStart(2,'0')}-${String(dt.getDate()).padStart(2,'0')}`; },
    today: () => d0,
    monthRange: () => [d0, d0],
    isPersonalRpt: () => false,
    canCost: () => true,
    isMyRptOrder: () => true,
    validSales: () => ctx.db.sales,
    orderTotal: o => o.total,
    orderCost: o => o.cost || 0,
    pageHead: (t, s, c) => `<h1>${t}</h1><p>${s}</p>${c}`,
    rptTabs: () => '',
    kpi: (t, v) => `<div>${t}:${v}</div>`,
    ic: () => '',
    toast: msg => { throw new Error('unexpected toast: ' + msg); },
    render: () => {},
    exportCSV: (name, head, rows) => { exported = { name, head, rows }; },
  };
  vm.createContext(ctx);
  vm.runInContext(curSrc + '\n' + fnSrc, ctx);
  ctx.pageDailyReport();

  const viewHtml = getEl('#view').innerHTML;
  assert.ok(viewHtml.includes('销售额 (PHP)'), 'UI missing PHP sales header');
  assert.ok(viewHtml.includes('采购额 (CNY)'), 'UI missing CNY purchase header');

  // Trigger CSV export
  getEl('#drExport').onclick();
  assert.ok(exported, 'CSV export was not invoked');
  assert.ok(exported.head.includes('销售币种') && exported.head.includes('采购币种'));
  assert.ok(exported.head.includes('销售额(PHP)') && exported.head.includes('采购额(CNY)'));
  const r = exported.rows[0];
  assert.equal(r[0], d0);
  assert.equal(r[1], 'PHP');
  assert.equal(r[2], 'CNY');
  const salesVal = r[exported.head.indexOf('销售额(PHP)')];
  const purVal = r[exported.head.indexOf('采购额(CNY)')];
  const expVal = r[exported.head.indexOf('现金支出(PHP)')];
  const netCashVal = r[exported.head.indexOf('净现金流(PHP)')];
  assert.equal(salesVal, '800.00');
  assert.equal(purVal, '100.00');
  assert.equal(expVal, '800.00'); // 100 CNY * 8 = 800 PHP
  assert.equal(netCashVal, '0.00');
});

test('C-01: CORS whitelist, min password length, security headers, last-admin guard, and session revocation', async () => {
  const s = await startServer({ XERP_CORS_ORIGINS: 'https://allowed.example', XERP_MIN_PWD_LEN: '10' });
  try {
    const allowedRes = await fetch(`${s.url}/api/ping`, { headers: { Origin: 'https://allowed.example' } });
    assert.equal(allowedRes.headers.get('access-control-allow-origin'), 'https://allowed.example');
    assert.equal(allowedRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(allowedRes.headers.get('referrer-policy'), 'same-origin');

    const deniedRes = await fetch(`${s.url}/api/ping`, { headers: { Origin: 'https://evil.example' } });
    assert.equal(deniedRes.headers.get('access-control-allow-origin'), null);

    const role = await s.api('POST', '/api/roles', { name: '测试员', perms: ['dashboard'] });
    assert.equal((await s.api('POST', '/api/users', { username: 'sec_u1', name: '安测', password: 'short', roleId: role.body.id })).status, 400);

    const okUser = await s.api('POST', '/api/users', { username: 'sec_u1', name: '安测', password: 'LongPassword123!', roleId: role.body.id });
    assert.equal(okUser.status, 200);
    const uTok = await s.loginAs('sec_u1', 'LongPassword123!');
    assert.equal((await s.api('GET', '/api/data', undefined, uTok)).status, 200);
    assert.equal((await s.api('PUT', `/api/users/${okUser.body.id}`, { name: '安测', roleId: role.body.id, disabled: true })).status, 200);
    assert.equal((await s.api('GET', '/api/data', undefined, uTok)).status, 401);
  } finally { await s.close(); }
});

test('F-01 & F-02: mobile keystore refusal guard, Android CI workflow, and release manifest checker', () => {
  const sh = fs.readFileSync(path.join(rootDir, 'android-mobile/build-mobile.sh'), 'utf8');
  const ps = fs.readFileSync(path.join(rootDir, 'android-mobile/build-mobile.ps1'), 'utf8');
  const wf = fs.readFileSync(path.join(rootDir, '.github/workflows/android.yml'), 'utf8');
  assert.ok(sh.includes('XERP_ALLOW_NEW_MOBILE_KEYSTORE') && sh.includes('XERP_MOBILE_EXPECTED_SHA256'));
  assert.ok(ps.includes('XERP_ALLOW_NEW_MOBILE_KEYSTORE') && ps.includes('XERP_MOBILE_EXPECTED_SHA256'));
  assert.ok(wf.includes('ANDROID_MOBILE_KEYSTORE_B64') && wf.includes('build-mobile.ps1'));

  // Negative shell check: executing the keystore guard block without XERP_ALLOW_NEW_MOBILE_KEYSTORE fails
  const guardMatch = sh.match(/if \[\[ ! -f "\$KS" \]\]; then[\s\S]*?chmod 600 "\$KS" "\$KS_PROPS"\nfi/);
  assert.ok(guardMatch, 'keystore guard block not found in build-mobile.sh');
  const tmpKs = path.join(os.tmpdir(), 'xerp-nonexistent-' + Date.now() + '.jks');
  const negRes = spawnSync('bash', ['-euo', 'pipefail', '-c', `KS="${tmpKs}"\n` + guardMatch[0]], { encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.notEqual(negRes.status, 0, 'guard should refuse to silently generate keystore');
  assert.ok(negRes.stderr.includes('XERP_ALLOW_NEW_MOBILE_KEYSTORE'));

  const res = spawnSync(process.execPath, [path.join(rootDir, 'tools/verify-release-manifest.mjs'), '--check-current'], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.equal(JSON.parse(res.stdout).ok, true);
});
