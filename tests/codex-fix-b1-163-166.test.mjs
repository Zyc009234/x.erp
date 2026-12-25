import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { start, root } from './helpers/open-api.mjs';

const html = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');
const key = () => 'k' + crypto.randomBytes(8).toString('hex');

test('Batch1 #166: expense link blocks delete & syncs rename; 61-char name not truncated; approved active renameOnly; delete version & idempotency', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'repairs', 'projects', 'production', 'bom', 'hr', 'expense'],
  });
  const req = (m, p, b) => h.admin(m, p, b);

  // 166-01: expense linked by project name blocks delete & syncs on rename
  const p1 = (await h.ok('POST', '/api/projects', { name: '采购改造', idempotencyKey: key() }));
  const ex = (await h.ok('POST', '/api/expenses', {
    applicant: '张三', dept: '综合部', date: '2026-12-20', project: '采购改造', reason: '差旅测试',
    lines: [{ category: '差旅', amount: 90, note: '高铁' }],
  }));
  assert.equal(ex.projectId, p1.id);
  const delBlocked = await req('DELETE', `/api/projects/${p1.id}`, { idempotencyKey: key(), version: p1.version });
  assert.equal(delBlocked.status, 409);
  assert.match(String(delBlocked.data?.error || ''), /报销单/);
  const renamed = await req('PUT', `/api/projects/${p1.id}`, { name: '采购改造甲', version: p1.version, idempotencyKey: key() });
  assert.equal(renamed.status, 200);
  const dbAfter = (await h.ok('GET', '/api/data')).data;
  assert.equal(dbAfter.expenses.find(x => x.id === ex.id).project, '采购改造甲');

  // 166-02: 61-char project name preserved on stockDoc and blocks delete
  const longName = 'P'.repeat(61);
  const pLong = await h.ok('POST', '/api/projects', { name: longName, idempotencyKey: key() });
  const prod = await h.ok('POST', '/api/products', { sku: 'B1P1', name: '测试料', unit: '个', cost: 10, price: 20, stock: 5 });
  const sd = await h.ok('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', date: '2026-12-20', project: longName, items: [{ productId: prod.id, qty: 1, price: 10 }],
  });
  assert.equal(sd.project.length, 61);
  assert.equal(sd.projectId, pLong.id);
  const delLong = await req('DELETE', `/api/projects/${pLong.id}`, { idempotencyKey: key(), version: pLong.version });
  assert.equal(delLong.status, 409);
  assert.match(String(delLong.data?.error || ''), /出入库单/);

  // 166-03: approved active project forbids modifying plan dates via normal rename/update
  await h.ok('POST', '/api/users', { username: 'approver1', name: '审批员', roleId: 'admin', password: 'Password123!' });
  const appLogin = await h.ok('POST', '/api/login', { username: 'approver1', password: 'Password123!' }, null);
  const pAct = await h.ok('POST', '/api/projects', { name: '执行中项目A', startDate: '2026-12-01', endDate: '2026-12-31', idempotencyKey: key() });
  const sub = await req('POST', `/api/projects/${pAct.id}/actions/submit`, { version: pAct.version, idempotencyKey: key() });
  assert.equal(sub.status, 200);
  const subVer = sub.data.project?.version ?? sub.data.version;
  const app = await h.admin('POST', `/api/projects/${pAct.id}/actions/approve`, { version: subVer, idempotencyKey: key() }, appLogin.token);
  assert.equal(app.status, 200);
  const appVer = app.data.project?.version ?? app.data.version;
  const badPlan = await req('PUT', `/api/projects/${pAct.id}`, {
    name: '执行中项目A改', startDate: '2027-01-01', endDate: '2027-01-31', version: appVer, idempotencyKey: key(),
  });
  assert.equal(badPlan.status, 409);
  const okRename = await req('PUT', `/api/projects/${pAct.id}`, {
    name: '执行中项目A改名', renameOnly: true, startDate: '2027-01-01', version: appVer, idempotencyKey: key(),
  });
  assert.equal(okRename.status, 200);
  assert.equal(okRename.data.startDate, '2026-12-01');

  // 166-04 & 166-05: delete version guard + idempotent delete retry returns 200
  const pDel = await h.ok('POST', '/api/projects', { name: '可删草稿', idempotencyKey: key() });
  const rUpd = await h.ok('PUT', `/api/projects/${pDel.id}`, { name: '可删草稿V2', version: pDel.version, idempotencyKey: key() });
  const staleDel = await req('DELETE', `/api/projects/${pDel.id}`, { version: pDel.version, idempotencyKey: key() });
  assert.equal(staleDel.status, 409);
  const delKey = key();
  const del1 = await req('DELETE', `/api/projects/${pDel.id}`, { version: rUpd.version, idempotencyKey: delKey });
  assert.equal(del1.status, 200);
  assert.equal(del1.data.deleted, true);
  const del2 = await req('DELETE', `/api/projects/${pDel.id}`, { version: rUpd.version, idempotencyKey: delKey });
  assert.equal(del2.status, 200);
  assert.equal(del2.data.deleted, true);
});

