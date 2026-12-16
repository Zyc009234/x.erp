import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');

test('#55 browser plugin token lifecycle, plugin-ping, taobao/pdd plugin-import dedup & revocation', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'parties', 'finance'] });
  await h.ok('POST', '/api/products', { sku: 'TB-SKU1', name: '淘宝热卖款', unit: '件', stock: 50, cost: 20, price: 68 });
  await h.ok('POST', '/api/products', { sku: 'PDD-SKU2', name: '拼多多爆款', unit: '件', stock: 50, cost: 10, price: 29.9 });

  // Create revocable plugin token
  const createdTok = await h.ok('POST', '/api/plugin-tokens', { name: '运营Chrome' });
  assert.ok(createdTok.token.startsWith('xerp_pt_'));

  // List hides hash and plaintext token
  const listed = await h.ok('GET', '/api/plugin-tokens');
  assert.equal(listed.length, 1);
  assert.equal(listed[0].token, undefined);
  assert.equal(listed[0].hash, undefined);

  // Ping succeeds with valid X-Plugin-Token, fails with invalid token
  const badPing = await fetch(h.base + '/api/ecommerce/plugin-ping', { headers: { 'X-Plugin-Token': 'xerp_pt_wrong' } });
  assert.equal(badPing.status, 401);
  const okPing = await fetch(h.base + '/api/ecommerce/plugin-ping', { headers: { 'X-Plugin-Token': createdTok.token } });
  assert.equal(okPing.status, 200);
  const pingJson = await okPing.json();
  assert.equal(pingJson.ok, true);
  assert.deepEqual(pingJson.platforms, ['taobao', 'pdd']);

  // Import Taobao orders (1 valid + 1 unmapped SKU)
  const imp1Res = await fetch(h.base + '/api/ecommerce/plugin-import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Plugin-Token': createdTok.token },
    body: JSON.stringify({
      platform: 'taobao',
      orders: [
        { externalOrderId: 'TB202612160001', buyerName: '买家小张', phone: '13800001111', address: '杭州市西湖区1号', items: [{ sku: 'TB-SKU1', title: '淘宝热卖款', qty: 2, price: 68 }] },
        { externalOrderId: 'TB202612160002', buyerName: '买家小李', items: [{ sku: 'NO-SUCH-SKU', title: '不存在商品', qty: 1, price: 10 }] },
      ],
    }),
  });
  assert.equal(imp1Res.status, 200);
  const imp1 = await imp1Res.json();
  assert.equal(imp1.createdCount, 1);
  assert.equal(imp1.skippedCount, 0);
  assert.equal(imp1.failedCount, 1);

  // Replay same Taobao order -> skipped (deduplicated)
  const impReplay = await (await fetch(h.base + '/api/ecommerce/plugin-import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Plugin-Token': createdTok.token },
    body: JSON.stringify({
      platform: 'taobao',
      orders: [{ externalOrderId: 'TB202612160001', buyerName: '买家小张', items: [{ sku: 'TB-SKU1', title: '淘宝热卖款', qty: 2, price: 68 }] }],
    }),
  })).json();
  assert.equal(impReplay.createdCount, 0);
  assert.equal(impReplay.skippedCount, 1);

  // Import PDD order matched by title
  const impPdd = await (await fetch(h.base + '/api/ecommerce/plugin-import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Plugin-Token': createdTok.token },
    body: JSON.stringify({
      platform: 'pdd',
      orders: [{ externalOrderId: '261216-998877665544', buyerName: '拼多多买家', items: [{ title: '拼多多爆款', qty: 3, price: 29.9 }] }],
    }),
  })).json();
  assert.equal(impPdd.createdCount, 1);

  // Revoke token -> immediate 401
  await h.ok('DELETE', `/api/plugin-tokens/${createdTok.id}`);
  const afterRevoke = await fetch(h.base + '/api/ecommerce/plugin-ping', { headers: { 'X-Plugin-Token': createdTok.token } });
  assert.equal(afterRevoke.status, 401);
});

test('#55 MV3 browser extension files are present and valid', () => {
  const dir = path.join(ROOT, 'extensions/xerp-order-importer');
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'));
  assert.equal(manifest.manifest_version, 3);
  assert.equal(manifest.background.service_worker, 'background.js');
  assert.ok(fs.existsSync(path.join(dir, 'background.js')));
  assert.ok(fs.existsSync(path.join(dir, 'content.js')));
  assert.ok(fs.existsSync(path.join(dir, 'popup.html')));
  assert.ok(fs.existsSync(path.join(dir, 'popup.js')));
  assert.ok(fs.existsSync(path.join(dir, 'README.md')));
});
