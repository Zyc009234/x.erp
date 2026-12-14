// node --test tests/ecommerce.test.mjs — 真实 HTTP + 临时 SQLite，无第三方依赖。
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const root = path.resolve(import.meta.dirname, '..'), dir = mkdtempSync(path.join(tmpdir(), 'xerp-ecommerce-'));
let server, base, token, sql, shop, customer, product, warehouse;
const require = createRequire(import.meta.url);
async function call(method, url, body, auth = token) {
  const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(auth ? { Authorization: 'Bearer ' + auth } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, data: await r.json() };
}
async function ok(method, url, body, auth = token) {
  const r = await call(method, url, body, auth); assert.equal(r.status, 200, `${method} ${url}: ${JSON.stringify(r.data)}`); return r.data;
}
async function bad(method, url, body, status = 400, auth = token) {
  const r = await call(method, url, body, auth); assert.equal(r.status, status, JSON.stringify(r)); return r.data;
}
const data = async () => (await ok('GET', '/api/data')).data;
const preview = rows => ok('POST', '/api/ecommerce/imports/preview', { shopId: shop.id, fileName: '淘宝.xlsx', rows });
const commit = b => ok('POST', `/api/ecommerce/imports/${b.id}/commit`, {confirmedCurrency:'CNY'});
const count = t => sql.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n;
function row(orderId = '123456789012345678', extra = {}) {
  return { orderId, lineId: orderId + '-1', status: '待发货', afterSale:'无售后', paidAt: '2026-01-02 10:00:00', merchantSku: 'EC-A', qty: 2, price: '50.00',
    lineDiscount: '10', discount: '5', shippingFee: '8', paidAmount: '93', receiverName: '张三', receiverPhone: '13800000000',
    province: '浙江省', city: '杭州市', district: '西湖区', address: '示例路1号', buyerRemark: '请工作日送达', ...extra };
}
before(async () => {
  const listener = net.createServer(); await new Promise(r => listener.listen(0, '127.0.0.1', r));
  const port = listener.address().port; await new Promise(r => listener.close(r)); base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [path.join(root, 'src/server.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_DEMO: '', XERP_STATS_URL: '', XERP_ADMIN_PASSWORD: 'admin123' }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = ''; server.stdout.on('data', d => { logs += d; }); server.stderr.on('data', d => { logs += d; });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/api/ping')).ok) break; } catch {}
    if (i === 99) throw new Error(logs); await new Promise(r => setTimeout(r, 50));
  }
  token = (await ok('POST', '/api/login', { username: 'admin', password: 'admin123' }, null)).token;
  sql = new DatabaseSync(path.join(dir, 'erp.db')); sql.exec('PRAGMA busy_timeout=5000');
  await ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports', 'shipping'] });
});
beforeEach(async () => {
  await ok('POST', '/api/clear', { password: 'admin123' });
  await ok('PUT', '/api/settings', { docApprove: { in: false, out: false } });
  customer = await ok('POST', '/api/customers', { name: '淘宝店客户', phone: '13900000000' });
  product = await ok('POST', '/api/products', { sku: 'EC-A', name: '商品A', spec: '蓝色', unit: '个', price: 99, units: [{ name: '箱', rate: 3 }] });
  warehouse = (await data()).warehouses[0];
  shop = await ok('POST', '/api/ecommerce/shops', { platform: 'taobao', externalShopId: 'TAOBAO-001', name: '淘宝测试店', customerId: customer.id, warehouseId: warehouse.id });
});
after(async () => {
  sql?.close();
  if (server && server.exitCode == null) { const done = new Promise(r => server.once('exit', r)); server.kill(); await done; }
  rmSync(dir, { recursive: true, force: true });
});

