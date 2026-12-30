import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.js');

async function startServer(t, { dir = null, extraEnv = {} } = {}) {
  const dataDir = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-catsku-'));
  const ownsDir = !dir;
  const port = 46000 + Math.floor(Math.random() * 1500);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dataDir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '', ...extraEnv },
  });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString(); });
  const stop = async () => {
    if (child.exitCode === null) {
      await new Promise(resolve => {
        child.once('exit', resolve);
        try { child.kill('SIGTERM'); } catch { resolve(); }
        setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000);
      });
    }
  };
  t.after(async () => {
    await stop();
    if (ownsDir) { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {} }
  });
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) { ready = true; break; } } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(ready, `server failed to start: ${stderr}`);
  const req = async (method, p, body, token) => {
    const h = { 'Content-Type': 'application/json' };
    if (token) h.Authorization = 'Bearer ' + token;
    const res = await fetch(base + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, data, text };
  };
  const login = async (username, password) => {
    const r = await req('POST', '/api/login', { username, password });
    assert.equal(r.status, 200, `login ${username} failed: ${r.text}`);
    return r.data.token;
  };
  const adminToken = await login('admin', 'admin123');
  return { req, login, adminToken, dataDir, base, stop };
}

const todayStr = () => {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

test('1. Default unconfigured behavior stays 100% backward compatible', async t => {
  const { req, adminToken } = await startServer(t);
  const p1 = await req('POST', '/api/products', { name: '普通无规则商品', unit: '个' }, adminToken);
  assert.equal(p1.status, 200, p1.text);
  const dCompact = todayStr().replace(/-/g, '');
  assert.equal(p1.data.sku, `P${dCompact}-001`);

  const pv = await req('POST', '/api/products/sku-preview?category=工具', undefined, adminToken);
  assert.equal(pv.status, 404); // route is GET
  const prev = await req('GET', '/api/products/sku-preview?category=' + encodeURIComponent('工具'), undefined, adminToken);
  assert.equal(prev.status, 200);
  assert.equal(prev.data.ruleMatched, false);
  assert.equal(prev.data.nextSku, `P${dCompact}-002`);

  // Blank SKU in product import still rejected when no rule applies
  const imp = await req('POST', '/api/products/import/preview', {
    rows: [{ _row: 2, sku: '', name: '空编码导入商品', category: '未配置分类', unit: '个' }],
  }, adminToken);
  assert.equal(imp.status, 200);
  assert.equal(imp.data.rows[0].status, '错误');
  assert.match(imp.data.rows[0].errors.join(';'), /商品编码为空/);

  // Variant creation without baseSku still rejected when no rule applies
  const vr = await req('POST', '/api/products/variants', {
    baseName: '无规则变体', colors: ['黑'], sizes: ['M'], unit: '件', category: '未配置分类',
  }, adminToken);
  assert.equal(vr.status, 400);
  assert.match(vr.text, /请填写基础编码/);
});

test('2. Custom rules, hierarchy inheritance, child override, opt-out, and shared conflict domain', async t => {
  const { req, adminToken } = await startServer(t);
  const d0 = (await req('GET', '/api/data', undefined, adminToken)).data;
  const wh1 = d0.meta.defaultWh;
  const w2 = (await req('POST', '/api/warehouses', { name: '二号库', code: 'W02' }, adminToken)).data;
  const w3 = (await req('POST', '/api/warehouses', { name: '三号库', code: 'W03' }, adminToken)).data;
  assert.ok(w2.id && w3.id && wh1 !== w2.id);

  // Create categories
  const cats = ['原料', '工具', '刀具', '刀具/刀杆', '刀具/配件', '刀具/特殊刀片', '刀具/临时项', '备用刀类'];
  assert.equal((await req('PUT', '/api/categories', { list: cats }, adminToken)).status, 200);

  // Invalid rule validation
  assert.equal((await req('PUT', '/api/categories/rules', { category: '原料', rule: { skuMode: 'custom', prefix: '中文前缀', digits: 6 } }, adminToken)).status, 400);
  assert.equal((await req('PUT', '/api/categories/rules', { category: '原料', rule: { skuMode: 'custom', prefix: 'Y', digits: 13 } }, adminToken)).status, 400);
  assert.equal((await req('PUT', '/api/categories/rules', { category: '原料', rule: { skuMode: 'custom', prefix: 'Y', digits: 2, startNo: 100 } }, adminToken)).status, 400);

  // Configure valid rules
  assert.equal((await req('PUT', '/api/categories/rules', { category: '原料', rule: { skuMode: 'custom', prefix: 'Y', digits: 6, startNo: 1 } }, adminToken)).status, 200);
  assert.equal((await req('PUT', '/api/categories/rules', { category: '工具', rule: { skuMode: 'custom', prefix: 'G', digits: 6, startNo: 1 } }, adminToken)).status, 200);
  assert.equal((await req('PUT', '/api/categories/rules', { category: '刀具', rule: { skuMode: 'custom', prefix: 'D', digits: 6, startNo: 1, whMode: 'custom', defaultWh: w2.id } }, adminToken)).status, 200);
  assert.equal((await req('PUT', '/api/categories/rules', { category: '刀具/特殊刀片', rule: { skuMode: 'custom', prefix: 'TS', digits: 4, startNo: 1, whMode: 'custom', defaultWh: w3.id } }, adminToken)).status, 200);
  assert.equal((await req('PUT', '/api/categories/rules', { category: '刀具/临时项', rule: { skuMode: 'none', whMode: 'none' } }, adminToken)).status, 200);
  // Explicit same conflict domain (case-insensitive d|6)
  assert.equal((await req('PUT', '/api/categories/rules', { category: '备用刀类', rule: { skuMode: 'custom', prefix: 'd', digits: 6, startNo: 1 } }, adminToken)).status, 200);

  // Check preview inheritance & shared domain
  const pvSub = (await req('GET', '/api/products/sku-preview?category=' + encodeURIComponent('刀具/刀杆'), undefined, adminToken)).data;
  assert.equal(pvSub.ruleMatched, true);
  assert.equal(pvSub.inherited, true);
  assert.equal(pvSub.sourceCategory, '刀具');
  assert.equal(pvSub.nextSku, 'D000001');
  assert.equal(pvSub.defaultWh, w2.id);
  assert.equal(pvSub.defaultWhInherited, true);
  assert.ok(pvSub.sharedCategories.includes('刀具'));
  assert.ok(pvSub.sharedCategories.includes('刀具/刀杆'));
  assert.ok(pvSub.sharedCategories.includes('刀具/配件'));
  assert.ok(pvSub.sharedCategories.includes('备用刀类'));

  // Create products across shared domain & override & opt-out
  const cY = (await req('POST', '/api/products', { name: '圆钢', category: '原料', unit: 'kg' }, adminToken)).data;
  assert.equal(cY.sku, 'Y000001');
  const cG = (await req('POST', '/api/products', { name: '扳手', category: '工具', unit: '把' }, adminToken)).data;
  assert.equal(cG.sku, 'G000001');
  const cD1 = (await req('POST', '/api/products', { name: '铣刀', category: '刀具', unit: '把', stock: 3 }, adminToken)).data;
  assert.equal(cD1.sku, 'D000001');
  assert.equal(cD1.wh[w2.id], 3, 'Initial stock should land in category defaultWh w2');
  const cD2 = (await req('POST', '/api/products', { name: 'BT40刀杆', category: '刀具/刀杆', unit: '根', stock: 2 }, adminToken)).data;
  assert.equal(cD2.sku, 'D000002');
  assert.equal(cD2.wh[w2.id], 2, 'Child inherits parent defaultWh w2');
  const cD3 = (await req('POST', '/api/products', { name: '压板螺钉', category: '刀具/配件', unit: '套' }, adminToken)).data;
  assert.equal(cD3.sku, 'D000003');
  const cD4 = (await req('POST', '/api/products', { name: '备用刀', category: '备用刀类', unit: '把' }, adminToken)).data;
  assert.equal(cD4.sku, 'd000004', 'Same conflict domain continues without collision');
  const cTS = (await req('POST', '/api/products', { name: '定制刀片', category: '刀具/特殊刀片', unit: '片', stock: 5 }, adminToken)).data;
  assert.equal(cTS.sku, 'TS0001');
  assert.equal(cTS.wh[w3.id], 5, 'Child overrides defaultWh to w3');
  const cNone = (await req('POST', '/api/products', { name: '临时辅件', category: '刀具/临时项', unit: '个', stock: 4 }, adminToken)).data;
  assert.match(cNone.sku, /^P\d{8}-\d{3}$/, 'Opt-out child falls back to legacy autoSku');
  assert.equal(cNone.wh[wh1], 4, 'Opt-out defaultWh falls back to system defaultWh');
});

test('3. Manual SKU, case-insensitive duplicates, barcode consistency, archived/deleted/renamed non-reuse', async t => {
  const { req, adminToken } = await startServer(t);
  await req('PUT', '/api/categories', { list: ['刀具', '刀具/刀杆'] }, adminToken);
  await req('PUT', '/api/categories/rules', { category: '刀具', rule: { skuMode: 'custom', prefix: 'D', digits: 6, startNo: 1 } }, adminToken);

  // Manual D000015 -> next auto D000016
  const m15 = await req('POST', '/api/products', { sku: 'D000015', name: '手工编码刀具', category: '刀具', unit: '把' }, adminToken);
  assert.equal(m15.status, 200);
  assert.equal(m15.data.sku, 'D000015');

  // Duplicate exact & case-insensitive -> 400 with clear message (matching existing audit-2211 contract)
  const dupExact = await req('POST', '/api/products', { sku: 'D000015', name: '重复', category: '刀具', unit: '把' }, adminToken);
  assert.equal(dupExact.status, 400);
  assert.match(dupExact.text, /D000015.*已存在/);
  const dupCase = await req('POST', '/api/products', { sku: 'd000015', name: '大小写重复', category: '刀具', unit: '把' }, adminToken);
  assert.equal(dupCase.status, 400);

  // Barcode collision: another product has barcode D000016 & unit barcode D000017
  const bcProd = await req('POST', '/api/products', {
    sku: 'OTHER-01', name: '条码占用商品', unit: '个', barcode: 'D000016',
    units: [{ name: '盒', rate: 10, barcode: 'D000017' }],
  }, adminToken);
  assert.equal(bcProd.status, 200, bcProd.text);
  const dupBc = await req('POST', '/api/products', { sku: 'D000016', name: '撞条码', category: '刀具', unit: '把' }, adminToken);
  assert.equal(dupBc.status, 400);
  assert.match(dupBc.text, /条码重复/);

  // Auto-sequencing skips barcode-occupied D000016 and D000017 -> allocates D000018
  const a18 = (await req('POST', '/api/products', { name: '续号18', category: '刀具/刀杆', unit: '根' }, adminToken)).data;
  assert.equal(a18.sku, 'D000018');

  // Archive D000018 -> SKU preserved, next auto is D000019, duplicate manual rejected mentioning 已停用
  assert.equal((await req('POST', '/api/products/batch-retire', { ids: [a18.id], action: 'archive' }, adminToken)).status, 200);
  const dupArch = await req('POST', '/api/products', { sku: 'D000018', name: '撞停用', category: '刀具', unit: '把' }, adminToken);
  assert.equal(dupArch.status, 400);
  assert.match(dupArch.text, /已停用/);
  const a19 = (await req('POST', '/api/products', { name: '续号19', category: '刀具', unit: '把' }, adminToken)).data;
  assert.equal(a19.sku, 'D000019');

  // Delete D000019 -> must NOT be reused; next auto is D000020
  assert.equal((await req('DELETE', '/api/products/' + a19.id, undefined, adminToken)).status, 200);
  const a20 = (await req('POST', '/api/products', { name: '续号20', category: '刀具', unit: '把' }, adminToken)).data;
  assert.equal(a20.sku, 'D000020');

  // Batch delete D000020 -> must NOT be reused; next auto is D000021
  const brDel = await req('POST', '/api/products/batch-retire', { ids: [a20.id], action: 'delete' }, adminToken);
  assert.equal(brDel.status, 200);
  assert.equal(brDel.data.done, 1);
  const a21 = (await req('POST', '/api/products', { name: '续号21', category: '刀具', unit: '把' }, adminToken)).data;
  assert.equal(a21.sku, 'D000021');

  // Rename D000021 -> D000025 -> next auto D000026; historical edit does not alter SKU when changing category
  assert.equal((await req('PUT', '/api/products/' + a21.id, { ...a21, sku: 'D000025', category: '刀具/刀杆' }, adminToken)).status, 200);
  const a26 = (await req('POST', '/api/products', { name: '续号26', category: '刀具', unit: '把' }, adminToken)).data;
  assert.equal(a26.sku, 'D000026');

  // Batch rename SKU checks case-insensitive barcode collision
  const badRename = await req('POST', '/api/products/batch-rename-sku', {
    rows: [{ id: a26.id, oldSku: 'D000026', newSku: 'd000016' }],
  }, adminToken);
  assert.equal(badRename.status, 400);
  assert.match(badRename.text, /冲突/);
});

test('4. Overflow handling (no truncation) and atomic multi-spec variant batch failure', async t => {
  const { req, adminToken } = await startServer(t);
  await req('PUT', '/api/categories', { list: ['短码测试'] }, adminToken);
  await req('PUT', '/api/categories/rules', { category: '短码测试', rule: { skuMode: 'custom', prefix: 'OV', digits: 2, startNo: 98 } }, adminToken);

  const p98 = (await req('POST', '/api/products', { name: '98号', category: '短码测试', unit: '个' }, adminToken)).data;
  assert.equal(p98.sku, 'OV98');

  // Variant batch needing 3 SKUs when only 1 (OV99) remains -> 409, 0 created!
  const vrFail = await req('POST', '/api/products/variants', {
    baseName: '超限变体', category: '短码测试', unit: '个', colors: ['红', '绿', '蓝'],
  }, adminToken);
  assert.equal(vrFail.status, 409);
  assert.match(vrFail.text, /上限.*OV99/);
  const prodsAfterFail = (await req('GET', '/api/data', undefined, adminToken)).data.data.products;
  assert.equal(prodsAfterFail.filter(p => p.category === '短码测试').length, 1, 'No partial variants created');

  const p99 = (await req('POST', '/api/products', { name: '99号', category: '短码测试', unit: '个' }, adminToken)).data;
  assert.equal(p99.sku, 'OV99');

  const prevOv = (await req('GET', '/api/products/sku-preview?category=' + encodeURIComponent('短码测试'), undefined, adminToken)).data;
  assert.equal(prevOv.overflow, true);
  assert.match(prevOv.overflowMessage, /OV99/);

  const p100 = await req('POST', '/api/products', { name: '溢出测试', category: '短码测试', unit: '个' }, adminToken);
  assert.equal(p100.status, 409);
  assert.match(p100.text, /OV99/);
});

test('5. Concurrency atomicity (12 parallel creates) and failed-validation rollback leaves no gaps', async t => {
  const { req, adminToken } = await startServer(t);
  await req('PUT', '/api/categories', { list: ['刀具', '刀具/刀杆', '刀具/配件'] }, adminToken);
  await req('PUT', '/api/categories/rules', { category: '刀具', rule: { skuMode: 'custom', prefix: 'D', digits: 6, startNo: 1 } }, adminToken);

  // Failed create (fractional stock with dec=false) must NOT consume D000001
  const bad = await req('POST', '/api/products', { name: '失败商品', category: '刀具', unit: '把', stock: 1.5, dec: false }, adminToken);
  assert.equal(bad.status, 400);

  const cats = ['刀具', '刀具/刀杆', '刀具/配件'];
  const results = await Promise.all(
    Array.from({ length: 12 }, (_, idx) =>
      req('POST', '/api/products', { name: `并发商品${idx + 1}`, category: cats[idx % 3], unit: '把' }, adminToken)
    )
  );
  assert.ok(results.every(r => r.status === 200), `All 12 concurrent creates must succeed: ${results.map(r => r.status + ':' + r.text).join(',')}`);
  const skus = results.map(r => r.data.sku).sort();
  const expected = Array.from({ length: 12 }, (_, idx) => 'D' + String(idx + 1).padStart(6, '0'));
  assert.deepEqual(skus, expected, '12 concurrent creates must produce exact unique consecutive D000001..D000012');
});

test('6. All entry points: variants, product import (explicit kept, blank auto), stockDoc import, PR import, inline autoCreate', async t => {
  const { req, adminToken } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['dashboard', 'inventory', 'products', 'purchase', 'sales', 'parties', 'reports'] }, adminToken);
  const w2 = (await req('POST', '/api/warehouses', { name: '刀具库', code: 'W02' }, adminToken)).data;
  await req('PUT', '/api/categories', { list: ['刀具', '工具', '无规则类'] }, adminToken);
  await req('PUT', '/api/categories/rules', { category: '刀具', rule: { skuMode: 'custom', prefix: 'D', digits: 6, startNo: 1, whMode: 'custom', defaultWh: w2.id } }, adminToken);
  await req('PUT', '/api/categories/rules', { category: '工具', rule: { skuMode: 'custom', prefix: 'G', digits: 6, startNo: 1 } }, adminToken);

  // 6a. Variants with blank baseSku uses category rule
  const vr = await req('POST', '/api/products/variants', {
    baseName: '套筒', category: '工具', unit: '个', colors: ['铬钒', '发黑'], sizes: ['10mm'],
  }, adminToken);
  assert.equal(vr.status, 200, vr.text);
  assert.deepEqual(vr.data.created.map(x => x.sku), ['G000001', 'G000002']);

  // 6b. Variants with explicit baseSku preserves explicit pattern
  const vrExp = await req('POST', '/api/products/variants', {
    baseSku: 'MY-TL', baseName: '自定义套筒', category: '工具', unit: '个', colors: ['银'], sizes: ['12mm'],
  }, adminToken);
  assert.equal(vrExp.status, 200, vrExp.text);
  assert.equal(vrExp.data.created[0].sku, 'MY-TL-银-12mm');

  // 6c. Product import preview + commit: explicit SKU NEVER replaced; blank SKU under ruled category auto-generates skipping same-batch explicit D000001!
  const impRows = [
    { _row: 2, sku: '', name: '导入自动刀具A', category: '刀具', unit: '把', stock: 3 },
    { _row: 3, sku: 'D000001', name: '导入显式刀具1', category: '刀具', unit: '把', stock: 4 },
    { _row: 4, sku: 'CUSTOM-999', name: '导入显式自定义编码', category: '刀具', unit: '把', stock: 1 },
    { _row: 5, sku: '', name: '导入自动刀具B', category: '刀具', unit: '把', stock: 2 },
  ];
  const prev = (await req('POST', '/api/products/import/preview', { rows: impRows }, adminToken)).data;
  assert.equal(prev.canConfirm, true, JSON.stringify(prev.rows));
  assert.equal(prev.rows[0].autoSku, true);
  assert.equal(prev.rows[0].sku, 'D000002', 'Auto SKU must skip same-batch explicit D000001');
  assert.equal(prev.rows[1].sku, 'D000001', 'Explicit SKU must stay exact');
  assert.equal(prev.rows[2].sku, 'CUSTOM-999', 'Explicit custom SKU must stay exact');
  assert.equal(prev.rows[3].sku, 'D000003');
  assert.equal(prev.rows[0].whId, w2.id, 'Blank wh should default to category defaultWh w2');

  const impCommit = await req('POST', '/api/products/import', { rows: impRows }, adminToken);
  assert.equal(impCommit.status, 200, impCommit.text);
  assert.equal(impCommit.data.created, 4);
  const byName = Object.fromEntries((await req('GET', '/api/data', undefined, adminToken)).data.data.products.map(p => [p.name, p]));
  assert.equal(byName['导入显式刀具1'].sku, 'D000001');
  assert.equal(byName['导入显式自定义编码'].sku, 'CUSTOM-999');
  assert.equal(byName['导入自动刀具A'].sku, 'D000002');
  assert.equal(byName['导入自动刀具B'].sku, 'D000003');
  assert.equal(byName['导入自动刀具A'].wh[w2.id], 3);

  // 6d. StockDoc import autoCreateMissing: explicit SKU kept, blank SKU uses rule
  const sdImp = await req('POST', '/api/stockdocs/import', {
    autoCreateMissing: true,
    rows: [
      { doc: 'IMP-SD-1', dir: 'in', type: '其他入库', date: todayStr(), sku: 'KEEP-IN-01', name: '入库导入显式码', category: '刀具', unit: '把', qty: 2, price: 50 },
      { doc: 'IMP-SD-1', dir: 'in', type: '其他入库', date: todayStr(), sku: '', name: '入库导入自动码', category: '刀具', unit: '把', qty: 3, price: 60 },
    ],
  }, adminToken);
  assert.equal(sdImp.status, 200, sdImp.text);
  const afterSd = Object.fromEntries((await req('GET', '/api/data', undefined, adminToken)).data.data.products.map(p => [p.name, p]));
  assert.equal(afterSd['入库导入显式码'].sku, 'KEEP-IN-01');
  assert.equal(afterSd['入库导入自动码'].sku, 'D000004');

  // 6e. Inline autoCreateProduct on POST /api/stockdocs
  const inlineSd = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '其他入库', date: todayStr(), wh: w2.id,
    items: [
      { autoCreateProduct: true, productName: '行内自动建档刀', category: '刀具', unit: '把', qty: 1, price: 80 },
      { autoCreateProduct: true, productName: '行内显式码刀', sku: 'INLINE-01', category: '刀具', unit: '把', qty: 1, price: 90 },
    ],
  }, adminToken);
  assert.equal(inlineSd.status, 200, inlineSd.text);
  const afterInline = Object.fromEntries((await req('GET', '/api/data', undefined, adminToken)).data.data.products.map(p => [p.name, p]));
  assert.equal(afterInline['行内自动建档刀'].sku, 'D000005');
  assert.equal(afterInline['行内显式码刀'].sku, 'INLINE-01');

  // 6f. Inline duplicate explicit SKU rejected with 409 (not silently replaced!)
  const dupInline = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '其他入库', date: todayStr(), wh: w2.id,
    items: [{ autoCreateProduct: true, productName: '重名冲突新刀', sku: 'D000005', category: '刀具', unit: '把', qty: 1, price: 10 }],
  }, adminToken);
  assert.equal(dupInline.status, 409);

  // 6g. Purchase Request import autoCreateMissing
  const prImp = await req('POST', '/api/purchase-requests/import', {
    idempotencyKey: 'pr-import-catsku-0001',
    purpose: '刀具补货',
    autoCreateMissing: true,
    rows: [
      { sku: '', name: '请购自动建档刀', category: '刀具', unit: '把', qty: 5, price: 20 },
      { sku: 'PR-EXP-01', name: '请购显式码刀', category: '刀具', unit: '把', qty: 2, price: 30 },
    ],
  }, adminToken);
  assert.equal(prImp.status, 200, prImp.text);
  const afterPr = Object.fromEntries((await req('GET', '/api/data', undefined, adminToken)).data.data.products.map(p => [p.name, p]));
  assert.equal(afterPr['请购自动建档刀'].sku, 'D000006');
  assert.equal(afterPr['请购显式码刀'].sku, 'PR-EXP-01');
});

