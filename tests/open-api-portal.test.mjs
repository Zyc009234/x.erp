import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { start, fixture, open, freePort } from './helpers/open-api.mjs';
let h, a, b;
before(async () => {
  h = await start('portal'); a = await fixture(h);
  await h.ok('POST', '/api/portal/companies', { name: 'API 第二账套', code: 'open-two' });
  await h.ok('POST', '/api/portal/switch', { company: 'open-two' }); b = await fixture(h);
});
after(async () => { await h?.close(); });
test('HMAC 凭证固定账套路由，与人工当前账套无关，不生成会话', async () => {
  const first = await open(h, a.key, 'GET', '/api/open/v1/products');
  assert.equal(first.status, 200, JSON.stringify(first)); assert.equal(first.data.data.items[0].id, a.product.id);
  const second = await open(h, b.key, 'GET', '/api/open/v1/products');
  assert.equal(second.status, 200); assert.equal(second.data.data.items[0].id, b.product.id);
  assert.equal((await open(h, a.key, 'GET', '/api/open/v1/products/' + b.product.id)).status, 403);
});
test('账套定位符被篡改或账套停用均不可调用', async () => {
  const substituted = { ...a.key, keyId: a.key.keyId.replace(Buffer.from('default').toString('base64url'), Buffer.from('open-two').toString('base64url')) };
  assert.equal((await open(h, substituted, 'GET', '/api/open/v1/products')).status, 401);
  await h.ok('POST', '/api/portal/switch', { company: 'default' });
  await h.ok('PUT', '/api/portal/companies/open-two', { enabled: false });
  assert.equal((await open(h, b.key, 'GET', '/api/open/v1/products')).status, 401);
  const logs = await h.ok('GET', '/api/portal/open-api/logs');
  assert.ok(logs.some(l => l.code === 'INVALID_CREDENTIAL'));
});
test('账套暂不可用时网关仍返回统一、可重试的错误', async () => {
  const registry = new DatabaseSync(path.join(h.dir, 'registry.db'));
  const before = registry.prepare("SELECT port FROM companies WHERE code='default'").get().port;
  try {
    registry.prepare("UPDATE companies SET port=? WHERE code='default'").run(await freePort());
    const r = await open(h, a.key, 'GET', '/api/open/v1/products');
    assert.equal(r.status, 502); assert.equal(r.data.code, 'UPSTREAM_UNAVAILABLE'); assert.equal(r.data.retryable, true); assert.ok(r.data.request_id);
  } finally { registry.prepare("UPDATE companies SET port=? WHERE code='default'").run(before); registry.close(); }
});
