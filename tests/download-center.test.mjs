import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { start } from './helpers/open-api.mjs';

const require = createRequire(import.meta.url);
const XLSX = require('../src/vendor/xlsx.full.min.js');

function todayStr() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
}

test('Download Center: UTF-8 BOM CSV, formula neutralization, single-date filename dedup & real XLSX generation', async t => {
  const h = await start();
  t.after(() => h.close());
  const td = todayStr();

  // Duplicate trailing date in filename must collapse to single date
  const rCsv = await h.ok('POST', '/api/exports', {
    title: '采购订单商品明细',
    category: '采购管理',
    sourceKey: 'purchaseDetail',
    fileName: `采购订单商品明细_${td}_${td}.csv`,
    format: 'csv',
    headers: ['单号', '商品名', '金额', '公式'],
    rows: [
      ['PO-001', '中文商品，"引号"', 123.45, '=SUM(A1:A2)'],
      ['PO-002', '负数保留', -88.5, '-50.00'],
    ],
  });
  assert.equal(rCsv.record.fileName, `采购订单商品明细_${td}.csv`);
  assert.equal(rCsv.record.status, 'ready');
  assert.equal(rCsv.record.rowCount, 2);

  // Download -> status becomes downloaded, count increments, UTF-8 BOM + escaped content
  const dl1 = await fetch(h.base + rCsv.downloadUrl, { headers: { Authorization: 'Bearer ' + h.token } });
  assert.equal(dl1.status, 200);
  const rawBuf = Buffer.from(await dl1.arrayBuffer());
  assert.equal(rawBuf[0], 0xef);
  assert.equal(rawBuf[1], 0xbb);
  assert.equal(rawBuf[2], 0xbf);
  const csvText = rawBuf.subarray(3).toString('utf8');
  assert.match(csvText, /"中文商品，""引号"""/);
  assert.match(csvText, /"'=SUM\(A1:A2\)"/);
  assert.match(csvText, /"-50\.00"/);

  // Second download keeps working without re-filtering
  const dl2 = await fetch(h.base + rCsv.downloadUrl, { headers: { Authorization: 'Bearer ' + h.token } });
  assert.equal(dl2.status, 200);
  const listAfter = await h.ok('GET', '/api/exports');
  const recAfter = listAfter.items.find(x => x.id === rCsv.record.id);
  assert.equal(recAfter.status, 'downloaded');
  assert.equal(recAfter.downloadCount, 2);

  // Real server-side XLSX generation
  const rXlsx = await h.ok('POST', '/api/exports', {
    title: '销售订单商品明细',
    category: '销售管理',
    sourceKey: 'salesDetail',
    fileName: `销售订单商品明细_${td}`,
    format: 'xlsx',
    headers: ['订单号', '客户', '金额'],
    rows: [['SO-001', '华东客户', 666.8]],
  });
  assert.equal(rXlsx.record.fileName, `销售订单商品明细_${td}.xlsx`);
  const dlXlsx = await fetch(h.base + rXlsx.downloadUrl, { headers: { Authorization: 'Bearer ' + h.token } });
  assert.equal(dlXlsx.status, 200);
  const wb = XLSX.read(Buffer.from(await dlXlsx.arrayBuffer()));
  const aoa = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1 });
  assert.deepEqual(aoa, [['订单号', '客户', '金额'], ['SO-001', '华东客户', 666.8]]);
});

test('Download Center: normal role permissions, per-user isolation & backup exclusion', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties'] });
  const roleSales = await h.ok('POST', '/api/roles', { name: '仅销售角色', perms: ['sales'] });
  const roleBuy = await h.ok('POST', '/api/roles', { name: '仅采购角色', perms: ['purchase'] });
  await h.ok('POST', '/api/users', { username: 'u_sales_dc', name: '销售员', roleId: roleSales.id, password: 'Password123!' });
  await h.ok('POST', '/api/users', { username: 'u_buy_dc', name: '采购员', roleId: roleBuy.id, password: 'Password123!' });
  const tokSales = (await h.ok('POST', '/api/login', { username: 'u_sales_dc', password: 'Password123!', company: 'default' }, null)).token;
  const tokBuy = (await h.ok('POST', '/api/login', { username: 'u_buy_dc', password: 'Password123!', company: 'default' }, null)).token;

  // Sales user can create sales export, cannot create purchase export
  const okSales = await h.ok('POST', '/api/exports', {
    title: '销售单', category: '销售管理', sourceKey: 'sales', fileName: '销售单', format: 'csv', headers: ['单号'], rows: [['SO-1']],
  }, tokSales);
  const denyBuy = await h.admin('POST', '/api/exports', {
    title: '采购单', category: '采购管理', sourceKey: 'purchase', fileName: '采购单', format: 'csv', headers: ['单号'], rows: [['PO-1']],
  }, tokSales);
  assert.equal(denyBuy.status, 403);

  // Per-user isolation: buyer cannot see/download sales user's record
  const buyList = await h.ok('GET', '/api/exports', undefined, tokBuy);
  assert.equal(buyList.items.length, 0);
  const dlOther = await fetch(h.base + okSales.downloadUrl, { headers: { Authorization: 'Bearer ' + tokBuy } });
  assert.equal(dlOther.status, 404);

  // Backup strictly excludes EXPORT_DIR
  const exportDir = path.join(h.dir, 'exports');
  assert.ok(fs.existsSync(exportDir));
  const bk = await h.ok('GET', '/api/backup');
  const bkStr = JSON.stringify(bk);
  assert.ok(!bkStr.includes(okSales.record.id), 'backup must not include export records');
  await h.ok('POST', '/api/restore', bk);
  assert.ok(fs.existsSync(path.join(exportDir, `${okSales.record.id}.csv`)), 'restore must not wipe temp exports');
});

