import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

const html = read('src/index.html');
const classicManifest = read('android/AndroidManifest.xml');
const mobileManifest = read('android-mobile/AndroidManifest.xml');
const classicMain = read('android/src/com/xerp/client/MainActivity.java');
const mobileMain = read('android-mobile/src/com/xerp/mobile/MainActivity.java');
const classicScan = read('android/src/com/xerp/client/ScanActivity.java');
const mobileScan = read('android-mobile/src/com/xerp/mobile/ScanActivity.java');

function extractPrefsName(src, label) {
  const m = src.match(/getSharedPreferences\("([^"]+)",\s*MODE_PRIVATE\)/);
  assert.ok(m, `${label}: missing getSharedPreferences`);
  return m[1];
}

function extractUaSuffix(src, label) {
  const m = src.match(/s\.setUserAgentString\(s\.getUserAgentString\(\)\s*\+\s*([^\r\n;]+)\);/);
  assert.ok(m, `${label}: missing setUserAgentString`);
  return vm.runInNewContext(m[1], { VERSION: '3.1.0' });
}

function extractBridgeBlock(src, label) {
  const start = src.indexOf('class Bridge {');
  const end = src.indexOf('    @Override\n    protected void onActivityResult', start) >= 0
    ? src.indexOf('    @Override\n    protected void onActivityResult', start)
    : src.indexOf('    @Override\r\n    protected void onActivityResult', start);
  assert.ok(start > 0 && end > start, `${label}: Bridge bounds`);
  return src.slice(start, end);
}

function extractManifestMeta(xml, label) {
  const pkg = xml.match(/package="([^"]+)"/)?.[1];
  const att = xml.match(/android:authorities="([^"]+\.attachments)"/)?.[1];
  const upd = xml.match(/android:authorities="([^"]+\.updates)"/)?.[1];
  assert.ok(pkg && att && upd, `${label}: incomplete AndroidManifest.xml`);
  return { pkg, att, upd };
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

