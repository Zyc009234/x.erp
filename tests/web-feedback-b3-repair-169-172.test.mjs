import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start, root } from './helpers/open-api.mjs';

const HTML = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

test('#169: repair order updates customerId/customerName/phone and customer rename syncs open repairs optionally', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'repairs'] });

  const c1 = await h.ok('POST', '/api/customers', { name: '张三电器', contact: '张三', phone: '13800000001' });
  const c2 = await h.ok('POST', '/api/customers', { name: '李四办公', contact: '李四', phone: '13800000002' });

  const ro1 = await h.ok('POST', '/api/repairs', { deviceName: '打印机', customerId: c1.id, customerName: c1.name, phone: c1.phone, serialNo: 'SN-169-A' });
  const roVoid = await h.ok('POST', '/api/repairs', { deviceName: '旧设备', customerId: c1.id, customerName: c1.name, phone: c1.phone, serialNo: 'SN-169-V' });
  await h.ok('POST', `/api/repairs/${roVoid.id}/void`, {});

  // Reassign customer on repair order
  const updated = await h.ok('PUT', `/api/repairs/${ro1.id}`, { customerId: c2.id, customerName: c2.name, phone: '13999998888' });
  assert.equal(updated.customerId, c2.id);
  assert.equal(updated.customerName, '李四办公');
  assert.equal(updated.phone, '13999998888');

  // Rename c2 WITHOUT syncOpenRepairs -> repair keeps old name
  await h.ok('PUT', `/api/customers/${c2.id}`, { name: '李四办公改名1', contact: '李四', phone: '13800000002' });
  let d = await h.ok('GET', '/api/data');
  let roCheck = (d.data?.repairOrders || d.repairOrders).find(x => x.id === ro1.id);
  assert.equal(roCheck.customerName, '李四办公');

  // Rename c2 WITH syncOpenRepairs -> open repair syncs, voided stays untouched
  const roC1 = await h.ok('POST', '/api/repairs', { deviceName: '复印机', customerId: c1.id, customerName: c1.name, serialNo: 'SN-169-B' });
  await h.ok('PUT', `/api/customers/${c2.id}`, { name: '李四办公终版', contact: '李四', phone: '13800000002', syncOpenRepairs: true });
  await h.ok('PUT', `/api/customers/${c1.id}`, { name: '张三电器终版', contact: '张三', phone: '13800000001', syncOpenRepairs: true });
  d = await h.ok('GET', '/api/data');
  const ros = d.data?.repairOrders || d.repairOrders;
  assert.equal(ros.find(x => x.id === ro1.id).customerName, '李四办公终版');
  assert.equal(ros.find(x => x.id === roC1.id).customerName, '张三电器终版');
  assert.equal(ros.find(x => x.id === roVoid.id).customerName, '张三电器', 'voided repair must not be renamed');
});

test('#172: repair UI exposes SN-first Enter auto-fill, fuzzy datalists, and active/done/all views', () => {
  assert.match(HTML, /data-rp-tab="active">待修工单/);
  assert.match(HTML, /data-rp-tab="done">完工工单/);
  assert.match(HTML, /data-rp-tab="all">全部工单/);
  assert.match(HTML, /if \(e\.key !== 'Enter'\) return;[\s\S]{0,120}runSnLookup\(true\)/);
  assert.match(HTML, /list="rpCustDl"/);
  assert.match(HTML, /list="rpDevDl"/);
  assert.match(HTML, /list="rpModDl"/);
});