test('7. Default warehouse permissions, scope isolation, archived warehouse fallback', async t => {
  const { req, login, adminToken } = await startServer(t);
  const d0 = (await req('GET', '/api/data', undefined, adminToken)).data;
  const wh1 = d0.meta.defaultWh;
  const w2 = (await req('POST', '/api/warehouses', { name: '受限仓库二', code: 'W02' }, adminToken)).data;
  await req('PUT', '/api/categories', { list: ['刀具', '刀具/刀杆'] }, adminToken);
  await req('PUT', '/api/categories/rules', { category: '刀具', rule: { skuMode: 'custom', prefix: 'D', digits: 6, startNo: 1, whMode: 'custom', defaultWh: w2.id } }, adminToken);

  const roleRes = await req('POST', '/api/roles', { name: '一仓专员', perms: ['prod.view', 'prod.edit', 'inv.view', 'inv.in'] }, adminToken);
  assert.equal(roleRes.status, 200, roleRes.text);
  const userRes = await req('POST', '/api/users', { username: 'userw1', name: '仅一仓专员', password: 'Password123!', roleId: roleRes.data.id, readWhIds: [wh1], writeWhIds: [wh1] }, adminToken);
  assert.equal(userRes.status, 200, userRes.text);
  const u1Tok = await login('userw1', 'Password123!');

  // Restricted user must NOT see unauthorized w2 in publicSettings
  const u1Data = (await req('GET', '/api/data', undefined, u1Tok)).data;
  assert.equal(u1Data.settings.categorySkuRules['刀具'].defaultWh, undefined);
  assert.equal(u1Data.settings.categorySkuRules['刀具'].defaultWhHidden, true);

  // Restricted user sku-preview must NOT leak w2
  const u1Prev = (await req('GET', '/api/products/sku-preview?category=' + encodeURIComponent('刀具/刀杆'), undefined, u1Tok)).data;
  assert.equal(u1Prev.defaultWh, '');
  assert.equal(u1Prev.defaultWhName, '');
  assert.equal(u1Prev.nextSku, 'D000001');

  // Restricted user cannot bind unauthorized w2 on category rule (403)
  const badBind = await req('PUT', '/api/categories/rules', { category: '刀具/刀杆', rule: { skuMode: 'inherit', whMode: 'custom', defaultWh: w2.id } }, u1Tok);
  assert.equal(badBind.status, 403);

  // Restricted user updating SKU fields with preserveWh keeps hidden w2 intact
  const keepWh = await req('PUT', '/api/categories/rules', { category: '刀具', rule: { skuMode: 'custom', prefix: 'D', digits: 6, startNo: 1, preserveWh: true } }, u1Tok);
  assert.equal(keepWh.status, 200);
  const admData = (await req('GET', '/api/data', undefined, adminToken)).data;
  assert.equal(admData.settings.categorySkuRules['刀具'].defaultWh, w2.id, 'Hidden defaultWh must be preserved');

  // Restricted user creating product with initial stock and omitted wh lands in authorized wh1 (NOT w2!)
  const pU1 = (await req('POST', '/api/products', { name: '受限专员建刀', category: '刀具/刀杆', unit: '把', stock: 7 }, u1Tok)).data;
  assert.equal(pU1.sku, 'D000001');
  const pU1Full = (await req('GET', '/api/data', undefined, adminToken)).data.data.products.find(p => p.id === pU1.id);
  assert.equal(pU1Full.wh[wh1], 7);
  assert.equal(pU1Full.wh[w2.id] || 0, 0);

  // Archived default warehouse gracefully falls back
  assert.equal((await req('PUT', '/api/warehouses/' + w2.id, { name: '受限仓库二', code: 'W02', archived: true }, adminToken)).status, 200);
  const admPrevArch = (await req('GET', '/api/products/sku-preview?category=' + encodeURIComponent('刀具'), undefined, adminToken)).data;
  assert.equal(admPrevArch.defaultWh, '', 'Archived defaultWh must be ignored');
  const pAfterArch = (await req('POST', '/api/products', { name: '停仓后建刀', category: '刀具', unit: '把', stock: 4 }, adminToken)).data;
  assert.equal(pAfterArch.sku, 'D000002');
  assert.equal(pAfterArch.wh[wh1], 4);
});

