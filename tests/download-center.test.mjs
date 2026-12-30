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

test('Download Center P1-1: 1:1 header/row parity on retry across products, inv (multiWh + archived), purchase, sales & details', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'purchase', 'parties'],
    currency: { sales: 'USD', rate: 7.2 },
  });
  const cf = await h.ok('POST', '/api/product-fields', { code: 'material_grade', name: '材质等级', type: 'text', enabled: true });
  const wh1 = (await h.ok('GET', '/api/data')).data.warehouses[0];
  const wh2 = await h.ok('POST', '/api/warehouses', { name: '二号备件仓' });
  const sup = await h.ok('POST', '/api/suppliers', { name: '全字段供应商' });
  const cust = await h.ok('POST', '/api/customers', { name: '全字段客户' });
  const p = await h.ok('POST', '/api/products', {
    sku: 'PAR-001', name: '全字段商品', color: '曜石黑', brand: '测试牌', spec: 'DN50', category: '五金',
    defaultBin: 'A-01-01', unit: '个', dec: true, barcode: '6901234567890',
    units: [{ name: '箱', rate: 10, barcode: '6901234567891', price: 220 }],
    buyUnit: '箱', saleUnit: '个', purchaseUrl: 'https://example.com/item/1',
    initAgeBucket: '1-2年', initAgeDate: '2025-06-01', weight: 1.5,
    regNo: 'REG-999', regHolder: '持证方A', manufacturer: '厂家B', prodLicense: 'LIC-001', regExp: '2028-12-31',
    supplierPrice: 8.5, cost: 10, price: 25, stock: 12, safety: 20, wh: wh1.id,
    customValues: { [cf.id]: '304不锈钢' },
  });
  const pArch = await h.ok('POST', '/api/products', {
    sku: 'PAR-ARCH', name: '停用归档商品', unit: '个', cost: 5, price: 12, stock: 0, safety: 5, wh: wh1.id,
  });
  await h.ok('PUT', `/api/products/${pArch.id}`, { archived: true });
  const poBatch = await h.ok('POST', '/api/purchase-batches', { code: 'B26', name: '年底合批', shipMode: '船运' });
  const po = await h.ok('POST', '/api/orders/purchase', {
    partyId: sup.id, date: todayStr(), batchId: poBatch.id, supplierBatch: 'SB-77',
    items: [{ productId: p.id, qty: 4, price: 10, shipMode: '船运' }],
  });
  const so = await h.ok('POST', '/api/orders/sales', {
    partyId: cust.id, date: todayStr(),
    items: [{ productId: p.id, qty: 2, price: 25 }],
  });

  // Helper to parse CSV header + rows
  const parseFirstRows = buf => {
    const text = buf.subarray(3).toString('utf8');
    return text.split('\n').map(line => [...line.matchAll(/"((?:[^"]|"")*)"/g)].map(m => m[1].replace(/""/g, '"')));
  };

  // products parity
  const prodExp = await h.ok('POST', '/api/exports', {
    title: '商品列表', category: '商品管理', sourceKey: 'products', fileName: '商品列表', format: 'csv',
    regenSpec: {
      kind: 'products', ids: [p.id, pArch.id], defaultWh: wh1.id,
      showPu: true, showReg: true, multiFx: true, sc: 'USD', customFieldIds: [cf.id],
    },
  });
  const prodRetry = await h.ok('POST', `/api/exports/${prodExp.record.id}/retry`, {});
  const prodCsv = parseFirstRows(Buffer.from(await (await fetch(h.base + prodRetry.downloadUrl, { headers: { Authorization: 'Bearer ' + h.token } })).arrayBuffer()));
  assert.deepEqual(prodCsv[0], [
    '商品编码', '商品名称', '商品状态', '颜色', '品牌', '规格型号', '分类', '默认货位', '单位',
    '允许小数', '条码', '辅助单位', '默认采购单位', '默认销售单位', '采购链接',
    '期初库龄分档', '期初库龄基准日期', '重量(kg)',
    '注册证号', '注册人', '生产厂家', '生产许可证号', '注册证有效期',
    '供应商单价(CNY)', '成本价(CNY)', '成本价(USD)', '销售价', '库存', '安全库存', '材质等级',
  ]);
  assert.equal(prodCsv[1][3], '曜石黑');
  assert.equal(prodCsv[1][7], 'A-01-01');
  assert.equal(prodCsv[1][9], '是');
  assert.equal(prodCsv[1][14], 'https://example.com/item/1');
  assert.equal(prodCsv[1][18], 'REG-999');
  assert.equal(prodCsv[1][29], '304不锈钢');

  // inv parity (multiWh + archived kept when !wh)
  const invExp = await h.ok('POST', '/api/exports', {
    title: '库存清单', category: '库存管理', sourceKey: 'inv', fileName: '库存清单', format: 'csv',
    regenSpec: { kind: 'inv', ids: [p.id, pArch.id], multiWh: true, whIds: [wh1.id, wh2.id] },
  });
  assert.equal(invExp.record.rowCount, 2, 'archived product must be preserved when !wh');
  const invCsv = parseFirstRows(Buffer.from(await (await fetch(h.base + invExp.downloadUrl, { headers: { Authorization: 'Bearer ' + h.token } })).arrayBuffer()));
  assert.deepEqual(invCsv[0], ['编码', '商品', '规格型号', '分类', '单位', '库存', wh1.name, wh2.name, '安全库存', '成本', '库存金额', '状态', '颜色']);
  assert.equal(invCsv[1][10], '120.00');
  assert.equal(invCsv[1][11], '预警');
  assert.equal(invCsv[1][12], '曜石黑');

  // purchase parity (batch + shipMode + supplierBatch)
  const poExp = await h.ok('POST', '/api/exports', {
    title: '采购单', category: '采购管理', sourceKey: 'purchase', fileName: '采购单', format: 'csv',
    regenSpec: { kind: 'purchase', ids: [po.id] },
  });
  const poCsv = parseFirstRows(Buffer.from(await (await fetch(h.base + poExp.downloadUrl, { headers: { Authorization: 'Bearer ' + h.token } })).arrayBuffer()));
  assert.deepEqual(poCsv[0], ['单号', '采购批次', '运输方式/在途汇总', '供应商批号', '供应商', '日期', '金额', '已付款', '状态', '备注']);
  assert.match(poCsv[1][0], /-B26$/);
  assert.match(poCsv[1][1], /B26 年底合批 \(船运\)/);
  assert.match(poCsv[1][2], /船运 4/);
  assert.equal(poCsv[1][3], 'SB-77');

  // sales parity
  const soExp = await h.ok('POST', '/api/exports', {
    title: '销售单', category: '销售管理', sourceKey: 'sales', fileName: '销售单', format: 'csv',
    regenSpec: { kind: 'sales', ids: [so.id], showGp: false },
  });
  const soCsv = parseFirstRows(Buffer.from(await (await fetch(h.base + soExp.downloadUrl, { headers: { Authorization: 'Bearer ' + h.token } })).arrayBuffer()));
  assert.deepEqual(soCsv[0], ['单号', '客户', '日期', '金额', '已收款', '状态', '备注']);
});

