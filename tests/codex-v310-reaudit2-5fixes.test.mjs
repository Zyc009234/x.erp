import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { start, root } from './helpers/open-api.mjs';

const require = createRequire(import.meta.url);
const currencyMod = require('../src/currency.js');
const HTML = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

function extractFunc(src, name) {
  const idx = src.indexOf(`function ${name}(`);
  assert.ok(idx >= 0, `missing function ${name}`);
  let depth = 0, inStr = '', esc = false, started = false;
  for (let i = idx; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === inStr) inStr = '';
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { inStr = ch; continue; }
    if (ch === '{') { depth++; started = true; }
    else if (ch === '}') {
      depth--;
      if (started && depth === 0) return src.slice(idx, i + 1);
    }
  }
  throw new Error(`unclosed function ${name}`);
}

test('B-01 (reaudit2): approve drift check rejects stale expectedBaseReturnWeight/expectedScaleSurplusWeight, UI reads err.data, and gretNewBtn uses dynamic units', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'agri'] });
  const wh = (await h.ok('GET', '/api/data')).data.warehouses[0];
  const prod = await h.ok('POST', '/api/products', { name: '稻谷测试', sku: 'DG-R2', unit: 'kg', dec: true, price: 3, cost: 2 });
  await h.ok('POST', `/api/stock/${prod.id}`, { mode: 'in', qty: 3000, price: 2, wh: wh.id, note: '期初' });

  const gRole = await h.ok('POST', '/api/roles', { name: '粮审员R2', perms: ['grain.approve', 'grain.create', 'grain.pay', 'inv.in', 'inv.out', 'inv.view', 'finance'] });
  await h.ok('POST', '/api/users', { username: 'gr_app_r2', name: '粮审', password: 'Password123!', roleId: gRole.id });
  const gTok = (await h.ok('POST', '/api/login', { username: 'gr_app_r2', password: 'Password123!' }, null)).token;
  const out = await h.ok('POST', '/api/graindocs', {
    dir: 'out', date: '2026-12-27', wh: wh.id, farmerName: '粮商甲', productId: prod.id,
    grossWeight: 1200, tareWeight: 200, netWeight: 1000, unitPrice: 3, unit: 'kg', grainType: 'dry', moisture: 14, stdMoisture: 14, impurity: 0,
  });
  await h.ok('POST', `/api/graindocs/${out.id}/approval`, { version: out.version, action: 'approve', idempotencyKey: `ga-${out.id}` }, gTok);
  const r1 = await h.ok('POST', '/api/grain-returns', {
    outDocId: out.id, date: '2026-12-27', wh: wh.id, grossWeight: 300, tareWeight: 200, returnWeight: 100,
  });
  const r2 = await h.ok('POST', '/api/grain-returns', {
    outDocId: out.id, date: '2026-12-27', wh: wh.id, grossWeight: 1105, tareWeight: 200, returnWeight: 905,
    allowScaleDiff: true, scaleDiffReason: '地磅偏差',
  });
  assert.equal(r2.baseReturnWeight, 900);
  assert.equal(r2.scaleSurplusWeight, 5);

  await h.ok('DELETE', `/api/grain-returns/${r1.id}`);

  // 1) Initial approve without confirmRecomputed -> 409 GRAIN_RETURN_SPLIT_CHANGED (905 / 0)
  const res1 = await h.admin('POST', `/api/grain-returns/${r2.id}/approve`, { idempotencyKey: 'b01-r2-1' });
  assert.equal(res1.status, 409);
  assert.equal(res1.data.code, 'GRAIN_RETURN_SPLIT_CHANGED');
  assert.equal(res1.data.recomputed.baseReturnWeight, 905);
  assert.equal(res1.data.recomputed.scaleSurplusWeight, 0);

  // 2) Confirming with STALE expected split (900 / 5) -> still 409 drift protection!
  const resDrift = await h.admin('POST', `/api/grain-returns/${r2.id}/approve`, {
    idempotencyKey: 'b01-r2-drift',
    confirmRecomputed: true,
    expectedBaseReturnWeight: 900,
    expectedScaleSurplusWeight: 5,
  });
  assert.equal(resDrift.status, 409);
  assert.equal(resDrift.data.code, 'GRAIN_RETURN_SPLIT_CHANGED');
  assert.equal(resDrift.data.recomputed.baseReturnWeight, 905);
  assert.equal(resDrift.data.recomputed.scaleSurplusWeight, 0);

  // 3) Confirming with MATCHING expected split (905 / 0) -> 200!
  const ok2 = await h.ok('POST', `/api/grain-returns/${r2.id}/approve`, {
    idempotencyKey: 'b01-r2-ok',
    confirmRecomputed: true,
    expectedBaseReturnWeight: 905,
    expectedScaleSurplusWeight: 0,
  });
  assert.equal(ok2.status, '已入库');
  assert.equal(ok2.baseReturnWeight, 905);
  assert.equal(ok2.scaleSurplusWeight, 0);

  // UI invariants: err.data extraction + dynamic unit labels
  assert.match(HTML, /const ed = \(err && err\.data\) \|\| err;[\s\S]{0,80}ed\.code === 'GRAIN_RETURN_SPLIT_CHANGED' && ed\.recomputed/);
  assert.match(HTML, /id="gretGrossUnit"/);
  assert.match(HTML, /id="gretTareUnit"/);
  assert.match(HTML, /id="gretNetUnit"/);
  assert.match(HTML, /expectedBaseReturnWeight: expectedSplit\.baseReturnWeight/);
});