function extractUpdateConfig(src, label) {
  const key = src.match(/pkgs\.optJSONObject\("([^"]+)"\)/)?.[1];
  const missingMsg = src.match(/if \(p == null\) throw new Exception\("([^"]+)"\);/)?.[1];
  const uaMatches = [...src.matchAll(/setRequestProperty\("User-Agent",\s*"([^"]+)"\s*\+\s*VERSION\)/g)].map(m => m[1]);
  const apkMatch = src.match(/new File\(dir,\s*"([^"]+)"\s*\+\s*version\s*\+\s*"\.apk"\)/)?.[1];
  const dlgTitle = src.match(/pd\.setTitle\("([^"]+)"\s*\+\s*version\)/)?.[1];
  const installToast = src.match(/toast\("(请允许[^"]+安装未知应用[^"]*)"\)/)?.[1];
  const uriAuth = src.match(/Uri\.parse\("content:\/\/([^/]+)\/"/)?.[1];
  assert.ok(key && missingMsg && uaMatches.length === 2 && apkMatch && dlgTitle && installToast && uriAuth, `${label}: missing update metadata`);
  return { key, missingMsg, uaMatches, apkMatch, dlgTitle, installToast, uriAuth };
}

test('Dot R5 — 1. SharedPreferences isolation & upgrade server address retention', () => {
  const classicPrefs = extractPrefsName(classicMain, 'classic');
  const mobilePrefs = extractPrefsName(mobileMain, 'mobile');
  assert.equal(classicPrefs, 'xerp');
  assert.equal(mobilePrefs, 'xerp_mobile');
  assert.notEqual(classicPrefs, mobilePrefs);

  // Both editions persist server and pendingApk under their own isolated SharedPreferences file
  for (const [label, src] of [['classic', classicMain], ['mobile', mobileMain]]) {
    assert.match(src, /prefs\.getString\("server",\s*""\)/, `${label} reads server`);
    assert.match(src, /prefs\.edit\(\)\.putString\("pendingApk"/, `${label} writes pendingApk`);
    assert.match(src, /prefs\.edit\(\)\.remove\("pendingApk"\)/, `${label} clears pendingApk`);
  }

  // Simulate upgrading v3.0.8 classic -> candidate classic while mobile is co-installed
  const devicePrefs = new Map([
    ['xerp', { server: 'http://192.168.1.50:8686', pendingApk: '/files/updates/xerp-3.0.8.apk' }],
    ['xerp_mobile', { server: 'http://192.168.1.99:8686', pendingApk: '' }],
  ]);
  assert.equal(devicePrefs.get(classicPrefs).server, 'http://192.168.1.50:8686');
  assert.equal(devicePrefs.get(mobilePrefs).server, 'http://192.168.1.99:8686');
  // Mutating mobile prefs must never affect classic prefs
  devicePrefs.get(mobilePrefs).server = 'http://10.0.0.12:8686';
  assert.equal(devicePrefs.get(classicPrefs).server, 'http://192.168.1.50:8686');
});

test('Dot R5 — 2. Edition UI detection & non-scan platform specifics remain independent', () => {
  const classicUa = 'Mozilla/5.0 (Linux; Android 14)' + extractUaSuffix(classicMain, 'classic');
  const mobileUa = 'Mozilla/5.0 (Linux; Android 14)' + extractUaSuffix(mobileMain, 'mobile');
  assert.equal(classicUa.includes('XerpMobile/'), false);
  assert.equal(classicUa.includes('XerpAndroid/3.1.0'), true);
  assert.equal(mobileUa.includes('XerpMobile/3.1.0'), true);
  assert.equal(mobileUa.includes('XerpAndroid/3.1.0'), true);

  const classicBridgeSrc = extractBridgeBlock(classicMain, 'classic');
  const mobileBridgeSrc = extractBridgeBlock(mobileMain, 'mobile');
  assert.doesNotMatch(classicBridgeSrc, /public String edition\(\)/);
  assert.match(mobileBridgeSrc, /public String edition\(\) \{ return "mobile"; \}/);

  const detectLine = html.match(/const IS_MOBILE_EDITION =[^\n]+;/)?.[0];
  assert.ok(detectLine, 'missing IS_MOBILE_EDITION definition');
  const evalEdition = (ua, nativeObj, search = '') => vm.runInNewContext(
    `${detectLine}\n({ IS_MOBILE_EDITION })`,
    { NATIVE: nativeObj, navigator: { userAgent: ua }, URLSearchParams, location: { search } }
  ).IS_MOBILE_EDITION;

  // Classic client must stay classic UI
  assert.equal(evalEdition(classicUa, { version: () => '3.1.0', server: () => 'http://127.0.0.1:8686' }), false);
  // Mobile client must enter mobile edition UI
  assert.equal(evalEdition(mobileUa, { version: () => '3.1.0', edition: () => 'mobile', server: () => 'http://127.0.0.1:8686' }), true);

  // Non-scan branding, theme colors, dialogs, back-key handler & print default title
  assert.match(classicMain, /package com\.xerp\.client;/);
  assert.match(classicMain, /0xFF4F46E5/);
  assert.match(classicMain, /0xFFEEF2FF/);
  assert.match(classicMain, /\.setTitle\(first \? "连接 x\.erp 服务器" : "切换服务器"\)/);
  assert.match(classicMain, /<h2>连不上 x\.erp 服务器<\/h2>/);
  assert.match(classicMain, /window\.__xerpBack&&window\.__xerpBack\(\)\)\?1:0/);
  assert.doesNotMatch(classicMain, /__xerpBackAction/);
  assert.match(classicMain, /"x\.erp" : title;/);

  assert.match(mobileMain, /package com\.xerp\.mobile;/);
  assert.match(mobileMain, /0xFF0D9488/);
  assert.match(mobileMain, /0xFFF0FDFA/);
  assert.match(mobileMain, /\.setTitle\(first \? "连接 x\.erp 服务器（移动版）" : "切换服务器（移动版）"\)/);
  assert.match(mobileMain, /<h2>连不上 x\.erp 服务器（移动版）<\/h2>/);
  assert.match(mobileMain, /window\.__xerpBackAction\?/);
  assert.match(mobileMain, /"x\.erp 移动版" : title;/);
});

test('Dot R5 — 3. Update channels and FileProvider URIs match each edition Manifest strictly', () => {
  const cMan = extractManifestMeta(classicManifest, 'classic');
  const mMan = extractManifestMeta(mobileManifest, 'mobile');
  const cUpd = extractUpdateConfig(classicMain, 'classic');
  const mUpd = extractUpdateConfig(mobileMain, 'mobile');

  assert.equal(cMan.pkg, 'com.xerp.client');
  assert.equal(cUpd.uriAuth, cMan.upd);
  assert.equal(cUpd.key, 'android');
  assert.equal(cUpd.apkMatch, 'xerp-');
  assert.equal(cUpd.dlgTitle, '下载 x.erp ');
  assert.equal(cUpd.installToast, '请允许 x.erp 安装未知应用，返回后会继续安装');
  assert.deepEqual(cUpd.uaMatches, ['x.erp/', 'x.erp/']);

  assert.equal(mMan.pkg, 'com.xerp.mobile');
  assert.equal(mUpd.uriAuth, mMan.upd);
  assert.equal(mUpd.key, 'androidMobile');
  assert.equal(mUpd.apkMatch, 'xerp-mobile-');
  assert.equal(mUpd.dlgTitle, '下载 x.erp 移动版 ');
  assert.equal(mUpd.installToast, '请允许 x.erp 移动版 安装未知应用，返回后会继续安装');
  assert.deepEqual(mUpd.uaMatches, ['x.erp-mobile/', 'x.erp-mobile/']);

  // Simulate current live manifest (only packages.android present, no androidMobile)
  const manifestJson = {
    packages: {
      android: { version: '3.1.0', versionCode: 310, url: 'https://example.invalid/xerp-3.1.0-android.apk' },
    },
  };
  const selectUpdate = cfg => {
    const p = manifestJson.packages?.[cfg.key] || null;
    if (!p) return { error: cfg.missingMsg };
    return { apk: `${cfg.apkMatch}${p.version}.apk`, uri: `content://${cfg.uriAuth}/${cfg.apkMatch}${p.version}.apk` };
  };
  assert.deepEqual(selectUpdate(cUpd), {
    apk: 'xerp-3.1.0.apk',
    uri: 'content://com.xerp.client.updates/xerp-3.1.0.apk',
  });
  assert.deepEqual(selectUpdate(mUpd), {
    error: '更新清单里暂未发布移动版独立更新',
  });
});

test('Dot R5 — 4. Both editions retain identical scanBridgeVersion=2, reqId validation, and legacy server guard', () => {
  for (const [label, main, scan] of [
    ['classic', classicMain, classicScan],
    ['mobile', mobileMain, mobileScan],
  ]) {
    const bridge = extractBridgeBlock(main, label);
    const names = [...bridge.matchAll(/@JavascriptInterface\s+public\s+[\w<>\[\]]+\s+(\w+)\s*\(/g)].map(m => m[1]);
    const dupes = names.filter((n, i) => names.indexOf(n) !== i);
    assert.deepEqual(dupes, [], `${label}: unexpected @JavascriptInterface overloading: ${dupes}`);
    for (const reqMethod of ['scanBridgeVersion', 'scanWithReq', 'scanDocumentWithReq', 'cancelScan', 'scan', 'scanDocument', 'scanInventory']) {
      assert.ok(names.includes(reqMethod), `${label}: missing ${reqMethod}`);
    }
    assert.match(bridge, /public int scanBridgeVersion\(\) \{ return 2; \}/);
    assert.match(scan, /scanReqId/, `${label} ScanActivity must carry scanReqId`);

    // Execute each edition's own LEGACY_SESSION_PROBE_JS & LEGACY_SESSION_EXPR
    const probeJs = extractJavaExpr(main, 'LEGACY_SESSION_PROBE_JS');
    const sessionExpr = extractJavaExpr(main, 'LEGACY_SESSION_EXPR');
    const received = [];
    const ctx = vm.createContext({
      window: {},
      location: { origin: 'http://127.0.0.1:8686' },
      localStorage: { getItem: () => 'tok-1' },
      toast: () => {},
    });
    vm.runInContext(`
      let ME = { id: 'u1', username: 'admin' };
      const LS = { get: k => k === 'token' ? globalThis.__tok : null };
      let PORTAL_COMPANY = { code: 'coA' };
      window.__xerpScanResult = (code, rid) => globalThis.__received.push({ code, rid });
    `, ctx);
    ctx.__tok = 'tok-1';
    ctx.__received = received;
    const probed = vm.runInContext(probeJs, ctx);
    assert.ok(probed.startsWith('OK:'), `${label}: expected OK snapshot`);
    const snap = probed.slice(3);

    // Same session passes; switched company drops
    const deliver = (code, rid, expected) => `(function(code,rid,expected){
      var me=(typeof ME!=='undefined'&&ME)?ME:null;
      if(!me||${sessionExpr}!==expected)return;
      window.__xerpScanResult(code,rid);
    })(${JSON.stringify(code)},${JSON.stringify(rid)},${JSON.stringify(expected)})`;
    vm.runInContext(deliver('SKU-1', 'legacy_scan_1', snap), ctx);
    vm.runInContext(`PORTAL_COMPANY = { code: 'coB' };`, ctx);
    vm.runInContext(deliver('SKU-LEAK', 'legacy_scan_2', snap), ctx);
    assert.deepEqual(
      received.map(x => `${x.code}:${x.rid}`),
      ['SKU-1:legacy_scan_1'],
      `${label}: switched company must block delivery`
    );
  }

  // Verify the two editions share the exact same legacy probe/session expression
  assert.equal(extractJavaExpr(classicMain, 'LEGACY_SESSION_PROBE_JS'), extractJavaExpr(mobileMain, 'LEGACY_SESSION_PROBE_JS'));
  assert.equal(extractJavaExpr(classicMain, 'LEGACY_SESSION_EXPR'), extractJavaExpr(mobileMain, 'LEGACY_SESSION_EXPR'));
});
