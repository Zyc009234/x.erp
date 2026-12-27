import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';

const rootDir = new URL('..', import.meta.url).pathname;
const html = fs.readFileSync(path.join(rootDir, 'src/index.html'), 'utf8');
const classicMain = fs.readFileSync(path.join(rootDir, 'android/src/com/xerp/client/MainActivity.java'), 'utf8');
const classicScan = fs.readFileSync(path.join(rootDir, 'android/src/com/xerp/client/ScanActivity.java'), 'utf8');
const mobileMain = fs.readFileSync(path.join(rootDir, 'android-mobile/src/com/xerp/mobile/MainActivity.java'), 'utf8');
const mobileScan = fs.readFileSync(path.join(rootDir, 'android-mobile/src/com/xerp/mobile/ScanActivity.java'), 'utf8');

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
    assert.ok(brace >= 0, `${label}: unexpected '}' at ${i}`);
    assert.ok(paren >= 0, `${label}: unexpected ')' at ${i}`);
  }
  assert.equal(brace, 0, `${label}: unbalanced braces (${brace})`);
  assert.equal(paren, 0, `${label}: unbalanced parens (${paren})`);
}

function extractJavaExprRaw(src, name) {
  const re = new RegExp(`private static final String ${name} =([\\s\\S]*?);\\r?\\n`);
  const m = src.match(re);
  assert.ok(m, `missing ${name}`);
  return m[1].replace(/\r\n/g, '\n');
}
function extractJavaExpr(src, name) {
  const body = extractJavaExprRaw(src, name);
  const expr = body.replace(/\bLEGACY_SESSION_EXPR\b/g, extractJavaExprRaw(src, 'LEGACY_SESSION_EXPR'));
  return vm.runInNewContext(expr);
}

function makeFakeDialogEnv() {
  const dialogs = [];
  const makeEl = (id, tag = 'div') => ({
    id, tagName: tag.toUpperCase(), value: '', textContent: '', style: {}, onclick: null, onkeydown: null, onclose: null,
    isConnected: true, offsetParent: {},
    focus() {}, close() { this.isConnected = false; this.onclose?.(); const idx = dialogs.indexOf(this); if (idx >= 0) dialogs.splice(idx, 1); },
    remove() { this.isConnected = false; const idx = dialogs.indexOf(this); if (idx >= 0) dialogs.splice(idx, 1); },
    setAttribute() {},
  });
  const doc = {
    body: {
      append(d) { dialogs.push(d); },
    },
    getElementById: id => dialogs.find(d => d.id === id) || null,
    createElement: tag => {
      const children = new Map();
      const d = {
        ...makeEl('', tag),
        markup: '',
        set innerHTML(s) {
          this.markup = s;
          children.clear();
          for (const m of s.matchAll(/id="([^"]+)"/g)) children.set(m[1], makeEl(m[1], m[1].endsWith('In') ? 'input' : 'button'));
        },
        get innerHTML() { return this.markup; },
        querySelector: sel => sel.startsWith('#') ? (children.get(sel.slice(1)) || null) : null,
        showModal() { this.open = true; },
      };
      return d;
    },
    querySelectorAll: sel => sel === 'dialog[open]' ? dialogs.filter(d => d.open) : [],
  };
  return { doc, dialogs };
}

