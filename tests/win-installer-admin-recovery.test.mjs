import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(root, 'src', 'server.js');
const PORTAL = path.join(root, 'src', 'portal.js');
const RECOVERY_SCRIPT = path.join(root, 'windows', 'win-admin-recovery.js');
const recovery = require(RECOVERY_SCRIPT);

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

async function waitPing(base, child) {
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(base + '/api/ping');
      if (r.ok) return await r.json();
    } catch {}
    if (child && child.exitCode !== null) return null;
    await new Promise(r => setTimeout(r, 100));
  }
  return null;
}

async function reqJson(base, token, method, url, body, expectStatus = 200) {
  const r = await fetch(base + url, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  assert.equal(r.status, expectStatus, `${method} ${url} -> ${r.status} ${JSON.stringify(data)}`);
  return data;
}

async function stopProc(proc) {
  if (!proc || proc.exitCode !== null) return;
  await new Promise(resolve => {
    const t = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 4000);
    proc.once('exit', () => { clearTimeout(t); resolve(); });
    try { proc.kill('SIGTERM'); } catch { clearTimeout(t); resolve(); }
  });
  await new Promise(r => setTimeout(r, 400));
}

function runRecoveryCli(args, { input, env } = {}) {
  return spawnSync(process.execPath, [RECOVERY_SCRIPT, ...args], {
    encoding: 'utf8',
    input,
    env: { ...process.env, ...(env || {}) },
  });
}

function checkAllBytesFreeOf(filePath, secret) {
  const buf = fs.readFileSync(filePath);
  assert.equal(buf.includes(Buffer.from(secret, 'utf8')), false, `plaintext password leaked in ${filePath}`);
}

test('1. 全新空目录检测为 fresh（无已有数据），不触发恢复', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-fresh-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const r = runRecoveryCli(['inspect', '--data', dir, '--json']);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.hasExistingData, false);
  assert.equal(out.mode, 'fresh');
  assert.ok(out.minPwdLen >= 12);

  const kv = runRecoveryCli(['inspect', '--data', dir, '--format', 'kv']);
  assert.equal(kv.status, 0);
  assert.match(kv.stdout, /^HAS_EXISTING_DATA=0$/m);
  assert.match(kv.stdout, /^MODE=fresh$/m);
});

test('2. 单账套旧版数据库：正常升级不改密；保留数据恢复仅重置 admin 并完整保留全部数据/附件/备份/授权', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-legacy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const port1 = await freePort();
  const base1 = `http://127.0.0.1:${port1}`;
  const srv = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port1)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => stopProc(srv));
  await waitPing(base1, srv);

  const admLogin = await reqJson(base1, null, 'POST', '/api/login', { username: 'admin', password: 'admin123' });
  await reqJson(base1, admLogin.token, 'PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'parties'] });
  const prod = await reqJson(base1, admLogin.token, 'POST', '/api/products', { sku: 'LEG-001', name: '旧版保留商品', unit: '个', stock: 15, cost: 8, price: 20 });
  const cust = await reqJson(base1, admLogin.token, 'POST', '/api/customers', { name: '旧版客户甲' });
  const so = await reqJson(base1, admLogin.token, 'POST', '/api/orders/sales', {
    partyId: cust.id,
    date: '2026-12-20',
    items: [{ productId: prod.id, qty: 2, price: 20 }],
  });
  const role = await reqJson(base1, admLogin.token, 'POST', '/api/roles', { name: '只读查库角色', perms: ['inventory', 'products'] });
  await reqJson(base1, admLogin.token, 'POST', '/api/users', { username: 'staff1', name: '员工一', roleId: role.id, password: 'StaffOldPassword123' });
  const staffLogin = await reqJson(base1, null, 'POST', '/api/login', { username: 'staff1', password: 'StaffOldPassword123' });
  await stopProc(srv);

  // 写入测试附件（images 表）、授权激活状态 meta 与历史备份文件
  const dbPath = path.join(dir, 'erp.db');
  const db = new DatabaseSync(dbPath);
  const imgBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]);
  db.prepare('INSERT OR REPLACE INTO images (id, mime, data, updated_at) VALUES (?, ?, ?, ?)').run('img-keep-1', 'image/png', imgBytes, new Date().toISOString());
  db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('workspaceProfile', ?)").run(JSON.stringify({ id: 'inventory-lite', licenseCode: 'LIC-KEEP-MOCK', activated: true }));
  const staffRowBefore = db.prepare("SELECT salt, hash FROM users WHERE username = 'staff1'").get();
  db.close();

  const backupDirExisting = path.join(dir, 'backups');
  fs.mkdirSync(backupDirExisting, { recursive: true });
  const sentinelBackup = path.join(backupDirExisting, 'daily-old-backup.json');
  fs.writeFileSync(sentinelBackup, '{"keep":true}', 'utf8');

  // 模拟正常升级：不调用 recovery，直接以 portal.js 启动，原密码与数据保留
  const pPort0 = await freePort(), bPort0 = await freePort();
  const baseP0 = `http://127.0.0.1:${pPort0}`;
  const portal0 = spawn(process.execPath, [PORTAL, '--data', dir, '--port', String(pPort0), '--base-port', String(bPort0)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => stopProc(portal0));
  await waitPing(baseP0, portal0);
  const normAdm = await reqJson(baseP0, null, 'POST', '/api/portal/login', { username: 'admin', password: 'admin123', company: 'default' });
  assert.ok(normAdm.token, 'normal upgrade must preserve old admin password');
  await stopProc(portal0);

  // 现在删掉 registry.db 回归纯单账套旧库场景，验证 legacy 恢复
  fs.rmSync(path.join(dir, 'registry.db'), { force: true });
  fs.rmSync(path.join(dir, 'registry.db-wal'), { force: true });
  fs.rmSync(path.join(dir, 'registry.db-shm'), { force: true });

  const insp = runRecoveryCli(['inspect', '--data', dir, '--json']);
  assert.equal(insp.status, 0, insp.stderr);
  const inspJson = JSON.parse(insp.stdout);
  assert.equal(inspJson.mode, 'legacy');
  assert.equal(inspJson.defaultUsername, 'admin');
  assert.equal(inspJson.activeAdmins.length, 1);
  assert.equal(inspJson.activeAdmins[0].username, 'admin');
  assert.ok(inspJson.activeAdmins[0].sessionCount >= 1);

  // 执行保留数据恢复
  const newPwd = 'WinRecovLegacy!2026';
  const rec = runRecoveryCli(
    ['apply', '--data', dir, '--username', 'admin', '--confirm-local-admin', '--password-stdin', '--actor', 'TEST\\Admin', '--json'],
    { input: newPwd + '\n' }
  );
  assert.equal(rec.status, 0, rec.stdout + rec.stderr);
  assert.equal(rec.stdout.includes(newPwd), false, 'stdout must not leak password');
  assert.equal(rec.stderr.includes(newPwd), false, 'stderr must not leak password');
  const recJson = JSON.parse(rec.stdout);
  assert.equal(recJson.ok, true);
  assert.equal(recJson.verified, true);
  assert.deepEqual(recJson.affectedLedgers, ['default']);
  assert.ok(fs.existsSync(recJson.backupDir));
  assert.ok(fs.existsSync(path.join(recJson.backupDir, 'manifest.json')));
  checkAllBytesFreeOf(path.join(recJson.backupDir, 'manifest.json'), newPwd);

  // 验证数据库层面：仅 admin 改密且会话失效，staff1 密码/会话未变，附件/授权/审计脱敏
  const dbAfter = new DatabaseSync(dbPath, { readOnly: true });
  const staffRowAfter = dbAfter.prepare("SELECT salt, hash FROM users WHERE username = 'staff1'").get();
  assert.deepEqual(staffRowAfter, staffRowBefore);
  const admRowAfter = dbAfter.prepare("SELECT id FROM users WHERE username = 'admin'").get();
  const staffId = dbAfter.prepare("SELECT id FROM users WHERE username = 'staff1'").get().id;
  assert.equal(dbAfter.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(admRowAfter.id).n, 0);
  assert.ok(dbAfter.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(staffId).n >= 1);
  const imgAfter = dbAfter.prepare("SELECT data FROM images WHERE id = 'img-keep-1'").get();
  assert.deepEqual(Buffer.from(imgAfter.data), imgBytes);
  const wpMeta = JSON.parse(dbAfter.prepare("SELECT value FROM meta WHERE key = 'workspaceProfile'").get().value);
  assert.equal(wpMeta.licenseCode, 'LIC-KEEP-MOCK');
  const auditText = JSON.stringify(dbAfter.prepare('SELECT * FROM audit').all());
  assert.equal(auditText.includes(newPwd), false, 'audit must not contain plaintext password');
  assert.match(auditText, /安装器重置管理员密码/);
  dbAfter.close();
  assert.equal(fs.readFileSync(sentinelBackup, 'utf8'), '{"keep":true}');

  // 升级后启动真实 portal.js 验证登录、旧会话与业务数据
  const pPort = await freePort(), bPort = await freePort();
  const baseP = `http://127.0.0.1:${pPort}`;
  const portal = spawn(process.execPath, [PORTAL, '--data', dir, '--port', String(pPort), '--base-port', String(bPort)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => stopProc(portal));
  await waitPing(baseP, portal);

  await reqJson(baseP, null, 'POST', '/api/portal/login', { username: 'admin', password: 'admin123', company: 'default' }, 401);
  const newLogin = await reqJson(baseP, null, 'POST', '/api/portal/login', { username: 'admin', password: newPwd, company: 'default' }, 200);
  const data = await reqJson(baseP, newLogin.token, 'GET', '/api/data', undefined, 200);
  assert.ok(data.data.products.some(p => p.sku === 'LEG-001' && p.stock === 15));
  assert.ok(data.data.sales.some(o => o.id === so.id));
  await reqJson(baseP, null, 'POST', '/api/portal/login', { username: 'staff1', password: 'StaffOldPassword123', company: 'default' }, 200);
});