test('8. Category rename / delete / warehouse delete lifecycle', async t => {
  const { req, adminToken } = await startServer(t);
  const w2 = (await req('POST', '/api/warehouses', { name: '临时新仓', code: 'W02' }, adminToken)).data;
  await req('PUT', '/api/categories', { list: ['刀具', '刀具/刀杆', '工具'] }, adminToken);
  await req('PUT', '/api/categories/rules', { category: '刀具', rule: { skuMode: 'custom', prefix: 'D', digits: 6, startNo: 1, whMode: 'custom', defaultWh: w2.id } }, adminToken);
  await req('PUT', '/api/categories/rules', { category: '工具', rule: { skuMode: 'custom', prefix: 'G', digits: 4, startNo: 1 } }, adminToken);

  const p1 = (await req('POST', '/api/products', { name: '原刀', category: '刀具/刀杆', unit: '把' }, adminToken)).data;
  assert.equal(p1.sku, 'D000001');

  // Rename parent category: rules migrate, existing SKU untouched, next new item continues D000002
  assert.equal((await req('PUT', '/api/categories', { rename: { from: '刀具', to: '切削刀具' } }, adminToken)).status, 200);
  const dAfterRen = (await req('GET', '/api/data', undefined, adminToken)).data;
  assert.equal(dAfterRen.settings.categorySkuRules['刀具'], undefined);
  assert.equal(dAfterRen.settings.categorySkuRules['切削刀具'].prefix, 'D');
  assert.equal(dAfterRen.data.products.find(p => p.id === p1.id).sku, 'D000001', 'Historical SKU unchanged');
  const p2 = (await req('POST', '/api/products', { name: '新刀', category: '切削刀具/刀杆', unit: '把' }, adminToken)).data;
  assert.equal(p2.sku, 'D000002');

  // Delete empty warehouse clears dangling defaultWh
  assert.equal((await req('DELETE', '/api/warehouses/' + w2.id, undefined, adminToken)).status, 200);
  const dAfterWhDel = (await req('GET', '/api/data', undefined, adminToken)).data;
  assert.equal(dAfterWhDel.settings.categorySkuRules['切削刀具'].defaultWh, undefined);
  assert.equal(dAfterWhDel.settings.categorySkuRules['切削刀具'].prefix, 'D', 'SKU rule preserved after wh delete');

  // Delete leaf category removes its rule
  assert.equal((await req('PUT', '/api/categories', { remove: '工具' }, adminToken)).status, 200);
  const dAfterCatDel = (await req('GET', '/api/data', undefined, adminToken)).data;
  assert.equal(dAfterCatDel.settings.categorySkuRules['工具'], undefined);
});

