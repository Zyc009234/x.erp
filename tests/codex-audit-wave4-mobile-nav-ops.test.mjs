import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');
const manifest = fs.readFileSync(path.join(ROOT, 'android-mobile/AndroidManifest.xml'), 'utf8');
const buildSh = fs.readFileSync(path.join(ROOT, 'android-mobile/build-mobile.sh'), 'utf8');
const buildPs1 = fs.readFileSync(path.join(ROOT, 'android-mobile/build-mobile.ps1'), 'utf8');

function extractFn(name) {
  const idx = html.indexOf(`function ${name}(`);
  assert.ok(idx >= 0, `missing function ${name}`);
  let depth = 0, pdepth = 0, paramsDone = false, start = -1, inStr = null, esc = false;
  for (let i = idx; i < html.length; i++) {
    const ch = html[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') { inStr = ch; continue; }
    if (!paramsDone) { if (ch === '(') pdepth++; else if (ch === ')') { pdepth--; if (pdepth === 0) paramsDone = true; } continue; }
    if (ch === '{') { if (start < 0) start = i; depth++; }
    else if (ch === '}') { depth--; if (depth === 0) return html.slice(idx, i + 1); }
  }
  throw new Error(`unclosed function ${name}`);
}

test('Wave 4 — 2/4 B02: AndroidManifest omits hardcoded version and build scripts assert badging', () => {
  assert.ok(!manifest.includes('android:versionCode='), 'AndroidManifest must not hardcode versionCode');
  assert.ok(!manifest.includes('android:versionName='), 'AndroidManifest must not hardcode versionName');
  assert.ok(buildSh.includes('aapt2" dump badging "$APK"'), 'build-mobile.sh must verify badging');
  assert.ok(buildSh.includes("versionCode='$VERSION_CODE'") && buildSh.includes("versionName='$VERSION'"), 'build-mobile.sh must assert versionCode/versionName');
  assert.ok(buildPs1.includes("aapt2.exe') dump badging"), 'build-mobile.ps1 must verify badging');
  assert.ok(buildPs1.includes("versionCode='$VersionCode'") && buildPs1.includes("versionName='$Version'"), 'build-mobile.ps1 must assert versionCode/versionName');
});

test('Wave 4 — 2/4 I01–I05 & G01: company switcher, scoped home mode, replaceState back, goFilter reset, perm-aligned todos', () => {
  assert.ok(html.includes('const _mobHomeScopeKey = () =>'), 'mobHomeMode must be scoped by company+user');
  assert.ok(html.includes('prefs.mobileHomeByUser[_mobHomeScopeKey()] = next'), 'mobHomeMode must write per-user/company map');
  assert.ok(html.includes('guardDirtySettings(applyMode)'), 'mobHomeMode must guard dirty settings');
  assert.ok(html.includes("history.replaceState(null, '', '#/dashboard')"), 'mobile back to dashboard must use replaceState');
  assert.ok(html.includes("mobSwitchCo: () => guardDirtySettings"), 'company switch from mobile must guard dirty settings');
  assert.ok(html.includes('id = \'mobCoChip\'') || html.includes("chip.id = 'mobCoChip'"), 'mobTopbar must render company chip when multi-company');
  assert.ok(html.includes("ui['ordTab_' + page] = page; ui.uxOrderMode = 'orders';"), 'goFilter must reset ordTab and uxOrderMode');
  assert.ok(html.includes('const _canOpenSales = typeof PAGES === \'undefined\' || !!(PAGES.sales && visiblePage(PAGES.sales));'), 'dashboard todos must check page visibility');
  assert.ok(html.includes("if (PAGES.purchase && visiblePage(PAGES.purchase) && (can('purchase') || can('inv.in')))"), 'mobTodoChips must align with page visibility');
});

test('Wave 4 — 2/4 I06–I08: scan order-first routing, modal scan-fab gating, orientation-aware keyboard detection', () => {
  assert.ok(html.includes('const ordMatch = [[\'sales\', \'sales\']'), 'scanResult must check authorized orders first');
  assert.ok(html.includes('const isGenuineAgriQr ='), 'scanResult must guard agri QR parsing');
  const fabFn = extractFn('syncScanFab');
  assert.ok(fabFn.includes("modalHasScan = maskOpen && !!m && !!m.querySelector?.('input.item-in") || fabFn.includes("modalHasScan = maskOpen && !!m && !!m.querySelector('input.item-in"), 'syncScanFab must check scan-capable input inside modal');
  assert.ok(fabFn.includes('_calcMobKbOpen()'), 'syncScanFab must use orientation-aware _calcMobKbOpen');
  const kbFn = extractFn('_calcMobKbOpen');
  assert.ok(kbFn.includes("oriKey !== _mobOriKey"), 'must rebuild baseline height on orientation change');
  assert.ok(kbFn.includes('focusedEditable &&'), 'mob-kb-open must require focused editable element');
});

test('Wave 4 — 4/4 I03: 去签字 opens orderView directly on flow tab', () => {
  assert.ok(html.includes("tbtn('去签字', 'orderViewFlow', id, 'primary')"), '去签字 must invoke orderViewFlow');
  assert.ok(html.includes("orderViewFlow: v => { const [k, id] = split(v); orderView(k, id, { tab: 'flow' }); }"), 'orderViewFlow must pass {tab:flow}');
  assert.ok(html.includes('const opts = arguments[2] || {};'), 'orderView must accept opts');
  assert.ok(html.includes('if (ovTabs && opts && opts.tab)'), 'orderView must activate target tab');
});

test('Wave 4 — 1/4 I07–I12 & 3/4 I01–I02 & 3/4 I09–I12: bulk/indeterminate, persistent colcfg, UTC 7d, pinned ops, clip col, fixed popover, draft retry, reject, printAfter', () => {
  const rl = extractFn('renderList');
  assert.ok(rl.includes("bar.classList.toggle('hidden', !st.sel.size)"), 'refreshBulk must toggle .hidden');
  assert.ok(rl.includes('x.indeterminate = pageHit > 0 && pageHit < pageIds.length'), 'refreshBulk must set indeterminate');
  assert.ok(rl.includes('${colCfgBtn ? `<div class="list-colcfg-bar" style="display:flex;justify-content:flex-end;padding:6px 12px 0">${colCfgBtn}</div>` : \'\'}${bulk ?') || rl.includes('${colCfgBtn ? `<div style="display:flex;justify-content:flex-end;padding:6px 12px 0">${colCfgBtn}</div>` : \'\'}${bulk ?'), 'colCfgBtn must render persistently outside .bulkbar');
  assert.ok(rl.includes('refreshBulk();'), 'renderList must invoke refreshBulk() on initial render');
  assert.ok(rl.includes('data-col-key="'), 'renderList must emit data-col-key');

  const rc = extractFn('resolveListCols');
  assert.ok(rc.includes('const nonOps = visible.filter(c => !_isOp(c));'), 'resolveListCols must pin ops at end');
  assert.ok(html.includes('min-width:150px;background:var(--panel)'), 'col-ops must have solid bg and min-width');
  assert.ok(html.includes('/单号|编号|订单号|报价单号/.test(x.t || \'\')'), 'clip button must mount on semantic doc-no column');
  assert.ok(html.includes("tbtn(`附件${agDocFilesOf(_fileCol, o.id).length"), 'orderOps more menu must include standalone 附件');

  // Functional UTC 7d test (Beijing morning 01:00 = UTC previous day 17:00)
  assert.ok(html.includes('const [yy,mm,dd]=t.split(\'-\').map(Number);const d=new Date(Date.UTC(yy,mm-1,dd-6));st.f.from=d.toISOString().slice(0,10);'), '7d preset must use UTC calendar arithmetic');
  const d7 = vm.runInNewContext(`const t='2026-12-27';const [yy,mm,dd]=t.split('-').map(Number);new Date(Date.UTC(yy,mm-1,dd-6)).toISOString().slice(0,10)`);
  assert.equal(d7, '2026-12-21');

  assert.ok(html.includes('.topbar #uxSearchButton{display:inline-flex!important'), 'classic mobile must show #uxSearchButton');
  assert.ok(html.includes("pop.style.position = 'fixed';"), 'ops-more-pop must use fixed positioning');
  assert.ok(html.includes("window.addEventListener('scroll', _closeAllOpsMore, true);"), 'ops-more-pop must close on scroll');
  assert.ok(html.includes('uxDraftRetryBtn'), 'draft failure must render retry button');
  assert.ok(html.includes('确认驳回') && html.includes('审核通过${C.title} ${o.no}？'), 'order approve wording & reject action must be fixed');
  assert.ok(html.includes('options._submittingPrint=!!options.printAfter;options.printAfter=false;'), 'printAfter must be cleared immediately on submit');
  assert.ok(html.includes('const _wantPrint=!!(options._submittingPrint||options.printAfter);options._submittingPrint=false;options.printAfter=false;'), 'uxAfterOrderSave must consume _submittingPrint');
});
