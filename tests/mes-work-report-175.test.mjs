import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start, root } from './helpers/open-api.mjs';

const HTML = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

test('#175: configurable MES processes, work order creation, QR lookup, process reporting & auto-completion', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'bom', 'production', 'projects'],
    mesProcesses: ['下料', '组装', '质检', '包装']
  });

  const p = await h.ok('POST', '/api/products', { sku: 'MES-01', name: '标准机箱', unit: '台', price: 300, cost: 150 });
  const wo = await h.ok('POST', '/api/mes/workorders', { productId: p.id, planQty: 10, date: '2026-12-24' });
  assert.match(wo.code, /^WO\d+/);
  assert.equal(wo.status, '待开工');
  assert.deepEqual(wo.processes.map(x => x.name), ['下料', '组装', '质检', '包装']);

  // Lookup by QR code
  const found = await h.ok('GET', `/api/mes/workorders/by-code/${wo.code.toLowerCase()}`);
  assert.equal(found.workOrder.id, wo.id);

  // Invalid process or zero qty rejected
  const badProc = await h.admin('POST', `/api/mes/workorders/${wo.id}/report`, { process: '不存在工序', goodQty: 1, scrapQty: 0 });
  assert.equal(badProc.status, 400);
  const badQty = await h.admin('POST', `/api/mes/workorders/${wo.id}/report`, { process: '下料', goodQty: 0, scrapQty: 0 });
  assert.equal(badQty.status, 400);

  // Partial reports advance to 进行中
  const r1 = await h.ok('POST', `/api/mes/workorders/${wo.id}/report`, { process: '下料', worker: '张三', goodQty: 8, scrapQty: 2 });
  assert.equal(r1.workOrder.status, '进行中');
  assert.equal(r1.workOrder.processes[0].goodQty, 8);
  assert.equal(r1.workOrder.processes[0].scrapQty, 2);
  assert.equal(r1.workOrder.processes[0].pct, 80);

  // Final process reaching planQty completes work order
  await h.ok('POST', `/api/mes/workorders/${wo.id}/report`, { process: '包装', worker: '李四', goodQty: 4, scrapQty: 0 });
  const rFinal = await h.ok('POST', `/api/mes/workorders/${wo.id}/report`, { process: '包装', worker: '李四', goodQty: 6, scrapQty: 0 });
  assert.equal(rFinal.workOrder.status, '已完工');
  assert.equal(rFinal.workOrder.finalGoodQty, 10);

  // Completed work order blocks further report & cancel
  assert.equal((await h.admin('POST', `/api/mes/workorders/${wo.id}/report`, { process: '包装', goodQty: 1 })).status, 409);
  assert.equal((await h.admin('POST', `/api/mes/workorders/${wo.id}/cancel`, {})).status, 409);

  // Cancel works on open work order
  const wo2 = await h.ok('POST', '/api/mes/workorders', { productId: p.id, planQty: 5, processes: [{ name: '加工', assignee: '王五' }] });
  const cancelled = await h.ok('POST', `/api/mes/workorders/${wo2.id}/cancel`, { reason: '计划取消' });
  assert.equal(cancelled.status, '已取消');
  assert.equal((await h.admin('POST', `/api/mes/workorders/${wo2.id}/report`, { process: '加工', goodQty: 1 })).status, 409);

  assert.match(HTML, /工序报工\(MES\)/);
  assert.match(HTML, /mesQrModal/);
  assert.match(HTML, /mesReportModal/);
});
