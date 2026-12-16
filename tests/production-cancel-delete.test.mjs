import test from 'node:test';
import assert from 'node:assert/strict';
import { start } from './helpers/open-api.mjs';

async function apiAs(base, token, method, path, body) {
  const r = await fetch(base + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + token,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, text, json };
}

test('Production order cancel & delete: pending delete, in-progress undo+delete, completed undo+delete, insufficient finished stock blocked', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'production', 'bom', 'sales', 'parties'],
    docApprove: { in: false, out: false },
    orderApprove: { sales: false, purchase: false },
  });
  const d = (await h.ok('GET', '/api/data')).meta.businessDate;
  const mat = await h.ok('POST', '/api/products', { sku: 'PM-MAT', name: '生产原料', unit: '个', cost: 5, price: 10, stock: 100 });
  const fin = await h.ok('POST', '/api/products', { sku: 'PM-FIN', name: '生产成品', unit: '个', cost: 10, price: 50, stock: 0 });
  await h.ok('PUT', `/api/products/${fin.id}/bom`, { lines: [{ productId: mat.id, qty: 2 }] });

  const stockOf = async pid => (await h.ok('GET', '/api/data')).data.products.find(p => p.id === pid).stock;

  // 1) 待领料 directly deletable
  const mo1 = await h.ok('POST', '/api/production-orders', { productId: fin.id, qty: 5, date: d, idempotencyKey: 'mo-pend-del-01' });
  assert.equal((await apiAs(h.base, h.token, 'DELETE', `/api/production-orders/${mo1.id}`)).status, 200);

  // 2) 生产中 (已领料): direct DELETE blocked with guidance -> cancel reverses material stock -> DELETE succeeds
  const mo2 = await h.ok('POST', '/api/production-orders', { productId: fin.id, qty: 5, date: d, idempotencyKey: 'mo-iss-undo-02' });
  await h.ok('POST', `/api/production-orders/${mo2.id}/issue`, { date: d, idempotencyKey: 'mo-iss-exec-02' });
  assert.equal(await stockOf(mat.id), 90);

  const delInProg = await apiAs(h.base, h.token, 'DELETE', `/api/production-orders/${mo2.id}`);
  assert.equal(delInProg.status, 409);
  assert.match(delInProg.json.error, /请先点击「撤销」/);

  const cancelInProg = await apiAs(h.base, h.token, 'POST', `/api/production-orders/${mo2.id}/cancel`, { reason: '录错数量' });
  assert.equal(cancelInProg.status, 200);
  assert.equal(cancelInProg.json.status, '已取消');
  assert.equal(cancelInProg.json.issueDocId, undefined);
  assert.equal(await stockOf(mat.id), 100);
  assert.equal((await apiAs(h.base, h.token, 'DELETE', `/api/production-orders/${mo2.id}`)).status, 200);

  // 3) 已完成 (已完工入库): cancel reverses both receipt and issue -> DELETE succeeds
  const mo3 = await h.ok('POST', '/api/production-orders', { productId: fin.id, qty: 5, date: d, idempotencyKey: 'mo-cmp-undo-03' });
  await h.ok('POST', `/api/production-orders/${mo3.id}/issue`, { date: d, idempotencyKey: 'mo-iss-exec-03' });
  await h.ok('POST', `/api/production-orders/${mo3.id}/complete`, { date: d, idempotencyKey: 'mo-cmp-exec-03' });
  assert.equal(await stockOf(mat.id), 90);
  assert.equal(await stockOf(fin.id), 5);

  const cancelCmp = await apiAs(h.base, h.token, 'POST', `/api/production-orders/${mo3.id}/cancel`, { reason: '返工重做' });
  assert.equal(cancelCmp.status, 200);
  assert.equal(cancelCmp.json.status, '已取消');
  assert.equal(await stockOf(mat.id), 100);
  assert.equal(await stockOf(fin.id), 0);
  assert.equal((await apiAs(h.base, h.token, 'DELETE', `/api/production-orders/${mo3.id}`)).status, 200);

  // 4) 已完成 + 成品已出库导致库存不足: cancel MUST be blocked with clear guidance and NO negative stock
  const mo4 = await h.ok('POST', '/api/production-orders', { productId: fin.id, qty: 5, date: d, idempotencyKey: 'mo-sold-blk-04' });
  await h.ok('POST', `/api/production-orders/${mo4.id}/issue`, { date: d, idempotencyKey: 'mo-iss-exec-04' });
  await h.ok('POST', `/api/production-orders/${mo4.id}/complete`, { date: d, idempotencyKey: 'mo-cmp-exec-04' });
  const outDoc = await h.ok('POST', '/api/stockdocs', { dir: 'out', type: '其他出库', date: d, items: [{ productId: fin.id, unit: '个', qty: 2 }] });
  assert.equal(await stockOf(fin.id), 3);

  const blocked = await apiAs(h.base, h.token, 'POST', `/api/production-orders/${mo4.id}/cancel`, { reason: '想撤销' });
  assert.equal(blocked.status, 409);
  assert.match(blocked.json.error, /当前库存仅 3，不足冲回本次完工数量 5/);
  assert.equal(await stockOf(fin.id), 3);
  assert.equal(await stockOf(mat.id), 90);

  // Void outbound doc -> finished stock back to 5 -> cancel & delete now succeed
  await h.ok('POST', `/api/stockdocs/${outDoc.id}/void`, { reason: '退回出库' });
  assert.equal((await apiAs(h.base, h.token, 'POST', `/api/production-orders/${mo4.id}/cancel`, { reason: '已退回再撤销' })).status, 200);
  assert.equal(await stockOf(fin.id), 0);
  assert.equal(await stockOf(mat.id), 100);
  assert.equal((await apiAs(h.base, h.token, 'DELETE', `/api/production-orders/${mo4.id}`)).status, 200);
});

