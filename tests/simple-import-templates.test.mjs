import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { start } from './helpers/open-api.mjs';

const require = createRequire(import.meta.url);
const XLSX = require('../src/vendor/xlsx.full.min.js');
const HTML = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');

function extractSlice(src, startMarker, endMarker) {
  const s = src.indexOf(startMarker);
  assert.ok(s >= 0, `missing start marker: ${startMarker}`);
  const e = src.indexOf(endMarker, s);
  assert.ok(e > s, `missing end marker: ${endMarker}`);
  return src.slice(s, e);
}

function makeImportVm(extra = {}) {
  const importColsCode = extractSlice(HTML, 'const IMPORT_COLS =', 'function loadXLSX()');
  const preserveCode = extractSlice(HTML, 'function expandSheetMerges(', 'function sheetToRows(');
  const sheetToRowsCode = extractSlice(HTML, 'function sheetToRows(', 'async function downloadTemplate()');
  const simpleHelpersCode = extractSlice(HTML, 'function isSimpleImportTplOn()', 'function importOpen()');
  const docColsStart = HTML.indexOf('const DOC_IMPORT_COLS = [');
  const docColsEnd = HTML.indexOf('];', docColsStart) + 2;
  const docColsCode = HTML.slice(docColsStart, docColsEnd);
  const docFnCode = extractSlice(HTML, 'function getDocImportCols(', 'async function exportMissingProductsSheet(');
  const simpleDocTplCode = extractSlice(HTML, 'function buildSimpleInboundTemplateWorkbook(', 'async function docImportOpen(');
  const ctx = vm.createContext({
    customDefs: () => [],
    fmtDate: d => {
      const y = d.getFullYear();
      const m = String(d.getMonth() + 1).padStart(2, '0');
      const day = String(d.getDate()).padStart(2, '0');
      return `${y}-${m}-${day}`;
    },
    db: { settings: {} },
    XLSX,
    Math, Date, Number, String, Array, Object, Set, Map, RegExp, JSON, Error,
    ...extra,
  });
  vm.runInContext([
    importColsCode,
    docColsCode,
    preserveCode,
    sheetToRowsCode,
    simpleHelpersCode,
    docFnCode,
    simpleDocTplCode,
  ].join('\n'), ctx);
  return ctx;
}

test('default OFF parity: generic template headers and button text match baseline 04b43292', () => {
  const baseHtml = execFileSync('git', ['show', '04b43292:src/index.html'], { encoding: 'utf8', maxBuffer: 50 * 1024 * 1024 });
  const baseImportCols = extractSlice(baseHtml, 'const IMPORT_COLS =', 'function loadXLSX()');
  const curCtx = makeImportVm({ db: { settings: { simpleImportTemplates: false } } });
  const baseCtx = vm.createContext({ customDefs: () => [], db: { settings: {} } });
  vm.runInContext(baseImportCols + '\n' + extractSlice(baseHtml, 'function buildProductTemplateData()', 'function buildProductTemplateWorkbook('), baseCtx);
  const curBuild = extractSlice(HTML, 'function buildProductTemplateData()', 'function buildProductTemplateWorkbook(');
  vm.runInContext(curBuild, curCtx);
  assert.equal(curCtx.isSimpleImportTplOn(), false);
  const baseData = baseCtx.buildProductTemplateData();
  const curData = curCtx.buildProductTemplateData();
  assert.deepEqual(Array.from(curData.head), Array.from(baseData.head));
  assert.equal(curData.guideRows.length, baseData.guideRows.length);
  assert.ok(HTML.includes("isSimpleImportTplOn()) ? '期初商品导入' : '导入商品 / 期初'"));
  assert.ok(HTML.includes('下载原完整模板'));
  assert.ok(HTML.includes('原完整模板'));
});

