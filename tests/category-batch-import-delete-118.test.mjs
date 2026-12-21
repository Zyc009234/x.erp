import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.js');
const HTML = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-cat118-'));
  const port = 39300 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  const req = async (method, p, body, token) => {
    const h = { 'Content-Type': 'application/json' };
    if (token) h.Authorization = 'Bearer ' + token;
    const res = await fetch(base + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, data, text };
  };
  const login = async (username = 'admin', password = 'admin123') => {
    const r = await req('POST', '/api/login', { username, password });
    assert.equal(r.status, 200, `login ${username}: ${r.text}`);
    return r.data;
  };
  return { req, login };
}

test('#118 backend: universal category batch import (dryRun, auto-parents, dedup, invalid rows, empty, perms) & batch delete (parent-child, product-ref, non-existent, perms)', async (t) => {
  const { req, login } = await startServer(t);
  const admin = await login();
  const getData = async (tok) => {
    const r = await req('GET', '/api/data', undefined, tok);
    assert.equal(r.status, 200);
    return r.data;
  };

  // 1. Empty payload rejected (400)
  const emptyImp = await req('POST', '/api/categories/import', { rows: [] }, admin.token);
  assert.equal(emptyImp.status, 400);
  const emptyDel = await req('POST', '/api/categories/batch-delete', { names: [] }, admin.token);
  assert.equal(emptyDel.status, 400);

  // 2. All-invalid rows: dryRun reports errors, non-dryRun rejects 400
  const badRows = [
    { _row: 2, path: '' },
    { _row: 3, path: 'A/B/C/D' }, // > 3 levels
    { _row: 4, path: 'X'.repeat(45) }, // > 40 chars
    { _row: 5, path: '非法\n控制符' },
  ];
  const badDry = await req('POST', '/api/categories/import', { rows: badRows, dryRun: true }, admin.token);
  assert.equal(badDry.status, 200);
  assert.equal(badDry.data.willAddCount, 0);
  assert.equal(badDry.data.errorCount, 4);
  const badReal = await req('POST', '/api/categories/import', { rows: badRows, dryRun: false }, admin.token);
  assert.equal(badReal.status, 400);

  // 3. Universal multi-format batch import: dryRun preview + commit
  const rows = [
    { _row: 2, level1: '食品饮料', level2: '饮品', level3: '矿泉水' }, // auto-creates 食品饮料, 食品饮料/饮品, 食品饮料/饮品/矿泉水
    { _row: 3, level1: '食品饮料', level2: '饮品', level3: '矿泉水' }, // duplicate in file
    { _row: 4, path: '日用百货／清洁用品' }, // full-width slash normalized
    { _row: 5, parent: '办公文具', name: '书写工具' }, // parent + name
    '数码配件\\数据线', // backslash normalized string
    { _row: 7, path: '超三级/二级/三级/四级' }, // invalid row -> reported, valid rows still proceed
  ];
  const dry = await req('POST', '/api/categories/import', { rows, dryRun: true }, admin.token);
  assert.equal(dry.status, 200);
  assert.equal(dry.data.errorCount, 1);
  assert.equal(dry.data.skippedCount, 1);
  assert.equal(dry.data.skipped[0].reason, '文件内重复');
  assert.equal(dry.data.willAddCount, 9);

  const imp = await req('POST', '/api/categories/import', { rows, dryRun: false }, admin.token);
  assert.equal(imp.status, 200);
  assert.equal(imp.data.added, 9);
  assert.equal(imp.data.skipped, 1);
  assert.equal(imp.data.errorCount, 1);
  assert.ok(imp.data.categories.includes('食品饮料/饮品/矿泉水'));
  assert.ok(imp.data.categories.includes('日用百货/清洁用品'));
  assert.ok(imp.data.categories.includes('办公文具/书写工具'));
  assert.ok(imp.data.categories.includes('数码配件/数据线'));

  // Re-importing same rows skips all as existing
  const reImp = await req('POST', '/api/categories/import', { rows: ['食品饮料/饮品/矿泉水', '日用百货/清洁用品'], dryRun: false }, admin.token);
  assert.equal(reImp.status, 200);
  assert.equal(reImp.data.added, 0);
  assert.equal(reImp.data.skipped, 2);

  // 4. Create a product referencing '食品饮料/饮品/矿泉水'
  const pRes = await req('POST', '/api/products', {
    sku: 'CAT-TEST-1', name: '测试矿泉水', unit: '瓶', price: 3, cost: 1, category: '食品饮料/饮品/矿泉水',
  }, admin.token);
  assert.equal(pRes.status, 200);

  // 5. Batch delete boundaries:
  // - '日用百货' + '日用百货/清洁用品' both selected -> bottom-up deletes child first, then parent succeeds!
  // - '办公文具' selected WITHOUT '办公文具/书写工具' -> blocked (has child)
  // - '食品饮料/饮品/矿泉水' (referenced by product) + '食品饮料/饮品' (parent of referenced child) -> BOTH blocked!
  // - '数码配件/数据线' -> leaf, deleted cleanly
  // - '不存在分类' -> failed ('分类不存在')
  const delRes = await req('POST', '/api/categories/batch-delete', {
    names: [
      '日用百货',
      '日用百货/清洁用品',
      '办公文具',
      '食品饮料/饮品/矿泉水',
      '食品饮料/饮品',
      '数码配件/数据线',
      '不存在分类',
    ],
  }, admin.token);
  assert.equal(delRes.status, 200);
  assert.equal(delRes.data.deletedCount, 3);
  assert.ok(delRes.data.deleted.includes('日用百货/清洁用品'));
  assert.ok(delRes.data.deleted.includes('日用百货'));
  assert.ok(delRes.data.deleted.includes('数码配件/数据线'));

  assert.equal(delRes.data.failedCount, 4);
  const byName = Object.fromEntries(delRes.data.failed.map((f) => [f.name, f.reason]));
  assert.match(byName['食品饮料/饮品/矿泉水'], /商品引用/);
  assert.match(byName['食品饮料/饮品'], /子分类/);
  assert.match(byName['办公文具'], /子分类/);
  assert.match(byName['不存在分类'], /不存在/);

  const dAfter = await getData(admin.token);
  assert.ok(!dAfter.settings.categories.includes('日用百货'));
  assert.ok(!dAfter.settings.categories.includes('数码配件/数据线'));
  assert.ok(dAfter.settings.categories.includes('食品饮料/饮品/矿泉水'));
  assert.ok(dAfter.settings.categories.includes('办公文具'));

  // 6. Permission isolation: read-only user (prod.view only, no prod.edit) gets 403 on both routes
  const rRole = (await req('POST', '/api/roles', {
    name: '仅查看商品', perms: ['prod.view'],
  }, admin.token)).data;
  const uRes = await req('POST', '/api/users', {
    username: 'cat_readonly', name: '只读员', password: 'Password123!', roleId: rRole.id,
  }, admin.token);
  assert.equal(uRes.status, 200);
  const uLogin = await login('cat_readonly', 'Password123!');

  const noPermImp = await req('POST', '/api/categories/import', { rows: ['新分类'] }, uLogin.token);
  assert.equal(noPermImp.status, 403);
  const noPermDel = await req('POST', '/api/categories/batch-delete', { names: ['数码配件'] }, uLogin.token);
  assert.equal(noPermDel.status, 403);
});