test('真实建表、店铺唯一约束和接口权限', async () => {
  for (const name of ['ec_shops', 'ec_sku_mappings', 'ec_import_batches', 'ec_orders', 'ec_sales_links']) assert.ok(sql.prepare('SELECT 1 FROM sqlite_master WHERE type=? AND name=?').get('table', name));
  assert.equal((await ok('GET', '/api/ecommerce/shops')).length, 1);
  await bad('POST', '/api/ecommerce/shops', { externalShopId: 'TAOBAO-001', name: '重复店', customerId: customer.id }, 409);
  await bad('POST', '/api/ecommerce/shops', { platform: 'unsupported', externalShopId: '1', name: '未知平台', customerId: customer.id });
  await bad('GET', '/api/ecommerce/shops', undefined, 401, null);
  await ok('POST', '/api/users', { username: 'ec_warehouse', name: '仓管', roleId: 'r_wh', password: 'test123456' });
  const clerk = (await ok('POST', '/api/login', { username: 'ec_warehouse', password: 'test123456' }, null)).token;
  await bad('POST', '/api/ecommerce/imports/preview', { shopId: shop.id, rows: [row()] }, 403, clerk);
  assert.throws(() => sql.prepare('INSERT INTO ec_shops SELECT ?,platform,external_shop_id,name,customer_id,warehouse_id,enabled,version,created_at,updated_at FROM ec_shops WHERE id=?').run('duplicate', shop.id), /UNIQUE/);
});

test('销售业务员不能读取或改写其他客户的店铺，也不能提交别人的预览', async () => {
  const owner = await ok('POST', '/api/users', { username: 'ec_owner', name: '店铺负责人', roleId: 'r_sales', password: 'test123456' });
  const outsider = await ok('POST', '/api/users', { username: 'ec_outsider', name: '其他销售', roleId: 'r_sales', password: 'test123456' });
  const ownToken = (await ok('POST', '/api/login', { username: 'ec_owner', password: 'test123456' }, null)).token;
  const otherToken = (await ok('POST', '/api/login', { username: 'ec_outsider', password: 'test123456' }, null)).token;
  assert.ok(owner.id && outsider.id);
  await ok('PUT', `/api/customers/${customer.id}`, { name: '淘宝店客户', ownerId: owner.id });
  assert.equal((await ok('GET', '/api/ecommerce/shops', undefined, otherToken)).length, 0);
  await bad('GET', '/api/ecommerce/sku-mappings?shopId=' + shop.id, undefined, 403, otherToken);
  await bad('GET', '/api/ecommerce/orders?shopId=' + shop.id, undefined, 403, otherToken);
  await bad('POST', '/api/ecommerce/shops', { id: shop.id, name: '越权修改' }, 403, otherToken);
  await bad('POST', '/api/ecommerce/imports/preview', { shopId: shop.id, rows: [row()] }, 403, otherToken);
  const b = await preview([row()]);
  await bad('GET', '/api/ecommerce/imports/' + b.id, undefined, 403, ownToken);
  await bad('POST', `/api/ecommerce/imports/${b.id}/commit`, {confirmedCurrency:'CNY'}, 403, ownToken);
  const own = await ok('POST', '/api/ecommerce/imports/preview', { shopId: shop.id, rows: [row()] }, ownToken);
  assert.equal((await ok('POST', `/api/ecommerce/imports/${own.id}/commit`, {confirmedCurrency:'CNY'}, ownToken)).created, 1);
});