test('3. 多账套（含启用与停用账套）恢复、重复恢复与真实 portal.js 会话失效验证', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-portal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const pPort1 = await freePort(), bPort1 = await freePort();
  const base1 = `http://127.0.0.1:${pPort1}`;
  let portal = spawn(process.execPath, [PORTAL, '--data', dir, '--port', String(pPort1), '--base-port', String(bPort1)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => stopProc(portal));
  await waitPing(base1, portal);

  const adm1 = await reqJson(base1, null, 'POST', '/api/portal/login', { username: 'admin', password: 'admin123', company: 'default' });
  await reqJson(base1, adm1.token, 'POST', '/api/portal/companies', { code: 'co_a', name: '甲公司' });
  await reqJson(base1, adm1.token, 'POST', '/api/portal/companies', { code: 'co_b', name: '乙公司' });
  await reqJson(base1, adm1.token, 'POST', '/api/portal/companies', { code: 'co_c', name: '停用丙公司' });

  // 在各个账套写入独立数据
  await reqJson(base1, adm1.token, 'POST', '/api/products', { sku: 'DEF-1', name: '默认公司品', unit: '件', stock: 5 });
  await reqJson(base1, adm1.token, 'POST', '/api/portal/switch', { company: 'co_a' });
  await reqJson(base1, adm1.token, 'POST', '/api/products', { sku: 'COA-1', name: '甲公司品', unit: '箱', stock: 7 });
  await reqJson(base1, adm1.token, 'POST', '/api/portal/switch', { company: 'co_b' });
  await reqJson(base1, adm1.token, 'POST', '/api/products', { sku: 'COB-1', name: '乙公司品', unit: '包', stock: 9 });
  await reqJson(base1, adm1.token, 'POST', '/api/portal/switch', { company: 'co_c' });
  await reqJson(base1, adm1.token, 'POST', '/api/products', { sku: 'COC-1', name: '丙公司品', unit: '桶', stock: 11 });

  // 创建普通用户 ops1（保留原密码）和停用 co_c
  await reqJson(base1, adm1.token, 'POST', '/api/portal/members/batch', { username: 'ops1', name: '运营一', password: 'OpsOldPassword123', companies: ['default', 'co_a'] });
  const opsLogin = await reqJson(base1, null, 'POST', '/api/portal/login', { username: 'ops1', password: 'OpsOldPassword123', company: 'default' });
  assert.ok(opsLogin.token);
  await reqJson(base1, adm1.token, 'POST', '/api/portal/switch', { company: 'default' });
  await reqJson(base1, adm1.token, 'PUT', '/api/portal/companies/co_c', { enabled: false });

  await stopProc(portal);

  // 追加另一个全局管理员 admin2 验证不会被顺带重置
  const regDb = new DatabaseSync(path.join(dir, 'registry.db'));
  const adm2Hp = recovery.hashPwd('AdminTwoKeep!999');
  regDb.prepare('INSERT INTO users (id, username, name, salt, hash, admin, created) VALUES (?,?,?,?,?,1,?)')
    .run('gu-admin2', 'admin2', '第二管理员', adm2Hp.salt, adm2Hp.hash, new Date().toISOString());
  const opsBefore = regDb.prepare("SELECT salt, hash FROM users WHERE username = 'ops1'").get();
  regDb.close();

  // 执行第一次恢复
  const pwd1 = 'PortalRecovFirst!2026';
  const rec1 = runRecoveryCli(
    ['apply', '--data', dir, '--username', 'admin', '--confirm-local-admin', '--password-stdin', '--format', 'kv'],
    { input: pwd1 }
  );
  assert.equal(rec1.status, 0, rec1.stdout + rec1.stderr);
  assert.match(rec1.stdout, /^OK=1$/m);
  assert.match(rec1.stdout, /^MODE=portal$/m);
  assert.match(rec1.stdout, /^VERIFIED=1$/m);
  assert.match(rec1.stdout, /co_a/);
  assert.match(rec1.stdout, /co_b/);
  assert.match(rec1.stdout, /co_c/);
  assert.equal(rec1.stdout.includes(pwd1), false);
  const backup1 = (/^BACKUP_DIR=(.+)$/m.exec(rec1.stdout) || [])[1];
  assert.ok(backup1 && fs.existsSync(backup1));

  // 执行重复恢复（第二次覆盖安装重置）
  await new Promise(r => setTimeout(r, 20));
  const pwd2 = 'PortalRecovSecond!2026';
  const rec2 = runRecoveryCli(
    ['apply', '--data', dir, '--username', 'admin', '--confirm-local-admin', '--password-stdin', '--json'],
    { input: pwd2 }
  );
  assert.equal(rec2.status, 0, rec2.stdout + rec2.stderr);
  const rec2Json = JSON.parse(rec2.stdout);
  assert.equal(rec2Json.ok, true);
  assert.notEqual(rec2Json.backupDir, backup1, 'repeated recovery must create distinct backup dir');

  // 确认 ops1 与 admin2 未被改动
  const regAfter = new DatabaseSync(path.join(dir, 'registry.db'), { readOnly: true });
  assert.deepEqual(regAfter.prepare("SELECT salt, hash FROM users WHERE username = 'ops1'").get(), opsBefore);
  assert.equal(regAfter.prepare("SELECT hash FROM users WHERE username = 'admin2'").get().hash, adm2Hp.hash);
  const metaRec = regAfter.prepare("SELECT value FROM portal_meta WHERE key = 'lastAdminRecovery'").get().value;
  assert.equal(metaRec.includes(pwd2), false);
  regAfter.close();

  // 启动 portal.js 实测：旧会话、旧密码、第一次密码全部失效，最新密码可登全部启用账套
  const pPort2 = await freePort(), bPort2 = await freePort();
  const base2 = `http://127.0.0.1:${pPort2}`;
  portal = spawn(process.execPath, [PORTAL, '--data', dir, '--port', String(pPort2), '--base-port', String(bPort2)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => stopProc(portal));
  await waitPing(base2, portal);

  await reqJson(base2, adm1.token, 'GET', '/api/data', undefined, 401);
  await reqJson(base2, null, 'POST', '/api/portal/login', { username: 'admin', password: 'admin123', company: 'default' }, 401);
  await reqJson(base2, null, 'POST', '/api/portal/login', { username: 'admin', password: pwd1, company: 'default' }, 401);

  const okNew = await reqJson(base2, null, 'POST', '/api/portal/login', { username: 'admin', password: pwd2, company: 'default' }, 200);
  const dDef = await reqJson(base2, okNew.token, 'GET', '/api/data', undefined, 200);
  assert.ok(dDef.data.products.some(p => p.sku === 'DEF-1' && p.stock === 5));
  await reqJson(base2, okNew.token, 'POST', '/api/portal/switch', { company: 'co_a' }, 200);
  const dA = await reqJson(base2, okNew.token, 'GET', '/api/data', undefined, 200);
  assert.ok(dA.data.products.some(p => p.sku === 'COA-1' && p.stock === 7));
  await reqJson(base2, okNew.token, 'POST', '/api/portal/switch', { company: 'co_b' }, 200);
  const dB = await reqJson(base2, okNew.token, 'GET', '/api/data', undefined, 200);
  assert.ok(dB.data.products.some(p => p.sku === 'COB-1' && p.stock === 9));

  // ops1 和 admin2 原密码继续可用
  await reqJson(base2, null, 'POST', '/api/portal/login', { username: 'ops1', password: 'OpsOldPassword123', company: 'default' }, 200);
  await reqJson(base2, null, 'POST', '/api/portal/login', { username: 'admin2', password: 'AdminTwoKeep!999', company: 'default' }, 200);
});

test('4. 禁用管理员账号规则：单账套拒绝且不隐式启用；多账套部分禁用跳过并保持 disabled=1', async t => {
  // Case A: 单账套 admin 已禁用
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-dis-single-'));
  t.after(() => fs.rmSync(dirA, { recursive: true, force: true }));
  const portA = await freePort();
  const srvA = spawn(process.execPath, [SERVER, '--data', dirA, '--port', String(portA)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => stopProc(srvA));
  await waitPing(`http://127.0.0.1:${portA}`, srvA);
  await stopProc(srvA);

  const dbA = new DatabaseSync(path.join(dirA, 'erp.db'));
  dbA.prepare("UPDATE users SET disabled = 1 WHERE username = 'admin'").run();
  const beforeA = dbA.prepare("SELECT salt, hash, disabled FROM users WHERE username = 'admin'").get();
  dbA.close();

  const inspA = recovery.inspectDataDir(dirA);
  assert.equal(inspA.activeAdmins.length, 0);
  assert.equal(inspA.disabledAdmins[0].username, 'admin');
  assert.throws(
    () => recovery.applyAdminRecovery({ dataDir: dirA, username: 'admin', password: 'ShouldNotWork!2026', confirmLocalAdmin: true }),
    e => e.code === 'TARGET_DISABLED'
  );
  const dbACheck = new DatabaseSync(path.join(dirA, 'erp.db'), { readOnly: true });
  assert.deepEqual(dbACheck.prepare("SELECT salt, hash, disabled FROM users WHERE username = 'admin'").get(), beforeA);
  dbACheck.close();

  // Case B: 多账套 admin 在 co_b 被禁用，在 default/co_a 正常
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-dis-multi-'));
  t.after(() => fs.rmSync(dirB, { recursive: true, force: true }));
  const pPort = await freePort(), bPort = await freePort();
  const base = `http://127.0.0.1:${pPort}`;
  const portal = spawn(process.execPath, [PORTAL, '--data', dirB, '--port', String(pPort), '--base-port', String(bPort)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => stopProc(portal));
  await waitPing(base, portal);
  const adm = await reqJson(base, null, 'POST', '/api/portal/login', { username: 'admin', password: 'admin123', company: 'default' });
  await reqJson(base, adm.token, 'POST', '/api/portal/companies', { code: 'co_a', name: '甲' });
  await reqJson(base, adm.token, 'POST', '/api/portal/companies', { code: 'co_b', name: '乙' });
  await reqJson(base, adm.token, 'POST', '/api/portal/switch', { company: 'co_b' });
  await reqJson(base, adm.token, 'POST', '/api/portal/members/batch', { username: 'staff_b', name: '普通用户', password: 'StaffBPassword123', companies: ['co_b'] });
  await stopProc(portal);

  const coBDbPath = path.join(dirB, 'companies', 'co_b', 'erp.db');
  const coBDb = new DatabaseSync(coBDbPath);
  const admB = coBDb.prepare("SELECT id, salt, hash FROM users WHERE username = 'admin'").get();
  coBDb.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(admB.id);
  coBDb.prepare('INSERT INTO sessions (token, user_id, expires) VALUES (?, ?, ?)').run('stale-disabled-tok', admB.id, Date.now() + 864e5);
  coBDb.close();

  const resB = recovery.applyAdminRecovery({
    dataDir: dirB,
    username: 'admin',
    password: 'MultiSkipDisabled!2026',
    confirmLocalAdmin: true,
  });
  assert.equal(resB.ok, true);
  assert.deepEqual(resB.skippedDisabledLedgers, ['co_b']);
  assert.ok(resB.affectedLedgers.includes('default'));
  assert.ok(resB.affectedLedgers.includes('co_a'));
  assert.ok(!resB.affectedLedgers.includes('co_b'));

  const coBCheck = new DatabaseSync(coBDbPath, { readOnly: true });
  const admBAfter = coBCheck.prepare("SELECT salt, hash, disabled FROM users WHERE username = 'admin'").get();
  assert.equal(admBAfter.disabled, 1, 'disabled admin must stay disabled');
  assert.equal(admBAfter.hash, admB.hash, 'disabled admin hash must not be altered');
  assert.equal(coBCheck.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(admB.id).n, 0, 'residual session must be purged');
  coBCheck.close();

  // Case C: 非管理员目标拒绝
  assert.throws(
    () => recovery.applyAdminRecovery({ dataDir: dirB, username: 'staff_b', password: 'NonAdminReject!2026', confirmLocalAdmin: true }),
    e => e.code === 'TARGET_NOT_FOUND' || e.code === 'TARGET_NOT_ADMIN'
  );
});

test('5. 密码策略、禁止 argv 传密、非授权/非管理员拒绝与服务运行拦截', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-policy-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const rInit = spawnSync(process.execPath, [SERVER, '--data', dir, '--port', '0', '--init'], {
    encoding: 'utf8',
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  assert.equal(rInit.status, 0, rInit.stderr);
  const dbPath = path.join(dir, 'erp.db');
  const db0 = new DatabaseSync(dbPath, { readOnly: true });
  const hashBefore = db0.prepare("SELECT hash FROM users WHERE username = 'admin'").get().hash;
  db0.close();

  // 禁止通过 CLI argv 传密
  const badArgv = runRecoveryCli(['apply', '--data', dir, '--password', 'ArgvLeakPassword123', '--confirm-local-admin']);
  assert.equal(badArgv.status, 2);
  assert.match(badArgv.stdout, /PASSWORD_VIA_ARGV_FORBIDDEN/);

  // 密码策略：< 12 位与全空白拒绝
  for (const weak of ['', '           ', 'Abc12345678']) {
    assert.throws(
      () => recovery.applyAdminRecovery({ dataDir: dir, username: 'admin', password: weak, confirmLocalAdmin: true }),
      e => e.code === 'WEAK_PASSWORD'
    );
  }
  // 自定义更严策略 XERP_MIN_PWD_LEN=16
  assert.throws(
    () => recovery.applyAdminRecovery({ dataDir: dir, username: 'admin', password: 'TwelveChar!1', confirmLocalAdmin: true, env: { XERP_MIN_PWD_LEN: '16' } }),
    e => e.code === 'WEAK_PASSWORD'
  );

  // 非本机管理员拒绝（CLI 模拟 + API 注入）
  const nonAdm = runRecoveryCli(
    ['apply', '--data', dir, '--username', 'admin', '--confirm-local-admin', '--password-stdin'],
    { input: 'ValidLongPass!2026', env: { XERP_RECOVERY_SIMULATE_NON_ADMIN: '1' } }
  );
  assert.equal(nonAdm.status, 5);
  assert.match(nonAdm.stdout, /NOT_LOCAL_ADMIN/);

  // 缺少显式确认拒绝
  assert.throws(
    () => recovery.applyAdminRecovery({ dataDir: dir, username: 'admin', password: 'ValidLongPass!2026', confirmLocalAdmin: false }),
    e => e.code === 'CONFIRMATION_REQUIRED'
  );

  // 服务仍在运行拒绝
  assert.throws(
    () => recovery.applyAdminRecovery({ dataDir: dir, username: 'admin', password: 'ValidLongPass!2026', confirmLocalAdmin: true, serviceRunning: true }),
    e => e.code === 'SERVICE_RUNNING'
  );

  // 以上失败均未改动原数据库、未生成备份
  const db1 = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(db1.prepare("SELECT hash FROM users WHERE username = 'admin'").get().hash, hashBefore);
  db1.close();
  assert.equal(fs.existsSync(path.join(dir, 'backups')), false);
});

test('6. 多账套中途失败自动全量回滚（无部分改密、原会话/密码/数据 100% 恢复）+ 损坏库预检拦截', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-rollback-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const pPort = await freePort(), bPort = await freePort();
  const base = `http://127.0.0.1:${pPort}`;
  const portal = spawn(process.execPath, [PORTAL, '--data', dir, '--port', String(pPort), '--base-port', String(bPort)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => stopProc(portal));
  await waitPing(base, portal);
  const adm = await reqJson(base, null, 'POST', '/api/portal/login', { username: 'admin', password: 'admin123', company: 'default' });
  await reqJson(base, adm.token, 'POST', '/api/portal/companies', { code: 'co_a', name: '甲' });
  await reqJson(base, adm.token, 'POST', '/api/portal/companies', { code: 'co_b', name: '乙' });
  await stopProc(portal);

  const regBefore = new DatabaseSync(path.join(dir, 'registry.db'), { readOnly: true });
  const regUserBefore = regBefore.prepare("SELECT salt, hash FROM users WHERE username = 'admin'").get();
  const regSessBefore = regBefore.prepare('SELECT COUNT(*) AS n FROM sessions').get().n;
  regBefore.close();

  const defBefore = new DatabaseSync(path.join(dir, 'erp.db'), { readOnly: true });
  const defUserBefore = defBefore.prepare("SELECT salt, hash FROM users WHERE username = 'admin'").get();
  defBefore.close();

  // 在 registry.db 和 default/erp.db 已提交后，对 co_a 注入故障
  let caught = null;
  try {
    recovery.applyAdminRecovery({
      dataDir: dir,
      username: 'admin',
      password: 'ShouldRollback!2026',
      confirmLocalAdmin: true,
      faultInjectOnLedgerCode: 'co_a',
    });
  } catch (e) {
    caught = e;
  }
  assert.ok(caught, 'must throw on simulated ledger failure');
  assert.equal(caught.rolledBack, true, 'must automatically roll back all ledgers');
  assert.ok(caught.backupDir && fs.existsSync(caught.backupDir));

  // 验证全部数据库与会话恢复到故障前精确状态
  const regAfter = new DatabaseSync(path.join(dir, 'registry.db'), { readOnly: true });
  assert.deepEqual(regAfter.prepare("SELECT salt, hash FROM users WHERE username = 'admin'").get(), regUserBefore);
  assert.equal(regAfter.prepare('SELECT COUNT(*) AS n FROM sessions').get().n, regSessBefore);
  assert.equal(regAfter.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  regAfter.close();

  const defAfter = new DatabaseSync(path.join(dir, 'erp.db'), { readOnly: true });
  assert.deepEqual(defAfter.prepare("SELECT salt, hash FROM users WHERE username = 'admin'").get(), defUserBefore);
  assert.equal(defAfter.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  defAfter.close();

  // 预检拦截损坏数据库（写前失败）
  const corruptDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-corrupt-'));
  t.after(() => fs.rmSync(corruptDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(corruptDir, 'erp.db'), 'not a valid sqlite database');
  const inspBad = recovery.inspectDataDir(corruptDir);
  assert.equal(inspBad.integrityOk, false);
  assert.throws(
    () => recovery.applyAdminRecovery({ dataDir: corruptDir, username: 'admin', password: 'ValidLongPass!2026', confirmLocalAdmin: true }),
    e => e.code === 'DB_CORRUPT'
  );
});

test('7. 安装器脚本、PowerShell、构建清单、README 契约核查 & 无远程免登录恢复接口', () => {
  const ps1 = fs.readFileSync(path.join(root, 'windows', 'xerp-service.ps1'), 'utf8');
  // PowerShell 5.1 必须纯 ASCII
  assert.equal(/[^\x00-\x7F]/.test(ps1), false, 'xerp-service.ps1 must be ASCII-only');
  assert.match(ps1, /Test-IsLocalAdmin/);
  assert.match(ps1, /icacls\.exe.*S-1-5-32-544.*S-1-5-18/s);
  assert.match(ps1, /Overwrite-AndRemoveFile/);
  assert.match(ps1, /--password-stdin/);
  assert.match(ps1, /StandardInput\.BaseStream\.Write/);
  assert.match(ps1, /Array\]::Clear\(\$pwdBytes/);
  assert.doesNotMatch(ps1, /--password\s+/);

  const iss = fs.readFileSync(path.join(root, 'windows', 'xerp.iss'), 'utf8');
  assert.match(iss, /PrivilegesRequired=admin/);
  assert.match(iss, /registry\.db/);
  assert.match(iss, /companies/);
  assert.match(iss, /正常升级（保留原用户名和密码）/);
  assert.match(iss, /保留数据并重置管理员密码/);
  assert.match(iss, /ModePage\.SelectedValueIndex := 0/);
  assert.match(iss, /ShouldSkipPage/);
  assert.match(iss, /TPasswordEdit/);
  assert.match(iss, /RecoveryConfirmCheck/);
  assert.match(iss, /IsAdmin/);
  assert.match(iss, /DeinitializeSetup/);
  assert.match(iss, /CurUninstallStepChanged/);
  assert.match(iss, /not HasExistingData/);

  const buildPs1 = fs.readFileSync(path.join(root, 'windows', 'build-windows.ps1'), 'utf8');
  assert.match(buildPs1, /win-admin-recovery\.js/);
  assert.match(buildPs1, /保留数据并重置管理员密码/);
  assert.match(buildPs1, /admin-recovery-/);

  const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
  assert.match(readme, /保留数据恢复管理员密码/);
  assert.match(readme, /至少 12 位/);

  // 严禁任何远程免登录恢复接口
  const serverJs = fs.readFileSync(SERVER, 'utf8');
  const portalJs = fs.readFileSync(PORTAL, 'utf8');
  assert.doesNotMatch(serverJs, /\/api\/.*(recover|reset-admin|forgot-password)/i);
  assert.doesNotMatch(portalJs, /\/api\/.*(recover|reset-admin|forgot-password)/i);
});

test('W1: Inno 脚本使用官方支持的 TPasswordEdit.Password := True，禁用 PasswordChar', () => {
  const iss = fs.readFileSync(path.join(root, 'windows', 'xerp.iss'), 'utf8');
  assert.doesNotMatch(iss, /PasswordChar/i, 'TPasswordEdit.PasswordChar is not supported in Inno Setup 6');
  const pwdMatches = iss.match(/RecoveryPwd(?:Confirm)?Edit\.Password\s*:=\s*True;/g) || [];
  assert.equal(pwdMatches.length, 2, 'both recovery password edits must set Password := True');
});

test('W2: 已启用公司数据库缺失时，预检必须报不完整且拒绝恢复（LEDGER_DB_MISSING）', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-w2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port = await freePort(), bPort = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const portal = spawn(process.execPath, [PORTAL, '--data', dir, '--port', String(port), '--base-port', String(bPort)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => stopProc(portal));
  await waitPing(base, portal);
  const adm = await reqJson(base, null, 'POST', '/api/portal/login', { username: 'admin', password: 'admin123', company: 'default' });
  await reqJson(base, adm.token, 'POST', '/api/portal/companies', { code: 'co_miss', name: '缺失库账套' });
  await stopProc(portal);

  fs.unlinkSync(path.join(dir, 'companies', 'co_miss', 'erp.db'));
  const ins = recovery.inspectDataDir(dir);
  assert.equal(ins.integrityOk, false);
  const miss = ins.ledgers.find(l => l.code === 'co_miss');
  assert.ok(miss && miss.missing === true && miss.integrityOk === false);
  const kv = recovery.formatInspectKv(recovery.publicInspectResult(ins));
  assert.match(kv, /^INTEGRITY_OK=0$/m);
  assert.throws(
    () => recovery.applyAdminRecovery({ dataDir: dir, username: 'admin', password: 'NewValidPassword1234', confirmLocalAdmin: true, isPrivileged: true, serviceRunning: false }),
    e => e.code === 'LEDGER_DB_MISSING'
  );
});

test('W3: 账套路径超出授权 dataDir（搬迁旧绝对路径/符号链接逃逸）时拒绝且不触碰外部副本', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-w3-root-'));
  const extDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-w3-ext-'));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(extDir, { recursive: true, force: true }); });
  const port = await freePort(), bPort = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const portal = spawn(process.execPath, [PORTAL, '--data', dir, '--port', String(port), '--base-port', String(bPort)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => stopProc(portal));
  await waitPing(base, portal);
  const adm = await reqJson(base, null, 'POST', '/api/portal/login', { username: 'admin', password: 'admin123', company: 'default' });
  await reqJson(base, adm.token, 'POST', '/api/portal/companies', { code: 'co_ext', name: '外部路径账套' });
  await stopProc(portal);

  // 将真实 DB 复制到外部目录，并把 registry.db 中的 companies.dir 指向外部旧路径
  const extDb = path.join(extDir, 'erp.db');
  fs.copyFileSync(path.join(dir, 'companies', 'co_ext', 'erp.db'), extDb);
  const extBytesBefore = fs.readFileSync(extDb);
  const reg = new DatabaseSync(path.join(dir, 'registry.db'));
  reg.prepare("UPDATE companies SET dir = ? WHERE code = 'co_ext'").run(extDir);
  reg.close();

  const insExt = recovery.inspectDataDir(dir);
  assert.equal(insExt.integrityOk, false);
  assert.equal(insExt.ledgers.find(l => l.code === 'co_ext').pathViolation, true);
  assert.throws(
    () => recovery.applyAdminRecovery({ dataDir: dir, username: 'admin', password: 'NewValidPassword1234', confirmLocalAdmin: true, isPrivileged: true, serviceRunning: false }),
    e => e.code === 'LEDGER_PATH_OUTSIDE_ROOT'
  );
  assert.deepEqual(fs.readFileSync(extDb), extBytesBefore, 'external copy must never be touched');

  // 符号链接逃逸场景
  const linkPath = path.join(dir, 'companies', 'co_sym');
  fs.symlinkSync(extDir, linkPath, 'dir');
  const reg2 = new DatabaseSync(path.join(dir, 'registry.db'));
  reg2.prepare("UPDATE companies SET dir = ? WHERE code = 'co_ext'").run(linkPath);
  reg2.close();
  const insSym = recovery.inspectDataDir(dir);
  assert.equal(insSym.integrityOk, false);
  assert.equal(insSym.ledgers.find(l => l.code === 'co_ext').pathViolation, true);
  assert.throws(
    () => recovery.applyAdminRecovery({ dataDir: dir, username: 'admin', password: 'NewValidPassword1234', confirmLocalAdmin: true, isPrivileged: true, serviceRunning: false }),
    e => e.code === 'LEDGER_PATH_OUTSIDE_ROOT'
  );
  assert.deepEqual(fs.readFileSync(extDb), extBytesBefore, 'symlink target must never be touched');
});

test('W4: 持久化事务状态阻止异常中断后启动 portal（503），且 CLI rollback 可全量恢复并清理状态', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-w4-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port1 = await freePort(), bPort1 = await freePort();
  const base1 = `http://127.0.0.1:${port1}`;
  const srv = spawn(process.execPath, [PORTAL, '--data', dir, '--port', String(port1), '--base-port', String(bPort1)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => stopProc(srv));
  await waitPing(base1, srv);
  await reqJson(base1, null, 'POST', '/api/portal/login', { username: 'admin', password: 'admin123', company: 'default' });
  await stopProc(srv);

  // 模拟恢复写状态文件后进程异常终止
  assert.throws(
    () => recovery.applyAdminRecovery({
      dataDir: dir,
      username: 'admin',
      password: 'NewValidPassword1234',
      confirmLocalAdmin: true,
      isPrivileged: true,
      serviceRunning: false,
      faultInjectAfterStateWrite: true,
    }),
    e => e.code === 'SIMULATED_CRASH'
  );
  const statePath = recovery.getRecoveryStatePath(dir);
  assert.ok(fs.existsSync(statePath), 'state file must persist after crash');
  checkAllBytesFreeOf(statePath, 'NewValidPassword1234');

  const ins = recovery.inspectDataDir(dir);
  assert.equal(ins.integrityOk, false);
  assert.equal(ins.pendingRecovery?.exists, true);
  assert.match(recovery.formatInspectKv(recovery.publicInspectResult(ins)), /^PENDING_RECOVERY=1$/m);

  // 再次 apply 必须被拦截
  assert.throws(
    () => recovery.applyAdminRecovery({ dataDir: dir, username: 'admin', password: 'NewValidPassword1234', confirmLocalAdmin: true, isPrivileged: true, serviceRunning: false }),
    e => e.code === 'RECOVERY_IN_PROGRESS'
  );

  // portal 检测到残留状态文件必须拒绝业务启动（503）
  const port2 = await freePort();
  const base2 = `http://127.0.0.1:${port2}`;
  const blockedPortal = spawn(process.execPath, [PORTAL, '--data', dir, '--port', String(port2)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => stopProc(blockedPortal));
  await new Promise(r => setTimeout(r, 800));
  const blockedResp = await fetch(base2 + '/api/ping').catch(() => null);
  assert.ok(!blockedResp || blockedResp.status === 503, `portal must block startup when state file exists, got ${blockedResp?.status}`);
  await stopProc(blockedPortal);

  // 执行 CLI rollback 后状态清除，portal 正常启动且旧密码有效
  const rb = runRecoveryCli(['rollback', '--data', dir, '--json']);
  assert.equal(rb.status, 0, rb.stdout + rb.stderr);
  const rbOut = JSON.parse(rb.stdout);
  assert.equal(rbOut.ok, true);
  assert.equal(rbOut.rolledBack, true);
  assert.equal(fs.existsSync(statePath), false);

  const port3 = await freePort(), bPort3 = await freePort();
  const base3 = `http://127.0.0.1:${port3}`;
  const okPortal = spawn(process.execPath, [PORTAL, '--data', dir, '--port', String(port3), '--base-port', String(bPort3)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => stopProc(okPortal));
  const ping3 = await waitPing(base3, okPortal);
  assert.ok(ping3 && ping3.ok);
  await reqJson(base3, null, 'POST', '/api/portal/login', { username: 'admin', password: 'admin123', company: 'default' });
});

test('W5: 禁用管理员规则与 portal 登录/切换全生命周期一致（绝不隐式重新启用）', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-w5-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port1 = await freePort(), bPort1 = await freePort();
  const base1 = `http://127.0.0.1:${port1}`;
  const p1 = spawn(process.execPath, [PORTAL, '--data', dir, '--port', String(port1), '--base-port', String(bPort1)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => stopProc(p1));
  await waitPing(base1, p1);
  const adm = await reqJson(base1, null, 'POST', '/api/portal/login', { username: 'admin', password: 'admin123', company: 'default' });
  await reqJson(base1, adm.token, 'POST', '/api/portal/companies', { code: 'co_b', name: '禁用测试公司' });
  await stopProc(p1);

  // 在 co_b 内将 admin 设为禁用
  const coBDb = path.join(dir, 'companies', 'co_b', 'erp.db');
  const dbB = new DatabaseSync(coBDb);
  dbB.prepare("UPDATE users SET disabled = 1 WHERE username = 'admin'").run();
  dbB.close();

  const res = recovery.applyAdminRecovery({
    dataDir: dir,
    username: 'admin',
    password: 'StrongRecoveredPassword123',
    confirmLocalAdmin: true,
    isPrivileged: true,
    serviceRunning: false,
  });
  assert.equal(res.ok, true);
  assert.ok(res.skippedDisabledLedgers.includes('co_b'));

  // 启动真实 portal：登录 default 200；登录或切换 co_b 均 403 且 disabled 仍为 1
  const port2 = await freePort(), bPort2 = await freePort();
  const base2 = `http://127.0.0.1:${port2}`;
  const p2 = spawn(process.execPath, [PORTAL, '--data', dir, '--port', String(port2), '--base-port', String(bPort2)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => stopProc(p2));
  await waitPing(base2, p2);
  const loginDef = await reqJson(base2, null, 'POST', '/api/portal/login', { username: 'admin', password: 'StrongRecoveredPassword123', company: 'default' });
  assert.ok(loginDef.token);
  await reqJson(base2, null, 'POST', '/api/portal/login', { username: 'admin', password: 'StrongRecoveredPassword123', company: 'co_b' }, 403);
  await reqJson(base2, loginDef.token, 'POST', '/api/portal/switch', { company: 'co_b' }, 403);
  await stopProc(p2);

  const dbCheck = new DatabaseSync(coBDb, { readOnly: true });
  const rowB = dbCheck.prepare("SELECT disabled FROM users WHERE username = 'admin'").get();
  dbCheck.close();
  assert.equal(Number(rowB.disabled), 1, 'co_b disabled flag must remain 1 across full portal lifecycle');
});

test('W6: 临时敏感文件清理失败时不得报成功且必须触发全量回滚', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-w6-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => stopProc(srv));
  await waitPing(base, srv);
  await reqJson(base, null, 'POST', '/api/login', { username: 'admin', password: 'admin123' });
  await stopProc(srv);

  const stale = path.join(dir, 'admin-password.txt');
  fs.writeFileSync(stale, 'TempSecret123456\n', 'utf8');
  assert.throws(
    () => recovery.applyAdminRecovery({
      dataDir: dir,
      username: 'admin',
      password: 'NewValidPassword1234',
      confirmLocalAdmin: true,
      isPrivileged: true,
      serviceRunning: false,
      cleanupUnlinkHook: () => { /* 模拟删除失败：不删除文件 */ },
    }),
    e => e.code === 'CLEANUP_FAILED' && e.cleanupOk === false && e.startupBlocked === true && e.dbRolledBack === true && e.rolledBack === false
  );
  assert.ok(fs.existsSync(stale));
  // 确认已回滚：旧密码 admin123 仍然有效
  const db = new DatabaseSync(path.join(dir, 'erp.db'), { readOnly: true });
  const row = db.prepare("SELECT salt, hash FROM users WHERE username = 'admin'").get();
  db.close();
  assert.equal(recovery.checkPwd(row, 'admin123'), true);
});

test('W7: 备份目录 ACL 保护失败立即销毁中止；.iss 写密前预保 ACL；.ps1 保持纯 ASCII', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-w7-'));
  try {
    const dbFile = path.join(dir, 'erp.db');
    const db = new DatabaseSync(dbFile);
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY);');
    db.close();

    assert.throws(
      () => recovery.createConsistentBackup(
        [{ key: 'registry', code: 'registry', livePath: dbFile }],
        dir,
        { username: 'admin', actor: 'test', mode: 'legacy' },
        { aclHook: () => false }
      ),
      e => e.code === 'ACL_PROTECT_FAILED'
    );
    const backupsDir = path.join(dir, 'backups');
    const entries = fs.existsSync(backupsDir) ? fs.readdirSync(backupsDir) : [];
    assert.equal(entries.length, 0, 'unprotected backup directory must be removed immediately on ACL failure');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const iss = fs.readFileSync(path.join(root, 'windows', 'xerp.iss'), 'utf8');
  const prepIdx = iss.indexOf('-Action prepare-init-password');
  const writeIdx = iss.indexOf("SaveStringsToUTF8FileWithoutBOM(DataDir() + '\\admin-password.txt'");
  const protIdx = iss.indexOf('-Action protect-init-password');
  assert.ok(prepIdx > 0 && writeIdx > prepIdx && protIdx > writeIdx, 'prepare-init-password MUST execute before writing admin-password.txt');
  assert.match(iss, /RolledBack and CleanupOk and \(PendingSecretDir = ''\) and \(not FileExists\(DataDir\(\) \+ '\\\.admin-recovery-state\.json'\)\) and \(not FileExists\(DataDir\(\) \+ '\\\.deployment-migration-state\.json'\)\)/);

  const ps1Bytes = fs.readFileSync(path.join(root, 'windows', 'xerp-service.ps1'));
  assert.equal(ps1Bytes.some(b => b > 127), false, 'xerp-service.ps1 must stay 100% ASCII-only');
  const ps1 = ps1Bytes.toString('ascii');
  assert.match(ps1, /'prepare-init-password'/);
  assert.match(ps1, /'recover-rollback'/);
});

test('P1-W2: 登记路径缺失时绝不静默用默认路径替代，win-admin-recovery 与 portal 统一拒绝', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-p1w2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port = await freePort(), bPort = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const p1 = spawn(process.execPath, [PORTAL, '--data', dir, '--port', String(port), '--base-port', String(bPort)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => stopProc(p1));
  await waitPing(base, p1);
  const adm = await reqJson(base, null, 'POST', '/api/portal/login', { username: 'admin', password: 'admin123', company: 'default' });
  await reqJson(base, adm.token, 'POST', '/api/portal/companies', { code: 'co_alt', name: '登记路径测试账套' });
  await stopProc(p1);

  // 即使默认回退位置 companies/co_alt/erp.db 存在，登记路径指向 dataDir 内另一缺失子目录时也必须报 LEDGER_DB_MISSING
  const missingRegistered = path.join(dir, 'companies', 'co_alt_moved');
  const reg = new DatabaseSync(path.join(dir, 'registry.db'));
  reg.prepare("UPDATE companies SET dir = ? WHERE code = 'co_alt'").run(missingRegistered);
  reg.close();

  const ins = recovery.inspectDataDir(dir);
  assert.equal(ins.integrityOk, false);
  const rec = ins.ledgers.find(l => l.code === 'co_alt');
  assert.ok(rec && rec.missing === true && rec.exists === false);
  assert.throws(
    () => recovery.applyAdminRecovery({ dataDir: dir, username: 'admin', password: 'NewValidPassword1234', confirmLocalAdmin: true, isPrivileged: true, serviceRunning: false }),
    e => e.code === 'LEDGER_DB_MISSING'
  );

  // portal 启动同样阻断（503），不得静默新建或替代数据库
  const port2 = await freePort(), bPort2 = await freePort();
  const base2 = `http://127.0.0.1:${port2}`;
  const p2 = spawn(process.execPath, [PORTAL, '--data', dir, '--port', String(port2), '--base-port', String(bPort2)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => stopProc(p2));
  await new Promise(r => setTimeout(r, 800));
  const resp = await fetch(base2 + '/api/ping').catch(() => null);
  assert.ok(!resp || resp.status === 503, `portal must block startup when registered DB missing, got ${resp?.status}`);
});

test('P1-W4: 回滚校验 manifestSha256、清理辅助文件(-wal/-shm/-journal)及校验 preStateDigest', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-p1w4-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => stopProc(srv));
  await waitPing(base, srv);
  await reqJson(base, null, 'POST', '/api/login', { username: 'admin', password: 'admin123' });
  await stopProc(srv);

  assert.throws(
    () => recovery.applyAdminRecovery({
      dataDir: dir, username: 'admin', password: 'NewValidPassword1234',
      confirmLocalAdmin: true, isPrivileged: true, serviceRunning: false, faultInjectAfterStateWrite: true,
    }),
    e => e.code === 'SIMULATED_CRASH'
  );
  const statePath = recovery.getRecoveryStatePath(dir);
  const st = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.ok(st.manifestSha256, 'state must record manifestSha256');
  const origManifestText = fs.readFileSync(st.manifestPath, 'utf8');
  const origManifest = JSON.parse(origManifestText);
  assert.ok(origManifest.files[0].preStateDigest, 'manifest must record preStateDigest');

  // 篡改 manifest.json 必须被 rollbackPendingRecovery 拒绝（MANIFEST_TAMPERED）且保留状态文件
  fs.writeFileSync(st.manifestPath, origManifestText + '\n', 'utf8');
  assert.throws(
    () => recovery.rollbackPendingRecovery({ dataDir: dir, isPrivileged: true, serviceRunning: false }),
    e => e.code === 'MANIFEST_TAMPERED'
  );
  assert.ok(fs.existsSync(statePath));

  // 恢复 manifest 并伪造残留辅助文件 -wal/-shm/-journal -> 回滚应清理全部辅助文件并校验 preStateDigest 通过
  fs.writeFileSync(st.manifestPath, origManifestText, 'utf8');
  for (const sfx of ['-wal', '-shm', '-journal']) {
    fs.writeFileSync(path.join(dir, 'erp.db' + sfx), 'stale-aux', 'utf8');
  }
  const rb = recovery.rollbackPendingRecovery({ dataDir: dir, isPrivileged: true, serviceRunning: false });
  assert.equal(rb.ok, true);
  assert.equal(rb.rolledBack, true);
  for (const sfx of ['-wal', '-shm', '-journal']) {
    assert.equal(fs.existsSync(path.join(dir, 'erp.db' + sfx)), false, `auxiliary file erp.db${sfx} must be removed on rollback`);
  }
  assert.equal(fs.existsSync(statePath), false);
});

test('P1-W6: .recovery-tmp-* 清理失败必触发回滚且阻断 portal 启动；ps1/iss 失败安全闭环契约', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-p1w6-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => stopProc(srv));
  await waitPing(base, srv);
  await reqJson(base, null, 'POST', '/api/login', { username: 'admin', password: 'admin123' });
  await stopProc(srv);

  const tmpSecretDir = path.join(dir, '.recovery-tmp-leftover01');
  fs.mkdirSync(tmpSecretDir, { recursive: true });
  fs.writeFileSync(path.join(tmpSecretDir, 'pwd.tmp'), 'SecretNeverLog1234', 'utf8');
  assert.throws(
    () => recovery.applyAdminRecovery({
      dataDir: dir, username: 'admin', password: 'NewValidPassword1234',
      confirmLocalAdmin: true, isPrivileged: true, serviceRunning: false,
      cleanupUnlinkHook: () => {},
    }),
    e => e.code === 'CLEANUP_FAILED' && e.cleanupOk === false && e.startupBlocked === true && e.dbRolledBack === true && e.rolledBack === false
  );

  // portal 启动检测到残留 .recovery-tmp-* 会自动清理并在清理失败时阻断；正常存在时先确认可清理
  const ps1 = fs.readFileSync(path.join(root, 'windows', 'xerp-service.ps1'));
  assert.equal(ps1.some(b => b > 127), false, 'xerp-service.ps1 must stay 100% ASCII-only');
  const ps1Text = ps1.toString('ascii');
  assert.match(ps1Text, /cleanup-secret failed: secret target still exists/);
  assert.match(ps1Text, /CODE=CLEANUP_FAILED/);
  assert.match(ps1Text, /if \(-not \(Remove-SecretSecurely \$origSecretFile\)\)/);

  const iss = fs.readFileSync(path.join(root, 'windows', 'xerp.iss'), 'utf8');
  assert.match(iss, /function CleanupSecretPath\(const PsScript, TargetPath: String\): Boolean;/);
  assert.match(iss, /Result := \(Code = 0\) and \(GetKvValue\(ResLines, 'OK'\) = '1'\) and CleanupOkOut;/);
});

test('P2-W7: 最终有效 ACL 策略校验失败时销毁备份目录并中止（ACL_VERIFY_FAILED）；ps1 Test-PathAdminSystemAcl 契约', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-p2w7-'));
  try {
    const dbFile = path.join(dir, 'erp.db');
    const db = new DatabaseSync(dbFile);
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY);');
    db.close();
    assert.throws(
      () => recovery.createConsistentBackup(
        [{ key: 'registry', code: 'registry', livePath: dbFile }],
        dir,
        { username: 'admin', actor: 'test', mode: 'legacy' },
        { aclVerifyHook: () => false }
      ),
      e => e.code === 'ACL_VERIFY_FAILED'
    );
    const backupsDir = path.join(dir, 'backups');
    assert.equal(fs.existsSync(backupsDir) ? fs.readdirSync(backupsDir).length : 0, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const ps1 = fs.readFileSync(path.join(root, 'windows', 'xerp-service.ps1'), 'ascii');
  assert.match(ps1, /function Test-PathAdminSystemAcl/);
  assert.match(ps1, /AreAccessRulesProtected/);
  assert.match(ps1, /S-1-5-32-544/);
  assert.match(ps1, /S-1-5-18/);
  assert.match(ps1, /return \(Test-PathAdminSystemAcl \$TargetPath \$IsDirectory\)/);
});

test('Dot9-W2: win-admin-recovery 与 portal 共享 ledger-paths.js（拒绝空 dir、重复路径；受控迁移需显式确认且保留原目录）', async t => {
  const lp = require(path.join(root, 'src', 'ledger-paths.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-dot9w2-'));
  const newRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-dot9w2-new-'));
  t.after(() => { fs.rmSync(dir, { recursive: true, force: true }); fs.rmSync(newRoot, { recursive: true, force: true }); });

  const port = await freePort(), bPort = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const portal = spawn(process.execPath, [PORTAL, '--data', dir, '--port', String(port), '--base-port', String(bPort)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => stopProc(portal));
  await waitPing(base, portal);
  const adm = await reqJson(base, null, 'POST', '/api/portal/login', { username: 'admin', password: 'admin123', company: 'default' });
  await reqJson(base, adm.token, 'POST', '/api/portal/companies', { code: 'co_b', name: '共享校验账套B' });
  await stopProc(portal);

  // 1) 空 dir -> UNREGISTERED_DIR（绝不回退默认路径）
  const reg = new DatabaseSync(path.join(dir, 'registry.db'));
  const origB = reg.prepare("SELECT id, code, name, dir, enabled FROM companies WHERE code = 'co_b'").get();
  reg.prepare("UPDATE companies SET dir = '' WHERE code = 'co_b'").run();
  const rowsUnreg = reg.prepare('SELECT id, code, name, dir, enabled FROM companies').all();
  assert.equal(lp.validatePortalLedgers(rowsUnreg, dir).violations[0].codeError, 'UNREGISTERED_DIR');
  const insUnreg = recovery.inspectDataDir(dir);
  assert.equal(insUnreg.integrityOk, false);
  assert.equal(insUnreg.ledgers.find(l => l.code === 'co_b').pathViolation, true);

  // 2) 重复指向同一数据库 -> DUPLICATE_LEDGER_PATH
  const defDir = reg.prepare("SELECT dir FROM companies WHERE code = 'default'").get().dir;
  reg.prepare("UPDATE companies SET dir = ? WHERE code = 'co_b'").run(defDir);
  const rowsDup = reg.prepare('SELECT id, code, name, dir, enabled FROM companies').all();
  assert.ok(lp.validatePortalLedgers(rowsDup, dir).violations.some(v => v.codeError === 'DUPLICATE_LEDGER_PATH'));
  assert.equal(recovery.inspectDataDir(dir).integrityOk, false);

  // 恢复原始 dir 并测试受控迁移 relocateCompanyDirWithConfirmation
  reg.prepare("UPDATE companies SET dir = ? WHERE code = 'co_b'").run(origB.dir);
  const targetBDir = path.join(newRoot, 'companies', 'co_b');
  fs.mkdirSync(targetBDir, { recursive: true });
  const origBytes = fs.readFileSync(path.join(origB.dir, 'erp.db'));
  fs.writeFileSync(path.join(targetBDir, 'erp.db'), origBytes);

  // 未显式确认 -> RELOCATION_CONFIRM_REQUIRED
  const unconfirmed = recovery.relocateCompanyDirWithConfirmation(reg, origB, newRoot, { expectedOldRoot: dir, confirmRelocation: false });
  assert.equal(unconfirmed.ok, false);
  assert.equal(unconfirmed.code, 'RELOCATION_CONFIRM_REQUIRED');
  // 原根目录不匹配 -> OLD_DIR_OUTSIDE_ROOT
  const wrongOldRoot = recovery.relocateCompanyDirWithConfirmation(reg, origB, newRoot, { expectedOldRoot: newRoot, confirmRelocation: true });
  assert.equal(wrongOldRoot.ok, false);
  assert.equal(wrongOldRoot.code, 'OLD_DIR_OUTSIDE_ROOT');
  // 目标库损坏 -> TARGET_DB_CORRUPT
  fs.writeFileSync(path.join(targetBDir, 'erp.db'), 'corrupt-bytes');
  const corrupt = recovery.relocateCompanyDirWithConfirmation(reg, origB, newRoot, { expectedOldRoot: dir, confirmRelocation: true });
  assert.equal(corrupt.ok, false);
  assert.equal(corrupt.code, 'TARGET_DB_CORRUPT');
  // 合法迁移 -> 成功更新登记且保留原目录不动
  fs.writeFileSync(path.join(targetBDir, 'erp.db'), origBytes);
  const okMove = recovery.relocateCompanyDirWithConfirmation(reg, origB, newRoot, { expectedOldRoot: dir, confirmRelocation: true });
  assert.equal(okMove.ok, true);
  assert.equal(reg.prepare("SELECT dir FROM companies WHERE code = 'co_b'").get().dir, okMove.newDir);
  assert.deepEqual(fs.readFileSync(path.join(origB.dir, 'erp.db')), origBytes, 'original directory DB must remain untouched');
  reg.close();
});

test('Dot9-W6: 清理失败保持 cleanup_failed 状态、返回 CLEANUP_OK=0/STARTUP_BLOCKED=1，rollbackPendingRecovery 同样 fail-closed，且 ps1/iss 阻断启动', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-dot9w6-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const srv = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => stopProc(srv));
  await waitPing(base, srv);
  await reqJson(base, null, 'POST', '/api/login', { username: 'admin', password: 'admin123' });
  await stopProc(srv);

  const tmpDir = path.join(dir, '.recovery-tmp-dot9w6');
  fs.mkdirSync(tmpDir, { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'pwd.tmp'), 'SecretDot9W6!2026', 'utf8');

  let caught = null;
  try {
    recovery.applyAdminRecovery({
      dataDir: dir, username: 'admin', password: 'NewValidPassword1234',
      confirmLocalAdmin: true, isPrivileged: true, serviceRunning: false,
      cleanupUnlinkHook: () => {},
    });
  } catch (e) { caught = e; }
  assert.ok(caught);
  assert.equal(caught.code, 'CLEANUP_FAILED');
  assert.equal(caught.cleanupOk, false);
  assert.equal(caught.startupBlocked, true);
  assert.equal(caught.dbRolledBack, true);
  assert.equal(caught.rolledBack, false, 'cleanup failure must stay startup-blocked and not report clean rollback');

  const stPath = recovery.getRecoveryStatePath(dir);
  assert.ok(fs.existsSync(stPath), 'state file must persist with cleanup_failed status');
  const st = JSON.parse(fs.readFileSync(stPath, 'utf8'));
  assert.equal(st.status, 'cleanup_failed');
  assert.equal(st.code, 'CLEANUP_FAILED');

  const kv = recovery.formatApplyKv({
    ok: false, code: caught.code, error: caught.message,
    rolledBack: caught.rolledBack, cleanupOk: caught.cleanupOk, startupBlocked: caught.startupBlocked,
  });
  assert.match(kv, /^CLEANUP_OK=0$/m);
  assert.match(kv, /^STARTUP_BLOCKED=1$/m);

  // rollbackPendingRecovery 清理仍失败 -> 保持 CLEANUP_FAILED 与状态文件
  assert.throws(
    () => recovery.rollbackPendingRecovery({
      dataDir: dir, isPrivileged: true, serviceRunning: false,
      cleanupUnlinkHook: () => {},
    }),
    e => e.code === 'CLEANUP_FAILED' && e.cleanupOk === false && e.startupBlocked === true && e.dbRolledBack === true && e.rolledBack === false
  );
  assert.ok(fs.existsSync(stPath));

  // 允许清理后 rollbackPendingRecovery 成功并清除临时目录与状态文件
  const rbOk = recovery.rollbackPendingRecovery({ dataDir: dir, isPrivileged: true, serviceRunning: false });
  assert.equal(rbOk.ok, true);
  assert.equal(rbOk.rolledBack, true);
  assert.equal(rbOk.cleanupOk, true);
  assert.equal(rbOk.startupBlocked, false);
  assert.equal(fs.existsSync(tmpDir), false);
  assert.equal(fs.existsSync(stPath), false);

  // Static contracts for ps1 & iss
  const ps1 = fs.readFileSync(path.join(root, 'windows', 'xerp-service.ps1'), 'ascii');
  assert.match(ps1, /CLEANUP_OK=0/);
  assert.match(ps1, /STARTUP_BLOCKED=1/);
  assert.match(ps1, /\$recoveryState = Join-Path \$DataDir '\.admin-recovery-state\.json'/);
  assert.match(ps1, /\$migrationState = Join-Path \$DataDir '\.deployment-migration-state\.json'/);
  assert.match(ps1, /\$leftoverTmpDirs = @\(Get-ChildItem -LiteralPath \$DataDir -Directory -Force -Filter '\.recovery-tmp-\*'/);
  assert.match(ps1, /install\/start blocked: pending recovery\/migration state \(\.admin-recovery-state\.json \/ \.deployment-migration-state\.json\) or leftover \.recovery-tmp-\* directory detected/);

  const iss = fs.readFileSync(path.join(root, 'windows', 'xerp.iss'), 'utf8');
  assert.match(iss, /Source: "\{#StageDir\}\\app\\ledger-paths\.js"; DestDir: "\{app\}"/);
  assert.match(iss, /ExtractTemporaryFile\('ledger-paths\.js'\)/);
  assert.match(iss, /var RolledBackOut, CleanupOkOut: Boolean/);
  assert.match(iss, /if GetKvValue\(ResLines, 'CLEANUP_OK'\) = '0' then\s+CleanupOkOut := False;/);
  assert.match(iss, /if RolledBack and CleanupOk and \(PendingSecretDir = ''\) and \(not FileExists\(DataDir\(\) \+ '\\\.admin-recovery-state\.json'\)\) and \(not FileExists\(DataDir\(\) \+ '\\\.deployment-migration-state\.json'\)\) then/);
});

test('Dot9-W7: POSIX 递归拒绝目录内宽松权限子文件与符号链接后代；win32/ps1 核对 Owner/ReparsePoint/继承/Deny/OI+CI/$isRoot/setowner/递归', () => {
  const baseDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-dot9w7-'));
  try {
    // 1) 目录本身 0700，但后代子文件 0644 -> 必须拒绝 ACL_VERIFY_FAILED
    const d1 = path.join(baseDir, 'perm');
    fs.mkdirSync(d1, { mode: 0o700 });
    fs.chmodSync(d1, 0o700);
    const child = path.join(d1, 'sub', 'leak.db');
    fs.mkdirSync(path.dirname(child), { mode: 0o700 });
    fs.chmodSync(path.dirname(child), 0o700);
    fs.writeFileSync(child, 'data', { mode: 0o644 });
    fs.chmodSync(child, 0o644);
    assert.throws(
      () => recovery.verifyPathAdminOnlyAcl(d1, { isDir: true }),
      e => e.code === 'ACL_VERIFY_FAILED'
    );
    fs.chmodSync(child, 0o600);
    assert.equal(recovery.verifyPathAdminOnlyAcl(d1, { isDir: true }), true);

    // 2) 目录内含符号链接后代 -> 必须拒绝 ACL_VERIFY_FAILED
    const d2 = path.join(baseDir, 'sym');
    fs.mkdirSync(d2, { mode: 0o700 });
    fs.chmodSync(d2, 0o700);
    fs.symlinkSync(child, path.join(d2, 'evil-link'));
    assert.throws(
      () => recovery.verifyPathAdminOnlyAcl(d2, { isDir: true }),
      e => e.code === 'ACL_VERIFY_FAILED'
    );
  } finally {
    fs.rmSync(baseDir, { recursive: true, force: true });
  }

  // Static contract checks for win32 verifier in both win-admin-recovery.js & xerp-service.ps1
  const recJs = fs.readFileSync(path.join(root, 'windows', 'win-admin-recovery.js'), 'utf8');
  const ps1 = fs.readFileSync(path.join(root, 'windows', 'xerp-service.ps1'), 'ascii');
  for (const [label, src] of [['win-admin-recovery.js', recJs], ['xerp-service.ps1', ps1]]) {
    assert.match(src, /GetOwner\(\[Security\.Principal\.SecurityIdentifier\]\)\.Value/, `${label} must check owner SID`);
    assert.match(src, /ReparsePoint/, `${label} must reject reparse points`);
    assert.match(src, /\.IsInherited/, `${label} must reject inherited ACEs on root`);
    assert.match(src, /\$isRoot|\$IsRoot/, `${label} must distinguish root vs descendant inheritance`);
    assert.match(src, /AccessControlType -eq 'Deny'/, `${label} must reject Deny ACEs`);
    assert.match(src, /ContainerInherit/, `${label} must check ContainerInherit`);
    assert.match(src, /ObjectInherit/, `${label} must check ObjectInherit`);
    assert.match(src, /PropagationFlags/, `${label} must check PropagationFlags`);
    assert.match(src, /\/setowner/, `${label} must set owner before restricting ACL`);
    assert.match(src, /Get-ChildItem -LiteralPath .* -Recurse -Force/, `${label} must recursively verify descendants`);
  }
});

test('Dot7-W6: inspectDataDir 标记迁移状态与残留 .recovery-tmp-*；ps1 全扫描 -ErrorAction Stop 且 recover-rollback 输出 CLEANUP_OK/STARTUP_BLOCKED', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-dot7w6-'));
  try {
    const dbPath = path.join(dir, 'erp.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY);');
    db.close();
    fs.writeFileSync(path.join(dir, '.deployment-migration-state.json'), '{"phase":"migrating"}\n', 'utf8');
    fs.mkdirSync(path.join(dir, '.recovery-tmp-left01'));
    const ins = recovery.inspectDataDir(dir);
    assert.equal(ins.integrityOk, false);
    assert.equal(ins.migrationStateExists, true);
    assert.deepEqual(ins.leftoverTmpDirs, ['.recovery-tmp-left01']);
    assert.match(ins.errors.join('；'), /\.deployment-migration-state\.json/);
    assert.match(ins.errors.join('；'), /\.recovery-tmp-left01/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const ps1 = fs.readFileSync(path.join(root, 'windows', 'xerp-service.ps1'), 'ascii');
  assert.doesNotMatch(ps1, /-Filter '\.recovery-tmp-\*' -ErrorAction SilentlyContinue/);
  assert.match(ps1, /Get-ChildItem -LiteralPath \$DataDir -Directory -Force -Filter '\.recovery-tmp-\*' -ErrorAction Stop/);
  assert.match(ps1, /recover-rollback cleanup scan failed:/);
  assert.match(ps1, /CODE=CLEANUP_FAILED`nROLLED_BACK=0`nCLEANUP_OK=0`nSTARTUP_BLOCKED=1/);
});

test('Dot7-W7: createConsistentBackup 写入全部 *.db 与 manifest.json 后执行最终 ACL/继承校验，失败即销毁；POSIX 产物均 0600', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rec-dot7w7-'));
  try {
    const dbFile = path.join(dir, 'erp.db');
    const db = new DatabaseSync(dbFile);
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY);');
    db.close();

    // 1) 正常创建：所有 backup *.db 与 manifest.json 在最终 verify 时刻均已存在，且 POSIX 权限为 0600
    const calls = [];
    const okRes = recovery.createConsistentBackup(
      [{ key: 'registry', code: 'registry', livePath: dbFile }],
      dir,
      { username: 'admin', actor: 'test', mode: 'legacy' },
      {
        aclVerifyHook: (targetPath, meta) => {
          const files = fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()
            ? fs.readdirSync(targetPath).sort()
            : [];
          calls.push({ targetPath, isDir: !!meta?.isDir, files });
          return true;
        },
      }
    );
    const last = calls[calls.length - 1];
    assert.ok(last && last.isDir && last.files.includes('manifest.json') && last.files.includes('registry.db'),
      `final ACL verify must run after all backup DBs and manifest.json exist, got ${JSON.stringify(calls)}`);
    for (const fn of ['registry.db', 'manifest.json']) {
      const m = fs.statSync(path.join(okRes.backupDir, fn)).mode & 0o777;
      assert.equal(m & 0o077, 0, `${fn} mode ${m.toString(8)} must not expose group/other bits`);
    }

    // 2) 仅在全部文件写完后的最终校验失败 -> 抛 ACL_VERIFY_FAILED 且立即销毁备份目录
    let seenFinal = false;
    assert.throws(
      () => recovery.createConsistentBackup(
        [{ key: 'registry', code: 'registry', livePath: dbFile }],
        dir,
        { username: 'admin', actor: 'test', mode: 'legacy' },
        {
          aclVerifyHook: (targetPath, meta) => {
            if (meta?.isDir && fs.existsSync(path.join(targetPath, 'manifest.json'))) {
              seenFinal = true;
              return false;
            }
            return true;
          },
        }
      ),
      e => e.code === 'ACL_VERIFY_FAILED'
    );
    assert.equal(seenFinal, true);
    assert.deepEqual(fs.readdirSync(path.join(dir, 'backups')).sort(), [path.basename(okRes.backupDir)]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }

  const ps1 = fs.readFileSync(path.join(root, 'windows', 'xerp-service.ps1'), 'ascii');
  assert.match(ps1, /post-write secret directory\/file ACL verification failed/);
  assert.match(ps1, /CODE=ACL_VERIFY_FAILED/);
});