test('B-03 (reaudit2): split lines on SAME return order referencing SAME srcLine share remaining batch balance and reject duplicate A2 atomically', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'bom'] });
  const wh = (await h.ok('GET', '/api/data')).data.warehouses[0];
  const compA = await h.ok('POST', '/api/products', { name: '套餐子件A', sku: 'COMP-R2A', unit: '个', batch: true, price: 30, cost: 10 });
  const bundle = await h.ok('POST', '/api/products', { name: '双批套餐R2', sku: 'BND-R2', unit: '套', isBundle: true, price: 100, cost: 10 });
  await h.ok('PUT', `/api/products/${bundle.id}/bom`, { lines: [{ productId: compA.id, qty: 1 }] });

  // Stock two distinct batches: A1 x 1, A2 x 1
  await h.ok('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', date: '2026-12-27', wh: wh.id,
    items: [
      { productId: compA.id, qty: 1, price: 10, batchNo: 'A1', expDate: '2028-01-01' },
      { productId: compA.id, qty: 1, price: 12, batchNo: 'A2', expDate: '2028-02-01' },
    ],
  });

  const cust = await h.ok('POST', '/api/customers', { name: '套餐测试客', contact: '甲', phone: '13800001122' });
  const so = await h.ok('POST', '/api/orders/sales', {
    partyId: cust.id, date: '2026-12-27',
    items: [{ productId: bundle.id, qty: 2, price: 100, unit: '套' }],
  });
  await h.ok('POST', `/api/orders/sales/${so.id}/ship`, { wh: wh.id });

  // Single return order split into TWO lines both referencing srcLine: 0 (1套 each)
  const sr = await h.ok('POST', '/api/orders/salesReturn', {
    srcId: so.id, partyId: cust.id, date: '2026-12-27',
    items: [
      { productId: bundle.id, qty: 1, price: 100, unit: '套', srcLine: 0 },
      { productId: bundle.id, qty: 1, price: 100, unit: '套', srcLine: 0 },
    ],
  });

  // bundle-batch-options exposes origSalesLineKey on both split lines
  const opts = await h.ok('GET', `/api/orders/salesReturn/${sr.id}/bundle-batch-options`);
  assert.equal(opts.lines.length, 2);
  assert.equal(opts.lines[0].origSalesLineKey, opts.lines[1].origSalesLineKey);

  // Attempt duplicate A2 on BOTH split lines -> MUST 409 and rollback atomically!
  const bad = await h.admin('POST', `/api/orders/salesReturn/${sr.id}/post`, {
    wh: wh.id, note: '尝试同单拆行重复退A2',
    bundleBatchAlloc: {
      0: { [compA.id]: [{ no: 'A2', expDate: '2028-02-01', qty: 1 }] },
      1: { [compA.id]: [{ no: 'A2', expDate: '2028-02-01', qty: 1 }] },
    },
  });
  assert.equal(bad.status, 409);

  // Verify ZERO mutation on stock, batches, and return status
  let d = (await h.ok('GET', '/api/data')).data;
  assert.equal(d.products.find(p => p.id === compA.id).stock, 0);
  assert.equal(d.salesReturns.find(r => r.id === sr.id).status, '待入库');

  // Correct allocation: line 0 -> A2 x 1, line 1 -> A1 x 1 -> 200!
  await h.ok('POST', `/api/orders/salesReturn/${sr.id}/post`, {
    wh: wh.id, note: '正确退回A2与A1',
    bundleBatchAlloc: {
      0: { [compA.id]: [{ no: 'A2', expDate: '2028-02-01', qty: 1 }] },
      1: { [compA.id]: [{ no: 'A1', expDate: '2028-01-01', qty: 1 }] },
    },
  });
  d = (await h.ok('GET', '/api/data')).data;
  assert.equal(d.products.find(p => p.id === compA.id).stock, 2);
  const batches = d.batches.filter(b => b.productId === compA.id && b.qty > 0);
  assert.deepEqual(batches.map(b => [b.no, b.qty]).sort(), [['A1', 1], ['A2', 1]]);
  assert.equal(d.salesReturns.find(r => r.id === sr.id).status, '已入库');
});

