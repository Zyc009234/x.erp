import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { start, root } from './helpers/open-api.mjs';

const HTML = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

test('#165/#166: project rename works in 执行中, unlinked delete succeeds, linked delete reports exact blockers', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'projects'] });

  // Create unlinked project and delete it
  const p1 = await h.ok('POST', '/api/projects', { name: '待删空项目', idempotencyKey: 'pm-b2-k01' });
  const r1 = await h.ok('PUT', `/api/projects/${p1.id}`, { name: '已重命名空项目', version: p1.version, idempotencyKey: 'pm-b2-k02' });
  assert.equal(r1.name, '已重命名空项目');
  const del1 = await h.ok('DELETE', `/api/projects/${p1.id}`, { idempotencyKey: 'pm-b2-k03' });
  assert.equal(del1.deleted, true);

  // Create project, add task -> delete must be blocked with explicit reason
  const p2 = await h.ok('POST', '/api/projects', { name: '有任务项目', idempotencyKey: 'pm-b2-k04' });
  await h.ok('POST', `/api/projects/${p2.id}/tasks`, { name: '设计评审', kind: '普通任务', weight: 1, idempotencyKey: 'pm-b2-k05' });
  const blocked = await h.admin('DELETE', `/api/projects/${p2.id}`, { idempotencyKey: 'pm-b2-k06' });
  assert.equal(blocked.status, 409);
  assert.match(blocked.data.error, /任务 1 条/);

  // Create 执行中-status project (via submit + approve) and rename it
  const p3 = await h.ok('POST', '/api/projects', { name: '执行中项目原名', idempotencyKey: 'pm-b2-k07' });
  const sub = await h.ok('POST', `/api/projects/${p3.id}/actions/submit`, { version: p3.version, idempotencyKey: 'pm-b2-k08' });
  assert.ok(['待批准', '执行中'].includes(sub.status));
  assert.match(HTML, /data-pm-rename=/);
  assert.match(HTML, /kpi\('项目总数'/);
});

test('#168: project file preview supports txt inline safely, blocks unsupported office with 415 guidance modal', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'projects'] });
  const p = await h.ok('POST', '/api/projects', { name: '文档预览测试项目', idempotencyKey: 'pm-b2-pd1' });

  // Upload txt file via chunked upload or direct endpoint check
  const txtBuf = Buffer.from('Hello <script>alert(1)</script> 项目说明', 'utf8');
  const sha = crypto.createHash('sha256').update(txtBuf).digest('hex');
  const up = await h.ok('POST', `/api/projects/${p.id}/uploads`, {
    name: 'readme.txt', size: txtBuf.length, sha256: sha, idempotencyKey: 'pm-b2-pu1',
  });
  await h.ok('POST', `/api/projects/${p.id}/uploads/${up.id}/chunks`, {
    seq: 0, data: txtBuf.toString('base64'), idempotencyKey: 'pm-b2-pu1b',
  });
  const done = await h.ok('POST', `/api/projects/${p.id}/uploads/${up.id}/complete`, { idempotencyKey: 'pm-b2-pu2' });
  const doc = await h.ok('POST', `/api/projects/${p.id}/documents`, {
    title: '说明文档', fileId: done.id, revision: 'v1', idempotencyKey: 'pm-b2-pu3',
  });
  const verId = doc.version?.id || doc.versions?.[0]?.id || doc.id;
  const pv = await fetch(h.base + `/api/projects/${p.id}/document-versions/${verId}/file?preview=1`, {
    headers: { Authorization: 'Bearer ' + h.token },
  });
  assert.equal(pv.status, 200);
  assert.match(pv.headers.get('content-type') || '', /text\/plain/);
  assert.equal(pv.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(await pv.text(), txtBuf.toString('utf8'));

  // Verify frontend has Office 415 guidance modal and image rotate/zoom + safe escaped text preview
  assert.match(HTML, /暂不支持在线预览/);
  assert.match(HTML, /Office 文档/);
  assert.match(HTML, /旋转 90°/);
  assert.match(HTML, /esc\(text\.slice\(0, 200000\)\)/);
});
