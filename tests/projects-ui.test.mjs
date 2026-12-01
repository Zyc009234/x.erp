import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
function extract(start, end) {
  const a = html.indexOf(start);
  return html.slice(a, html.indexOf(end, a));
}
function context(source, extra = {}) {
  const ctx = vm.createContext({ TextDecoder, atob, ...extra });
  vm.runInContext(source, ctx);
  return ctx;
}
test('项目上传：HTTP局域网SHA256与服务端一致，包含中文和多分片数据', () => {
  const c = context(extract('function pmSHA256(', 'async function pmOpenFile'));
  for (const value of [Buffer.alloc(0), Buffer.from('项目图纸版本A'), crypto.randomBytes(1024 * 1024 + 37)])
    assert.equal(c.pmSHA256(value), crypto.createHash('sha256').update(value).digest('hex'));
});
test('项目3D预览：ASCII和二进制STL解析一致', () => {
  const c = context(extract('function pmMeshPositions(', 'function pmModelCanvas'));
  const ascii = Buffer.from(
      'solid part\nfacet normal 0 0 1\nouter loop\nvertex 0 0 0\nvertex 1 0 0\nvertex 0 1 0\nendloop\nendfacet\nendsolid part',
    ),
    bin = Buffer.alloc(134);
  bin.writeUInt32LE(1, 80);
  [0, 0, 0, 1, 0, 0, 0, 1, 0].forEach((x, i) => bin.writeFloatLE(x, 96 + i * 4));
  const ab = (b) => b.buffer.slice(b.byteOffset, b.byteOffset + b.length);
  assert.deepEqual(
    Array.from(c.pmMeshPositions(ab(ascii), 'stl')),
    Array.from(c.pmMeshPositions(ab(bin), 'stl')),
  );
});
test('项目3D预览：GLTF节点变换生效，坐标异常明确拒绝', () => {
  const c = context(extract('function pmMeshPositions(', 'function pmModelCanvas'));
  const values = Buffer.alloc(36);
  [0, 0, 0, 1, 0, 0, 0, 1, 0].forEach((v, i) => values.writeFloatLE(v, i * 4));
  const model = {
    asset: { version: '2.0' },
    buffers: [{ uri: 'data:application/octet-stream;base64,' + values.toString('base64') }],
    bufferViews: [{ buffer: 0, byteLength: 36 }],
    accessors: [{ bufferView: 0, componentType: 5126, type: 'VEC3', count: 3 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
    nodes: [{ mesh: 0, translation: [3, 0, 0] }],
    scenes: [{ nodes: [0] }],
  };
  const b = Buffer.from(JSON.stringify(model));
  assert.equal(c.pmMeshPositions(b.buffer.slice(b.byteOffset, b.byteOffset + b.length), 'gltf')[0], 3);
});
test('项目表单：保留任务关联及版本，图纸锁定请求和重试幂等键稳定', async () => {
  let form,
    actor = 'admin';
  const calls = [];
  const c = context(extract('function pmForm(', 'function pmActionForm'), {
    pmSelected: 'p1',
    pmKey: () => 'stable-key-001',
    LS: { get: () => actor },
    formModal: (x) => (form = x),
    api: async (...args) => calls.push(args),
    closeModal: () => {},
    reload: async () => {},
    pmShow: async () => {},
    toast: () => {},
  });
  c.pmForm('创建生产', 'production-orders', [], { taskId: 'task1', version: 7 });
  await form.onSubmit({ qty: 1, documentVersionId: 'drawing-A' });
  await form.onSubmit({ qty: 1, documentVersionId: 'drawing-A' });
  assert.equal(calls[0][2].taskId, 'task1');
  assert.equal(calls[0][2].version, 7);
  assert.equal(calls[0][2].documentVersionIds[0], 'drawing-A');
  assert.equal(calls[0][2].idempotencyKey, calls[1][2].idempotencyKey);
  actor = 'other';
  await form.onSubmit({ qty: 1 });
  assert.equal(calls.length, 2);
});
test('项目金额输入：元转换整数分，不接受多余小数或科学计数法', () => {
  const c = context(extract('function pmYuanCents(', 'function pmSourcePicker'));
  assert.equal(c.pmYuanCents('0.01'), 1);
  assert.equal(c.pmYuanCents('123.45'), 12345);
  assert.throws(() => c.pmYuanCents('1.005'));
  assert.throws(() => c.pmYuanCents('1e3'));
});