test('Download Center P1-1: 10,001 IDs never silently truncated; >200,000 IDs rejected with explicit 400', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties'] });
  const wh = (await h.ok('GET', '/api/data')).data.warehouses[0];
  const p = await h.ok('POST', '/api/products', { sku: 'CAP-10001', name: '尾项商品', unit: '个', cost: 1, price: 2, stock: 5, wh: wh.id });
  const ids10001 = [...Array.from({ length: 10000 }, (_, i) => `missing-id-${i}`), p.id];
  const r = await h.ok('POST', '/api/exports', {
    title: '库存清单', category: '库存管理', sourceKey: 'inv', fileName: '库存清单_超万ID', format: 'csv',
    regenSpec: { kind: 'inv', ids: ids10001 },
  });
  // If old .slice(0, 10000) ran, p.id at index 10000 would be silently dropped and rowCount would be 0!
  assert.equal(r.record.rowCount, 1, '10,001st ID must not be silently truncated');
  const retried = await h.ok('POST', `/api/exports/${r.record.id}/retry`, {});
  assert.equal(retried.record.rowCount, 1, 'retry must also keep 10,001st ID');

  // >200,000 IDs must explicitly fail with 400 (never silently truncate)
  const tooMany = Array.from({ length: 200001 }, (_, i) => `id-${i}`);
  const failRes = await h.admin('POST', '/api/exports', {
    title: '超限导出', category: '库存管理', sourceKey: 'inv', fileName: '超限导出', format: 'csv',
    regenSpec: { kind: 'inv', ids: tooMany },
  });
  assert.equal(failRes.status, 400);
  assert.match(failRes.data.error, /200000/);
});

