import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.js');

function makeEd25519() {
  return crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}

function todayStr() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function startMockRedeem(privKeyPem, validCodes) {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/redeem') { res.writeHead(404); return res.end(); }
      const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
        const b = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const code = String(b.code || '').toUpperCase();
        const feat = validCodes[code];
        res.writeHead(feat ? 200 : 404, { 'Content-Type': 'application/json; charset=utf-8' });
        if (!feat) return res.end(JSON.stringify({ ok: false }));
        const payload = JSON.stringify({ installId: String(b.installId || '').toLowerCase(), feature: feat, code, issuedAt: new Date().toISOString() });
        const sig = crypto.sign(null, Buffer.from(payload, 'utf8'), privKeyPem).toString('base64');
        res.end(JSON.stringify({ ok: true, feature: feat, payload, sig }));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}/redeem` }));
  });
}

async function bootServer(dataDir, port, keys, mockUrl) {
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
      XERP_FEATURE_PUBKEY: keys.publicKey,
      XERP_REDEEM_URL: mockUrl,
    },
  });
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) { ready = true; break; } } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(ready, 'server booted');
  const req = async (m, p, b, tok = '') => {
    const r = await fetch(base + p, {
      method: m,
      headers: { ...(tok ? { Authorization: 'Bearer ' + tok } : {}), ...(b !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: b !== undefined ? JSON.stringify(b) : undefined,
    });
    const text = await r.text();
    let data = {};
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { status: r.status, data };
  };
  const ok = async (m, p, b, tok = '') => {
    const r = await req(m, p, b, tok);
    assert.equal(r.status, 200, `${m} ${p} -> ${r.status}: ${JSON.stringify(r.data)}`);
    return r.data;
  };
  const stop = async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(r => child.once('exit', r));
    }
  };
  return { req, ok, stop, base };
}

test('inventory_lite optional scrap tab: default off, enable/disable toggle, full lifecycle, scopes/cost mask, restart persistence, hidden modules stay 403', async t => {
  const keys = makeEd25519();
  const CODE = 'XP-SCRP-LITE-0001';
  const mockRedeem = await startMockRedeem(keys.privateKey, { [CODE]: 'mod_inventory_lite' });
  t.after(() => mockRedeem.srv.close());
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-lite-scrap-'));
  t.after(() => { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {} });

  const port1 = 47200 + Math.floor(Math.random() * 200);
  const s1 = await bootServer(dataDir, port1, keys, mockRedeem.url);
  t.after(() => s1.stop());
  const login = async (srv, u, pw = 'Password123!') => (await srv.ok('POST', '/api/login', { username: u, password: pw })).token;
  const admTok = await login(s1, 'admin', 'TestPassword123!');

  // Seed warehouses, roles, users, normal product + stock BEFORE activating inventory_lite
  const wA = await s1.ok('POST', '/api/warehouses', { name: '废旧测试A仓' }, admTok);
  const wB = await s1.ok('POST', '/api/warehouses', { name: '隔离测试B仓' }, admTok);
  const rWhNoCost = await s1.ok('POST', '/api/roles', { name: '无成本仓管A', perms: ['dashboard', 'inv.view', 'inv.in', 'inv.out'] }, admTok);
  const rAppr = await s1.ok('POST', '/api/roles', { name: '库存审批员', perms: ['dashboard', 'inv.view', 'inv.in', 'inv.out', 'inv.approve', 'inv.cost'] }, admTok);
  const uNoCost = await s1.ok('POST', '/api/users', { username: 'sc_user_a', name: 'A仓仓管', password: 'Password123!', roleId: rWhNoCost.id }, admTok);
  await s1.ok('POST', '/api/users', { username: 'sc_appr', name: '审批员', password: 'Password123!', roleId: rAppr.id }, admTok);
  await s1.ok('PUT', '/api/settings/wh-scopes', {
    roles: {},
    users: { [uNoCost.id]: { mode: 'selected', whIds: [wA.id], defaultWh: wA.id } },
  }, admTok);

  const pNormal = await s1.ok('POST', '/api/products', { name: '常规钢板', sku: 'NOR-ST-1', unit: '件', cost: 100 }, admTok);
  await s1.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh: wA.id, date: todayStr(), items: [{ productId: pNormal.id, qty: 10, unit: '件', price: 100 }] }, admTok);

  // Activate slim inventory workspace (default scrapMaterialConfig absent -> OFF!)
  await s1.ok('POST', '/api/settings/redeem', { code: CODE }, admTok);

  const uTok = await login(s1, 'sc_user_a');
  const apprTok = await login(s1, 'sc_appr');

  // 1) Default OFF: invTabs & navGroups hide scrap; scrapRecords data empty; POST returns 400; other modules 403
  const dOff = await s1.ok('GET', '/api/data', undefined, admTok);
  const wpOff = dOff.settings.workspaceProfile.active;
  assert.equal(wpOff.id, 'inventory_lite');
  assert.ok(!wpOff.invTabs.includes('scrap'), 'default off must not expose scrap tab');
  const invGrpOff = wpOff.navGroups.find(g => g.group === '库存管理');
  assert.ok(!invGrpOff.items.some(it => it.invTab === 'scrap' || it.key === 'scrap'), 'default off must not expose scrap nav item');
  assert.deepEqual(dOff.data.scrapRecords, [], 'default off keeps scrapRecords excluded from /api/data');
  assert.equal((await s1.req('POST', '/api/scrap-records', { dir: 'in', wh: wA.id, category: '金属废料', itemName: '测试', qty: 1 }, admTok)).status, 400);
  for (const [m, url, body] of [['POST', '/api/orders/sales', {}], ['POST', '/api/finance', {}], ['POST', '/api/production-orders', {}], ['POST', '/api/customers', { name: 'x' }]]) {
    assert.equal((await s1.req(m, url, body, admTok)).status, 403, `hidden module ${m} ${url} must stay 403`);
  }

  // Non-admin cannot change scrap-config
  assert.equal((await s1.req('PUT', '/api/settings/scrap-config', { enabled: true }, uTok)).status, 403);

  // 2) Admin enables scrapMaterialConfig -> ONLY scrap tab/nav/col opens; other modules remain 403
  await s1.ok('PUT', '/api/settings/scrap-config', {
    enabled: true,
    categories: ['金属废料', '报废设备'],
    sources: ['报废转入', '领用退旧'],
    disposalMethods: ['回收变卖', '无害化报废'],
    valuationMode: 'residual',
    requireApproval: true,
    allowDisposeWithoutReceipt: false,
  }, admTok);

  const dOn = await s1.ok('GET', '/api/data', undefined, admTok);
  const wpOn = dOn.settings.workspaceProfile.active;
  assert.ok(wpOn.invTabs.includes('scrap'), 'enabled must expose scrap invTab');
  assert.ok(!wpOn.invTabs.includes('special'), 'other optional tabs like special must remain hidden');
  const invGrpOn = wpOn.navGroups.find(g => g.group === '库存管理');
  assert.ok(invGrpOn.items.some(it => it.key === 'scrap' && it.invTab === 'scrap'), 'enabled must expose scrap nav item under 库存管理');
  for (const [m, url, body] of [['POST', '/api/orders/sales', {}], ['POST', '/api/finance', {}], ['POST', '/api/production-orders', {}], ['POST', '/api/customers', { name: 'x' }]]) {
    assert.equal((await s1.req(m, url, body, admTok)).status, 403, `hidden module ${m} ${url} must STILL stay 403 after enabling scrap`);
  }

  // 3) Full scrap lifecycle: intake (Wh A & Wh B) -> non-approver 403 -> approve -> dispose -> approve -> summary
  const inA = await s1.ok('POST', '/api/scrap-records', {
    dir: 'in', wh: wA.id, date: todayStr(), category: '金属废料', source: '报废转入',
    itemName: '废角铁A', unit: 'kg', qty: 50, weightKg: 50, unitValue: 2,
  }, uTok);
  assert.equal(inA.status, '待审核');
  // Scoped user cannot register in Wh B
  assert.equal((await s1.req('POST', '/api/scrap-records', {
    dir: 'in', wh: wB.id, date: todayStr(), category: '金属废料', source: '报废转入',
    itemName: '废铜B', unit: 'kg', qty: 10, unitValue: 30,
  }, uTok)).status, 403);
  const inB = await s1.ok('POST', '/api/scrap-records', {
    dir: 'in', wh: wB.id, date: todayStr(), category: '金属废料', source: '报废转入',
    itemName: '废铜B', unit: 'kg', qty: 10, unitValue: 30,
  }, admTok);
  assert.equal((await s1.req('POST', `/api/scrap-records/${inA.id}/approve`, {}, uTok)).status, 403, 'non-approver must get 403');
  const inAOk = await s1.ok('POST', `/api/scrap-records/${inA.id}/approve`, {}, apprTok);
  assert.equal(inAOk.status, '已生效');
  await s1.ok('POST', `/api/scrap-records/${inB.id}/approve`, {}, apprTok);

  const dispA = await s1.ok('POST', '/api/scrap-records', {
    dir: 'dispose', wh: wA.id, date: todayStr(), category: '金属废料', disposalMethod: '回收变卖',
    refInId: inA.id, itemName: '废角铁A', unit: 'kg', qty: 20, weightKg: 20, unitValue: 2, disposalIncome: 60, recipient: '回收站',
  }, apprTok);
  await s1.ok('POST', `/api/scrap-records/${dispA.id}/approve`, {}, apprTok);

  // Scope & cost masking verified
  const rowsScoped = await s1.ok('GET', '/api/scrap-records', undefined, uTok);
  assert.ok(rowsScoped.every(r => r.wh === wA.id), 'scoped user must only see Wh A');
  assert.ok(!rowsScoped.some(r => r.itemName === '废铜B'), 'must not leak Wh B scrap record');
  assert.equal(rowsScoped[0].unitValue, undefined, 'cost-masked user must not see unitValue');
  assert.equal(rowsScoped[0].disposalIncome, undefined, 'cost-masked user must not see disposalIncome');
  assert.equal((await s1.req('GET', `/api/scrap-records?wh=${wB.id}`, undefined, uTok)).status, 403);

  const dUserOn = await s1.ok('GET', '/api/data', undefined, uTok);
  assert.ok(dUserOn.data.scrapRecords.every(r => r.wh === wA.id && r.unitValue === undefined && r.totalValue === undefined && r.disposalIncome === undefined));

  const sumAdm = await s1.ok('GET', '/api/scrap-records/summary', undefined, admTok);
  assert.equal(sumAdm.canCost, true);
  assert.equal(sumAdm.totals.inCount, 2);
  assert.equal(sumAdm.totals.disposeCount, 1);
  assert.equal(Number(sumAdm.totals.disposalIncome), 60);
  const sumUser = await s1.ok('GET', '/api/scrap-records/summary', undefined, uTok);
  assert.equal(sumUser.canCost, false);
  assert.equal(sumUser.totals.inCount, 1);

  // Normal product stock & stockLogs remain completely unaffected!
  const dAfter = await s1.ok('GET', '/api/data', undefined, admTok);
  assert.equal(dAfter.data.products.find(p => p.id === pNormal.id).stock, 10);
  assert.equal(dAfter.data.stockLogs.filter(l => l.productId === pNormal.id).length, 1);

  // 4) Disable & save -> tab/nav/col hide immediately; restart preserves history; re-enable restores visibility & records!
  await s1.ok('PUT', '/api/settings/scrap-config', { enabled: false }, admTok);
  const dDis = await s1.ok('GET', '/api/data', undefined, admTok);
  assert.ok(!dDis.settings.workspaceProfile.active.invTabs.includes('scrap'));
  assert.ok(!dDis.settings.workspaceProfile.active.navGroups.find(g => g.group === '库存管理').items.some(it => it.invTab === 'scrap'));
  assert.deepEqual(dDis.data.scrapRecords, [], 'disabled hides scrapRecords from /api/data');
  assert.equal((await s1.req('POST', '/api/scrap-records', { dir: 'in', wh: wA.id, category: '金属废料', itemName: '应被拒绝', qty: 1 }, admTok)).status, 400);
  await s1.stop();

  const port2 = port1 + 1;
  const s2 = await bootServer(dataDir, port2, keys, mockRedeem.url);
  t.after(() => s2.stop());
  const admTok2 = await login(s2, 'admin', 'TestPassword123!');
  const dRstOff = await s2.ok('GET', '/api/data', undefined, admTok2);
  assert.ok(!dRstOff.settings.workspaceProfile.active.invTabs.includes('scrap'), 'still hidden after restart');
  // Historical records remain safely preserved in DB
  const histOff = await s2.ok('GET', '/api/scrap-records', undefined, admTok2);
  assert.equal(histOff.length, 3, 'all 3 historical scrap records preserved across disable + restart');

  // Re-enable -> tab/nav/records/summary all restored cleanly!
  await s2.ok('PUT', '/api/settings/scrap-config', { enabled: true }, admTok2);
  const dReOn = await s2.ok('GET', '/api/data', undefined, admTok2);
  assert.ok(dReOn.settings.workspaceProfile.active.invTabs.includes('scrap'));
  assert.equal(dReOn.data.scrapRecords.length, 3);
  const sumReOn = await s2.ok('GET', '/api/scrap-records/summary', undefined, admTok2);
  assert.equal(sumReOn.totals.inCount, 2);
  assert.equal(sumReOn.totals.disposeCount, 1);
  assert.equal(Number(sumReOn.totals.disposalIncome), 60);
});

test('Full workspace remains unaffected when scrapMaterialConfig is toggled', async t => {
  const keys = makeEd25519();
  const mockRedeem = await startMockRedeem(keys.privateKey, {});
  t.after(() => mockRedeem.srv.close());
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-full-scrap-'));
  t.after(() => { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {} });
  const port = 47450 + Math.floor(Math.random() * 100);
  const s = await bootServer(dataDir, port, keys, mockRedeem.url);
  t.after(() => s.stop());
  const admTok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'TestPassword123!' })).token;

  const d0 = await s.ok('GET', '/api/data', undefined, admTok);
  assert.equal(d0.settings.workspaceProfile.active, null);
  assert.equal(Boolean(d0.settings.scrapMaterialConfig?.enabled), false);
  await s.ok('PUT', '/api/settings/scrap-config', { enabled: true }, admTok);
  const d1 = await s.ok('GET', '/api/data', undefined, admTok);
  assert.equal(d1.settings.workspaceProfile.active, null);
  assert.equal(d1.settings.scrapMaterialConfig.enabled, true);
  await s.ok('PUT', '/api/settings', { modules: ['dashboard', 'inventory', 'products', 'sales', 'parties', 'finance', 'reports'] }, admTok);
  assert.equal((await s.req('POST', '/api/customers', { name: '全模式客户' }, admTok)).status, 200);
});