test('PM-linked production order cancel clears doc links so cancelled order can be deleted; perms & multi-store isolation enforced', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'production', 'bom', 'projects'],
    docApprove: { in: false, out: false },
  });
  const d = (await h.ok('GET', '/api/data')).meta.businessDate;
  const storeA = await h.ok('POST', '/api/warehouses', { name: '一厂', kind: 'store', code: 'F1' });
  const storeB = await h.ok('POST', '/api/warehouses', { name: '二厂', kind: 'store', code: 'F2' });
  const mat = await h.ok('POST', '/api/products', { sku: 'PM2-M', name: '原料2', unit: '个', cost: 4, price: 8, stock: 50, wh: storeA.id });
  await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', date: d, wh: storeB.id, items: [{ productId: mat.id, unit: '个', qty: 50, price: 4 }] });
  const fin = await h.ok('POST', '/api/products', { sku: 'PM2-F', name: '成品2', unit: '个', cost: 8, price: 20, stock: 0, wh: storeA.id });
  await h.ok('PUT', `/api/products/${fin.id}/bom`, { lines: [{ productId: mat.id, qty: 2 }] });

  // 1) PM project production order: pmCancelProduction clears issueDocId/receiptDocId -> DELETE succeeds
  const roleRev = await h.ok('POST', '/api/roles', { name: '项目审批人', perms: ['project.view', 'project.all', 'project.approve', 'project.edit'] });
  const revUser = await h.ok('POST', '/api/users', { username: 'pm_rev1', name: '审批人', password: 'Password123!', roleId: roleRev.id });
  const revTok = (await (await fetch(h.base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'pm_rev1', password: 'Password123!' }),
  })).json()).token;
  let proj = await h.ok('POST', '/api/projects', { name: '制造项目1', managerId: revUser.id, idempotencyKey: 'pm-proj-create-01' });
  proj = await h.ok('POST', `/api/projects/${proj.id}/actions/submit`, { version: proj.version, idempotencyKey: 'pm-proj-submit-01' });
  const appRes = await apiAs(h.base, revTok, 'POST', `/api/projects/${proj.id}/actions/approve`, { version: proj.version, idempotencyKey: 'pm-proj-approve-01' });
  assert.equal(appRes.status, 200);
  const moPm = await h.ok('POST', `/api/projects/${proj.id}/production-orders`, {
    productId: fin.id, qty: 3, date: d, issueWh: storeA.id, receiptWh: storeA.id, idempotencyKey: 'pm-mo-create-01',
  });
  await h.ok('POST', `/api/production-orders/${moPm.id}/issue`, { date: d, idempotencyKey: 'pm-mo-issue-01' });
  // Ordinary cancel directs user to PM
  const ordCancelPm = await apiAs(h.base, h.token, 'POST', `/api/production-orders/${moPm.id}/cancel`, { reason: 'test' });
  assert.equal(ordCancelPm.status, 409);
  assert.match(ordCancelPm.json.error, /项目管理/);
  // PM cancel clears doc IDs -> DELETE now returns 200 (bug fixed!)
  const pmCanceled = await h.ok('POST', `/api/projects/${proj.id}/production-orders/${moPm.id}/cancel`, { reason: '项目取消生产', idempotencyKey: 'pm-mo-cancel-01' });
  assert.equal(pmCanceled.status, '已取消');
  assert.equal(pmCanceled.issueDocId, undefined);
  assert.equal((await apiAs(h.base, h.token, 'DELETE', `/api/production-orders/${moPm.id}`)).status, 200);

  // 2) Permission checks & multi-store isolation
  const moB = await h.ok('POST', '/api/production-orders', {
    productId: fin.id, qty: 2, date: d, issueWh: storeB.id, receiptWh: storeB.id, idempotencyKey: 'mo-storeb-01',
  });
  await h.ok('POST', `/api/production-orders/${moB.id}/issue`, { date: d, idempotencyKey: 'mo-storeb-iss-01' });
  const moA = await h.ok('POST', '/api/production-orders', {
    productId: fin.id, qty: 2, date: d, issueWh: storeA.id, receiptWh: storeA.id, idempotencyKey: 'mo-storea-01',
  });
  await h.ok('POST', `/api/production-orders/${moA.id}/issue`, { date: d, idempotencyKey: 'mo-storea-iss-01' });

  // User without inv.void cannot cancel; user without production.create cannot delete
  const roleViewOnly = await h.ok('POST', '/api/roles', {
    name: '生产查看员',
    perms: ['production.view', 'production.others', 'inv.view', 'inv.in', 'inv.out', 'prod.view'],
  });
  await h.ok('POST', '/api/users', { username: 'mo_viewer', name: '查看员', password: 'Password123!', roleId: roleViewOnly.id });
  const tokView = (await (await fetch(h.base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'mo_viewer', password: 'Password123!' }),
  })).json()).token;
  assert.equal((await apiAs(h.base, tokView, 'POST', `/api/production-orders/${moA.id}/cancel`, { reason: '无权' })).status, 403);
  assert.equal((await apiAs(h.base, tokView, 'DELETE', `/api/production-orders/${moA.id}`)).status, 403);

  // Store A scoped manager cannot create/list/cancel/delete Store B production orders
  const roleStoreA = await h.ok('POST', '/api/roles', {
    name: '一厂生产主管',
    perms: ['production.view', 'production.create', 'production.issue', 'production.complete', 'production.others', 'bom', 'prod.view', 'inv.view', 'inv.in', 'inv.out', 'inv.void', 'inv.others'],
  });
  await h.ok('POST', '/api/users', { username: 'mo_store_a', name: '一厂主管', password: 'Password123!', roleId: roleStoreA.id });
  await h.ok('PUT', '/api/settings/store-scopes', { roles: { [roleStoreA.id]: [storeA.id] }, users: {} });
  const tokA = (await (await fetch(h.base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'mo_store_a', password: 'Password123!' }),
  })).json()).token;

  const listA = await apiAs(h.base, tokA, 'GET', '/api/production-orders');
  assert.equal(listA.status, 200);
  assert.ok(listA.json.some(x => x.id === moA.id));
  assert.ok(!listA.json.some(x => x.id === moB.id), 'Store A user must not see Store B production orders');
  assert.equal((await apiAs(h.base, tokA, 'POST', '/api/production-orders', {
    productId: fin.id, qty: 1, date: d, issueWh: storeB.id, receiptWh: storeB.id, idempotencyKey: 'mo-cross-create-01',
  })).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'POST', `/api/production-orders/${moB.id}/cancel`, { reason: '跨店撤销' })).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'DELETE', `/api/production-orders/${moB.id}`)).status, 403);

  // Store A manager CAN cancel & delete Store A's own production order
  assert.equal((await apiAs(h.base, tokA, 'POST', `/api/production-orders/${moA.id}/cancel`, { reason: '本厂撤销' })).status, 200);
  assert.equal((await apiAs(h.base, tokA, 'DELETE', `/api/production-orders/${moA.id}`)).status, 200);
});
