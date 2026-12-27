import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const HTML = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');

function extractFn(name) {
  const start = HTML.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `Missing function ${name}`);
  let i = HTML.indexOf('{', start);
  let depth = 0;
  for (; i < HTML.length; i++) {
    if (HTML[i] === '{') depth++;
    else if (HTML[i] === '}') {
      depth--;
      if (depth === 0) return HTML.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function ${name}`);
}

test('UX-01 (#206): uxOrderFilters removes duplicate arrival key; pageOrders keeps single 到货状态 filter', () => {
  const fnCode = extractFn('uxOrderFilters');
  assert.ok(!fnCode.includes("key:'arrival'"), 'uxOrderFilters must not define duplicate arrival filter');
  const pageOrdersCode = extractFn('pageOrders');
  const matches = pageOrdersCode.match(/key:'arrival'/g) || [];
  assert.equal(matches.length, 1, 'pageOrders must keep exactly one arrival filter');
  assert.ok(pageOrdersCode.includes("label:'到货状态'"));
  assert.ok(pageOrdersCode.includes("poArrivalStats(o).status === v"));
});

test('UX-02 (#207): mountList uses paperclip badge, renderList uses stable col-ops class, resolveListCols drops stale 单据附件', () => {
  assert.ok(!HTML.includes("cfg.columns.push({t:'单据附件'"), 'must stop appending trailing attachment column');
  assert.ok(HTML.includes('.tbl.list-tbl th.col-ops,.tbl.list-tbl td.col-ops{position:sticky;right:0'));
  assert.ok(HTML.includes('.ux-mobile-list td.col-ops{grid-column:1/-1}'));
  assert.ok(HTML.includes("if (id === '单据附件') continue;"));

  const ctx = {
    isOpsCol: null,
    getListColCfg: () => ({ order: ['单号', '操作', '单据附件', '金额'], hidden: [] }),
    LS: { get: () => null },
    ME: { id: 'u1' },
  };
  vm.createContext(ctx);
  vm.runInContext([
    extractFn('isOpsCol'),
    extractFn('listColId'),
    extractFn('tagListCols'),
    extractFn('resolveListColHidden'),
    extractFn('resolveListCols'),
  ].join('\n'), ctx);
  assert.equal(ctx.isOpsCol({ t: '操作' }), true);
  assert.equal(ctx.isOpsCol({ key: 'ops', t: 'Actions' }), true);
  assert.equal(ctx.isOpsCol({ t: '金额' }), false);
  const resolved = ctx.resolveListCols('sales', [{ t: '单号' }, { t: '金额' }, { t: '操作' }]);
  assert.deepEqual(Array.from(resolved.map(c => c.t)), ['单号', '金额', '操作']); // 1/4 I10 pins ops at end
});

test('UX-03 (#208): invoice pending quick & _invPrefill route to invModal; upload block sits above ivDir', () => {
  const pageFin = extractFn('pageFinance');
  assert.ok(!pageFin.includes("title: (it.dir === 'out' ? '登记销项发票"), 'quick modal must use invModal');
  assert.ok(!pageFin.includes("title: '登记销售发票"), '_invPrefill must use invModal');
  assert.ok(pageFin.includes('invModal({'));

  const invCode = extractFn('invModal');
  const upIdx = invCode.indexOf('id="ivAutoFile"');
  const dirIdx = invCode.indexOf('id="ivDir"');
  assert.ok(upIdx > 0 && dirIdx > 0 && upIdx < dirIdx, 'upload PDF/image block must appear above ivDir');
  assert.ok(invCode.includes("dir === 'out' ? (isEdit ? ['待开具', '已开具', '已作废'] : ['待开具', '已开具']) : (isEdit ? ['待收票', '已收票', '已作废'] : ['待收票', '已收票'])"));
});

test('UX-04 (#209): settings dirty guard intercepts go(), setTab, hashchange, and beforeunload', () => {
  assert.ok(HTML.includes('function getDirtySettingsTitles()'));
  assert.ok(HTML.includes('function guardDirtySettings(proceed)'));
  assert.ok(HTML.includes("if (ui[k] === t) return; if (k === 'setTab') { guardDirtySettings"));
  assert.ok(HTML.includes("window.addEventListener('beforeunload'"));
  assert.ok(HTML.includes("card.addEventListener('change',syncDirty)"));

  let confirmed = 0, proceeded = 0, confirmCb = null;
  const dirtyCard = {
    dataset: { dirty: '1' },
    querySelector: () => ({ textContent: '界面偏好（仅本机）' }),
  };
  const ctx = {
    $$: sel => sel.includes('data-dirty="1"') ? [dirtyCard] : [],
    esc: x => x,
    confirmBox: (msg, cb) => { confirmed++; assert.ok(msg.includes('界面偏好（仅本机）')); confirmCb = cb; },
  };
  vm.createContext(ctx);
  vm.runInContext(extractFn('getDirtySettingsTitles') + '\n' + extractFn('guardDirtySettings'), ctx);
  assert.equal(ctx.guardDirtySettings(() => proceeded++), false);
  assert.equal(confirmed, 1);
  assert.equal(proceeded, 0);
  confirmCb();
  assert.equal(proceeded, 1);
  assert.equal(dirtyCard.dataset.dirty, '');
});

test('UX-05 .tb-left fix & UX-11 (#210): vertical flex-basis auto, hidden bulkbar, labeled date preset, desktop search dedup', () => {
  assert.ok(HTML.includes('@media (max-width:1180px){.toolbar{flex-direction:column;align-items:stretch}.tb-left{flex:0 0 auto;width:100%;align-content:flex-start}'));
  assert.ok(HTML.includes('.bulkbar.hidden{display:none}'));
  assert.ok(HTML.includes("bulkbar${st.sel.size ? '' : ' hidden'}"));
  assert.ok(HTML.includes('@media (min-width:1025px){#uxSearchButton{display:none}}'));
  assert.ok(HTML.includes("ux-date-preset"));
});
