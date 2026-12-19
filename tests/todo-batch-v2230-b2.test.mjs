import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { start, root } from './helpers/open-api.mjs';

const HTML = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

test('#68: Grain inbound/outbound allows cross-role customer/supplier dual identity', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'agri'] });

  const prod = await h.ok('POST', '/api/products', { name: '玉米', unit: 'kg', price: 2.8, cost: 2.2, stock: 10000 });
  const cust = await h.ok('POST', '/api/customers', { name: '双重身份粮贸', phone: '13800001111' });
  const sup = await h.ok('POST', '/api/suppliers', { name: '老张合作社', phone: '13900002222' });

  // Grain INBOUND picking a CUSTOMER record -> succeeds and stores partyType='customer', partyId=cust.id
  const inDoc = await h.ok('POST', '/api/graindocs', {
    dir: 'in', date: '2026-12-17', productId: prod.id, partyId: cust.id, partyType: 'customer',
    grossWeight: 10000, tareWeight: 2000, unitPrice: 2.2, priceUnit: '元/kg',
  });
  assert.equal(inDoc.partyId, cust.id);
  assert.equal(inDoc.partyType, 'customer');
  assert.equal(inDoc.farmerName, '双重身份粮贸');

  // Grain OUTBOUND picking a SUPPLIER record -> succeeds and stores partyType='supplier', partyId=sup.id
  const outDoc = await h.ok('POST', '/api/graindocs', {
    dir: 'out', date: '2026-12-17', productId: prod.id, partyId: sup.id, partyType: 'supplier',
    grossWeight: 5000, tareWeight: 2000, unitPrice: 2.8, priceUnit: '元/kg',
  });
  assert.equal(outDoc.partyId, sup.id);
  assert.equal(outDoc.partyType, 'supplier');
  assert.equal(outDoc.farmerName, '老张合作社');

  // Frontend grainModal exposes unified dual-role options with data-ptype
  assert.match(HTML, /支持客户与供应商互通选择/);
  assert.match(HTML, /data-ptype="\$\{x\._ptype\}"/);
});

test('#69: Grain transport payment supports roundOff (e.g. 0.03 remaining) and completes cleanly', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'parties', 'finance', 'agri'] });

  const tr = await h.ok('POST', '/api/grain-transports', {
    date: '2026-12-17', plateNo: '川A88888', driver: '王师傅', feeMode: '按趟', unitFee: 1000.03,
    freightPayer: '公司垫付', idempotencyKey: 'gt-69-create-1',
  });
  assert.equal(tr.totalFee, 1000.03);
  await h.ok('POST', `/api/grain-transports/${tr.id}/approve`, {});

  // 1) Pay 1000.00 -> leaves 0.03 remaining, status 部分结算
  const p1 = await h.ok('POST', `/api/grain-transports/${tr.id}/pay`, { amount: 1000, date: '2026-12-17' });
  assert.equal(p1.status, '部分结算');
  assert.equal(p1.remainingAmount, 0.03);

  // 2) Wipe off remaining 0.03 with amount: 0, roundOff: 0.03 -> status 已结算, no extra zero finance row
  const p2 = await h.ok('POST', `/api/grain-transports/${tr.id}/pay`, { amount: 0, roundOff: 0.03, date: '2026-12-17' });
  assert.equal(p2.status, '已结算');
  assert.equal(p2.paid, 1000);
  assert.equal(p2.roundOff, 0.03);
  assert.equal(p2.remainingAmount, 0);

  // 3) Combined pay + roundOff in one shot
  const tr2 = await h.ok('POST', '/api/grain-transports', {
    date: '2026-12-17', plateNo: '川A99999', driver: '李师傅', feeMode: '按趟', unitFee: 500.05,
    freightPayer: '公司垫付', idempotencyKey: 'gt-69-create-2',
  });
  await h.ok('POST', `/api/grain-transports/${tr2.id}/approve`, {});
  const p3 = await h.ok('POST', `/api/grain-transports/${tr2.id}/pay`, { amount: 500, roundOff: 0.05, date: '2026-12-17' });
  assert.equal(p3.status, '已结算');
  assert.equal(p3.paid, 500);
  assert.equal(p3.roundOff, 0.05);
  assert.equal(p3.remainingAmount, 0);

  // Overpaying + roundOff > remaining is rejected
  const tr3 = await h.ok('POST', '/api/grain-transports', {
    date: '2026-12-17', plateNo: '川A77777', driver: '赵师傅', feeMode: '按趟', unitFee: 100,
    freightPayer: '公司垫付', idempotencyKey: 'gt-69-create-3',
  });
  await h.ok('POST', `/api/grain-transports/${tr3.id}/approve`, {});
  const bad = await fetch(h.base + `/api/grain-transports/${tr3.id}/pay`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + h.token }, body: JSON.stringify({ amount: 90, roundOff: 20, date: '2026-12-17' }) });
  assert.equal(bad.status, 400);
});

test('#61 & #71: List custom columns (show/hide/reorder/per-user) & order item table column resize/hide', () => {
  // #61: resolveListCols honors defaultHidden, saved order, and saved hidden per user
  const startIdx = HTML.indexOf('function listColKey(key)');
  const endIdx = HTML.indexOf('\nfunction openListColCfg(', startIdx);
  const store = {};
  const ctx = vm.createContext({
    ME: { id: 'u_demo' },
    LS: { get: (k, d) => (k in store ? store[k] : d), set: (k, v) => { store[k] = v; } },
  });
  vm.runInContext(HTML.slice(startIdx, endIdx), ctx);

  const cols = [{ t: '单号' }, { t: '客户' }, { t: '金额' }, { t: '折扣 / 整单优惠', defaultHidden: true }, { t: '操作' }];
  // Default hides defaultHidden
  assert.deepEqual([...ctx.resolveListCols('sales', cols).map(c => c.t)], ['单号', '客户', '金额', '操作']);
  // User enables 折扣 and reorders 折扣 before 金额, hides 客户
  store['listCols:u_demo:sales'] = { order: ['单号', '折扣 / 整单优惠', '金额', '客户', '操作'], hidden: ['客户'] };
  assert.deepEqual([...ctx.resolveListCols('sales', cols).map(c => c.t)], ['单号', '折扣 / 整单优惠', '金额', '操作']);
  // Different user sees defaults
  ctx.ME = { id: 'u_other' };
  assert.deepEqual([...ctx.resolveListCols('sales', cols).map(c => c.t)], ['单号', '客户', '金额', '操作']);

  // #71: Order item table has widened product column, oColCfgBtn, o-col-rz drag resize & per-user storage
  assert.match(HTML, /id="oColCfgBtn"/);
  assert.match(HTML, /id="oItemTbl"/);
  assert.match(HTML, /data-ocol="product" style="min-width:240px;width:280px"/);
  assert.match(HTML, /o-col-rz/);
  assert.match(HTML, /orderColW:\$\{ME\?\.id/);
  assert.match(HTML, /orderColHide:\$\{ME\?\.id/);
});
