import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  HARMONY_APP_ID,
  HARMONY_PREFS_NAME,
  HARMONY_SCAN_BRIDGE_VERSION,
  HARMONY_UA_TOKEN,
  INVENTORY_REARM_MS,
  SCAN_KIT_ERR_USER_CANCELED,
  ExportTransactionGuard,
  ScanSessionCoordinator,
  buildHarmonyUserAgent,
  isTrustedErpUrl,
  normalizeServerUrl,
  parsePrintPageSpec,
  resolveHarmonyUpdateNotice,
  scopedStorageKey,
} from '../harmony-mobile/entry/src/main/ets/common/HarmonyCoreProtocol.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

test('#220 HarmonyOS NEXT Stage-model project contract & 3-client isolation', () => {
  const appJson = read('harmony-mobile/AppScope/app.json5');
  const modJson = read('harmony-mobile/entry/src/main/module.json5');
  const buildProfile = read('harmony-mobile/build-profile.json5');
  const indexEts = read('harmony-mobile/entry/src/main/ets/pages/Index.ets');
  const invEts = read('harmony-mobile/entry/src/main/ets/pages/InventoryScanPage.ets');
  const bridgeEts = read('harmony-mobile/entry/src/main/ets/bridge/XerpHarmonyBridge.ets');
  const cfgEts = read('harmony-mobile/entry/src/main/ets/common/HarmonyConfigStore.ets');
  const classicMain = read('android/src/com/xerp/client/MainActivity.java');
  const mobileMain = read('android-mobile/src/com/xerp/mobile/MainActivity.java');

  // Harmony identity & Stage permissions
  assert.match(appJson, /"bundleName":\s*"com\.xerp\.app"/);
  assert.match(buildProfile, /"signingConfigs":\s*\[\s*\]/); // no secrets in repo
  for (const perm of ['INTERNET', 'CAMERA', 'PRINT', 'VIBRATE']) {
    assert.match(modJson, new RegExp(`ohos\\.permission\\.${perm}`));
  }
  assert.match(cfgEts, /name:\s*HARMONY_PREFS_NAME/);
  assert.match(bridgeEts, /edition\(\):\s*string\s*\{\s*return 'mobile';/);
  assert.match(bridgeEts, /platform\(\):\s*string\s*\{\s*return 'harmony';/);
  assert.match(bridgeEts, /scanBridgeVersion\(\):\s*number\s*\{\s*return HARMONY_SCAN_BRIDGE_VERSION;/);
  assert.match(bridgeEts, /startScanForResult/);
  assert.match(bridgeEts, /createWebPrintDocumentAdapter/);
  assert.match(bridgeEts, /DocumentViewPicker/);
  assert.doesNotMatch(bridgeEts, /\.apk\b/i);
  assert.match(indexEts, /registerJavaScriptProxy/);
  assert.match(indexEts, /javaScriptAccess\(false\)/); // isolated offscreen print Web has no JS/bridge
  assert.match(indexEts, /fileAccess\(false\)/);
  assert.match(indexEts, /__xerpBackAction/);
  assert.match(invEts, /customScan\.start/);
  assert.match(invEts, /customScan\.rescan/);
  assert.match(invEts, /notifyInventoryScanEnd/);

  assert.equal(HARMONY_APP_ID, 'com.xerp.app');
  assert.equal(HARMONY_PREFS_NAME, 'xerp_app_ohos');
  assert.equal(HARMONY_UA_TOKEN, 'XerpHarmony');
  assert.equal(HARMONY_SCAN_BRIDGE_VERSION, 2);
  assert.match(appJson, /"bundleName":\s*"com\.xerp\.app"/);
  assert.doesNotMatch(appJson, /harmony/i);
  assert.match(classicMain, /getSharedPreferences\("xerp", MODE_PRIVATE\)/);
  assert.match(mobileMain, /getSharedPreferences\("xerp_mobile", MODE_PRIVATE\)/);
  assert.doesNotMatch(buildHarmonyUserAgent('ArkWeb/1.0'), /XerpAndroid/i);
  assert.match(resolveHarmonyUpdateNotice('3.1.0'), /不会下载安卓 APK/);

  // H3: verify every $media:app_icon PNG resource exists and is a valid non-empty PNG
  for (const iconRel of [
    'harmony-mobile/AppScope/resources/base/media/app_icon.png',
    'harmony-mobile/entry/src/main/resources/base/media/app_icon.png',
  ]) {
    const iconBuf = fs.readFileSync(path.join(root, iconRel));
    assert.deepEqual([...iconBuf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], `${iconRel} must be valid PNG`);
    assert.ok(iconBuf.length > 200, `${iconRel} non-empty`);
    assert.ok(iconBuf.includes(Buffer.from('IHDR')) && iconBuf.includes(Buffer.from('IEND')), `${iconRel} valid chunks`);
  }
  assert.ok(fs.existsSync(path.join(root, 'harmony-mobile/entry/src/main/resources/base/profile/main_pages.json')));
  assert.ok(fs.existsSync(path.join(root, 'harmony-mobile/entry/src/main/resources/base/element/color.json')));
});

test('#220 H1 legacy server scan compatibility & H2 cancel-driven stocktake lifecycle', async () => {
  const proto = await import('../harmony-mobile/entry/src/main/ets/common/HarmonyCoreProtocol.ts');
  const coord = new proto.ScanSessionCoordinator();
  const bridgeEts = read('harmony-mobile/entry/src/main/ets/bridge/XerpHarmonyBridge.ets');
  const indexEts = read('harmony-mobile/entry/src/main/ets/pages/Index.ets');
  const invEts = read('harmony-mobile/entry/src/main/ets/pages/InventoryScanPage.ets');

  // H1: bridge exposes guarded 0-arg scan()/scanDocument() and flags <3.1.0 servers
  assert.match(indexEts, /'scan',\s*'scanDocument',/);
  assert.match(bridgeEts, /scan\(\):\s*void\s*\{\s*this\.startLegacyCompatibleScan\('item'\);/);
  assert.match(bridgeEts, /scanDocument\(\):\s*void\s*\{\s*this\.startLegacyCompatibleScan\('doc'\);/);
  assert.equal(proto.isLegacyServerVersion('3.0.8'), true);
  assert.equal(proto.isLegacyServerVersion('3.1.0'), false);
  assert.equal(coord.beginLegacyCompatibleScan('item', 'http://127.0.0.1:8686', 'V2').action, 'ignore_v2');
  assert.equal(coord.beginLegacyCompatibleScan('item', 'http://127.0.0.1:8686', 'NO_AUTH').action, 'error');
  const errLeg = coord.beginLegacyCompatibleScan('item', 'http://127.0.0.1:8686', 'ERR');
  assert.equal(errLeg.action, 'error');
  assert.match(errLeg.message, /3\.1\.0/);
  const okLeg = coord.beginLegacyCompatibleScan('item', 'http://127.0.0.1:8686', 'OK:["u1","tok","coA","http://127.0.0.1:8686"]');
  assert.equal(okLeg.action, 'start');
  const deliverJs = proto.buildLegacyDeliveryScript('item', 'BAR-OLD', okLeg.bound.reqId, okLeg.bound.legacySnapshot);
  assert.match(deliverJs, /_beginNativeScan==='function'/);
  assert.match(deliverJs, /pendingComboScan=null/);

  // H2: permission-first & surface-first ordering + cancel-driven teardown once
  assert.match(invEts, /subscribeInventoryCancel/);
  assert.match(invEts, /markInventoryPermission/);
  assert.match(invEts, /markInventorySurface/);
  assert.match(invEts, /claimInventoryTeardown/);

  // Order A: permission granted before surface loaded -> starts only on surface load
  const s1 = coord.beginInventoryScan('ck-A', '主仓', 'http://127.0.0.1:8686');
  const cancelsA = [];
  coord.subscribeInventoryCancel(s1.session, s1.gen, r => cancelsA.push(r));
  assert.equal(coord.markInventoryPermission(s1.session, s1.gen, true).startNow, false);
  const startA = coord.markInventorySurface(s1.session, s1.gen, 'surf-1');
  assert.equal(startA.startNow, true);
  assert.equal(startA.surfaceId, 'surf-1');
  assert.equal(coord.markInventorySurface(s1.session, s1.gen, 'surf-1').startNow, false);
  coord.cancelScan('ck-A');
  assert.deepEqual(cancelsA, ['canceled_by_web']);
  assert.equal(coord.claimInventoryTeardown(s1.session, s1.gen), false); // already torn down by cancel

  // Order B: surface loaded first, canceled while permission pending -> must NOT start camera
  const s2 = coord.beginInventoryScan('ck-B', '主仓', 'http://127.0.0.1:8686');
  const cancelsB = [];
  coord.subscribeInventoryCancel(s2.session, s2.gen, r => cancelsB.push(r));
  assert.equal(coord.markInventorySurface(s2.session, s2.gen, 'surf-2').startNow, false);
  coord.cancelScan('');
  assert.deepEqual(cancelsB, ['session_changed']);
  assert.equal(coord.markInventoryPermission(s2.session, s2.gen, true).startNow, false);
});

test('#220 server URL normalization, trusted origin guard & scoped storage isolation', () => {
  // Bare LAN IP defaults to :8686; explicit HTTPS/port/subpath never forced to :8686
  assert.equal(normalizeServerUrl('192.168.1.20').url, 'http://192.168.1.20:8686/');
  assert.equal(normalizeServerUrl('localhost').url, 'http://localhost:8686/');
  assert.equal(normalizeServerUrl('http://192.168.1.20:9090/erp/').url, 'http://192.168.1.20:9090/erp');
  assert.equal(normalizeServerUrl('https://erp.example.com/shopA').url, 'https://erp.example.com/shopA');
  assert.equal(normalizeServerUrl('javascript:alert(1)').ok, false);
  assert.equal(normalizeServerUrl('file:///etc/passwd').ok, false);
  assert.equal(normalizeServerUrl('https://user:pass@erp.example.com').ok, false);

  // Origin + base-path boundary prevents untrusted pages from calling XerpApp
  assert.equal(isTrustedErpUrl('https://erp.example.com/shopA/#/sales', 'https://erp.example.com/shopA'), true);
  assert.equal(isTrustedErpUrl('https://erp.example.com/shopB/', 'https://erp.example.com/shopA'), false);
  assert.equal(isTrustedErpUrl('https://evil.example.com/shopA/', 'https://erp.example.com/shopA'), false);

  // Same domain different paths, companies, or users produce distinct storage keys
  const k1 = scopedStorageKey('https://erp.example.com/a', 'co1', 'u1', 'home');
  const k2 = scopedStorageKey('https://erp.example.com/b', 'co1', 'u1', 'home');
  const k3 = scopedStorageKey('https://erp.example.com/a', 'co2', 'u1', 'home');
  const k4 = scopedStorageKey('https://erp.example.com/a', 'co1', 'u2', 'home');
  assert.equal(new Set([k1, k2, k3, k4]).size, 4);
});

test('#220 ① Scan Kit single scan: reqId, single-consumption, 1000500002 cancel & late callback isolation', () => {
  const coord = new ScanSessionCoordinator();
  const srv = 'http://127.0.0.1:8686';

  // Normal item scan consumed strictly once
  const a = coord.beginSingleScan('item', 'req-A', srv);
  assert.ok(a);
  assert.deepEqual(coord.resolveSingleScan('item', a.reqId, a.gen, '690111'), {
    action: 'deliverItem',
    reqId: 'req-A',
    code: '690111',
  });
  assert.deepEqual(coord.resolveSingleScan('item', a.reqId, a.gen, '690111'), { action: 'drop' });

  // Cancel A -> start B -> late A result & late A cancel (1000500002) must NOT affect B
  const scanA = coord.beginSingleScan('item', 'req-late-A', srv);
  coord.cancelScan(scanA.reqId);
  const scanB = coord.beginSingleScan('item', 'req-live-B', srv);
  assert.deepEqual(coord.resolveSingleScan('item', scanA.reqId, scanA.gen, 'STALE-A'), { action: 'drop' });
  assert.deepEqual(
    coord.handleScanErrorOrCancel('item', scanA.reqId, scanA.gen, SCAN_KIT_ERR_USER_CANCELED, 'canceled'),
    { action: 'drop' }
  );
  assert.deepEqual(coord.resolveSingleScan('item', scanB.reqId, scanB.gen, 'FRESH-B'), {
    action: 'deliverItem',
    reqId: 'req-live-B',
    code: 'FRESH-B',
  });

  // User cancel code 1000500002 emits clean cancel (not error toast)
  const docC = coord.beginSingleScan('doc', 'doc-C', srv);
  assert.deepEqual(
    coord.handleScanErrorOrCancel('doc', docC.reqId, docC.gen, SCAN_KIT_ERR_USER_CANCELED, 'user cancelled'),
    { action: 'cancel', mode: 'doc', reqId: 'doc-C' }
  );

  // Camera/hardware error emits fallback error & releases request
  const docE = coord.beginSingleScan('doc', 'doc-E', srv);
  const errOut = coord.handleScanErrorOrCancel('doc', docE.reqId, docE.gen, 1000500001, 'camera unavailable');
  assert.equal(errOut.action, 'error');
  assert.match(errOut.message, /手工输入/);
  assert.deepEqual(coord.resolveSingleScan('doc', docE.reqId, docE.gen, 'LATE'), { action: 'drop' });

  // Session/company/server switch invalidates pending scans
  const scanS = coord.beginSingleScan('item', 'req-switch', srv);
  coord.invalidateOnSessionChange();
  assert.deepEqual(coord.resolveSingleScan('item', scanS.reqId, scanS.gen, 'CROSS-CO'), { action: 'drop' });
});

test('#220 ② Continuous stocktake: lockstep ack, 700ms rearm, piece+box count=14 & blind mode', () => {
  const coord = new ScanSessionCoordinator();
  const inv = coord.beginInventoryScan('ck_sess_1', '主仓库', 'http://127.0.0.1:8686');
  assert.ok(inv);

  // Scan 1: piece (+1 -> 1)
  const d1 = coord.onInventoryBarcodeDetected(inv.session, inv.gen, '6907777000001', 1000);
  assert.equal(d1.action, 'dispatch');
  // Camera still on same barcode -> ignored
  assert.equal(coord.onInventoryBarcodeDetected(inv.session, inv.gen, '6907777000001', 1200).action, 'ignore');
  // Different barcode while awaiting ERP ack -> ignored (lockstep)
  assert.equal(coord.onInventoryBarcodeDetected(inv.session, inv.gen, '6907777000099', 1300).action, 'ignore');

  const ack1 = coord.onInventoryWebAck(inv.session, inv.gen, JSON.stringify({
    name: '鸿蒙盘点商品', unit: '件', book: 10, counted: 1, add: 1,
  }));
  assert.equal(ack1.ok, true);
  assert.equal(ack1.countedText, '1');
  assert.equal(ack1.bookText, '账面库存 10 件');

  // Move barcode out briefly (< REARM_MS) -> still suppressed
  coord.onInventoryFrameEmpty(1500);
  assert.equal(coord.onInventoryBarcodeDetected(inv.session, inv.gen, '6907777000001', 1500 + INVENTORY_REARM_MS - 100).action, 'ignore');

  // Move barcode out for >= REARM_MS -> same item re-scan allowed (+1 -> 2)
  coord.onInventoryFrameEmpty(2000);
  coord.onInventoryFrameEmpty(2000 + INVENTORY_REARM_MS);
  const d2 = coord.onInventoryBarcodeDetected(inv.session, inv.gen, '6907777000001', 2800);
  assert.equal(d2.action, 'dispatch');
  const ack2 = coord.onInventoryWebAck(inv.session, inv.gen, JSON.stringify({
    name: '鸿蒙盘点商品', unit: '件', book: null, counted: 2, add: 1,
  }));
  assert.equal(ack2.bookText, '盲盘');

  // Box barcode (+12 -> 14)
  const d3 = coord.onInventoryBarcodeDetected(inv.session, inv.gen, '6907777000099', 3000);
  assert.equal(d3.action, 'dispatch');
  const ack3 = coord.onInventoryWebAck(inv.session, inv.gen, JSON.stringify({
    name: '鸿蒙盘点商品', unit: '件', book: null, counted: 14, add: 12,
  }));
  assert.equal(ack3.countedText, '14');
  assert.match(ack3.addText, /已累加 12 件/);

  // Canceling session blocks late frames & returns canceledInventorySession
  const canceled = coord.cancelScan('ck_sess_1');
  assert.equal(canceled.canceledInventorySession, 'ck_sess_1');
  assert.equal(coord.onInventoryBarcodeDetected(inv.session, inv.gen, '6907777000001', 9000).action, 'ignore');
});

test('#220 ③ Print @page millimeter parsing & ④ single-flight export transaction guard', () => {
  const a4 = parsePrintPageSpec('<html><body>hi</body></html>');
  assert.equal(a4.isA4, true);
  assert.equal(a4.recommendPdfFallback, false);

  const needle = parsePrintPageSpec('<style>@page { size: 241mm 140mm; margin: 0; }</style>');
  assert.equal(needle.isNeedlePaper, true);
  assert.equal(needle.widthMm, 241);
  assert.equal(needle.heightMm, 140);
  assert.equal(needle.recommendPdfFallback, true);

  const label = parsePrintPageSpec('<style>@page { size: 40mm 20mm; }</style>');
  assert.equal(label.isThermalLabel, true);
  assert.equal(label.targetDpi, 203);
  assert.equal(label.noMargins, true);
  assert.equal(label.recommendPdfFallback, true);

  // Export single-flight guard + guaranteed temp cleanup
  const guard = new ExportTransactionGuard();
  const deleted = [];
  const t1 = guard.beginExport('report.xlsx', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', '/cache/exports');
  assert.ok(t1);
  assert.equal(guard.isBusy(), true);
  assert.equal(guard.beginExport('second.xlsx', 'application/octet-stream', '/cache/exports'), null);

  const aborted = guard.abortExport(t1.id, 'canceled', p => deleted.push(p));
  assert.equal(aborted.aborted, true);
  assert.equal(guard.isBusy(), false);
  assert.equal(deleted.length, 1);

  const t2 = guard.beginExport('ok.csv', 'text/csv', '/cache/exports');
  assert.ok(t2);
  const committed = guard.commitExport(t2.id, p => deleted.push(p));
  assert.deepEqual(committed, { ok: true, displayName: 'ok.csv' });
  assert.equal(guard.isBusy(), false);
  assert.equal(deleted.length, 2);
});

test('#220 web bridge identifies HarmonyOS distinctly while preserving Android Classic & Mobile', () => {
  const html = read('src/index.html');
  const lines = html.match(/const IS_MOBILE_EDITION =[^\n]+;\nconst isMobileEdition =[^\n]+;\nconst NATIVE_PLATFORM =[^\n]+;\nconst isHarmonyClient =[^\n]+;/)?.[0];
  assert.ok(lines, 'missing platform detection lines');

  const evalEnv = (ua, nativeObj) => JSON.parse(vm.runInNewContext(
    `${lines}\nJSON.stringify({ mobile: IS_MOBILE_EDITION, platform: NATIVE_PLATFORM, harmony: isHarmonyClient() })`,
    { NATIVE: nativeObj, navigator: { userAgent: ua }, URLSearchParams, location: { search: '' } }
  ));

  // Android Classic
  assert.deepEqual(
    evalEnv('Mozilla/5.0 XerpAndroid/3.1.0', { version: () => '3.1.0' }),
    { mobile: false, platform: 'android', harmony: false }
  );
  // Android Mobile
  assert.deepEqual(
    evalEnv('Mozilla/5.0 XerpMobile/3.1.0 XerpAndroid/3.1.0', { version: () => '3.1.0', edition: () => 'mobile' }),
    { mobile: true, platform: 'android', harmony: false }
  );
  // HarmonyOS Mobile
  assert.deepEqual(
    evalEnv('Mozilla/5.0 XerpHarmony/3.1.0', { version: () => '3.1.0', edition: () => 'mobile', platform: () => 'harmony' }),
    { mobile: true, platform: 'harmony', harmony: true }
  );

  // Verify v2 capability probes exist for mobScan, scanDoc, repair serial scan, and explicit stocktake end
  assert.match(html, /mobScan:[\s\S]{0,160}typeof NATIVE\.scanWithReq === 'function' \|\| typeof NATIVE\.scan === 'function'/);
  assert.match(html, /scanDoc:[\s\S]{0,160}typeof NATIVE\.scanDocumentWithReq === 'function' \|\| typeof NATIVE\.scanDocument === 'function'/);
  assert.match(html, /#rpSnScan[\s\S]{0,300}typeof NATIVE\.scanWithReq === 'function'/);
  assert.match(html, /window\.__xerpInventoryScanEnd =/);
  assert.match(html, /function closeModal\(\) \{[\s\S]{0,220}_activeInvScanReq/);
  assert.match(html, /鸿蒙客户端/);
});
