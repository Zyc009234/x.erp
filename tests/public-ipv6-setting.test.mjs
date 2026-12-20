import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(root, 'src', 'server.js');
const PORTAL = path.join(root, 'src', 'portal.js');
const INDEX_HTML = path.join(root, 'src', 'index.html');

function getLanIpv4() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const ni of list || []) {
      if (!ni.internal && (ni.family === 'IPv4' || ni.family === 4)) return ni.address;
    }
  }
  return null;
}

function canConnect(host, port, timeoutMs = 1500) {
  return new Promise(resolve => {
    const s = net.connect({ host, port });
    let done = false;
    const finish = ok => {
      if (done) return;
      done = true;
      try { s.destroy(); } catch {}
      resolve(ok);
    };
    s.setTimeout(timeoutMs, () => finish(false));
    s.once('connect', () => finish(true));
    s.once('error', () => finish(false));
  });
}

async function waitPing(base, child) {
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(base + '/api/ping');
      if (r.ok) return await r.json();
    } catch {}
    if (child.exitCode !== null) return null;
    await new Promise(r => setTimeout(r, 100));
  }
  return null;
}

async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise(resolve => child.once('exit', resolve));
  try { child.kill('SIGTERM'); } catch {}
  await Promise.race([exited, new Promise(r => setTimeout(r, 3000))]);
  if (child.exitCode === null) {
    try { child.kill('SIGKILL'); } catch {}
    await new Promise(r => setTimeout(r, 300));
  }
}

async function reqJson(base, p, { method = 'GET', token = '', body } = {}) {
  const headers = {};
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const r = await fetch(base + p, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: r.status, data };
}

