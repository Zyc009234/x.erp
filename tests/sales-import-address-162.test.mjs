import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { start } from './helpers/open-api.mjs';

const url = '/api/orders/sales/import';
const address = '广东省深圳市南山区科技园南区100号';
const other = address.replace('100号', '101号');
const row = { customer: '导入客户', receiver: '收件甲', phone: '13800000001', address, code: 'SKU-A', qty: 1 };
async function setup(t, env = {}) {
  const h = await start('server', { env });
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'parties', 'shipping', 'finance'] });
  for (const sku of ['SKU-A', 'SKU-B']) {
    await h.ok('POST', '/api/products', { sku, name: sku, unit: '个', price: 20, weight: 1 });
  }
  h.importRows = (...rows) => h.ok('POST', url, { rows });
  h.read = async () => (await h.ok('GET', '/api/data')).data;
  return h;
}

test('#162 自动分组保留详细地址，同城不同门牌分单，同址合单且商品不串', async t => {
  const h = await setup(t);
  const result = await h.importRows(row, { ...row, address: other, code: 'SKU-B', qty: 3 }, { ...row, address: '  ' + address + ' ', qty: 2 });
  assert.equal(result.count, 2);
  const { customers, sales, products } = await h.read();
  const customer = customers.find(c => c.name === row.customer);
  assert.equal(customer.address, address);
  assert.equal(customer.phone, row.phone);
  const lines = addr => sales.find(s => s.customerId === customer.id && s.address === addr).items
    .map(i => [products.find(p => p.id === i.productId).sku, i.qty]);
  assert.deepEqual(lines(address), [['SKU-A', 1], ['SKU-A', 2]]);
  assert.deepEqual(lines(other), [['SKU-B', 3]]);
  assert.deepEqual(sales.find(s => s.address === other).receiver, { name: row.receiver, phone: row.phone });
});

test('#162 指定分组号时同号异址提示并整批回滚，同址按号分组，旧单和旧客户不回写', async t => {
  const h = await setup(t);
  const a = { ...row, orderNo: 'EXT-1' };
  const conflict = await h.admin('POST', url, { rows: [a, { ...a, address: other }] });
  assert.equal(conflict.status, 400);
  assert.match(JSON.stringify(conflict.data), /第 2 行.*地址.*请.*分组号/);
  const before = await h.read();
  assert.equal(before.customers.some(c => c.name === row.customer), false);
  assert.equal(before.sales.length, 0);
  const { count } = await h.importRows(a, { ...a, code: 'SKU-B' }, { ...a, orderNo: 'EXT-2' });
  assert.equal(count, 2);
  await h.importRows({ ...row, address: other });
  assert.equal((await h.admin('POST', url, { rows: [{ ...a, address: other }] })).status, 409);
  const { sales, customers } = await h.read();
  assert.equal(sales.length, 3);
  const original = sales.find(s => s.importOrderNo === a.orderNo);
  assert.equal(original.address, address);
  assert.equal(original.items.length, 2);
  assert.equal(customers.find(c => c.id === original.customerId).address, address);
  assert.equal(sales.find(s => s.address === other).customerId, original.customerId);
});

test('#162 空地址、省市、内嵌联系信息及内部空格标点原样保留，不从地址猜电话或姓名', async t => {
  const h = await setup(t);
  const variants = ['', '广东省深圳市', address, address + ' A栋，2室', address + 'A栋，2室', address + 'A栋,2室'];
  const embedded = address + ' 收件乙 13800000002';
  await h.importRows(...variants.map(address => ({ ...row, address })),
    { code: row.code, qty: 1, customer: '内嵌', address: embedded });
  const { sales, customers } = await h.read();
  assert.deepEqual(sales.map(s => s.address).sort(), [...variants, embedded].sort());
  assert.equal(customers.find(c => c.name === row.customer).address, '');
  assert.equal(sales.find(s => s.address === embedded).receiver, undefined);
  assert.equal(customers.find(c => c.name === '内嵌').phone, '');
  await h.importRows({ ...row, customer: '已有地址' });
  await h.importRows({ ...row, customer: '已有地址', address: '   ' });
  const d = await h.read(), c = d.customers.find(c => c.name === '已有地址');
  assert.equal(c.address, address);
  assert.deepEqual(d.sales.filter(s => s.customerId === c.id).map(s => s.address).sort(), ['', address]);
});

test('#162 地址 200 字符完整落库，201 及超过原截断点时给行号和处理指引', async t => {
  const h = await setup(t);
  const exact = address.padEnd(200, '甲');
  for (const n of [201, 261]) {
    const bad = await h.admin('POST', url, { rows: [row, { ...row, address: exact.padEnd(n, '乙') }] });
    assert.equal(bad.status, 400);
    assert.match(JSON.stringify(bad.data), /第 2 行.*地址.*200.*请/);
  }
  await h.importRows({ ...row, address: exact });
  const d = await h.read();
  assert.equal(d.sales.length, 1);
  assert.equal(d.sales[0].address, exact);
  assert.equal(d.customers.find(c => c.name === row.customer).address, exact);
});

test('#162 导入销售单直接下电子面单，逐单核对快递鸟请求和运单地址，无需再传地址', async t => {
  const receivers = [];
  const kdn = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    receivers.push(JSON.parse(new URLSearchParams(body).get('RequestData')).Receiver);
    res.end(JSON.stringify({ Success: true, Order: { LogisticCode: 'ZTO1000' + receivers.length }, PrintTemplate: '<div>测试面单</div>' }));
  });
  await new Promise(resolve => kdn.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => kdn.close(resolve)));
  const h = await setup(t, { XERP_KDN_BASE: 'http://127.0.0.1:' + kdn.address().port });
  await h.ok('PUT', '/api/settings/kdn', { ebid: '123456', key: 'test-key',
    sender: { name: '发件人', mobile: '13800000002', province: '浙江省', city: '杭州市', area: '西湖区', address: '文三路100号' } });
  const carrier = await h.ok('POST', '/api/carriers', { name: '中通测试', code: 'ZTO', enabled: true, step: 1,
    zones: [{ name: '全国', provinces: [], bands: [{ upTo: 1, fee: 8 }], extra: 0, min: 0 }] });
  const { orders } = await h.importRows(row, { ...row, address: other });
  const result = await h.ok('POST', '/api/ship/eorder/batch', {
    carrierId: carrier.id, srcType: 'sales', srcIds: orders.map(o => o.id), weight: 1 });
  assert.equal(result.okCount, 2, JSON.stringify(result));
  assert.deepEqual(receivers.map(r => r.ProvinceName + r.CityName + r.ExpAreaName + r.Address).sort(), [address, other]);
  assert.ok(receivers.every(r => r.Name === row.receiver && r.Mobile === row.phone));
  assert.deepEqual((await h.read()).shipments.map(s => s.address).sort(), [address, other]);
});