test('Download Center P2-3: date ranges preserved & consecutive duplicate dates collapsed (server + client)', async t => {
  const h = await start();
  t.after(() => h.close());
  const td = todayStr();

  const cases = [
    ['收发存汇总_2026-01-01_2026-12-30.xlsx', 'xlsx', '收发存汇总_2026-01-01_2026-12-30.xlsx'],
    ['收发存按大类分组_2026-01-01_2026-12-30_主仓.xlsx', 'xlsx', '收发存按大类分组_2026-01-01_2026-12-30_主仓.xlsx'],
    ['进销存盘点表_2026全年12个月.xlsx', 'xlsx', '进销存盘点表_2026全年12个月.xlsx'],
    ['收发存汇总_2026-01-01_2026-12-30_2026-12-30.xlsx', 'xlsx', '收发存汇总_2026-01-01_2026-12-30.xlsx'],
    [`采购单_${td}_${td}.csv`, 'csv', `采购单_${td}.csv`],
    [`采购单_${td}_${td}_${td}.csv`, 'csv', `采购单_${td}.csv`],
    ['采购单', 'csv', `采购单_${td}.csv`],
  ];
  for (const [input, format, expected] of cases) {
    const res = await h.ok('POST', '/api/exports', {
      title: '文件名校验', category: '库存管理', sourceKey: 'inv', fileName: input, format,
      headers: ['列1'], rows: [['v1']],
    });
    assert.equal(res.record.fileName, expected, `server ${input} -> ${expected}`);
  }

  // Client mirror
  const vm = await import('node:vm');
  const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  const s = html.indexOf('function normalizeExportFileNameClient(');
  const e = html.indexOf('function fmtExportSize(', s);
  const ctx = vm.createContext({ today: () => td });
  vm.runInContext(html.slice(s, e), ctx);
  for (const [input, format, expected] of cases) {
    assert.equal(ctx.normalizeExportFileNameClient(input, format), expected, `client ${input} -> ${expected}`);
  }
});

