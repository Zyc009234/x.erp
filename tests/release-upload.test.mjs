import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { uploadRelease } from '../tools/upload-release.mjs';
async function fixture(t, handler) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xerp-release-upload-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'package test.apk'), bytes = Buffer.from('signed package fixture');
  await fs.writeFile(file, bytes);
  const digest = 'sha256:' + createHash('sha256').update(bytes).digest('hex');
  const calls = [], release = { tag_name: 'v2.18.2', draft: true, upload_url: 'https://uploads.github.com/test{?name}', assets: [{ id: 7, name: path.basename(file) }] };
  const response = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (handler) return handler({ url, options, calls, release, response, digest, bytes });
    if (url.includes('/releases?')) return response([release]);
    if (options.method === 'DELETE') return response(null, 204);
    return response({ size: bytes.length, digest });
  };
  return { run: () => uploadRelease({ tag: 'v2.18.2', files: [file], repository: 'owner/repo', token: 'test-token', fetchImpl }), calls, digest };
}
test('发布上传：从列表定位草稿，替换同名资产并核对哈希及大小', async t => {
  const f = await fixture(t), result = await f.run();
  assert.deepEqual(f.calls.map(c => c.options.method || 'GET'), ['GET', 'DELETE', 'POST']);
  assert.match(f.calls[2].url, /name=package%20test.apk$/);
  assert.equal(result[0].digest, f.digest);
});
test('发布上传：找不到草稿时不删除、不上传任何资产', async t => {
  const f = await fixture(t, ({ response }) => response([]));
  await assert.rejects(f.run, /not found/);
  assert.equal(f.calls.length, 1);
});
test('发布上传：删除失败立即终止，不误报上传成功', async t => {
  const f = await fixture(t, ({ options, release, response }) => options.method === 'DELETE' ? response({}, 403) : response([release]));
  await assert.rejects(f.run, /403/);
  assert.equal(f.calls.length, 2);
});
test('发布上传：服务器返回的校验值不符时必须失败', async t => {
  const f = await fixture(t, ({ url, options, release, response, bytes }) => url.includes('/releases?') ? response([release]) : options.method === 'DELETE' ? response(null,204) : response({ size:bytes.length,digest:'sha256:wrong' }));
  await assert.rejects(f.run, /integrity mismatch/);
});