test('settings persistence, backup/restore, cross-ledger isolation & non-admin 403', async t => {
  const h = await start();
  t.after(() => h.close());

  const init = await h.ok('GET', '/api/data');
  assert.ok(!init.settings?.simpleImportTemplates, 'default must be OFF');

  const nonAdminRole = (init.data?.roles || []).find(r => r.id !== 'admin') || await h.ok('POST', '/api/roles', { name: '仓管测试', perms: ['inv.view', 'inv.in', 'inv.out'] });
  const userRes = await h.ok('POST', '/api/users', { username: 'clerk1', name: '仓管员', roleId: nonAdminRole.id, password: 'Password123!' });
  assert.ok(userRes.id);
  const clerkRes = await h.admin('POST', '/api/login', { username: 'clerk1', password: 'Password123!', company: 'default' }, null);
  assert.equal(clerkRes.status, 200);
  const deny = await h.admin('PUT', '/api/settings', { simpleImportTemplates: true }, clerkRes.data.token);
  assert.equal(deny.status, 403);

  await h.ok('PUT', '/api/settings', { simpleImportTemplates: true });
  const after = await h.ok('GET', '/api/data');
  assert.equal(after.settings.simpleImportTemplates, true);

  // Separate ledger stays unaffected (default OFF)
  const hOther = await start();
  t.after(() => hOther.close());
  assert.ok(!(await hOther.ok('GET', '/api/data')).settings?.simpleImportTemplates, 'other ledger must remain OFF');

  const bk = await h.ok('GET', '/api/backup');
  assert.equal((bk.settings || bk.data?.settings || bk.meta?.settings)?.simpleImportTemplates, true);

  await h.ok('PUT', '/api/settings', { simpleImportTemplates: false });
  assert.equal((await h.ok('GET', '/api/data')).settings.simpleImportTemplates, false);

  await h.ok('POST', '/api/restore', bk);
  assert.equal((await h.ok('GET', '/api/data')).settings.simpleImportTemplates, true);

  // Restart persistence on same data dir
  const keepDir = h.dir;
  await h.close(false);
  const h2 = await start('server', { dir: keepDir });
  t.after(() => h2.close());
  assert.equal((await h2.ok('GET', '/api/data')).settings.simpleImportTemplates, true);
});

test('simplified blank XLSX templates: exact sheets, headers, 0 data rows, text code formats', () => {
  const ctx = makeImportVm({ db: { settings: { simpleImportTemplates: true } } });

  const wbOpen = ctx.buildSimpleOpeningTemplateWorkbook(XLSX);
  assert.deepEqual(Array.from(wbOpen.SheetNames), ['期初商品', '填写说明']);
  const openAoa = XLSX.utils.sheet_to_json(wbOpen.Sheets['期初商品'], { header: 1, defval: '' });
  assert.equal(openAoa.length, 1);
  assert.deepEqual(openAoa[0], ['物资类别', '物资编码', '物资名称', '型号规格', '单位', '单价（成本价）', '期初数量', '仓库', '库位', '备注']);
  assert.equal(wbOpen.Sheets['期初商品']['B1'].z, '@');
  assert.equal(wbOpen.Sheets['期初商品']['H1'].z, '@');
  assert.equal(wbOpen.Sheets['期初商品']['I1'].z, '@');

  const wbIn = ctx.buildSimpleInboundTemplateWorkbook(XLSX);
  assert.deepEqual(Array.from(wbIn.SheetNames), ['入库单', '填写说明']);
  const inAoa = XLSX.utils.sheet_to_json(wbIn.Sheets['入库单'], { header: 1, defval: '' });
  assert.equal(inAoa.length, 1);
  assert.deepEqual(inAoa[0], ['序号', '物资分类', '物资编码', '物资描述', '计量单位', '单价', '数量', '金额', '预留单号', '到货日期', '成本中心']);

  const wbOut = ctx.buildSimpleOutboundTemplateWorkbook(XLSX);
  assert.deepEqual(Array.from(wbOut.SheetNames), ['出库单', '填写说明']);
  const outAoa = XLSX.utils.sheet_to_json(wbOut.Sheets['出库单'], { header: 1, defval: '' });
  assert.equal(outAoa.length, 1);
  assert.deepEqual(outAoa[0], ['序号', '物资编码', '物资描述', '计量单位', '单价（元）', '出库数量', '总价（元）', '领用部位', '领用人', '出库时间', '备注']);
});

