import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');
const SERVER = path.join(ROOT, 'src', 'server.js');

async function startServer(t, dataDir) {
  const port = 44200 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dataDir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      TZ: 'Asia/Shanghai',
      XERP_NO_DEMO: '1',
      XERP_ADMIN_PASSWORD: 'TestPassword123!',
      XERP_STATS_URL: '',
      XERP_FEEDBACK_URL: '',
      XERP_CLOUD_URL: '',
    },
  });
  const stop = async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(r => child.once('exit', r));
    }
  };
  t.after(stop);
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
  return { req, stop };
}

test('DOM ID uniqueness: #scSaveBtn collision removed and scope modals scoped inside #modal', () => {
  assert.equal((HTML.match(/id="scSaveBtn"/g) || []).length, 0, 'legacy colliding id="scSaveBtn" must be removed');
  assert.equal((HTML.match(/id="storeScopeSaveBtn"/g) || []).length, 1, 'storeScopeSaveBtn must appear exactly once');
  assert.equal((HTML.match(/id="scrapCfgSaveBtn"/g) || []).length, 1, 'scrapCfgSaveBtn must appear exactly once');
  assert.match(HTML, /\$\('#modal #storeScopeSaveBtn'\)/);
  assert.match(HTML, /\$\$\('#modal \[data-sc-role\]:checked'\)/);
  assert.match(HTML, /\$\$\('#modal \[data-sc-user\]:checked'\)/);
  assert.match(HTML, /\$\('#modal #wsSaveBtn'\)/);
  assert.match(HTML, /\$\('#view #scrapCfgSaveBtn'\)/);
  assert.match(HTML, /async function storeScopeModal\(\)[\s\S]{0,300}await loadPeople\(true\)/);
  assert.match(HTML, /async function whScopeModal\(\)[\s\S]{0,300}await loadPeople\(true\)/);
});

test('HTTP/SQLite 6 warehouses x 5 users x 2 roles: store-scopes, wh-scopes, scrap-config stay isolated across reopen and restart; non-admin stays 403', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-store-scope-fix-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

  const s1 = await startServer(t, dir);
  const admTok = (await s1.req('POST', '/api/login', { username: 'admin', password: 'TestPassword123!' })).data.token;

  // Create 6 warehouses (total >= 6 including default w1)
  const whIds = [];
  for (let i = 1; i <= 6; i++) {
    const r = await s1.req('POST', '/api/warehouses', { name: `门店仓${i}` }, admTok);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    whIds.push(r.data.id);
  }
  const roleA = (await s1.req('POST', '/api/roles', { name: '仓管组A', perms: ['dashboard', 'inv.view', 'inv.in', 'inv.out'] }, admTok)).data;
  const roleB = (await s1.req('POST', '/api/roles', { name: '仓管组B', perms: ['dashboard', 'inv.view'] }, admTok)).data;
  assert.ok(roleA.id && roleB.id);

  const users = [];
  for (let i = 1; i <= 5; i++) {
    const u = (await s1.req('POST', '/api/users', { username: `u_sc_${i}`, name: `人员${i}`, roleId: i <= 3 ? roleA.id : roleB.id, password: 'Password123!' }, admTok)).data;
    assert.ok(u.id);
    users.push(u);
  }

  // Non-admin stays strictly 403
  const uTok = (await s1.req('POST', '/api/login', { username: 'u_sc_1', password: 'Password123!' })).data.token;
  assert.equal((await s1.req('GET', '/api/settings/store-scopes', undefined, uTok)).status, 403);
  assert.equal((await s1.req('PUT', '/api/settings/store-scopes', { roles: {}, users: {} }, uTok)).status, 403);

  // Admin saves storeScopes across 2 roles and 5 users on 6 warehouses
  const expectedStoreScopes = {
    roles: {
      [roleA.id]: [whIds[0], whIds[1]],
      [roleB.id]: [whIds[2]],
    },
    users: {
      [users[0].id]: [whIds[0], whIds[3]],
      [users[1].id]: [whIds[1], whIds[4]],
      [users[2].id]: [whIds[2]],
      [users[3].id]: [whIds[3], whIds[5]],
      [users[4].id]: [whIds[4], whIds[5]],
    },
  };
  const putRes = await s1.req('PUT', '/api/settings/store-scopes', expectedStoreScopes, admTok);
  assert.equal(putRes.status, 200, JSON.stringify(putRes.data));
  assert.deepEqual(putRes.data, expectedStoreScopes);

  // Also save whScopes and scrap-config independently -> zero cross-clobber
  const expectedWhScopes = {
    roles: { [roleA.id]: { mode: 'selected', whIds: [whIds[0], whIds[1], whIds[3]], defaultWh: whIds[0] } },
    users: { [users[0].id]: { mode: 'selected', whIds: [whIds[0], whIds[3]], defaultWh: whIds[3] } },
  };
  assert.equal((await s1.req('PUT', '/api/settings/wh-scopes', expectedWhScopes, admTok)).status, 200);
  assert.equal((await s1.req('PUT', '/api/settings/scrap-config', { enabled: true, categories: ['废铁'], sources: ['报废'], disposalMethods: ['变卖'], valuationMode: 'zero', requireApproval: true, allowDisposeWithoutReceipt: false }, admTok)).status, 200);

  // Re-read before restart
  assert.deepEqual((await s1.req('GET', '/api/settings/store-scopes', undefined, admTok)).data, expectedStoreScopes);
  await s1.stop();

  // Restart server against same SQLite DB & verify persistence
  const s2 = await startServer(t, dir);
  const admTok2 = (await s2.req('POST', '/api/login', { username: 'admin', password: 'TestPassword123!' })).data.token;
  assert.deepEqual((await s2.req('GET', '/api/settings/store-scopes', undefined, admTok2)).data, expectedStoreScopes);
  const whRead = (await s2.req('GET', '/api/settings/wh-scopes', undefined, admTok2)).data;
  assert.deepEqual(whRead.roles, expectedWhScopes.roles);
  assert.deepEqual(whRead.users, expectedWhScopes.users);
  assert.deepEqual(whRead.legacyStoreScopes, expectedStoreScopes);
  const d2 = (await s2.req('GET', '/api/data', undefined, admTok2)).data;
  assert.equal(d2.settings.scrapMaterialConfig?.enabled, true);
});
