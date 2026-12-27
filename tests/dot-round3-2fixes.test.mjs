import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { start } from './helpers/open-api.mjs';

const rootDir = new URL('..', import.meta.url).pathname;
const html = fs.readFileSync(path.join(rootDir, 'src/index.html'), 'utf8');

function checkJavaBalance(code, label) {
  let brace = 0, paren = 0;
  let inStr = false, inChr = false, inLine = false, inBlock = false;
  for (let i = 0; i < code.length; i++) {
    const c = code[i], n = code[i + 1];
    if (inLine) { if (c === '\n') inLine = false; continue; }
    if (inBlock) { if (c === '*' && n === '/') { inBlock = false; i++; } continue; }
    if (inStr) { if (c === '\\') { i++; continue; } if (c === '"') inStr = false; continue; }
    if (inChr) { if (c === '\\') { i++; continue; } if (c === "'") inChr = false; continue; }
    if (c === '/' && n === '/') { inLine = true; i++; continue; }
    if (c === '/' && n === '*') { inBlock = true; i++; continue; }
    if (c === '"') { inStr = true; continue; }
    if (c === "'") { inChr = true; continue; }
    if (c === '{') brace++;
    else if (c === '}') brace--;
    else if (c === '(') paren++;
    else if (c === ')') paren--;
    assert.ok(brace >= 0, `${label}: unexpected '}' at index ${i}`);
    assert.ok(paren >= 0, `${label}: unexpected ')' at index ${i}`);
  }
  assert.equal(brace, 0, `${label}: unbalanced braces (${brace})`);
  assert.equal(paren, 0, `${label}: unbalanced parens (${paren})`);
}

