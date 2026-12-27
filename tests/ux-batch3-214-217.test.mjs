import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');
const html = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

test('UX-08 (#214): orderView renders parallel 3-status header, 5 grouped DOM panes, print-safe CSS, and pre-refund withdraw highlight', () => {
  const s = html.indexOf('function orderView(');
  const e = html.indexOf('\nfunction orderAct(', s);
  const ov = html.slice(s, e > s ? e : s + 25000);
  assert.ok(ov.includes('ov-status-bar'));
  assert.ok(ov.includes('履约状态'));
  assert.ok(ov.includes('结算状态'));
  assert.ok(ov.includes('开票状态'));
  assert.ok(ov.includes('id="ovTabs"'));
  assert.ok(ov.includes('id="ovExpandAll"'));
  for (const pane of ['items', 'fulfill', 'pay', 'files', 'flow']) {
    assert.ok(ov.includes(`data-ov-pane="${pane}"`), `missing pane ${pane}`);
  }
  assert.ok(ov.includes('ovPreRefTopAlert') && ov.includes('撤回此笔'));
  assert.ok(ov.includes('ov-prerefund-banner'));
  // Dynamic bindings preserved in DOM
  for (const id of ['poFreightBtn', 'poLcaBtn', 'soSignBtn', 'soInvBtn', 'poInvBtn', 'poImgIn', 'ordLinksBox']) {
    assert.ok(ov.includes(`id="${id}"`), `orderView must keep #${id}`);
  }
  assert.ok(html.includes('@media print{.ov-pane.ov-hidden{display:block!important}'));
});

test('UX-12 (#215): pageFinance has dynamic top-right button, hides g5 KPIs on inv, and splits inv into 3 sub-tabs', () => {
  const s = html.indexOf('function pageFinance(');
  const e = html.indexOf('\nfunction pageReports(', s);
  const pf = html.slice(s, e > s ? e : s + 20000);
  assert.ok(pf.includes("ui.finTab === 'acct'"));
  assert.ok(pf.includes("data-act=\"acctEdit\""));
  assert.ok(pf.includes("data-act=\"invNewOut\""));
  assert.ok(pf.includes("data-act=\"invNewIn\""));
  assert.ok(pf.includes("ui.finTab === 'inv' ? '' : `"));
  assert.ok(pf.includes('id="invSubTabs"'));
  assert.ok(pf.includes('销项台账 ('));
  assert.ok(pf.includes('进项台账 ('));
  assert.ok(pf.includes('待开·待收订单 ('));
  assert.ok(pf.includes('id="invPendingBox"'));
  assert.ok(pf.includes("mountList(listKey") || pf.includes("mountList(invKey"));
  assert.ok(html.includes("invNewOut: () => invModal({ dir: 'out', status: '待开具' })"));
  assert.ok(html.includes("invNewIn: () => invModal({ dir: 'in', status: '待收票' })"));
});

test('UX-10 (#216): desktop sidebar splits core vs collapsible industry/extension with local role preset; mobile stays #185; dashboard puts 今日待处理 above KPIs', () => {
  const rs = html.indexOf('function render() {');
  const re = html.indexOf('\nasync function pluginTokenModal', rs);
  const fn = html.slice(rs, re);
  assert.ok(fn.includes('if (isMobileEdition())'));
  assert.ok(fn.includes('NAV_CORE_IDS'));
  assert.ok(fn.includes('NAV_ROLE_PRESETS'));
  assert.ok(fn.includes('id="navRolePreset"'));
  assert.ok(fn.includes('id="navExtFold"'));
  assert.ok(fn.includes('常用核心'));
  assert.ok(fn.includes('行业与扩展 ('));

  const ds = html.indexOf('function pageDashboard() {');
  const de = html.indexOf('\nfunction pageProducts', ds);
  const dash = html.slice(ds, de > ds ? de : ds + 18000);
  const todoPos = dash.indexOf('id="dashTodayTodoBar"');
  const kpiPos = dash.indexOf('${kpiCards.length ?');
  assert.ok(todoPos > 0 && kpiPos > todoPos, '今日待处理 must appear above KPI strip');
});

test('UX-13 (#217): pageSettings general tab uses single-column stack, search input, and scope badges without breaking U27 mock', () => {
  const ps = html.indexOf("else if (ui.setTab === 'general') {");
  assert.ok(ps > 0);
  assert.ok(html.slice(ps, ps + 120).includes('class="settings-stack"'));

  const ss = html.indexOf('function uxSettingsSections(){');
  const se = html.indexOf('\nfunction uxSetupWizard()', ss);
  const fn = html.slice(ss, se);
  assert.ok(fn.includes('id="uxSettingsSearch"'));
  assert.ok(fn.includes('仅本机'));
  assert.ok(fn.includes('当前公司'));
  assert.ok(fn.includes('本机服务实例') && fn.includes('当前公司账套'));
  assert.ok(!fn.includes("createElement('input')"), 'must not call createElement(input) to keep U27 mock compatible');
  assert.ok(!fn.includes("createElement('span')"), 'must not call createElement(span) to keep U27 mock compatible');
});
