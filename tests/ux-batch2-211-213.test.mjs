import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');
const html = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

function extractFn(name) {
  const start = html.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `missing function ${name}`);
  let i = html.indexOf('{', start);
  let depth = 0;
  for (; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}') {
      depth--;
      if (depth === 0) return html.slice(start, i + 1);
    }
  }
  throw new Error(`unclosed function ${name}`);
}

test('UX-07: renderOpsMenu wraps secondary buttons into native details menu and preserves all actions', () => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const tbtn = (label, act, id, cls = '') => `<button class="tbtn ${cls}" data-act="${act}" data-id="${id}">${label}</button>`;
  const ctx = { esc, tbtn, window: {}, document: undefined };
  vm.createContext(ctx);
  vm.runInContext(extractFn('renderOpsMenu'), ctx);

  // No more items -> returns only primary buttons, no details wrapper
  const primOnly = ctx.renderOpsMenu([tbtn('查看', 'orderView', 'sales|1')], []);
  assert.ok(primOnly.includes('data-act="orderView"'));
  assert.ok(!primOnly.includes('ops-more'));

  // With more items -> native details.ops-more wrapper
  const mixed = ctx.renderOpsMenu(
    [tbtn('查看', 'orderView', 'sales|1'), tbtn('发货', 'ship', 'sales|1', 'primary')],
    [tbtn('编辑', 'orderEdit', 'sales|1'), tbtn('作废', 'cancel', 'sales|1', 'danger-text')]
  );
  assert.ok(mixed.includes('<details class="ops-more">'));
  assert.ok(mixed.includes('更多 ▾'));
  assert.ok(mixed.includes('data-act="orderView"'));
  assert.ok(mixed.includes('data-act="ship"'));
  assert.ok(mixed.includes('data-act="orderEdit"'));
  assert.ok(mixed.includes('data-act="cancel"'));
});

test('UX-07: orderOps returns max 2 visible primary buttons and preserves orderView footer replace compatibility', () => {
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const tbtn = (label, act, id, cls = '') => `<button class="tbtn ${cls}" data-act="${act}" data-id="${id}">${label}</button>`;
  const ctx = {
    esc,
    tbtn,
    window: {},
    document: undefined,
    ORD: {
      sales: { db: 'sales', title: '销售订单', party: 'customers', partyKey: 'customerId', payWord: '收款', paidKey: 'paid', statuses: ['待审核', '待发货', '已发货', '已完成', '已作废'] },
      purchase: { db: 'purchases', title: '采购订单', party: 'suppliers', partyKey: 'supplierId', payWord: '付款', paidKey: 'paid', statuses: ['待审核', '已审核', '已入库', '已作废'] },
      salesReturn: { db: 'salesReturns', src: 'sales', srcOk: ['已发货', '已完成'], statuses: ['待审核', '已退货', '已作废'] },
      purchaseReturn: { db: 'purchaseReturns', src: 'purchase', srcOk: ['已入库'], statuses: ['待审核', '已退货', '已作废'] },
    },
    db: { stockDocs: [] },
    unpaidOf: () => 100,
    can: () => true,
    isAdmin: () => true,
    orderApproveOn: () => false,
    orderHasDocs: () => false,
  };
  vm.createContext(ctx);
  vm.runInContext(extractFn('renderOpsMenu') + '\n' + extractFn('orderOps'), ctx);

  const salesHtml = ctx.orderOps('sales', { id: 's1', status: '待发货', paid: 0, items: [] });
  const beforeDetails = salesHtml.split('<details class="ops-more">')[0];
  const primCount = (beforeDetails.match(/data-act=/g) || []).length;
  assert.equal(primCount, 2, 'sales 待发货 should expose exactly 2 primary actions (查看 + 发货)');
  assert.ok(salesHtml.includes('data-act="orderEdit"'));
  assert.ok(salesHtml.includes('data-act="generateSalesContract"'));
  assert.ok(salesHtml.includes('data-act="cancel"'));
  const footerStripped = salesHtml.replace(tbtn('查看', 'orderView', 'sales|s1'), '');
  assert.ok(!footerStripped.includes('data-act="orderView"'));
  assert.ok(footerStripped.includes('data-act="ship"'));

  const poHtml = ctx.orderOps('purchase', { id: 'p1', status: '已审核', paid: 0, items: [] });
  const poBefore = poHtml.split('<details class="ops-more">')[0];
  assert.equal((poBefore.match(/data-act=/g) || []).length, 2, 'purchase 已审核 should expose 查看 + 到货核销');
  assert.ok(poHtml.includes('data-act="purchaseReceive"'));
  assert.ok(poHtml.includes('data-act="inbound"'));
  assert.ok(poHtml.includes('data-act="unapprove"'));

  // Low-permission user loses privileged actions
  ctx.can = p => p === 'sales';
  ctx.isAdmin = () => false;
  const lowHtml = ctx.orderOps('sales', { id: 's2', status: '待发货', paid: 0, items: [] });
  assert.ok(!lowHtml.includes('data-act="ship"'));
  assert.ok(!lowHtml.includes('data-act="salesDirectPurchase"'));
});