test('Download Center P2-2/P2-4/P2-5: all 10 Excel exports migrated, zero-selection Excel choice, mutex & honest download error', async () => {
  const vm = await import('node:vm');
  const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');

  // Verify all 10 business Excel export sites use dcExportWorkbook
  const dcCallCount = (html.match(/await dcExportWorkbook\(/g) || []).length;
  assert.ok(dcCallCount >= 11, `expected >= 11 dcExportWorkbook call sites (10 migrated + invOverview), got ${dcCallCount}`);

  // Verify P2-4 toolbar Excel buttons exist beside default CSV buttons
  assert.match(html, /data-act="export" data-id="products"[\s\S]{0,160}data-act="exportXlsx" data-id="products"/);
  assert.match(html, /data-act="export" data-id="inv"[\s\S]{0,160}data-act="exportXlsx" data-id="inv"/);
  assert.match(html, /data-act="export" data-id="\$\{kind\}"[\s\S]{0,160}data-act="exportXlsx" data-id="\$\{kind\}"/);

  // Verify P2-5 in-flight mutex & split generation/download error messages
  const s = html.indexOf('function normalizeExportFileNameClient(');
  const e = html.indexOf('async function dcExportWorkbook(', s);
  let postCalls = 0;
  let releasePost;
  const toasts = [];
  let failDownload = false;
  const ctx = vm.createContext({
    Set, Map, Date, Math, String, Number, Array, JSON, Error, RegExp, encodeURIComponent,
    today: () => todayStr(),
    LS: { get: () => 'tok' },
    document: { getElementById: () => ({ dataset: {} }) },
    toast: (msg, type) => toasts.push({ msg, type }),
    saveFile: () => {},
    api: async () => {
      postCalls++;
      await new Promise(res => { releasePost = res; });
      return { record: { id: 'exp_1', fileName: 'test.csv', rowCount: 1, size: 20, status: 'ready' } };
    },
    fetch: async () => {
      if (failDownload) throw new Error('network reset');
      return { ok: true, headers: { get: () => 'text/csv' }, arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer };
    },
  });
  vm.runInContext(html.slice(s, e), ctx);

  // Double click sends ONLY 1 POST
  const p1 = ctx.dcCreateAndDownload({ title: '测试导出', sourceKey: 'sales', fileName: '测试导出', format: 'csv', rowCount: 1 });
  const p2 = ctx.dcCreateAndDownload({ title: '测试导出', sourceKey: 'sales', fileName: '测试导出', format: 'csv', rowCount: 1 });
  const r2 = await p2;
  assert.equal(r2.skippedDuplicate, true);
  assert.equal(postCalls, 1);
  assert.ok(toasts.some(t => /正在生成中，请勿重复点击/.test(t.msg)));
  releasePost();
  const r1 = await p1;
  assert.equal(r1.downloaded, true);

  // Download interruption after server ready MUST NOT say 生成失败
  toasts.length = 0;
  failDownload = true;
  const p3 = ctx.dcCreateAndDownload({ title: '断网测试', sourceKey: 'sales', fileName: '断网测试', format: 'csv', rowCount: 2 });
  await new Promise(r => setTimeout(r, 10));
  releasePost();
  const r3 = await p3;
  assert.equal(r3.record.status, 'ready');
  assert.equal(r3.downloaded, false);
  assert.ok(toasts.some(t => /已生成成功，但本次下载未发起\/未完成/.test(t.msg)), 'must clearly state generated but download incomplete');
  assert.ok(!toasts.some(t => /导出生成失败/.test(t.msg)), 'must never report generation failed when server succeeded');

  // Verify P2-4 pickExportScope zero-selection respects defaultFormat: 'xlsx'
  const ps = html.indexOf('function pickExportScope(');
  const pe = html.indexOf('async function openDownloadCenter(', ps);
  let picked = null;
  const ctx2 = vm.createContext({
    Set, Array, lists: { sales: { last: [{ id: 's1' }] } },
    getState: () => ({ sel: new Set() }),
    openModal: () => { throw new Error('modal should not open for 0 selection'); },
    document: { getElementById: () => ({}) },
    toast: () => {},
  });
  vm.runInContext(html.slice(ps, pe), ctx2);
  ctx2.pickExportScope('sales', [], (chosen, meta) => { picked = { chosen, meta }; }, { defaultFormat: 'xlsx' });
  assert.equal(picked.meta.format, 'xlsx');
  assert.equal(picked.chosen.length, 1);
});

test('Download Center P1-A/P1-B/P2: 8-case fulfillment status parity, legacy rate*price without uprice & content-aware mutex', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'purchase', 'parties'],
    orderApprove: { sales: false, purchase: false },
    docApprove: { in: false, out: false },
  });
  const initData = (await h.ok('GET', '/api/data')).data;
  const wh = initData.warehouses[0];
  const acct = initData.accounts?.[0]?.id || (await h.ok('POST', '/api/accounts', { name: '默认资金账户', balance: 10000 })).id;
  const sup = await h.ok('POST', '/api/suppliers', { name: '状态测试供应商' });
  const cust = await h.ok('POST', '/api/customers', { name: '状态测试客户' });
  const p = await h.ok('POST', '/api/products', {
    sku: 'ST-PACK-1', name: '箱装测试品', unit: '个', cost: 10, price: 20, stock: 500, wh: wh.id,
    units: [{ name: '箱', rate: 10 }],
  });
  const td = todayStr();

  // Create 4 sales orders covering all fulfillment vs payment combos
  const soPaidUnshipped = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: td, items: [{ productId: p.id, qty: 2, price: 20 }] });
  await h.ok('POST', `/api/orders/sales/${soPaidUnshipped.id}/pay`, { amount: 40, date: td, account: acct });

  const soPartPaidUnshipped = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: td, items: [{ productId: p.id, qty: 4, price: 20 }] });
  await h.ok('POST', `/api/orders/sales/${soPartPaidUnshipped.id}/pay`, { amount: 20, date: td, account: acct });

  const soPartShipPaid = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: td, items: [{ productId: p.id, qty: 4, price: 20 }] });
  await h.ok('POST', `/api/orders/sales/${soPartShipPaid.id}/ship`, { wh: wh.id, date: td, items: [{ productId: p.id, qty: 1 }] });
  await h.ok('POST', `/api/orders/sales/${soPartShipPaid.id}/pay`, { amount: 80, date: td, account: acct });

  const soFullShipUnpaid = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: td, items: [{ productId: p.id, qty: 2, price: 20 }] });
  await h.ok('POST', `/api/orders/sales/${soFullShipUnpaid.id}/ship`, { wh: wh.id, date: td, items: [{ productId: p.id, qty: 2 }] });

  // Create 4 purchase orders covering all fulfillment vs payment combos (+ voided)
  const poPaidUnrecv = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: td, items: [{ productId: p.id, qty: 4, price: 10 }] });
  await h.ok('POST', `/api/orders/purchase/${poPaidUnrecv.id}/pay`, { amount: 40, date: td, account: acct });

  const poPartRecvPaid = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: td, items: [{ productId: p.id, qty: 6, price: 10 }] });
  await h.ok('POST', `/api/orders/purchase/${poPartRecvPaid.id}/receive`, { wh: wh.id, date: td, items: [{ productId: p.id, qty: 2 }] });
  await h.ok('POST', `/api/orders/purchase/${poPartRecvPaid.id}/pay`, { amount: 60, date: td, account: acct });

  const poFullRecvUnpaid = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: td, items: [{ productId: p.id, qty: 2, price: 10 }] });
  await h.ok('POST', `/api/orders/purchase/${poFullRecvUnpaid.id}/receive`, { wh: wh.id, date: td, items: [{ productId: p.id, qty: 2 }] });

  const poVoided = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: td, items: [{ productId: p.id, qty: 1, price: 10 }] });
  await h.ok('POST', `/api/orders/purchase/${poVoided.id}/cancel`, { reason: '测试作废' });

  const parseCsv = buf => buf.subarray(3).toString('utf8').split('\n').map(l => [...l.matchAll(/"((?:[^"]|"")*)"/g)].map(m => m[1].replace(/""/g, '"')));

  // Sales list (CSV) & sales detail (XLSX)
  const soIds = [soPaidUnshipped.id, soPartPaidUnshipped.id, soPartShipPaid.id, soFullShipUnpaid.id];
  const soExp = await h.ok('POST', '/api/exports', {
    title: '销售单', category: '销售管理', sourceKey: 'sales', fileName: '销售单', format: 'csv',
    regenSpec: { kind: 'sales', ids: soIds, showGp: false },
  });
  const soRows = parseCsv(Buffer.from(await (await fetch(h.base + soExp.downloadUrl, { headers: { Authorization: 'Bearer ' + h.token } })).arrayBuffer()));
  assert.deepEqual(soRows.slice(1).map(r => r[5]), ['待发货', '待发货', '部分发货', '已发货'], 'sales statuses must reflect fulfillment, never payment');

  const sodExp = await h.ok('POST', '/api/exports', {
    title: '销售明细', category: '销售管理', sourceKey: 'salesDetail', fileName: '销售明细', format: 'xlsx',
    regenSpec: { kind: 'salesDetail', ids: soIds },
  });
  const sodWb = XLSX.read(Buffer.from(await (await fetch(h.base + sodExp.downloadUrl, { headers: { Authorization: 'Bearer ' + h.token } })).arrayBuffer()));
  const sodAoa = XLSX.utils.sheet_to_json(sodWb.Sheets[sodWb.SheetNames[0]], { header: 1 });
  assert.deepEqual(sodAoa.slice(1).map(r => r[17]), ['待发货', '待发货', '部分发货', '已发货']);

  // Purchase list (CSV) & purchase detail (XLSX)
  const poIds = [poPaidUnrecv.id, poPartRecvPaid.id, poFullRecvUnpaid.id, poVoided.id];
  const poExp = await h.ok('POST', '/api/exports', {
    title: '采购单', category: '采购管理', sourceKey: 'purchase', fileName: '采购单', format: 'csv',
    regenSpec: { kind: 'purchase', ids: poIds },
  });
  const poRows = parseCsv(Buffer.from(await (await fetch(h.base + poExp.downloadUrl, { headers: { Authorization: 'Bearer ' + h.token } })).arrayBuffer()));
  assert.deepEqual(poRows.slice(1).map(r => r[8]), ['已审核', '部分入库', '已入库', '已作废'], 'purchase statuses must reflect fulfillment, never payment');

  const podExp = await h.ok('POST', '/api/exports', {
    title: '采购明细', category: '采购管理', sourceKey: 'purchaseDetail', fileName: '采购明细', format: 'xlsx',
    regenSpec: { kind: 'purchaseDetail', ids: poIds },
  });
  const podWb = XLSX.read(Buffer.from(await (await fetch(h.base + podExp.downloadUrl, { headers: { Authorization: 'Bearer ' + h.token } })).arrayBuffer()));
  const podAoa = XLSX.utils.sheet_to_json(podWb.Sheets[podWb.SheetNames[0]], { header: 1 });
  assert.deepEqual(podAoa.slice(1).map(r => r[13]), ['已审核', '部分入库', '已入库', '已作废']);

  // P1-B: Legacy packaging item with rate=10 and NO uprice -> must compute price * rate (50.00 / 200.00)
  const soPack = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: td, items: [{ productId: p.id, qty: 2, unit: '箱', price: 200 }] });
  const poPack = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: td, items: [{ productId: p.id, qty: 2, unit: '箱', price: 50 }] });
  // Strip uprice directly in backup/restore to simulate legacy ledger record lacking uprice
  const bk = await h.ok('GET', '/api/backup');
  const bkObj = JSON.parse(JSON.stringify(bk));
  const stripUprice = arr => {
    for (const o of (arr || [])) {
      if (o.id === soPack.id || o.id === poPack.id) {
        for (const it of (o.items || [])) { delete it.uprice; it.qty = 20; it.uqty = 2; it.rate = 10; }
      }
    }
  };
  stripUprice(bkObj.data?.sales || bkObj.sales);
  stripUprice(bkObj.data?.purchases || bkObj.purchases);
  const ensurePrices = (arr, pr) => {
    for (const o of (arr || [])) {
      if (o.id === soPack.id || o.id === poPack.id) {
        for (const it of (o.items || [])) it.price = pr;
      }
    }
  };
  ensurePrices(bkObj.data?.sales || bkObj.sales, 20);
  ensurePrices(bkObj.data?.purchases || bkObj.purchases, 5);
  await h.ok('POST', '/api/restore', bkObj);

  const sodPack = await h.ok('POST', '/api/exports', {
    title: '销售明细包装', category: '销售管理', sourceKey: 'salesDetail', fileName: '销售明细包装', format: 'csv',
    regenSpec: { kind: 'salesDetail', ids: [soPack.id] },
  });
  const sodPackRows = parseCsv(Buffer.from(await (await fetch(h.base + sodPack.downloadUrl, { headers: { Authorization: 'Bearer ' + h.token } })).arrayBuffer()));
  assert.equal(sodPackRows[1][11], '2', 'salesDetail uqty');
  assert.equal(sodPackRows[1][12], '箱', 'salesDetail unit');
  assert.equal(sodPackRows[1][13], '200.00', 'salesDetail legacy rate without uprice -> price*rate = 200.00');
  assert.equal(sodPackRows[1][14], '400.00', 'salesDetail lineAmt = 20*20');

  const podPack = await h.ok('POST', '/api/exports', {
    title: '采购明细包装', category: '采购管理', sourceKey: 'purchaseDetail', fileName: '采购明细包装', format: 'csv',
    regenSpec: { kind: 'purchaseDetail', ids: [poPack.id] },
  });
  const podPackRows = parseCsv(Buffer.from(await (await fetch(h.base + podPack.downloadUrl, { headers: { Authorization: 'Bearer ' + h.token } })).arrayBuffer()));
  assert.equal(podPackRows[1][7], '2', 'purchaseDetail uqty');
  assert.equal(podPackRows[1][8], '箱', 'purchaseDetail unit');
  assert.equal(podPackRows[1][9], '50.00', 'purchaseDetail legacy rate without uprice -> price*rate = 50.00');
  assert.equal(podPackRows[1][10], '100.00', 'purchaseDetail lineAmt = 20*5');

  // P2: content-aware mutex key — different rows with identical metadata BOTH succeed; identical request deduplicates
  const vm = await import('node:vm');
  const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  const s = html.indexOf('function normalizeExportFileNameClient(');
  const e = html.indexOf('async function dcExportWorkbook(', s);
  const releases = [];
  const postedRows = [];
  const ctx = vm.createContext({
    Set, Map, Date, Math, String, Number, Array, JSON, Error, RegExp, encodeURIComponent,
    today: () => td,
    LS: { get: () => 'tok' },
    document: { getElementById: () => ({ dataset: {} }) },
    toast: () => {},
    saveFile: () => {},
    api: async (_m, _u, body) => {
      postedRows.push(body.rows);
      await new Promise(res => releases.push(res));
      return { record: { id: 'exp_' + postedRows.length, fileName: 'same.csv', rowCount: 1, size: 10, status: 'ready' } };
    },
    fetch: async () => ({ ok: true, headers: { get: () => 'text/csv' }, arrayBuffer: async () => new Uint8Array([1]).buffer }),
  });
  vm.runInContext(html.slice(s, e), ctx);

  // Same metadata, DIFFERENT rows [[1]] vs [[2]] -> BOTH MUST execute!
  const d1 = ctx.dcCreateAndDownload({ sourceKey: 'sales', title: '同标题', format: 'csv', scopeLabel: '当前筛选全部（1 条）', rowCount: 1, fileName: 'same.csv', headers: ['值'], rows: [['1']] });
  const d2 = ctx.dcCreateAndDownload({ sourceKey: 'sales', title: '同标题', format: 'csv', scopeLabel: '当前筛选全部（1 条）', rowCount: 1, fileName: 'same.csv', headers: ['值'], rows: [['2']] });
  // Truly identical duplicate of d1 -> MUST skip!
  const d1Dup = ctx.dcCreateAndDownload({ sourceKey: 'sales', title: '同标题', format: 'csv', scopeLabel: '当前筛选全部（1 条）', rowCount: 1, fileName: 'same.csv', headers: ['值'], rows: [['1']] });
  assert.equal((await d1Dup).skippedDuplicate, true);
  assert.equal(postedRows.length, 2, 'both distinct-content exports must run while identical dup is skipped');
  assert.deepEqual(postedRows, [[['1']], [['2']]]);
  releases.forEach(fn => fn());
  assert.equal((await d1).downloaded, true);
  assert.equal((await d2).downloaded, true);
});