test('9. Old ledger upgrade and backup/restore round-trip preserve rules and retired SKUs', async t => {
  // First start server to initialize schema, stop, inject legacy active+archived D000015 directly in SQLite without new metas
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-catsku-upg-'));
  t.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

  const s1 = await startServer(t, { dir });
  const w2 = (await s1.req('POST', '/api/warehouses', { name: '备份测试仓', code: 'W02' }, s1.adminToken)).data;
  await s1.stop();

  const dbPath = path.join(dir, 'erp.db');
  const sqlDb = new DatabaseSync(dbPath);
  const legActive = { id: 'leg1', sku: 'D000015', name: '旧账刀具15', category: '刀具', unit: '把', cost: 10, price: 20, stock: 0, wh: { w1: 0 } };
  const legArch = { id: 'leg2', sku: 'D000018', name: '旧账停用刀具18', category: '刀具', unit: '把', archived: true, cost: 10, price: 20, stock: 0, wh: { w1: 0 } };
  sqlDb.prepare("INSERT OR REPLACE INTO docs (col, id, data) VALUES ('products', ?, ?)").run(legActive.id, JSON.stringify(legActive));
  sqlDb.prepare("INSERT OR REPLACE INTO docs (col, id, data) VALUES ('products', ?, ?)").run(legArch.id, JSON.stringify(legArch));
  sqlDb.prepare("DELETE FROM meta WHERE key IN ('usedProductSkus', 'productSkuSeq')").run();
  sqlDb.close();

  const s2 = await startServer(t, { dir });
  await s2.req('PUT', '/api/categories', { list: ['刀具'] }, s2.adminToken);
  await s2.req('PUT', '/api/categories/rules', { category: '刀具', rule: { skuMode: 'custom', prefix: 'D', digits: 6, startNo: 1, whMode: 'custom', defaultWh: w2.id } }, s2.adminToken);

  // Continues after highest existing (archived D000018 -> D000019)
  const p19 = (await s2.req('POST', '/api/products', { name: '升级续号刀19', category: '刀具', unit: '把' }, s2.adminToken)).data;
  assert.equal(p19.sku, 'D000019');
  // Delete D000019 so it enters usedProductSkus
  assert.equal((await s2.req('DELETE', '/api/products/' + p19.id, undefined, s2.adminToken)).status, 200);

  // Backup and verify new fields exist
  const bak = (await s2.req('GET', '/api/backup', undefined, s2.adminToken)).data;
  assert.equal(bak.settings.categorySkuRules['刀具'].prefix, 'D');
  assert.equal(bak.settings.categorySkuRules['刀具'].defaultWh, w2.id);
  assert.ok(bak.usedProductSkus.includes('D000019'));
  assert.ok(bak.productSkuSeq['d|6'] >= 19);

  // Restore into a completely fresh server
  const s3 = await startServer(t);
  const rest = await s3.req('POST', '/api/restore', bak, s3.adminToken);
  assert.equal(rest.status, 200, rest.text);
  const d3 = (await s3.req('GET', '/api/data', undefined, s3.adminToken)).data;
  assert.equal(d3.settings.categorySkuRules['刀具'].prefix, 'D');
  assert.equal(d3.settings.categorySkuRules['刀具'].defaultWh, w2.id);

  // Deleted D000019 must STILL not be reused after restore -> D000020!
  const p20 = (await s3.req('POST', '/api/products', { name: '恢复后续号刀20', category: '刀具', unit: '把', stock: 2 }, s3.adminToken)).data;
  assert.equal(p20.sku, 'D000020');
  assert.equal(p20.wh[w2.id], 2);
});

