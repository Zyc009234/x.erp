import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start, root } from './helpers/open-api.mjs';

const HTML = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

test('#175: sequential MES reporting, idempotency, negative qty guard, store scope, PO link guard, product delete guard', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'bom', 'production', 'projects'],
    mesProcesses: ['下料', '组装', '质检', '包装'],
  });
  const whA = await h.ok('POST', '/api/warehouses', { name: 'A仓' });
  const whB = await h.ok('POST', '/api/warehouses', { name: 'B仓' });
  const rA = await h.ok('POST', '/api/roles', { name: 'A仓生产员', perms: ['inv.view', 'production.view', 'production.create', 'production.complete', 'bom', 'prod.view'] });
  const uA = await h.ok('POST', '/api/users', { username: 'mA', name: '甲', roleId: rA.id, password: 'Password123!' });
  await h.ok('PUT', '/api/settings/store-scopes', { roles: {}, users: { [uA.id]: [whA.id] } });
  const loginA = await h.ok('POST', '/api/login', { username: 'mA', password: 'Password123!' }, null);

  const p = await h.ok('POST', '/api/products', { sku: 'MES-01', name: '标准机箱', unit: '台', price: 300, cost: 150 });
  const wo = await h.ok('POST', '/api/mes/workorders', { productId: p.id, planQty: 10, wh: whB.id, date: '2026-12-24' });
  assert.match(wo.code, /^WO\d+/);
  assert.equal(wo.status, '待开工');
  assert.deepEqual(wo.processes.map(x => x.name), ['下料', '组装', '质检', '包装']);

  // 175-01: store-scoped user cannot view/lookup/report B仓 work order
  const listA = await h.ok('GET', '/api/mes/workorders', undefined, loginA.token);
  assert.equal(listA.items.some(x => x.id === wo.id), false);
  assert.equal((await h.admin('GET', `/api/mes/workorders/by-code/${wo.code}`, undefined, loginA.token)).status, 403);
  assert.equal((await h.admin('POST', `/api/mes/workorders/${wo.id}/report`, { process: '下料', goodQty: 1 }, loginA.token)).status, 403);

  // 175-08: product referenced by MES work order cannot be deleted
  assert.equal((await h.admin('DELETE', `/api/products/${p.id}`)).status, 400);

  // 175-06: negative / zero qty explicitly rejected
  assert.equal((await h.admin('POST', `/api/mes/workorders/${wo.id}/report`, { process: '下料', goodQty: 4, scrapQty: -1 })).status, 400);
  assert.equal((await h.admin('POST', `/api/mes/workorders/${wo.id}/report`, { process: '下料', goodQty: 0, scrapQty: 0 })).status, 400);

  // 175-02: skipping upstream process is blocked
  const skipErr = await h.admin('POST', `/api/mes/workorders/${wo.id}/report`, { process: '包装', goodQty: 5, scrapQty: 0 });
  assert.equal(skipErr.status, 400);
  assert.match(String(skipErr.data?.error || ''), /顺序报工/);

  // 175-03: idempotent report retry does not double-count
  const r1 = await h.ok('POST', `/api/mes/workorders/${wo.id}/report`, { process: '下料', worker: '张三', goodQty: 10, scrapQty: 0, idemKey: 'mes-idem-001' });
  const r1Dup = await h.ok('POST', `/api/mes/workorders/${wo.id}/report`, { process: '下料', worker: '张三', goodQty: 10, scrapQty: 0, idemKey: 'mes-idem-001' });
  assert.equal(r1Dup.duplicate, true);
  assert.equal(r1Dup.workOrder.processes[0].goodQty, 10);

  // Sequential completion across all processes
  await h.ok('POST', `/api/mes/workorders/${wo.id}/report`, { process: '组装', goodQty: 10 });
  await h.ok('POST', `/api/mes/workorders/${wo.id}/report`, { process: '质检', goodQty: 10 });
  const rFinal = await h.ok('POST', `/api/mes/workorders/${wo.id}/report`, { process: '包装', goodQty: 10 });
  assert.equal(rFinal.workOrder.status, '已完工');
  assert.equal(rFinal.workOrder.finalGoodQty, 10);
  assert.equal((await h.admin('POST', `/api/mes/workorders/${wo.id}/report`, { process: '包装', goodQty: 1 })).status, 409);

  // 175-04 & 175-05: productionOrder remaining qty cap & delete guard when MES has reports
  const raw = await h.ok('POST', '/api/products', { sku: 'MES-RAW', name: '板材', unit: '张', price: 20, cost: 10 });
  const fg = await h.ok('POST', '/api/products', { sku: 'MES-FG', name: '成品柜', unit: '台', price: 200, cost: 100 });
  await h.ok('PUT', `/api/products/${fg.id}/bom`, { lines: [{ productId: raw.id, qty: 1 }] });
  const po = await h.ok('POST', '/api/production-orders', { productId: fg.id, qty: 10, issueWh: whA.id, receiptWh: whA.id, date: '2026-12-24', idempotencyKey: 'mes-po-idem-001' });
  const pwo1 = await h.ok('POST', '/api/mes/workorders', { orderId: po.id, planQty: 6 });
  const overWo = await h.admin('POST', '/api/mes/workorders', { orderId: po.id, planQty: 5 });
  assert.equal(overWo.status, 400);
  await h.ok('POST', `/api/mes/workorders/${pwo1.id}/report`, { process: '下料', goodQty: 2 });
  assert.equal((await h.admin('DELETE', `/api/production-orders/${po.id}`)).status, 409);

  // 175-07: read-only html field rendered properly (not blank input)
  assert.match(HTML, /f\.type === 'html' \|\| f\.type === 'readonly'/);
  assert.match(HTML, /idemKey: repIdemKey/);
});