test('simplified opening import: leading zeros, cost mapping, bin, multi-wh, no double-add, productMasterOnly', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { simpleImportTemplates: true, modules: ['inventory', 'products', 'reports'], productMasterOnly: false });
  const wh1 = await h.ok('POST', '/api/warehouses', { name: '一号仓', code: '0001' });
  const wh2 = await h.ok('POST', '/api/warehouses', { name: '二号仓', code: '0002' });

  const ctx = makeImportVm({ db: { settings: { simpleImportTemplates: true } } });
  const wsData = [
    ['物资类别', '物资编码', '物资名称', '型号规格', '单位', '单价（成本价）', '期初数量', '仓库', '库位', '备注'],
    ['五金紧固件', '0000123', '不锈钢螺栓', 'M8×30', '个', 2.5, 100, '一号仓', 'A-01-01', '期初备货'],
    ['五金紧固件', '0000456', '镀锌螺母', 'M8', '个', 0.8, 50, '二号仓', '0007', ''],
  ];
  const ws = XLSX.utils.aoa_to_sheet(wsData);
  // Make numeric code with leading zero format to test preservation
  ws['B2'] = { t: 'n', v: 123, z: '0000000', w: '0000123' };
  ws['I3'] = { t: 'n', v: 7, z: '0000', w: '0007' };
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '期初商品');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const parsedWb = XLSX.read(buf);
  const aoa = ctx.sheetToAoaPreserveCodes(XLSX, parsedWb.Sheets['期初商品'], parsedWb);
  const rows = ctx.sheetToRows(aoa);

  assert.equal(rows[0].sku, '0000123');
  assert.equal(rows[0].category, '五金紧固件');
  assert.equal(rows[0].cost, 2.5);
  assert.equal(rows[0].stock, 100);
  assert.equal(rows[0].defaultBin, 'A-01-01');
  assert.equal(rows[1].defaultBin, '0007');

  const r1 = await h.ok('POST', '/api/products/import', { rows, update: true });
  assert.equal(r1.created, 2);

  let prods = (await h.ok('GET', '/api/data')).data.products;
  const p1 = prods.find(p => p.sku === '0000123');
  const p2 = prods.find(p => p.sku === '0000456');
  assert.ok(p1 && p2);
  assert.equal(p1.cost, 2.5);
  assert.equal(p1.stock, 100);
  assert.equal(p1.defaultBin, 'A-01-01');
  assert.equal(p1.wh[wh1.id], 100);
  assert.equal(p2.wh[wh2.id], 50);

  // Re-importing existing SKU must NOT double-add opening stock or overwrite cost
  const r2 = await h.ok('POST', '/api/products/import', {
    rows: [{ sku: '0000123', name: '不锈钢螺栓', category: '五金紧固件', unit: '个', cost: 99, stock: 500, wh: '一号仓' }],
    update: true,
  });
  assert.equal(r2.created, 0);
  assert.equal(r2.updated, 1);
  prods = (await h.ok('GET', '/api/data')).data.products;
  const p1After = prods.find(p => p.sku === '0000123');
  assert.equal(p1After.stock, 100, 'existing product must not double-add opening stock');
  assert.equal(p1After.cost, 2.5, 'stocked product protects original cost');

  // productMasterOnly mode rejects non-zero opening qty
  await h.ok('PUT', '/api/settings', { productMasterOnly: true });
  const badMaster = await h.admin('POST', '/api/products/import', {
    rows: [{ sku: '0000789', name: '纯档案物料', unit: '个', cost: 5, stock: 10, wh: '一号仓' }],
    update: true,
  });
  assert.equal(badMaster.status, 400);
  const okMaster = await h.ok('POST', '/api/products/import', {
    rows: [{ sku: '0000789', name: '纯档案物料', unit: '个', cost: 5, stock: '' }],
    update: true,
  });
  assert.equal(okMaster.created, 1);
});