test('10. Same-product sku===barcode compatibility and migrate-legacy / rehome-by-prefix rule migration', async t => {
  const { req, adminToken } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['dashboard', 'inventory', 'products', 'purchase', 'sales', 'parties', 'reports'] }, adminToken);

  // Same-product explicit sku === barcode succeeds in both POST /api/products and createImportedProduct (stockdocs/import)
  const sameBc = await req('POST', '/api/products', { sku: 'SAME-001', barcode: 'SAME-001', name: '同码同条码商品', unit: '个' }, adminToken);
  assert.equal(sameBc.status, 200, sameBc.text);
  assert.equal(sameBc.data.sku, 'SAME-001');
  assert.equal(sameBc.data.barcode, 'SAME-001');

  const sdSame = await req('POST', '/api/stockdocs/import', {
    autoCreateMissing: true,
    rows: [{ doc: 'IMP-SAME-1', dir: 'in', type: '其他入库', date: todayStr(), sku: 'SAME-002', barcode: 'SAME-002', name: '导入同码商品', unit: '个', qty: 1, price: 10 }],
  }, adminToken);
  assert.equal(sdSame.status, 200, sdSame.text);

  // Cross-product collision still returns 400 (matching existing audit-2211 contract)
  const crossDup = await req('POST', '/api/products', { sku: 'SAME-001', name: '跨商品冲突', unit: '个' }, adminToken);
  assert.equal(crossDup.status, 400);

  // migrate-legacy migrates rules cleanly (e.g. 二十七、工具 -> 27、工具)
  await req('PUT', '/api/categories', { list: ['二十七、工具', '270101-手动扳手'] }, adminToken);
  await req('PUT', '/api/categories/rules', { category: '二十七、工具', rule: { skuMode: 'custom', prefix: 'TL', digits: 5, startNo: 1 } }, adminToken);
  await req('PUT', '/api/categories/rules', { category: '270101-手动扳手', rule: { skuMode: 'custom', prefix: 'WR', digits: 4, startNo: 1 } }, adminToken);
  const mig = await req('POST', '/api/categories/migrate-legacy', { dryRun: false, seed33: true }, adminToken);
  assert.equal(mig.status, 200, mig.text);
  const dAfterMig = (await req('GET', '/api/data', undefined, adminToken)).data;
  assert.equal(dAfterMig.settings.categorySkuRules['二十七、工具'], undefined);
  assert.equal(dAfterMig.settings.categorySkuRules['27、工具'].prefix, 'TL');
  assert.equal(dAfterMig.settings.categorySkuRules['27、工具/270101-手动扳手'].prefix, 'WR');

  // rehome-by-prefix migrates rules cleanly (280102-千分尺 -> 28、量具刃具磨具/280102-千分尺)
  await req('PUT', '/api/categories', { list: [...dAfterMig.settings.categories, '280102-千分尺'] }, adminToken);
  await req('PUT', '/api/categories/rules', { category: '280102-千分尺', rule: { skuMode: 'custom', prefix: 'LJ', digits: 4, startNo: 1 } }, adminToken);
  const reh = await req('POST', '/api/categories/rehome-by-prefix', { dryRun: false }, adminToken);
  assert.equal(reh.status, 200, reh.text);
  const dAfterReh = (await req('GET', '/api/data', undefined, adminToken)).data;
  assert.equal(dAfterReh.settings.categorySkuRules['280102-千分尺'], undefined);
  assert.equal(dAfterReh.settings.categorySkuRules['28、量具刃具磨具/280102-千分尺'].prefix, 'LJ');
  const pLj = (await req('POST', '/api/products', { name: '游标千分尺', category: '28、量具刃具磨具/280102-千分尺', unit: '把' }, adminToken)).data;
  assert.equal(pLj.sku, 'LJ0001');
});

