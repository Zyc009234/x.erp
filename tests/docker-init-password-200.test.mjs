import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');

async function freePort() {
  const s = net.createServer();
  await new Promise((r, j) => { s.once('error', j); s.listen(0, '127.0.0.1', r); });
  const p = s.address().port;
  await new Promise(r => s.close(r));
  return p;
}

async function bootServer(t, { kind = 'server', env = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-docker-pwd-'));
  const port = await freePort();
  const basePort = await freePort();
  const args = [path.join(root, 'src', kind + '.js'), '--data', dir, '--port', String(port)];
  if (kind === 'portal') args.push('--base-port', String(basePort));
  else args.push('--host', '127.0.0.1');
  const child = spawn(process.execPath, args, {
    env: { ...process.env, XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '', XERP_ADMIN_PASSWORD: '', XERP_DEMO: '', XERP_NO_DEMO: '1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', b => { logs += b; });
  child.stderr.on('data', b => { logs += b; });
  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(base + '/api/ping')).ok) break; } catch {}
    if (child.exitCode !== null) throw new Error('server exited early: ' + logs);
    await new Promise(r => setTimeout(r, 80));
  }
  t.after(async () => {
    if (child.exitCode === null) {
      const done = new Promise(r => child.once('exit', r));
      child.kill('SIGTERM');
      await done;
    }
    if (kind === 'portal') await new Promise(r => setTimeout(r, 250));
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const call = async (m, u, b, token) => {
    const res = await fetch(base + u, {
      method: m,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: b === undefined ? undefined : JSON.stringify(b),
    });
    return { status: res.status, data: await res.json() };
  };
  return { dir, base, logs: () => logs, call };
}

test('#200 Docker 模式未设密码：生成随机一次性初始密码(0600)、拒用 admin123、首登强改密码、改密后删文件放行', async t => {
  const s = await bootServer(t, { env: { XERP_PLAT: 'docker' } });
  const pwdFile = path.join(s.dir, 'initial-admin-password.txt');
  assert.ok(fs.existsSync(pwdFile), 'must create initial-admin-password.txt');
  const mode = fs.statSync(pwdFile).mode & 0o777;
  assert.equal(mode, 0o600, 'password file must have 0600 permissions');
  const initPwd = fs.readFileSync(pwdFile, 'utf8').trim();
  assert.equal(initPwd.length, 12);
  assert.notEqual(initPwd, 'admin123');
  assert.ok(s.logs().includes(initPwd), 'startup logs must print generated initial password');

  const ping = await s.call('GET', '/api/ping');
  assert.equal(ping.data.dockerRandomPwd, true);

  // admin123 must fail
  assert.equal((await s.call('POST', '/api/login', { username: 'admin', password: 'admin123' })).status, 401);

  // Login with random password returns mustChangePwd: true
  const login = await s.call('POST', '/api/login', { username: 'admin', password: initPwd });
  assert.equal(login.status, 200);
  assert.equal(login.data.user.mustChangePwd, true);
  const tk = login.data.token;

  // Business mutation blocked while mustChangePwd is true
  const blocked = await s.call('POST', '/api/products', { name: '拦截测试品', unit: '个' }, tk);
  assert.equal(blocked.status, 403);
  assert.equal(blocked.data.code, 'MUST_CHANGE_PASSWORD');

  // Cannot keep same password or switch to admin123
  assert.equal((await s.call('POST', '/api/password', { oldPassword: initPwd, newPassword: initPwd }, tk)).status, 400);
  assert.equal((await s.call('POST', '/api/password', { oldPassword: initPwd, newPassword: 'admin123' }, tk)).status, 400);

  // Changing to a strong password succeeds, deletes password file, clears flag, and unlocks API
  const chg = await s.call('POST', '/api/password', { oldPassword: initPwd, newPassword: 'Strong#Pwd2026' }, tk);
  assert.equal(chg.status, 200);
  assert.equal(fs.existsSync(pwdFile), false, 'initial-admin-password.txt must be deleted after password change');
  const ping2 = await s.call('GET', '/api/ping');
  assert.equal(ping2.data.dockerRandomPwd, false);

  const allowed = await s.call('POST', '/api/products', { name: '解锁测试品', unit: '个' }, tk);
  assert.equal(allowed.status, 200);

  // Subsequent login has mustChangePwd unset
  const login2 = await s.call('POST', '/api/login', { username: 'admin', password: 'Strong#Pwd2026' });
  assert.equal(login2.status, 200);
  assert.ok(!login2.data.user.mustChangePwd);
});

test('#200 Docker 模式显式设置强密码：不写随机密码文件、不强制改密', async t => {
  const s = await bootServer(t, { env: { XERP_PLAT: 'docker', XERP_ADMIN_PASSWORD: 'MyStrongPassword99' } });
  assert.equal(fs.existsSync(path.join(s.dir, 'initial-admin-password.txt')), false);
  const login = await s.call('POST', '/api/login', { username: 'admin', password: 'MyStrongPassword99' });
  assert.equal(login.status, 200);
  assert.ok(!login.data.user.mustChangePwd);
  assert.equal((await s.call('POST', '/api/products', { name: 'OK', unit: '个' }, login.data.token)).status, 200);
});

test('#200 Docker 演示模式(XERP_DEMO=1)：保留 admin/admin123 且不强改密码', async t => {
  const s = await bootServer(t, { env: { XERP_PLAT: 'docker', XERP_DEMO: '1', XERP_NO_DEMO: '' } });
  assert.equal(fs.existsSync(path.join(s.dir, 'initial-admin-password.txt')), false);
  const login = await s.call('POST', '/api/login', { username: 'admin', password: 'admin123' });
  assert.equal(login.status, 200);
  assert.ok(!login.data.user.mustChangePwd);
});

test('#200 portal.js 网关在 Docker 模式下透传 mustChangePwd 标志', async t => {
  const s = await bootServer(t, { kind: 'portal', env: { XERP_PLAT: 'docker' } });
  const pwdFile = path.join(s.dir, 'initial-admin-password.txt');
  assert.ok(fs.existsSync(pwdFile), 'portal default company must generate random initial password in Docker mode');
  const initPwd = fs.readFileSync(pwdFile, 'utf8').trim();
  const login = await s.call('POST', '/api/portal/login', { username: 'admin', password: initPwd });
  assert.equal(login.status, 200);
  assert.equal(login.data.mustChangePwd, true);
  assert.equal(login.data.user.mustChangePwd, true);
});