test('Portal 网关（fnOS/Docker/Windows）：默认仅监听 IPv4 不含公网 IPv6，开关仅全局管理员可用且持久化重启生效', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-portal-ipv6-'));
  const port = 35100 + Math.floor(Math.random() * 1000);
  const basePort = port + 200;
  const base = `http://127.0.0.1:${port}`;
  const lanIp = getLanIpv4();
  const env = { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' };
  let child = null;
  t.after(async () => {
    await stopChild(child);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1) 默认启动：应只监听 0.0.0.0，不监听 IPv6
  child = spawn(process.execPath, [PORTAL, '--data', dir, '--port', String(port), '--base-port', String(basePort)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  let logs1 = '';
  child.stdout.on('data', d => { logs1 += d.toString(); });
  child.stderr.on('data', d => { logs1 += d.toString(); });
  const ping1 = await waitPing(base, child);
  assert.equal(ping1?.app, 'XERP', 'portal should boot; logs: ' + logs1);

  assert.equal(await canConnect('127.0.0.1', port), true, 'IPv4 loopback must be reachable');
  if (lanIp) {
    assert.equal(await canConnect(lanIp, port), true, `LAN IPv4 (${lanIp}) must be reachable`);
  }
  assert.equal(await canConnect('::1', port), false, 'IPv6 must NOT be listening by default');

  // 管理员登录（Portal 走 /api/portal/login）
  const login = await reqJson(base, '/api/portal/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  const adminToken = login.data.token;

  // 默认状态检查
  const st0 = await reqJson(base, '/api/settings/network', { token: adminToken });
  assert.equal(st0.status, 200);
  assert.equal(st0.data.allowPublicIpv6, false);
  assert.equal(st0.data.activeListenHost, '0.0.0.0');
  assert.equal(st0.data.activeIpv6, false);
  assert.equal(st0.data.restartRequired, false);
  assert.equal(st0.data.mode, 'portal');

  // 创建普通用户，验证无权访问与修改
  const mkUser = await reqJson(base, '/api/users', {
    method: 'POST',
    token: adminToken,
    body: { username: 'staff_ipv6', name: '普通员工', password: 'staffPassword1', roleId: 'r_staff' },
  });
  assert.equal(mkUser.status, 200, JSON.stringify(mkUser.data));
  const staffLogin = await reqJson(base, '/api/portal/login', { method: 'POST', body: { username: 'staff_ipv6', password: 'staffPassword1' } });
  assert.equal(staffLogin.status, 200, JSON.stringify(staffLogin.data));
  const staffToken = staffLogin.data.token;

  const staffGet = await reqJson(base, '/api/settings/network', { token: staffToken });
  assert.equal(staffGet.status, 403);
  const staffPut = await reqJson(base, '/api/settings/network', { method: 'PUT', token: staffToken, body: { allowPublicIpv6: true } });
  assert.equal(staffPut.status, 403);

  // 非布尔参数校验
  const badPut = await reqJson(base, '/api/settings/network', { method: 'PUT', token: adminToken, body: { allowPublicIpv6: 'yes' } });
  assert.equal(badPut.status, 400);

  // 2) 管理员开启公网 IPv6，保存后标记需重启
  const en = await reqJson(base, '/api/settings/network', { method: 'PUT', token: adminToken, body: { allowPublicIpv6: true } });
  assert.equal(en.status, 200);
  assert.equal(en.data.allowPublicIpv6, true);
  assert.equal(en.data.activeIpv6, false);
  assert.equal(en.data.restartRequired, true);

  // 重启网关：应持久化并监听 ::（双栈）
  await stopChild(child);
  child = spawn(process.execPath, [PORTAL, '--data', dir, '--port', String(port), '--base-port', String(basePort)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  const ping2 = await waitPing(base, child);
  assert.equal(ping2?.app, 'XERP');

  assert.equal(await canConnect('127.0.0.1', port), true, 'IPv4 must remain reachable when IPv6 enabled');
  if (lanIp) {
    assert.equal(await canConnect(lanIp, port), true, `LAN IPv4 (${lanIp}) must remain reachable when IPv6 enabled`);
  }
  assert.equal(await canConnect('::1', port), true, 'IPv6 must be listening after enabling and restarting');

  const login2 = await reqJson(base, '/api/portal/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } });
  assert.equal(login2.status, 200, JSON.stringify(login2.data));
  const st1 = await reqJson(base, '/api/settings/network', { token: login2.data.token });
  assert.equal(st1.status, 200);
  assert.equal(st1.data.allowPublicIpv6, true);
  assert.equal(st1.data.activeListenHost, '::');
  assert.equal(st1.data.activeIpv6, true);
  assert.equal(st1.data.restartRequired, false);

  // 3) 管理员关闭公网 IPv6，重启后恢复仅 IPv4
  const dis = await reqJson(base, '/api/settings/network', { method: 'PUT', token: login2.data.token, body: { allowPublicIpv6: false } });
  assert.equal(dis.status, 200);
  assert.equal(dis.data.allowPublicIpv6, false);
  assert.equal(dis.data.restartRequired, true);

  await stopChild(child);
  child = spawn(process.execPath, [PORTAL, '--data', dir, '--port', String(port), '--base-port', String(basePort)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  const ping3 = await waitPing(base, child);
  assert.equal(ping3?.app, 'XERP');
  assert.equal(await canConnect('127.0.0.1', port), true);
  assert.equal(await canConnect('::1', port), false, 'IPv6 must stop listening after disabling and restarting');
});

test('Standalone 服务端（server.js）：默认仅监听 IPv4，开启后监听 :: 且写入 config.json 持久化，仅管理员可改', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-server-ipv6-'));
  const port = 36500 + Math.floor(Math.random() * 1000);
  const base = `http://127.0.0.1:${port}`;
  const lanIp = getLanIpv4();
  const env = { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' };
  let child = null;
  t.after(async () => {
    await stopChild(child);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // 1) 默认启动
  child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  const ping1 = await waitPing(base, child);
  assert.equal(ping1?.app, 'XERP');
  assert.equal(await canConnect('127.0.0.1', port), true);
  if (lanIp) assert.equal(await canConnect(lanIp, port), true);
  assert.equal(await canConnect('::1', port), false, 'standalone server must NOT listen on IPv6 by default');

  const login = await reqJson(base, '/api/login', { method: 'POST', body: { username: 'admin', password: 'admin123' } });
  assert.equal(login.status, 200);
  const adminToken = login.data.token;

  const st0 = await reqJson(base, '/api/settings/network', { token: adminToken });
  assert.equal(st0.status, 200);
  assert.equal(st0.data.allowPublicIpv6, false);
  assert.equal(st0.data.activeListenHost, '0.0.0.0');
  assert.equal(st0.data.activeIpv6, false);
  assert.equal(st0.data.mode, 'standalone');

  // 非管理员无权限
  const mkUser = await reqJson(base, '/api/users', {
    method: 'POST',
    token: adminToken,
    body: { username: 'user_no_ipv6', name: '普通用户', password: 'userPassword1', roleId: 'r_staff' },
  });
  assert.equal(mkUser.status, 200, JSON.stringify(mkUser.data));
  const uLogin = await reqJson(base, '/api/login', { method: 'POST', body: { username: 'user_no_ipv6', password: 'userPassword1' } });
  assert.equal(uLogin.status, 200);
  assert.equal((await reqJson(base, '/api/settings/network', { token: uLogin.data.token })).status, 403);
  assert.equal((await reqJson(base, '/api/settings/network', { method: 'PUT', token: uLogin.data.token, body: { allowPublicIpv6: true } })).status, 403);

  // 开启并校验 config.json 持久化
  const en = await reqJson(base, '/api/settings/network', { method: 'PUT', token: adminToken, body: { allowPublicIpv6: true } });
  assert.equal(en.status, 200);
  assert.equal(en.data.allowPublicIpv6, true);
  assert.equal(en.data.restartRequired, true);
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
  assert.equal(cfg.allowPublicIpv6, true);

  // 重启后监听 ::
  await stopChild(child);
  child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env,
  });
  const ping2 = await waitPing(base, child);
  assert.equal(ping2?.app, 'XERP');
  assert.equal(await canConnect('127.0.0.1', port), true);
  assert.equal(await canConnect('::1', port), true, 'standalone server must listen on :: after enabling');
});

test('前端系统设置页包含公网 IPv6 开关、风险提示与重启生效提示', () => {
  const html = fs.readFileSync(INDEX_HTML, 'utf8');
  assert.match(html, /allowPublicIpv6On/);
  assert.match(html, /\/api\/settings\/network/);
  assert.match(html, /允许公网 IPv6 访问/);
  assert.match(html, /安全风险提示/);
  assert.match(html, /强密码/);
  assert.match(html, /反向代理/);
  assert.match(html, /重启/);
});
