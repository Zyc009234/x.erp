import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { start } from './helpers/open-api.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');

test('#54 warehouse multi-level bins CRUD, uniqueness, and product defaultBin', async t => {
  const h = await start();
  t.after(() => h.close());

  const bin = await h.ok('POST', '/api/warehouse-bins', { whId: 'w1', room: 'A房', shelf: '01架', bin: '02位', note: '五金区' });
  assert.equal(bin.code, 'A房-01架-02位');

  // Duplicate code in same warehouse rejected with 409
  const dup = await h.admin('POST', '/api/warehouse-bins', { whId: 'w1', room: 'A房', shelf: '01架', bin: '02位' });
  assert.equal(dup.status, 409);

  // Update bin
  const upd = await h.ok('PUT', `/api/warehouse-bins/${bin.id}`, { room: 'A房', shelf: '02架', bin: '05位', code: 'A房-02架-05位' });
  assert.equal(upd.code, 'A房-02架-05位');

  // Product defaultBin saved
  const prod = await h.ok('POST', '/api/products', { sku: 'BIN-P1', name: '货位商品', unit: '个', defaultBin: upd.code });
  assert.equal(prod.defaultBin, 'A房-02架-05位');

  const d = (await h.ok('GET', '/api/data')).data;
  assert.ok(d.warehouseBins.some(b => b.id === bin.id && b.code === 'A房-02架-05位'));

  // Bound bin is protected from deletion until unassigned (#80)
  const delBlocked = await h.admin('DELETE', `/api/warehouse-bins/${bin.id}`);
  assert.equal(delBlocked.status, 409);
  await h.ok('PUT', `/api/products/${prod.id}`, { ...prod, defaultBin: '' });
  await h.ok('DELETE', `/api/warehouse-bins/${bin.id}`);
  const d2 = (await h.ok('GET', '/api/data')).data;
  assert.equal(d2.warehouseBins.length, 0);
});

test('#59 WebDAV direct cloud-drive backup config, test, and push to mock WebDAV server', async t => {
  const received = [];
  const davServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString('utf8') });
      if (req.headers.authorization !== 'Basic ' + Buffer.from('user1:pass1').toString('base64')) {
        res.writeHead(401); res.end('Unauthorized'); return;
      }
      if (req.method === 'OPTIONS') { res.writeHead(200, { Allow: 'OPTIONS, MKCOL, PUT, GET' }); res.end(); return; }
      if (req.method === 'MKCOL') { res.writeHead(201); res.end(); return; }
      if (req.method === 'PUT') { res.writeHead(201); res.end(); return; }
      res.writeHead(405); res.end();
    });
  });
  await new Promise(r => davServer.listen(0, '127.0.0.1', r));
  const davPort = davServer.address().port;
  t.after(() => new Promise(r => davServer.close(r)));

  const h = await start();
  t.after(() => h.close());

  const badUrl = await h.admin('PUT', '/api/settings/webdav', { url: 'ftp://invalid.local' });
  assert.equal(badUrl.status, 400);

  const saved = await h.ok('PUT', '/api/settings/webdav', {
    url: `http://127.0.0.1:${davPort}/dav`, username: 'user1', password: 'pass1', folder: 'erp-bak',
  });
  assert.equal(saved.hasPassword, true);
  assert.equal(saved.password, undefined, 'password must never be returned in plaintext');

  const tested = await h.ok('POST', '/api/backup/webdav/test', {});
  assert.equal(tested.ok, true);

  const pushed = await h.ok('POST', '/api/backup/webdav/push', {});
  assert.equal(pushed.ok, true);
  assert.match(pushed.fileName, /^xerp-backup-.*\.json$/);
  assert.ok(pushed.size > 100);

  const putReq = received.find(r => r.method === 'PUT');
  assert.ok(putReq);
  assert.match(putReq.url, /^\/dav\/erp-bak\/xerp-backup-.*\.json$/);
  const parsed = JSON.parse(putReq.body);
  assert.ok(parsed && typeof parsed === 'object');
});

test('#53 Spanish (es) locale registered, served by /vendor/i18n-es.json, and translates core ERP terms', async t => {
  const createI18n = require(path.join(ROOT, 'src/vendor/i18n.js'));
  assert.ok(createI18n.LANGUAGES.es);
  assert.equal(createI18n.LANGUAGES.es.label, 'Español');
  assert.equal(createI18n.LANGUAGES.es.locale, 'es-ES');

  const esCatalog = JSON.parse(fs.readFileSync(path.join(ROOT, 'src/vendor/i18n-es.json'), 'utf8'));
  assert.equal(esCatalog['销售订单'], 'Pedidos de Venta');
  assert.equal(esCatalog['仓库'], 'Almacén');
  assert.equal(esCatalog['日历与待办清单'], 'Calendario y Tareas');

  const h = await start();
  t.after(() => h.close());
  const res = await fetch(h.base + '/vendor/i18n-es.json');
  assert.equal(res.status, 200);
  const served = await res.json();
  assert.equal(served['商品管理'], 'Gestión de Productos');
});