test('10. P1 import full-code occupancy: auto-SKU never collides with explicit SKU, primary barcode, or auxiliary unit barcode (both orders, case-insensitive, update & rollback)', async t => {
  const { req, adminToken } = await startServer(t);
  await req('PUT', '/api/categories', { list: ['刀具'] }, adminToken);
  await req('PUT', '/api/categories/rules', { category: '刀具', rule: { skuMode: 'custom', prefix: 'D', digits: 6, startNo: 1 } }, adminToken);

  const rowsRev = [
    { sku: '', name: '自动刀具先', category: '刀具', unit: '把' },
    { sku: 'EXP-U1', name: '辅助条码占用D1', category: '刀具', unit: '把', units: '箱=10/d000001' },
  ];
  const prevRev = await req('POST', '/api/products/import/preview', { rows: rowsRev, strictCategoryMatch: true }, adminToken);
  assert.equal(prevRev.status, 200, prevRev.text);
  assert.equal(prevRev.data.canConfirm, true);
  assert.equal(prevRev.data.rows[0].sku, 'D000002', 'Auto SKU must skip D000001 reserved by row 2 auxiliary unit barcode');
  const comRev = await req('POST', '/api/products/import', { rows: rowsRev, strictCategoryMatch: true }, adminToken);
  assert.equal(comRev.status, 200, comRev.text);
  assert.equal(comRev.data.created, 2);

  const rowsClash = [
    { sku: 'VALID-NEW-1', name: '合法新商品应被回滚', category: '刀具', unit: '把' },
    { sku: 'CLASH-U1', name: '碰撞辅助条码商品', category: '刀具', unit: '把', barcode: 'D000001' },
  ];
  const prevClash = await req('POST', '/api/products/import/preview', { rows: rowsClash, strictCategoryMatch: true }, adminToken);
  assert.equal(prevClash.status, 200);
  assert.equal(prevClash.data.canConfirm, false);
  assert.match(prevClash.data.rows[1].errors.join('；'), /占用|重复/);
  const comClash = await req('POST', '/api/products/import', { rows: rowsClash, strictCategoryMatch: true }, adminToken);
  assert.ok(comClash.status >= 400);
  const afterRollback = (await req('GET', '/api/data', undefined, adminToken)).data.data.products;
  assert.equal(afterRollback.some(p => p.sku === 'VALID-NEW-1'), false, 'Failed import must roll back entire batch');

  const samePrimary = await req('POST', '/api/products/import', {
    rows: [{ sku: 'SAME-BC-01', name: '同码主条码兼容', category: '刀具', unit: '把', barcode: 'SAME-BC-01' }],
    strictCategoryMatch: true,
  }, adminToken);
  assert.equal(samePrimary.status, 200, samePrimary.text);
  const sameUnit = await req('POST', '/api/products/import/preview', {
    rows: [{ sku: 'SAME-U-01', name: '同码辅助条码拒绝', category: '刀具', unit: '把', units: '箱=10/same-u-01' }],
    strictCategoryMatch: true,
  }, adminToken);
  assert.equal(sameUnit.data.canConfirm, false);
  assert.match(sameUnit.data.rows[0].errors.join('；'), /辅助单位条码/);

  const exUnit = await req('POST', '/api/products', { sku: 'HOST-01', name: '宿主商品', category: '刀具', unit: '把', units: [{ name: '箱', rate: 10, barcode: 'D000003' }] }, adminToken);
  assert.equal(exUnit.status, 200);
  const autoAfter = await req('POST', '/api/products/import', {
    rows: [{ sku: '', name: '自动跳过已有辅助条码', category: '刀具', unit: '把' }],
    strictCategoryMatch: true,
  }, adminToken);
  assert.equal(autoAfter.status, 200, autoAfter.text);
  const allP = (await req('GET', '/api/data', undefined, adminToken)).data.data.products;
  assert.equal(allP.find(p => p.name === '自动跳过已有辅助条码').sku, 'D000004');
  const owners = new Map();
  for (const p of allP) {
    const uniqSelf = new Set([p.sku, p.barcode, ...(p.units || []).map(u => u.barcode)].filter(Boolean).map(c => c.toLowerCase()));
    for (const c of uniqSelf) {
      assert.ok(!owners.has(c), `Duplicate cross-product code ${c}: ${owners.get(c)} vs ${p.sku}`);
      owners.set(c, p.sku);
    }
  }
});