test('multi-sheet balance/inventory-check XLSX: merged 2-row headers, explicit basis, blocks summary/aging, skips totals, never treats cost center/workshop as wh', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { simpleImportTemplates: true, modules: ['inventory', 'products', 'reports'] });
  const whMain = await h.ok('POST', '/api/warehouses', { name: '备件中心库', code: 'WH-01' });

  const ctx = makeImportVm({ db: { settings: { simpleImportTemplates: true } } });
  assert.equal(ctx._isSummaryLikeSheetName('库龄分析汇总表'), true);
  assert.equal(ctx._isSummaryLikeSheetName('盘盈盘亏差异表'), true);
  assert.equal(ctx._isGuideSheetName('填写说明'), true);
  assert.equal(ctx._isSummaryLikeSheetName('12月盘点明细'), false);

  const wsAoa = [
    ['物资编码', '物资名称', '型号规格', '单位', '年初库存', '', '本期收入', '', '期末库存账面', '', '实际盘点', '', '成本中心', '使用车间', '库位', '备注'],
    ['', '', '', '', '数量', '金额', '数量', '金额', '数量', '金额', '数量', '金额', '', '', '', ''],
    ['000321', '轴承', '6205', '套', 10, 200, 5, 100, 15, 300, 14, 280, 'CC-100', '一车间', 'B-02', '关键备件'],
    ['000654', '油封', 'TC30', '只', 20, 100, 0, 0, 20, 100, 20, 100, 'CC-200', '二车间', 'B-03', ''],
    ['合计', '', '', '', 30, 300, 5, 100, 35, 400, 34, 380, '', '', '', ''],
  ];
  const ws = XLSX.utils.aoa_to_sheet(wsAoa);
  ws['!merges'] = [
    { s: { r: 0, c: 0 }, e: { r: 1, c: 0 } },
    { s: { r: 0, c: 1 }, e: { r: 1, c: 1 } },
    { s: { r: 0, c: 2 }, e: { r: 1, c: 2 } },
    { s: { r: 0, c: 3 }, e: { r: 1, c: 3 } },
    { s: { r: 0, c: 4 }, e: { r: 0, c: 5 } },
    { s: { r: 0, c: 6 }, e: { r: 0, c: 7 } },
    { s: { r: 0, c: 8 }, e: { r: 0, c: 9 } },
    { s: { r: 0, c: 10 }, e: { r: 0, c: 11 } },
  ];
  ws['A3'] = { t: 'n', v: 321, z: '000000', w: '000321' };
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, '12月盘点明细');
  const roundtrip = XLSX.read(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
  const aoa = ctx.sheetToAoaPreserveCodes(XLSX, roundtrip.Sheets['12月盘点明细'], roundtrip);
  const info = ctx.detectBalanceSheetInfo(aoa);
  assert.ok(info && info.isBalanceSheet);
  assert.deepEqual(Array.from(info.qtyGroups.map(g => g.id)), ['opening', 'ending_book', 'actual_count']);

  // Must fail if qtyGroup not selected
  assert.throws(() => ctx.extractBalanceSheetRows(aoa, info, { qtyGroup: '', defaultWh: whMain.name }), /明确选择/);
  // Must fail if importing qty without warehouse
  assert.throws(() => ctx.extractBalanceSheetRows(aoa, info, { qtyGroup: 'actual_count', defaultWh: '' }), /目标仓库/);

  // Extract actual_count with explicit warehouse
  const actualRows = ctx.extractBalanceSheetRows(aoa, info, { qtyGroup: 'actual_count', defaultWh: whMain.name });
  assert.equal(actualRows.length, 2, 'must skip 合计 row');
  assert.equal(actualRows._summary.skippedSummaryRows, 1);
  assert.equal(actualRows[0].sku, '000321');
  assert.equal(actualRows[0].stock, 14);
  assert.equal(actualRows[0].cost, 20); // 280 / 14
  assert.equal(actualRows[0].wh, whMain.name, 'never use 成本中心/使用车间 as warehouse');
  assert.match(actualRows[0].remark, /成本中心:CC-100/);
  assert.match(actualRows[0].remark, /使用车间:一车间/);
  assert.match(actualRows[0].remark, /期初口径:实际盘点/);

  // Profile-only (__none__) leaves stock blank
  const noneRows = ctx.extractBalanceSheetRows(aoa, info, { qtyGroup: '__none__', defaultWh: '' });
  assert.equal(noneRows[0].stock, '');
  assert.equal(noneRows[0].wh, undefined);

  const imp = await h.ok('POST', '/api/products/import', { rows: actualRows, update: true });
  assert.equal(imp.created, 2);
  const p = (await h.ok('GET', '/api/data')).data.products.find(x => x.sku === '000321');
  assert.equal(p.stock, 14);
  assert.equal(p.wh[whMain.id], 14);
});

