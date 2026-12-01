import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { start, fixture, open } from './helpers/open-api.mjs';
let h, f, sql;
const prefix = '/api/open/v1';
const receiver = { name: '买家', phone: '13800000000', province: '浙江', city: '杭州', district: '西湖', address: '示例地址 1 号' };
function order(id = crypto.randomUUID(), extra = {}) {
  return { shopId: f.shop.id, externalOrderId: id, currency: 'CNY', paidAt: '2026-11-30T10:00:00+08:00', receiver,
    items: [{ lineId: 'L1', merchantSku: f.product.sku, qty: 2, unitPriceCents: 1000 }], paidAmountCents: 2000, ...extra };
}
function event(o, extra = {}) { const { shopId, ...snapshot } = o; return { eventId: crypto.randomUUID(), type: 'order.paid', shopId, sourceVersion: 1, order: snapshot, ...extra }; }
const inventory = async () => (await open(h, f.key, 'GET', prefix + `/inventory?warehouseId=${f.warehouse.id}&productId=${f.product.id}`)).data.data.items[0];
const create = (o, key = f.key, options) => open(h, key, 'POST', prefix + '/sales-orders', o, options);
async function accepted(o, extra) {
  const r = await open(h, f.key, 'POST', prefix + '/integrations/crmeb/events', event(o, extra));
  assert.equal(r.status, 202, JSON.stringify(r)); return r.data.data;
}
async function waitEvent(id, status = 'succeeded', timeout = 12000) {
  const end = Date.now() + timeout; let latest;
  do {
    const r = await open(h, f.key, 'GET', prefix + '/events/' + id); assert.equal(r.status, 200, JSON.stringify(r)); latest = r.data.data;
    if (latest.status === status) return latest;
    await new Promise(r => setTimeout(r, 80));
  } while (Date.now() < end);
  assert.fail('事件未达目标状态: ' + JSON.stringify(latest));
}
before(async () => { h = await start(); sql = new DatabaseSync(path.join(h.dir, 'erp.db')); sql.exec('PRAGMA busy_timeout=5000'); });
beforeEach(async () => { await h.ok('POST', '/api/clear', { password: 'open-test-123' }); f = await fixture(h, {}, 'crmeb'); });
after(async () => { sql?.close(); await h?.close(); });

