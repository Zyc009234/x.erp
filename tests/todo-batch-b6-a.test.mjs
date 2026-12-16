import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { start } from './helpers/open-api.mjs';

test('#59 WebDAV autoDaily config and keepCount prunes oldest remote backups via DELETE', async t => {
  const methods = [];
  const dav = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      methods.push({ method: req.method, url: req.url });
      if (req.method === 'MKCOL' || req.method === 'PUT' || req.method === 'DELETE') { res.writeHead(200); res.end(); return; }
      res.writeHead(200); res.end();
    });
  });
  await new Promise(r => dav.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => dav.close(r)));

  const h = await start();
  t.after(() => h.close());

  const cfg = await h.ok('PUT', '/api/settings/webdav', {
    url: `http://127.0.0.1:${dav.address().port}/dav`,
    folder: 'bak',
    autoDaily: true,
    keepCount: 2,
  });
  assert.equal(cfg.autoDaily, true);
  assert.equal(cfg.keepCount, 2);

  const p1 = await h.ok('POST', '/api/backup/webdav/push', {});
  const p2 = await h.ok('POST', '/api/backup/webdav/push', {});
  const p3 = await h.ok('POST', '/api/backup/webdav/push', {});
  assert.equal(p1.pruned.length, 0);
  assert.equal(p2.pruned.length, 0);
  assert.equal(p3.pruned.length, 1);
  assert.equal(p3.pruned[0], p1.fileName);
  assert.ok(methods.some(m => m.method === 'DELETE' && m.url.endsWith(encodeURIComponent(p1.fileName))));
});

test('#45 purchaseBatches CRUD, supplierBatch, unbind-before-delete, and cross-batch move guard for received/landedCost POs', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'purchase', 'parties', 'finance'], orderApprove: { sales: false, purchase: false } });

  const prod = await h.ok('POST', '/api/products', { sku: 'PB-1', name: '合批商品', unit: '个', cost: 10, price: 20 });
  const sup = await h.ok('POST', '/api/suppliers', { name: '合批供应商', contact: '张', phone: '13800001234' });

  const b1 = await h.ok('POST', '/api/purchase-batches', { name: '12月海运001柜', code: 'B65', shipMode: '船运', transportNo: '000516' });
  const b2 = await h.ok('POST', '/api/purchase-batches', { name: '12月空运002批', code: 'A02', shipMode: '空运' });
  assert.equal(b1.code, 'B65');

  // Duplicate code rejected
  const dup = await h.admin('POST', '/api/purchase-batches', { name: '重复', code: 'b65' });
  assert.equal(dup.status, 409);

  // Create PO linked to b1 with supplierBatch
  const po1 = await h.ok('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-10', batchId: b1.id, supplierBatch: 'BB459',
    items: [{ productId: prod.id, unit: '个', qty: 10, price: 10 }],
  });
  assert.equal(po1.batchId, b1.id);
  assert.equal(po1.supplierBatch, 'BB459');

  // Deleting b1 while PO1 is linked must fail with 409
  const delFail = await h.admin('DELETE', `/api/purchase-batches/${b1.id}`);
  assert.equal(delFail.status, 409);

  // Unreceived PO without landedCost can move freely to b2 and back
  await h.ok('POST', `/api/purchase-batches/${b2.id}/orders`, { orderIds: [po1.id], action: 'add' });
  let d = (await h.ok('GET', '/api/data')).data;
  assert.equal(d.purchases.find(x => x.id === po1.id).batchId, b2.id);

  // Now b1 has no linked POs -> delete succeeds!
  await h.ok('DELETE', `/api/purchase-batches/${b1.id}`);

  // Receive po1 -> cross-batch move or unbind must be blocked with 409!
  const b3 = await h.ok('POST', '/api/purchase-batches', { name: '新批次', code: 'B99', shipMode: '船运' });
  await h.ok('POST', `/api/orders/purchase/${po1.id}/inbound`, { wh: 'w1' });
  const moveBlocked = await h.admin('POST', `/api/purchase-batches/${b3.id}/orders`, { orderIds: [po1.id], action: 'add' });
  assert.equal(moveBlocked.status, 409);
  const rmBlocked = await h.admin('POST', `/api/purchase-batches/${b2.id}/orders`, { orderIds: [po1.id], action: 'remove' });
  assert.equal(rmBlocked.status, 409);
});
