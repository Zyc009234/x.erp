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
const CLOUD_MAGIC = Buffer.from('XERPCLOUD1');

function encryptSample(plain, pass) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(pass, salt, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(plain), c.final()]);
  return Buffer.concat([CLOUD_MAGIC, Buffer.from([1]), salt, iv, c.getAuthTag(), body]);
}

async function startEnv(t) {
  const backups = new Map();
  let mode = 'ok';
  const mockCloud = http.createServer((req, res) => {
    const p = req.url.split('?')[0];
    if (p.startsWith('/api/backup/')) {
      const id = decodeURIComponent(p.slice('/api/backup/'.length));
      if (mode === 'expired401') {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: '授权已失效，请重新激活' }));
      }
      if (mode === 'expired402') {
        res.writeHead(402, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: '云服务已到期，请续费' }));
      }
      if (mode === 'missing410') {
        res.writeHead(410, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: '备份文件已丢失' }));
      }
      if (mode === 'drop') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '5000000' });
        res.write(Buffer.alloc(4096, 0x41));
        setTimeout(() => res.destroy(), 30);
        return;
      }
      const b = backups.get(id);
      if (!b) {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: '备份不存在' }));
      }
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(b.enc.length),
        'Content-Disposition': `attachment; filename="${b.name}"`,
      });
      return res.end(b.enc);
    }
    res.writeHead(404);
    res.end('not found');
  });
  await new Promise(resolve => mockCloud.listen(0, '127.0.0.1', resolve));
  const cloudPort = mockCloud.address().port;
  t.after(() => { try { mockCloud.close(); } catch {} });

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-c127-'));
  // 写入带有效 cloud token 的 config.json
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
    port: 0,
    cloud: { token: 'a'.repeat(64), device: 'dev_test', account: { id: 'acc1', plan: 'pro', expires: Date.now() + 86400000 } },
  }));
  const port = 41200 + Math.floor(Math.random() * 400);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_CLOUD_URL: `http://127.0.0.1:${cloudPort}/api`, XERP_STATS_URL: '', XERP_FEEDBACK_URL: '' },
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  const login = async (username, password) => {
    const r = await fetch(base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username, password }) });
    const d = await r.json();
    assert.equal(r.status, 200);
    return d.token;
  };
  const adminToken = await login('admin', 'admin123');
  return { base, adminToken, login, backups, setMode: m => { mode = m; } };
}

test('#127: 云备份下载（小文件/8.5MB大文件、响应头、密码错误、过期401/402、不存在404/410、断流502、无权限401/403、并发下载）', async t => {
  const { base, adminToken, login, backups, setMode } = await startEnv(t);

  const pass = 'MyBackupPass!123';
  const smallPlain = Buffer.from('SQLite format 3\0' + 'A'.repeat(10 * 1024));
  const largePlain = Buffer.concat([Buffer.from('SQLite format 3\0'), crypto.randomBytes(8.5 * 1024 * 1024)]);
  backups.set('bk_small', { name: 'xerp-2026-12-21-1000.db.enc', enc: encryptSample(smallPlain, pass) });
  backups.set('bk_large', { name: 'xerp-2026-12-21-1916.db.enc', enc: encryptSample(largePlain, pass) });

  const dl = (id, body, token) => fetch(`${base}/api/cloud/download/${id}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: JSON.stringify(body),
  });

  // 1. 小文件下载成功 + 正确响应头（no-store / Content-Disposition / Content-Length / X-Backup-Filename）
  const rSmall = await dl('bk_small', { pass }, adminToken);
  assert.equal(rSmall.status, 200);
  assert.equal(rSmall.headers.get('cache-control'), 'no-store');
  assert.equal(Number(rSmall.headers.get('content-length')), smallPlain.length);
  assert.match(rSmall.headers.get('content-disposition') || '', /xerp-2026-12-21-1000\.db/);
  assert.equal(decodeURIComponent(rSmall.headers.get('x-backup-filename') || ''), 'xerp-2026-12-21-1000.db');
  const gotSmall = Buffer.from(await rSmall.arrayBuffer());
  assert.ok(gotSmall.equals(smallPlain));

  // 2. 8.5MB 大文件下载成功且字节 100% 一致
  const rLarge = await dl('bk_large', { pass }, adminToken);
  assert.equal(rLarge.status, 200);
  assert.equal(Number(rLarge.headers.get('content-length')), largePlain.length);
  const gotLarge = Buffer.from(await rLarge.arrayBuffer());
  assert.ok(gotLarge.equals(largePlain));

  // 3. 并发重复点击安全完成不崩溃
  const [c1, c2] = await Promise.all([dl('bk_small', { pass }, adminToken), dl('bk_small', { pass }, adminToken)]);
  assert.equal(c1.status, 200);
  assert.equal(c2.status, 200);

  // 4. 密码错误返回 400 + 明确指引
  const rBadPass = await dl('bk_small', { pass: 'WrongPass' }, adminToken);
  assert.equal(rBadPass.status, 400);
  const dBadPass = await rBadPass.json();
  assert.match(dBadPass.error, /无法解密/);

  // 5. 未登录 401 & 非管理员 403
  assert.equal((await dl('bk_small', { pass }, null)).status, 401);
  const roleRes = await fetch(base + '/api/roles', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + adminToken }, body: JSON.stringify({ name: '普通员', perms: ['inv.view'] }) });
  const role = await roleRes.json();
  await fetch(base + '/api/users', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + adminToken }, body: JSON.stringify({ username: 'staff127', name: '员工', password: 'Password123!', roleId: role.id }) });
  const staffToken = await login('staff127', 'Password123!');
  assert.equal((await dl('bk_small', { pass }, staffToken)).status, 403);

  // 6. 备份不存在 404 & 文件丢失 410
  assert.equal((await dl('bk_not_exist', { pass }, adminToken)).status, 404);
  setMode('missing410');
  assert.equal((await dl('bk_small', { pass }, adminToken)).status, 410);

  // 7. 云服务授权失效 401 & 到期 402
  setMode('expired401');
  assert.equal((await dl('bk_small', { pass }, adminToken)).status, 401);
  setMode('expired402');
  assert.equal((await dl('bk_small', { pass }, adminToken)).status, 402);

  // 8. 网络传输中途断开 -> 返回 502 + 清晰重试指引（而非 500）
  setMode('drop');
  const rDrop = await dl('bk_small', { pass }, adminToken);
  assert.equal(rDrop.status, 502);
  const dDrop = await rDrop.json();
  assert.match(dDrop.error, /中断|不完整/);
});
