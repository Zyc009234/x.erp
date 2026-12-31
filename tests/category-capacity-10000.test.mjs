import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import net from 'node:net';

const ROOT = path.resolve(import.meta.dirname, '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      srv.close(() => resolve(addr.port));
    });
    srv.on('error', reject);
  });
}

async function waitReady(baseUrl, timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${baseUrl}/api/ping`);
      if (r.ok) return;
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('Server failed to start in time');
}

function makeClient(baseUrl) {
  let token = '';
  const setToken = t => { token = t || ''; };
  const req = async (method, urlPath, body) => {
    const headers = { 'content-type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const res = await fetch(`${baseUrl}${urlPath}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  };
  return { req, setToken };
}

function buildHierarchicalCats(totalTarget) {
  // Build deterministic 3-level paths including parent & mid-level nodes
  // so total distinct path count (incl. parents) equals totalTarget exactly.
  const all = new Set();
  const leaves = [];
  for (let l1 = 1; l1 <= 20 && all.size < totalTarget; l1++) {
    const p1 = `大类${String(l1).padStart(2, '0')}`;
    all.add(p1);
    for (let l2 = 1; l2 <= 25 && all.size < totalTarget; l2++) {
      const p2 = `${p1}/中类${String(l2).padStart(2, '0')}`;
      if (all.size + 1 > totalTarget) break;
      all.add(p2);
      for (let l3 = 1; l3 <= 25 && all.size < totalTarget; l3++) {
        if (all.size >= totalTarget) break;
        const p3 = `${p2}/小类${String(l3).padStart(2, '0')}`;
        all.add(p3);
        leaves.push(p3);
      }
    }
  }
  return { all: [...all], leaves };
}