test('11. P2 blank SKU + ambiguous leaf category returns blocking group with candidates BEFORE blank-SKU error', async t => {
  const { req, adminToken } = await startServer(t);
  await req('PUT', '/api/categories', { list: ['工具/专用', '设备/专用'] }, adminToken);
  await req('PUT', '/api/categories/rules', { category: '工具/专用', rule: { skuMode: 'custom', prefix: 'T', digits: 5, startNo: 1 } }, adminToken);
  await req('PUT', '/api/categories/rules', { category: '设备/专用', rule: { skuMode: 'custom', prefix: 'E', digits: 5, startNo: 1 } }, adminToken);

  const rows = [{ sku: '', name: '同名叶分类自动编码测试', category: '专用', unit: '件' }];
  const prev1 = await req('POST', '/api/products/import/preview', { rows, strictCategoryMatch: true }, adminToken);
  assert.equal(prev1.status, 200, prev1.text);
  assert.equal(prev1.data.canConfirm, false);
  const grp = prev1.data.categoryGroups.find(g => g.rawCategory === '专用');
  assert.ok(grp, 'Ambiguous category group must be returned');
  assert.equal(grp.blocking, true, 'Group must be blocking=true');
  assert.deepEqual([...grp.candidates].sort(), ['工具/专用', '设备/专用']);
  assert.doesNotMatch(prev1.data.rows[0].errors.join('；'), /^商品编码为空$/);
  assert.match(prev1.data.rows[0].errors.join('；'), /请先在上方分类面板指定完整分类/);

  const prev2 = await req('POST', '/api/products/import/preview', {
    rows,
    strictCategoryMatch: true,
    categoryResolutions: { 专用: { action: 'map', target: '工具/专用' } },
  }, adminToken);
  assert.equal(prev2.status, 200, prev2.text);
  assert.equal(prev2.data.canConfirm, true);
  assert.equal(prev2.data.rows[0].sku, 'T00001');

  const com = await req('POST', '/api/products/import', {
    rows,
    strictCategoryMatch: true,
    categoryResolutions: { 专用: { action: 'map', target: '工具/专用' } },
  }, adminToken);
  assert.equal(com.status, 200, com.text);
  assert.equal(com.data.created, 1);
  const created = (await req('GET', '/api/data', undefined, adminToken)).data.data.products.find(p => p.name === '同名叶分类自动编码测试');
  assert.equal(created.sku, 'T00001');
  assert.equal(created.category, '工具/专用');
});

test('12. Frontend guards: quickNew clears stale nextSku synchronously & importOpen defaults to 按分类默认仓', async () => {
  const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  assert.match(html, /const syncRule = typeof resolveCatRuleClient === 'function' \? resolveCatRuleClient\(catVal\) : \{ matched: false \};\s*if \(syncRule && syncRule\.matched && !qnSkuManual\)/);
  assert.match(html, /const qnSkuVal = \(!qnSkuManual && syncRuleOnSubmit && syncRuleOnSubmit\.matched\) \? '' : \$\('#qnSku'\)\.value\.trim\(\);/);
  assert.match(html, /<option value="" selected>按分类默认仓（未配置则落入默认主仓）<\/option>/);
  assert.match(html, /目标仓库优先级：1\. Excel 行内「仓库」列 → 2\. 若上方指定具体仓库则按所选仓库 → 3\. 选「按分类默认仓」时按分类默认仓库 → 4\. 账号\/系统默认主仓。/);
});

