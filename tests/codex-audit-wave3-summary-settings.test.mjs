import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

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

test('Wave 3 — 3/4 B03: pageSummary onDate keeps whKind filter when no single warehouse is selected', () => {
  assert.match(
    html,
    /ui\.ssFrom = f; ui\.ssTo = t; ui\.ssRows = buildMaterialDetailSummary\(f, t, ui\.ssWh \|\| '', ui\.ssWh \? 'all' : \(ui\.ssWhKind \|\| 'all'\)\); renderList\('ss'\);/,
    'onDate must pass whKind (or all when specific warehouse selected)'
  );
  assert.match(
    html,
    /ui\.ssRows = buildMaterialDetailSummary\(ui\.ssFrom, ui\.ssTo, ui\.ssWh \|\| '', ui\.ssWh \? 'all' : ui\.ssWhKind\);/,
    'initial pageSummary render must pass whKind'
  );
});

test('Wave 3 — 4/4 B05: all settings cards explicitly declare data-set-scope and split local vs company vs account', () => {
  for (const [scope, heading] of [
    ['account', '我的账户'],
    ['local', '界面偏好'],
    ['company', '公司资料、开票签章与单号规则'],
    ['company', '多币种与汇率（采购 CNY / 销售外币）'],
    ['company', '启用的功能模块'],
    ['company', '基础资料'],
    ['company', '出入库审核与订单容差'],
    ['company', '成本核算'],
    ['company', '快递鸟（电子面单 / 物流轨迹）'],
    ['company', '消息通知'],
    ['instance', '功能激活'],
    ['instance', '版本更新'],
    ['instance', '网络与公网 IPv6 访问'],
    ['instance', '匿名使用统计'],
  ]) {
    assert.ok(
      html.includes(`data-set-scope="${scope}"`) && html.includes(`<h3>${heading}</h3>`),
      `expected scope="${scope}" and heading="${heading}"`
    );
  }
  assert.ok(!html.includes('<h3>界面偏好（仅本机）</h3>'), 'old mixed card title must be split');
  const uxFn = extractFn('uxSettingsSections');
  assert.ok(uxFn.includes('card.dataset?.setScope'), 'uxSettingsSections must read explicit data-set-scope');
  assert.ok(!uxFn.includes('/界面偏好|我的账户/.test'), 'must not rely on Chinese regex classification');
  assert.ok(uxFn.includes("'本机服务实例'"), 'instance scope label must be present');
  assert.ok(uxFn.includes("'当前公司账套'"), 'company scope label must be present');
});

test('Wave 3 — 1/4 I04–I06 & 1/4 G04: dirty snapshot preservation, same-hash guard, approval/print dirty tracking, confirmBox cancelText', () => {
  const mutateIdx = html.indexOf('async function mutate(');
  const mutateSlice = html.slice(mutateIdx, mutateIdx + 2000);
  assert.ok(mutateSlice.includes('captureDirtySettingsSnapshot(path)'), 'mutate must capture other dirty cards');
  assert.ok(mutateSlice.includes('restoreDirtySettingsSnapshot(_otherDirty)'), 'mutate must restore other dirty cards');

  const goFn = extractFn('go');
  assert.ok(goFn.includes('getDirtySettingsTitles().length'), 'go() must guard same-hash re-render when dirty');
  const renderIdx = html.indexOf('function render() {');
  const renderSlice = html.slice(renderIdx, renderIdx + 1200);
  assert.ok(renderSlice.includes('if (!_lastSafeHash) _lastSafeHash = location.hash'), 'render must initialize _lastSafeHash');
  assert.match(html, /tab: v => \{ const \[k, t\] = split\(v\); if \(ui\[k\] === t\) return;/, 'A.tab must no-op on same tab');

  const helperFn = extractFn('uxRenderHelpers');
  assert.ok(helperFn.includes("ui.setTab==='approval'||ui.setTab==='print'"), 'approval and print tabs must track dirty state');
  assert.ok(!helperFn.includes("setTimeout(()=>{card.dataset.dirty='';},400)"), 'must not blindly clear dirty after click timeout');
  assert.ok(html.includes("if (efCard) efCard.dataset.dirty = '';") || html.includes("const _efCard = box.closest?.('.card'); if (_efCard) _efCard.dataset.dirty = '';"), 'expFlow must clear dirty only after save resolves');

  const confirmFn = extractFn('confirmBox');
  assert.ok(confirmFn.includes("cancelText = '取消'"), 'confirmBox must accept cancelText');
  assert.equal((confirmFn.match(/\$\{esc\(cancelText\)\}/g) || []).length, 2, 'confirmBox must render cancelText in both branches');
});

test('Wave 3 — 4/4 I09: navRolePreset refreshes desktop nav only without wiping unsaved settings', () => {
  const renderIdx = html.indexOf('function render() {');
  const nextFnIdx = html.indexOf('\nfunction ', renderIdx + 10);
  const renderSlice = html.slice(renderIdx, nextFnIdx > renderIdx ? nextFnIdx : renderIdx + 8000);
  assert.ok(renderSlice.includes('const drawDesktopNav = () =>'), 'drawDesktopNav must be extracted');
  assert.ok(renderSlice.includes('rp.onchange = e => { prefs.navRolePreset = e.target.value; LS.set(\'prefs\', prefs); drawDesktopNav();'), 'navRolePreset must call drawDesktopNav instead of full render');
});

test('Wave 3 — 3/4 I07 & 3/4 I08: uxEnhanceMobileToolbars strictly uses <=560px, unwraps on resize, and skips period bars', () => {
  const fn = extractFn('uxEnhanceMobileToolbars');
  assert.ok(!fn.includes("classList.contains('mobile')"), 'must not trigger mobile drawer solely from .mobile class');
  assert.ok(fn.includes('vw <= 560') || fn.includes('window.innerWidth <= 560'), 'must use <=560px breakpoint');
  assert.ok(fn.includes("left.querySelector('[data-filter],[data-ux-date],.ux-date-lbl,.ux-date-preset')"), 'must only collapse declared list filter controls');
  assert.ok(fn.includes("left.classList.remove('has-mob-drawer')"), 'must unwrap drawers when resized >560px');

  // Ensure resize listener is outside `if (NATIVE)`
  const nativeIdx = html.indexOf('window.__xerpScanResult = ');
  const tbIdx = html.indexOf('_xerpMobTbResizeBound');
  assert.ok(tbIdx > 0 && tbIdx < nativeIdx, 'toolbar resize listener must be bound globally (not only inside NATIVE)');

  // Functional check on a tiny DOM mock for unwrap >560px
  const removed = [];
  const appended = [];
  const fakeGrid = { children: [{ id: 'f1' }] };
  const fakeLeft = {
    dataset: { mobDrawer: '1' },
    classList: { remove: c => removed.push(c) },
    querySelector: sel => sel === '.mob-filter-grid' ? fakeGrid : sel === '.mob-filter-btn' ? { remove: () => removed.push('btn') } : sel === '.mob-filter-drawer' ? { remove: () => removed.push('drawer') } : null,
    append: el => appended.push(el.id),
  };
  const ctx = {
    window: { innerWidth: 1024 },
    document: { querySelectorAll: sel => sel.includes('data-mob-drawer') ? [fakeLeft] : [] },
  };
  vm.runInNewContext(`${fn}; uxEnhanceMobileToolbars();`, ctx);
  assert.deepEqual(appended, ['f1']);
  assert.ok(removed.includes('has-mob-drawer') && removed.includes('btn') && removed.includes('drawer'));
  assert.equal(fakeLeft.dataset.mobDrawer, undefined);
});
