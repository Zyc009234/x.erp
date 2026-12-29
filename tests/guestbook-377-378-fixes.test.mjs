import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start, root } from './helpers/open-api.mjs';

const HTML = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

test('fid 378: customer rename/phone sync works without requiring name change, supports done-repair approval, and preserves store/void isolation', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'repairs'] });

  const whA = await h.ok('POST', '/api/warehouses', { name: '一店', kind: 'store' });
  const whB = await h.ok('POST', '/api/warehouses', { name: '二店', kind: 'store' });
  const roleA = await h.ok('POST', '/api/roles', { name: '一店客服', perms: ['parties', 'parties.all', 'repairs', 'inv.view', 'sales'] });
  const userA = await h.ok('POST', '/api/users', { username: 'staff378a', name: '一店员工', roleId: roleA.id, password: 'Password123!' });
  await h.ok('PUT', '/api/settings/store-scopes', { roles: {}, users: { [userA.id]: [whA.id] } });
  const loginA = await h.ok('POST', '/api/login', { username: 'staff378a', password: 'Password123!' }, null);

  // Simulate customer created from repair with typo in phone ("在15063646613") and old name
  const c = await h.ok('POST', '/api/customers', { name: '燕佳林旧名', contact: '燕佳林', phone: '150-6364-6613' });
  const roOpenA = await h.ok('POST', '/api/repairs', { deviceName: '联想笔记本', customerId: c.id, customerName: '燕佳林旧名', phone: '在15063646613', wh: whA.id });
  const roDoneA = await h.ok('POST', '/api/repairs', { deviceName: '旧手机', customerId: c.id, customerName: '燕佳林旧名', phone: '在15063646613', wh: whA.id });
  const roOpenB = await h.ok('POST', '/api/repairs', { deviceName: '二店设备', customerId: c.id, customerName: '燕佳林旧名', phone: '在15063646613', wh: whB.id });
  const roVoidA = await h.ok('POST', '/api/repairs', { deviceName: '作废设备', customerId: c.id, customerName: '燕佳林旧名', phone: '在15063646613', wh: whA.id });

  await h.ok('PUT', `/api/repairs/${roDoneA.id}`, { status: '已完工' });
  await h.ok('POST', `/api/repairs/${roVoidA.id}/void`, {});

  // 1) User renames customer FIRST without ticking sync
  await h.ok('PUT', `/api/customers/${c.id}`, { name: '燕佳林', contact: '燕佳林', phone: '150-6364-6613' });
  let ros = (await h.ok('GET', '/api/data')).data.repairOrders;
  assert.equal(ros.find(x => x.id === roOpenA.id).customerName, '燕佳林旧名');

  // 2) Phone-only correction + re-sync SAME name by Store A staff (non-approver)
  // Even though rec.name === r.name ('燕佳林'), open repair in Store A MUST sync both name & phone.
  // Done repair & Store B repair MUST stay untouched even if non-approver attempts syncDoneRepairs!
  const rStaff = await h.ok('PUT', `/api/customers/${c.id}`, {
    name: '燕佳林',
    contact: '燕佳林',
    phone: '15063646613',
    syncOpenRepairs: true,
    syncDoneRepairs: true,
    approvedSyncDone: true,
  }, loginA.token);
  assert.equal(rStaff._repairSyncResult.updated, 1);
  assert.equal(rStaff._repairSyncResult.skippedDone, 1);
  assert.ok(rStaff._repairSyncResult.skipped >= 2);

  ros = (await h.ok('GET', '/api/data')).data.repairOrders;
  const openAAfter = ros.find(x => x.id === roOpenA.id);
  assert.equal(openAAfter.customerName, '燕佳林');
  assert.equal(openAAfter.phone, '15063646613');
  assert.ok((openAAfter.logs || []).some(l => l.action === '客户资料同步'));
  assert.equal(ros.find(x => x.id === roDoneA.id).customerName, '燕佳林旧名');
  assert.equal(ros.find(x => x.id === roDoneA.id).phone, '在15063646613');
  assert.equal(ros.find(x => x.id === roOpenB.id).customerName, '燕佳林旧名');
  assert.equal(ros.find(x => x.id === roVoidA.id).customerName, '燕佳林旧名');

  // 3) Admin explicitly syncs ALL including completed/delivered with approvedSyncDone
  const rAdmin = await h.ok('PUT', `/api/customers/${c.id}`, {
    name: '燕佳林',
    contact: '燕佳林',
    phone: '15063646613',
    syncOpenRepairs: true,
    syncDoneRepairs: true,
    approvedSyncDone: true,
  });
  assert.equal(rAdmin._repairSyncResult.updated, 2); // roDoneA + roOpenB
  assert.equal(rAdmin._repairSyncResult.skippedDone, 0);

  ros = (await h.ok('GET', '/api/data')).data.repairOrders;
  assert.equal(ros.find(x => x.id === roDoneA.id).customerName, '燕佳林');
  assert.equal(ros.find(x => x.id === roDoneA.id).phone, '15063646613');
  assert.equal(ros.find(x => x.id === roOpenB.id).customerName, '燕佳林');
  assert.equal(ros.find(x => x.id === roOpenB.id).phone, '15063646613');
  assert.equal(ros.find(x => x.id === roVoidA.id).customerName, '燕佳林旧名', 'voided repair must never be mutated');
});

test('fid 377 & fid 378 UI invariants: wrapping mobile tabs, wrapped modal footer, responsive slip-preview, active tab scrollIntoView, repair sync options', () => {
  // Mobile tabs wrapping without breaking scanfab-qr-label regex or landscape horizontal tabs
  assert.match(HTML, /html\.mobile \.tabs\{[^}]*-webkit-overflow-scrolling:touch;flex-wrap:wrap/);
  assert.match(HTML, /\.tabs\{width:100%;max-width:100%;box-sizing:border-box;flex-wrap:wrap;gap:5px;padding:5px;margin-bottom:8px;overflow-x:visible\}/);
  assert.match(HTML, /\.tabs\{flex-wrap:nowrap;overflow-x:auto;margin-bottom:2px;padding:2px;gap:2px\}/);
  assert.match(HTML, /document\.querySelectorAll\('\.tabs \.tab\.on'\)\.forEach\(el => el\.scrollIntoView\?\./);

  // Modal footer wraps cleanly on mobile while preserving 44px touch targets
  assert.match(HTML, /\.modal \.m-foot\{flex-wrap:wrap!important;justify-content:flex-start!important;gap:6px;overflow-x:hidden!important;/);
  assert.match(HTML, /\.modal \.m-foot \.btn\{[^}]*min-height:44px/);

  // Non-preprint slip-preview adapts cleanly on mobile without affecting .is-preprint pin printing
  assert.match(HTML, /\.slip-preview:not\(\.is-preprint\)\{padding:10px;font-size:12px;max-width:100%/);
  assert.match(HTML, /html\.mobile \.slip-preview:not\(\.is-preprint\) table\{min-width:0;width:100%;table-layout:auto\}/);

  // Customer form exposes rename+phone sync option and all-repairs option for approvers
  assert.match(HTML, /客户改名\/改电话同步到维修工单/);
  assert.match(HTML, /同步更新未结案维修工单的客户名称与电话/);
  assert.match(HTML, /同步更新全部维修工单（含已完工\/已交付，需审核留痕）/);
  assert.match(HTML, /r\._repairSyncResult/);
});