test('预览不创建销售与库存；多商品与重复行合并，订单级金额只计一次', async () => {
  const b = await preview([row(), row('123456789012345678', { lineId: 'line-B', qty: 1, price: '20', lineDiscount: 0, paidAmount: 113 }), row()]);
  assert.equal(b.counts.conflict, 1, '重复订单头金额不一致必须冲突');
  const lines = [row('multi', { paidAmount: '113' }), row('multi', { lineId: 'line-B', qty: 1, price: 20, lineDiscount: 0, paidAmount: '113' })];
  const good = await preview([...lines, lines[0]]);
  assert.equal(good.counts.ready, 1); assert.equal(good.orders[0].lines.length, 2); assert.equal(good.orders[0].totalCents, 11300);
  assert.equal((await data()).sales.length, 0); assert.equal(count('ec_orders'), 0); assert.equal((await data()).stockLogs.length, 0);
  const result = await commit(good); assert.equal(result.created, 1);
  const d = await data(), sale = d.sales[0];
  assert.equal(sale.status, '待发货'); assert.equal(sale.shippingFee, 8); assert.equal(sale.discount, 5); assert.equal(sale.items.length, 2);
  assert.equal(sale.received, 0); assert.equal(d.finance.length, 0); assert.equal(d.products[0].stock, 0); assert.equal(d.stockDocs.length, 0); assert.equal(d.stockLogs.length, 0);
  assert.deepEqual(sale.receiver, { name: '张三', phone: '13800000000', province: '浙江省', city: '杭州市', district: '西湖区', address: '示例路1号' });
  assert.equal(sale.items[1].externalLineId, 'multi-1');
  assert.equal(count('ec_orders'), 1); assert.equal(count('ec_sales_links'), 1);
  assert.equal(JSON.parse(sql.prepare('SELECT line_allocations FROM ec_sales_links').get().line_allocations).length, 2);
});

test('重复提交、重复文件、两个预览并发提交、作废及删除后均不重复开单', async () => {
  const a = await preview([row()]), b = await preview([row()]);
  const r = await commit(a); assert.equal(r.created, 1); assert.deepEqual(await commit(a), r);
  assert.equal((await commit(b)).skipped, 1);
  assert.equal((await preview([row()])).counts.existing, 1);
  const sale = (await data()).sales[0]; assert.ok(sale.checkoutId.length <= 64);
  await ok('POST', `/api/orders/sales/${sale.id}/cancel`, {});
  assert.equal((await commit(await preview([row()]))).skipped, 1);
  await ok('DELETE', `/api/orders/sales/${sale.id}`);
  assert.equal((await commit(await preview([row()]))).skipped, 1);
  assert.equal((await data()).sales.length, 0); assert.equal(count('ec_orders'), 1);
});

test('跨店同号可导入；已存在但金额或收货地址不同为冲突，整批不创建', async () => {
  await commit(await preview([row()]));
  const conflict = await preview([row('NEW'), row('123456789012345678', { address: '另一地址' })]);
  assert.equal(conflict.counts.conflict, 1); await bad('POST', `/api/ecommerce/imports/${conflict.id}/commit`, {confirmedCurrency:'CNY'});
  assert.equal((await data()).sales.length, 1);
  const second = await ok('POST', '/api/ecommerce/shops', { externalShopId: 'TAOBAO-002', name: '第二店', customerId: customer.id });
  const b = await ok('POST', '/api/ecommerce/imports/preview', { shopId: second.id, rows: [row()] });
  assert.equal((await commit(b)).created, 1); assert.equal((await data()).sales.length, 2);
});

test('待匹配、映射维护、换算与预览过期保护', async () => {
  const source = row('MAP', { merchantSku: '店铺编码', externalSkuId: 'sku-long', unit: '箱', qty: 1, price: '11.11', lineDiscount: 0, discount: 0, shippingFee: '0.01', paidAmount: '11.12' });
  let b = await preview([source]); assert.equal(b.counts.unmatched, 1);
  await bad('POST', `/api/ecommerce/imports/${b.id}/commit`, {confirmedCurrency:'CNY'});
  const m = await ok('PUT', '/api/ecommerce/sku-mappings', { shopId: shop.id, externalSkuId: source.externalSkuId, merchantSku: source.merchantSku, productId: product.id, unit: '箱' });
  assert.equal(m.rate, 3);
  await bad('POST', `/api/ecommerce/imports/${b.id}/commit`, {confirmedCurrency:'CNY'}, 400, token);
  b = await preview([source]); assert.equal(b.counts.ready, 1);
  await ok('PUT', '/api/ecommerce/sku-mappings', { shopId: shop.id, externalSkuId: source.externalSkuId, version:m.version, productId: product.id, unit: '箱' });
  await bad('POST', `/api/ecommerce/imports/${b.id}/commit`, {confirmedCurrency:'CNY'});
  assert.equal((await data()).sales.length, 0);
  const result = await commit(await preview([source])); assert.equal(result.created, 1);
  const sale = (await data()).sales[0]; assert.equal(sale.items[0].qty, 3); assert.equal(sale.items[0].uqty, 1);
  assert.equal(Math.round(sale.items[0].qty * sale.items[0].price * 100), 1111);
  assert.equal((await ok('GET', '/api/ecommerce/sku-mappings?shopId=' + shop.id)).length, 1);
});

