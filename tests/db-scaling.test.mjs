// #47 响应压缩 + /api/data 未变化哈希跳过与跨连接缓存失效测试
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import fs from 'node:fs';
import { start } from './helpers/open-api.mjs';

const rawGet = (base, url, headers) => new Promise((resolve, reject) => {
  http.get(base + url, { headers }, res => {
    const chunks = []; res.on('data', c => chunks.push(c));
    res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
  }).on('error', reject);
});
const decode = r => {
  const enc = r.headers['content-encoding'];
  const buf = enc === 'gzip' ? zlib.gunzipSync(r.body) : enc === 'br' ? zlib.brotliDecompressSync(r.body) : r.body;
  return JSON.parse(buf.toString('utf8'));
};

test('/api/data: gzip/br 压缩、X-Data-Hash 未变化短路、写入与跨连接提交自动失效', async t => {
  const h = await start(); t.after(() => h.close());
  const auth = { Authorization: 'Bearer ' + h.token };
  const mods = Object.keys((await h.ok('GET', '/api/data')).meta.modules);
  await h.ok('PUT', '/api/settings', { modules: mods });

  const plain = await rawGet(h.base, '/api/data', auth);
  assert.equal(plain.headers['content-encoding'], undefined);
  const full = decode(plain);
  assert.ok(full.dataHash && full.data && !full.dataUnchanged);

  const gz = await rawGet(h.base, '/api/data', { ...auth, 'Accept-Encoding': 'gzip' });
  assert.equal(gz.headers['content-encoding'], 'gzip');
  assert.match(gz.headers.vary || '', /Accept-Encoding/);
  assert.deepEqual(decode(gz).data, full.data);

  const br = await rawGet(h.base, '/api/data', { ...auth, 'Accept-Encoding': 'gzip, br' });
  assert.equal(br.headers['content-encoding'], 'br');
  assert.deepEqual(decode(br).data, full.data);

  const same = decode(await rawGet(h.base, '/api/data', { ...auth, 'X-Data-Hash': full.dataHash }));
  assert.equal(same.dataUnchanged, true);
  assert.equal('data' in same, false);
  assert.equal(same.dataHash, full.dataHash);
  assert.ok(same.user && same.settings && same.meta);

  await h.ok('POST', '/api/customers', { name: 'scaling-cache-check' });
  const after = decode(await rawGet(h.base, '/api/data', { ...auth, 'X-Data-Hash': full.dataHash }));
  assert.ok(!after.dataUnchanged);
  assert.notEqual(after.dataHash, full.dataHash);
  assert.ok(after.data.customers.some(c => c.name === 'scaling-cache-check'));

  const ext = new DatabaseSync(path.join(h.dir, 'erp.db')); ext.exec('PRAGMA busy_timeout=5000');
  const row = ext.prepare("SELECT id, data FROM docs WHERE col='customers' AND json_extract(data,'$.name')='scaling-cache-check'").get();
  const c = JSON.parse(row.data); c.name = 'changed-by-other-connection';
  ext.prepare("UPDATE docs SET data=? WHERE col='customers' AND id=?").run(JSON.stringify(c), row.id); ext.close();
  const ext2 = decode(await rawGet(h.base, '/api/data', { ...auth, 'X-Data-Hash': after.dataHash }));
  assert.ok(!ext2.dataUnchanged);
  assert.ok(ext2.data.customers.some(x => x.name === 'changed-by-other-connection'));
});

test('首页与词库按 Accept-Encoding 压缩，小于 1KB 响应不压缩', async t => {
  const h = await start(); t.after(() => h.close());
  const page = await rawGet(h.base, '/', { 'Accept-Encoding': 'gzip' });
  assert.equal(page.headers['content-encoding'], 'gzip');
  assert.ok(zlib.gunzipSync(page.body).toString().includes('<html'));
  const cat = await rawGet(h.base, '/vendor/i18n-zh-TW.json', { 'Accept-Encoding': 'gzip' });
  assert.equal(cat.headers['content-encoding'], 'gzip');
  assert.ok(Object.keys(JSON.parse(zlib.gunzipSync(cat.body))).length > 8000);
  const ping = await rawGet(h.base, '/api/ping', { 'Accept-Encoding': 'gzip' });
  assert.equal(ping.headers['content-encoding'], undefined);
});

test('前端 reload 发送 X-Data-Hash 并在未变化时复用上次响应文本', () => {
  const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  assert.match(html, /'X-Data-Hash': lastDataHash/);
  assert.match(html, /d\.dataUnchanged && lastDataText\) d = \{\.\.\.d, data: JSON\.parse\(lastDataText\)\.data\}/);
  assert.doesNotMatch(html, /const sig = JSON\.stringify\(d\.data\)/);
});