test('Dot R4 — 2/4 B01: both classic & mobile Android bridges have zero @JavascriptInterface overloading and guarded legacy server support', () => {
  for (const [label, main, scan] of [
    ['classic', classicMain, classicScan],
    ['mobile', mobileMain, mobileScan],
  ]) {
    checkJavaBalance(main, `${label} MainActivity.java`);
    checkJavaBalance(scan, `${label} ScanActivity.java`);
    const bridgeStart = main.indexOf('class Bridge {');
    const bridgeEnd = main.indexOf('    @Override\n    protected void onActivityResult', bridgeStart) >= 0
      ? main.indexOf('    @Override\n    protected void onActivityResult', bridgeStart)
      : main.indexOf('    @Override\r\n    protected void onActivityResult', bridgeStart);
    assert.ok(bridgeStart > 0 && bridgeEnd > bridgeStart, `${label}: Bridge bounds`);
    const bridge = main.slice(bridgeStart, bridgeEnd);
    const names = [...bridge.matchAll(/@JavascriptInterface\s+public\s+[\w<>\[\]]+\s+(\w+)\s*\(/g)].map(m => m[1]);
    const dupes = names.filter((n, i) => names.indexOf(n) !== i);
    assert.deepEqual(dupes, [], `${label}: zero @JavascriptInterface overloading required, got ${dupes}`);
    assert.ok(names.includes('scanBridgeVersion'));
    assert.ok(names.includes('scanWithReq'));
    assert.ok(names.includes('scanDocumentWithReq'));
    assert.ok(names.includes('cancelScan'));
    assert.ok(names.includes('scan'));
    assert.ok(names.includes('scanDocument'));
    assert.ok(names.includes('scanInventory'));
    assert.match(bridge, /public int scanBridgeVersion\(\) \{ return 2; \}/);
    assert.match(bridge, /public void scan\(\)\s*\{\s*startLegacyCompatibleScan\(false\);/);
    assert.match(bridge, /public void scanDocument\(\)\s*\{\s*startLegacyCompatibleScan\(true\);/);
    assert.match(main, /if\(typeof _beginNativeScan==='function'\|\|typeof _hasReqIdScanBridge==='function'\)return 'V2';/);
    assert.match(main, /legacyServerScanWarned = false;/);
  }
  assert.match(mobileMain, /public String edition\(\) \{ return "mobile"; \}/);
});

test('Dot R4 — 2/4 B01: old v3.0.8 classic APK + new server shows upgrade prompt & working manual/scanner fallback (never silent, never weakens reqId)', () => {
  const start = html.indexOf('let _sessionSeq = 0, _scanReqSeq = 0');
  const end = html.indexOf('function showLogin(');
  const cbStart = html.indexOf('window.__xerpScanCancel = reqId => {');
  const cbEnd = html.indexOf('// 返回键：先关弹窗', cbStart);
  assert.ok(start > 0 && end > start && cbStart > 0 && cbEnd > cbStart);
  const helperCode = html.slice(start, end);
  const cbCode = html.slice(cbStart, cbEnd);

  const { doc, dialogs } = makeFakeDialogEnv();
  let updateChecks = 0;
  const searchCalls = [], docOpens = [], toasts = [];
  const store = { token: 'tok-u1' };
  let company = 'co1';
  const ctx = {
    window: {},
    NATIVE: {
      version: () => '3.0.8',
      server: () => 'http://127.0.0.1:8686',
      checkAppUpdate: () => { updateChecks++; },
      scan: () => { throw new Error('old v3.0.8 0-arg scan() must NOT be called by new server'); },
      scanDocument: () => { throw new Error('old v3.0.8 0-arg scanDocument() must NOT be called by new server'); },
    },
    LS: { get: k => store[k] || '' },
    _curSessionCo: () => company,
    ME: { id: 'u1', name: 'Admin' },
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
    toast: (m, t) => toasts.push({ m, t }),
    esc: s => String(s ?? ''),
    setTimeout: fn => fn(),
    Event: class Event { constructor(t) { this.type = t; } },
    KeyboardEvent: class KeyboardEvent { constructor(t) { this.type = t; } },
    document: doc,
    ui: {},
    lists: {},
    uxNoticeHistory: [],
    lastDataText: 'x',
    lastDataHash: 'h',
    $: () => null,
  };
  vm.createContext(ctx);
  vm.runInContext(`${helperCode}\n${cbCode}`, ctx);

  // 1. Ordinary scan opens upgrade prompt + checkAppUpdate + working input fallback
  const r1 = ctx._beginNativeScan();
  assert.equal(r1.legacyFallback, true);
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0].innerHTML, /v3\.0\.8/);
  assert.match(dialogs[0].innerHTML, /检查客户端更新/);
  dialogs[0].querySelector('#legacyScanUpd').onclick();
  assert.equal(updateChecks, 1);
  dialogs[0].querySelector('#legacyScanIn').value = '6908888999901';
  dialogs[0].querySelector('#legacyScanOk').onclick();
  assert.deepEqual(searchCalls, ['6908888999901']);

  // 2. Document scan opens upgrade prompt in doc mode -> opens doc
  const rd = ctx._beginNativeDocScan();
  assert.equal(rd.legacyFallback, true);
  assert.equal(dialogs.length, 1);
  assert.match(dialogs[0].innerHTML, /相机扫单据已停用/);
  dialogs[0].querySelector('#legacyScanIn').value = 'SO20261227001';
  dialogs[0].querySelector('#legacyScanOk').onclick();
  assert.deepEqual(docOpens, ['SO20261227001']);

  // 3. Session switch while dialog is open rejects stale submission
  ctx._beginNativeScan();
  assert.equal(dialogs.length, 1);
  dialogs[0].querySelector('#legacyScanIn').value = 'STALE-BARCODE';
  company = 'co2';
  dialogs[0].querySelector('#legacyScanOk').onclick();
  assert.deepEqual(searchCalls, ['6908888999901'], 'stale company must reject fallback submission');
  assert.ok(toasts.some(x => x.t === 'error' && /登录状态或公司已变更/.test(x.m)));

  // 4. Raw un-ID'd callbacks from old APK are strictly rejected AND emit upgrade toast
  toasts.length = 0;
  ctx.window.__xerpScanResult('UNVALIDATED-ITEM');
  ctx.window.__xerpDocScan('UNVALIDATED-DOC');
  assert.deepEqual(searchCalls, ['6908888999901']);
  assert.deepEqual(docOpens, ['SO20261227001']);
  assert.equal(toasts.filter(x => x.t === 'error' && /版本较旧/.test(x.m)).length, 2);
});

test('Dot R4 — 2/4 B01: new v3.1.0 APK + old v3.0.8 server probes session safely and blocks cross-account/company delivery', () => {
  const probeJs = extractJavaExpr(classicMain, 'LEGACY_SESSION_PROBE_JS');
  const sessionExpr = extractJavaExpr(classicMain, 'LEGACY_SESSION_EXPR');

  // Helper simulating v3.0.8 server page globals (top-level let/const, NOT window.ME!)
  const makeV308Page = ({ loggedIn = true, token = 'tok-1', co = 'coA', hasV2 = false } = {}) => {
    const receivedScan = [], receivedDoc = [], toasts = [];
    const ctx = vm.createContext({
      window: {},
      location: { origin: 'http://127.0.0.1:8686' },
      localStorage: { getItem: k => k === 'erp_token' ? token : null },
      toast: (m, t) => toasts.push({ m, t }),
    });
    vm.runInContext(`
      let ME = ${loggedIn ? "{id:'u1',username:'admin'}" : 'null'};
      const LS = { get: k => k === 'token' ? globalThis.__tok : null };
      let PORTAL_COMPANY = ${co ? `{code:'${co}'}` : 'null'};
      let pendingComboScan = { receive: c => globalThis.__combo.push(c) };
      window.__xerpScanResult = code => globalThis.__scans.push(code);
      window.__xerpDocScan = code => globalThis.__docs.push(code);
      ${hasV2 ? 'function _beginNativeScan() {}' : ''}
    `, ctx);
    ctx.__tok = token;
    ctx.__scans = receivedScan;
    ctx.__docs = receivedDoc;
    ctx.__combo = [];
    ctx.setSession = (meObj, tok, coCode) => {
      ctx.__tok = tok;
      vm.runInContext(`ME = ${meObj ? JSON.stringify(meObj) : 'null'}; PORTAL_COMPANY = ${coCode ? `{code:'${coCode}'}` : 'null'};`, ctx);
    };
    return { ctx, receivedScan, receivedDoc, toasts, getCombo: () => vm.runInContext('pendingComboScan', ctx) };
  };

  // Logged out -> NO_AUTH
  const out = makeV308Page({ loggedIn: false });
  assert.equal(vm.runInContext(probeJs, out.ctx), 'NO_AUTH');

  // New v2 page -> V2 (legacy 0-arg refused)
  const v2 = makeV308Page({ hasV2: true });
  assert.equal(vm.runInContext(probeJs, v2.ctx), 'V2');

  // Old v3.0.8 logged in -> OK:<snapshot>, matching delivery works
  const ok = makeV308Page({ loggedIn: true, token: 'tok-1', co: 'coA' });
  const probed = vm.runInContext(probeJs, ok.ctx);
  assert.ok(probed.startsWith('OK:'), `expected OK:, got ${probed}`);
  const snap = probed.slice(3);

  const deliverScan = (code, rid, expected) => `(function(code,rid,expected){try{
    if(typeof _beginNativeScan==='function'||typeof _hasReqIdScanBridge==='function')return;
    var me=(typeof ME!=='undefined'&&ME)?ME:null;
    if(!me||${sessionExpr}!==expected){
      if(typeof pendingComboScan!=='undefined')pendingComboScan=null;
      if(typeof toast==='function')toast('登录状态或公司已变更，扫码结果已取消','error');
      return;
    }
    if(window.__xerpScanResult)window.__xerpScanResult(code,rid);
  }catch(e){}})(${JSON.stringify(code)},${JSON.stringify(rid)},${JSON.stringify(expected)})`;

  vm.runInContext(deliverScan('BAR-OK', 'legacy_scan_1', snap), ok.ctx);
  assert.deepEqual(ok.receivedScan, ['BAR-OK']);

  // Company switch while camera open -> dropped & pendingComboScan cleared
  ok.ctx.setSession({ id: 'u1', username: 'admin' }, 'tok-1', 'coB');
  vm.runInContext(deliverScan('BAR-LEAK-CO', 'legacy_scan_2', snap), ok.ctx);
  assert.deepEqual(ok.receivedScan, ['BAR-OK']);
  assert.equal(ok.getCombo(), null);
  assert.ok(ok.toasts.some(t => t.t === 'error' && /已取消/.test(t.m)));

  // Account switch while camera open -> dropped
  const acc = makeV308Page({ loggedIn: true, token: 'tok-A', co: 'coA' });
  const accSnap = vm.runInContext(probeJs, acc.ctx).slice(3);
  acc.ctx.setSession({ id: 'u2', username: 'cashier' }, 'tok-B', 'coA');
  vm.runInContext(deliverScan('BAR-LEAK-ACC', 'legacy_scan_3', accSnap), acc.ctx);
  assert.deepEqual(acc.receivedScan, []);
  assert.equal(acc.getCombo(), null);
});

test('Dot R4 — 2/4 B01: new v2 classic & mobile APKs negotiate scanBridgeVersion=2 and use scanWithReq / scanDocumentWithReq', () => {
  const start = html.indexOf('let _sessionSeq = 0, _scanReqSeq = 0');
  const end = html.indexOf('function showLogin(');
  const cbStart = html.indexOf('window.__xerpScanCancel = reqId => {');
  const cbEnd = html.indexOf('// 返回键：先关弹窗', cbStart);
  const helperCode = html.slice(start, end);
  const cbCode = html.slice(cbStart, cbEnd);

  const scanIds = [], docIds = [], cancelIds = [], searchCalls = [], docOpens = [];
  const ctx = vm.createContext({
    window: {},
    NATIVE: {
      version: () => '3.1.0',
      scanBridgeVersion: () => 2,
      scanWithReq: id => scanIds.push(id),
      scanDocumentWithReq: id => docIds.push(id),
      cancelScan: id => cancelIds.push(id),
      scan: () => { throw new Error('v2 must call scanWithReq, not 0-arg scan'); },
      scanDocument: () => { throw new Error('v2 must call scanDocumentWithReq, not 0-arg scanDocument'); },
    },
    LS: { get: () => 'tok-v2' },
    _curSessionCo: () => 'co1',
    ME: { id: 'u1', name: 'Admin' },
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
    toast: () => {},
    document: { getElementById: () => null, querySelectorAll: () => [] },
    ui: {}, lists: {}, uxNoticeHistory: [], lastDataText: '', lastDataHash: '',
    $: () => null,
  });
  vm.runInContext(`${helperCode}\n${cbCode}`, ctx);

  const r = ctx._beginNativeScan();
  assert.deepEqual(scanIds, [r.id]);
  ctx.window.__xerpScanResult('PROD-V2', r.id);
  assert.deepEqual(searchCalls, ['PROD-V2']);

  const d = ctx._beginNativeDocScan();
  assert.deepEqual(docIds, [d.id]);
  ctx.window.__xerpDocScan('SO-V2', d.id);
  assert.deepEqual(docOpens, ['SO-V2']);

  const rCancel = ctx._beginNativeScan();
  ctx._cancelPendingScan(rCancel.id);
  assert.equal(cancelIds.at(-1), rCancel.id);
});