test('已付款订单创建销售单并预占，现存量与 ERP 财务收款保持正确', async () => {
  const r = await create(order()); assert.equal(r.status, 201, JSON.stringify(r));
  const inv = await inventory(); assert.equal(inv.onHand, 500); assert.equal(inv.reserved, 2); assert.equal(inv.available, 496);
  const data = (await h.ok('GET', '/api/data')).data;
  assert.equal(data.sales.length, 1); assert.equal(data.sales[0].received, 0); assert.equal(data.finance.length, 0); assert.equal(data.stockDocs.length, 0);
  assert.equal(r.data.data.erpReceivedCents, 0); assert.equal(r.data.data.paymentStatus, 'paid'); assert.equal('cost' in r.data.data.items[0], false);
});
test('100 次并发同单只建一张销售单与一份预占；密钥轮换不改变身份', async () => {
  const source = order('CONCURRENT'), requests = Array.from({ length: 100 }, () => create(source));
  const results = await Promise.all(requests); assert.ok(results.every(r => [200, 201].includes(r.status)), JSON.stringify(results.find(r => r.status > 201)));
  assert.equal(results.filter(r => r.status === 201).length, 1); assert.equal(new Set(results.map(r => r.data.data.saleId)).size, 1);
  const rotated = await h.ok('POST', `/api/integrations/apps/${f.app.id}/keys`, {});
  assert.equal((await create(source, rotated)).status, 200);
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM open_reservations').get().n, 1); assert.equal((await inventory()).reserved, 2);
});
test('请求幂等、订单内容冲突、跨店同号与作废后迟到重试', async () => {
  const source = order('IDENTITY'), options = { idem: 'same-request' };
  const first = await create(source, f.key, options); assert.equal(first.status, 201);
  assert.deepEqual((await create(source, f.key, options)).data.data, first.data.data);
  assert.equal((await create({ ...source, paidAt: '2026-11-30T11:00:00+08:00' }, f.key, options)).status, 409);
  assert.equal((await create({ ...source, receiver: { ...receiver, address: '不同地址' } })).status, 409);
  const shop = await h.ok('POST', '/api/ecommerce/shops', { name: '第二店', platform: 'crmeb', externalShopId: 'second', customerId: f.customer.id, warehouseId: f.warehouse.id });
  await h.ok('PUT', `/api/integrations/apps/${f.app.id}`, { shopIds: [f.shop.id, shop.id] });
  assert.equal((await create({ ...source, shopId: shop.id })).status, 201);
  await h.ok('POST', `/api/orders/sales/${first.data.data.saleId}/cancel`, {});
  assert.equal((await create(source)).data.code, 'ORDER_FROZEN'); assert.equal((await inventory()).reserved, 2);
});
test('多行同商品、箱到个换算及金额分计算，不重复计算运费优惠', async () => {
  await h.ok('PUT', '/api/ecommerce/sku-mappings', { shopId: f.shop.id, externalSkuId: 'SPEC', productId: f.product.id, unit: '箱' });
  const source = order('UNITS', { items: [{ lineId: 'box', externalSkuId: 'SPEC', qty: 2, unitPriceCents: 1000, lineDiscountCents: 100 }, { lineId: 'single', merchantSku: f.product.sku, qty: 1, unitPriceCents: 500 }], discountCents: 100, shippingFeeCents: 300, paidAmountCents: 2600 });
  const r = await create(source); assert.equal(r.status, 201, JSON.stringify(r));
  assert.equal((await inventory()).reserved, 7); assert.equal(r.data.data.paidAmountCents, 2600);
});
test('金额不符、重复明细、数字订单号、特殊商品和超范围数据不产生副作用', async () => {
  for (const source of [order(123456), order('bad-money', { paidAmountCents: 1 }), order('bad-lines', { items: [order().items[0], order().items[0]], paidAmountCents: 4000 }), order('bad-time', { paidAt: 'yesterday' })]) {
    assert.equal((await create(source)).status, 422);
  }
  const serial = await h.ok('POST', '/api/products', { name: '序列号商品', unit: '个', serial: true });
  await h.ok('PUT', `/api/integrations/apps/${f.app.id}`, { productIds: ['*'] });
  assert.equal((await create(order('SERIAL', { items: [{ lineId: 's', merchantSku: serial.sku, qty: 2, unitPriceCents: 1000 }] }))).data.code, 'UNSUPPORTED_PRODUCT');
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM open_orders').get().n, 0); assert.equal((await inventory()).reserved, 0);
});
test('后段数据库故障使销售、来源、关联、计数器和预占一起回滚', async () => {
  const before = (await h.ok('GET', '/api/backup')).counters;
  sql.exec("CREATE TRIGGER open_test_failure BEFORE INSERT ON ec_sales_links BEGIN SELECT RAISE(ABORT,'private db detail'); END");
  try {
    const r = await create(order('ROLLBACK')); assert.equal(r.status, 500); assert.equal(JSON.stringify(r).includes('private db detail'), false);
    assert.equal((await h.ok('GET', '/api/data')).data.sales.length, 0);
    for (const t of ['ec_orders', 'ec_sales_links', 'open_orders', 'open_reservations', 'open_idempotency']) assert.equal(sql.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n, 0, t);
    assert.deepEqual((await h.ok('GET', '/api/backup')).counters, before);
  } finally { sql.exec('DROP TRIGGER open_test_failure'); }
  assert.equal((await create(order('ROLLBACK'))).status, 201);
});
test('支付事件持久接收、重复事件及不同内容冲突，完成后可查订单状态', async () => {
  const body = event(order('EVENT')), options = { idem: 'evt-request' };
  const a = await open(h, f.key, 'POST', prefix + '/integrations/crmeb/events', body, options); assert.equal(a.status, 202);
  const duplicate = await open(h, f.key, 'POST', prefix + '/integrations/crmeb/events', body); assert.equal(duplicate.data.data.id, a.data.data.id);
  assert.equal((await open(h, f.key, 'POST', prefix + '/integrations/crmeb/events', { ...body, sourceVersion: 2 })).status, 409);
  const done = await waitEvent(a.data.data.id); assert.ok(done.result.saleId);
  assert.equal((await open(h, f.key, 'GET', prefix + `/sales-orders/${done.result.saleId}/status`)).data.data.processingStatus, 'accepted');
});
test('100 次并发支付事件只持久化一条事件；与同步接口汇合为同一销售单', async () => {
  const source = order('CALLBACK-CONCURRENT'), payload = event(source);
  const calls = await Promise.all(Array.from({length:100}, () => open(h, f.key, 'POST', prefix + '/integrations/crmeb/events', payload)));
  assert.ok(calls.every(r => r.status === 202)); assert.equal(new Set(calls.map(r => r.data.data.id)).size, 1);
  const direct = await create(source); assert.ok([200,201].includes(direct.status));
  const done = await waitEvent(calls[0].data.data.id);
  assert.equal(done.result.saleId, direct.data.data.saleId);
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM open_events').get().n, 1);
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM open_orders').get().n, 1); assert.equal((await inventory()).reserved, 2);
});
test('事件无法持久化时返回可重试错误，不能应答 202', async () => {
  sql.exec("CREATE TRIGGER open_event_failure BEFORE INSERT ON open_events BEGIN SELECT RAISE(ABORT,'private event failure'); END");
  try {
    const r = await open(h, f.key, 'POST', prefix + '/integrations/crmeb/events', event(order('EVENT-FAIL')));
    assert.equal(r.status, 500); assert.equal(r.data.retryable, true); assert.equal(JSON.stringify(r).includes('private event failure'), false);
    assert.equal(sql.prepare('SELECT COUNT(*) n FROM open_events').get().n, 0);
  } finally { sql.exec('DROP TRIGGER open_event_failure'); }
});
test('授权范围缩小后，订单和事件的缓存结果也不能泄漏已撤销商品', async () => {
  const source = order('NARROW'), payload = event(source), same = {idem:'narrow-create'};
  const sale = await create(source, f.key, same); assert.equal(sale.status, 201);
  const e = await open(h, f.key, 'POST', prefix + '/integrations/crmeb/events', payload); await waitEvent(e.data.data.id);
  await h.ok('PUT', `/api/integrations/apps/${f.app.id}`, {productIds:[]});
  assert.equal((await create(source, f.key, same)).status, 403);
  assert.equal((await open(h, f.key, 'GET', prefix + '/events/' + e.data.data.id)).status, 403);
  assert.equal((await open(h, f.key, 'POST', prefix + '/integrations/crmeb/events', payload)).status, 403);
});
test('缺货和 SKU 缺失保留异常，修复后重放原事件安全建单', async () => {
  const missing = await accepted(order('UNMAPPED', { items: [{ lineId: 'L1', externalSkuId: 'unknown', qty: 2, unitPriceCents: 1000 }] }));
  assert.equal((await waitEvent(missing.id, 'blocked')).code, 'SKU_UNMAPPED');
  await h.ok('PUT', '/api/ecommerce/sku-mappings', { shopId: f.shop.id, externalSkuId: 'unknown', productId: f.product.id });
  await h.ok('POST', `/api/integrations/events/${missing.id}/replay`, {}); await waitEvent(missing.id);
  const lacking = await accepted(order('LACK', { items: [{ lineId: 'L1', merchantSku: f.product.sku, qty: 600, unitPriceCents: 1000 }], paidAmountCents: 600000 }));
  assert.equal((await waitEvent(lacking.id, 'blocked')).code, 'INSUFFICIENT_STOCK');
  await h.ok('POST', '/api/stock/' + f.product.id, { mode: 'in', qty: 200 });
  await h.ok('POST', `/api/integrations/events/${lacking.id}/replay`, {}); await waitEvent(lacking.id);
  assert.equal((await inventory()).reserved, 602);
});
test('退款先到保存冻结身份，迟到付款不建单；已接单退款释放预占且禁止发货', async () => {
  const source = order('REFUND-FIRST');
  await waitEvent((await accepted(source, { type: 'order.refund', sourceVersion: 2 })).id);
  assert.equal((await waitEvent((await accepted(source)).id, 'blocked')).code, 'ORDER_FROZEN');
  const sale = await create(order('REFUND-AFTER')); assert.equal(sale.status, 201);
  await waitEvent((await accepted(order('REFUND-AFTER'), { type: 'order.refund', sourceVersion: 2 })).id);
  assert.equal((await inventory()).reserved, 0);
  assert.equal((await h.admin('POST', `/api/orders/sales/${sale.data.data.saleId}/ship`, {})).status, 409);
  assert.equal((await inventory()).onHand, 500);
});
test('部分出库、整单出库幂等、出库作废恢复预占，现存量只变一次', async () => {
  const r = await create(order('FULFILL', { items: [{ lineId: 'L1', merchantSku: f.product.sku, qty: 5, unitPriceCents: 1000 }], paidAmountCents: 5000 }));
  const id = r.data.data.saleId;
  const first = await h.ok('POST', `/api/orders/sales/${id}/ship`, { shipKey: 'part-1', items: [{ line: 0, productId: f.product.id, unit: '个', qty: 2 }] });
  assert.equal((await inventory()).onHand, 498); assert.equal((await inventory()).reserved, 3);
  await h.ok('POST', `/api/orders/sales/${id}/ship`, { shipKey: 'part-1', items: [{ line: 0, productId: f.product.id, unit: '个', qty: 2 }] });
  assert.equal((await inventory()).onHand, 498);
  await h.ok('POST', `/api/stockdocs/${first.lastStockDocId}/void`, { reason: '测试撤销' });
  assert.equal((await inventory()).onHand, 500); assert.equal((await inventory()).reserved, 5);
  await h.ok('POST', `/api/orders/sales/${id}/ship`, { shipKey: 'all' });
  assert.equal((await inventory()).onHand, 495); assert.equal((await inventory()).reserved, 0);
});
test('开启出库审核，待审核仍占用，批准时扣现存并核销预占', async () => {
  const r = await create(order('APPROVAL'));
  await h.ok('PUT', '/api/settings', { docApprove: { out: true, in: false } });
  const out = await h.ok('POST', `/api/orders/sales/${r.data.data.saleId}/ship`, {});
  assert.equal(out.lastStockDocStatus, '待审核'); assert.equal((await inventory()).onHand, 500); assert.equal((await inventory()).reserved, 2);
  await h.ok('POST', `/api/stockdocs/${out.lastStockDocId}/approve`, {});
  assert.equal((await inventory()).onHand, 498); assert.equal((await inventory()).reserved, 0);
});
test('其他出库、盘亏、调拨不能使用已预占库存，来源订单不能直接改数量', async () => {
  const r = await create(order('HOLD', { items: [{ lineId: 'L1', merchantSku: f.product.sku, qty: 490, unitPriceCents: 1000 }], paidAmountCents: 490000 }));
  assert.equal((await h.admin('POST', '/api/stock/' + f.product.id, { mode: 'out', qty: 11 })).status, 409);
  assert.equal((await h.admin('POST', '/api/stock/' + f.product.id, { mode: 'check', qty: 0 })).status, 409);
  const other = await h.ok('POST', '/api/warehouses', { name: '分仓' });
  assert.equal((await h.admin('POST', '/api/transfers', { from: f.warehouse.id, to: other.id, date: '2026-11-30', items: [{ productId: f.product.id, qty: 11, unit: '个' }] })).status, 409);
  assert.equal((await h.admin('PUT', `/api/orders/sales/${r.data.data.saleId}`, { partyId: f.customer.id, date: '2026-11-30', items: [{ productId: f.product.id, qty: 1, price: 10 }] })).status, 409);
  assert.equal((await inventory()).onHand, 500); assert.equal((await inventory()).reserved, 490);
});
test('客户按应用外部 ID 幂等关联；不能覆盖其他客户或读取其他应用订单', async () => {
  const body = { externalId: 'member-1', name: '会员客户', phone: '13900000000' };
  const a = await open(h, f.key, 'POST', prefix + '/customers', body); assert.equal(a.status, 201);
  const b = await open(h, f.key, 'POST', prefix + '/customers', { ...body, name: '不能覆盖' }); assert.equal(b.status, 200); assert.equal(b.data.data.name, '会员客户');
  const customers = await open(h, f.key, 'GET', prefix + '/customers?externalId=member-1'); assert.equal(customers.data.data.items.length, 1);
  const own = await create(order('PRIVATE'));
  const other = await fixture(h, {}, 'crmeb');
  assert.equal((await open(h, other.key, 'GET', prefix + '/sales-orders/' + own.data.data.saleId)).status, 404);
});
test('吊销密钥后的未执行事件暂停，轮换后管理员可重新授权重放', async () => {
  const e = await accepted(order('REVOKED'));
  sql.prepare('UPDATE open_events SET next_at=? WHERE id=?').run(Date.now() + 60000, e.id);
  await h.ok('DELETE', `/api/integrations/apps/${f.app.id}/keys/${f.key.keyId}`);
  sql.prepare('UPDATE open_events SET next_at=0 WHERE id=?').run(e.id);
  const rotated = await h.ok('POST', `/api/integrations/apps/${f.app.id}/keys`, {}); f.key = rotated;
  assert.equal((await waitEvent(e.id, 'paused')).code, 'INVALID_CREDENTIAL');
  await h.ok('POST', `/api/integrations/events/${e.id}/replay`, { keyId: rotated.keyId }); await waitEvent(e.id);
});
test('JSON 备份恢复包含身份与预占，恢复不扣库且所有旧密钥停用', async () => {
  const source = order('BACKUP'); const a = await create(source); assert.equal(a.status, 201);
  const saved = await h.ok('GET', '/api/backup');
  assert.equal(saved.data.openApi.open_orders.length, 1); assert.equal(saved.data.openApi.open_reservations[0].remaining, 2);
  await h.ok('POST', '/api/restore', saved);
  assert.equal((await open(h, f.key, 'GET', prefix + '/products')).status, 401);
  await h.ok('PUT', `/api/integrations/apps/${f.app.id}`, { enabled: true });
  f.key = await h.ok('POST', `/api/integrations/apps/${f.app.id}/keys`, {});
  assert.equal((await inventory()).onHand, 500); assert.equal((await inventory()).reserved, 2);
  assert.equal((await create(source)).status, 200);
});
test('进程在持久接收后被强制终止，重启恢复；提交后重投不重复创建', async () => {
  const source = order('CRASH'); const e = await accepted(source);
  sql.prepare("UPDATE open_events SET status='processing',lease_until=? WHERE id=?").run(Date.now() + 1500, e.id);
  const dir = h.dir; sql.close(); await h.close(false, 'SIGKILL');
  h = await start('server', { dir }); sql = new DatabaseSync(path.join(h.dir, 'erp.db')); sql.exec('PRAGMA busy_timeout=5000');
  await waitEvent(e.id);
  const repeated = await create(source); assert.equal(repeated.status, 200); assert.equal((await inventory()).reserved, 2);
  assert.equal(sql.prepare('SELECT COUNT(*) n FROM open_orders').get().n, 1);
});