test('Batch1 #163: unique template name, customized default preserved on switch, default repair print includes repairItems', async t => {
  const h = await start();
  t.after(() => h.close());
  const req = (m, p, b) => h.admin(m, p, b);

  // 163-02: save customized default template, create named, switch to named and back -> customized default survives
  const defSave = await req('PUT', '/api/settings/print', { kind: 'repair', tpl: { title: '默认修改版', paper: 'a4' } });
  assert.equal(defSave.status, 200);
  assert.equal(defSave.data.defaultTpl.title, '默认修改版');

  const n1 = await req('PUT', '/api/settings/print', { kind: 'repair', create: true, name: '单据', tpl: { title: '命名A4', paper: 'a4' } });
  assert.equal(n1.status, 200);
  // 163-03: duplicate name rejected (trimmed case-insensitive)
  const dup = await req('PUT', '/api/settings/print', { kind: 'repair', create: true, name: ' 单据 ', tpl: { title: '命名A5', paper: 'a5' } });
  assert.equal(dup.status, 409);

  // Switch back to default via switchOnly
  const swBack = await req('PUT', '/api/settings/print', { kind: 'repair', switchOnly: true });
  assert.equal(swBack.status, 200);
  assert.equal(swBack.data.active, '');
  assert.equal(swBack.data.defaultTpl.title, '默认修改版');
  assert.equal(swBack.data.repair.title, '默认修改版');

  // 163-01: repairChargeItems includes repairItems for default print
  const startIdx = html.indexOf('function repairChargeItems(');
  const endIdx = html.indexOf('function slipTpl(');
  const fnCode = html.slice(startIdx, endIdx);
  const ctx = vm.createContext({ byId: () => ({}), db: { products: [] } });
  vm.runInContext(fnCode, ctx);
  const items = ctx.repairChargeItems({ repairItems: [{ name: '换板测试', fee: 37, fault: '不开机' }] });
  assert.equal(items.length, 1);
  assert.equal(items[0].p.name, '换板测试');
  assert.equal(items[0].amount, 37);
});

test('Batch1 #164: invalid calendar expectedDate gives clear error distinct from before-order-date', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties'] });
  const req = (m, p, b) => h.admin(m, p, b);

  const sup = await h.ok('POST', '/api/suppliers', { name: '供应商B1' });
  const prod = await h.ok('POST', '/api/products', { sku: 'B1P2', name: '料2', unit: '个', cost: 10, price: 20 });
  const badCal = await req('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-20', expectedDate: '2027-02-30', items: [{ productId: prod.id, qty: 1, price: 10 }],
  });
  assert.equal(badCal.status, 400);
  assert.match(String(badCal.data?.error || ''), /无效|实际存在/);
  const early = await req('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-20', expectedDate: '2026-12-10', items: [{ productId: prod.id, qty: 1, price: 10 }],
  });
  assert.equal(early.status, 400);
  assert.match(String(early.data?.error || ''), /早于采购日期（2026-12-20）/);
});

test('Batch1 #165 & #166-06 UI guards: project wrapping, mobile ops, delete modal shows name and 确认删除', () => {
  assert.match(html, /overflow-wrap:anywhere;word-break:break-word/);
  assert.match(html, /pm-mob-ops/);
  assert.match(html, /title: '确认删除项目'/);
  assert.match(html, /okText: '确认删除'/);
});
