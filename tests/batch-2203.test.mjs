import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');
const clientJs = fs.readFileSync(path.join(ROOT, 'src/client.js'), 'utf8');

test('Issue #5: 主服务端 GET /local/config 返回 200 { client: false }，客户端返回 client: true', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-lc-'));
  const port = 19300 + Math.floor(Math.random() * 400);
  const child = spawn(process.execPath, [path.join(ROOT, 'src/server.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, XERP_NO_DEMO: '1' },
    stdio: 'ignore',
  });
  try {
    let res;
    for (let i = 0; i < 40; i++) {
      try { res = await fetch(`http://127.0.0.1:${port}/local/config`); break; } catch { await new Promise(r => setTimeout(r, 100)); }
    }
    assert.ok(res, 'server started');
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { client: false });
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.match(clientJs, /client:\s*true,\s*server:\s*cfg\.server/);
  assert.match(html, /if\s*\(lc\s*&&\s*lc\.client\s*===\s*true\)/);
});

test('待办 #1: 商品表单 weight 不带 ship:1，包装尺寸 size 保持 ship:1', () => {
  assert.match(html, /\{n:'weight',\s*l:'重量（kg \/ 每个基本单位，算运费用）',\s*type:'number'\}/);
  assert.match(html, /\{n:'size',\s*l:'包装尺寸（厘米 长×宽×高，选填，算体积重）',\s*ph:'例如 30×20×15',\s*ship:1\}/);
});

test('待办 #2/#3/#4: 导入预览去掉 300 行截断，支持「只看错误」筛选与自动默认态/空状态', () => {
  const fnStart = html.indexOf('function importPreview(');
  const fnEnd = html.indexOf('/* ---------- 批量导入入库单', fnStart);
  const body = html.slice(fnStart, fnEnd);
  assert.ok(!body.includes('slice(0, 300)'), 'no 300 row cap');
  assert.ok(!body.includes('只显示前 300 行'), 'no 300 row hint');
  assert.ok(body.includes('id="imOnlyErr"'));
  assert.ok(body.includes("${errs > 0 ? 'checked' : ''}"));
  assert.ok(body.includes('全部 ${rows.length} 行校验通过，无错误行'));
  assert.ok(body.includes('drawPreview(errs > 0)'));
});

test('待办 #5: orderView 订单详情明细行在商品名称前显示商品编码 p.sku', () => {
  const fnStart = html.indexOf('function orderView(');
  const fnEnd = html.indexOf('function ', fnStart + 20);
  const body = html.slice(fnStart, fnEnd);
  assert.match(body, /\$\{p\.sku\s*\?\s*`<span class="sub-t"[^>]*>\$\{esc\(p\.sku\)\} ·<\/span> `\s*:\s*''\}<b>\$\{esc\(p\.name\)\}<\/b>/);
});

test('#238: formModal 的 combo 字段改为自定义可搜索下拉（兼容移动端 WebView）', () => {
  assert.ok(html.includes('class="pcombo fcombo"'));
  assert.ok(html.includes('function wireFormCombos('));
  assert.ok(html.includes("wireFormCombos($('#mform'))"));
  const comboBranch = html.slice(html.indexOf("} else if (f.type === 'combo') {"), html.indexOf("} else if (f.type === 'textarea')"));
  assert.ok(!comboBranch.includes('list="dl-'), 'should not rely on native datalist popup');
  assert.ok(comboBranch.includes('<datalist id="dl-${f.n}">'), 'keeps datalist element as option store for dynamic updates like #dl-category');
});

