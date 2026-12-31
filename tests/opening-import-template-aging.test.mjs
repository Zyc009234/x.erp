import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.js');
const INDEX_HTML = path.join(ROOT, 'src', 'index.html');

async function startServer(t) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-oita-'));
  const port = 47000 + Math.floor(Math.random() * 1500);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dataDir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, TZ: 'Asia/Shanghai', XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString(); });
  t.after(async () => {
    if (child.exitCode === null) {
      await new Promise(resolve => {
        child.once('exit', resolve);
        try { child.kill('SIGTERM'); } catch { resolve(); }
        setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000);
      });
    }
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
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
  const adminToken = (await req('POST', '/api/login', { username: 'admin', password: 'admin123' })).data.token;
  return { req, adminToken, dataDir };
}

const todayStr = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function loadImportHelpers({ db = { settings: {} }, prefs = {} } = {}) {
  const html = fs.readFileSync(INDEX_HTML, 'utf8');
  const s = html.indexOf('const IMPORT_COLS =');
  const e = html.indexOf('function detectBalanceSheetInfo(');
  assert.ok(s > 0 && e > s);
  const ctx = {
    db,
    prefs,
    customDefs: () => [],
    DOC_IMPORT_COLS: [],
    today: todayStr,
    isSimpleImportTplOn: () => !!(db?.settings?.simpleImportTemplates),
    SIMPLE_OPENING_COLS: [
      ['category', '物资类别'], ['sku', '物资编码'], ['name', '物资名称'], ['spec', '型号规格'], ['unit', '单位'],
      ['cost', '单价（成本价）'], ['stock', '期初数量'], ['wh', '仓库'], ['defaultBin', '库位'], ['remark', '备注'],
    ],
  };
  vm.createContext(ctx);
  vm.runInContext(html.slice(s, e) + '\nthis.IMPORT_COLS = IMPORT_COLS;', ctx);
  return ctx;
}

function loadAgingRows(dataSnap) {
  const html = fs.readFileSync(INDEX_HTML, 'utf8');
  const s = html.indexOf('function batchAgeOriginText(');
  const e = html.indexOf('function pageAging(');
  assert.ok(s > 0 && e > s);
  const logs = dataSnap.data.stockLogs || [];
  const ctx = {
    db: { ...dataSnap.data, settings: dataSnap.settings },
    AGE_BUCKETS: [[30, '30 天内'], [90, '31-90 天'], [180, '91-180 天'], [365, '181-365 天'], [Infinity, '1 年以上']],
    today: todayStr,
    sum: (arr, fn) => arr.reduce((a, x) => a + (+fn(x) || 0), 0),
    whQty: (p, wid) => !wid ? (+p.stock || 0) : (+(p.wh && p.wh[wid] != null ? p.wh[wid] : 0)),
    logWh: l => l.wh || 'w1',
    isTransferLog: l => !!(l && (l.kind === '调拨出库' || l.kind === '调拨入库')),
    invAlertCfg: () => ({ staleDays: 90, idleDays: 180, catStaleDays: {}, whStaleDays: {} }),
    effectiveStaleDays: () => 90,
    logsByProduct: () => {
      const g = {};
      const sorted = [...logs].filter(l => l && !l.voided).sort((a, b) => String(a.date || '').localeCompare(String(b.date || '')) || (Number(a.postingSeq || 0) - Number(b.postingSeq || 0)) || String(a.id || '').localeCompare(String(b.id || '')));
      for (const l of sorted) { (g[l.productId] = g[l.productId] || []).push(l); }
      return g;
    },
  };
  vm.createContext(ctx);
  vm.runInContext(html.slice(s, e), ctx);
  return ctx;
}