test('全部订单先校验：缺失单价、明细冲突、退款、已发货、长号精度和缺失明细都阻止整批', async () => {
  const cases = [
    [row('bad', { price: '' })], [row('bad'), row('bad', { qty: 3 })], [row('bad', { afterSale: '退款中' })],
    [row('bad', { status: '卖家已发货，等待买家确认' })], [row(123456789012345678)], [row('bad', { lineId: '' })],
    [row('bad', { paidAmount: '193' })], [row('bad', { price: '-1' })], [row('bad', { paidAt: '2026-02-30' })],
    [row('1.2345678901234568E+17')], [row('bad', { paidAt: '2026-01-02 24:00:00' })]
  ];
  for (const rows of cases) {
    const b = await preview([row('GOOD'), ...rows]); assert.equal(b.canCommit, false, JSON.stringify(rows));
    await bad('POST', `/api/ecommerce/imports/${b.id}/commit`, {confirmedCurrency:'CNY'});
  }
  assert.equal((await data()).sales.length, 0); assert.equal(count('ec_orders'), 0); assert.equal(count('ec_sales_links'), 0);
});

test('Excel 数值小数金额按分计算，不会误报长号精度；非法行不能被同名订单键覆盖', async () => {
  const r = row('DECIMAL', { qty: 3, price: 0.1, lineDiscount: 0.01, discount: 0.02, shippingFee: 0.03, paidAmount: 0.3 });
  const b = await preview([r]); assert.equal(b.counts.ready, 1); assert.equal(b.orders[0].totalCents, 30);
  await commit(b);
  const sale = (await data()).sales[0]; assert.equal(sale.shippingFee, 0.03); assert.equal(sale.discount, 0.02);
  const invalid = await preview([{ price: 'bad' }, row('invalid:0')]);
  assert.equal(invalid.orders.length, 2); assert.equal(invalid.canCommit, false);
});

test('事务中后段写入失败时，销售、来源表、计数器、关联和批次结果一起回滚', async () => {
  const b = await preview([row('ROLLBACK-1'), row('ROLLBACK-2')]);
  sql.exec(`CREATE TRIGGER ec_fail_link BEFORE INSERT ON ec_sales_links
    WHEN (SELECT external_order_id FROM ec_orders WHERE id=NEW.order_id)='ROLLBACK-2'
    BEGIN SELECT RAISE(ABORT,'test late failure'); END;`);
  try { await bad('POST', `/api/ecommerce/imports/${b.id}/commit`, {confirmedCurrency:'CNY'}, 500); }
  finally { sql.exec('DROP TRIGGER ec_fail_link'); }
  assert.equal((await data()).sales.length, 0); assert.equal(count('ec_orders'), 0); assert.equal(count('ec_sales_links'), 0);
  assert.equal((await ok('GET', '/api/ecommerce/imports/' + b.id)).status, 'preview');
  const result = await commit(b); assert.equal(result.created, 2);
  assert.ok(result.orders[0].saleNo.endsWith('001'), '失败事务不应消耗单号');
});

