import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { uploadRelease } from '../tools/upload-release.mjs';

const sha = bytes => 'sha256:' + createHash('sha256').update(bytes).digest('hex');

async function fixture(t, { extraFiles = [], handler } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xerp-release-upload-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'package test.apk'), bytes = Buffer.from('signed package fixture');
  await fs.writeFile(file, bytes);
  const files = [file];
  const byteMap = new Map([[path.basename(file), bytes]]);
  for (const ef of extraFiles) {
    const p = path.join(dir, ef.name);
    await fs.writeFile(p, ef.bytes);
    files.push(p);
    byteMap.set(ef.name, ef.bytes);
  }
  let nextId = 100;
  const assets = [{ id: 7, name: path.basename(file), size: 9, digest: sha(Buffer.from('old bytes')) }];
  const storedBytes = new Map([[7, Buffer.from('old bytes')]]);
  const calls = [];
  const release = {
    id: 55,
    tag_name: 'v2.18.2',
    draft: true,
    upload_url: 'https://uploads.github.com/test{?name}',
    assets,
  };
  const jsonResp = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const binResp = (buf, status = 200) => ({ ok: status >= 200 && status < 300, status, arrayBuffer: async () => buf });

  const fetchImpl = async (url, options = {}) => {
    const method = options.method || 'GET';
    const call = { url, method, body: options.body };
    calls.push(call);
    if (handler) {
      const override = await handler({ url, method, options, calls, release, assets, storedBytes, jsonResp, binResp, byteMap });
      if (override) return override;
    }
    if (url.includes('/releases?')) return jsonResp([release]);
    if (url.includes('uploads.github.com') && method === 'POST') {
      const name = decodeURIComponent(new URL(url).searchParams.get('name'));
      const id = nextId++;
      const buf = Buffer.from(options.body);
      const asset = {
        id,
        name,
        size: buf.length,
        digest: sha(buf),
        browser_download_url: `https://downloads.github.com/assets/${id}`,
      };
      assets.push(asset);
      storedBytes.set(id, buf);
      return jsonResp(asset, 201);
    }
    if (url.startsWith('https://downloads.github.com/assets/') && method === 'GET') {
      const id = Number(url.split('/').pop());
      return binResp(storedBytes.get(id) || Buffer.alloc(0));
    }
    const assetMatch = url.match(/\/releases\/assets\/(\d+)$/);
    if (assetMatch && method === 'PATCH') {
      const id = Number(assetMatch[1]);
      const a = assets.find(x => x.id === id);
      if (!a) return jsonResp({}, 404);
      a.name = JSON.parse(options.body).name;
      return jsonResp(a, 200);
    }
    if (assetMatch && method === 'DELETE') {
      const id = Number(assetMatch[1]);
      const idx = assets.findIndex(x => x.id === id);
      if (idx >= 0) assets.splice(idx, 1);
      storedBytes.delete(id);
      return jsonResp(null, 204);
    }
    if (url.endsWith('/releases/55') && method === 'PATCH') {
      Object.assign(release, JSON.parse(options.body));
      return jsonResp(release, 200);
    }
    return jsonResp({}, 404);
  };
  return {
    dir,
    files,
    assets,
    storedBytes,
    calls,
    release,
    digest: sha(bytes),
    run: (extra = {}) => uploadRelease({
      tag: 'v2.18.2',
      files,
      repository: 'owner/repo',
      token: 'test-token',
      fetchImpl,
      ...extra,
    }),
  };
}

test('#201 原子发布：先暂存上传并下载验哈希，再备份旧资产、原子改名替换，最后删旧资产并回调', async t => {
  const f = await fixture(t);
  let verifiedOrder = false;
  const result = await f.run({
    publishRelease: true,
    onAllVerified: uploaded => {
      verifiedOrder = uploaded.length === 1 && f.assets.length === 1 && f.assets[0].name === 'package test.apk' && f.release.draft === false;
    },
  });
  assert.equal(verifiedOrder, true, 'onAllVerified must run after atomic swap and publish');
  assert.deepEqual(
    f.calls.map(c => c.method),
    ['GET', 'POST', 'GET', 'PATCH', 'PATCH', 'DELETE', 'PATCH'],
    'order: list -> stage POST -> download GET -> rename old .bak -> rename staged final -> delete .bak -> publish PATCH'
  );
  assert.match(f.calls[1].url, /name=package%20test\.apk\.staging-[0-9a-f]+$/);
  assert.equal(result[0].digest, f.digest);
  assert.equal(f.assets.length, 1);
  assert.equal(f.assets[0].name, 'package test.apk');
  assert.equal(sha(f.storedBytes.get(f.assets[0].id)), f.digest);
});

test('#201 原子发布：第二个文件上传失败时回滚暂存文件，原线上资产完整保留且不触发回调', async t => {
  let postCount = 0;
  let calledHook = false;
  const f = await fixture(t, {
    extraFiles: [{ name: 'second.fpk', bytes: Buffer.from('second file') }],
    handler: ({ method, jsonResp }) => {
      if (method === 'POST') {
        postCount++;
        if (postCount === 2) return jsonResp({}, 500);
      }
      return null;
    },
  });
  await assert.rejects(() => f.run({ onAllVerified: () => { calledHook = true; } }), /500/);
  assert.equal(calledHook, false, 'onAllVerified must NOT run on partial failure');
  assert.equal(f.assets.length, 1, 'staged asset must be cleaned up, only original asset remains');
  assert.equal(f.assets[0].id, 7);
  assert.equal(f.assets[0].name, 'package test.apk');
  assert.equal(f.calls.some(c => c.method === 'PATCH'), false, 'must never rename live asset when staging fails');
});

