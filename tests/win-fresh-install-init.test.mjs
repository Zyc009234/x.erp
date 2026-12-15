import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(root, 'src', 'server.js');
const PORTAL = path.join(root, 'src', 'portal.js');

async function waitPing(base, child) {
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(base + '/api/ping');
      if (r.ok) return await r.json();
    } catch {}
    if (child.exitCode !== null) return null;
    await new Promise(r => setTimeout(r, 100));
  }
  return null;
}

test('Windows 全新空库：XERP_REQUIRE_INIT_PASSWORD=1 时先读密码文件再读 XERP_ADMIN_PASSWORD，最后强制校验', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-win-init-ok-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // 模拟 Windows 安装向导经 portal.js -> server.js --init 传递环境变量密码
  const initRes = spawnSync(process.execPath, [SERVER, '--data', dir, '--port', '0', '--init'], {
    encoding: 'utf8',
    env: {
      ...process.env,
      XERP_NO_DEMO: '1',
      XERP_REQUIRE_INIT_PASSWORD: '1',
      XERP_ADMIN_PASSWORD: '\uFEFFWinFreshPass99\r\n',
      XERP_STATS_URL: '',
      XERP_FEEDBACK_URL: '',
      XERP_CLOUD_URL: '',
    },
  });
  assert.equal(initRes.status, 0, 'init should succeed with XERP_ADMIN_PASSWORD: ' + initRes.stderr);
  assert.ok(fs.existsSync(path.join(dir, 'erp.db')));

  // 启动服务端并验证只能用安装向导密码登录，不能用 admin123 登录
  const port = 34000 + Math.floor(Math.random() * 5000);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => { try { child.kill(); } catch {} });
  const ping = await waitPing(base, child);
  assert.equal(ping?.app, 'XERP');

  const badLogin = await fetch(base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin123' }),
  });
  assert.equal(badLogin.status, 401);

  const okLogin = await fetch(base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'WinFreshPass99' }),
  });
  assert.equal(okLogin.status, 200);
  const body = await okLogin.json();
  assert.ok(body.token);
});

test('Windows 全新空库：XERP_REQUIRE_INIT_PASSWORD=1 且密码文件与环境变量均无效时拒绝建号并抛错', () => {
  for (const envPwd of ['', '12345']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-win-init-fail-'));
    try {
      const r = spawnSync(process.execPath, [SERVER, '--data', dir, '--port', '0', '--init'], {
        encoding: 'utf8',
        env: {
          ...process.env,
          XERP_NO_DEMO: '1',
          XERP_REQUIRE_INIT_PASSWORD: '1',
          XERP_ADMIN_PASSWORD: envPwd,
          XERP_STATS_URL: '',
          XERP_FEEDBACK_URL: '',
          XERP_CLOUD_URL: '',
        },
      });
      assert.notEqual(r.status, 0, `expected failure for envPwd=${JSON.stringify(envPwd)}`);
      assert.match(r.stderr, /首次安装必须成功设置管理员密码/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('portal.js 全新空库带 --admin-password-file 与 XERP_REQUIRE_INIT_PASSWORD=1 端到端启动并监听端口', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-win-portal-'));
  const port = 35000 + Math.floor(Math.random() * 4000);
  const basePort = 39000 + Math.floor(Math.random() * 3000);
  const base = `http://127.0.0.1:${port}`;
  const pwdFile = path.join(dir, 'admin-password.txt');
  fs.writeFileSync(pwdFile, 'PortalWinInit88\r\n', 'utf8');

  let stderr = '';
  const child = spawn(process.execPath, [PORTAL, '--data', dir, '--port', String(port), '--base-port', String(basePort), '--admin-password-file', pwdFile], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      XERP_REQUIRE_INIT_PASSWORD: '1',
      XERP_STATS_URL: '',
      XERP_FEEDBACK_URL: '',
      XERP_CLOUD_URL: '',
    },
  });
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(() => {
    try { child.kill(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const ping = await waitPing(base, child);
  assert.equal(ping?.app, 'XERP', 'portal failed to start: ' + stderr);
  assert.equal(fs.existsSync(pwdFile), false, 'admin-password.txt should be deleted after successful boot');

  const loginRes = await fetch(base + '/api/portal/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'PortalWinInit88' }),
  });
  assert.equal(loginRes.status, 200);
  const loginBody = await loginRes.json();
  assert.ok(loginBody.token);
});

test('windows/xerp.iss 服务未启动提示文案准确指向 install.log 与 logs 目录，不只提示端口被占用', () => {
  const iss = fs.readFileSync(path.join(root, 'windows', 'xerp.iss'), 'utf8');
  assert.match(iss, /服务未能启动/);
  assert.match(iss, /install\.log/);
  assert.match(iss, /\\logs/);
  assert.doesNotMatch(iss, /请检查端口 .* 是否被占用/);
});
