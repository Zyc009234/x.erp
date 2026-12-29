import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

function makeEd25519() {
  return crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

function startMockRedeem(privKeyPem, validCodes) {
  const used = new Map();
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/redeem') { res.writeHead(404); return res.end(); }
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const b = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const code = String(b.code || '').toUpperCase();
        const iid = String(b.installId || '').toLowerCase();
        const feat = validCodes[code];
        const send = (st, obj) => {
          res.writeHead(st, { 'Content-Type': 'application/json; charset=utf-8' });
          res.end(JSON.stringify(obj));
        };
        if (!feat) return send(404, { ok: false, error: '激活码不存在' });
        if (used.has(code) && used.get(code) !== iid) return send(409, { ok: false, error: '该激活码已被其他设备激活' });
        used.set(code, iid);
        const payload = JSON.stringify({ installId: iid, feature: feat, code, issuedAt: new Date().toISOString() });
        const sig = crypto.sign(null, Buffer.from(payload, 'utf8'), privKeyPem).toString('base64');
        send(200, { ok: true, feature: feat, payload, sig });
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}/redeem`, used }));
  });
}

import net from 'node:net';
function freePort() {
  return new Promise(resolve => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}
async function startServer(dataDir, extraEnv = {}) {
  const port = await freePort();
  return new Promise((resolve, reject) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'src/server.js'), '--data', dataDir, '--port', String(port)], {
      env: { ...process.env, XERP_DEMO: '0', XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '', ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let out = '', err = '';
    const timer = setTimeout(() => { p.kill(); reject(new Error('server timeout: ' + out + '\n' + err)); }, 15000);
    p.stdout.on('data', c => {
      out += c.toString();
      if (out.includes(String(port))) {
        clearTimeout(timer);
        const base = `http://127.0.0.1:${port}`;
        resolve({ proc: p, base, stop: () => new Promise(r => { if (p.exitCode !== null) return r(); const t = setTimeout(() => { try { p.kill('SIGKILL'); } catch {} r(); }, 2000); p.once('exit', () => { clearTimeout(t); r(); }); try { p.kill('SIGTERM'); } catch { clearTimeout(t); r(); } }) });
      }
    });
    p.stderr.on('data', c => { err += c.toString(); });
    p.once('exit', code => { clearTimeout(timer); reject(new Error('server exited ' + code + ': ' + err + out)); });
  });
}

async function req(base, method, p, body, token) {
  const res = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = {};
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: res.status, data };
}

test('Generic design: no hardcoded customer name in workspace profile logic', () => {
  const serverSrc = fs.readFileSync(path.join(ROOT, 'src/server.js'), 'utf8');
  const htmlSrc = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');
  const wpBlock = serverSrc.slice(serverSrc.indexOf('const WORKSPACE_PROFILES ='), serverSrc.indexOf('function prefMatchBlocked('));
  assert.ok(wpBlock.includes('inventory_lite') && wpBlock.includes('mod_inventory_lite'));
  assert.doesNotMatch(wpBlock, /瑞星/);
  const htmlWpBlock = htmlSrc.slice(htmlSrc.indexOf('const activeWp ='), htmlSrc.indexOf('function unitManage()'));
  assert.doesNotMatch(htmlWpBlock, /瑞星/);
});

