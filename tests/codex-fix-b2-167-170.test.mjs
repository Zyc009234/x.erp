import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { start, root } from './helpers/open-api.mjs';

const html = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');
const key = () => 'k' + crypto.randomBytes(8).toString('hex');

test('Batch2 #167-03 & #167-05: cross-owner supplier rebind blocked, hidden ID stripped, delete clears reverse link', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'repairs'] });
  const role = await h.ok('POST', '/api/roles', { name: '受限员工', perms: ['parties', 'sales', 'purchase'] });
  await h.ok('POST', '/api/users', { username: 'staff1', name: '员工1', roleId: role.id, password: 'Password123!' });
  const staffLogin = await h.ok('POST', '/api/login', { username: 'staff1', password: 'Password123!' }, null);

  const adminCust = await h.ok('POST', '/api/customers', { name: '管理客户' });
  const staffCust = await h.ok('POST', '/api/customers', { name: '员工客户' }, staffLogin.token);
  const sup = await h.ok('POST', '/api/suppliers', { name: '双向供应商', linkedCustomerId: adminCust.id });

  // Staff cannot see adminCust's linkedCustomerId in /api/data
  const staffData = (await h.ok('GET', '/api/data', undefined, staffLogin.token)).data;
  const staffSup = staffData.suppliers.find(s => s.id === sup.id);
  assert.equal(staffSup.linkedCustomerId, undefined);
  assert.equal(staffSup.linkedCustomerHidden, true);

  // Staff cannot rebind sup away from adminCust
  const rebind = await h.admin('PUT', `/api/suppliers/${sup.id}`, { name: '双向供应商', linkedCustomerId: staffCust.id }, staffLogin.token);
  assert.equal(rebind.status, 403);
  const adminData = (await h.ok('GET', '/api/data')).data;
  assert.equal(adminData.customers.find(c => c.id === adminCust.id).linkedSupplierId, sup.id);

  // 167-05: deleting linked supplier clears reverse link on customer
  await h.ok('DELETE', `/api/suppliers/${sup.id}`);
  const afterDel = (await h.ok('GET', '/api/data')).data;
  assert.equal(afterDel.customers.find(c => c.id === adminCust.id).linkedSupplierId || '', '');
});

test('Batch2 #169: customer rename sync store isolation, paid repair customer change guard, version conflict, name fallback', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'repairs'] });
  const whA = await h.ok('POST', '/api/warehouses', { name: '门店A', kind: 'store' });
  const whB = await h.ok('POST', '/api/warehouses', { name: '门店B', kind: 'store' });
  const roleA = await h.ok('POST', '/api/roles', { name: 'A店员', perms: ['parties', 'parties.all', 'repairs', 'inv.view', 'sales', 'finance'] });
  const userA = await h.ok('POST', '/api/users', { username: 'userA', name: 'A员工', roleId: roleA.id, password: 'Password123!' });
  await h.ok('PUT', '/api/settings/store-scopes', { roles: {}, users: { [userA.id]: [whA.id] } });
  const loginA = await h.ok('POST', '/api/login', { username: 'userA', password: 'Password123!' }, null);

  const cust = await h.ok('POST', '/api/customers', { name: '共享客户', phone: '13900001111' });
  const cust2 = await h.ok('POST', '/api/customers', { name: '无电话新客', phone: '' });
  const roB = await h.ok('POST', '/api/repairs', { customerId: cust.id, wh: whB.id, deviceName: 'B店设备', faultDesc: '异响' });
  const roA = await h.ok('POST', '/api/repairs', { customerId: cust.id, wh: whA.id, deviceName: 'A店设备', faultDesc: '不亮', laborFee: 100 });

  // 169-01: A店员 renaming cust with syncOpenRepairs MUST NOT touch B店 repair order
  const rRename = await h.ok('PUT', `/api/customers/${cust.id}`, { name: '共享客户改名', syncOpenRepairs: true }, loginA.token);
  assert.equal(rRename._repairSyncResult.skipped >= 1, true);
  const dAfter = (await h.ok('GET', '/api/data')).data;
  assert.equal(dAfter.repairOrders.find(x => x.id === roB.id).customerName, '共享客户');
  assert.equal(dAfter.repairOrders.find(x => x.id === roA.id).customerName, '共享客户改名');

  // 169-04: switching customer clears old phone when new customer has none; blank name falls back to archive name
  const roFresh = dAfter.repairOrders.find(x => x.id === roA.id);
  const updCust = await h.ok('PUT', `/api/repairs/${roA.id}`, { customerId: cust2.id, customerName: '', version: roFresh.version });
  assert.equal(updCust.customerName, '无电话新客');
  assert.equal(updCust.phone, '');

  // 169-03: stale version rejected with 409
  const stale = await h.admin('PUT', `/api/repairs/${roA.id}`, { diagnosis: '过期诊断', version: roFresh.version });
  assert.equal(stale.status, 409);

  // 169-02: paid repair order blocks customer change without confirmPaidCustomerChange + changeReason
  const accts = (await h.ok('GET', '/api/data')).data.accounts || [];
  const acctId = accts[0]?.id || (await h.ok('POST', '/api/accounts', { name: '测试现金', kind: '现金' })).id;
  await h.ok('POST', `/api/repairs/${roA.id}/pay`, { amount: 40, account: acctId, date: '2026-12-24' });
  const curRo = (await h.ok('GET', '/api/data')).data.repairOrders.find(x => x.id === roA.id);
  const blockPaid = await h.admin('PUT', `/api/repairs/${roA.id}`, { customerId: cust.id, version: curRo.version });
  assert.equal(blockPaid.status, 409);
  const okPaid = await h.admin('PUT', `/api/repairs/${roA.id}`, {
    customerId: cust.id, version: curRo.version, confirmPaidCustomerChange: true, changeReason: '录入错客户更正',
  });
  assert.equal(okPaid.status, 200);
  assert.equal(okPaid.data.customerId, cust.id);
});

