import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { verifyManifestData } from '../tools/verify-release-manifest.mjs';

const require = createRequire(import.meta.url);
const XLSX = require('../src/vendor/xlsx.full.min.js');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(rootDir, 'src/index.html'), 'utf8');

async function startServer(extraEnv = {}, preSeed = null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-reaudit-'));
  if (preSeed) preSeed(dir);
  const port = 23100 + Math.floor(Math.random() * 600);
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
    const api = async (method, p, body, tok = token) => {
      const r = await fetch(`${url}${p}`, {
        method,
        headers: { ...(tok ? { Authorization: `Bearer ${tok}` } : {}), 'Content-Type': 'application/json' },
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
    assert.equal((await api('PUT', '/api/settings', {
      ...(initData.settings || {}),
      modules: [...new Set([...curMods, 'sales', 'purchase', 'parties', 'inventory', 'products', 'finance', 'hr', 'agri', 'bom', 'production', 'projects'])],
    })).status, 200);
    const afterData = await getData();
    const wh = afterData.warehouses?.[0]?.id;
    let acct = afterData.accounts?.[0]?.id;
    if (!acct) {
      const aRes = await api('POST', '/api/accounts', { name: '现金', kind: '现金', opening: 100000 });
      assert.equal(aRes.status, 200);
      acct = aRes.body.id;
    }
    const gRole = await api('POST', '/api/roles', { name: '粮审员', perms: ['grain.approve', 'grain.create', 'grain.pay', 'inv.in', 'inv.out', 'inv.view', 'finance'] });
    await api('POST', '/api/users', { username: 'gr_app', name: '粮审', password: 'Password123!', roleId: gRole.body.id });
    const gAppTok = await loginAs('gr_app', 'Password123!');
    const approveGrain = async doc => {
      const r = await api('POST', `/api/graindocs/${doc.id}/approval`, { version: doc.version, action: 'approve', idempotencyKey: `ga-${doc.id}` }, gAppTok);
      assert.equal(r.status, 200, JSON.stringify(r.body));
      return r.body;
    };
    return {
      url, dir, token, api, getData, loginAs, wh, acct, approveGrain,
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

test('B-01: deleting sibling pending grain return forces live recompute & prevents 3005 over-restore', async () => {
  const s = await startServer();
  try {
    const { api, getData, wh, approveGrain } = s;
    const p = await api('POST', '/api/products', { sku: 'GB01-RE', name: '玉米B01', unit: 'kg', cost: 2, price: 3, stock: 3000, wh });
    const out = await api('POST', '/api/graindocs', {
      dir: 'out', date: todayStr(), farmerName: '粮站B01', productId: p.body.id, wh,
      grainType: 'dry', grossWeight: 1000, tareWeight: 0, moisture: 14, stdMoisture: 14, impurity: 0, unitPrice: 3,
    });
    assert.equal(out.status, 200);
    await approveGrain(out.body);

    const r1 = await api('POST', '/api/grain-returns', { outDocId: out.body.id, date: todayStr(), wh, grossWeight: 100, tareWeight: 0, returnWeight: 100, reason: '先建100' });
    assert.equal(r1.status, 200);
    const r2 = await api('POST', '/api/grain-returns', { outDocId: out.body.id, date: todayStr(), wh, grossWeight: 905, tareWeight: 0, returnWeight: 905, allowScaleDiff: true, scaleDiffReason: '复磅+5', reason: '再建905' });
    assert.equal(r2.status, 200);
    assert.equal(r2.body.baseReturnWeight, 900);
    assert.equal(r2.body.scaleSurplusWeight, 5);

    // Delete first pending 100
    assert.equal((await api('DELETE', `/api/grain-returns/${r1.body.id}`)).status, 200);

    // Approve second without confirmRecomputed -> 409 GRAIN_RETURN_SPLIT_CHANGED
    const needConfirm = await api('POST', `/api/grain-returns/${r2.body.id}/approve`, { idempotencyKey: 'b01-rc-no' });
    assert.equal(needConfirm.status, 409, JSON.stringify(needConfirm.body));
    assert.equal(needConfirm.body.code, 'GRAIN_RETURN_SPLIT_CHANGED');
    assert.equal(needConfirm.body.recomputed.baseReturnWeight, 905);
    assert.equal(needConfirm.body.recomputed.scaleSurplusWeight, 0);

    // Approve with confirmRecomputed: true -> base 905, surplus 0
    const ok = await api('POST', `/api/grain-returns/${r2.body.id}/approve`, { confirmRecomputed: true, idempotencyKey: 'b01-rc-yes' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.baseReturnWeight, 905);
    assert.equal(ok.body.scaleSurplusWeight, 0);
    assert.equal(ok.body.surplusStockQty, 0);

    // Subsequent return of 100 exceeds remaining 95 -> 409 (prevents 3005 over-restore!)
    const over = await api('POST', '/api/grain-returns', { outDocId: out.body.id, date: todayStr(), wh, grossWeight: 100, tareWeight: 0, returnWeight: 100, reason: '超退100' });
    assert.equal(over.status, 409);

    // Valid remaining 95 restores exact 3000 (not 3005)
    const r3 = await api('POST', '/api/grain-returns', { outDocId: out.body.id, date: todayStr(), wh, grossWeight: 95, tareWeight: 0, returnWeight: 95, reason: '余95' });
    assert.equal(r3.status, 200);
    assert.equal((await api('POST', `/api/grain-returns/${r3.body.id}/approve`, {})).status, 200);
    assert.equal((await getData()).products.find(x => x.id === p.body.id).stock, 3000);
  } finally { await s.close(); }
});

test('B-02: grain return preserves valid historical zero cost (never substitutes current weighted avg cost)', async () => {
  const s = await startServer();
  try {
    const { api, getData, wh, approveGrain } = s;
    const p = await api('POST', '/api/products', { sku: 'GB02-ZERO', name: '零成本粮', unit: 'kg', cost: 0, price: 3, stock: 3000, wh });
    const out = await api('POST', '/api/graindocs', {
      dir: 'out', date: todayStr(), farmerName: '粮站B02', productId: p.body.id, wh,
      grainType: 'dry', grossWeight: 1000, tareWeight: 0, moisture: 14, stdMoisture: 14, impurity: 0, unitPrice: 3,
    });
    assert.equal(out.status, 200);
    await approveGrain(out.body);

    // Later purchase at cost 10 lifts weighted average cost to ~3.333333
    assert.equal((await api('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: todayStr(), wh, items: [{ productId: p.body.id, qty: 1000, price: 10 }],
    })).status, 200);
    const pMid = (await getData()).products.find(x => x.id === p.body.id);
    assert.ok(pMid.cost > 3, `expected lifted cost > 3 got ${pMid.cost}`);

    // Full return of the zero-cost outbound MUST return at cost 0, NOT 3333.33!
    const ret = await api('POST', '/api/grain-returns', { outDocId: out.body.id, date: todayStr(), wh, grossWeight: 1000, tareWeight: 0, returnWeight: 1000, reason: '零成本全退' });
    assert.equal(ret.status, 200);
    const app = await api('POST', `/api/grain-returns/${ret.body.id}/approve`, {});
    assert.equal(app.status, 200, JSON.stringify(app.body));
    assert.equal(app.body.baseReturnCost, 0, `expected baseReturnCost 0 got ${app.body.baseReturnCost}`);
    const sd = (await getData()).stockDocs.find(d => d.id === app.body.stockDocId);
    assert.equal(sd.items[0].price, 0);
  } finally { await s.close(); }
});

test('B-03: sequential partial fixed-bundle returns block double-returning A2 and expose accurate bundle-batch-options', async () => {
  const s = await startServer();
  try {
    const { api, getData, wh } = s;
    const cust = await api('POST', '/api/customers', { name: '分退客户B03', phone: '13800000099' });
    const comp = await api('POST', '/api/products', { sku: 'CB03-RE', name: '子件A', unit: '个', cost: 10, price: 20, stock: 0, wh, batch: 1 });
    assert.equal((await api('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: todayStr(), wh,
      items: [
        { productId: comp.body.id, qty: 1, price: 10, batchNo: 'A1', expDate: '2028-01-01' },
        { productId: comp.body.id, qty: 1, price: 10, batchNo: 'A2', expDate: '2028-02-01' },
      ],
    })).status, 200);
    const bnd = await api('POST', '/api/products', { sku: 'BB03-RE', name: '套餐B03', unit: '套', cost: 10, price: 30, stock: 0, wh, isBundle: true });
    assert.equal((await api('PUT', `/api/products/${bnd.body.id}/bom`, { lines: [{ productId: comp.body.id, qty: 1 }] })).status, 200);
    const so = await api('POST', '/api/orders/sales', { partyId: cust.body.id, wh, date: todayStr(), items: [{ productId: bnd.body.id, qty: 2, price: 30 }] });
    assert.equal((await api('POST', `/api/orders/sales/${so.body.id}/ship`, {})).status, 200);

    // Partial return #1 specifying A2 x1
    const sr1 = await api('POST', '/api/orders/salesReturn', { partyId: cust.body.id, srcId: so.body.id, date: todayStr(), wh, items: [{ productId: bnd.body.id, qty: 1, price: 30 }] });
    assert.equal((await api('POST', `/api/orders/salesReturn/${sr1.body.id}/post`, { note: '退A2', bundleBatchAlloc: { 0: { [comp.body.id]: [{ no: 'A2', qty: 1 }] } } })).status, 200);

    // Partial return #2: bundle-batch-options should show ONLY A1 x1 remaining!
    const sr2 = await api('POST', '/api/orders/salesReturn', { partyId: cust.body.id, srcId: so.body.id, date: todayStr(), wh, items: [{ productId: bnd.body.id, qty: 1, price: 30 }] });
    const opts = await api('GET', `/api/orders/salesReturn/${sr2.body.id}/bundle-batch-options`);
    assert.equal(opts.status, 200, JSON.stringify(opts.body));
    assert.deepEqual(opts.body.lines[0].components[0].remBatches.map(b => `${b.no}:${b.qty}`), ['A1:1']);

    // Attempting to double-return A2 x1 MUST fail 409!
    const dupA2 = await api('POST', `/api/orders/salesReturn/${sr2.body.id}/post`, { note: '误重退A2', bundleBatchAlloc: { 0: { [comp.body.id]: [{ no: 'A2', qty: 1 }] } } });
    assert.equal(dupA2.status, 409, JSON.stringify(dupA2.body));

    // Returning A1 x1 succeeds and restores exact ['A1:1', 'A2:1']
    assert.equal((await api('POST', `/api/orders/salesReturn/${sr2.body.id}/post`, { note: '退A1', bundleBatchAlloc: { 0: { [comp.body.id]: [{ no: 'A1', qty: 1 }] } } })).status, 200);
    const docs = (await getData()).stockDocs.filter(d => d.dir === 'in' && d.type === '销售退货');
    assert.deepEqual(docs.flatMap(d => d.items.flatMap(i => (i.batches || []).map(b => `${b.no}:${b.qty}`))).sort(), ['A1:1', 'A2:1']);
  } finally { await s.close(); }
});

test('E-03: pageDailyReport with REAL orderCost aligns historical CNY sale cost into PHP (GP=400, NOT 750) and flags missing FX', () => {
  const curSrc = html.slice(html.indexOf('const CURRENCIES ='), html.indexOf('const pad ='));
  const ordSrc = html.slice(html.indexOf('const orderCost ='), html.indexOf('const orderGpRate ='));
  const fnSrc = html.slice(html.indexOf('function pageDailyReport()'), html.indexOf('function pageReports()'));

  const d0 = '2026-12-27';
  const els = new Map();
  const mkEl = () => ({ innerHTML: '', value: '', onclick: null, onchange: null });
  const getEl = sel => { if (!els.has(sel)) els.set(sel, mkEl()); return els.get(sel); };
  let exported = null;
  const ctx = {
    Date, Math, Number, String, Array, Object, Set, BigInt, Error,
    db: {
      settings: { currency: { sales: 'PHP', rate: 8 }, historicalRates: { PHP: 8 } },
      sales: [
        { id: 's1', date: d0, status: '已完成', currency: 'CNY', exchangeRate: 8, total: 100, items: [{ qty: 1, price: 100, cost: 50 }] },
        { id: 's2', date: d0, status: '已完成', currency: 'USD', total: 10, items: [{ qty: 1, price: 10, cost: 0 }] }, // missing USD FX
      ],
      salesReturns: [],
      purchases: [],
      stockDocs: [],
      finance: [],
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
    pageHead: (t, s, c) => `<h1>${t}</h1><p>${s}</p>${c}`,
    rptTabs: () => '',
    kpi: (t, v) => `<div>${t}:${v}</div>`,
    ic: () => '',
    toast: msg => { throw new Error(msg); },
    render: () => {},
    exportCSV: (name, head, rows) => { exported = { name, head, rows }; },
  };
  vm.createContext(ctx);
  vm.runInContext(curSrc + '\n' + ordSrc + '\n' + fnSrc, ctx);
  ctx.pageDailyReport();

  assert.ok(getEl('#view').innerHTML.includes('缺汇率'), 'UI must flag missing FX rate');
  getEl('#drExport').onclick();
  const r = exported.rows[0];
  assert.equal(r[exported.head.indexOf('销售额(PHP)')], '800.00'); // USD 10 NOT polluted into PHP!
  assert.equal(r[exported.head.indexOf('毛利(PHP)')], '400.00'); // 800 - (50 * 8) = 400 (NOT 750!)
  assert.equal(r[exported.head.indexOf('汇率状态')], '缺汇率(已成对排除)');
});

test('D-01: delayed replay of original create request after deleting project returns 410 and never resurrects project', async () => {
  const s = await startServer();
  try {
    const { api, getData } = s;
    const p = await api('POST', '/api/projects', { name: '墓碑验收项目', idempotencyKey: 'd01-create-tomb-1' });
    assert.equal(p.status, 200);
    assert.equal((await api('DELETE', `/api/projects/${p.body.id}`, { version: p.body.version, idempotencyKey: 'd01-del-tomb-1' })).status, 200);
    const replay = await api('POST', '/api/projects', { name: '墓碑验收项目', idempotencyKey: 'd01-create-tomb-1' });
    assert.equal(replay.status, 410, JSON.stringify(replay.body));
    assert.equal((await getData()).projects.length, 0);
  } finally { await s.close(); }
});

test('E-02: rounded 18-digit numeric cell (no scientific E) is rejected cleanly while 18-digit text & 000000123 pass', async () => {
  const s = await startServer();
  try {
    const snippet = html.slice(html.indexOf('const IMPORT_COLS ='), html.indexOf('function importOpen()'));
    const ctx = { XLSX, window: { XLSX }, customDefs: () => [], loadXLSX: async () => XLSX, NATIVE: false, saveFile: () => {}, exportCSV: () => {}, toast: () => {} };
    vm.createContext(ctx);
    vm.runInContext(snippet + '\nthis.IMPORT_COLS = IMPORT_COLS;', ctx);

    const ws = XLSX.utils.aoa_to_sheet([['商品编码', '商品名称', '条码'], [123456789012345680, '舍入数字SKU', 223456789012345660]]);
    ws['A2'].z = '000000000000000000'; ws['A2'].w = '123456789012345680';
    ws['C2'].z = '000000000000000000'; ws['C2'].w = '223456789012345660';
    const rows = ctx.sheetToRows(ctx.sheetToAoaPreserveCodes(XLSX, ws));
    assert.deepEqual([...rows[0]._unsafeCodeCols].sort(), ['barcode', 'sku']);
    const badRes = await s.api('POST', '/api/products/import', { rows, update: true });
    assert.equal(badRes.status, 400, JSON.stringify(badRes.body));

    // Exact 18-digit text code passes
    const okRes = await s.api('POST', '/api/products/import', { rows: [{ sku: '123456789012345678', name: '文本18位', barcode: '223456789012345679' }], update: true });
    assert.equal(okRes.status, 200, JSON.stringify(okRes.body));
  } finally { await s.close(); }
});

test('C-01: env XERP_SESSION_DAYS overrides existing config.json, POST /api/password uses MIN_PWD_LEN, and explicit * CORS works', async () => {
  const s = await startServer(
    { XERP_SESSION_DAYS: '1', XERP_MIN_PWD_LEN: '10', XERP_CORS_ORIGINS: '*' },
    dir => fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ port: 8686, host: '0.0.0.0', sessionDays: 7, allowPublicIpv6: false })),
  );
  try {
    const ping = await fetch(`${s.url}/api/ping`, { headers: { Origin: 'https://any.example' } });
    assert.equal(ping.headers.get('access-control-allow-origin'), '*');

    // Self password change enforces MIN_PWD_LEN=10
    const badPwd = await s.api('POST', '/api/password', { oldPassword: 'TestPassword123!', newPassword: 'short' });
    assert.equal(badPwd.status, 400);

    // Check session expiry in DB is ~1 day (not 7 days)
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(s.dir, 'erp.db'));
    const sess = db.prepare('SELECT expires FROM sessions LIMIT 1').get();
    db.close();
    const daysLeft = (sess.expires - Date.now()) / 864e5;
    assert.ok(daysLeft > 0.5 && daysLeft <= 1.05, `expected ~1 day expiry, got ${daysLeft}`);
  } finally { await s.close(); }
});

test('F-01 & F-02: required mobile fingerprint guard, unified release CI gate, and strict verifyManifestData', () => {
  const sh = fs.readFileSync(path.join(rootDir, 'android-mobile/build-mobile.sh'), 'utf8');
  const wf = fs.readFileSync(path.join(rootDir, '.github/workflows/android.yml'), 'utf8');
  assert.ok(wf.includes("IS_RELEASE: ${{ env.TAG != '' && 'true' || 'false' }}"));
  assert.ok(wf.includes('ANDROID_MOBILE_EXPECTED_SHA256'));
  assert.ok(wf.includes('verify-release-manifest.mjs --check-current'));

  const fpMatch = sh.match(/if \[\[ "\$\{XERP_REQUIRE_MOBILE_FINGERPRINT:-\}" == "1"[\s\S]*?exit 1\nfi/);
  assert.ok(fpMatch);
  const res = spawnSync('bash', ['-euo', 'pipefail', '-c', fpMatch[0]], { encoding: 'utf8', env: { PATH: process.env.PATH, XERP_REQUIRE_MOBILE_FINGERPRINT: '1' } });
  assert.notEqual(res.status, 0);

  // Strict F-02 negative cases
  const baseUpdates = JSON.parse(fs.readFileSync(path.join(rootDir, 'updates.json'), 'utf8'));
  const baseFnpack = JSON.parse(fs.readFileSync(path.join(rootDir, 'fnpack.json'), 'utf8'));
  const baseManifest = fs.readFileSync(path.join(rootDir, 'fnos/pkg/manifest'), 'utf8');
  assert.equal(verifyManifestData({ appVer: '3.1.0', updates: baseUpdates, fnpack: baseFnpack, manifest: baseManifest }).ok, true);

  const dupMobile = structuredClone(baseUpdates);
  dupMobile.packages.androidMobile = { ...dupMobile.packages.android };
  assert.equal(verifyManifestData({ appVer: '3.1.0', updates: dupMobile, fnpack: baseFnpack, manifest: baseManifest }).ok, false);

  const badCode = structuredClone(baseUpdates);
  badCode.packages.androidMobile.versionCode = 30008;
  assert.equal(verifyManifestData({ appVer: '3.1.0', updates: badCode, fnpack: baseFnpack, manifest: baseManifest }).ok, false);

  const oldFnpack = structuredClone(baseFnpack);
  oldFnpack.apps.xerp.releases['3.1.0'].packages.all.download_url = 'https://www.zhaoyoucai.xyz/downloads/xerp-3.0.8.fpk';
  assert.equal(verifyManifestData({ appVer: '3.1.0', updates: baseUpdates, fnpack: oldFnpack, manifest: baseManifest }).ok, false);
});

test('fid 375 & fid 376 & D-02 note-only lines: repair camera button present, expense PDF upload/privacy/cleanup', async () => {
  assert.ok(html.includes('data-act="agFiles" data-id="repairOrders|${esc(r.id)}"'), 'repair list missing 附件／拍照 button');
  assert.ok(html.includes('data-act="agFiles" data-id="repairOrders|${esc(o.id)}"'), 'repair detail missing 附件 / 拍照 button');
  assert.ok(html.includes('accept="image/*,application/pdf,.pdf"'), 'expModal missing PDF accept');
  assert.ok(html.includes("asDraft\n      ? (String(l.category || '').trim() || +l.amount || String(l.note || '').trim())"), 'expModal draft line filter drops note-only');

  const s = await startServer();
  try {
    const { api, getData, loginAs } = s;
    const role = await api('POST', '/api/roles', { name: '报销员工PDF', perms: ['expense'] });
    await api('POST', '/api/users', { username: 'pdf_u1', name: '报销人', password: 'Password123!', roleId: role.body.id });
    const uTok = await loginAs('pdf_u1', 'Password123!');

    // Save note-only draft expense
    const dr = await api('POST', '/api/expenses', { draft: true, date: todayStr(), reason: '', lines: [{ category: '', amount: 0, note: '滴滴电子发票待补金额' }] }, uTok);
    assert.equal(dr.status, 200);
    assert.equal(dr.body.lines[0].note, '滴滴电子发票待补金额');

    // Upload minimal valid PDF to draft expense
    const pdfB64 = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF').toString('base64');
    const up = await api('POST', `/api/document-files/expenses/${dr.body.id}`, {
      idempotencyKey: 'pdf-up-376-01',
      files: [{ name: 'invoice.pdf', mime: 'application/pdf', data: 'data:application/pdf;base64,' + pdfB64 }],
    }, uTok);
    assert.equal(up.status, 200, JSON.stringify(up.body));

    // Delete draft removes PDF attachment from documentFiles too
    assert.equal((await api('DELETE', `/api/expenses/${dr.body.id}`, undefined, uTok)).status, 200);
    assert.ok(!(await getData()).documentFiles.some(f => f.col === 'expenses' && f.recordId === dr.body.id));
  } finally { await s.close(); }
});