test('category capacity 10000: limits, multi-batch scale, SKU independence, reports, backup/restore & batch-delete', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-catcap-'));
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, [
    path.join(ROOT, 'src/server.js'),
    '--data', dataDir,
    '--port', String(port),
    '--host', '127.0.0.1',
    '--no-open',
  ], {
    env: {
      ...process.env,
      ERP_DATA: dataDir,
      ERP_HOST: '127.0.0.1',
      XERP_NO_DEMO: '1',
      XERP_ADMIN_PASSWORD: 'TestPassword123!',
      TZ: 'Asia/Shanghai',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  t.after(async () => {
    proc.kill('SIGTERM');
    await new Promise(r => {
      proc.once('exit', r);
      setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} r(); }, 2000);
    });
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  await waitReady(baseUrl);
  const { req, setToken } = makeClient(baseUrl);

  const login = await req('POST', '/api/login', { username: 'admin', password: 'TestPassword123!' });
  assert.equal(login.status, 200, `login failed: ${login.text}`);
  setToken(login.json.token);

  const getCats = async () => (await req('GET', '/api/data')).json.settings.categories;
  const getProds = async () => (await req('GET', '/api/data')).json.data.products;

  await t.test('exposes META.categoryLimits cleanly without modifying settings snapshot', async () => {
    const r = await req('GET', '/api/data');
    assert.equal(r.status, 200);
    assert.deepEqual(r.json?.meta?.categoryLimits, {
      maxTotal: 10000,
      maxImportBatch: 2000,
      maxBatchDelete: 1000,
    });
  });

  await t.test('rejects single-batch import of 2001 rows distinguishing batch limit vs total limit', async () => {
    const rows = Array.from({ length: 2001 }, (_, i) => `批次超限测试/子${i + 1}`);
    const r = await req('POST', '/api/categories/import', { rows, dryRun: true });
    assert.equal(r.status, 400);
    const msg = r.json?.error || r.text;
    assert.match(msg, /2000/, 'must mention single batch limit 2000');
    assert.match(msg, /10000/, 'must mention total category limit 10000');
  });

  await t.test('supports 1000 -> 1001 and 2008 scale with duplicate parents and same-leaf different paths', async () => {
    const { all: cats1000 } = buildHierarchicalCats(1000);
    assert.equal(cats1000.length, 1000);
    const put1000 = await req('PUT', '/api/categories', { list: cats1000 });
    assert.equal(put1000.status, 200, put1000.text);
    assert.equal(put1000.json.categories.length, 1000);

    // 1000 -> 1001 via import (with duplicate parent rows included)
    const imp1001 = await req('POST', '/api/categories/import', {
      rows: ['大类01', '大类01/中类01', '甲组/阀门'],
      dryRun: false,
    });
    assert.equal(imp1001.status, 200, imp1001.text);
    // Adds 甲组 and 甲组/阀门 -> 1002 total
    assert.equal(imp1001.json.categories.length, 1002);

    // Add same-leaf different-path 乙组/阀门 -> distinct valid path
    const impDupLeaf = await req('POST', '/api/categories/import', {
      rows: ['乙组/阀门'],
      dryRun: true,
    });
    assert.equal(impDupLeaf.status, 200);
    assert.equal(impDupLeaf.json.maxCategories, 10000);
    assert.equal(impDupLeaf.json.maxBatchRows, 2000);
    assert.equal(impDupLeaf.json.projectedTotal, 1004);

    // Jump straight to 2008 total categories (customer scenario)
    const { all: cats2008 } = buildHierarchicalCats(2008);
    assert.equal(cats2008.length, 2008);
    // Replace 2 leaves with same-leaf different-path pairs
    cats2008[cats2008.length - 1] = '大类01/中类01/共用阀门';
    cats2008[cats2008.length - 2] = '大类02/中类01/共用阀门';
    const put2008 = await req('PUT', '/api/categories', { list: cats2008 });
    assert.equal(put2008.status, 200, put2008.text);
    assert.equal(put2008.json.categories.length, 2008);
    assert.ok(put2008.json.categories.includes('大类01/中类01/共用阀门'));
    assert.ok(put2008.json.categories.includes('大类02/中类01/共用阀门'));

    // Verify SKU/product import into 2008-category catalog works and reports stay consistent
    const pRes = await req('POST', '/api/products', {
      sku: 'CAP-TEST-001',
      name: '容量测试阀门A',
      category: '大类01/中类01/共用阀门',
      unit: '个',
      cost: 12.5,
      price: 20,
    });
    assert.equal(pRes.status, 200, pRes.text);
    const pRes2 = await req('POST', '/api/products', {
      sku: 'CAP-TEST-002',
      name: '容量测试阀门B',
      category: '大类02/中类01/共用阀门',
      unit: '个',
      cost: 15,
      price: 25,
    });
    assert.equal(pRes2.status, 200, pRes2.text);

    assert.equal((await getCats()).length, 2008);

    const rep1 = await req('GET', '/api/reports/inventory-overview');
    assert.equal(rep1.status, 200, rep1.text);
    const rep2 = await req('GET', '/api/reports/material-summary');
    assert.equal(rep2.status, 200, rep2.text);
  });

  await t.test('categorySkuRules accepts > 1000 rules without artificial cap', async () => {
    const rules = {};
    for (let i = 1; i <= 1050; i++) {
      rules[`规则类${i}`] = { skuMode: 'custom', prefix: `R${i}`, digits: 5, startNo: 1 };
    }
    const r = await req('PUT', '/api/categories/rules', { rules });
    assert.equal(r.status, 200, r.text);
    const got = r.json?.rules || r.json?.categorySkuRules || {};
    assert.equal(Object.keys(got).length, 1050);
    // Clear rules back so later tests start tidy
    const clr = await req('PUT', '/api/categories/rules', { rules: {} });
    assert.equal(clr.status, 200);
  });

  await t.test('backup and restore roundtrip preserves 2008 categories and products', async () => {
    const bk = await req('GET', '/api/backup');
    assert.equal(bk.status, 200, bk.text);
    const bkCats = bk.json?.data?.settings?.categories || bk.json?.settings?.categories;
    assert.equal(bkCats?.length, 2008);
    const rst = await req('POST', '/api/restore', bk.json);
    assert.equal(rst.status, 200, rst.text);
    assert.equal((await getCats()).length, 2008);
    assert.ok((await getProds()).some(p => p.sku === 'CAP-TEST-001'));
  });

  await t.test('multi-batch import reaches 5000 and 10000 fast, then rejects 10001 across all write paths', async () => {
    // Reset categories to a single root then grow cleanly via 2000-row batches to exactly 10000
    const { all: full10000 } = buildHierarchicalCats(10000);
    assert.equal(full10000.length, 10000);

    // First clear down to 0 custom categories (keep 2 used by test products as base)
    const basePut = await req('PUT', '/api/categories', { list: [] });
    assert.equal(basePut.status, 200, basePut.text);

    // Build 10000 total INCLUDING the 2 product categories
    const seed = full10000.filter(c => c !== '大类01/中类01/共用阀门' && c !== '大类02/中类01/共用阀门');
    const keepCount = 10000 - 2;
    const targetList = seed.slice(0, keepCount);
    // Ensure parents exist for the 2 product categories (they are already in 大类01/中类01 and 大类02/中类01)
    assert.ok(targetList.includes('大类01/中类01'));
    assert.ok(targetList.includes('大类02/中类01'));

    // Test multi-batch import reaching 5000 first
    const batch1 = targetList.slice(0, 2000);
    const batch2 = targetList.slice(2000, 4000);
    const batch3 = targetList.slice(4000, 4998);
    const t0 = Date.now();
    const b1 = await req('POST', '/api/categories/import', { rows: batch1, dryRun: false });
    const dt1 = Date.now() - t0;
    assert.equal(b1.status, 200, b1.text);
    assert.ok(dt1 < 10000, `batch1 took too long: ${dt1}ms`);
    const b2 = await req('POST', '/api/categories/import', { rows: batch2, dryRun: false });
    assert.equal(b2.status, 200, b2.text);
    const b3 = await req('POST', '/api/categories/import', { rows: batch3, dryRun: false });
    assert.equal(b3.status, 200, b3.text);
    assert.equal(b3.json.categories.length, 5000);

    // Verify batch-delete: 1001 rejected, deleting 500 unreferenced leaves at 5000 scale is fast and protects referenced categories
    const overDel = await req('POST', '/api/categories/batch-delete', {
      names: Array.from({ length: 1001 }, (_, i) => `不存在${i}`),
    });
    assert.equal(overDel.status, 400);
    assert.match(overDel.json?.error || overDel.text, /1000/);

    const leafToDelete = b3.json.categories.filter(c =>
      c.split('/').length === 3 &&
      c !== '大类01/中类01/共用阀门' &&
      c !== '大类02/中类01/共用阀门'
    ).slice(0, 500);
    const delSet = [...leafToDelete, '大类01/中类01/共用阀门', '大类01'];
    const td = Date.now();
    const delRes = await req('POST', '/api/categories/batch-delete', { names: delSet });
    const dtd = Date.now() - td;
    assert.equal(delRes.status, 200, delRes.text);
    assert.equal(delRes.json.deletedCount, 500);
    assert.equal(delRes.json.failedCount, 2, 'must protect referenced category and parent with children');
    assert.ok(dtd < 5000, `batch-delete 500 at 5000 scale took too long: ${dtd}ms`);

    // Now set exact 10,000 categories via PUT /api/categories (including the 2 product categories)
    const exact10000 = [...targetList, '大类01/中类01/共用阀门', '大类02/中类01/共用阀门'];
    assert.equal(exact10000.length, 10000);
    const put10k = await req('PUT', '/api/categories', { list: exact10000 });
    assert.equal(put10k.status, 200, put10k.text);
    assert.equal(put10k.json.categories.length, 10000);

    // 1) Reject 10,001 on PUT /api/categories
    const overPut = await req('PUT', '/api/categories', { list: [...exact10000, '超限分类10001'] });
    assert.equal(overPut.status, 400);
    assert.match(overPut.json?.error || overPut.text, /10000/);

    // 2) Reject 10,001 on POST /api/categories/import (dryRun & commit)
    const overImpDry = await req('POST', '/api/categories/import', { rows: ['超限导入10001'], dryRun: true });
    assert.equal(overImpDry.status, 400);
    assert.match(overImpDry.json?.error || overImpDry.text, /10000/);

    const overImpCommit = await req('POST', '/api/categories/import', { rows: ['超限导入10001'], dryRun: false });
    assert.equal(overImpCommit.status, 400);
    assert.match(overImpCommit.json?.error || overImpCommit.text, /10000/);

    // 3) Reject 10,001 on POST /api/products/import/preview & commit
    const prodImpRows = [{ sku: 'OVER-SKU-1', name: '超限分类测试商品', category: '全新超限顶层分类', unit: '个', cost: 1, price: 2 }];
    const overProdPre = await req('POST', '/api/products/import/preview', {
      rows: prodImpRows,
      update: false,
      categoryResolutions: { '全新超限顶层分类': { action: 'create', target: '全新超限顶层分类' } },
    });
    assert.equal(overProdPre.status, 200, overProdPre.text);
    assert.equal(overProdPre.json.canConfirm, false);
    assert.match(overProdPre.json.categoryLimitError || '', /10000/);

    const overProdCom = await req('POST', '/api/products/import', {
      rows: prodImpRows,
      update: false,
      categoryResolutions: { '全新超限顶层分类': { action: 'create', target: '全新超限顶层分类' } },
    });
    assert.equal(overProdCom.status, 400);
    assert.match(overProdCom.json?.error || overProdCom.text, /10000/);

    // 4) Full backup restore still enforces integrity checks & safety ceiling (100,000), leaving live 10,000 ledger intact
    const bk10k = await req('GET', '/api/backup');
    assert.equal(bk10k.status, 200);
    const incomplete = JSON.parse(JSON.stringify(bk10k.json));
    (incomplete.data?.settings || incomplete.settings).categories = [...exact10000, '备份超限10001'];
    delete incomplete.data.products;
    const incRst = await req('POST', '/api/restore', incomplete);
    assert.equal(incRst.status, 400);

    const overCeiling = JSON.parse(JSON.stringify(bk10k.json));
    const overCeilingCats = Array.from({ length: 100001 }, (_, i) => `C${i + 1}`);
    (overCeiling.data?.settings || overCeiling.settings).categories = overCeilingCats;
    const overRst = await req('POST', '/api/restore', overCeiling);
    assert.equal(overRst.status, 400);
    assert.match(overRst.json?.error || overRst.text, /100000/);
    assert.equal((await getCats()).length, 10000);
  });

  await t.test('rejects 10001 on rematch-products create action and confirms >1000 SKUs are not capped', async () => {
    const cats = await getCats();
    const removable = cats.filter(c => c.split('/').length === 3 && !c.includes('共用阀门')).slice(0, 1);
    const afterPut = await req('PUT', '/api/categories', { list: cats.filter(c => c !== removable[0]) });
    assert.equal(afterPut.status, 200);
    assert.equal(afterPut.json.categories.length, 9999);

    const rmRes = await req('POST', '/api/categories/rematch-products', {
      dryRun: false,
      selections: [
        { rawCategory: '旧未归类A', action: 'create', target: '旧未归类A' },
        { rawCategory: '旧未归类B', action: 'create', target: '旧未归类B' },
      ],
    });
    assert.notEqual(rmRes.status, 500);
    const afterRm = await getCats();
    assert.ok(afterRm.length <= 10000);

    // Verify > 1,000 SKUs/products import cleanly under existing categories (SKU count not capped)
    const skuRows = Array.from({ length: 1050 }, (_, i) => ({
      sku: `BULK-SKU-${String(i + 1).padStart(4, '0')}`,
      name: `大批量测试商品${i + 1}`,
      category: '大类01/中类01/共用阀门',
      unit: '个',
      cost: 10,
      price: 15,
    }));
    const skuImp = await req('POST', '/api/products/import', { rows: skuRows, update: false });
    assert.equal(skuImp.status, 200, skuImp.text);
    const totalProds = (await getProds()).length;
    assert.ok(totalProds >= 1052, `expected >= 1052 products, got ${totalProds}`);
  });
});