test('13. update=false skipped existing SKU does NOT reserve unsaved Excel barcodes or block auto-SKU, while still protecting real DB codes', async t => {
  const { req, adminToken } = await startServer(t);
  await req('PUT', '/api/categories', { list: ['工具'] }, adminToken);
  await req('PUT', '/api/categories/rules', { category: '工具', rule: { skuMode: 'custom', prefix: 'T', digits: 5, startNo: 1 } }, adminToken);
  await req('POST', '/api/products', { sku: 'SKIP-E01', name: '跳过基线商品', category: '工具', unit: '个', barcode: 'DB-KEEP-001', units: [{ name: '箱', rate: 10, barcode: 'DB-AUX-KEEP-001' }], cost: 10, price: 20, stock: 0 }, adminToken);

  // Determine the next expected auto-SKU in category 工具 before testing
  const probePrev = await req('POST', '/api/products/import/preview', {
    update: false,
    rows: [{ name: '探针商品', category: '工具', unit: '个', cost: 1, price: 2 }],
  }, adminToken);
  assert.equal(probePrev.status, 200);
  const nextAuto = probePrev.data.rows[0].sku;

  // Case A: forward order (skipped row FIRST with unsaved barcode + unsaved aux barcode + unsaved nextAuto)
  const rowsFwd = [
    { sku: 'SKIP-E01', name: '已有商品跳过行', category: '工具', unit: '个', barcode: 'UNSAVED-BC-201', units: '箱=10/UNSAVED-AUX-202' },
    { sku: 'NEW-N201', name: '正常新商品A', category: '工具', unit: '个', barcode: 'UNSAVED-BC-201', cost: 5, price: 9 },
    { sku: 'NEW-N202', name: '正常新商品B', category: '工具', unit: '个', barcode: 'UNSAVED-AUX-202', cost: 5, price: 9 },
  ];
  const prevFwd = await req('POST', '/api/products/import/preview', { update: false, rows: rowsFwd }, adminToken);
  assert.equal(prevFwd.status, 200, prevFwd.text);
  assert.equal(prevFwd.data.canConfirm, true, 'skipped row unsaved barcodes must NOT block subsequent new SKUs: ' + JSON.stringify(prevFwd.data.errors));
  assert.equal(prevFwd.data.summary.skipped, 1);
  assert.equal(prevFwd.data.summary.created, 2);
  const comFwd = await req('POST', '/api/products/import', { update: false, rows: rowsFwd }, adminToken);
  assert.equal(comFwd.status, 200, comFwd.text);
  assert.equal(comFwd.data.skipped, 1);
  assert.equal(comFwd.data.created, 2);
  const allAfterFwd = (await req('GET', '/api/data', undefined, adminToken)).data.data.products;
  assert.equal(allAfterFwd.find(p => p.sku === 'SKIP-E01').barcode, 'DB-KEEP-001', 'existing product keeps its real DB barcode');
  assert.equal(allAfterFwd.find(p => p.sku === 'SKIP-E01').units[0].barcode, 'DB-AUX-KEEP-001', 'existing product keeps its real DB aux barcode');
  assert.equal(allAfterFwd.find(p => p.sku === 'NEW-N201').barcode, 'UNSAVED-BC-201');
  assert.equal(allAfterFwd.find(p => p.sku === 'NEW-N202').barcode, 'UNSAVED-AUX-202');

  // Case B: reverse order (new row FIRST, skipped row SECOND with same unsaved main & aux barcodes)
  const rowsRev = [
    { sku: 'NEW-N203', name: '反序新商品', category: '工具', unit: '个', barcode: 'UNSAVED-REV-203', units: '盒=5/UNSAVED-REV-AUX', cost: 5, price: 9 },
    { sku: 'SKIP-E01', name: '已有商品跳过行', category: '工具', unit: '个', barcode: 'UNSAVED-REV-203', units: '箱=10/UNSAVED-REV-AUX' },
  ];
  const prevRev = await req('POST', '/api/products/import/preview', { update: false, rows: rowsRev }, adminToken);
  assert.equal(prevRev.status, 200);
  assert.equal(prevRev.data.canConfirm, true);
  assert.equal(prevRev.data.summary.created, 1);
  assert.equal(prevRev.data.summary.skipped, 1);

  // Case C: auto-SKU NOT polluted by skipped row's unsaved Excel barcode or aux barcode equal to nextAuto
  const rowsAuto = [
    { sku: 'SKIP-E01', name: '已有商品跳过行', category: '工具', unit: '个', barcode: nextAuto, units: `箱=10/${nextAuto}` },
    { name: '自动续号不受跳过行污染', category: '工具', unit: '个', cost: 5, price: 9 },
  ];
  const prevAuto = await req('POST', '/api/products/import/preview', { update: false, rows: rowsAuto }, adminToken);
  assert.equal(prevAuto.status, 200);
  assert.equal(prevAuto.data.canConfirm, true);
  assert.equal(prevAuto.data.rows[1].sku, nextAuto, 'skipped row unsaved barcode must not bump auto-SKU sequence');

  // Case D: strict DB protection — new SKU STILL CANNOT steal skipped product's REAL DB main OR aux barcode
  const rowsStealDb = [
    { sku: 'SKIP-E01', name: '已有商品跳过行', category: '工具', unit: '个', barcode: 'IGNORED-BC', units: '箱=10/IGNORED-AUX' },
    { sku: 'NEW-STEAL', name: '试图盗用原条码', category: '工具', unit: '个', barcode: 'DB-KEEP-001', cost: 5, price: 9 },
    { sku: 'NEW-STEAL-AUX', name: '试图盗用原辅助条码', category: '工具', unit: '个', barcode: 'DB-AUX-KEEP-001', cost: 5, price: 9 },
  ];
  const prevSteal = await req('POST', '/api/products/import/preview', { update: false, rows: rowsStealDb }, adminToken);
  assert.equal(prevSteal.status, 200);
  assert.equal(prevSteal.data.canConfirm, false, 'real DB barcodes of skipped product must remain strictly protected');
  assert.match(prevSteal.data.rows[1].errors.join('；'), /DB-KEEP-001.*SKIP-E01/);
  assert.match(prevSteal.data.rows[2].errors.join('；'), /DB-AUX-KEEP-001.*SKIP-E01/);

  // Case E: update=true STILL strictly rejects clash between updated row's new aux barcode (slash syntax) and new row
  const rowsUpdClash = [
    { sku: 'SKIP-E01', name: '更新商品', category: '工具', unit: '个', barcode: 'UPD-CLASH-999', units: '箱=10/UPD-AUX-CLASH-999' },
    { sku: 'NEW-CLASH-999', name: '撞码新商品', category: '工具', unit: '个', barcode: 'UPD-CLASH-999', cost: 5, price: 9 },
    { sku: 'NEW-AUX-CLASH-999', name: '撞辅助码新商品', category: '工具', unit: '个', barcode: 'UPD-AUX-CLASH-999', cost: 5, price: 9 },
  ];
  const prevUpd = await req('POST', '/api/products/import/preview', { update: true, rows: rowsUpdClash }, adminToken);
  assert.equal(prevUpd.status, 200);
  assert.equal(prevUpd.data.canConfirm, false, 'update=true must still reject main and aux barcode clash');
  assert.match(prevUpd.data.rows[1].errors.join('；'), /UPD-CLASH-999/);
  assert.match(prevUpd.data.rows[2].errors.join('；'), /UPD-AUX-CLASH-999/);
});