test('row-2 inbound & row-3 outbound XLSX: leading zeros, reserveNo opt-in grouping, datetime note, extra col preservation, amount diff, outbound no auto-create', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { simpleImportTemplates: true, modules: ['inventory', 'products', 'reports'], docApprove: { in: false, out: false } });
  const whA = await h.ok('POST', '/api/warehouses', { name: '机电库' });
  const p1 = await h.ok('POST', '/api/products', { sku: '000881', name: '压力表', unit: '块', cost: 50, stock: 20, wh: whA.id });
  assert.ok(p1.id);

  const ctx = makeImportVm({ db: { settings: { simpleImportTemplates: true } } });

  // Row-2 header inbound with extra column, reserveNo leading zeros, amount mismatch
  const inAoa = [
    ['2026年12月机电库入库明细'],
    ['序号', '物资分类', '物资编码', '物资描述', '计量单位', '单价', '数量', '金额', '预留单号', '到货日期', '成本中心', '合同号'],
    [1, '仪表', '000881', '压力表', '块', 50, 4, 210, '000991', '2026-12-20', 'CC-动力', 'HT-2026-01'],
    [2, '仪表', '000881', '压力表', '块', 50, 2, 100, '000991', '2026-12-21', 'CC-动力', 'HT-2026-02'],
    ['小计', '', '', '', '', '', 6, 310, '', '', '', ''],
  ];
  const inDefault = ctx.docSheetToRows(inAoa, { defaultDir: '入库', simpleMode: true });
  assert.equal(inDefault.length, 2, 'must skip 小计 row');
  assert.equal(inDefault._mappingSummary.headerRow, 2);
  assert.equal(inDefault._mappingSummary.skippedSummaryRows, 1);
  assert.deepEqual(Array.from(inDefault._mappingSummary.extraCols), ['合同号']);
  assert.equal(inDefault[0].doc || '', '', 'reserveNo must NOT be used as docNo by default');
  assert.equal(inDefault[0].useDept, 'CC-动力');
  assert.equal(inDefault[0].wh || '', '', 'cost center must NOT map to wh');
  assert.match(inDefault[0].note, /预留单号: 000991/);
  assert.match(inDefault[0].note, /序号: 1/);
  assert.match(inDefault[0].note, /合同号: HT-2026-01/);

  const pvIn = await h.ok('POST', '/api/stockdocs/import/preview', { rows: inDefault, defaultDir: '入库', defaultWh: whA.id });
  assert.equal(pvIn.summary.total, 2);
  assert.equal(pvIn.summary.matched, 2);
  assert.equal(pvIn.summary.amountWarningCount, 1);
  assert.equal(pvIn.amountWarnings[0].diff, 10);
  assert.match(pvIn.rows[0].amountWarning, /差额 \+10/);

  // Opt-in groupByReserveNo with inconsistent cross-day dates must be caught cleanly by server
  const inGroupedBad = ctx.docSheetToRows(inAoa, { defaultDir: '入库', simpleMode: true, groupByReserveNo: true });
  assert.equal(inGroupedBad[0].doc, '000991');
  assert.equal(inGroupedBad[1].doc, '000991');
  const pvGroupedBad = await h.ok('POST', '/api/stockdocs/import/preview', { rows: inGroupedBad, defaultDir: '入库', defaultWh: whA.id });
  assert.equal(pvGroupedBad.summary.error, 1);
  assert.match(pvGroupedBad.rows[1].errs.join(''), /不一致/);

  // Row-2 inbound commit preserves note & useDept
  const impIn = await h.ok('POST', '/api/stockdocs/import', { rows: inDefault, defaultDir: '入库', defaultWh: whA.id });
  assert.equal(impIn.docs, 2);
  const docsAfterIn = (await h.ok('GET', '/api/data')).data.stockDocs.filter(d => d.dir === 'in' && d.type !== '期初入库');
  assert.equal(docsAfterIn.length, 2);
  assert.ok(docsAfterIn.some(d => d.items[0].note.includes('预留单号: 000991') && d.items[0].note.includes('合同号: HT-2026-01')));
  assert.ok(docsAfterIn.every(d => d.wh === whA.id && d.useDept === 'CC-动力'));

  // Row-3 header outbound with currency parens, datetime, handler, extra remark preserved per row
  const outAoa = [
    ['公司内部领料汇总'],
    ['编制说明：本表第3行为表头'],
    ['序号', '物资编码', '物资描述', '计量单位', '单价（元）', '出库数量', '总价（元）', '领用部位', '领用人', '出库时间', '备注', '工单号'],
    [1, '000881', '压力表', '块', 50, 3, 150, '锅炉房', '张工', '2026-12-22 14:35:20', '检修领用', 'WO-88'],
  ];
  const outRows = ctx.docSheetToRows(outAoa, { defaultDir: '出库', simpleMode: true });
  assert.equal(outRows.length, 1);
  assert.equal(outRows._mappingSummary.headerRow, 3);
  assert.equal(outRows[0].price, 50);
  assert.equal(outRows[0].qty, 3);
  assert.equal(outRows[0].amount, 150);
  assert.equal(outRows[0].useDept, '锅炉房');
  assert.equal(outRows[0].handler, '张工');
  assert.equal(outRows[0].date, '2026-12-22');
  assert.equal(outRows[0].wh || '', '', '领用部位 must NOT map to wh');
  assert.match(outRows[0].note, /原时间: 14:35:20/);
  assert.match(outRows[0].note, /工单号: WO-88/);
  assert.equal(outRows[0].remark, '检修领用');

  const impOut = await h.ok('POST', '/api/stockdocs/import', { rows: outRows, defaultDir: '出库', defaultWh: whA.id });
  assert.equal(impOut.docs, 1);
  const outDoc = (await h.ok('GET', '/api/data')).data.stockDocs.find(d => d.dir === 'out');
  assert.equal(outDoc.wh, whA.id);
  assert.equal(outDoc.useDept, '锅炉房');
  assert.equal(outDoc.handler, '张工');
  assert.equal(outDoc.date, '2026-12-22');
  assert.equal(outDoc.remark, '检修领用');
  assert.match(outDoc.items[0].note, /原时间: 14:35:20/);
  assert.match(outDoc.items[0].note, /工单号: WO-88/);

  // Outbound strictly refuses auto-creating missing product
  const outMiss = await h.admin('POST', '/api/stockdocs/import', {
    rows: [{ dir: '出库', date: '2026-12-22', sku: 'NO-SUCH-SKU', name: '不存在商品', qty: 1, unit: '个' }],
    autoCreateMissing: true,
    defaultWh: whA.id,
  });
  assert.equal(outMiss.status, 400);

  // Backward compatibility: explicit docNo on Row 1 + blank docNo on Row 2 still inherits cleanly
  const oldCompat = ctx.docSheetToRows([
    ['单据编号', '日期', '方向', '业务类型', '仓库', '商品编码', '数量', '单位', '单价', '备注'],
    ['RK-OLD-001', '2026-12-22', '入库', '其他入库', '机电库', '000881', 1, '块', 50, '旧格式首行'],
    ['', '', '', '', '', '000881', 2, '块', 50, '旧格式续行'],
  ]);
  assert.equal(oldCompat.length, 2);
  assert.equal(oldCompat[0].doc, 'RK-OLD-001');
  assert.equal(oldCompat[1].doc, 'RK-OLD-001');
  assert.equal(oldCompat[1].date, '2026-12-22');
  assert.equal(oldCompat[1].dir, '入库');
  assert.match(oldCompat[1].note, /备注: 旧格式续行/);
  const impOld = await h.ok('POST', '/api/stockdocs/import', { rows: oldCompat });
  assert.equal(impOld.docs, 1);

  // Cross-day unnumbered outbound rows remain independent and preserve distinct useDept/dates
  const outCross = ctx.docSheetToRows([
    ['序号', '物资编码', '物资描述', '计量单位', '单价（元）', '出库数量', '总价（元）', '领用部位', '领用人', '出库时间', '备注'],
    [1, '000881', '压力表', '块', 50, 1, 50, '一车间', '甲', '2026-12-20 09:00:00', '当日'],
    [2, '000881', '压力表', '块', 50, 1, 50, '二车间', '乙', '2026-12-21 15:30:00', '跨日'],
  ], { defaultDir: '出库', simpleMode: true });
  const pvOutCross = await h.ok('POST', '/api/stockdocs/import/preview', { rows: outCross, defaultDir: '出库', defaultWh: whA.id });
  assert.equal(pvOutCross.summary.total, 2);
  assert.equal(pvOutCross.summary.matched, 2);
  assert.equal(pvOutCross.summary.error, 0);
  const impOutCross = await h.ok('POST', '/api/stockdocs/import', { rows: outCross, defaultDir: '出库', defaultWh: whA.id });
  assert.equal(impOutCross.docs, 2);
});