test('正常发货与出库审核扣库存一次；运费进入收款上限并在编辑后保留', async () => {
  await ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: product.id, qty: 10, price: 1 }] });
  const result = await commit(await preview([row()])), saleId = result.orders[0].saleId;
  assert.equal((await data()).products[0].stock, 10);
  await ok('PUT', '/api/settings', { docApprove: { in: false, out: true } });
  const sent = await ok('POST', `/api/orders/sales/${saleId}/ship`, { wh: warehouse.id, shipKey: 'ec-shipment-1' });
  assert.equal(sent.lastStockDocStatus, '待审核'); assert.equal((await data()).products[0].stock, 10);
  const repeat = await ok('POST', `/api/orders/sales/${saleId}/ship`, { wh: warehouse.id, shipKey: 'ec-shipment-1' });
  assert.equal(repeat.lastStockDocId, sent.lastStockDocId);
  await ok('POST', `/api/stockdocs/${sent.lastStockDocId}/approve`, {});
  assert.equal((await data()).products[0].stock, 8);
  await ok('POST', `/api/orders/sales/${saleId}/ship`, { wh: warehouse.id, shipKey: 'ec-shipment-1' });
  assert.equal((await data()).products[0].stock, 8);
  const acct = (await data()).accounts[0];
  await ok('POST', `/api/orders/sales/${saleId}/pay`, { amount: 93, account: acct.id, payKey: 'ec-manual-receipt' });
  await bad('POST', `/api/orders/sales/${saleId}/pay`, { amount: 0.01, account: acct.id });
  await ok('PUT', `/api/orders/sales/${saleId}`, { partyId: customer.id, date: '2026-01-02', items: [{ productId: product.id, qty: 2, price: 50, lineDiscount: 10 }], discount: 5, remark: '改备注', address: '新地址' });
  const sale = (await data()).sales[0]; assert.equal(sale.shippingFee, 8); assert.equal(sale.receiver.name, '张三'); assert.equal(sale.received, 93);
});

test('店铺默认仓库用于正常发货，出库单继承订单收货信息；引用档案不能被误删', async () => {
  const wh = await ok('POST', '/api/warehouses', { code: 'EC-W2', name: '电商仓' });
  await ok('POST', '/api/ecommerce/shops', { id: shop.id, version:shop.version, warehouseId: wh.id });
  await bad('DELETE', '/api/customers/' + customer.id);
  await bad('DELETE', '/api/warehouses/' + wh.id);
  await ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', wh: wh.id, items: [{ productId: product.id, qty: 10, price: 1 }] });
  const result = await commit(await preview([row()])), saleId = result.orders[0].saleId;
  const sent = await ok('POST', `/api/orders/sales/${saleId}/ship`, { shipKey: 'warehouse-default' });
  const d = await data(), out = d.stockDocs.find(x => x.id === sent.lastStockDocId);
  assert.equal(out.wh, wh.id); assert.equal(out.receiver.phone, '13800000000'); assert.ok(out.address.includes('示例路1号'));
  assert.equal(d.products[0].wh[wh.id], 8); assert.equal(d.products[0].wh[warehouse.id] || 0, 0);
});

test('五表完整备份/恢复/清空；重复约束与身份恢复，不重放库存；旧备份兼容', async () => {
  await ok('PUT', '/api/ecommerce/sku-mappings', { shopId: shop.id, merchantSku: 'EC-A', productId: product.id });
  await commit(await preview([row()]));
  const backup = await ok('GET', '/api/backup');
  for (const table of ['ec_shops', 'ec_sku_mappings', 'ec_import_batches', 'ec_orders', 'ec_sales_links']) assert.equal(backup.data.ecommerce[table].length, 1);
  await ok('POST', '/api/clear', { password: 'admin123' });
  for (const table of Object.keys(backup.data.ecommerce)) assert.equal(count(table), 0);
  await ok('POST', '/api/restore', backup);
  assert.equal((await preview([row()])).counts.existing, 1); assert.equal((await data()).products[0].stock, 0);
  assert.equal((await commit(await preview([row()]))).skipped, 1);
  const invalid = structuredClone(backup); invalid.data.ecommerce.ec_shops.push({ ...invalid.data.ecommerce.ec_shops[0], id: 'duplicate-shop' });
  await bad('POST', '/api/restore', invalid);
  assert.equal(count('ec_shops'), 1); assert.equal((await data()).sales.length, 1);
  const legacy = structuredClone(backup); delete legacy.data.ecommerce;
  await ok('POST', '/api/restore', legacy);
  for (const table of Object.keys(backup.data.ecommerce)) assert.equal(count(table), 0);
  shop = await ok('POST', '/api/ecommerce/shops', { externalShopId: 'TAOBAO-001', name: '恢复店', customerId: customer.id });
  assert.equal((await preview([row()])).counts.existing, 1, '仅有销售单 checkoutId 的旧备份仍防重复开单');
});