async function projectMaterialDemand() {
  await h.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'projects', 'production', 'bom', 'sales', 'purchase', 'parties', 'finance'],
  });
  const name = 'pm' + crypto.randomUUID().slice(0, 8);
  const role = await h.ok('POST', '/api/roles', { name, perms: ['project.view', 'project.all', 'project.approve'] });
  await h.ok('POST', '/api/users', { username: name, name, password: 'test-project-123', roleId: role.id });
  const manager = await h.ok('POST', '/api/login', { username: name, password: 'test-project-123' });
  const write = (url, body, token) => h.ok('POST', url, { ...body, idempotencyKey: crypto.randomUUID() }, token);
  const project = await write('/api/projects', { name });
  const path = '/api/projects/' + project.id;
  const submitted = await write(path + '/actions/submit', { version: project.version });
  await write(path + '/actions/approve', { version: submitted.version }, manager.token);
  const finished = await h.ok('POST', '/api/products', { name, unit: '个' });
  await h.ok('PUT', '/api/products/' + finished.id + '/bom', { lines: [{ productId: f.product.id, qty: 1 }] });
  return {
    production: qty => write(path + '/production-orders', { productId: finished.id, qty }),
    reserve: mo => h.admin('POST', path + '/reservations', { productionOrderId: mo.id, idempotencyKey: crypto.randomUUID() }),
    release: id => write(path + '/reservations/' + id + '/release', {}),
    shortage: async () => (await h.ok('GET', path + '/shortages')).find(row => row.productId === f.product.id),
  };
}
function saleForQuantity(qty) {
  return create(order(crypto.randomUUID(), {
    items: [{ lineId: 'L1', merchantSku: f.product.sku, qty, unitPriceCents: 1000 }],
    paidAmountCents: qty * 1000,
  }));
}

