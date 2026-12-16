import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

test('#32 customer followup supports remindDate validation and remindDone toggle', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'parties'] });

  const cust = await h.ok('POST', '/api/customers', { name: '回访测试客户', phone: '13800001111' });

  const bad = await h.admin('POST', `/api/customers/${cust.id}/followups`, { text: '电话沟通', remindDate: 'not-a-date' });
  assert.equal(bad.status, 400);

  const f = await h.ok('POST', `/api/customers/${cust.id}/followups`, { text: '首次报价沟通', remindDate: '2026-12-20' });
  assert.equal(f.remindDate, '2026-12-20');
  assert.equal(f.remindDone, false);

  const done = await h.ok('PUT', `/api/customers/${cust.id}/followups/${f.id}`, { remindDone: true });
  assert.equal(done.remindDone, true);

  const d = (await h.ok('GET', '/api/data')).data;
  const saved = d.customers.find(c => c.id === cust.id).followups.find(x => x.id === f.id);
  assert.equal(saved.remindDone, true);
  assert.equal(saved.remindDate, '2026-12-20');
});

test('#33 schedules CRUD and personal vs team visibility', async t => {
  const h = await start();
  t.after(() => h.close());

  const bad = await h.admin('POST', '/api/schedules', { title: '非法日期', date: '2026/12/20' });
  assert.equal(bad.status, 400);

  const s1 = await h.ok('POST', '/api/schedules', { title: '联系供应商对账', date: '2026-12-18', time: '09:30', scope: 'personal' });
  const s2 = await h.ok('POST', '/api/schedules', { title: '全员盘点日', date: '2026-12-25', scope: 'team' });
  assert.equal(s1.scope, 'personal');
  assert.equal(s2.scope, 'team');

  const upd = await h.ok('PUT', `/api/schedules/${s1.id}`, { done: true, time: '10:00' });
  assert.equal(upd.done, true);
  assert.equal(upd.time, '10:00');

  const d = (await h.ok('GET', '/api/data')).data;
  assert.equal(d.schedules.length, 2);

  await h.ok('DELETE', `/api/schedules/${s1.id}`);
  const d2 = (await h.ok('GET', '/api/data')).data;
  assert.equal(d2.schedules.length, 1);
  assert.equal(d2.schedules[0].id, s2.id);
});

test('#34 todos CRUD, priority, dueDate, and doneAt tracking', async t => {
  const h = await start();
  t.after(() => h.close());

  const t1 = await h.ok('POST', '/api/todos', { title: '核对本月发票', dueDate: '2026-12-19', priority: 'high', scope: 'team' });
  assert.equal(t1.priority, 'high');
  assert.equal(t1.done, false);

  const t1Done = await h.ok('PUT', `/api/todos/${t1.id}`, { done: true });
  assert.equal(t1Done.done, true);
  assert.ok(t1Done.doneAt);

  const d = (await h.ok('GET', '/api/data')).data;
  assert.ok(d.todos.some(x => x.id === t1.id && x.done === true));

  await h.ok('DELETE', `/api/todos/${t1.id}`);
  const d2 = (await h.ok('GET', '/api/data')).data;
  assert.equal(d2.todos.length, 0);
});

test('#32 #33 #34 frontend workbench modal and bell notification hooks present', () => {
  assert.match(HTML, /function workbenchModal\(/);
  assert.match(HTML, /data-act="openWorkbench"/);
  assert.match(HTML, /followupRemindToggle/);
  assert.match(HTML, /客户维护提醒到期/);
  assert.match(HTML, /日程提醒到期/);
  assert.match(HTML, /待办事项到期/);
});
