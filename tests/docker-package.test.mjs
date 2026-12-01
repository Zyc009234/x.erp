import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
test('Docker 打包：COPY 的运行时依赖通过白名单，独立暂存包能启动并登录', async t => {
  const dockerfile = fs.readFileSync(path.join(root, 'Dockerfile'), 'utf8');
  const ignores = fs.readFileSync(path.join(root, '.dockerignore'), 'utf8').split(/\r?\n/).filter(s => s && !s.startsWith('#'));
  // 本仓库采用全排除、逐项放行的构建白名单；变更策略时必须同步核实构建上下文。
  assert.equal(ignores[0], '*');
  const sources = [...dockerfile.matchAll(/^COPY (.+)$/gm)].flatMap(m => m[1].trim().split(/\s+/).slice(0, -1));
  const required = new Set(['src/portal.js', 'src/server.js', 'src/index.html']);
  for (const file of required) {
    if (!file.endsWith('.js')) continue;
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    for (const hit of text.matchAll(/require\(['"](\.\/[^'"]+)['"]\)/g)) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), hit[1]));
      required.add(target.endsWith('.js') ? target : target + '.js');
    }
  }
  for (const file of required) {
    assert.ok(sources.includes(file), `Dockerfile 缺少运行依赖 ${file}`);
    assert.ok(ignores.includes('!' + file), `.dockerignore 排除了运行依赖 ${file}`);
  }
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-docker-package-'));
  let server;
  t.after(() => { server?.kill(); fs.rmSync(stage, { recursive: true, force: true }); });
  for (const source of sources) {
    const stat = fs.statSync(path.join(root, source));
    assert.ok(ignores.includes('!' + source + (stat.isDirectory() ? '/' : '')), `构建源未放行 ${source}`);
    fs.cpSync(path.join(root, source), path.join(stage, path.basename(source)), { recursive: true });
  }
  const port = 28000 + Math.floor(Math.random() * 7000), base = `http://127.0.0.1:${port}`;
  let stderr = '';
  server = spawn(process.execPath, [path.join(stage, 'portal.js'), '--data', path.join(stage, 'data'), '--port', String(port)], {
    cwd: stage, stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  server.stderr.on('data', chunk => stderr += chunk);
  let ping;
  for (let n = 0; n < 80; n++) {
    try { const res = await fetch(base + '/api/ping'); if (res.ok) { ping = await res.json(); break; } } catch {}
    if (server.exitCode !== null) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.equal(ping?.app, 'XERP', stderr);
  const res = await fetch(base + '/api/portal/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password: 'admin123' }) });
  const login = await res.json();
  assert.equal(res.status, 200, JSON.stringify(login) + stderr);
  assert.ok(login.token);
});