test('#201 原子发布：暂存回下载哈希不一致时立即失败并回滚，不替换原资产', async t => {
  const f = await fixture(t, {
    handler: ({ url, method, binResp }) => {
      if (method === 'GET' && url.startsWith('https://downloads.github.com/')) {
        return binResp(Buffer.from('corrupted bytes'));
      }
      return null;
    },
  });
  await assert.rejects(f.run, /Downloaded asset integrity mismatch/);
  assert.equal(f.assets.length, 1);
  assert.equal(f.assets[0].id, 7);
  assert.equal(f.assets[0].name, 'package test.apk');
});

test('#201 原子发布：原子切换改名失败时回滚旧资产名与新暂存资产', async t => {
  let patchCount = 0;
  const f = await fixture(t, {
    handler: ({ method, jsonResp }) => {
      if (method === 'PATCH') {
        patchCount++;
        if (patchCount === 2) return jsonResp({}, 502);
      }
      return null;
    },
  });
  await assert.rejects(f.run, /502/);
  const live = f.assets.find(a => a.id === 7);
  assert.ok(live, 'original asset must survive failed swap');
  assert.equal(live.name, 'package test.apk', 'original asset name must be rolled back');
});

test('#201 原子发布：本地空文件或预校验失败时零远端请求', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xerp-release-empty-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const empty = path.join(dir, 'empty.apk');
  await fs.writeFile(empty, Buffer.alloc(0));
  let called = 0;
  await assert.rejects(
    () => uploadRelease({ tag: 'v1.0.0', files: [empty], repository: 'o/r', token: 't', fetchImpl: async () => { called++; } }),
    /empty/
  );
  assert.equal(called, 0);
});

test('发布上传：找不到草稿时不删除、不上传任何资产', async t => {
  const f = await fixture(t, { handler: ({ jsonResp }) => jsonResp([]) });
  await assert.rejects(f.run, /not found/);
  assert.equal(f.calls.length, 1);
});

test('发布上传：服务器返回的校验值不符时必须失败并清理暂存', async t => {
  const f = await fixture(t, {
    handler: ({ url, method, jsonResp, byteMap }) => {
      if (method === 'POST' && url.includes('uploads.github.com')) {
        return jsonResp({ id: 999, size: byteMap.get('package test.apk').length, digest: 'sha256:wrong' }, 201);
      }
      return null;
    },
  });
  await assert.rejects(f.run, /integrity mismatch/);
  assert.equal(f.assets.length, 1);
  assert.equal(f.assets[0].id, 7);
});

async function createFixture(t, { postStatus = 201, listAfterPost = true } = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'xerp-release-create-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'x.fpk'), bytes = Buffer.from('fpk'), digest = sha(bytes);
  await fs.writeFile(file, bytes);
  const made = { id: 10, tag_name: 'v2.22.0', draft: false, upload_url: 'https://uploads.github.com/new{?name}', assets: [] };
  let posted = false;
  const calls = [];
  const jsonResp = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const fetchImpl = async (url, options = {}) => {
    const method = options.method || 'GET';
    calls.push({ url, method, body: options.body });
    if (url.includes('/releases?')) return jsonResp(posted && listAfterPost ? [made] : []);
    if (url.endsWith('/releases') && method === 'POST') {
      posted = true;
      return postStatus === 201 ? jsonResp(made, 201) : jsonResp({ message: 'Validation Failed' }, postStatus);
    }
    if (url.includes('uploads.github.com') && method === 'POST') {
      return jsonResp({ id: 20, size: bytes.length, digest, browser_download_url: 'https://dl.test/20' }, 201);
    }
    if (url === 'https://dl.test/20') return { ok: true, status: 200, arrayBuffer: async () => bytes };
    if (url.includes('/releases/assets/20') && method === 'PATCH') return jsonResp({ id: 20, name: 'x.fpk' }, 200);
    return jsonResp({}, 404);
  };
  const run = create => uploadRelease({ tag: 'v2.22.0', files: [file], repository: 'Zyc009234/x.erp', token: 't', fetchImpl, create });
  return { run, calls };
}

test('发布上传：Release 不存在且允许自动创建时，先创建再暂存上传与改名', async t => {
  const f = await createFixture(t);
  const r = await f.run({ name: 'x.erp v2.22.0', body: '- 自动创建测试' });
  assert.deepEqual(f.calls.map(c => c.method), ['GET', 'POST', 'POST', 'GET', 'PATCH']);
  const sent = JSON.parse(f.calls[1].body);
  assert.equal(sent.tag_name, 'v2.22.0');
  assert.equal(sent.draft, false);
  assert.equal(sent.body, '- 自动创建测试');
  assert.match(f.calls[2].url, /^https:\/\/uploads\.github\.com\/new\?name=x\.fpk\.staging-/);
  assert.equal(r[0].name, 'x.fpk');
});

test('发布上传：并发工作流遇到 422 已存在时，复用已创建的 Release', async t => {
  const f = await createFixture(t, { postStatus: 422 });
  await f.run({ name: 'x', body: '' });
  assert.deepEqual(f.calls.map(c => c.method), ['GET', 'POST', 'GET', 'POST', 'GET', 'PATCH']);
});

test('发布上传：自动创建遇到非 422 错误立即中止且不上传资产', async t => {
  const f = await createFixture(t, { postStatus: 403 });
  await assert.rejects(() => f.run({ name: 'x', body: '' }), /POST release failed \(403\)/);
  assert.equal(f.calls.filter(c => c.url.includes('uploads.github.com')).length, 0);
});