test('项目和销售共用预留，分别领用、发货、释放，备份禁止超占', async () => {
  const project = await projectMaterialDemand();
  const mo = await project.production(260);
  const other = await project.production(239);
  const startVersion = (await inventory()).version;
  const held = await project.reserve(mo);
  assert.equal(held.status, 200, JSON.stringify(held));
  assert.ok((await inventory()).version > startVersion);
  assert.equal((await saleForQuantity(239)).status, 409);
  const sale = await saleForQuantity(238);
  assert.equal(sale.status, 201, JSON.stringify(sale));
  assert.equal((await project.reserve(other)).status, 409);
  const balance = await inventory();
  assert.deepEqual([balance.onHand, balance.reserved, balance.available], [500, 498, 0]);
  assert.equal((await project.shortage()).available, 260);
  const backup = await h.ok('GET', '/api/backup');
  const product = backup.data.products.find(p => p.id === f.product.id);
  product.wh[f.warehouse.id] = product.stock = 497;
  assert.equal((await h.admin('POST', '/api/restore', backup)).status, 422);
  assert.equal((await inventory()).reserved, 498);

  await h.ok('POST', '/api/orders/sales/' + sale.data.data.saleId + '/ship', {});
  assert.equal((await inventory()).reserved, 260);
  assert.equal((await project.reserve(other)).status, 409);
  await project.release(held.data[0].id);
  const released = await inventory();
  assert.deepEqual([released.onHand, released.reserved, released.available], [262, 0, 260]);
  assert.ok(released.version > balance.version);
  assert.equal((await project.reserve(other)).status, 200);
  const nextSale = await saleForQuantity(21);
  assert.equal(nextSale.status, 201);
  await h.ok('POST', '/api/production-orders/' + other.id + '/issue', { idempotencyKey: crypto.randomUUID() });
  const issued = await inventory();
  assert.deepEqual([issued.onHand, issued.reserved, issued.available], [23, 21, 0]);
});

test('项目预留和开放 API 并发竞争同一商品仓库，只有一方可取得库存', async () => {
  const project = await projectMaterialDemand();
  const mo = await project.production(350);
  const [held, sale] = await Promise.all([project.reserve(mo), saleForQuantity(350)]);
  assert.deepEqual([held.status, sale.status], held.status === 200 ? [200, 409] : [409, 201]);
  const inv = await inventory();
  assert.deepEqual([inv.onHand, inv.reserved, inv.available], [500, 350, 148]);
});
