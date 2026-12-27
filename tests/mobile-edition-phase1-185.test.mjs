import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = rel => fs.readFileSync(path.join(root, rel), 'utf8');

test('#185 android-mobile is an isolated app coexisting with android/ (com.xerp.client)', () => {
  const manifest = read('android-mobile/AndroidManifest.xml');
  const strings = read('android-mobile/res/values/strings.xml');
  const mainJava = read('android-mobile/src/com/xerp/mobile/MainActivity.java');
  const origManifest = read('android/AndroidManifest.xml');
  const origStrings = read('android/res/values/strings.xml');

  // New mobile edition identifiers
  assert.match(manifest, /package="com\.xerp\.mobile"/);
  assert.match(manifest, /android:authorities="com\.xerp\.mobile\.attachments"/);
  assert.match(manifest, /android:authorities="com\.xerp\.mobile\.updates"/);
  assert.match(strings, /<string name="app_name">x\.erp 移动版<\/string>/);
  assert.match(mainJava, /package com\.xerp\.mobile;/);
  assert.match(mainJava, /getSharedPreferences\("xerp_mobile", MODE_PRIVATE\)/);
  assert.match(mainJava, /XerpMobile\//);
  assert.match(mainJava, /public String edition\(\) \{ return "mobile"; \}/);
  assert.match(mainJava, /optJSONObject\("androidMobile"\)/);
  assert.match(mainJava, /content:\/\/com\.xerp\.mobile\.updates\//);
  assert.doesNotMatch(mainJava, /optJSONObject\("android"\)/);
  assert.doesNotMatch(mainJava, /com\.xerp\.client/);

  // Existing Android app untouched
  const origMainJava = read('android/src/com/xerp/client/MainActivity.java');
  assert.match(origManifest, /package="com\.xerp\.client"/);
  assert.match(origManifest, /android:authorities="com\.xerp\.client\.attachments"/);
  assert.match(origManifest, /android:authorities="com\.xerp\.client\.updates"/);
  assert.match(origStrings, /<string name="app_name">x\.erp<\/string>/);
  assert.match(origMainJava, /package com\.xerp\.client;/);
  assert.match(origMainJava, /getSharedPreferences\("xerp", MODE_PRIVATE\)/);
  assert.match(origMainJava, /s\.getUserAgentString\(\) \+ " XerpAndroid\/" \+ VERSION/);
  assert.match(origMainJava, /optJSONObject\("android"\)/);
  assert.match(origMainJava, /content:\/\/com\.xerp\.client\.updates\//);
  assert.doesNotMatch(origMainJava, /xerp_mobile/);
  assert.doesNotMatch(origMainJava, /XerpMobile/);
  assert.doesNotMatch(origMainJava, /androidMobile/);
  assert.doesNotMatch(origMainJava, /com\.xerp\.mobile/);
  assert.doesNotMatch(origMainJava, /public String edition\(\)/);
});

test('#185 Phase 1 mobile grid-home UI shell is strictly scoped to html.mobile-edition', () => {
  const html = read('src/index.html');
  // Edition detection & default grid mode
  assert.match(html, /const IS_MOBILE_EDITION =/);
  assert.match(html, /NATIVE\.edition\(\) === 'mobile'/);
  assert.match(html, /\/XerpMobile\\\//);
  assert.match(html, /mobileHome:'grid'/);

  // Scoped CSS & core containers
  assert.match(html, /#mobTopbar,#mobTabbar\{display:none\}/);
  assert.match(html, /html\.mobile-edition \.topbar\{display:none!important\}/);
  assert.match(html, /html\.mobile-edition \.mob-grid\{display:grid;grid-template-columns:repeat\(3,minmax\(0,1fr\)\)\}/);
  assert.match(html, /env\(safe-area-inset-bottom,0px\)/);
  assert.match(html, /body\.mob-modal-open #mobTabbar/);
  assert.match(html, /body\.mob-kb-open #mobTabbar/);
  assert.match(html, /html\.mobile-edition\.printing #mobTopbar,html\.mobile-edition\.printing #mobTabbar\{display:none!important\}/);
  assert.match(html, /html\.mobile-edition #scanFab:not\(\.in-modal\)\{display:none!important\}/);

  // Elements & dynamic permission-filtered functions
  assert.match(html, /id="mobTopbar"/);
  assert.match(html, /id="mobSearchIn"/);
  assert.match(html, /id="mobTabbar"/);
  assert.match(html, /function mobTileAllowed\(t\)/);
  assert.match(html, /function mobGridCatalog\(\)/);
  assert.match(html, /function renderMobileGridHome\(\)/);
  assert.match(html, /function renderMobileTabbar\(\)/);
  assert.match(html, /function mobBaseHub\(\)/);
  assert.match(html, /切换经典工作台/);
  assert.match(html, /返回宫格首页/);
  assert.match(html, /功能直达/);

  // Bottom 5 tabs
  for (const lbl of ['首页', '库存', '销售', '统计', '基础']) {
    assert.match(html, new RegExp(`label: '${lbl}'`));
  }

  // Android back key returns to grid dashboard before double-back exit
  assert.match(html, /if \(isMobileEdition\(\) && ME && current\(\) !== 'dashboard'\) \{ guardDirtySettings\(\(/);

  // Restricted roles without dashboard KPI permission still access grid home launcher, cannot enter classic KPI view
  assert.match(html, /n\.id === 'dashboard' && typeof isMobileEdition === 'function' && isMobileEdition\(\) && mobHomeMode\(\) === 'grid'/);
  assert.match(html, /if \(next === 'classic' && !_dashAllowed\(\)\) return toast/);
});
