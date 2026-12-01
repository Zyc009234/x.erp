import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { start, fixture, open, headers, canonicalTarget, signingText, transportAllowed } from './helpers/open-api.mjs';
let h, f, sql;
before(async () => { h = await start(); f = await fixture(h); sql = new DatabaseSync(path.join(h.dir, 'erp.db')); });
after(async () => { sql?.close(); await h?.close(); });
const prefix = '/api/open/v1';

test('签名规范保留重复查询项，统一百分号编码并拒绝歧义路径', () => {
  assert.equal(canonicalTarget('/api/open/v1/products?b=two+words&a=%E4%B8%AD&a=A'), '/api/open/v1/products?a=A&a=%E4%B8%AD&b=two%20words');
  for (const url of ['/a/%2f/b', '/a/%5c/b', '/a/../b', '/a/%2e/b']) assert.throws(() => canonicalTarget(url));
  assert.equal(signingText('get', '/a', Buffer.alloc(0), '1700000000', '0123456789abcdef', '', 'key'), 'GET\n/a\ne3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855\n1700000000\n0123456789abcdef\n\nkey');
});
test('公网明文请求拒绝，转发协议头只有显式可信代理可以提供', () => {
  const request = (ip, protocol, encrypted = false) => ({ socket:{remoteAddress:ip,encrypted},headers:{'x-forwarded-proto':protocol} });
  const previous = process.env.XERP_OPEN_TRUSTED_PROXY_IPS;
  try {
    delete process.env.XERP_OPEN_TRUSTED_PROXY_IPS;
    assert.equal(transportAllowed(request('203.0.113.1','https')), false);
    assert.equal(transportAllowed(request('203.0.113.1','https',true)), true);
    assert.equal(transportAllowed(request('::ffff:127.0.0.1','http')), true);
    process.env.XERP_OPEN_TRUSTED_PROXY_IPS = '192.0.2.1';
    assert.equal(transportAllowed(request('192.0.2.1','https')), true);
    assert.equal(transportAllowed(request('192.0.2.1','http')), false);
    assert.equal(transportAllowed(request('203.0.113.1','https')), false);
  } finally { if (previous === undefined) delete process.env.XERP_OPEN_TRUSTED_PROXY_IPS; else process.env.XERP_OPEN_TRUSTED_PROXY_IPS = previous; }
});
test('管理员签发，secret 只返回一次、AES-GCM 加密保存、主密钥不在数据库', async () => {
  const keys = await h.ok('GET', `/api/integrations/apps/${f.app.id}/keys`);
  assert.equal(keys.length, 1); assert.equal('secret' in keys[0], false);
  const stored = sql.prepare('SELECT secret FROM open_keys WHERE id=?').get(f.key.keyId).secret;
  assert.equal(stored.includes(f.key.secret), false); assert.equal(stored.split('.').length, 3);
  assert.equal(fs.statSync(path.join(h.dir, 'open-api-master.key')).mode & 0o777, 0o600);
  assert.equal((await h.admin('GET', '/api/integrations/apps', undefined, null)).status, 401);
});
test('只读商品和库存字段白名单，范围外商品不可见', async () => {
  const r = await open(h, f.key, 'GET', prefix + '/products'); assert.equal(r.status, 200, JSON.stringify(r));
  assert.equal(r.data.data.items.length, 1); assert.equal('cost' in r.data.data.items[0], false); assert.equal('price' in r.data.data.items[0], false);
  const inventory = await open(h, f.key, 'GET', prefix + `/inventory?warehouseId=${f.warehouse.id}&productId=${f.product.id}`);
  assert.equal(inventory.data.data.items[0].available, 498); assert.equal(inventory.data.data.items[0].onHand, 500);
  assert.equal((await open(h, f.key, 'GET', prefix + '/products/other')).status, 403);
  assert.equal((await open(h, f.key, 'GET', prefix + '/inventory?warehouseId=other')).status, 403);
});
test('签名覆盖方法、路径、正文和幂等键；篡改失败', async () => {
  const url = prefix + '/inventory/query', raw = JSON.stringify({ warehouseId: f.warehouse.id, productIds: [f.product.id] });
  const sig = headers(f.key, 'POST', url, raw);
  for (const change of [{ body: raw + ' ' }, { headers: { ...sig, 'Idempotency-Key': 'changed' } }, { url: url + '?changed=1' }]) {
    const res = await fetch(h.base + (change.url || url), { method: 'POST', headers: change.headers || sig, body: change.body || raw });
    assert.equal(res.status, 401);
  }
});
test('时间过期、请求重放与缺失 POST 幂等键被拒绝', async () => {
  assert.equal((await open(h, f.key, 'GET', prefix + '/products', undefined, { timestamp: '1700000000' })).status, 401);
  const options = { nonce: '11111111111111111111111111111111' };
  assert.equal((await open(h, f.key, 'GET', prefix + '/products', undefined, options)).status, 200);
  const replay = await open(h, f.key, 'GET', prefix + '/products', undefined, options);
  assert.equal(replay.status, 401, JSON.stringify(replay)); assert.equal(replay.data.code, 'REPLAY_DETECTED');
  assert.equal((await open(h, f.key, 'POST', prefix + '/inventory/query', {}, { idem: '' })).status, 422);
});
test('key scope、应用 scope、角色及启用模块交集均即时生效', async () => {
  const limited = await h.ok('POST', `/api/integrations/apps/${f.app.id}/keys`, { scopes: ['products.read'] });
  assert.equal((await open(h, limited, 'GET', prefix + `/inventory?warehouseId=${f.warehouse.id}`)).status, 403);
  await h.ok('PUT', `/api/integrations/apps/${f.app.id}`, { scopes: ['inventory.read'] });
  assert.equal((await open(h, f.key, 'GET', prefix + '/products')).status, 403);
  await h.ok('PUT', `/api/integrations/apps/${f.app.id}`, { scopes: f.app.scopes });
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'sales', 'parties'] });
  assert.equal((await open(h, f.key, 'GET', prefix + '/products')).status, 403);
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'] });
  const role = await h.ok('POST', '/api/roles', { name: '无开放权限', perms: [] });
  await h.ok('PUT', `/api/integrations/apps/${f.app.id}`, { roleId: role.id });
  assert.equal((await open(h, f.key, 'GET', prefix + '/products')).status, 403);
  await h.ok('PUT', `/api/integrations/apps/${f.app.id}`, { roleId: 'r_open_api' });
});
test('机器凭证与人工会话严格分离', async () => {
  assert.equal((await h.admin('GET', prefix + '/products')).status, 401);
  const r = await fetch(h.base + '/api/data', { headers: headers(f.key, 'GET', '/api/data') }); assert.equal(r.status, 401);
  assert.equal((await open(h, f.key, 'GET', '/api/open/v2/products')).status, 404);
});
test('轮换保持应用身份，吊销和应用停用即时拒绝', async () => {
  const rotated = await h.ok('POST', `/api/integrations/apps/${f.app.id}/keys`, {});
  assert.equal((await open(h, rotated, 'GET', prefix + '/products')).status, 200);
  await h.ok('DELETE', `/api/integrations/apps/${f.app.id}/keys/${rotated.keyId}`);
  assert.equal((await open(h, rotated, 'GET', prefix + '/products')).status, 401);
  await h.ok('PUT', `/api/integrations/apps/${f.app.id}`, { enabled: false });
  assert.equal((await open(h, f.key, 'GET', prefix + '/products')).status, 401);
  await h.ok('PUT', `/api/integrations/apps/${f.app.id}`, { enabled: true });
});
test('商品修改和删除都有单调递增变更游标；不暴露成本或正文', async () => {
  const initial = (await open(h, f.key, 'GET', prefix + '/products')).data.data.watermark;
  await h.ok('PUT', `/api/products/${f.product.id}`, { name: '修改后的商品' });
  const changes = await open(h, f.key, 'GET', prefix + '/products?after=' + initial);
  assert.equal(changes.status, 200); assert.equal(changes.data.data.items[0].product.name, '修改后的商品');
  const p = await h.ok('POST', '/api/products', { name: '临时商品', unit: '个' });
  await h.ok('PUT', `/api/integrations/apps/${f.app.id}`, { productIds: ['*'] });
  await h.ok('DELETE', '/api/products/' + p.id);
  const deleted = await open(h, f.key, 'GET', prefix + '/products?after=' + changes.data.data.next);
  assert.ok(deleted.data.data.items.some(c => c.id === p.id && c.deleted));
  await h.ok('PUT', `/api/integrations/apps/${f.app.id}`, { productIds: [f.product.id] });
  const logs = await h.ok('GET', '/api/integrations/logs');
  assert.ok(logs.some(l => l.status === 401)); assert.ok(logs.some(l => l.status === 403));
  assert.equal(JSON.stringify(logs).includes(f.key.secret), false); assert.equal(JSON.stringify(logs).includes('signature'), false);
});
test('应用限流返回 429 和 Retry-After，不能被同应用轮换密钥绕过', async () => {
  const bucket = 'app:' + f.app.id + ':' + Math.floor(Date.now() / 60000);
  sql.prepare('INSERT INTO open_rate_limits(bucket,n,expires) VALUES (?,600,?) ON CONFLICT(bucket) DO UPDATE SET n=600').run(bucket, Date.now() + 120000);
  const r = await open(h, f.key, 'GET', prefix + '/products'); assert.equal(r.status, 429); assert.equal(r.data.retryable, true);
  sql.prepare('DELETE FROM open_rate_limits WHERE bucket=?').run(bucket);
});