test('Batch2 #168-01: unauthorized viewer cannot see unpublished draft document title/filename', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'projects'] });
  const roleV = await h.ok('POST', '/api/roles', { name: '文档只读', perms: ['project.view', 'project.document'] });
  await h.ok('POST', '/api/users', { username: 'viewer1', name: '只读员', roleId: roleV.id, password: 'Password123!' });
  const vLogin = await h.ok('POST', '/api/login', { username: 'viewer1', password: 'Password123!' }, null);

  const proj = await h.ok('POST', '/api/projects', { name: '保密图纸项目', idempotencyKey: key() });
  const buf = Buffer.from('draft secret content');
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const upStart = await h.ok('POST', `/api/projects/${proj.id}/uploads`, {
    name: 'secret-quote.txt', size: buf.length, sha256, idempotencyKey: key(),
  });
  await h.ok('POST', `/api/projects/${proj.id}/uploads/${upStart.id}/chunks`, {
    seq: 0, data: buf.toString('base64'), idempotencyKey: key(),
  });
  const fileObj = await h.ok('POST', `/api/projects/${proj.id}/uploads/${upStart.id}/complete`, { idempotencyKey: key() });
  const up = await h.ok('POST', `/api/projects/${proj.id}/documents`, {
    title: '绝密报价草稿', revision: 'A', fileId: fileObj.id, idempotencyKey: key(),
  });
  assert.ok(up.document || up.id);

  // Add viewer to project members
  const users = await h.ok('GET', '/api/users');
  const viewer = users.find(u => u.username === 'viewer1');
  await h.ok('POST', `/api/projects/${proj.id}/members`, { userId: viewer.id, idempotencyKey: key() });

  const docsForViewer = await h.ok('GET', `/api/projects/${proj.id}/documents`, undefined, vLogin.token);
  assert.equal(docsForViewer.documents.length, 0);
  assert.equal(docsForViewer.versions.length, 0);
  assert.equal(docsForViewer.files.length, 0);
});

test('Batch2 #170 & #167/#168 UI guards: eng material clear, color search/print/export, canonical partyDue, image zoom top-left', () => {
  // 170-01: clears stale productId on filter mismatch + blocks unpicked search text
  assert.match(html, /if \(items\[i\]\.productId && !filtered\.some\(p => p\.id === items\[i\]\.productId\)\) \{\s*items\[i\]\.productId = ''/);
  assert.match(html, /材料已输入搜索词但尚未确认选择商品/);
  // 167-01/02/04: uses canonical partyDue, currency check, permission gate
  assert.match(html, /partyDue\('sales', linkedCust\.id\)/);
  assert.match(html, /partyDue\('purchase', linkedSup\.id\)/);
  assert.match(html, /无法计算合并净额/);
  assert.match(html, /币种不同/);
  // 168-02/03: top-left zoom + download calls original endpoint
  assert.match(html, /transform-origin:top left/);
  assert.match(html, /#pmPvDl'\)\.onclick = \(\) => pmOpenFile\(v, file, false\)/);
  // 170-02/03: prodSearchText includes color, ssPrint & inventory export include 颜色
  assert.match(html, /function prodSearchText\(p\)/);
  assert.match(html, /\['颜色', r => r\.p\.color \|\| ''\]/);
  assert.match(html, /\['颜色', p => p\.color \|\| ''\]/);
  assert.match(html, /<th rowspan="\$\{mo \? 2 : 1\}">颜色<\/th>/);
  assert.match(html, /\.pm-mob-ops\{display:none!important\}/);
});