test('#118 frontend: script syntax valid & parseCatImportAoa parses universal template, headerless lists & empty sheets', () => {
  const s = HTML.lastIndexOf('<script>');
  const e = HTML.lastIndexOf('</script>');
  const mainScript = HTML.slice(s + 8, e);
  assert.doesNotThrow(() => new vm.Script(mainScript));

  assert.ok(HTML.includes('id="nlCatTpl"'));
  assert.ok(HTML.includes('id="nlCatImpFile"'));
  assert.ok(HTML.includes('id="nlBatchDel"'));
  assert.ok(HTML.includes('id="nlAllChk"'));

  const fnMatch = mainScript.match(/function parseCatImportAoa\(aoa\) \{[\s\S]*?\n\}/);
  assert.ok(fnMatch, 'parseCatImportAoa should exist');
  const ctx = {};
  vm.runInNewContext(fnMatch[0], ctx);

  assert.equal(ctx.parseCatImportAoa([]).length, 0);
  assert.equal(ctx.parseCatImportAoa([['', '']]).length, 0);

  const res = ctx.parseCatImportAoa([
    ['一级分类', '二级分类', '三级分类', '分类路径(可选，与前三列二选一)'],
    ['食品饮料', '饮品', '矿泉水', ''],
    ['', '', '', '办公文具/书写工具'],
  ]);
  assert.equal(res.length, 2);
  assert.equal(res[0].level1, '食品饮料');
  assert.equal(res[0].level3, '矿泉水');
  assert.equal(res[1].path, '办公文具/书写工具');

  const res2 = ctx.parseCatImportAoa([['服饰/男装'], ['服饰/女装']]);
  assert.equal(res2.length, 2);
  assert.equal(res2[0].path, '服饰/男装');
});