test('已删除销售单的外部身份可备份恢复，恢复后仍不重新开单', async () => {
  const r = await commit(await preview([row()]));
  await ok('POST', `/api/orders/sales/${r.orders[0].saleId}/cancel`, {});
  await ok('DELETE', '/api/orders/sales/' + r.orders[0].saleId);
  const b = await ok('GET', '/api/backup');
  await ok('POST', '/api/clear', { password: 'admin123' }); await ok('POST', '/api/restore', b);
  assert.equal(count('ec_orders'), 1); assert.equal(count('ec_sales_links'), 1);
  assert.equal((await commit(await preview([row()]))).skipped, 1); assert.equal((await data()).sales.length, 0);
});

test('淘宝列名转换、真实 xlsx/CSV 解析和打印金额口径', async () => {
  const html = readFileSync(path.join(root, 'src/index.html'), 'utf8'), X = require('../src/vendor/xlsx.full.min.js');
  for (const m of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)) new vm.Script(m[1]);
  const context = vm.createContext({ today: () => '2026-01-02', sum: (a, f) => a.reduce((n, x) => n + f(x), 0) });
  const section = html.slice(html.indexOf('function ecommerceSheetToRows'), html.indexOf('let ecommerceImportRequest'));
  vm.runInContext(section, context);
  const rows = context.ecommerceTemplateRows(), ws = X.utils.aoa_to_sheet(rows), wb = X.utils.book_new();
  X.utils.book_append_sheet(wb, ws, '订单');
  const read = X.read(X.write(wb, { type: 'buffer', bookType: 'xlsx' }), { cellDates: true });
  const parsed = context.ecommerceSheetToRows(X.utils.sheet_to_json(read.Sheets['订单'], { header: 1, raw: true, defval: '' }));
  assert.equal(parsed[0]['外部订单号'], '123456789012345678'); assert.equal(parsed[0]['手机号'], '13800000000');
  const aliasRow = { 主订单编号: 'TB-ALIAS', 子订单编号: 'LINE-1', 交易状态: '买家已付款，等待卖家发货', 退款状态:'无退款', 付款时间: '2026-01-02 10:00:00',
    商家编码: 'EC-A', 宝贝标题: '商品A', 商品属性: '蓝色', 购买数量: 2, 宝贝单价: '50', 明细优惠金额: 10,
    订单优惠金额: 5, 买家应付邮费: 8, 买家实际支付金额: 93, 收货人姓名: '李四', 联系手机: '13700000000', 收货地址: '浙江省杭州市示例路' };
  const result = await commit(await preview([aliasRow])); assert.equal(result.created, 1);
  const csvCode = html.slice(html.indexOf('function parseCSV('), html.indexOf('async function readSheet(')); vm.runInContext(csvCode, context);
  assert.equal(context.parseCSV('订单号,买家备注\r\n123,"备注,含逗号"\r\n')[1][1], '备注,含逗号');
  vm.runInContext(html.slice(html.indexOf('const itemsTotal ='), html.indexOf('const orderCost =')), context);
  assert.equal(vm.runInContext('orderTotal({items:[{qty:2,price:50,lineDiscount:10}],discount:5,shippingFee:8})', context), 93);
  assert.ok(html.includes('d.shippingFee.toFixed(2)'), '普通打印和小票应显示运费');
});