test('UX-07: products and inv are included in mobile cardify list with data-list-key', () => {
  assert.match(html, /\['sales','purchase','salesReturn','purchaseReturn','fin','products','inv'\]\.includes\(key\)/);
  assert.ok(html.includes('data-list-key="${esc(key)}"'));
  assert.ok(html.includes('.ux-mobile-list[data-list-key="products"] td[data-col-key="items"]'));
  assert.ok(html.includes('.ux-mobile-list[data-list-key="inv"] td[data-col-key="items"]'));
});

test('UX-05: mobile toolbar drawer CSS & helper are present and wired', () => {
  assert.ok(html.includes('function uxEnhanceMobileToolbars('));
  assert.ok(html.includes("uxEnhanceMobileToolbars();"));
  assert.ok(html.includes('.mob-filter-drawer'));
  assert.ok(html.includes('清空筛选'));
  assert.ok(html.includes('.topbar{min-width:0;flex-wrap:nowrap;height:46px;min-height:46px'));
});

test('UX-06: orderModal places product table above 3 collapsed details folds while keeping all IDs mounted', () => {
  const s = html.indexOf('function orderModal(');
  const e = html.indexOf('\nfunction orderView(', s);
  assert.ok(s >= 0 && e > s, 'could not locate orderModal bounds');
  const om = html.slice(s, e);
  const itemTblPos = om.indexOf('id="oItemTbl"');
  const foldLogPos = om.indexOf('id="oFoldLogistics"');
  const foldPayPos = om.indexOf('id="oFoldPayTax"');
  const foldAdvPos = om.indexOf('id="oFoldAdv"');
  assert.ok(itemTblPos > 0 && foldLogPos > itemTblPos && foldPayPos > foldLogPos && foldAdvPos > foldPayPos,
    'product table must appear before all 3 optional folds');

  for (const id of [
    'oParty', 'oPartyIn', 'oDate', 'oItemTbl', 'oItems', 'oTotal',
    'oAddress', 'oAddrPaste', 'oAddrParse', 'oShippingFee', 'oFreightRate',
    'oBatchId', 'oSupBatch', 'oInvReq', 'oDeposit', 'oDepAcct', 'oTaxMode',
    'oHandler', 'oStoreId', 'oCustNo', 'oReason', 'oReasonNote', 'oRemark', 'poFlowMode', 'poFlowBox'
  ]) {
    assert.ok(om.includes(`id="${id}"`), `orderModal must keep #${id} permanently mounted`);
  }

  // uxOrderEnhance targets fold bodies and updates live summaries
  const uoeS = html.indexOf('function uxOrderEnhance(');
  const uoeE = html.indexOf('\nfunction uxOverlay(', uoeS);
  const uoe = html.slice(uoeS, uoeE);
  assert.ok(uoe.includes('#oFoldPayTaxBody'));
  assert.ok(uoe.includes('#oFoldLogisticsBody'));
  assert.ok(uoe.includes('#oFoldLogisticsSum'));
  assert.ok(uoe.includes('#oFoldPayTaxSum'));
  assert.ok(uoe.includes('#oFoldAdvSum'));
});
