import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const ROOT = path.resolve(import.meta.dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');
const mainActivity = fs.readFileSync(path.join(ROOT, 'android-mobile/src/com/xerp/mobile/MainActivity.java'), 'utf8');

test('1/4 I04: restoreDirtySettingsSnapshot updates #uxSettingsDirty accurately and savePrefs preserves other dirty cards', () => {
  const start = html.indexOf('function restoreDirtySettingsSnapshot(snap)');
  const end = html.indexOf('function uxSettingsSections()');
  assert.ok(start > 0 && end > start);
  const code = html.slice(start, end);

  const dirtyBadge = { textContent: '均已保存' };
  const inputEl = { id: 'sCompany', type: 'text', value: '旧名' };
  let syncedArg = null;
  const card = {
    dataset: {},
    querySelector: sel => sel === 'h3' ? { textContent: '公司信息' } : sel === 'details' ? { open: false } : null,
    _syncDirtyUI: force => { syncedArg = force; card.dataset.dirty = '1'; },
    dispatchEvent: () => { throw new Error('should call _syncDirtyUI when present'); },
  };
  const ctx = {
    $$: sel => sel === '#view .card' ? [card] : sel === '#view .card[data-dirty="1"]' ? (card.dataset.dirty === '1' ? [card] : []) : [],
    $: sel => sel === '#uxSettingsDirty' ? dirtyBadge : null,
    document: { getElementById: id => id === 'sCompany' ? inputEl : null },
    Event: class { constructor(t) { this.type = t; } },
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  ctx.restoreDirtySettingsSnapshot([{ title: '公司信息', fields: [{ id: 'sCompany', type: 'text', val: '新名' }] }]);

  assert.equal(inputEl.value, '新名');
  assert.equal(card.dataset.dirty, '1');
  assert.equal(syncedArg, true);
  assert.equal(dirtyBadge.textContent, '1 组设置未保存');

  assert.match(html, /savePrefs:[\s\S]{0,200}captureDirtySettingsSnapshot\('\/api\/prefs'\)[\s\S]{0,420}restoreDirtySettingsSnapshot\(_otherDirty\)/);
});

test('1/4 I06: print template switch guards dirty state and approval editors track/preserve sibling drafts', () => {
  assert.match(html, /id="tpFormCard"/);
  assert.match(html, /\$?\('#tpKind'\)\.onchange\s*=\s*e\s*=>[\s\S]{0,250}guardDirtySettings\(/);
  assert.match(html, /\$\('#tpPick'\)\.onchange\s*=\s*async e\s*=>[\s\S]{0,650}guardDirtySettings\(/);
  assert.match(html, /const _pendingApprovalDraft = \{ poFlow: null, expFlow: null \};/);
  assert.match(html, /#pfSetAdd'\)[\s\S]{0,240}markDirty\(\)/);
  assert.match(html, /\[data-pfs-rm\]'\)[\s\S]{0,80}markDirty\(\)/);
  assert.match(html, /#efAddDept'\)[\s\S]{0,100}markEfDirty\(\)/);
  assert.match(html, /\[data-ddel\]'\)[\s\S]{0,180}markEfDirty\(\)/);
});

test('1/4 I10, 1/4 N04, 1/4 G05: order progress defaultHidden, landscape scoped KPI hide keeping .ux-order-tools, compact chrome', () => {
  assert.match(html, /\{t:C\.payWord \+ '进度',\s*defaultHidden:true/);
  assert.match(html, /\.tbl\.list-tbl td\[data-col-key="status"\]\{min-width:84px\}/);
  const landscapeIdx = html.indexOf('@media screen and (max-height:460px) and (orientation:landscape)');
  assert.ok(landscapeIdx > 0);
  const landscapeBlock = html.slice(landscapeIdx, html.indexOf('/* ================= end landscape overrides', landscapeIdx));
  assert.match(landscapeBlock, /\.ux-order-kpis,\.ux-kpi-scope-note\{display:none!important\}/);
  assert.doesNotMatch(landscapeBlock, /\.grid\.g4,\.grid\.g5/);
  assert.doesNotMatch(landscapeBlock, /\.ux-order-tools\{display:none/);
  assert.match(landscapeBlock, /\.ux-order-tools\{[^}]*flex-wrap:nowrap/);
  assert.match(landscapeBlock, /#mobTopbar\{[^}]*height:44px/);
  assert.match(landscapeBlock, /--mob-tabbar-h:44px/);
  const kpiMatches = html.match(/ux-order-kpis/g) || [];
  assert.equal(kpiMatches.length, 3, 'ux-order-kpis only in CSS + pageOrders + pagePays');
});

test('2/4 I03 & 2/4 I04: Android dashboard back returns 2 to skip web.goBack(), mobile grid resets order sub-tab', () => {
  assert.match(html, /window\.__xerpBackAction = \(\) => \{[\s\S]*?return 1;[\s\S]*?current\(\) === 'dashboard'\) return 2;[\s\S]*?return 0;/);
  assert.match(mainActivity, /window\.__xerpBackAction/);
  assert.match(mainActivity, /if \("1"\.equals\(r\)\) return;/);
  assert.match(mainActivity, /if \(!?"2"\.equals\(r\) && web\.canGoBack\(\)\)/);
  assert.match(html, /id: 'purchase'[\s\S]{0,180}ui\.ordTab_purchase = 'purchase'; go\('purchase'\)/);
  assert.match(html, /id: 'sales'[\s\S]{0,180}ui\.ordTab_sales = 'sales'; ui\.uxOrderMode = 'orders'; go\('sales'\)/);
});

test('2/4 I05 & 4/4 I08: warehouse-only todos route to inventory 待办任务 tab with real PO/SO/low-stock sections', () => {
  assert.match(html, /goInvTodo: sec => \{ ui\.invTab = 'todo';/);
  assert.match(html, /\['todo', '待办任务'/);
  assert.match(html, /else if \(ui\.invTab === 'todo'\)/);
  assert.match(html, /data-act="inbound" data-id="purchase\|/);
  assert.match(html, /data-act="ship" data-id="sales\|/);
  assert.match(html, /data-act="goInvTodo" data-id="out"/);
  assert.match(html, /data-act="goInvTodo" data-id="in"/);
  assert.match(html, /data-act="goInvTodo" data-id="low"/);
});

test('2/4 I08: _calcMobKbOpen derives orientation from screen/orientation API and never collapses _mobBaseH on IME shrink', () => {
  const start = html.indexOf('let _mobOriKey =');
  const end = html.indexOf('function syncScanFab()');
  assert.ok(start > 0 && end > start);
  const code = html.slice(start, end);
  const ae = { tagName: 'INPUT', type: 'text' };
  const ctx = {
    window: { innerWidth: 390, innerHeight: 844, screen: { width: 390, height: 844 }, visualViewport: { height: 844 } },
    screen: { orientation: { type: 'portrait-primary' } },
    document: { activeElement: null },
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  // First portrait reading establishes baseline 844
  assert.equal(ctx._calcMobKbOpen(), false);
  // Simulate IME opening: vv.height shrinks to 330 while input focused (390 > 330 would falsely flip to 'L' in old code!)
  ctx.document.activeElement = ae;
  ctx.window.visualViewport.height = 330;
  ctx.window.innerHeight = 330;
  assert.equal(ctx._calcMobKbOpen(), true, 'IME shrink in portrait must stay portrait and report kb open');
  // Simulate blur returning to full height
  ctx.document.activeElement = null;
  ctx.window.visualViewport.height = 844;
  ctx.window.innerHeight = 844;
  assert.equal(ctx._calcMobKbOpen(), false);
});

test('2/4 I07, 3/4 I02, 3/4 G05, 3/4 I08: inline modal scan, draft bar above footer, sticky mobile total, 44px touch targets & vw clamp', () => {
  assert.match(html, /inlineBtn\.id = 'modalInlineScanBtn'/);
  assert.match(html, /const hide = !ME \|\| loginOpen \|\| printing \|\| maskOpen \|\| pickOpen;/);
  assert.match(html, /const draftBar=document\.createElement\('div'\);draftBar\.id='uxDraftBar'/);
  assert.match(html, /footer\.before\(draftBar\)/);
  assert.match(html, /id="oMobileTotalBar"/);
  assert.match(html, /#oMobileTotalVal[\s\S]{0,60}textContent = totalTxt/);
  assert.match(html, /\.toolbar \.tb-left \.btn,\.toolbar \.tb-right \.btn\{min-width:44px;min-height:44px;/);
  assert.match(html, /\.modal \.m-foot \.btn\{[^}]*min-height:44px/);
  assert.match(html, /matchMedia\('\(max-width:560px\)'\)\.matches/);
  assert.match(html, /html\.mobile-edition,html\.mobile-edition body\{max-width:100vw;overflow-x:clip\}/);
});

test('Wrapping toolbar buttons retain 44px touch targets through the tablet breakpoint', () => {
  const start = html.lastIndexOf('@media screen and (max-width:768px)');
  assert.ok(start >= 0);
  const css = html.slice(start, html.indexOf('</style>', start));
  for (const side of ['left', 'right']) {
    const selector = '.toolbar .tb-' + side + ' .btn';
    const rules = [...css.matchAll(/([^{}]+)\{([^{}]+)\}/g)]
      .filter(([, selectors]) => selectors.split(',').some(s => s.trim() === selector))
      .map(([, , body]) => body);
    assert.match(rules.join(';'), /white-space:normal/);
    assert.match(rules.filter(rule => rule.includes('min-height')).at(-1), /min-height:44px/);
  }
});