test('Dot P1-1 & P1-2: OFF parity (30-col DOC_IMPORT_COLS, 预留单号→doc, 0.02 threshold) & flat 1-row balance table detection', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'reports'], docApprove: { in: false, out: false } });
  const wh = await h.ok('POST', '/api/warehouses', { name: '默认检验库' });
  await h.ok('POST', '/api/products', { sku: '000100', name: '平铺测试件', unit: '个', cost: 10, stock: 50, wh: wh.id });

  const ctxOff = makeImportVm({ db: { settings: { simpleImportTemplates: false } } });
  // Exact 30 columns matching baseline 04b43292
  const docCols = vm.runInContext('DOC_IMPORT_COLS', ctxOff);
  assert.equal(docCols.length, 30, 'DOC_IMPORT_COLS must remain exact 30 columns when OFF');
  assert.ok(docCols[0][2].includes('预留单号'), 'OFF DOC_IMPORT_COLS must keep 预留单号 alias on doc');

  // OFF mode: two rows with 预留单号=0001 group into same doc='0001'
  const rsvAoa = [
    ['预留单号', '日期', '方向', '商品编码', '数量', '单价', '金额'],
    ['0001', '2026-12-20', '入库', '000100', 1, 10, 10.015],
    ['0001', '2026-12-20', '入库', '000100', 2, 10, 20],
  ];
  const offRows = ctxOff.docSheetToRows(rsvAoa, { simpleMode: false });
  assert.equal(offRows[0].doc, '0001');
  assert.equal(offRows[1].doc, '0001');

  // Amount threshold: OFF uses > 0.02 (0.015 NOT warned), ON uses > 0.01 (0.015 IS warned)
  const pvOff = await h.ok('POST', '/api/stockdocs/import/preview', { rows: [{ doc: 'RK-TH-1', dir: '入库', date: '2026-12-20', sku: '000100', qty: 1, price: 10, amount: 10.015 }], defaultWh: wh.id });
  assert.equal(pvOff.summary.amountWarningCount, 0, 'OFF must keep 0.02 threshold');
  await h.ok('PUT', '/api/settings', { simpleImportTemplates: true });
  const pvOn = await h.ok('POST', '/api/stockdocs/import/preview', { rows: [{ doc: 'RK-TH-1', dir: '入库', date: '2026-12-20', sku: '000100', qty: 1, price: 10, amount: 10.015 }], defaultWh: wh.id });
  assert.equal(pvOn.summary.amountWarningCount, 1, 'ON must use 0.01 threshold');
  await h.ok('PUT', '/api/settings', { simpleImportTemplates: false });
  const pvOffAgain = await h.ok('POST', '/api/stockdocs/import/preview', { rows: [{ doc: 'RK-TH-1', dir: '入库', date: '2026-12-20', sku: '000100', qty: 1, price: 10, amount: 10.015 }], defaultWh: wh.id });
  assert.equal(pvOffAgain.summary.amountWarningCount, 0, 'toggling OFF restores 0.02 threshold');

  // ON mode: flat 1-row balance table (期初 5 / 期末 17 / 实际 15) MUST be detected & require explicit selection
  const flatAoa = [
    ['物资编码', '物资名称', '单位', '期初库存', '期末库存', '实际盘点', '成本中心'],
    ['000999', '平铺物料', '套', 5, 17, 15, 'CC-甲'],
  ];
  const flatInfo = ctxOff.detectBalanceSheetInfo(flatAoa);
  assert.ok(flatInfo && flatInfo.isBalanceSheet && flatInfo.isFlatSingleRow, 'flat 1-row multi-qty balance sheet must be detected');
  assert.deepEqual(Array.from(flatInfo.qtyGroups.map(g => g.id)), ['opening', 'ending_book', 'actual_count']);
  assert.throws(() => ctxOff.extractBalanceSheetRows(flatAoa, flatInfo, { qtyGroup: '', defaultWh: wh.name }), /明确选择/);
  const actual = ctxOff.extractBalanceSheetRows(flatAoa, flatInfo, { qtyGroup: 'actual_count', defaultWh: wh.name });
  assert.equal(actual[0].stock, 15);
  assert.equal(actual[0].wh, wh.name);
  assert.match(actual[0].remark, /成本中心:CC-甲/);
  const ending = ctxOff.extractBalanceSheetRows(flatAoa, flatInfo, { qtyGroup: 'ending_book', defaultWh: wh.name });
  assert.equal(ending[0].stock, 17);
});

