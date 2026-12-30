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

async function waitHealth(base, child) {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`Server exited early with ${child.exitCode}`);
    try {
      const r = await fetch(`${base}/api/ping`);
      if (r.ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 80));
  }
  throw new Error('Server health check timed out');
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise(resolve => {
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    try { child.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
  });
}

async function startInstance(dataDir, portSeed = 0) {
  const port = 44200 + portSeed + Math.floor(Math.random() * 400);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dataDir, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, NODE_ENV: 'test', XERP_NO_OPEN: '1' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d; });
  await waitHealth(base, child);
  const api = async (method, urlPath, body, token) => {
    const r = await fetch(`${base}${urlPath}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: r.status, data };
  };
  const login = async (username, password) => {
    const r = await api('POST', '/api/login', { username, password });
    assert.equal(r.status, 200, `Login failed for ${username}: ${JSON.stringify(r.data)} stderr=${stderr}`);
    return r.data.token;
  };
  return { base, child, api, login, dataDir, stop: () => stopChild(child), getStderr: () => stderr };
}

test('HTTP/SQLite: dashboardDefaultTheme defaults unset, validates input, enforces admin-only write, and delivers to normal users', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-dash-def-'));
  let srv = await startInstance(dir, 0);
  t.after(async () => { await srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

  const adminTok = await srv.login('admin', 'admin123');
  const initData = await srv.api('GET', '/api/data', undefined, adminTok);
  assert.equal(initData.status, 200);
  assert.ok(!initData.data.settings.dashboardDefaultTheme, 'Fresh ledger should default to unset');

  // Create normal user with dashboard-capable role (no admin privileges)
  const roleRes = await srv.api('POST', '/api/roles', { name: '看板查看员', perms: ['inv.view'] }, adminTok);
  assert.equal(roleRes.status, 200);
  const roleId = roleRes.data.id;
  const userRes = await srv.api('POST', '/api/users', { username: 'viewer1', name: '普通用户1', password: 'Password123!', role: 'staff', roleId }, adminTok);
  assert.equal(userRes.status, 200);
  const userTok = await srv.login('viewer1', 'Password123!');

  // Snapshot unrelated settings & metrics to verify non-interference
  const beforeTheme = initData.data.settings.theme;
  const beforeCards = initData.data.settings.dashboardCards || null;
  const beforeModules = [...(initData.data.settings.modules || [])].sort();
  const beforeFeatures = [...(initData.data.settings.features || [])].sort();
  const beforeWp = initData.data.settings.workspaceProfile || null;

  // Invalid theme rejected with 400
  for (const bad of ['neon', 'dark', '../tech', 123, {}]) {
    const r = await srv.api('PUT', '/api/settings', { dashboardDefaultTheme: bad }, adminTok);
    assert.equal(r.status, 400, `Expected 400 for invalid value ${JSON.stringify(bad)}`);
    assert.match(String(r.data?.error || ''), /工作台默认主题仅支持/);
  }

  // Non-admin user cannot modify ledger default theme (403)
  const deny = await srv.api('PUT', '/api/settings', { dashboardDefaultTheme: 'tech' }, userTok);
  assert.equal(deny.status, 403);

  // Admin sets tech -> delivered to both admin and normal user, no side effects
  for (const next of ['tech', 'luxury', 'classic']) {
    const ok = await srv.api('PUT', '/api/settings', { dashboardDefaultTheme: next }, adminTok);
    assert.equal(ok.status, 200);
    const ad = await srv.api('GET', '/api/data', undefined, adminTok);
    const ud = await srv.api('GET', '/api/data', undefined, userTok);
    assert.equal(ad.data.settings.dashboardDefaultTheme, next);
    assert.equal(ud.data.settings.dashboardDefaultTheme, next);
    assert.equal(ad.data.settings.theme, beforeTheme);
    assert.deepEqual(ad.data.settings.dashboardCards || null, beforeCards);
    assert.deepEqual([...(ad.data.settings.modules || [])].sort(), beforeModules);
    assert.deepEqual([...(ad.data.settings.features || [])].sort(), beforeFeatures);
    assert.deepEqual(ad.data.settings.workspaceProfile || null, beforeWp);
    assert.deepEqual(ud.data.user.perms, ['inv.view']);
  }

  // Persist tech across restart
  await srv.api('PUT', '/api/settings', { dashboardDefaultTheme: 'tech' }, adminTok);
  await srv.stop();
  srv = await startInstance(dir, 50);
  const adminTok2 = await srv.login('admin', 'admin123');
  const userTok2 = await srv.login('viewer1', 'Password123!');
  assert.equal((await srv.api('GET', '/api/data', undefined, adminTok2)).data.settings.dashboardDefaultTheme, 'tech');
  assert.equal((await srv.api('GET', '/api/data', undefined, userTok2)).data.settings.dashboardDefaultTheme, 'tech');

  // Clearing with '' and null removes dashboardDefaultTheme
  assert.equal((await srv.api('PUT', '/api/settings', { dashboardDefaultTheme: '' }, adminTok2)).status, 200);
  assert.ok(!(await srv.api('GET', '/api/data', undefined, userTok2)).data.settings.dashboardDefaultTheme);
  assert.equal((await srv.api('PUT', '/api/settings', { dashboardDefaultTheme: 'luxury' }, adminTok2)).status, 200);
  assert.equal((await srv.api('PUT', '/api/settings', { dashboardDefaultTheme: null }, adminTok2)).status, 200);
  assert.ok(!(await srv.api('GET', '/api/data', undefined, adminTok2)).data.settings.dashboardDefaultTheme);

  // Check audit log entries exist
  const auditRes = await srv.api('GET', '/api/audit', undefined, adminTok2);
  assert.equal(auditRes.status, 200);
  const auditText = JSON.stringify(auditRes.data);
  assert.match(auditText, /工作台默认主题：科技总控/);
  assert.match(auditText, /工作台默认主题：未设置（沿用个人偏好）/);
});

test('HTTP/SQLite: backup/restore round-trip and cross-ledger isolation', async t => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-dash-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-dash-b-'));
  const srvA = await startInstance(dirA, 100);
  const srvB = await startInstance(dirB, 200);
  t.after(async () => {
    await srvA.stop();
    await srvB.stop();
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  });

  const tokA = await srvA.login('admin', 'admin123');
  const tokB = await srvB.login('admin', 'admin123');

  // Set Ledger A to tech; Ledger B remains unset
  assert.equal((await srvA.api('PUT', '/api/settings', { dashboardDefaultTheme: 'tech' }, tokA)).status, 200);
  assert.equal((await srvA.api('GET', '/api/data', undefined, tokA)).data.settings.dashboardDefaultTheme, 'tech');
  assert.ok(!(await srvB.api('GET', '/api/data', undefined, tokB)).data.settings.dashboardDefaultTheme);

  // Set Ledger B to luxury; Ledger A stays tech
  assert.equal((await srvB.api('PUT', '/api/settings', { dashboardDefaultTheme: 'luxury' }, tokB)).status, 200);
  assert.equal((await srvA.api('GET', '/api/data', undefined, tokA)).data.settings.dashboardDefaultTheme, 'tech');
  assert.equal((await srvB.api('GET', '/api/data', undefined, tokB)).data.settings.dashboardDefaultTheme, 'luxury');

  // Backup Ledger A (tech), clear Ledger A, restore backup -> back to tech
  const bkTechRes = await srvA.api('GET', '/api/backup', undefined, tokA);
  assert.equal(bkTechRes.status, 200);
  const bkTech = structuredClone(bkTechRes.data);
  const getBkSettings = bk => (bk.settings ? bk.settings : bk.data.settings);
  assert.equal(getBkSettings(bkTech).dashboardDefaultTheme, 'tech');

  assert.equal((await srvA.api('PUT', '/api/settings', { dashboardDefaultTheme: '' }, tokA)).status, 200);
  assert.ok(!(await srvA.api('GET', '/api/data', undefined, tokA)).data.settings.dashboardDefaultTheme);

  const restoreTech = await srvA.api('POST', '/api/restore', bkTech, tokA);
  assert.equal(restoreTech.status, 200);
  assert.equal((await srvA.api('GET', '/api/data', undefined, tokA)).data.settings.dashboardDefaultTheme, 'tech');

  // Restoring legacy backup without dashboardDefaultTheme clears it cleanly
  const bkLegacy = structuredClone(bkTech);
  delete getBkSettings(bkLegacy).dashboardDefaultTheme;
  assert.equal((await srvA.api('POST', '/api/restore', bkLegacy, tokA)).status, 200);
  assert.ok(!(await srvA.api('GET', '/api/data', undefined, tokA)).data.settings.dashboardDefaultTheme);

  // Restoring backup with invalid dashboardDefaultTheme safely strips it
  const bkBad = structuredClone(bkTech);
  getBkSettings(bkBad).dashboardDefaultTheme = 'invalid-value';
  assert.equal((await srvA.api('POST', '/api/restore', bkBad, tokA)).status, 200);
  assert.ok(!(await srvA.api('GET', '/api/data', undefined, tokA)).data.settings.dashboardDefaultTheme);
});

test('VM: getDashTheme/setDashTheme obey ledger default, ignore stale localStorage, allow temporary session override, and reset cleanly', () => {
  const store = new Map([['dashTheme:u1', 'classic'], ['dashTheme:u2', 'luxury']]);
  let renderCount = 0;
  const ctx = vm.createContext({
    LS: {
      get: (k, d) => (store.has(k) ? store.get(k) : d),
      set: (k, v) => { store.set(k, v); },
    },
    ME: { id: 'u1' },
    SERVER_ADDR: 'http://127.0.0.1:4100',
    location: { origin: 'http://127.0.0.1:4100', pathname: '/ledgerA/' },
    db: { settings: {} },
    _dashFullscreen: false,
    render: () => { renderCount++; },
  });
  vm.runInContext([
    extractFn('dashThemeKey'),
    extractFn('getDashTheme'),
    extractFn('setDashTheme'),
    extractFn('clearCrossUserUiState'),
  ].join('\n'), ctx);

  // Stubs for clearCrossUserUiState side effects
  ctx._sessionSeq = 0;
  ctx.lastDataText = null;
  ctx.lastDataHash = '';
  ctx.document = { getElementById: () => null, querySelectorAll: () => [] };

  // 1) Unset ledger default -> legacy per-user localStorage behavior
  assert.equal(ctx.getDashTheme(), 'classic');
  ctx.setDashTheme('luxury');
  assert.equal(store.get('dashTheme:u1'), 'luxury');
  assert.equal(ctx.getDashTheme(), 'luxury');
  // Put back stale 'classic' for u1
  store.set('dashTheme:u1', 'classic');
  assert.equal(ctx.getDashTheme(), 'classic');

  // 2) Ledger default set to 'tech' -> overrides stale localStorage for u1, u2, and fresh user u3
  ctx.db.settings.dashboardDefaultTheme = 'tech';
  assert.equal(ctx.getDashTheme(), 'tech');
  ctx.ME = { id: 'u2' };
  assert.equal(ctx.getDashTheme(), 'tech');
  ctx.ME = { id: 'u3' }; // fresh browser / empty localStorage
  assert.equal(ctx.getDashTheme(), 'tech');

  // 3) Temporary in-session switch works WITHOUT overwriting personal localStorage
  ctx.ME = { id: 'u1' };
  ctx.setDashTheme('luxury');
  assert.equal(ctx.getDashTheme(), 'luxury');
  assert.equal(store.get('dashTheme:u1'), 'classic', 'personal localStorage must remain untouched during ledger-default session override');

  // 4) Account switch invalidates & clears session override -> u2 gets ledger default 'tech', returning to u1 also stays 'tech'
  ctx.ME = { id: 'u2' };
  assert.equal(ctx.getDashTheme(), 'tech');
  ctx.ME = { id: 'u1' };
  assert.equal(ctx.getDashTheme(), 'tech');

  // 5) Ledger path switch invalidates & clears session override
  ctx.setDashTheme('luxury');
  assert.equal(ctx.getDashTheme(), 'luxury');
  ctx.location = { origin: 'http://127.0.0.1:4100', pathname: '/ledgerB/' };
  assert.equal(ctx.getDashTheme(), 'tech');
  ctx.location = { origin: 'http://127.0.0.1:4100', pathname: '/ledgerA/' };
  assert.equal(ctx.getDashTheme(), 'tech');

  // 6) Admin changing ledger default invalidates session override
  ctx.location = { origin: 'http://127.0.0.1:4100', pathname: '/ledgerA/' };
  ctx.setDashTheme('luxury');
  assert.equal(ctx.getDashTheme(), 'luxury');
  ctx.db.settings.dashboardDefaultTheme = 'classic';
  assert.equal(ctx.getDashTheme(), 'classic');
  ctx.db.settings.dashboardDefaultTheme = 'tech';
  assert.equal(ctx.getDashTheme(), 'tech');

  // 7) Simulated logout / clearCrossUserUiState resets session override
  ctx.setDashTheme('luxury');
  assert.equal(ctx.getDashTheme(), 'luxury');
  ctx.clearCrossUserUiState();
  assert.equal(ctx.getDashTheme(), 'tech');

  // 8) Simulated page refresh (fresh globalThis slots) resets session override
  ctx.setDashTheme('luxury');
  assert.equal(ctx.getDashTheme(), 'luxury');
  vm.runInContext('globalThis.__xerpDashSessionTheme = ""; globalThis.__xerpDashSessionScope = "";', ctx);
  assert.equal(ctx.getDashTheme(), 'tech');

  // 9) Clearing ledger default restores each user's prior personal localStorage preference
  delete ctx.db.settings.dashboardDefaultTheme;
  ctx.ME = { id: 'u1' };
  assert.equal(ctx.getDashTheme(), 'classic');
  ctx.ME = { id: 'u2' };
  assert.equal(ctx.getDashTheme(), 'luxury');
});

test('Dot P2: clearing ledger default clears stale session override so re-enabling the same theme never resurrects old temporary choice', () => {
  const store = new Map([['dashTheme:u1', 'luxury'], ['dashTheme:u2', 'classic']]);
  const ctx = vm.createContext({
    LS: {
      get: (k, d) => (store.has(k) ? store.get(k) : d),
      set: (k, v) => { store.set(k, v); },
    },
    ME: { id: 'u1' },
    SERVER_ADDR: 'http://127.0.0.1:4100',
    location: { origin: 'http://127.0.0.1:4100', pathname: '/ledgerA/' },
    db: { settings: { dashboardDefaultTheme: 'tech' } },
    _dashFullscreen: false,
    render: () => {},
  });
  vm.runInContext([
    extractFn('dashThemeKey'),
    extractFn('getDashTheme'),
    extractFn('setDashTheme'),
  ].join('\n'), ctx);

  // Exact Dot scenario: default tech -> user temp switches tech -> classic -> another admin clears default -> user reads (restores personal luxury & clears session state) -> admin re-sets tech -> must be tech (NOT classic!)
  assert.equal(ctx.getDashTheme(), 'tech');
  ctx.setDashTheme('classic');
  assert.equal(ctx.getDashTheme(), 'classic');
  assert.equal(store.get('dashTheme:u1'), 'luxury', 'personal preference must remain untouched');

  delete ctx.db.settings.dashboardDefaultTheme;
  assert.equal(ctx.getDashTheme(), 'luxury', 'clearing default restores personal preference');
  assert.equal(vm.runInContext('globalThis.__xerpDashSessionTheme', ctx), '');
  assert.equal(vm.runInContext('globalThis.__xerpDashSessionScope', ctx), '');

  ctx.db.settings.dashboardDefaultTheme = 'tech';
  assert.equal(ctx.getDashTheme(), 'tech', 're-enabling same theme MUST NOT resurrect stale temporary classic');
  assert.equal(store.get('dashTheme:u1'), 'luxury');

  // Switch default to a different theme and back after temporary override
  ctx.setDashTheme('classic');
  assert.equal(ctx.getDashTheme(), 'classic');
  ctx.db.settings.dashboardDefaultTheme = 'luxury';
  assert.equal(ctx.getDashTheme(), 'luxury');
  ctx.db.settings.dashboardDefaultTheme = 'tech';
  assert.equal(ctx.getDashTheme(), 'tech');

  // Switch ledger path and back after temporary override
  ctx.setDashTheme('classic');
  assert.equal(ctx.getDashTheme(), 'classic');
  ctx.location = { origin: 'http://127.0.0.1:4100', pathname: '/ledgerB/' };
  assert.equal(ctx.getDashTheme(), 'tech');
  ctx.location = { origin: 'http://127.0.0.1:4100', pathname: '/ledgerA/' };
  assert.equal(ctx.getDashTheme(), 'tech');

  // Switch user accounts after temporary override; each user's personal LS stays untouched
  ctx.setDashTheme('classic');
  ctx.ME = { id: 'u2' };
  assert.equal(ctx.getDashTheme(), 'tech');
  ctx.ME = { id: 'u1' };
  assert.equal(ctx.getDashTheme(), 'tech');
  delete ctx.db.settings.dashboardDefaultTheme;
  assert.equal(ctx.getDashTheme(), 'luxury');
  ctx.ME = { id: 'u2' };
  assert.equal(ctx.getDashTheme(), 'classic');
});

test('UI source check: general settings exposes #setDashDefaultTheme / #sDashDefaultTheme / saveDashDefaultTheme cleanly', () => {
  assert.ok(HTML.includes('id="setDashDefaultTheme"'));
  assert.ok(HTML.includes('id="sDashDefaultTheme"'));
  assert.ok(HTML.includes('data-act="saveDashDefaultTheme"'));
  assert.ok(HTML.includes("value=\"\" ${!['classic', 'tech', 'luxury'].includes(st.dashboardDefaultTheme) ? 'selected' : ''}>未设置（沿用个人偏好，默认）</option>"));
  assert.ok(HTML.includes('value="tech" ${st.dashboardDefaultTheme === \'tech\' ? \'selected\' : \'\'}>科技总控</option>'));
  assert.ok(HTML.includes('saveDashDefaultTheme: () => {'));
});