test('Dot R3 — 2/4 B01: classic & mobile Android bridge & ScanActivity carry unified reqId + cancel lifecycle', () => {
  const variants = [
    {
      name: 'classic',
      main: fs.readFileSync(path.join(rootDir, 'android/src/com/xerp/client/MainActivity.java'), 'utf8'),
      scan: fs.readFileSync(path.join(rootDir, 'android/src/com/xerp/client/ScanActivity.java'), 'utf8'),
    },
    {
      name: 'mobile',
      main: fs.readFileSync(path.join(rootDir, 'android-mobile/src/com/xerp/mobile/MainActivity.java'), 'utf8'),
      scan: fs.readFileSync(path.join(rootDir, 'android-mobile/src/com/xerp/mobile/ScanActivity.java'), 'utf8'),
    },
  ];
  for (const v of variants) {
    checkJavaBalance(v.main, `${v.name} MainActivity.java`);
    checkJavaBalance(v.scan, `${v.name} ScanActivity.java`);
    // Bridge v2 contract (zero @JavascriptInterface overloading)
    assert.match(v.main, /@JavascriptInterface public int scanBridgeVersion\(\) \{ return 2; \}/, `${v.name}: scanBridgeVersion() == 2 required`);
    assert.match(v.main, /@JavascriptInterface public void scanWithReq\(String reqId\)/, `${v.name}: scanWithReq(reqId) required`);
    assert.match(v.main, /@JavascriptInterface public void scanDocumentWithReq\(String reqId\)/, `${v.name}: scanDocumentWithReq(reqId) required`);
    assert.match(v.main, /@JavascriptInterface public void cancelScan\(String reqId\)/, `${v.name}: cancelScan(reqId) required`);
    assert.match(v.main, /REQ_INVENTORY_SCAN/, `${v.name}: inventory scan must use distinct request code`);
    assert.match(v.main, /myGen != scanGen \|\| !sess\.equals\(activeInventorySession\)/, `${v.name}: inventory receiver must reject cancelled/stale session`);
    // Legacy 0-arg scan()/scanDocument() must strictly route through session-guarded startLegacyCompatibleScan
    assert.match(v.main, /@JavascriptInterface public void scan\(\)\s*\{\s*startLegacyCompatibleScan\(false\);/, `${v.name}: scan() must use legacy session guard`);
    assert.match(v.main, /@JavascriptInterface public void scanDocument\(\)\s*\{\s*startLegacyCompatibleScan\(true\);/, `${v.name}: scanDocument() must use legacy session guard`);
    // onActivityResult strict reqId matching & cancel callback
    assert.match(v.main, /if \(returnedId == null \|\| !returnedId\.equals\(currentId\)\) return;/, `${v.name}: mismatched result must drop without clearing active id`);
    assert.match(v.main, /window\.__xerpScanResult&&window\.__xerpScanResult\(/, `${v.name}: scan result callback`);
    assert.match(v.main, /window\.__xerpScanCancel&&window\.__xerpScanCancel\(/, `${v.name}: scan cancel callback`);
    assert.match(v.main, /window\.__xerpDocScan&&window\.__xerpDocScan\(/, `${v.name}: doc scan callback`);
    assert.match(v.main, /window\.__xerpDocScanCancel&&window\.__xerpDocScanCancel\(/, `${v.name}: doc scan cancel callback`);
    assert.match(v.main, /private void connect\(\)\s*\{\s*invalidateAllNativeScans\(\);/, `${v.name}: connect() must invalidate stale scans`);
    assert.match(v.main, /protected void onDestroy\(\)\s*\{\s*invalidateAllNativeScans\(\);/, `${v.name}: onDestroy() must invalidate stale scans`);
    // ScanActivity echoes scanReqId & inventorySession on OK and CANCELED
    assert.match(v.scan, /setResult\(RESULT_CANCELED, baseResultIntent\(\)\)/, `${v.name}: cancel result must carry reqId/session`);
    assert.match(v.scan, /setResult\(RESULT_OK, baseResultIntent\(\)\.putExtra\("code", code\)\)/, `${v.name}: ok result must carry reqId/session`);
  }
  assert.match(variants[1].main, /public String edition\(\) \{ return "mobile"; \}/, 'mobile edition identity must stay preserved');
});

test('Dot R3 — 2/4 B01: web scan lifecycle handles normal, cancel, re-scan race, missing reqId, switch account/company, continuous & doc scan', () => {
  const start = html.indexOf('let _sessionSeq = 0, _scanReqSeq = 0');
  const end = html.indexOf('function showLogin(');
  const cbStart = html.indexOf('window.__xerpScanCancel = reqId => {');
  const cbEnd = html.indexOf('// 返回键：先关弹窗', cbStart);
  assert.ok(start > 0 && end > start && cbStart > 0 && cbEnd > cbStart);
  const helperCode = html.slice(start, end);
  const cbCode = html.slice(cbStart, cbEnd);

  const scanCalls = [], docScanCalls = [], cancelCalls = [], searchCalls = [], docOpens = [];
  const timers = [];
  const store = { token: 'tok-u1' };
  let company = 'co1';
  let ckQEl = null;
  let ckLoopChecked = true;
  let dSnInEl = null;
  const ctx = {
    window: {},
    NATIVE: {
      scan: id => scanCalls.push(id),
      scanDocument: id => docScanCalls.push(id),
      cancelScan: id => cancelCalls.push(id),
    },
    LS: { get: k => store[k] || '' },
    _curSessionCo: () => company,
    ME: { id: 'u1', name: 'User1' },
    pendingComboScan: null,
    lastInput: null,
    PAGES: {},
    visiblePage: () => false,
    db: { sales: [], purchases: [], salesReturns: [], purchaseReturns: [], products: [] },
    findProduct: () => null,
    parseAgriQr: () => null,
    can: () => false,
    globalSearch: q => searchCalls.push(q),
    openDocByScan: c => docOpens.push(c),
    setTimeout: fn => { timers.push(fn); return timers.length; },
    Event: class Event { constructor(t) { this.type = t; } },
    KeyboardEvent: class KeyboardEvent { constructor(t) { this.type = t; } },
    document: { getElementById: () => null, querySelectorAll: () => [] },
    ui: {},
    lists: {},
    uxNoticeHistory: [],
    lastDataText: 'x',
    lastDataHash: 'h',
    $: sel => {
      if (sel === '#ckQ') return ckQEl;
      if (sel === '#ckLoop') return ckLoopChecked ? { checked: true } : { checked: false };
      if (sel === '#dSnIn') return dSnInEl;
      return null;
    },
  };
  vm.createContext(ctx);
  vm.runInContext(`${helperCode}\n${cbCode}`, ctx);

  // 1. Normal scan
  const r1 = ctx._beginNativeScan();
  assert.ok(typeof r1.id === 'string' && r1.id.startsWith('scan_'));
  assert.deepEqual(scanCalls, [r1.id]);
  ctx.window.__xerpScanResult('ITEM-1', r1.id);
  assert.deepEqual(searchCalls, ['ITEM-1']);
  // Replay rejected
  ctx.window.__xerpScanResult('ITEM-1-REPLAY', r1.id);
  assert.deepEqual(searchCalls, ['ITEM-1']);

  // 2. Cancel + mismatched cancel does NOT cancel newer request
  const r2 = ctx._beginNativeScan();
  const r3 = ctx._beginNativeScan(); // cancels r2.id
  assert.equal(cancelCalls.at(-1), r2.id);
  ctx.window.__xerpScanCancel(r2.id); // stale cancel must NOT cancel r3!
  ctx.window.__xerpScanResult('ITEM-2-STALE', r2.id); // stale callback must NOT invalidate r3!
  assert.deepEqual(searchCalls, ['ITEM-1']);
  // Missing / empty / null reqId rejected AND does NOT invalidate r3!
  ctx.window.__xerpScanResult('NO-REQID');
  ctx.window.__xerpScanResult('EMPTY-REQID', '');
  ctx.window.__xerpScanResult('NULL-REQID', null);
  assert.deepEqual(searchCalls, ['ITEM-1']);
  // Legitimate r3 STILL succeeds!
  ctx.window.__xerpScanResult('ITEM-3-OK', r3.id);
  assert.deepEqual(searchCalls, ['ITEM-1', 'ITEM-3-OK']);

  // 3. Re-scan race preserves pendingComboScan on stale callback
  const comboReceived = [];
  ctx.pendingComboScan = { receive: c => comboReceived.push(c) };
  const rComboOld = ctx._beginNativeScan();
  const rComboNew = ctx._beginNativeScan();
  ctx.window.__xerpScanResult('STALE-COMBO', rComboOld.id);
  ctx.window.__xerpScanResult('MISSING-ID-COMBO');
  assert.deepEqual(comboReceived, [], 'stale/unvalidated combo callback must be ignored');
  ctx.window.__xerpScanResult('VALID-COMBO', rComboNew.id);
  assert.deepEqual(comboReceived, ['VALID-COMBO'], 'valid combo callback must succeed after stale callback');

  // 4. Cancel current request clears it cleanly
  const r4 = ctx._beginNativeScan();
  ctx.window.__xerpScanCancel(r4.id);
  ctx.window.__xerpScanResult('AFTER-CANCEL', r4.id);
  assert.deepEqual(searchCalls, ['ITEM-1', 'ITEM-3-OK']);

  // 5. Switch account & switch company cancel and drop stale callbacks
  const rAcc = ctx._beginNativeScan();
  ctx.clearCrossUserUiState();
  assert.equal(cancelCalls.at(-1), '');
  store.token = 'tok-u2';
  ctx.ME = { id: 'u2', name: 'User2' };
  ctx.window.__xerpScanResult('LEAK-ACC', rAcc.id);
  assert.deepEqual(searchCalls, ['ITEM-1', 'ITEM-3-OK']);

  const rCo = ctx._beginNativeScan();
  company = 'co2';
  ctx.window.__xerpScanResult('LEAK-CO', rCo.id);
  assert.deepEqual(searchCalls, ['ITEM-1', 'ITEM-3-OK']);

  // 6. Continuous scan (#ckQ & #dSnIn): continues with new reqId in same session, stops on session switch
  ckQEl = { id: 'ckQ', isConnected: true, offsetParent: {}, tagName: 'INPUT', value: '', focus() {}, dispatchEvent() {} };
  ctx.lastInput = ckQEl;
  const rc1 = ctx._beginNativeScan();
  ctx.window.__xerpScanResult('SKU-CONT-1', rc1.id);
  assert.equal(timers.length, 1);
  const scanCountBefore = scanCalls.length;
  timers.shift()();
  assert.equal(scanCalls.length, scanCountBefore + 1, 'continuous scan schedules next request with new reqId');
  const rc2Id = scanCalls.at(-1);
  assert.notEqual(rc2Id, rc1.id);
  // Session switches before next continuous scan timer fires
  ctx.window.__xerpScanResult('SKU-CONT-2', rc2Id);
  assert.equal(timers.length, 1);
  company = 'co3';
  const scanCountAfterCo = scanCalls.length;
  timers.shift()();
  assert.equal(scanCalls.length, scanCountAfterCo, 'continuous scan must stop after company switch');

  // dSnIn continuous scan check
  dSnInEl = { id: 'dSnIn', isConnected: true, offsetParent: {}, tagName: 'INPUT', value: '', focus() {}, dispatchEvent() {} };
  ctx.lastInput = dSnInEl;
  const rs1 = ctx._beginNativeScan();
  ctx.window.__xerpScanResult('SN-1', rs1.id);
  assert.equal(timers.length, 1);
  const beforeSn = scanCalls.length;
  timers.shift()();
  assert.equal(scanCalls.length, beforeSn + 1);

  // 7. Document scan lifecycle
  const d1 = ctx._beginNativeDocScan();
  const d2 = ctx._beginNativeDocScan();
  assert.ok(d1.id.startsWith('doc_') && d2.id.startsWith('doc_'));
  assert.deepEqual(docScanCalls, [d1.id, d2.id]);
  ctx.window.__xerpDocScanCancel(d1.id); // stale cancel must not kill d2
  ctx.window.__xerpDocScan('DOC-STALE', d1.id); // stale result must not kill d2
  ctx.window.__xerpDocScan('DOC-NO-ID'); // missing reqId must not kill d2
  assert.deepEqual(docOpens, []);
  ctx.window.__xerpDocScan('SO-2026-OK', d2.id);
  assert.deepEqual(docOpens, ['SO-2026-OK']);
  ctx.window.__xerpDocScan('SO-2026-REPLAY', d2.id);
  assert.deepEqual(docOpens, ['SO-2026-OK']);
  const d3 = ctx._beginNativeDocScan();
  ctx.clearCrossUserUiState();
  ctx.window.__xerpDocScan('SO-LEAK', d3.id);
  assert.deepEqual(docOpens, ['SO-2026-OK']);
});

test('Dot R3 — 4/4 B04: live HTTP dual-direction CNY <-> PHP duplicate & version-conflict preserve original invoice currency and block cross-currency append', async () => {
  const h = await start();
  try {
    // Enable modules & multi-currency: purchase CNY, sales PHP, rate 8
    await h.ok('PUT', '/api/settings', {
      modules: ['dashboard', 'inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'],
      currency: { purchase: 'CNY', sales: 'PHP', cnyToPhp: 8 },
    });

    // Create customer, product, and approved PHP 200 sales order
    const cust = await h.ok('POST', '/api/customers', { name: 'R3-FX-Cust', phone: '13800001111' });
    const prod = await h.ok('POST', '/api/products', { name: 'R3-Prod', sku: 'R3-SKU', unit: '个', cost: 10, price: 200, stock: 50 });
    const so = await h.ok('POST', '/api/orders/sales', {
      partyId: cust.id,
      date: '2026-12-27',
      currency: 'PHP',
      items: [{ productId: prod.id, qty: 1, price: 200 }],
    });
    assert.equal(so.currency, 'PHP');
    if (so.status === '待审核') {
      await h.ok('POST', `/api/orders/sales/${so.id}/approve`, {});
    }

    // ---- Direction A: existing standalone CNY 80 invoice vs PHP 200 sales order ----
    const invCny = await h.ok('POST', '/api/invoices', {
      dir: 'out', invType: '增值税普通发票', currency: 'CNY', date: '2026-12-27', status: '已开具',
      invNo: 'FP-R3-CNY-001', partyId: cust.id, partyName: cust.name, amount: 80, taxRate: 0,
    });
    assert.equal(invCny.currency, 'CNY');

    const dupA = await h.admin('POST', '/api/invoices', {
      dir: 'out', invType: '增值税普通发票', currency: 'PHP', date: '2026-12-27', status: '已开具',
      invNo: 'FP-R3-CNY-001', partyId: cust.id, partyName: cust.name,
      orderLinks: [{ orderKind: 'sales', orderId: so.id }],
      amount: 200, taxRate: 0,
    });
    assert.equal(dupA.status, 409);
    assert.equal(dupA.data.code, 'INVOICE_DUPLICATE_SAME_PARTY');
    assert.equal(dupA.data.currencyMismatch, true);
    assert.equal(dupA.data.existingCurrency, 'CNY');
    assert.equal(dupA.data.requestedCurrency, 'PHP');
    assert.equal(dupA.data.existingInvoice.currency, 'CNY');
    assert.equal(dupA.data.existingInvoice.amount, 80);
    assert.match(dupA.data.error, /¥80\.00/, 'must format existing CNY invoice with ¥');
    assert.doesNotMatch(dupA.data.error, /₱80\.00/, 'must NOT format existing CNY invoice with ₱');
    assert.match(dupA.data.error, /不能追加/, 'must state cannot append across currencies');

    const appendA = await h.admin('POST', '/api/invoices', {
      dir: 'out', invType: '增值税普通发票', currency: 'PHP', date: '2026-12-27', status: '已开具',
      invNo: 'FP-R3-CNY-001', partyId: cust.id, partyName: cust.name,
      orderLinks: [{ orderKind: 'sales', orderId: so.id }],
      amount: 200, taxRate: 0,
      appendToExisting: true, appendInvoiceId: invCny.id, appendVersion: invCny.version,
    });
    assert.equal(appendA.status, 409);
    assert.match(appendA.data.error, /CNY/);
    assert.match(appendA.data.error, /¥80\.00/);

    // Verify historical CNY invoice untouched
    const listAfterA = await h.ok('GET', '/api/data');
    const storedCny = (listAfterA.data?.invoices || listAfterA.invoices).find(i => i.id === invCny.id);
    assert.equal(storedCny.currency, 'CNY');
    assert.equal(storedCny.amount, 80);

    // ---- Direction B: existing PHP 80 invoice vs CNY 200 request + stale version conflict ----
    const invPhp = await h.ok('POST', '/api/invoices', {
      dir: 'out', invType: '增值税普通发票', currency: 'PHP', date: '2026-12-27', status: '已开具',
      invNo: 'FP-R3-PHP-001', partyId: cust.id, partyName: cust.name,
      orderLinks: [{ orderKind: 'sales', orderId: so.id }],
      amount: 80, taxRate: 0,
      idempotencyKey: 'idem-r3-php-001',
    });
    assert.equal(invPhp.currency, 'PHP');

    // Idempotency conflict preserves PHP currency
    const idemConflict = await h.admin('POST', '/api/invoices', {
      dir: 'out', invType: '增值税普通发票', currency: 'PHP', date: '2026-12-27', status: '已开具',
      invNo: 'FP-R3-PHP-001', partyId: cust.id, partyName: cust.name,
      orderLinks: [{ orderKind: 'sales', orderId: so.id }],
      amount: 99, taxRate: 0,
      idempotencyKey: 'idem-r3-php-001',
    });
    assert.equal(idemConflict.status, 409);
    assert.equal(idemConflict.data.code, 'INVOICE_IDEMPOTENCY_CONFLICT');
    assert.equal(idemConflict.data.existingInvoice.currency, 'PHP');
    assert.match(idemConflict.data.error, /₱80\.00/);

    const dupB = await h.admin('POST', '/api/invoices', {
      dir: 'out', invType: '增值税普通发票', currency: 'CNY', date: '2026-12-27', status: '已开具',
      invNo: 'FP-R3-PHP-001', partyId: cust.id, partyName: cust.name,
      amount: 200, taxRate: 0,
    });
    assert.equal(dupB.status, 409);
    assert.equal(dupB.data.code, 'INVOICE_DUPLICATE_SAME_PARTY');
    assert.equal(dupB.data.currencyMismatch, true);
    assert.equal(dupB.data.existingCurrency, 'PHP');
    assert.equal(dupB.data.requestedCurrency, 'CNY');
    assert.equal(dupB.data.existingInvoice.currency, 'PHP');
    assert.equal(dupB.data.existingInvoice.amount, 80);
    assert.match(dupB.data.error, /₱80\.00/, 'must format existing PHP invoice with ₱');
    assert.doesNotMatch(dupB.data.error, /¥80\.00/, 'must NOT format existing PHP invoice with ¥');
    assert.match(dupB.data.error, /不能追加/, 'must state cannot append across currencies');

    // Stale appendVersion conflict preserves PHP currency in existingInvoice
    const verConflict = await h.admin('POST', '/api/invoices', {
      dir: 'out', invType: '增值税普通发票', currency: 'PHP', date: '2026-12-27', status: '已开具',
      invNo: 'FP-R3-PHP-001', partyId: cust.id, partyName: cust.name,
      orderLinks: [{ orderKind: 'sales', orderId: so.id }],
      amount: 80, taxRate: 0,
      appendToExisting: true, appendInvoiceId: invPhp.id, appendVersion: 999,
    });
    assert.equal(verConflict.status, 409);
    assert.equal(verConflict.data.code, 'INVOICE_DUPLICATE_SAME_PARTY');
    assert.equal(verConflict.data.existingInvoice.currency, 'PHP');

    // Verify historical PHP invoice untouched
    const listAfterB = await h.ok('GET', '/api/data');
    const storedPhp = (listAfterB.data?.invoices || listAfterB.invoices).find(i => i.id === invPhp.id);
    assert.equal(storedPhp.currency, 'PHP');
    assert.equal(storedPhp.amount, 80);
  } finally {
    await h.close();
  }
});