test('Dot P1-direction: shared header detection, sheet vs title direction detection, and conflict handling', () => {
  const ctx = makeImportVm({ db: { settings: { simpleImportTemplates: true } } });

  // Sheet 1: named 入库明细 with inbound title
  const s1Aoa = [
    ['物资入库单'],
    ['物资编码', '物资名称', '数量', '单价'],
    ['000100', '垫片', 5, 2],
  ];
  const d1 = ctx.detectDocSheetDirection(s1Aoa, '入库明细', true);
  assert.equal(d1.dir, '入库');
  assert.equal(d1.titleDir, '入库');
  assert.equal(d1.sheetDir, '入库');
  assert.equal(d1.conflict, '');

  // Sheet 2: named 明细 (neutral) with outbound title -> MUST detect 出库
  const s2Aoa = [
    ['2026年12月物资出库明细表'],
    ['序号', '物资编码', '物资描述', '计量单位', '单价（元）', '出库数量'],
    [1, '000100', '垫片', '个', 2, 3],
  ];
  const d2 = ctx.detectDocSheetDirection(s2Aoa, '明细', true);
  assert.equal(d2.dir, '出库');
  assert.equal(d2.titleDir, '出库');
  assert.equal(d2.sheetDir, '');
  assert.equal(d2.conflict, '');

  // Sheet 3: named 明细 (neutral) with NO direction in title -> MUST return '' (never leak previous auto dir)
  const s3Aoa = [
    ['物资编码', '物资名称', '数量'],
    ['000100', '垫片', 1],
  ];
  const d3 = ctx.detectDocSheetDirection(s3Aoa, '明细', true);
  assert.equal(d3.dir, '');
  assert.equal(d3.conflict, '');

  // Sheet 4: sheet name says 入库, title says 出库 -> MUST report conflict & leave dir ''
  const d4 = ctx.detectDocSheetDirection(s2Aoa, '入库明细', true);
  assert.equal(d4.dir, '');
  assert.equal(d4.titleDir, '出库');
  assert.equal(d4.sheetDir, '入库');
  assert.match(d4.conflict, /冲突/);
});