test('#240: 销售单明细导出拆出收货人/收货电话/物流公司并修复 srcType 匹配物流单号', () => {
  const fnStart = html.indexOf('function exportSalesDetailCsv(');
  const fnEnd = html.indexOf('function salesBatchImportModal(', fnStart);
  const body = html.slice(fnStart, fnEnd);
  assert.ok(!body.includes("s.srcKind === 'sales'"), 'srcKind typo removed');
  assert.ok(body.includes("s.srcType === 'sales'"), 'matches sales shipments');
  assert.ok(body.includes("s.srcType === 'out'"), 'also matches linked out stockDoc shipments');
  assert.ok(body.includes("'收货人', '收货电话', '收货地址', '物流公司', '物流单号'"));
  assert.ok(body.includes('parseSmartAddr(o.address)'));
});

test('飞牛全新安装密码链路: portal.js 保留密码首尾空格(仅去换行)并正常登录且删除密码文件', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-portal-pwd-'));
  const pwdFile = path.join(dir, 'admin-password');
  const rawPwd = '  Abc1234  ';
  fs.writeFileSync(pwdFile, rawPwd + '\n', { mode: 0o600 });
  const port = 19700 + Math.floor(Math.random() * 200);
  const basePort = 20100 + Math.floor(Math.random() * 200);
  const child = spawn(process.execPath, [
    path.join(ROOT, 'src/portal.js'),
    '--data', dir, '--port', String(port), '--base-port', String(basePort),
    '--admin-password-file', pwdFile,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    let ok = false;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/portal/info`);
        if (r.ok) { ok = true; break; }
      } catch {}
      await new Promise(r => setTimeout(r, 150));
    }
    assert.ok(ok, 'portal started');
    assert.equal(fs.existsSync(pwdFile), false, 'admin-password file should be deleted after successful boot');

    const bad = await fetch(`http://127.0.0.1:${port}/api/portal/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'admin123' }),
    });
    assert.equal(bad.status, 401);

    const good = await fetch(`http://127.0.0.1:${port}/api/portal/login`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: rawPwd }),
    });
    assert.equal(good.status, 200);
    const j = await good.json();
    assert.ok(j.token);
  } finally {
    child.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 300));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('飞牛全新安装密码链路: install_callback 同步属主且不可读密码文件时 portal.js 打日志不静默删除', async () => {
  const cb = fs.readFileSync(path.join(ROOT, 'fnos/pkg/cmd/install_callback'), 'utf8');
  assert.ok(cb.includes('chown --reference="${TRIM_PKGVAR}" "${TRIM_PKGVAR}/admin-password"'));
  assert.ok(cb.includes('install_callback: wrote admin-password'));

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-portal-perm-'));
  const pwdFile = path.join(dir, 'admin-password');
  fs.writeFileSync(pwdFile, 'Secret123', { mode: 0o000 });
  const port = 19900 + Math.floor(Math.random() * 150);
  const basePort = 20400 + Math.floor(Math.random() * 150);
  let logs = '';
  const child = spawn(process.execPath, [
    path.join(ROOT, 'src/portal.js'),
    '--data', dir, '--port', String(port), '--base-port', String(basePort),
    '--admin-password-file', pwdFile,
  ], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', d => { logs += d.toString(); });
  child.stderr.on('data', d => { logs += d.toString(); });
  try {
    let ok = false;
    for (let i = 0; i < 60; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/portal/info`);
        if (r.ok) { ok = true; break; }
      } catch {}
      await new Promise(r => setTimeout(r, 150));
    }
    assert.ok(ok, 'portal started');
    if (process.getuid && process.getuid() !== 0) {
      const api='http://127.0.0.1:'+port;
      assert.equal((await (await fetch(api+'/api/portal/info')).json()).ready,false);
      assert.equal((await fetch(api+'/api/portal/login',{method:'POST'})).status,503);
      assert.equal((await fetch(api+'/api/ping')).status,503);
      assert.ok(logs.includes('读取管理员初始密码文件失败'), 'should log read failure instead of silently swallowing');
      assert.equal(fs.existsSync(pwdFile), true, 'unreadable password file should not be silently unlinked');
    }
  } finally {
    child.kill('SIGTERM');
    await new Promise(r => setTimeout(r, 300));
    try { fs.chmodSync(pwdFile, 0o600); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