test('1. Zero-stock opening import root causes: existing zero, existing positive, docApprove pending, header aliases', async t => {
  const { req, adminToken } = await startServer(t);
  const d0 = (await req('GET', '/api/data', undefined, adminToken)).data;
  const wh1 = d0.data.warehouses[0];
  const wh2 = (await req('POST', '/api/warehouses', { name: '分仓二' }, adminToken)).data;

  // Header alias + unmapped quantity header detection
  const impCtx = loadImportHelpers();
  const aliasRows = impCtx.sheetToRows([
    ['商品编码', '商品名称', '当前库存'],
    ['AL-1', '别名测试', 33],
  ]);
  assert.equal(aliasRows[0].stock, 33, '当前库存 must map to stock');
  const unmappedRows = impCtx.sheetToRows([
    ['商品编码', '商品名称', '神秘库存量'],
    ['UNM-1', '未映射列测试', 44],
  ]);
  assert.equal('stock' in unmappedRows[0], false);
  assert.deepEqual(Array.from(unmappedRows._unmappedQtyHeaders), ['神秘库存量']);

  // Seed existing SKU with stock=0 (no logs) and existing SKU with stock=10
  const pZero = (await req('POST', '/api/products', { sku: 'EX-0', name: '零库存件', unit: '件', stock: 0, cost: 5 }, adminToken)).data;
  const pPos = (await req('POST', '/api/products', { sku: 'EX-10', name: '有库存件', unit: '件', stock: 10, wh: wh1.id, cost: 8 }, adminToken)).data;

  const mixRows = [
    { sku: 'NEW-25', name: '新品入库', unit: '件', stock: 25, cost: 4, wh: wh2.name },
    { sku: 'NEW-0', name: '新品零库存', unit: '件', stock: 0, cost: 4 },
    { sku: 'EX-0', name: '零库存件', unit: '件', stock: 50, cost: 5, wh: wh1.name },
    { sku: 'EX-10', name: '有库存件', unit: '件', stock: 99, cost: 8, wh: wh1.name },
  ];

  // Default preview: EX-0 flagged as existingZeroNotPostedRows=1, EX-10 as stockSkippedExistingRows=1
  const prevDefault = await req('POST', '/api/products/import/preview', { rows: mixRows, update: true }, adminToken);
  assert.equal(prevDefault.status, 200, prevDefault.text);
  assert.equal(prevDefault.data.summary.stockPostedRows, 1);
  assert.equal(prevDefault.data.summary.stockPostedQty, 25);
  assert.equal(prevDefault.data.summary.masterOnlyRows, 1);
  assert.equal(prevDefault.data.summary.existingZeroNotPostedRows, 1);
  assert.equal(prevDefault.data.summary.stockSkippedExistingRows, 1);
  assert.equal(prevDefault.data.summary.whTotals.length, 1);
  assert.equal(prevDefault.data.summary.whTotals[0].whId, wh2.id);

  // Opt-in allowExistingZeroOpening=true: EX-0 gets backfilled (+50), EX-10 stays protected (10)!
  const commitOpt = await req('POST', '/api/products/import', { rows: mixRows, update: true, allowExistingZeroOpening: true }, adminToken);
  assert.equal(commitOpt.status, 200, commitOpt.text);
  assert.equal(commitOpt.data.stockPostedRows, 2);
  assert.equal(commitOpt.data.stockPostedQty, 75);
  assert.equal(commitOpt.data.stockSkippedExistingRows, 1);
  assert.equal(commitOpt.data.existingZeroNotPostedRows, 0);

  const after = (await req('GET', '/api/data', undefined, adminToken)).data.data.products;
  assert.equal(after.find(p => p.sku === 'NEW-25').wh[wh2.id], 25);
  assert.equal(after.find(p => p.sku === 'NEW-0').stock, 0);
  assert.equal(after.find(p => p.id === pZero.id).wh[wh1.id], 50);
  assert.equal(after.find(p => p.id === pPos.id).wh[wh1.id], 10);

  // docApprove.in=true + POST /api/stockdocs/import reports pendingApprovalCount accurately
  assert.equal((await req('PUT', '/api/settings', { docApprove: { in: true, out: false } }, adminToken)).status, 200);
  const docImp = await req('POST', '/api/stockdocs/import', {
    rows: [{ doc: 'OP-PEND-1', dir: 'in', type: '期初入库', wh: wh1.name, sku: 'NEW-0', qty: 12, price: 4 }],
  }, adminToken);
  assert.equal(docImp.status, 200, docImp.text);
  assert.equal(docImp.data.pendingApprovalCount, 1);
  const afterDoc = (await req('GET', '/api/data', undefined, adminToken)).data.data.products;
  assert.equal(afterDoc.find(p => p.sku === 'NEW-0').stock, 0, 'stock must stay 0 while pending approval');
});