test('Dot P2 (round 4): exact direction source classification (explicit / sameDoc / title / default) with ON & OFF modes', () => {
  for (const simpleMode of [true, false]) {
    const ctx = makeImportVm({ db: { settings: { simpleImportTemplates: simpleMode } } });

    // 1) Exact Dot repro: A001 Row 1 explicit 入库, Row 2 same-doc continuation blank doc/dir, defaultDir='出库'
    const contAoa = [
      ['单据编号', '日期', '方向', '商品编码', '数量', '单位', '单价'],
      ['A001', '2026-12-20', '入库', '000100', 2, '个', 5],
      ['', '', '', '000100', 3, '个', 5],
    ];
    const contRows = ctx.docSheetToRows(contAoa, { defaultDir: '出库', simpleMode });
    assert.deepEqual(Array.from(contRows, r => r.dir), ['入库', '入库']);
    assert.equal(contRows[0]._inherited.dirSource, 'explicit');
    assert.equal(contRows[0]._inherited.dirFromDefault, false);
    assert.equal(contRows[1]._inherited.dirSource, 'sameDoc');
    assert.equal(contRows[1]._inherited.dirFromDefault, false);

    // 2) Mixed: A001 explicit 入库 + continuation blank + B002 explicit blank dir + defaultDir='出库'
    const mixAoa = [
      ['单据编号', '日期', '方向', '商品编码', '数量', '单位', '单价'],
      ['A001', '2026-12-20', '入库', '000100', 2, '个', 5],
      ['', '', '', '000100', 3, '个', 5],
      ['B002', '2026-12-21', '', '000100', 1, '个', 5],
    ];
    const mixRows = ctx.docSheetToRows(mixAoa, { defaultDir: '出库', simpleMode });
    assert.deepEqual(Array.from(mixRows, r => r.dir), ['入库', '入库', '出库']);
    assert.deepEqual(Array.from(mixRows, r => r._inherited.dirSource), ['explicit', 'sameDoc', 'default']);
    assert.deepEqual(Array.from(mixRows, r => r._inherited.dirFromDefault), [false, false, true]);

    // 3) Same-doc Row 1 blank (filled from defaultDir='出库') + Row 2 continuation blank -> BOTH dirFromDefault=true
    const defContAoa = [
      ['单据编号', '日期', '方向', '商品编码', '数量', '单位', '单价'],
      ['C001', '2026-12-20', '', '000100', 2, '个', 5],
      ['', '', '', '000100', 4, '个', 5],
    ];
    const defContRows = ctx.docSheetToRows(defContAoa, { defaultDir: '出库', simpleMode });
    assert.deepEqual(Array.from(defContRows, r => r.dir), ['出库', '出库']);
    assert.deepEqual(Array.from(defContRows, r => r._inherited.dirSource), ['default', 'sameDoc']);
    assert.deepEqual(Array.from(defContRows, r => r._inherited.dirFromDefault), [true, true]);

    // 4) Title-inferred (no defaultDir) + same-doc continuation -> title + sameDoc, dirFromDefault=false
    const titleAoa = [
      ['2026年12月物资入库单'],
      ['单据编号', '日期', '方向', '商品编码', '数量', '单位', '单价'],
      ['T001', '2026-12-20', '', '000100', 2, '个', 5],
      ['', '', '', '000100', 1, '个', 5],
    ];
    const titleRows = ctx.docSheetToRows(titleAoa, { simpleMode });
    assert.deepEqual(Array.from(titleRows, r => r.dir), ['入库', '入库']);
    assert.deepEqual(Array.from(titleRows, r => r._inherited.dirSource), ['title', 'sameDoc']);
    assert.deepEqual(Array.from(titleRows, r => r._inherited.dirFromDefault), [false, false]);

    // 5) Independent unnumbered blank row + defaultDir='出库'
    const indepAoa = [
      ['物资编码', '物资名称', '数量', '单价', '到货日期'],
      ['000100', '垫片', 2, 5, '2026-12-20'],
    ];
    const indepRows = ctx.docSheetToRows(indepAoa, { defaultDir: '出库', simpleMode });
    assert.equal(indepRows[0].dir, '出库');
    assert.equal(indepRows[0]._inherited.dirSource, 'default');
    assert.equal(indepRows[0]._inherited.dirFromDefault, true);
  }
});
