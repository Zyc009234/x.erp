import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

function extractFn(name) {
  let idx = html.indexOf(`async function ${name}(`); if (idx < 0) idx = html.indexOf(`function ${name}(`);
  assert.ok(idx >= 0, `missing function ${name}`);
  let depth = 0, pdepth = 0, paramsDone = false, start = -1, inStr = null, esc = false;
  for (let i = idx; i < html.length; i++) {
    const ch = html[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { inStr = ch; continue; }
    if (!paramsDone) { if (ch === '(') pdepth++; else if (ch === ')') { pdepth--; if (pdepth === 0) paramsDone = true; } continue; }
    if (ch === '{') { if (start < 0) start = i; depth++; }
    else if (ch === '}') { depth--; if (depth === 0) return html.slice(idx, i + 1); }
  }
  throw new Error(`unclosed function ${name}`);
}

test('Dot W2 — 2/4 B01 + N01: stale /api/data response after logout/re-login does NOT overwrite ME, db, or lastDataText; stale 401 does NOT kick new session', async () => {
  const store = { token: 'tok-admin' };
  let resolveSlowFetch = null;
  let loginCalls = 0;
  const ctx = vm.createContext({
    _sessionSeq: 1,
    _scanSessionSeq: 1,
    pending: 0,
    lastDataText: null,
    lastDataHash: '',
    dataSig: '',
    ME: { id: 'u1', name: 'Admin' },
    META: {},
    db: { settings: { theme: 'light', pageSize: 10 }, customers: [] },
    PEOPLE: [{ id: 'p1' }],
    USERS: [{ id: 'u1' }],
    ROLES: [{ id: 'r1' }],
    ui: { sales: { q: 'SYNTH185-ADMIN-CUSTOMER', f: {}, sel: new Set(['s1']) }, _invPrefill: { dir: 'out' } },
    lists: { sales: { last: [1] } },
    uxNoticeHistory: [{ at: '10:00', message: 'ADMIN-SECRET-ERROR' }],
    PORTAL_COMPANY: { code: 'co1' },
    LS: { get: k => store[k] || '', set: (k, v) => { if (v == null) delete store[k]; else store[k] = v; } },
    busy() {}, setConn() {}, syncBusinessClock() {}, refreshI18nBusiness() {},
    showLogin() { loginCalls++; },
    closeSearchCombo() {}, closePicker() {},
    document: {
      getElementById: id => ({
        mobSearchIn: { value: 'OLD' }, gsearch: { value: 'OLD' },
        toasts: { innerHTML: '<div>ERR</div>' },
        bellDrop: { classList: { remove() {} }, innerHTML: 'x' },
        mask: { dataset: {}, classList: { remove() {} } },
        modal: { innerHTML: 'secret' },
      })[id] || null,
      querySelectorAll: () => [],
    },
    fetch: () => new Promise(res => { resolveSlowFetch = res; }),
    Error, JSON, Object, Array, String, Set,
  });
  for (const fn of ['_curSessionCo', '_isStaleSession', '_staleSessionErr', 'api', 'reload', 'clearCrossUserUiState']) {
    vm.runInContext(extractFn(fn), ctx);
  }

  // Start slow admin /api/data request
  const reloadPromise = ctx.reload();

  // Admin logs out, new restricted user logs in
  ctx.clearCrossUserUiState();
  store.token = 'tok-limited';
  ctx.ME = { id: 'u2', name: 'Limited' };
  ctx.db = { settings: { theme: 'light', pageSize: 10 }, customers: [] };

  // Verify ALL cross-user UI state wiped
  assert.equal(ctx.ui.sales, undefined);
  assert.equal(ctx.ui._invPrefill, undefined);
  assert.equal(ctx.lists.sales, undefined);
  assert.equal(ctx.uxNoticeHistory.length, 0);
  assert.equal(ctx.lastDataText, null);
  assert.equal(ctx.PEOPLE, null);
  assert.equal(ctx.USERS, null);

  // Release delayed admin 200 response -> MUST be ignored!
  resolveSlowFetch({
    ok: true, status: 200,
    text: async () => JSON.stringify({ user: { id: 'u1', name: 'Admin' }, data: { customers: [{ name: 'SYNTH-PRIVATE-CUSTOMER-185' }] }, settings: {}, dataHash: 'h-admin' }),
  });
  const changed = await reloadPromise;
  assert.equal(changed, false);
  assert.equal(ctx.ME.name, 'Limited', 'stale admin response must NOT overwrite new ME');
  assert.equal(ctx.db.customers.length, 0, 'stale admin customers must NOT pollute new db');
  assert.equal(ctx.lastDataText, null, 'stale response must NOT poison lastDataText');
  assert.equal(loginCalls, 0);

  // Test stale 401 does NOT kick out new user
  const api401 = ctx.api('GET', '/api/users');
  ctx.clearCrossUserUiState();
  store.token = 'tok-user3';
  ctx.ME = { id: 'u3', name: 'User3' };
  resolveSlowFetch({ ok: false, status: 401, text: async () => JSON.stringify({ error: 'unauthorized' }) });
  await assert.rejects(api401, err => err && err.staleSession === true);
  assert.equal(loginCalls, 0, 'stale 401 must NOT trigger showLogin');
  assert.equal(store.token, 'tok-user3', 'stale 401 must NOT clear new token');
});

test('Dot W2 — 2/4 B01: delayed native scan callback checks _activeScanReq and cancels on session switch', () => {
  assert.ok(html.includes('function _beginNativeScan()'), 'must create unique scan request via _beginNativeScan');
  assert.ok(html.includes('_cancelPendingScan();'), 'clearCrossUserUiState must cancel pending scan');
  assert.ok(html.includes('if (!req) return;'), 'scan callback must reject unassociated/cancelled scan');
  assert.ok(html.includes('if (reqId != null && String(reqId) !== String(req.id)) return;'), 'scan callback must validate reqId when supplied');
});