test('2. P1-A & P1-B fixed: order-independent repeat guard and duplicate check before auto batch generation', async t => {
  const { req, adminToken } = await startServer(t);

  // P1-A: explicit batch numbers reordered
  const rowsOrig = [
    { sku: 'OA-1', name: '甲物料', unit: '件', batchNo: 'B1', origInDate: '2024-06-01', cost: 10, stock: 5 },
    { sku: 'OA-2', name: '乙物料', unit: '件', batchNo: 'B2', origInDate: '2024-07-01', cost: 20, stock: 8 },
  ];
  const first = await req('POST', '/api/products/import', { rows: rowsOrig, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block' }, adminToken);
  assert.equal(first.status, 200, first.text);

  const reorderedPrev = await req('POST', '/api/products/import/preview', { rows: [...rowsOrig].reverse(), importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block' }, adminToken);
  assert.equal(reorderedPrev.status, 200);
  assert.equal(reorderedPrev.data.canConfirm, false, 'reordered repeat MUST be blocked');
  assert.ok(reorderedPrev.data.alreadyImported, 'alreadyImported MUST be detected regardless of row order');
  const reorderedCommit = await req('POST', '/api/products/import', { rows: [...rowsOrig].reverse(), importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block' }, adminToken);
  assert.equal(reorderedCommit.status, 409);

  // Explicit allowReimport=true permits legitimate independent repeat
  const intentional = await req('POST', '/api/products/import', { rows: [...rowsOrig].reverse(), importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block', allowReimport: true }, adminToken);
  assert.equal(intentional.status, 200, intentional.text);

  // Explicit row-level wh with different top-level default wh MUST still trigger alreadyImported
  const dWh = (await req('GET', '/api/data', undefined, adminToken)).data;
  const wh1 = dWh.data.warehouses[0];
  const wh2 = (await req('POST', '/api/warehouses', { name: '校验分仓' }, adminToken)).data;
  const rowsWithWh = [
    { sku: 'OA-WH1', name: '仓级指纹一', unit: '件', batchNo: 'BW1', origInDate: '2024-06-01', cost: 10, stock: 3, wh: wh1.name },
    { sku: 'OA-WH2', name: '仓级指纹二', unit: '件', batchNo: 'BW2', origInDate: '2024-07-01', cost: 20, stock: 4, wh: wh1.name },
  ];
  assert.equal((await req('POST', '/api/products/import', { rows: rowsWithWh, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block', wh: wh1.id }, adminToken)).status, 200);
  const diffDefaultWhPrev = await req('POST', '/api/products/import/preview', { rows: [...rowsWithWh].reverse(), importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block', wh: wh2.id }, adminToken);
  assert.equal(diffDefaultWhPrev.status, 200);
  assert.equal(diffDefaultWhPrev.data.canConfirm, false, 'changing top-level default wh must not bypass duplicate guard when row wh is explicit');
  assert.ok(diffDefaultWhPrev.data.alreadyImported);

  // P1-B: two identical blank-batchNo rows of qty 5 with auto_traceable MUST flag duplicate BEFORE auto-generating batch numbers!
  const dupBlank = [
    { sku: 'OB-1', name: '重复无批号', unit: '件', batchNo: '', origInDate: '2024-05-01', cost: 10, stock: 5 },
    { sku: 'OB-1', name: '重复无批号', unit: '件', batchNo: '', origInDate: '2024-05-01', cost: 10, stock: 5 },
  ];
  const dupPrev = await req('POST', '/api/products/import/preview', { rows: dupBlank, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'auto_traceable' }, adminToken);
  assert.equal(dupPrev.status, 200, dupPrev.text);
  assert.equal(dupPrev.data.summary.duplicateRows, 1);
  assert.equal(dupPrev.data.canConfirm, false);
  const dupBlock = await req('POST', '/api/products/import', { rows: dupBlank, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'auto_traceable' }, adminToken);
  assert.equal(dupBlock.status, 409);
  const midProds = (await req('GET', '/api/data', undefined, adminToken)).data.data.products;
  assert.ok(!midProds.some(p => p.sku === 'OB-1'), '0 stock/product written when duplicate blocked');

  // Explicit confirmDuplicateRows=true succeeds with 2 distinct traceable batches totaling 10
  const dupAllow = await req('POST', '/api/products/import', { rows: dupBlank, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'auto_traceable', confirmDuplicateRows: true }, adminToken);
  assert.equal(dupAllow.status, 200, dupAllow.text);
  assert.equal(dupAllow.data.totalQty, 10);
  const afterData = (await req('GET', '/api/data', undefined, adminToken)).data.data;
  const obProd = afterData.products.find(p => p.sku === 'OB-1');
  assert.equal(obProd.stock, 10);
  const obBatches = afterData.batches.filter(b => b.productId === obProd.id && b.qty > 0);
  assert.equal(obBatches.length, 2);
  assert.notEqual(obBatches[0].no, obBatches[1].no);

  // Reordered auto_traceable repeat must ALSO be blocked!
  const dupReorder = await req('POST', '/api/products/import/preview', { rows: [...dupBlank].reverse(), importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'auto_traceable', confirmDuplicateRows: true }, adminToken);
  assert.equal(dupReorder.data.canConfirm, false);
  assert.ok(dupReorder.data.alreadyImported);
});

test('3. Template column customization: locked required keys, user vs ledger precedence, legacy compat & backup/restore', async t => {
  const { req, adminToken } = await startServer(t);

  // Default unchanged
  const defCtx = loadImportHelpers();
  assert.ok(defCtx.buildProductTemplateData().head.includes('颜色'));
  assert.ok(defCtx.buildProductTemplateData().head.includes('品牌'));

  // Ledger config removes color & brand, tries to remove locked 'sku' -> server keeps 'sku' & 'name'
  const saveRes = await req('PUT', '/api/settings', {
    importTemplateConfig: { standard: ['unit', 'cost', 'stock', 'wh'] },
  }, adminToken);
  assert.equal(saveRes.status, 200, saveRes.text);
  const s1 = (await req('GET', '/api/data', undefined, adminToken)).data.settings;
  assert.ok(s1.importTemplateConfig.standard.includes('sku'));
  assert.ok(s1.importTemplateConfig.standard.includes('name'));
  assert.ok(!s1.importTemplateConfig.standard.includes('color'));

  const ledgerCtx = loadImportHelpers({ db: { settings: s1 }, prefs: {} });
  const ledgerHead = ledgerCtx.buildProductTemplateData().head;
  assert.ok(ledgerHead.includes('商品编码') && ledgerHead.includes('商品名称'));
  assert.ok(!ledgerHead.includes('颜色') && !ledgerHead.includes('品牌'));

  // User pref overrides ledger config cleanly
  const userCtx = loadImportHelpers({ db: { settings: s1 }, prefs: { importTemplateConfig: { standard: ['sku', 'name', 'color', 'stock'] } } });
  const userHead = userCtx.buildProductTemplateData().head;
  assert.ok(userHead.includes('颜色') && !userHead.includes('品牌'));

  // Backup/restore preserves importTemplateConfig
  const bak = (await req('GET', '/api/backup', undefined, adminToken)).data;
  assert.deepEqual(bak.settings.importTemplateConfig.standard, s1.importTemplateConfig.standard);
  assert.equal((await req('PUT', '/api/settings', { importTemplateConfig: null }, adminToken)).status, 200);
  assert.equal((await req('GET', '/api/data', undefined, adminToken)).data.settings.importTemplateConfig, undefined);
  assert.equal((await req('POST', '/api/restore', bak, adminToken)).status, 200);
  assert.ok((await req('GET', '/api/data', undefined, adminToken)).data.settings.importTemplateConfig.standard.includes('unit'));

  // Both minimal template AND legacy full template import cleanly without dropping existing color
  assert.equal((await req('POST', '/api/products', { sku: 'TPL-1', name: '保留颜色件', color: '红色', unit: '件', stock: 0 }, adminToken)).status, 200);
  assert.equal((await req('POST', '/api/products/import', { update: true, rows: [{ sku: 'TPL-1', name: '保留颜色件', unit: '件', cost: 9 }] }, adminToken)).status, 200);
  const pAfter = (await req('GET', '/api/data', undefined, adminToken)).data.data.products.find(p => p.sku === 'TPL-1');
  assert.equal(pAfter.color, '红色', 'omitting color column MUST NOT wipe existing DB color field');
});

test('4. Historical aging separation, unknown-date honesty, multi-wh/batch, transfer & return inheritance (FE/BE parity)', async t => {
  const { req, adminToken } = await startServer(t);
  const td = todayStr();
  const d0 = (await req('GET', '/api/data', undefined, adminToken)).data;
  const wh1 = d0.data.warehouses[0];
  const wh2 = (await req('POST', '/api/warehouses', { name: '分仓二' }, adminToken)).data;

  // Batch opening import: SKU AGE-MIX with 3 distinct historical origins (2022-05-10, 2025-03-01, unknown) + separate bookDate = today
  const rows = [
    { sku: 'AGE-MIX', name: '混龄轴承', spec: '6205', unit: '套', category: '备件', batchNo: 'B-OLD', origInDate: '2022-05-10', bookDate: td, cost: 100, stock: 5, wh: wh1.name },
    { sku: 'AGE-MIX', name: '混龄轴承', spec: '6205', unit: '套', category: '备件', batchNo: 'B-MID', origInDate: '2025-03-01', bookDate: td, cost: 100, stock: 3, wh: wh1.name },
    { sku: 'AGE-MIX', name: '混龄轴承', spec: '6205', unit: '套', category: '备件', batchNo: 'B-UNK', origInDate: '未知', bookDate: td, cost: 100, stock: 2, wh: wh1.name },
    // Pure unknown-date product in wh1
    { sku: 'AGE-UNK', name: '未知日期老件', spec: 'X', unit: '件', category: '备件', batchNo: 'B-U1', origInDate: '', bookDate: td, cost: 50, stock: 4, wh: wh1.name },
    // Bucket-estimated product (2-3年)
    { sku: 'AGE-BKT', name: '分档估算件', spec: 'Y', unit: '件', category: '备件', batchNo: 'B-K1', initAgeBucket: '2-3年', bookDate: td, cost: 40, stock: 2, wh: wh1.name },
  ];
  const imp = await req('POST', '/api/products/import', { rows, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block' }, adminToken);
  assert.equal(imp.status, 200, imp.text);

  // Verify book date = today (zero historical GL/accounting backfill!)
  let snap = (await req('GET', '/api/data', undefined, adminToken)).data;
  const openDocs = snap.data.stockDocs.filter(d => d.type === '期初入库');
  assert.ok(openDocs.length >= 1);
  for (const d of openDocs) assert.equal(d.date, td, 'stockDoc accounting date MUST stay today');
  const pMix = snap.data.products.find(p => p.sku === 'AGE-MIX');
  const pUnk = snap.data.products.find(p => p.sku === 'AGE-UNK');
  const pBkt = snap.data.products.find(p => p.sku === 'AGE-BKT');
  assert.equal(snap.data.batches.filter(b => b.productId === pMix.id && b.qty > 0).length, 3);

  // Backend material-summary parity check
  const ms1 = await req('GET', `/api/reports/material-summary?from=2026-01-01&to=${td}`, undefined, adminToken);
  assert.equal(ms1.status, 200, ms1.text);
  const rm = ms1.data.rows.find(r => r.productId === pMix.id);
  const ru = ms1.data.rows.find(r => r.productId === pUnk.id);
  const rb = ms1.data.rows.find(r => r.productId === pBkt.id);
  assert.equal(rm.age3YPlus, 500, '5@100 from 2022-05-10 -> 3年以上');
  assert.equal(rm.age1_2Y, 300, '3@100 from 2025-03-01 -> 1-2年');
  assert.equal(rm.ageUnconfirmed, 200, '2@100 unknown -> ageUnconfirmed (NEVER age1Y)');
  assert.equal(rm.age1Y, 0);
  assert.equal(rm.ageSubTotal, 1000);
  assert.equal(ru.ageUnconfirmed, 200);
  assert.equal(ru.age1Y, 0);
  assert.equal(ru.ageUnknown, true);
  assert.equal(rb.age2_3Y, 80);
  assert.equal(rb.ageEstimated, true);

  // Frontend agingRows exact parity
  const fe1 = loadAgingRows(snap).agingRows(null, '');
  const fm = fe1.find(r => r.p.id === pMix.id);
  const fu = fe1.find(r => r.p.id === pUnk.id);
  const fb = fe1.find(r => r.p.id === pBkt.id);
  assert.equal(fm.yAmounts[3], 500);
  assert.equal(fm.yAmounts[1], 300);
  assert.equal(fm.unconfirmedAmount, 200);
  assert.equal(fm.yAmounts[0], 0);
  assert.equal(fu.unconfirmedDate, true);
  assert.equal(fu.unconfirmedAmount, 200);
  assert.equal(fu.yAmounts[0], 0);
  assert.equal(fu.idleUnconfirmed, true, 'unknown-date opening must NOT show 0d idle');
  assert.equal(fb.yAmounts[2], 80);
  assert.equal(fb.estimated, true);

  // Transfer 2 units of AGE-MIX (oldest batch B-OLD from 2022-05-10!) from wh1 -> wh2
  const tr = await req('POST', '/api/transfers', {
    from: wh1.id, to: wh2.id, date: td,
    items: [{ productId: pMix.id, unit: '套', qty: 2 }],
  }, adminToken);
  assert.equal(tr.status, 200, tr.text);

  snap = (await req('GET', '/api/data', undefined, adminToken)).data;
  const msWh2 = await req('GET', `/api/reports/material-summary?from=2026-01-01&to=${td}&wh=${wh2.id}`, undefined, adminToken);
  const rmWh2 = msWh2.data.rows.find(r => r.productId === pMix.id);
  assert.equal(rmWh2.age3YPlus, 200, 'transferred units in wh2 MUST inherit 2022-05-10 (3年以上)');
  assert.equal(rmWh2.age1Y, 0);

  const feWh2 = loadAgingRows(snap).agingRows(null, wh2.id);
  const fmWh2 = feWh2.find(r => r.p.id === pMix.id);
  assert.equal(fmWh2.yAmounts[3], 200, 'FE agingRows in wh2 MUST inherit 2022-05-10 (3年以上)');
  assert.equal(fmWh2.yAmounts[0], 0);

  // Sales order -> outbound (consuming oldest B-OLD from 2022-05-10 in wh1) -> salesReturn -> verify return inherits 2022-05-10 (3年以上)
  const modsCur = Array.isArray(d0.settings?.modules) ? d0.settings.modules : [];
  assert.equal((await req('PUT', '/api/settings', { modules: [...new Set([...modsCur, 'sales', 'parties', 'inventory', 'products', 'reports'])] }, adminToken)).status, 200);
  const custResp = await req('POST', '/api/customers', { name: '库龄退货测试客户' }, adminToken);
  assert.equal(custResp.status, 200, custResp.text);
  const cust = custResp.data;
  const so = await req('POST', '/api/orders/sales', {
    partyId: cust.id, date: td,
    items: [{ productId: pMix.id, unit: '套', qty: 1, price: 150 }],
  }, adminToken);
  assert.equal(so.status, 200, so.text);
  const ship = await req('POST', `/api/orders/sales/${so.data.id}/ship`, { wh: wh1.id, date: td }, adminToken);
  assert.equal(ship.status, 200, ship.text);
  const sr = await req('POST', '/api/orders/salesReturn', {
    partyId: cust.id, srcId: so.data.id, date: td,
    items: [{ productId: pMix.id, unit: '套', qty: 1, price: 150 }],
  }, adminToken);
  assert.equal(sr.status, 200, sr.text);
  const srPost = await req('POST', `/api/orders/salesReturn/${sr.data.id}/post`, { wh: wh1.id, date: td, note: '退货核验入库' }, adminToken);
  assert.equal(srPost.status, 200, srPost.text);

  snap = (await req('GET', '/api/data', undefined, adminToken)).data;
  const msWh1AfterRet = await req('GET', `/api/reports/material-summary?from=2026-01-01&to=${td}&wh=${wh1.id}`, undefined, adminToken);
  const rmWh1Ret = msWh1AfterRet.data.rows.find(r => r.productId === pMix.id);
  assert.equal(rmWh1Ret.age3YPlus, 300, 'returned unit in wh1 MUST inherit 2022-05-10 (3年以上)');
  assert.equal(rmWh1Ret.age1Y, 0, 'returned unit MUST NOT be misclassified into 1年内');
  const feWh1Ret = loadAgingRows(snap).agingRows(null, wh1.id).find(r => r.p.id === pMix.id);
  assert.equal(feWh1Ret.yAmounts[3], 300, 'FE agingRows after salesReturn MUST keep 300 in 3年以上');
  assert.equal(feWh1Ret.yAmounts[0], 0);

  // Backup & restore preserve historical aging metadata
  const bak = (await req('GET', '/api/backup', undefined, adminToken)).data;
  assert.equal((await req('POST', '/api/restore', bak, adminToken)).status, 200);
  const msRest = await req('GET', `/api/reports/material-summary?from=2026-01-01&to=${td}&wh=${wh2.id}`, undefined, adminToken);
  assert.equal(msRest.data.rows.find(r => r.productId === pMix.id).age3YPlus, 200);
});

test('5. Branch 1 (Z 20:49): cross-day undated repeat guard, distinct explicit sources, and upgraded legacy 8b0ba5b receipts', async t => {
  const { req, adminToken } = await startServer(t);
  const crypto = await import('node:crypto');
  const d0 = (await req('GET', '/api/data', undefined, adminToken)).data;
  const wh1 = d0.data.warehouses[0];

  // (a) Cross-day undated repeat import (opening with origInDate only + inbound with blank date)
  const openUndated = [
    { sku: 'XD-OP-1', name: '跨日期初一', unit: '件', batchNo: 'XO1', origInDate: '2024-05-01', cost: 10, stock: 5, wh: wh1.name },
    { sku: 'XD-OP-2', name: '跨日期初二', unit: '件', batchNo: 'XO2', origInDate: '', cost: 20, stock: 3, wh: wh1.name },
  ];
  assert.equal((await req('POST', '/api/products/import', { rows: openUndated, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block' }, adminToken)).status, 200);

  const inbUndated = [
    { sku: 'XD-IN-1', name: '跨日入库一', unit: '件', batchNo: 'XI1', cost: 15, stock: 4, wh: wh1.name },
  ];
  assert.equal((await req('POST', '/api/products/import', { rows: inbUndated, importMode: 'batch', stockAction: 'inbound', missingBatchPolicy: 'block' }, adminToken)).status, 200);

  // Backdate stored receipts & doc dates via backup/restore to simulate Day 1 = 2026-12-20 (different from today 2026-12-31)
  const bak1 = (await req('GET', '/api/backup', undefined, adminToken)).data;
  bak1.batchImportReceipts = (bak1.batchImportReceipts || []).map(r => ({
    ...r,
    importedAt: '2026-12-20T08:30:00.000Z',
    v: undefined,
    key: r.v2Key || r.key,
    v2Key: undefined,
    legacyKey: undefined,
  }));
  for (const d of (bak1.data.stockDocs || [])) d.date = '2026-12-20';
  assert.equal((await req('POST', '/api/restore', bak1, adminToken)).status, 200);

  // Re-upload opening on 2026-12-31 (reversed order, no bookDate) -> MUST be blocked!
  const pvOpenXD = await req('POST', '/api/products/import/preview', { rows: [...openUndated].reverse(), importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block' }, adminToken);
  assert.equal(pvOpenXD.status, 200, pvOpenXD.text);
  assert.equal(pvOpenXD.data.canConfirm, false, 'cross-day undated opening repeat MUST be blocked');
  assert.ok(pvOpenXD.data.alreadyImported, 'alreadyImported must be populated');
  assert.equal(String(pvOpenXD.data.alreadyImported.importedAt).slice(0, 10), '2026-12-20');
  assert.equal((await req('POST', '/api/products/import', { rows: [...openUndated].reverse(), importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block' }, adminToken)).status, 409);

  // Re-upload inbound on 2026-12-31 (no date) -> MUST be blocked!
  const pvInbXD = await req('POST', '/api/products/import/preview', { rows: inbUndated, importMode: 'batch', stockAction: 'inbound', missingBatchPolicy: 'block' }, adminToken);
  assert.equal(pvInbXD.status, 200, pvInbXD.text);
  assert.equal(pvInbXD.data.canConfirm, false, 'cross-day undated inbound repeat MUST be blocked');
  assert.ok(pvInbXD.data.alreadyImported);
  assert.equal((await req('POST', '/api/products/import', { rows: inbUndated, importMode: 'batch', stockAction: 'inbound', missingBatchPolicy: 'block' }, adminToken)).status, 409);
  // Explicit allowReimport=true permits legitimate repeat
  assert.equal((await req('POST', '/api/products/import', { rows: inbUndated, importMode: 'batch', stockAction: 'inbound', missingBatchPolicy: 'block', allowReimport: true }, adminToken)).status, 200);

  // (b) Distinct explicit bookDate or sourceDocNo MUST NOT be falsely blocked
  const expD1 = [{ sku: 'EX-SRC-1', name: '显式来源', unit: '件', batchNo: 'ES1', bookDate: '2026-12-29', cost: 10, stock: 2, wh: wh1.name, sourceDocNo: 'PO-A' }];
  assert.equal((await req('POST', '/api/products/import', { rows: expD1, importMode: 'batch', stockAction: 'inbound', missingBatchPolicy: 'block' }, adminToken)).status, 200);
  const expD2 = [{ ...expD1[0], bookDate: '2026-12-30' }];
  const pvExpD2 = await req('POST', '/api/products/import/preview', { rows: expD2, importMode: 'batch', stockAction: 'inbound', missingBatchPolicy: 'block' }, adminToken);
  assert.equal(pvExpD2.data.canConfirm, true, 'different explicit bookDate must be allowed');
  assert.equal(pvExpD2.data.alreadyImported, null);
  const expSrc2 = [{ ...expD1[0], sourceDocNo: 'PO-B' }];
  const pvExpSrc2 = await req('POST', '/api/products/import/preview', { rows: expSrc2, importMode: 'batch', stockAction: 'inbound', missingBatchPolicy: 'block' }, adminToken);
  assert.equal(pvExpSrc2.data.canConfirm, true, 'different sourceDocNo must be allowed');
  assert.equal(pvExpSrc2.data.alreadyImported, null);

  // (c) Upgraded legacy 8b0ba5b receipt + legacy stockDoc (auto-generated IMP-20261220-R002/R003, no v/v2Key/v3Key/ageOriginKnown)
  const legDay = '2026-12-20';
  const legDocNo = 'RK20261220901';
  const legP1 = (await req('POST', '/api/products', { sku: 'LEG-1', name: '老版物料一', unit: '件', batch: true, stock: 4, wh: wh1.id, cost: 11 }, adminToken)).data;
  const legP2 = (await req('POST', '/api/products', { sku: 'LEG-2', name: '老版物料二', unit: '件', batch: true, stock: 6, wh: wh1.id, cost: 22 }, adminToken)).data;
  const legRowsHash = [
    ['leg-1', wh1.id, 'IMP-20261220-R002', legDay, 4, 11, '', '', ''],
    ['leg-2', wh1.id, 'IMP-20261220-R003', legDay, 6, 22, '', '', ''],
  ];
  const legKey = crypto.createHash('sha256').update(JSON.stringify({ stockAction: 'opening', wh: '', missingBatchPolicy: 'auto_traceable', rows: legRowsHash }), 'utf8').digest('hex').slice(0, 32);
  const bak2 = (await req('GET', '/api/backup', undefined, adminToken)).data;
  bak2.data.stockDocs.push({
    id: 'legdoc901',
    no: legDocNo,
    dir: 'in',
    type: '期初入库',
    wh: wh1.id,
    date: legDay,
    time: '09:00',
    party: '',
    handler: '老版管理员',
    remark: '按批次导入生成（2 条批次记录）',
    status: '正常',
    items: [
      { lineId: 'll1', productId: legP1.id, unit: '件', qty: 4, price: 11, note: '按批次导入', batchNo: 'IMP-20261220-R002', prodDate: '', expDate: '', batches: [{ no: 'IMP-20261220-R002', inDate: legDay, unitCost: 11, costKnown: true, qty: 4, sourceDocNo: legDocNo }] },
      { lineId: 'll2', productId: legP2.id, unit: '件', qty: 6, price: 22, note: '按批次导入', batchNo: 'IMP-20261220-R003', prodDate: '', expDate: '', batches: [{ no: 'IMP-20261220-R003', inDate: legDay, unitCost: 22, costKnown: true, qty: 6, sourceDocNo: legDocNo }] },
    ],
    createdAt: '2026-12-20T09:00:00.000Z',
  });
  bak2.batchImportReceipts = [
    { key: legKey, importedAt: '2026-12-20T09:00:00.000Z', operator: '老版管理员', stockAction: 'opening', docNos: [legDocNo], rowCount: 2, uniqueSkus: 2, batchRowsPosted: 2, totalQty: 10 },
    ...(bak2.batchImportReceipts || []),
  ];
  assert.equal((await req('POST', '/api/restore', bak2, adminToken)).status, 200);

  // Re-upload REVERSED order on 2026-12-31 with blank batchNo & auto_traceable & no bookDate -> MUST match upgraded legacy receipt!
  const legReuploadRev = [
    { sku: 'LEG-2', name: '老版物料二', unit: '件', batchNo: '', cost: 22, stock: 6, wh: wh1.name },
    { sku: 'LEG-1', name: '老版物料一', unit: '件', batchNo: '', cost: 11, stock: 4, wh: wh1.name },
  ];
  const pvLeg = await req('POST', '/api/products/import/preview', { rows: legReuploadRev, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'auto_traceable' }, adminToken);
  assert.equal(pvLeg.status, 200, pvLeg.text);
  assert.equal(pvLeg.data.canConfirm, false, 'upgraded legacy 8b0ba5b receipt MUST block reversed cross-day re-upload');
  assert.ok(pvLeg.data.alreadyImported);
  assert.deepEqual(pvLeg.data.alreadyImported.docNos, [legDocNo]);
  assert.equal(pvLeg.data.alreadyImported.operator, '老版管理员');
  assert.equal(pvLeg.data.alreadyImported.rowCount, 2);
  assert.equal(pvLeg.data.alreadyImported.totalQty, 10);
  const cLegBlock = await req('POST', '/api/products/import', { rows: legReuploadRev, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'auto_traceable' }, adminToken);
  assert.equal(cLegBlock.status, 409);

  // Historical doc must remain untouched
  const afterData = (await req('GET', '/api/data', undefined, adminToken)).data.data;
  const origDoc = afterData.stockDocs.find(d => d.no === legDocNo);
  assert.ok(origDoc && origDoc.date === legDay && origDoc.items.length === 2);

  // Explicit allowReimport=true succeeds for genuine independent re-import
  assert.equal((await req('POST', '/api/products/import', { rows: legReuploadRev, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'auto_traceable', allowReimport: true }, adminToken)).status, 200);
});