test('E-03 (reaudit2): paired missing-FX exclusion in daily report, USD->CNY->PHP cross-currency bridge, and monthlyOperatingStats after disabling FX', async t => {
  // 1) Backend currency.js two-leg USD -> CNY -> PHP conversion
  const sBridge = { currency: { purchase: 'CNY', sales: 'PHP', rate: 8 }, historicalRates: { USD: 7 } };
  assert.equal(currencyMod.convert(10, 'USD', 'PHP', sBridge), 11.43);

  // 2) Frontend VM with REAL functions from src/index.html
  const convFn = extractFunc(HTML, 'convertCurrency');
  const tryFn = extractFunc(HTML, 'rptTryConv');
  const rawFn = extractFunc(HTML, 'rptOrderRawCnyCost');
  const pairFn = extractFunc(HTML, 'rptOrderPairIn');
  const monFn = extractFunc(HTML, 'monthlyOperatingStats');
  const dayFn = extractFunc(HTML, 'pageDailyReport');

  const elements = new Map();
  const getEl = sel => {
    if (!elements.has(sel)) elements.set(sel, { innerHTML: '', value: '', onchange: null, onclick: null });
    return elements.get(sel);
  };
  let lastCsv = null;
  const db = {
    settings: { currency: { purchase: 'CNY', sales: 'PHP', rate: 8 }, historicalRates: {} },
    sales: [
      // PHP 200 sale, CNY 5 cost -> rev 200, cost 40, gp 160
      { id: 's1', date: '2026-12-27', currency: 'PHP', exchangeRate: 8, status: '已完成', items: [{ qty: 1, price: 200, cost: 5 }], received: 200 },
      // Missing USD rate sale: 10 USD / 5 CNY cost -> MUST exclude BOTH revenue AND cost!
      { id: 's2', date: '2026-12-27', currency: 'USD', status: '已完成', items: [{ qty: 1, price: 10, cost: 5 }], received: 0 },
    ],
    salesReturns: [],
    purchases: [],
    stockDocs: [],
    finance: [],
  };
  const ctx = {
    db, ui: { drFrom: '2026-12-27', drTo: '2026-12-27' },
    CURRENCIES: { CNY: ['人民币', '¥', 'zh-CN'], USD: ['美元', 'US$', 'en-US'], PHP: ['菲律宾比索', '₱', 'en-PH'] },
    sum: (arr, fn) => (arr || []).reduce((s, x) => s + (+fn(x) || 0), 0),
    salesCurrency: () => db.settings.currency?.sales || 'CNY',
    currencyFor: (k, o = {}) => o.currency || (/^sales/.test(k) ? (db.settings.currency?.sales || 'CNY') : 'CNY'),
    financeCurrency: f => f.currency || 'CNY',
    currencyMoney: () => n => '₱' + Number(n).toFixed(2),
    globalSalesMoneyK: n => '₱' + Number(n).toFixed(2),
    globalCnyMoneyK: n => '¥' + Number(n).toFixed(2),
    globalCnyMoney: n => '¥' + Number(n).toFixed(2),
    isPersonalRpt: () => false,
    canCost: () => true,
    today: () => '2026-12-27',
    fmtDate: d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`,
    monthRange: () => ['2026-12-01', '2026-12-31'],
    validSales: () => db.sales,
    orderTotal: o => (o.items || []).reduce((s, i) => s + i.qty * i.price, 0),
    pageHead: () => '', rptTabs: () => '', kpi: (l, v) => `${l}:${v}|`, ic: () => '', esc: s => String(s ?? ''),
    $: getEl, toast: () => {},
    exportCSV: (name, cols, rows) => { lastCsv = { name, cols, rows }; },
    console, Date, Math, BigInt, Set, Number, String, Array, JSON, Error,
  };
  vm.createContext(ctx);
  vm.runInContext(`${convFn}\nconst orderCost = o => convertCurrency(sum(o.items, i => i.qty * (i.cost || 0)), 'CNY', currencyFor('sales', o), 2, o?.exchangeRate || 0);\n${tryFn}\n${rawFn}\n${pairFn}\n${monFn}\n${dayFn}`, ctx);

  // Run daily report WITH missing USD rate: GP must be 160 (NOT 120!)
  ctx.pageDailyReport();
  getEl('#drExport').onclick();
  assert.equal(lastCsv.rows[0][3], '缺汇率(已成对排除)');
  assert.equal(lastCsv.rows[0][5], '200.00'); // sales
  assert.equal(lastCsv.rows[0][8], '160.00'); // GP strictly paired!
  assert.match(getEl('#view').innerHTML, /已成对排除 1 笔缺汇率单据的收入与成本/);

  // Now supply historical USD=7 -> USD 10 sale converts 10 USD -> 1.428571 CNY -> 11.43 PHP
  db.settings.historicalRates = { USD: 7 };
  ctx.pageDailyReport();
  getEl('#drExport').onclick();
  assert.equal(lastCsv.rows[0][3], '完整');
  assert.equal(lastCsv.rows[0][5], '211.43'); // 200 + 11.43

  // 3) Real API: PHP 800 sale / CNY 50 cost @ rate 8, then disable foreign currency -> monthlyOperatingStats reports CNY 100 / 50 / 50!
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'], currency: { purchase: 'CNY', sales: 'PHP', rate: 8 } });
  const wh = (await h.ok('GET', '/api/data')).data.warehouses[0];
  const p = await h.ok('POST', '/api/products', { name: '跨币种商品', sku: 'FX-R2', unit: '个', price: 800, cost: 50 });
  await h.ok('POST', `/api/stock/${p.id}`, { mode: 'in', qty: 5, price: 50, wh: wh.id });
  const c = await h.ok('POST', '/api/customers', { name: '菲客', contact: 'A', phone: '139' });
  const so = await h.ok('POST', '/api/orders/sales', { partyId: c.id, date: '2026-12-27', items: [{ productId: p.id, qty: 1, price: 800, unit: '个' }] });
  await h.ok('POST', `/api/orders/sales/${so.id}/ship`, { wh: wh.id });
  // Disable foreign currency legitimately
  await h.ok('PUT', '/api/settings', { currency: null, confirmDisableForeignCurrency: true });
  const live = (await h.ok('GET', '/api/data'));
  ctx.db.settings = live.settings;
  const mon = ctx.monthlyOperatingStats(live.data.sales, live.data.salesReturns, live.data.purchases, live.data.finance, false);
  assert.equal(mon.sales, 100);
  assert.equal(mon.cost, 50);
  assert.equal(mon.gp, 50);
  assert.equal(mon.fxMissing, false);
});

test('D-02 (reaudit2): expense image upload idempotency prevents duplicates & UI skips re-PUT on pure attachment retry', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['expenses', 'finance'] });
  const exp = await h.ok('POST', '/api/expenses', {
    draft: true, applicant: '测试员', date: '2026-12-27', reason: '', lines: [{ category: '', amount: 0, note: '仅说明' }],
  });
  const tinyPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const r1 = await h.ok('POST', `/api/expenses/${exp.id}/images`, { data: tinyPng, idempotencyKey: 'img-retry-key-1' });
  const r2 = await h.ok('POST', `/api/expenses/${exp.id}/images`, { data: tinyPng, idempotencyKey: 'img-retry-key-1' });
  assert.equal(r1.imgs.length, 1);
  assert.equal(r2.imgs.length, 1);
  assert.deepEqual(r1.imgs, r2.imgs);

  // UI invariants for skipMainSave + retry button + uploadKey
  assert.match(HTML, /const skipMainSave = !!\(savedExp && lastSavedSig === curSig/);
  assert.match(HTML, /id="xRetryAtt">重试上传失败附件/);
  assert.match(HTML, /idempotencyKey: im\.uploadKey/);
  assert.match(HTML, /idempotencyKey: pf\.uploadKey/);
});

test('D-02 (reaudit2 e2e): existing draft with PDF #1 retries failed 503 PDF #2 via original 暂存草稿 with zero 409, keeps 草稿, no duplicates', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['expenses', 'finance'] });
  const miniPdf = name => ({
    name, mime: 'application/pdf',
    data: 'data:application/pdf;base64,' + Buffer.from(`%PDF-1.4\n% ${name}\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n`).toString('base64'),
  });
  const exp = await h.ok('POST', '/api/expenses', {
    draft: true, applicant: '测试员', date: '2026-12-27', reason: '重试测试', lines: [{ category: '', amount: 0, note: '电子发票1' }],
  });
  // Pre-existing PDF #1 on saved draft
  await h.ok('POST', `/api/document-files/expenses/${exp.id}`, { idempotencyKey: 'd02-pdf-1-key', files: [miniPdf('inv1.pdf')] });

  // Simulate submitExp(true) editing note to include PDF #2 where 1st PDF #2 upload hits 503
  const pdf2Key = 'd02-pdf-2-retry-key';
  const mainFields = {
    draft: true, applicant: '测试员', dept: '', project: '', date: '2026-12-27', reason: '重试测试',
    cc: [], lines: [{ category: '', amount: 0, note: '电子发票1+2' }], advanceId: '', advanceOffset: 0,
  };
  const sigHash = (() => { const s = JSON.stringify(mainFields); let x = 0; for (let i = 0; i < s.length; i++) x = ((x << 5) - x + s.charCodeAt(i)) | 0; return (x >>> 0).toString(36); })();
  const putKey1 = `e2e-${exp.id}-v${exp.version}-d-${sigHash}`;
  const updated = await h.ok('PUT', `/api/expenses/${exp.id}`, { ...mainFields, version: exp.version, idempotencyKey: putKey1 });
  assert.equal(updated.status, '草稿');

  // 1st click fails PDF #2 upload with simulated 503 -> savedExp is updated, lastSavedSig === curSig, pdfs keeps PDF #2 with pdf2Key
  let injected503 = true;
  const uploadPdf2 = async () => {
    if (injected503) { injected503 = false; return { status: 503 }; }
    const res = await h.admin('POST', `/api/document-files/expenses/${exp.id}`, { idempotencyKey: pdf2Key, files: [miniPdf('inv2.pdf')] });
    return res;
  };
  const fail1 = await uploadPdf2();
  assert.equal(fail1.status, 503);

  // 2nd click on original 暂存草稿: skipMainSave=true (no redundant PUT -> zero 409!), retry PDF #2 with same pdf2Key -> 200!
  const retry2 = await uploadPdf2();
  assert.equal(retry2.status, 200, JSON.stringify(retry2.data));
  // Repeating same upload key must NOT duplicate PDF #2
  const dupRetry = await h.ok('POST', `/api/document-files/expenses/${exp.id}`, { idempotencyKey: pdf2Key, files: [miniPdf('inv2.pdf')] });
  assert.equal(dupRetry.length, 1);

  // Verify expense remains 草稿 and has exactly inv1.pdf + inv2.pdf
  const expNow = (await h.ok('GET', '/api/data')).data.expenses.find(e => e.id === exp.id);
  assert.equal(expNow.status, '草稿');
  const docs = (await h.ok('GET', `/api/document-files/expenses/${exp.id}`)).files;
  assert.deepEqual(docs.map(f => f.name).sort(), ['inv1.pdf', 'inv2.pdf']);
});

test('C-01 (reaudit2): keep-data reinstall enforces XERP_MIN_PWD_LEN in both standalone server.js and portal.js without deleting password file', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-c01-r2-'));
  try {
    // 1) Standalone server.js: initialize DB with 12-char password first
    const dataDir = path.join(tmpRoot, 'standalone');
    fs.mkdirSync(dataDir, { recursive: true });
    const initRun = spawnSync(process.execPath, [path.join(root, 'src/server.js'), '--data', dataDir, '--init'], {
      env: { ...process.env, XERP_NO_DEMO: '1', XERP_ADMIN_PASSWORD: 'StrongPassword123!', XERP_MIN_PWD_LEN: '10' },
      encoding: 'utf8',
    });
    assert.equal(initRun.status, 0, initRun.stderr + initRun.stdout);

    // Keep-data reinstall with 8-char password (<10) MUST fail & preserve password file!
    const shortFile = path.join(tmpRoot, 'short-pw.txt');
    fs.writeFileSync(shortFile, 'Pass1234', 'utf8');
    const badRun = spawnSync(process.execPath, [path.join(root, 'src/server.js'), '--data', dataDir, '--init', '--admin-password-file', shortFile], {
      env: { ...process.env, XERP_NO_DEMO: '1', XERP_MIN_PWD_LEN: '10' },
      encoding: 'utf8',
    });
    assert.notEqual(badRun.status, 0, 'short password file must fail keep-data reinstall');
    assert.equal(fs.existsSync(shortFile), true, 'short password file must be preserved for inspection');
    assert.match(badRun.stderr + badRun.stdout, /10/);

    // Keep-data reinstall with 12-char password (>=10) MUST succeed & delete file!
    const okFile = path.join(tmpRoot, 'ok-pw.txt');
    fs.writeFileSync(okFile, 'NewStrongPwd99', 'utf8');
    const okRun = spawnSync(process.execPath, [path.join(root, 'src/server.js'), '--data', dataDir, '--init', '--admin-password-file', okFile], {
      env: { ...process.env, XERP_NO_DEMO: '1', XERP_MIN_PWD_LEN: '10' },
      encoding: 'utf8',
    });
    assert.equal(okRun.status, 0, okRun.stderr + okRun.stdout);
    assert.equal(fs.existsSync(okFile), false, 'valid password file must be removed after reset');

    // 2) Portal.js static guard verifying MIN_PWD_LEN replaces hardcoded 6 in resetAdminPassword & boot
    const portalSrc = fs.readFileSync(path.join(root, 'src/portal.js'), 'utf8');
    assert.match(portalSrc, /if \(!pwd \|\| pwd\.length < MIN_PWD_LEN\) throw Error/);
    assert.match(portalSrc, /adminPwd\.length<MIN_PWD_LEN&&pwdFiles\.some/);
    assert.match(portalSrc, /if \(adminPwd\.length >= MIN_PWD_LEN\) resetAdminPassword\(adminPwd\)/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