test('Branch 4 (Z 20:49): 10k cap counts true unique categories; rename & single delete work at full 10,000 capacity with products attached', async (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-catcap-b4-'));
  const port = await freePort();
  const baseUrl = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, [
    path.join(ROOT, 'src', 'server.js'),
    '--data', dataDir, '--host', '127.0.0.1', '--port', String(port),
  ], {
    env: { ...process.env, TZ: 'Asia/Shanghai', XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
    stdio: 'ignore',
  });
  t.after(() => {
    try { proc.kill('SIGTERM'); } catch {}
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  });
  await waitReady(baseUrl);
  const { req, setToken } = makeClient(baseUrl);
  const loginRes = await req('POST', '/api/login', { username: 'admin', password: 'admin123' });
  assert.equal(loginRes.status, 200);
  setToken(loginRes.json.token);

  const { all: cats10k, leaves } = buildHierarchicalCats(10000);
  assert.equal(cats10k.length, 10000);
  const rInit = await req('PUT', '/api/categories', { list: cats10k });
  assert.equal(rInit.status, 200, rInit.text);
  assert.equal(rInit.json.categories.length, 10000);

  // Attach products to categories so raw (s.categories.length + products.length) > 10000
  const leafA = leaves[0];
  const leafB = leaves[1];
  const p1 = await req('POST', '/api/products', { sku: 'CAP-P1', name: '满容测试甲', unit: '件', category: leafA, cost: 10 });
  const p2 = await req('POST', '/api/products', { sku: 'CAP-P2', name: '满容测试乙', unit: '件', category: leafB, cost: 20 });
  assert.equal(p1.status, 200, p1.text);
  assert.equal(p2.status, 200, p2.text);

  // 1) 10,001 raw list entries containing duplicates of existing categories (true unique === 10,000) -> 200!
  const dupList = [...cats10k, leafA, leafB, leafA];
  assert.equal(dupList.length, 10003);
  const rDupOk = await req('PUT', '/api/categories', { list: dupList });
  assert.equal(rDupOk.status, 200, rDupOk.text);
  assert.equal(rDupOk.json.categories.length, 10000);

  // 2) Adding 10,001st TRUE unique category -> 400!
  const rAddOver = await req('PUT', '/api/categories', { list: [...cats10k, '溢出新分类'] });
  assert.equal(rAddOver.status, 400);

  // 3) Rename at full 10,000 capacity (same parent, keeps unique=10,000) -> 200, product synced!
  const renamedLeafA = `${leafA}改`;
  const rRenOk = await req('PUT', '/api/categories', { rename: { from: leafA, to: renamedLeafA } });
  assert.equal(rRenOk.status, 200, rRenOk.text);
  assert.equal(rRenOk.json.categories.length, 10000);
  assert.equal(rRenOk.json.changed, 1);
  const dAfterRen = await req('GET', '/api/data');
  assert.equal(dAfterRen.json.data.products.find(x => x.id === p1.json.id).category, renamedLeafA);

  // 4) Rename into brand-new uncreated parent (would create 10,001 unique) -> 400!
  const rRenOver = await req('PUT', '/api/categories', { rename: { from: renamedLeafA, to: '全新父级/越界子级' } });
  assert.equal(rRenOver.status, 400);

  // 5) Single delete at full 10,000 capacity (with product attached) -> 200, unique drops to 9,999, product becomes uncategorized!
  const rDelOk = await req('PUT', '/api/categories', { remove: leafB });
  assert.equal(rDelOk.status, 200, rDelOk.text);
  assert.equal(rDelOk.json.categories.length, 9999);
  assert.equal(rDelOk.json.changed, 1);
  const dAfterDel = await req('GET', '/api/data');
  assert.equal(dAfterDel.json.data.products.find(x => x.id === p2.json.id).category, '');
});

