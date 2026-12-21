import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(root, 'src', 'server.js');
const HTML = fs.readFileSync(path.join(root, 'src', 'index.html'), 'utf8');

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-todo-att-'));
  const port = 38500 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  const req = async (method, p, body, token) => {
    const h = { 'Content-Type': 'application/json' };
    if (token) h.Authorization = 'Bearer ' + token;
    const res = await fetch(base + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  };
  return { req };
}

test('#104 与 #106 前端脚本语法、商品列加宽、待办重复周期控件与按页单据附件逻辑正确', () => {
  const s = HTML.lastIndexOf('<script>');
  const e = HTML.lastIndexOf('</script>');
  new vm.Script(HTML.slice(s + 8, e));
  // #104 订单商品列加宽到 300/360px，辅助列收窄
  assert.match(HTML, /<th data-ocol="product" style="min-width:300px;width:360px">商品<\/th>/);
  // #104 待办重复周期选择器
  assert.match(HTML, /id="wbTdRepeat"/);
  assert.match(HTML, /id="wbTdRepeatDays"/);
  assert.match(HTML, /id="wbTdEditRepeat"/);
  // #106 单据附件按页映射、列表数量显示与详情页回显
  assert.match(HTML, /const AG_PAGE_DOCS=/);
  assert.match(HTML, /function agDocFilesOf\(col,id\)/);
  assert.match(HTML, /单据附件（\$\{files\.length\}）/);
  assert.match(HTML, /const page=current\(\),pageCols=AG_PAGE_DOCS\[page\]\|\|\[\];if\(pageCols\.some/);
});

test('#104 待办重复周期：每周/每月(月底顺延)/每年/每N天完成后自动生成下一期且不重复生成', async t => {
  const { req } = await startServer(t);
  const tok = (await req('POST', '/api/login', { username: 'admin', password: 'admin123' })).json.token;

  // 1) 每周重复
  const w1 = (await req('POST', '/api/todos', { title: '每周盘点', dueDate: '2026-12-20', repeatType: 'weekly' }, tok)).json;
  assert.equal(w1.repeatType, 'weekly');
  const w1Done = (await req('PUT', `/api/todos/${w1.id}`, { done: true }, tok)).json;
  assert.equal(w1Done.done, true);
  assert.ok(w1Done.spawnedTodo);
  assert.equal(w1Done.spawnedTodo.dueDate, '2026-12-27');
  assert.equal(w1Done.spawnedTodo.repeatType, 'weekly');
  assert.equal(w1Done.spawnedTodo.done, false);

  // 取消完成再重新完成 -> 不得重复生成第二个下一期
  await req('PUT', `/api/todos/${w1.id}`, { done: false }, tok);
  const w1Redone = (await req('PUT', `/api/todos/${w1.id}`, { done: true }, tok)).json;
  assert.equal(w1Redone.spawnedTodo, undefined);

  // 2) 每月重复（1月31日 -> 2月28日防越界）
  const m1 = (await req('POST', '/api/todos', { title: '月底对账', dueDate: '2027-01-31', repeatType: 'monthly' }, tok)).json;
  const m1Done = (await req('PUT', `/api/todos/${m1.id}`, { done: true }, tok)).json;
  assert.equal(m1Done.spawnedTodo.dueDate, '2027-02-28');

  // 3) 每年重复（闰年 2028-02-29 -> 2029-02-28）
  const y1 = (await req('POST', '/api/todos', { title: '年审提醒', dueDate: '2028-02-29', repeatType: 'yearly' }, tok)).json;
  const y1Done = (await req('PUT', `/api/todos/${y1.id}`, { done: true }, tok)).json;
  assert.equal(y1Done.spawnedTodo.dueDate, '2029-02-28');

  // 4) 自定义每 N 天（如每 100 天）
  const c1 = (await req('POST', '/api/todos', { title: '设备大保养', dueDate: '2026-12-20', repeatType: 'custom', repeatDays: 100 }, tok)).json;
  assert.equal(c1.repeatDays, 100);
  const c1Done = (await req('PUT', `/api/todos/${c1.id}`, { done: true }, tok)).json;
  assert.equal(c1Done.spawnedTodo.dueDate, '2027-03-30');
  assert.equal(c1Done.spawnedTodo.repeatDays, 100);

  // 5) 非法天数拦截
  const badC = await req('POST', '/api/todos', { title: '错误周期', repeatType: 'custom', repeatDays: 0 }, tok);
  assert.equal(badC.status, 400);
});