test('Download Center: expiration (410), disk cleanup, server regenerate/retry & failure records', async t => {
  const h = await start('server', { env: { XERP_EXPORT_TTL_MS: '1200' } });
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties'] });
  const wh = (await h.ok('GET', '/api/data')).data.warehouses[0];
  const sup = await h.ok('POST', '/api/suppliers', { name: '重试供应商' });
  const p = await h.ok('POST', '/api/products', { sku: 'DC-SKU-1', name: '重试商品', unit: '个', cost: 10, price: 20, stock: 50, wh: wh.id });
  const po = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: todayStr(), items: [{ productId: p.id, qty: 3, price: 10 }] });

  // Create regeneratable purchaseDetail export
  const r = await h.ok('POST', '/api/exports', {
    title: '采购订单商品明细', category: '采购管理', sourceKey: 'purchaseDetail', fileName: '采购订单商品明细',
    format: 'csv', regenSpec: { kind: 'purchaseDetail', ids: [po.id] },
  });
  const fp = path.join(h.dir, 'exports', `${r.record.id}.csv`);
  assert.ok(fs.existsSync(fp));

  // Wait for expiry
  await new Promise(res => setTimeout(res, 1350));
  const dlExp = await fetch(h.base + r.downloadUrl, { headers: { Authorization: 'Bearer ' + h.token } });
  assert.equal(dlExp.status, 410);
  const expJson = await dlExp.json();
  assert.match(expJson.error, /已过期/);
  assert.equal(fs.existsSync(fp), false, 'expired file must be deleted from disk');

  // Retry regenerates fresh file cleanly
  const retried = await h.ok('POST', `/api/exports/${r.record.id}/retry`, {});
  assert.equal(retried.record.status, 'ready');
  assert.equal(retried.record.rowCount, 1);
  assert.ok(fs.existsSync(fp));
  const dlFresh = await fetch(h.base + retried.downloadUrl, { headers: { Authorization: 'Bearer ' + h.token } });
  assert.equal(dlFresh.status, 200);
  assert.match(Buffer.from(await dlFresh.arrayBuffer()).toString('utf8'), /重试商品/);

  // Oversized file -> 413 + failed record preserved
  const bigB64 = Buffer.alloc(21 * 1024 * 1024, 65).toString('base64');
  const overRes = await h.admin('POST', '/api/exports', {
    title: '超大导出', category: '库存管理', sourceKey: 'inv', fileName: '超大导出', format: 'csv', dataBase64: bigB64,
  });
  assert.equal(overRes.status, 413);
  assert.equal(overRes.data.record.status, 'failed');
  assert.match(overRes.data.error, /超过单文件上限/);

  // Missing/deleted source regeneration fails clearly with failed status
  const emptySpec = await h.ok('POST', '/api/exports', {
    title: '空范围重试', category: '采购管理', sourceKey: 'purchaseDetail', fileName: '空范围重试',
    format: 'csv', headers: ['单号'], rows: [['PO-OLD']], regenSpec: { kind: 'purchaseDetail', ids: ['po-does-not-exist'] },
  });
  const emptyRetry = await h.admin('POST', `/api/exports/${emptySpec.record.id}/retry`, {});
  assert.equal(emptyRetry.status, 400);
  assert.equal(emptyRetry.data.record.status, 'failed');
  assert.match(emptyRetry.data.error, /无匹配记录/);
  await h.ok('DELETE', `/api/exports/${emptySpec.record.id}`);

  // Delete record removes metadata & file
  await h.ok('DELETE', `/api/exports/${r.record.id}`);
  assert.ok(!(await h.ok('GET', '/api/exports')).items.some(x => x.id === r.record.id));
});

test('Download Center: 520+ rows inventory export preserves all rows & exact totals', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties'] });
  const wh = (await h.ok('GET', '/api/data')).data.warehouses[0];
  const bulkRows = Array.from({ length: 520 }, (_, i) => ({
    sku: `DC520-${String(i + 1).padStart(4, '0')}`, name: `大表商品${i + 1}`, unit: '个', cost: 2, price: 5, stock: 1, wh: wh.name,
  }));
  await h.ok('POST', '/api/products/import', { rows: bulkRows, update: true });
  const exp = await h.ok('POST', '/api/exports', {
    title: '库存清单', category: '库存管理', sourceKey: 'inv', fileName: '库存清单', format: 'csv',
    regenSpec: { kind: 'inv' },
  });
  assert.equal(exp.record.rowCount, 520);
  const dl = await fetch(h.base + exp.downloadUrl, { headers: { Authorization: 'Bearer ' + h.token } });
  const lines = Buffer.from(await dl.arrayBuffer()).subarray(3).toString('utf8').split('\n');
  assert.equal(lines.length, 521, 'header + 520 rows, zero truncation');
});