test('Branch 4 (Z 22:02): product custom category cap parity at 10k and non-increasing management on historical over-cap ledger (10,003)', async (t) => {
  const { DatabaseSync } = await import('node:sqlite');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-catcap-z22-'));
  const startProc = async () => {
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const proc = spawn(process.execPath, [
      path.join(ROOT, 'src', 'server.js'),
      '--data', dataDir, '--host', '127.0.0.1', '--port', String(port),
    ], { stdio: 'ignore', env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' } });
    await waitReady(baseUrl);
    const { req, setToken } = makeClient(baseUrl);
    const login = await req('POST', '/api/login', { username: 'admin', password: 'admin123' });
    assert.equal(login.status, 200);
    setToken(login.json.token);
    const stop = async () => {
      if (proc.exitCode === null) {
        await new Promise(resolve => { proc.once('exit', resolve); proc.kill('SIGTERM'); setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 3000); });
      }
    };
    return { proc, req, stop };
  };
  t.after(() => { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {} });

  // Part 1: At exact 10,000 cap, product custom new category is blocked (400), existing category allowed (200)
  const s1 = await startProc();
  t.after(() => s1.stop());
  const cats10k = buildHierarchicalCats(10000).all;
  const leafA = cats10k.find(c => c.split('/').length === 3);
  const leafB = cats10k.find(c => c.split('/').length === 3 && c !== leafA);
  const leafC = cats10k.find(c => c.split('/').length === 3 && c !== leafA && c !== leafB);
  assert.equal((await s1.req('PUT', '/api/categories', { list: cats10k })).status, 200);

  const pExist = await s1.req('POST', '/api/products', { sku: 'CAP-EX1', name: '现有分类品', unit: '件', category: leafA });
  assert.equal(pExist.status, 200, pExist.text);
  const pNewCat = await s1.req('POST', '/api/products', { sku: 'CAP-NEW1', name: '越界新分类品', unit: '件', category: '全新越界分类10001' });
  assert.equal(pNewCat.status, 400, 'new custom category via product create at 10k MUST be rejected');
  assert.match(pNewCat.json?.error || pNewCat.text, /10000/);
  const pEditNew = await s1.req('PUT', `/api/products/${pExist.json.id}`, { ...pExist.json, category: '全新修改越界分类' });
  assert.equal(pEditNew.status, 400, 'new custom category via product edit at 10k MUST be rejected');
  const pEditSame = await s1.req('PUT', `/api/products/${pExist.json.id}`, { ...pExist.json, name: '现有分类品-改名' });
  assert.equal(pEditSame.status, 200, pEditSame.text);
  await s1.stop();

  // Part 2: Inject historical over-cap ledger (10,003 unique categories) directly into SQLite meta.settings
  const dbFiles = fs.readdirSync(dataDir).filter(f => f.endsWith('.db'));
  assert.ok(dbFiles.length > 0, 'expected sqlite db file');
  const sq = new DatabaseSync(path.join(dataDir, dbFiles[0]));
  const row = sq.prepare("SELECT value FROM meta WHERE key='settings'").get();
  const settingsObj = JSON.parse(row.value);
  settingsObj.categories = [...cats10k, '历史超额分类1', '历史超额分类2', '历史超额分类3'];
  sq.prepare("UPDATE meta SET value=? WHERE key='settings'").run(JSON.stringify(settingsObj));
  sq.close();

  const s2 = await startProc();
  t.after(() => s2.stop());

  // Editing existing product keeping its category MUST succeed on over-cap ledger
  const pKeep = await s2.req('PUT', `/api/products/${pExist.json.id}`, { ...pExist.json, name: '超额账套保分类编辑' });
  assert.equal(pKeep.status, 200, pKeep.text);

  // Adding a brand-new category via product create MUST fail (10003 -> 10004)
  const pOverAdd = await s2.req('POST', '/api/products', { sku: 'CAP-OVER', name: '超额新增', unit: '件', category: '历史超额分类4' });
  assert.equal(pOverAdd.status, 400);

  // Adding via list MUST fail (10003 -> 10004)
  const rListAdd = await s2.req('PUT', '/api/categories', { list: [...settingsObj.categories, '历史超额分类4'] });
  assert.equal(rListAdd.status, 400);

  // Rename into brand-new uncreated parent MUST fail (10003 -> 10004+)
  const rRenGrow = await s2.req('PUT', '/api/categories', { rename: { from: '历史超额分类1', to: '全新父级X/子级Y' } });
  assert.equal(rRenGrow.status, 400);

  // Non-increasing rename (10003 -> 10003) MUST succeed!
  const rRenSame = await s2.req('PUT', '/api/categories', { rename: { from: leafA, to: `${leafA}改` } });
  assert.equal(rRenSame.status, 200, rRenSame.text);
  assert.equal(rRenSame.json.categories.length, 10003);
  assert.equal(rRenSame.json.changed, 1);

  // Merge two existing categories via rename (10003 -> 10002) MUST succeed!
  const rMerge = await s2.req('PUT', '/api/categories', { rename: { from: `${leafA}改`, to: leafB } });
  assert.equal(rMerge.status, 200, rMerge.text);
  assert.equal(rMerge.json.categories.length, 10002);
  assert.equal(rMerge.json.changed, 1);

  // Single delete (10002 -> 10001) MUST succeed!
  const rDel = await s2.req('PUT', '/api/categories', { remove: leafC });
  assert.equal(rDel.status, 200, rDel.text);
  assert.equal(rDel.json.categories.length, 10001);

  // List prune (10001 -> 10000) MUST succeed!
  const rPrune = await s2.req('PUT', '/api/categories', { list: rDel.json.categories.filter(c => c !== '历史超额分类3') });
  assert.equal(rPrune.status, 200, rPrune.text);
  assert.equal(rPrune.json.categories.length, 10000);
});

test('R2 category cap parity: POST /api/products/variants enforces 10,000 cap & fresh empty ledger restores 10,003-category backup', async (t) => {
  const startCapServer = async (prefix) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const proc = spawn(process.execPath, [
      path.join(ROOT, 'src', 'server.js'),
      '--data', dataDir, '--host', '127.0.0.1', '--port', String(port),
    ], { stdio: 'ignore', env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' } });
    t.after(async () => {
      if (proc.exitCode === null) {
        await new Promise(resolve => { proc.once('exit', resolve); proc.kill('SIGTERM'); setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 3000); });
      }
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
    });
    await waitReady(baseUrl);
    const { req, setToken } = makeClient(baseUrl);
    const login = await req('POST', '/api/login', { username: 'admin', password: 'admin123' });
    assert.equal(login.status, 200);
    setToken(login.json.token);
    return { req };
  };

  // Build a valid 10,003-category backup from a clean server, then restore into a brand-new empty server
  const sA = await startCapServer('xerp-catcap-r2a-');
  const { all: cats10k, leaves } = buildHierarchicalCats(10000);
  const rSet = await sA.req('PUT', '/api/categories', { list: cats10k });
  assert.equal(rSet.status, 200, rSet.text);

  // 1) POST /api/products/variants with a NEW category at 10,000 MUST be blocked (400)
  const rVarNew = await sA.req('POST', '/api/products/variants', {
    baseSku: 'VAR-OVER',
    baseName: '超限变体',
    colors: '黑,白',
    unit: '件',
    category: '全新变体超限分类',
  });
  assert.equal(rVarNew.status, 400, rVarNew.text);
  assert.match(rVarNew.json?.error || rVarNew.text, /10000/);

  // 2) POST /api/products/variants using an EXISTING category at 10,000 MUST succeed (200)
  const rVarExist = await sA.req('POST', '/api/products/variants', {
    baseSku: 'VAR-OK',
    baseName: '合法变体',
    colors: '黑,白',
    unit: '件',
    category: leaves[0],
  });
  assert.equal(rVarExist.status, 200, rVarExist.text);
  assert.equal(rVarExist.json.createdCount, 2);

  // 3) Create a 10,003-category historical backup & restore into a brand-new EMPTY ledger -> 200!
  const bk = await sA.req('GET', '/api/backup');
  assert.equal(bk.status, 200, bk.text);
  const over10003 = [...cats10k, '历史迁移分类1', '历史迁移分类2', '历史迁移分类3'];
  const histBk = JSON.parse(JSON.stringify(bk.json));
  (histBk.data?.settings || histBk.settings).categories = over10003;

  const sEmpty = await startCapServer('xerp-catcap-r2b-');
  const rRst = await sEmpty.req('POST', '/api/restore', histBk);
  assert.equal(rRst.status, 200, rRst.text);
  const rCatsAfter = await sEmpty.req('GET', '/api/data');
  assert.equal((rCatsAfter.json.settings || rCatsAfter.json.data?.settings).categories.length, 10003);

  // 4) Subsequent growth on restored 10,003-category ledger MUST be blocked (product, variant, list)
  const rGrowProd = await sEmpty.req('POST', '/api/products', { sku: 'OVER-P', name: '超额商品', unit: '件', category: '历史迁移新增4' });
  assert.equal(rGrowProd.status, 400);
  const rGrowVar = await sEmpty.req('POST', '/api/products/variants', { baseSku: 'OVER-V', baseName: '超额变体', colors: '红', unit: '件', category: '历史迁移新增4' });
  assert.equal(rGrowVar.status, 400);
  const rGrowList = await sEmpty.req('PUT', '/api/categories', { list: [...over10003, '历史迁移新增4'] });
  assert.equal(rGrowList.status, 400);

  // 5) Non-increasing rename & delete on restored 10,003-category ledger MUST succeed (200)
  const rRen = await sEmpty.req('PUT', '/api/categories', { rename: { from: '历史迁移分类1', to: '历史迁移分类1改' } });
  assert.equal(rRen.status, 200, rRen.text);
  assert.equal(rRen.json.categories.length, 10003);
  const rDel = await sEmpty.req('PUT', '/api/categories', { remove: '历史迁移分类2' });
  assert.equal(rDel.status, 200, rDel.text);
  assert.equal(rDel.json.categories.length, 10002);
});

test('Branch 4 (Z 23:42): populated/pruned 9,999-category ledger restores pre-cleanup 10,001-category full backup while keeping routine caps, RBAC, and integrity checks', async (t) => {
  const startCapServer = async (prefix) => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    const port = await freePort();
    const baseUrl = `http://127.0.0.1:${port}`;
    const proc = spawn(process.execPath, [
      path.join(ROOT, 'src', 'server.js'),
      '--data', dataDir, '--host', '127.0.0.1', '--port', String(port),
    ], { stdio: 'ignore', env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' } });
    t.after(async () => {
      if (proc.exitCode === null) {
        await new Promise(resolve => { proc.once('exit', resolve); proc.kill('SIGTERM'); setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 3000); });
      }
      try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
    });
    await waitReady(baseUrl);
    const { req, setToken } = makeClient(baseUrl);
    const login = await req('POST', '/api/login', { username: 'admin', password: 'admin123' });
    assert.equal(login.status, 200);
    setToken(login.json.token);
    return { req, baseUrl, dataDir };
  };

  const s = await startCapServer('xerp-catcap-z2342-');
  const { all: cats10k, leaves } = buildHierarchicalCats(10000);
  const rInit = await s.req('PUT', '/api/categories', { list: cats10k });
  assert.equal(rInit.status, 200, rInit.text);

  // Attach products so the ledger is populated
  const p1 = await s.req('POST', '/api/products', { sku: 'Z2342-P1', name: '历史主商品', unit: '件', category: leaves[0], cost: 12 });
  assert.equal(p1.status, 200, p1.text);

  // Build authentic 10,001-category historical snapshot and restore to establish the pre-cleanup 10,001 ledger
  const seedBk = await s.req('GET', '/api/backup');
  assert.equal(seedBk.status, 200, seedBk.text);
  const cats10001 = [...cats10k, '历史超额保留类10001'];
  const histSeed = JSON.parse(JSON.stringify(seedBk.json));
  (histSeed.data?.settings || histSeed.settings).categories = cats10001;
  const rSeed = await s.req('POST', '/api/restore', histSeed);
  assert.equal(rSeed.status, 200, rSeed.text);

  // Take authentic full backup from the live 10,001-category populated ledger
  const bk10001Res = await s.req('GET', '/api/backup');
  assert.equal(bk10001Res.status, 200, bk10001Res.text);
  const bk10001 = bk10001Res.json;
  assert.equal((bk10001.settings || bk10001.data?.settings).categories.length, 10001);

  // Routine growth 10,001 -> 10,002 blocked before cleanup
  assert.equal((await s.req('POST', '/api/products', { sku: 'Z2342-PRE-OVER', name: '预超额', unit: '件', category: '新增10002' })).status, 400);

  // Prune populated ledger from 10,001 down to 9,999 (keep product Z2342-P1 intact)
  const removable = leaves.slice(-1)[0];
  const pruned9999 = cats10001.filter(c => c !== '历史超额保留类10001' && c !== removable);
  assert.equal(pruned9999.length, 9999);
  const rPrune = await s.req('PUT', '/api/categories', { list: pruned9999 });
  assert.equal(rPrune.status, 200, rPrune.text);
  assert.equal(rPrune.json.categories.length, 9999);

  // At 9,999: routine add to 10,000 succeeds, 10,001 blocked on list/product/variant
  const rTo10k = await s.req('PUT', '/api/categories', { list: [...pruned9999, '日常新增10000'] });
  assert.equal(rTo10k.status, 200, rTo10k.text);
  assert.equal((await s.req('PUT', '/api/categories', { list: [...pruned9999, '日常新增10000', '日常超额10001'] })).status, 400);
  assert.equal((await s.req('POST', '/api/products', { sku: 'Z2342-P-CAP', name: '触顶商品', unit: '件', category: '日常超额10001' })).status, 400);
  assert.equal((await s.req('POST', '/api/products/variants', { baseSku: 'Z2342-V-CAP', baseName: '触顶变体', colors: '红', unit: '件', category: '日常超额10001' })).status, 400);
  // Return to 9,999 populated state
  const rBack9999 = await s.req('PUT', '/api/categories', { list: pruned9999 });
  assert.equal(rBack9999.status, 200, rBack9999.text);
  assert.equal(rBack9999.json.categories.length, 9999);

  // Non-admin user MUST still be denied POST /api/restore (403)
  const rolesRes = await s.req('GET', '/api/roles');
  assert.equal(rolesRes.status, 200, rolesRes.text);
  const nonAdminRole = (rolesRes.json || []).find(r => r.id !== 'admin' && r.name !== '管理员');
  const createUserRes = await s.req('POST', '/api/users', { username: 'staffz', name: '普通员工', password: 'Password123!', ...(nonAdminRole ? { roleId: nonAdminRole.id } : {}) });
  assert.equal(createUserRes.status, 200, createUserRes.text);
  const staffClient = makeClient(s.baseUrl);
  const staffLogin = await staffClient.req('POST', '/api/login', { username: 'staffz', password: 'Password123!' });
  assert.equal(staffLogin.status, 200, staffLogin.text);
  staffClient.setToken(staffLogin.json.token);
  const staffRst = await staffClient.req('POST', '/api/restore', bk10001);
  assert.equal(staffRst.status, 403, staffRst.text);

  // Incomplete/corrupted 10,001 backup MUST still be rejected (400) without modifying 9,999 live ledger
  const badBk = JSON.parse(JSON.stringify(bk10001));
  delete badBk.data.finance;
  assert.equal((await s.req('POST', '/api/restore', badBk)).status, 400);
  const dataBefore = await s.req('GET', '/api/data');
  assert.equal((dataBefore.json.settings || dataBefore.json.data?.settings).categories.length, 9999);

  // Admin restores pre-cleanup 10,001-category full backup onto populated 9,999-category ledger -> 200!
  const okRst = await s.req('POST', '/api/restore', bk10001);
  assert.equal(okRst.status, 200, okRst.text);
  const dataAfter = await s.req('GET', '/api/data');
  const restoredCats = (dataAfter.json.settings || dataAfter.json.data?.settings).categories;
  assert.equal(restoredCats.length, 10001);
  assert.ok(restoredCats.includes('历史超额保留类10001'));
  assert.ok(dataAfter.json.data.products.some(p => p.sku === 'Z2342-P1'));

  // Rollback snapshot exists in dataDir/backups and audit records historical 10001 count
  const backupFiles = fs.readdirSync(path.join(s.dataDir, 'backups'));
  assert.ok(backupFiles.some(f => f.startsWith('pre-restore-') && f.endsWith('.db')), 'expected pre-restore rollback snapshot');
  const auditRes = await s.req('GET', '/api/audit?limit=20');
  assert.equal(auditRes.status, 200);
  const restoreAudit = (auditRes.json || []).find(a => a.action === '导入备份');
  assert.ok(restoreAudit && /10001/.test(restoreAudit.detail || ''), `expected audit note mentioning 10001, got ${JSON.stringify(restoreAudit)}`);

  // Routine growth 10,001 -> 10,002 MUST remain blocked across all routine mutation endpoints
  assert.equal((await s.req('POST', '/api/products', { sku: 'Z2342-OVER-P', name: '超限商品', unit: '件', category: '新增10002' })).status, 400);
  assert.equal((await s.req('POST', '/api/products/variants', { baseSku: 'Z2342-OVER-V', baseName: '超限变体', colors: '蓝', unit: '件', category: '新增10002' })).status, 400);
  assert.equal((await s.req('PUT', '/api/categories', { list: [...cats10001, '新增10002'] })).status, 400);
  assert.equal((await s.req('POST', '/api/categories/import', { rows: [{ path: '新增10002' }], dryRun: false })).status, 400);
  assert.equal((await s.req('POST', '/api/products/import', { rows: [{ sku: 'Z2342-IMP-OVER', name: '导入超限', unit: '件', category: '新增10002' }], update: false, categoryResolutions: { '新增10002': { action: 'create', target: '新增10002' } } })).status, 400);

  // Creating a product under an existing category still succeeds (200)
  assert.equal((await s.req('POST', '/api/products', { sku: 'Z2342-EXIST-OK', name: '既有分类正常商品', unit: '件', category: leaves[0] })).status, 200);

  // Non-increasing rename (10001 -> 10001) and delete (10001 -> 10000) still succeed (200)
  const rRen = await s.req('PUT', '/api/categories', { rename: { from: '历史超额保留类10001', to: '历史超额保留类10001改' } });
  assert.equal(rRen.status, 200, rRen.text);
  assert.equal(rRen.json.categories.length, 10001);
  const rDel = await s.req('PUT', '/api/categories', { remove: '历史超额保留类10001改' });
  assert.equal(rDel.status, 200, rDel.text);
  assert.equal(rDel.json.categories.length, 10000);
});