test('Workspace profile activation: redeem, hideDonate, data scrub, API 403, roles, toggle, deactivate, installId binding', async () => {
  const keys = makeEd25519();
  const CODE_OK = 'XP-ABCD-EFGH-JKLM';
  const CODE_WRONG_BIND = 'XP-WRNG-BIND-TEST';
  const mock = await startMockRedeem(keys.privateKey, {
    [CODE_OK]: 'mod_inventory_lite',
    [CODE_WRONG_BIND]: 'mod_inventory_lite',
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-wp-test-'));
  let app = await startServer(tmpDir, {
    XERP_FEATURE_PUBKEY: keys.publicKey,
    XERP_REDEEM_URL: mock.url,
  });

  try {
    // 1. Unactivated baseline: hideDonate=false, full modules intact
    const ping0 = await req(app.base, 'GET', '/api/ping');
    assert.equal(ping0.status, 200);
    assert.equal(ping0.data.hideDonate, false);

    const loginAdmin = await req(app.base, 'POST', '/api/login', { username: 'admin', password: 'admin123' });
    assert.equal(loginAdmin.status, 200);
    const admTok = loginAdmin.data.token;

    // Enable all modules & seed historical records across hidden and allowed modules
    const enableAll = await req(app.base, 'PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'hr', 'production', 'bom', 'projects', 'reports'],
    }, admTok);
    assert.equal(enableAll.status, 200);

    const p1 = await req(app.base, 'POST', '/api/products', { name: '测试钢材', sku: 'ST-01', unit: 'kg', price: 10, cost: 6, stock: 50 }, admTok);
    assert.equal(p1.status, 200, JSON.stringify(p1.data));
    const pid = p1.data.id;

    const c1 = await req(app.base, 'POST', '/api/customers', { name: '老客户甲', phone: '13800001111' }, admTok);
    assert.equal(c1.status, 200, JSON.stringify(c1.data));
    const s1 = await req(app.base, 'POST', '/api/orders/sales', { partyId: c1.data.id, date: '2026-12-28', items: [{ productId: pid, qty: 2, price: 10 }] }, admTok);
    assert.equal(s1.status, 200, JSON.stringify(s1.data));
    const f1 = await req(app.base, 'POST', '/api/finance', { date: '2026-12-28', type: 'income', category: '其他收入', amount: 100 }, admTok);
    assert.equal(f1.status, 200, JSON.stringify(f1.data));
    const e1 = await req(app.base, 'POST', '/api/employees', { name: '张三', no: 'E001', dept: '仓储部', position: '仓管', joinDate: '2026-01-01', status: '在职' }, admTok);
    assert.equal(e1.status, 200, JSON.stringify(e1.data));

    // Create non-admin outbound user (r_out)
    const uOut = await req(app.base, 'POST', '/api/users', { username: 'outuser', name: '出库小李', password: 'password123', roleId: 'r_out' }, admTok);
    assert.equal(uOut.status, 200, JSON.stringify(uOut.data));
    const loginOut = await req(app.base, 'POST', '/api/login', { username: 'outuser', password: 'password123' });
    assert.equal(loginOut.status, 200);
    const outTok = loginOut.data.token;

    // Create read-only user (r_read)
    const uRead = await req(app.base, 'POST', '/api/users', { username: 'readuser', name: '查看员', password: 'password123', roleId: 'r_read' }, admTok);
    assert.equal(uRead.status, 200, JSON.stringify(uRead.data));
    const loginRead = await req(app.base, 'POST', '/api/login', { username: 'readuser', password: 'password123' });
    assert.equal(loginRead.status, 200);
    const readTok = loginRead.data.token;

    // Verify unactivated /api/data includes sales/finance/customers
    const d0 = await req(app.base, 'GET', '/api/data', undefined, admTok);
    assert.equal(d0.status, 200);
    assert.equal(d0.data.settings.hideDonate, false);
    assert.equal(d0.data.settings.workspaceProfile.enabled, false);
    assert.equal(d0.data.data.sales.length, 1);
    assert.equal(d0.data.data.finance.length, 1);
    assert.equal(d0.data.data.customers.length, 1);

    // 2. Non-admin cannot redeem, toggle, or deactivate
    assert.equal((await req(app.base, 'POST', '/api/settings/redeem', { code: CODE_OK }, outTok)).status, 403);
    assert.equal((await req(app.base, 'PUT', '/api/settings/workspace-profile', { enabled: false }, outTok)).status, 403);
    assert.equal((await req(app.base, 'PUT', '/api/settings/workspace-profile', { action: 'deactivate', feature: 'mod_inventory_lite' }, outTok)).status, 403);

    // 3. Invalid code format & unknown code rejected
    assert.equal((await req(app.base, 'POST', '/api/settings/redeem', { code: 'BAD' }, admTok)).status, 400);
    assert.equal((await req(app.base, 'POST', '/api/settings/redeem', { code: 'XP-ZZZZ-ZZZZ-ZZZZ' }, admTok)).status, 404);

    // 4. Activate mod_inventory_lite via mock redeem server
    const red = await req(app.base, 'POST', '/api/settings/redeem', { code: CODE_OK }, admTok);
    assert.equal(red.status, 200, JSON.stringify(red.data));
    assert.equal(red.data.ok, true);
    assert.equal(red.data.feature, 'mod_inventory_lite');
    assert.equal(red.data.hideDonate, true);
    assert.equal(red.data.workspaceProfile.id, 'inventory_lite');
    assert.equal(red.data.workspaceProfile.enabled, true);

    // Same code from another installId must be rejected by mock server (one-time machine binding)
    const otherRes = await fetch(mock.url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: CODE_OK, installId: 'f'.repeat(32) }) });
    assert.equal(otherRes.status, 409);

    // 5. /api/ping now returns hideDonate=true (hides login donate link BEFORE login!)
    const ping1 = await req(app.base, 'GET', '/api/ping');
    assert.equal(ping1.status, 200);
    assert.equal(ping1.data.hideDonate, true);

    // 6. /api/data scrubs ALL hidden module collections (even for admin & with stale X-Data-Hash)
    const d1 = await req(app.base, 'GET', '/api/data', undefined, admTok);
    assert.equal(d1.status, 200);
    assert.equal(d1.data.settings.hideDonate, true);
    assert.equal(d1.data.settings.workspaceProfile.enabled, true);
    assert.equal(d1.data.settings.workspaceProfile.active.id, 'inventory_lite');
    assert.deepEqual(d1.data.settings.modules.sort(), ['dashboard', 'hr', 'inventory', 'products', 'purchase', 'reports']);
    for (const hiddenCol of ['sales', 'salesReturns', 'customers', 'finance', 'partyPayments', 'expenses', 'advances', 'invoices', 'productionOrders', 'outsourceOrders', 'payrolls', 'attendance', 'leaves', 'projects', 'contracts', 'repairOrders', 'engJobs', 'grainDocs', 'adminSeals', 'adminVehicles', 'schedules', 'todos']) {
      assert.deepEqual(d1.data.data[hiddenCol], [], `Expected ${hiddenCol} scrubbed to []`);
    }
    assert.equal(d1.data.data.products.length, 1);
    assert.equal(d1.data.data.employees.length, 1);
    assert.equal(d1.data.data.warehouses.length >= 1, true);
    assert.deepEqual(d1.data.settings.workspaceProfile.active.rptTabs, ['overview', 'daily', 'procurement']);

    // 7. Direct API calls to hidden modules return 403 even for admin
    const blockedCases = [
      ['POST', '/api/finance'],
      ['PUT', '/api/finance/' + f1.data.id],
      ['DELETE', '/api/finance/' + f1.data.id],
      ['GET', '/api/accounts/balances'],
      ['POST', '/api/expenses'],
      ['GET', '/api/invoices/pending'],
      ['GET', '/api/accounting/books'],
      ['GET', '/api/production-orders'],
      ['GET', '/api/mes/workorders'],
      ['POST', '/api/projects'],
      ['GET', '/api/orders/sales'],
      ['GET', '/api/orders/salesReturn'],
      ['GET', '/api/order-drafts?kind=sales'],
      ['POST', '/api/customers'],
      ['POST', '/api/payrolls/generate'],
      ['POST', '/api/attendance'],
      ['POST', '/api/leaves'],
      ['POST', '/api/admin/seals'],
      ['POST', '/api/admin/vehicles'],
      ['GET', '/api/cloud/status'],
      ['GET', '/api/feedback'],
      ['GET', '/api/reports/customer-contribution'],
      ['GET', '/api/document-files/sales/s1'],
      ['POST', '/api/schedules'],
      ['POST', '/api/todos'],
    ];
    for (const [m, p] of blockedCases) {
      const r = await req(app.base, m, p, m === 'POST' ? {} : undefined, admTok);
      assert.equal(r.status, 403, `Expected 403 for ${m} ${p}, got ${r.status}: ${JSON.stringify(r.data)}`);
    }

    // Direct manual module override blocked while profile active
    assert.equal((await req(app.base, 'PUT', '/api/settings', { modules: ['inventory', 'sales'] }, admTok)).status, 400);

    // 8. Allowed dashboard, purchase, reports, inventory & basic data APIs continue to work per role!
    assert.equal((await req(app.base, 'PUT', '/api/settings', { dashboardCards: ['month_in', 'month_out', 'cum_in', 'cum_out'] }, admTok)).status, 200);
    const sup = await req(app.base, 'POST', '/api/suppliers', { name: '测试供应商A', phone: '13900001111' }, admTok);
    assert.equal(sup.status, 200, JSON.stringify(sup.data));
    const tdStr = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
    const po = await req(app.base, 'POST', '/api/orders/purchase', { partyId: sup.data.id, date: tdStr, items: [{ productId: pid, qty: 5, price: 6 }] }, admTok);
    assert.equal(po.status, 200, JSON.stringify(po.data));
    assert.equal((await req(app.base, 'GET', '/api/orders/purchase', undefined, admTok)).status, 200);
    assert.equal((await req(app.base, 'GET', '/api/purchase-requests', undefined, admTok)).status, 200);
    assert.equal((await req(app.base, 'GET', '/api/reports/purchase-plan-board', undefined, admTok)).status, 200);
    assert.equal((await req(app.base, 'GET', '/api/document-files/purchases/' + po.data.id, undefined, admTok)).status, 200);
    assert.equal((await req(app.base, 'PUT', '/api/settings', { defaultUnit: '件', basicDicts: { units: [{ name: '箱', code: '', note: '包装单位' }] } }, admTok)).status, 200);
    const rk = await req(app.base, 'POST', '/api/stockdocs', { dir: 'in', type: '期初入库', date: tdStr, wh: 'w1', items: [{ productId: pid, qty: 10, price: 6 }] }, admTok);
    assert.equal(rk.status, 200, JSON.stringify(rk.data));
    const ck = await req(app.base, 'POST', '/api/stockdocs', { dir: 'out', type: '领料出库', date: tdStr, wh: 'w1', items: [{ productId: pid, qty: 3 }] }, outTok);
    assert.equal(ck.status, 200, JSON.stringify(ck.data));
    assert.equal((await req(app.base, 'GET', '/api/reports/material-summary', undefined, admTok)).status, 200);
    assert.equal((await req(app.base, 'GET', '/api/reports/dept-consumption', undefined, admTok)).status, 200);
    // Role restriction: r_out cannot edit settings or create products
    assert.equal((await req(app.base, 'PUT', '/api/settings', { defaultUnit: '吨' }, outTok)).status, 403);
    assert.equal((await req(app.base, 'POST', '/api/products', { name: '越权商品', unit: '个' }, outTok)).status, 403);
    // Role restriction: r_read cannot create outbound doc
    assert.equal((await req(app.base, 'POST', '/api/stockdocs', { dir: 'out', type: '领料出库', date: tdStr, wh: 'w1', items: [{ productId: pid, qty: 1 }] }, readTok)).status, 403);

    // 9. Temporary disable restores full modules, historical data, APIs & hideDonate=false (cert preserved)
    const off = await req(app.base, 'PUT', '/api/settings/workspace-profile', { enabled: false }, admTok);
    assert.equal(off.status, 200);
    assert.equal(off.data.hideDonate, false);
    assert.equal((await req(app.base, 'GET', '/api/ping')).data.hideDonate, false);
    const dOff = await req(app.base, 'GET', '/api/data', undefined, admTok);
    assert.equal(dOff.data.data.sales.length, 1, 'Historical sales restored without data loss');
    assert.equal(dOff.data.data.finance.length, 1, 'Historical finance restored without data loss');
    assert.equal(dOff.data.data.customers.length, 1, 'Historical customers restored without data loss');
    assert.equal(dOff.data.settings.workspaceProfile.unlocked.length, 1, 'Cert still retained after temp disable');

    // 10. Offline re-enable works without hitting redeem server
    const on = await req(app.base, 'PUT', '/api/settings/workspace-profile', { enabled: true, profileId: 'inventory_lite' }, admTok);
    assert.equal(on.status, 200);
    assert.equal(on.data.hideDonate, true);
    assert.equal((await req(app.base, 'GET', '/api/ping')).data.hideDonate, true);

    // 11. Full deactivate removes cert, restores everything, blocks offline re-enable
    const deact = await req(app.base, 'PUT', '/api/settings/workspace-profile', { action: 'deactivate', feature: 'mod_inventory_lite' }, admTok);
    assert.equal(deact.status, 200);
    assert.equal(deact.data.hideDonate, false);
    assert.equal(deact.data.workspaceProfile.unlocked.length, 0);
    assert.equal((await req(app.base, 'PUT', '/api/settings/workspace-profile', { enabled: true, profileId: 'inventory_lite' }, admTok)).status, 403);
    const dAfter = await req(app.base, 'GET', '/api/data', undefined, admTok);
    assert.equal(dAfter.data.data.sales.length, 1);
    assert.equal(dAfter.data.data.finance.length, 1);

    // 12. Copying DB to a different installId invalidates cert safely (falls back to unactivated)
    const red2 = await req(app.base, 'POST', '/api/settings/redeem', { code: CODE_WRONG_BIND }, admTok);
    assert.equal(red2.status, 200);
    assert.equal((await req(app.base, 'GET', '/api/ping')).data.hideDonate, true);
    await app.stop();

    const dbFile = path.join(tmpDir, 'erp.db');
    const sqlite = new DatabaseSync(dbFile);
    sqlite.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('installId', ?)").run(JSON.stringify('0'.repeat(32)));
    sqlite.close();

    app = await startServer(tmpDir, { XERP_FEATURE_PUBKEY: keys.publicKey, XERP_REDEEM_URL: mock.url });
    const pingForeign = await req(app.base, 'GET', '/api/ping');
    assert.equal(pingForeign.data.hideDonate, false, 'Copied DB on different installId must NOT stay activated');
  } finally {
    await app.stop().catch(() => {});
    mock.srv.closeAllConnections?.();
    mock.srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