test('Download Center P1 (round 3): salesDetail smart legacy address parsing & deleted carrier parity', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'shipping'],
    orderApprove: { sales: false, purchase: false },
    docApprove: { in: false, out: false },
  });
  const cust = await h.ok('POST', '/api/customers', { name: '旧地址客户' });
  const p = await h.ok('POST', '/api/products', { sku: 'ADDR-1', name: '地址测试商品', unit: '个', cost: 5, price: 15, stock: 100 });
  const cActive = await h.ok('POST', '/api/carriers', { name: '顺丰速运', zones: [{ name: '默认区', provinces: ['浙江'], firstKg: 1, firstFee: 10, addFee: 2 }] });
  const cDeleted = await h.ok('POST', '/api/carriers', { name: '已停用物流', zones: [{ name: '默认区', provinces: ['浙江'], firstKg: 1, firstFee: 8, addFee: 2 }] });
  const td = todayStr();

  const soNameFirst = await h.ok('POST', '/api/orders/sales', {
    partyId: cust.id, date: td, address: '张三 13800138000 广东省深圳市南山区科技路1号',
    items: [{ productId: p.id, qty: 1, price: 15 }],
  });
  const soAddrFirst = await h.ok('POST', '/api/orders/sales', {
    partyId: cust.id, date: td, address: '广东省深圳市南山区科技路2号 李四 13900139000',
    items: [{ productId: p.id, qty: 1, price: 15 }],
  });
  const soLabeled = await h.ok('POST', '/api/orders/sales', {
    partyId: cust.id, date: td, address: '收件人:王五 电话:0755-88886666 地址:上海市浦东新区世纪大道100号',
    items: [{ productId: p.id, qty: 1, price: 15 }],
  });
  const soPlain = await h.ok('POST', '/api/orders/sales', {
    partyId: cust.id, date: td, address: '浙江省杭州市西湖区文三路88号',
    items: [{ productId: p.id, qty: 1, price: 15 }],
  });

  // Shipments: one active carrier + one soon-to-be-deleted carrier on soPlain
  await h.ok('POST', '/api/shipments', { srcType: 'sales', srcId: soPlain.id, carrierId: cActive.id, packages: [{ trackNo: 'SF123456789', weight: 1 }], date: td });
  await h.ok('POST', '/api/shipments', { srcType: 'sales', srcId: soPlain.id, carrierId: cDeleted.id, packages: [{ trackNo: 'DEL987654321', weight: 1 }], date: td });

  // Strip receiver field & simulate legacy deleted carrier via backup/restore
  const bk = JSON.parse(JSON.stringify(await h.ok('GET', '/api/backup')));
  const dBk = bk.data || bk;
  for (const o of (dBk.sales || [])) {
    if ([soNameFirst.id, soAddrFirst.id, soLabeled.id, soPlain.id].includes(o.id)) delete o.receiver;
  }
  if (Array.isArray(dBk.carriers)) {
    dBk.carriers = dBk.carriers.filter(c => c.id !== cDeleted.id);
  }
  await h.ok('POST', '/api/restore', bk);

  const parseCsv = buf => buf.subarray(3).toString('utf8').split('\n').map(l => [...l.matchAll(/"((?:[^"]|"")*)"/g)].map(m => m[1].replace(/""/g, '"')));
  const ids = [soNameFirst.id, soAddrFirst.id, soLabeled.id, soPlain.id];

  // Server CSV & XLSX
  const rCsv = await h.ok('POST', '/api/exports', {
    title: '销售明细地址校验', category: '销售管理', sourceKey: 'salesDetail', fileName: '销售明细地址校验', format: 'csv',
    regenSpec: { kind: 'salesDetail', ids },
  });
  const csvRows = parseCsv(Buffer.from(await (await fetch(h.base + rCsv.downloadUrl, { headers: { Authorization: 'Bearer ' + h.token } })).arrayBuffer()));
  assert.deepEqual(csvRows[1].slice(3, 6), ['张三', '13800138000', '广东省深圳市南山区科技路1号']);
  assert.deepEqual(csvRows[2].slice(3, 6), ['李四', '13900139000', '广东省深圳市南山区科技路2号']);
  assert.deepEqual(csvRows[3].slice(3, 6), ['王五', '0755-88886666', '上海市浦东新区世纪大道100号']);
  assert.deepEqual(csvRows[4].slice(3, 6), ['旧地址客户', '', '浙江省杭州市西湖区文三路88号']);
  assert.equal(csvRows[4][6], '已删除快递 / 顺丰速运', 'deleted carrier must match frontend carrierLabel');

  const rXlsx = await h.ok('POST', '/api/exports', {
    title: '销售明细地址校验X', category: '销售管理', sourceKey: 'salesDetail', fileName: '销售明细地址校验X', format: 'xlsx',
    regenSpec: { kind: 'salesDetail', ids },
  });
  const wb = XLSX.read(Buffer.from(await (await fetch(h.base + rXlsx.downloadUrl, { headers: { Authorization: 'Bearer ' + h.token } })).arrayBuffer()));
  const aoa = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, defval: '' }).map(r => r.map(c => String(c ?? '')));
  assert.deepEqual(aoa, csvRows, 'CSV & XLSX salesDetail must match cell-by-cell');
});
