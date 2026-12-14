// Release integration: imported Taobao sale -> manufacture -> ship -> shared backup/restore.
import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';

const root = path.resolve(import.meta.dirname, '..');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-production-ecommerce-'));
let server, base, token, logs = '';
async function call(method, url, body) {
  const r = await fetch(base + url, {method, headers:{'Content-Type':'application/json', ...(token ? {Authorization:'Bearer ' + token} : {})}, body:body === undefined ? undefined : JSON.stringify(body)});
  return {status:r.status, body:await r.json()};
}
async function ok(method, url, body) {
  const r = await call(method, url, body); assert.equal(r.status, 200, `${method} ${url}: ${JSON.stringify(r.body)}`); return r.body;
}
const data = async () => (await ok('GET', '/api/data')).data;
const requestKey = () => ({idempotencyKey:crypto.randomUUID()});
before(async () => {
  const listener = net.createServer(); await new Promise((resolve, reject) => {listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve);});
  const port = listener.address().port; await new Promise(resolve => listener.close(resolve)); base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [path.join(root, 'src/server.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio:['ignore','pipe','pipe'], env:{...process.env, XERP_NO_DEMO:'1', XERP_DEMO:'', XERP_STATS_URL:'', XERP_FEEDBACK_URL:'', XERP_CLOUD_URL:'', XERP_REDEEM_URL:'', XERP_ADMIN_PASSWORD:'admin123'}
  });
  server.stdout.on('data', d => {logs += d;}); server.stderr.on('data', d => {logs += d;});
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try {if ((await fetch(base + '/api/ping')).ok) {ready = true; break;}} catch {}
    if (server.exitCode !== null) throw new Error(logs);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  assert.ok(ready, logs);
  token = (await ok('POST', '/api/login', {username:'admin', password:'admin123'})).token;
  await ok('PUT', '/api/settings', {modules:['inventory','products','bom','production','sales','parties','finance']});
});
after(async () => {
  if (server && server.exitCode === null) {server.kill(); await once(server, 'exit');}
  fs.rmSync(dir, {recursive:true, force:true});
});
for (const costMethod of ['avg','fifo']) test(`两个模块共同闭环和备份恢复（${costMethod}）`, async () => {
  await ok('POST', '/api/clear', {password:'admin123'});
  await ok('PUT', '/api/settings', {costMethod, docApprove:{in:false,out:false}});
  const material = await ok('POST', '/api/products', {sku:'MATERIAL', name:'原料', unit:'个', stock:10, cost:1.23});
  const product = await ok('POST', '/api/products', {sku:'FINISHED', name:'淘宝成品', unit:'个', price:50});
  await ok('PUT', `/api/products/${product.id}/bom`, {lines:[{productId:material.id, qty:2}]});
  const customer = await ok('POST', '/api/customers', {name:'淘宝客户'});
  const shop = await ok('POST', '/api/ecommerce/shops', {platform:'taobao', externalShopId:'INTEGRATION', name:'淘宝店', customerId:customer.id, warehouseId:'w1'});
  const batch = await ok('POST', '/api/ecommerce/imports/preview', {shopId:shop.id, fileName:'淘宝.csv', rows:[{
    orderId:'123456789012345678', lineId:'line-1', afterSale:'无售后', status:'待发货', paidAt:'2026-01-02 10:00:00', merchantSku:'FINISHED', qty:2,
    price:'50.00', lineDiscount:'0', discount:'0', shippingFee:'0', paidAmount:'100.00', receiverName:'收货人', receiverPhone:'13800000000',
    province:'浙江省', city:'杭州市', district:'西湖区', address:'测试路1号'
  }]});
  assert.equal(batch.counts.ready, 1);
  assert.equal((await ok('POST', `/api/ecommerce/imports/${batch.id}/commit`, {confirmedCurrency:batch.currency})).created, 1);
  let d = await data(); const sale = d.sales[0];
  assert.equal(sale.status, '待发货'); assert.equal(d.stockDocs.length, 0);
  const createBody = {productId:product.id, qty:2, ...requestKey()};
  let order = await ok('POST', '/api/production-orders', createBody);
  order = await ok('POST', `/api/production-orders/${order.id}/issue`, requestKey());
  order = await ok('POST', `/api/production-orders/${order.id}/complete`, {laborCents:7, ...requestKey()});
  assert.equal(order.costs.finishedCents, 499); assert.equal(order.costs.wipCents, 0);
  await ok('POST', `/api/orders/sales/${sale.id}/ship`, {});
  d = await data();
  assert.equal(d.products.find(p => p.id === material.id).stock, 6);
  assert.equal(d.products.find(p => p.id === product.id).stock, 0);
  assert.equal(d.stockDocs.filter(doc => doc.productionOrderId === order.id).length, 2);
  assert.equal(d.stockDocs.filter(doc => doc.srcOrderId === sale.id).length, 1);
  const backup = await ok('GET', '/api/backup');
  assert.ok(backup.data.productionOrders.some(o => o.id === order.id)); assert.ok(backup.data.productionRequests.length);
  assert.ok(backup.data.ecommerce);
  await ok('POST', '/api/restore', backup);
  const restored = await data();
  assert.deepEqual(restored.products, d.products); assert.deepEqual(restored.stockDocs, d.stockDocs);
  assert.deepEqual(restored.productionOrders, d.productionOrders);
  assert.equal((await ok('GET', '/api/ecommerce/orders?shopId=' + shop.id)).orders.length, 1);
  assert.equal((await ok('POST', '/api/production-orders', createBody)).id, order.id);
  assert.equal((await ok('POST', `/api/ecommerce/imports/${batch.id}/commit`, {confirmedCurrency:batch.currency})).created, 1);
  assert.equal((await data()).sales.length, 1);
});
