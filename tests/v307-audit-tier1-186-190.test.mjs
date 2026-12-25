import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { start } from './helpers/open-api.mjs';
import { installCurrencyUI } from './helpers/currency-ui.mjs';

const worktreeRoot = new URL('../', import.meta.url);
const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
const cloudServerSrc = fs.readFileSync(new URL('../cloud/server.js', import.meta.url), 'utf8');
const cloudTunnelSrc = fs.readFileSync(new URL('../cloud/tunnel.js', import.meta.url), 'utf8');
const day = () => new Date().toLocaleDateString('en-CA');
const uid = () => crypto.randomUUID();
const extract = (a, b) => {
  const i = html.indexOf(a), j = html.indexOf(b, i);
  assert.ok(i >= 0 && j > i, `missing marker: ${a}`);
  return html.slice(i, j);
};

test('#186 P1-01: disable currency guard, return/refund currency inheritance after disable, cross-currency offset & partyPaymentApply blocked', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'bom', 'sales', 'purchase', 'parties', 'finance'], docApprove: { in: false, out: false } });
  await h.ok('PUT', '/api/settings', { currency: { purchase: 'CNY', sales: 'PHP', rate: 8, cnyToPhp: 8 } });

  const cust = await h.ok('POST', '/api/customers', { name: 'PHP客户' });
  const p = await h.ok('POST', '/api/products', { name: '双币商品A', unit: '个', stock: 10, cost: 20, price: 200 });
  const so = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: day(), items: [{ productId: p.id, qty: 2, price: 200 }] });
  assert.equal(so.currency, 'PHP');
  await h.ok('POST', `/api/orders/sales/${so.id}/ship`, { wh: 'w1' });

  // Unsettled PHP order must block bare currency disable with 409
  const blocked = await h.admin('PUT', '/api/settings', { currency: null });
  assert.equal(blocked.status, 409, 'unsettled foreign order must block bare currency disable');
  assert.match(blocked.data?.error || '', /未结清/);

  // Explicit confirm allows disabling while preserving historicalRates
  await h.ok('PUT', '/api/settings', { currency: null, confirmDisableForeignCurrency: true });
  const stAfter = (await h.ok('GET', '/api/data')).settings;
  assert.equal(stAfter.currency, undefined);
  assert.equal(stAfter.historicalRates?.PHP, 8, 'historicalRates.PHP must be preserved');

  // Return created AFTER disabling currency must still inherit PHP + exchangeRate from source sale
  const ret = await h.ok('POST', '/api/orders/salesReturn', { partyId: cust.id, srcId: so.id, date: day(), items: [{ productId: p.id, srcLine: 0, qty: 1, price: 200 }] });
  assert.equal(ret.currency, 'PHP');
  assert.equal(ret.exchangeRate, 8);
  await h.ok('POST', `/api/orders/salesReturn/${ret.id}/post`, { wh: 'w1', note: '关外币后退货入库' });

  // Refund created AFTER disabling currency must still record PHP + exchangeRate
  const refRes = await h.ok('POST', `/api/orders/salesReturn/${ret.id}/pay`, { amount: 100, payKey: uid() });
  const finRec = (await h.ok('GET', '/api/data')).data.finance.find(f => f.id === refRes.lastFinanceId);
  assert.equal(finRec.currency, 'PHP');
  assert.equal(finRec.exchangeRate, 8);

  // CNY partyPayment created while currency is off cannot be applied to PHP sales order (409)
  const ppCny = await h.ok('POST', '/api/party-payments', { partyType: 'customer', partyId: cust.id, amount: 100, date: day() });
  assert.equal(ppCny.currency, 'CNY');
  const applyRes = await h.admin('POST', `/api/party-payments/${ppCny.id}/apply`, { orderId: so.id, amount: 50 });
  assert.equal(applyRes.status, 409, 'CNY partyPayment must not apply to PHP order');
  assert.match(applyRes.data?.error || '', /币种/);

  // New CNY sales order + PHP historical order in statementData must be split into separate currency buckets
  const soCny = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: day(), items: [{ productId: p.id, qty: 1, price: 50 }] });
  assert.notEqual(soCny.currency, 'PHP');
  const snap = (await h.ok('GET', '/api/data')).data;
  const ctx = vm.createContext({
    db: { ...snap, settings: stAfter },
    ui: {},
    ORD: {
      sales: { db: 'sales', partyKey: 'customerId', doc: '销售单', payWord: '收款' },
      salesReturn: { db: 'salesReturns', partyKey: 'customerId', doc: '销售退货单', payWord: '退款' },
      purchase: { db: 'purchases', partyKey: 'supplierId', doc: '采购单', payWord: '付款' },
      purchaseReturn: { db: 'purchaseReturns', partyKey: 'supplierId', doc: '采购退货单', payWord: '退款' },
    },
    sum: (a, f) => a.reduce((s, x) => s + (f(x) || 0), 0),
    orderTotal: o => (o.items || []).reduce((s, i) => s + i.qty * i.price - (i.lineDiscount || 0), 0) - (o.discount || 0),
    prodOf: id => snap.products.find(x => x.id === id) || {},
    lineQty: i => i.qty,
    linePrice: i => i.price,
    lineUnit: (i, p) => i.unit || p.unit || '',
    saleItem: i => i,
    normPartyName: o => o.party || '',
    can: () => true,
    acctName: () => '现金',
    ppAllocs: p => p.appliedOrders || [],
  });
  installCurrencyUI(ctx);
  vm.runInContext(extract('function statementIdentity(', 'function buildFilteredStatement('), ctx);
  const stRes = vm.runInContext(`statementData('PHP客户', '${day()}', '${day()}', 'sale', 'order', 'all')`, ctx);
  assert.equal(stRes.acc.length, 2, 'must produce separate CNY and PHP buckets');
  const curs = stRes.acc.map(a => a.currency).sort();
  assert.deepEqual([...curs], ['CNY', 'PHP']);
  const cnyAcc = stRes.acc.find(a => a.currency === 'CNY');
  const phpAcc = stRes.acc.find(a => a.currency === 'PHP');
  assert.equal(cnyAcc.close, -50, 'CNY bucket: 50 CNY order - 100 unapplied CNY receipt = -50');
  assert.equal(phpAcc.close, 300, 'PHP bucket: 400 sale - 200 return + 100 refund = 300');
});

test('#187 P1-02: return post validates activeWh, assertWhAllowed, and preserves shared warehouse storeId', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'bom', 'sales', 'purchase', 'parties', 'finance'], docApprove: { in: false, out: false } });
  const w2 = await h.ok('POST', '/api/warehouses', { name: '二号仓' });
  const wOff = await h.ok('POST', '/api/warehouses', { name: '停用仓' });
  const wShared = await h.ok('POST', '/api/warehouses', { name: '共享总仓', shared: true });
  await h.ok('PUT', `/api/warehouses/${wOff.id}`, { name: '停用仓', archived: true });

  const cust = await h.ok('POST', '/api/customers', { name: '门店客户' });
  const sup = await h.ok('POST', '/api/suppliers', { name: '门店供应商' });
  const p = await h.ok('POST', '/api/products', { name: '退货校验商品', unit: '个', stock: 0, cost: 10, price: 20 });
  await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', date: day(), wh: wShared.id, items: [{ productId: p.id, qty: 10, price: 10 }] });

  const role1 = await h.ok('POST', '/api/roles', {
    name: '一号店员',
    perms: ['sales', 'purchase', 'parties.all', 'reports.all', 'inv.view', 'inv.in', 'inv.out', 'inv.approve'],
  });
  const u1 = await h.ok('POST', '/api/users', { username: 'store1ret', password: 'Password123!', name: '一号店员', roleId: role1.id });
  await h.ok('PUT', '/api/settings/store-scopes', { roles: { [role1.id]: ['w1'] }, users: { [u1.id]: ['w1'] } });
  const tk1 = (await h.admin('POST', '/api/login', { username: 'store1ret', password: 'Password123!' }, null)).data.token;

  const so = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, storeId: 'w1', date: day(), items: [{ productId: p.id, qty: 3, price: 20 }] });
  await h.ok('POST', `/api/orders/sales/${so.id}/ship`, { wh: wShared.id });
  const sRet = await h.ok('POST', '/api/orders/salesReturn', { partyId: cust.id, storeId: 'w1', srcId: so.id, date: day(), items: [{ productId: p.id, srcLine: 0, qty: 1, price: 20 }] });

  // Disabled warehouse rejected
  const offRes = await h.admin('POST', `/api/orders/salesReturn/${sRet.id}/post`, { wh: wOff.id, note: '尝试入停用仓' }, tk1);
  assert.equal(offRes.status, 400, 'disabled warehouse must be rejected on salesReturn post');

  // Unauthorized warehouse rejected (403)
  const unauthRes = await h.admin('POST', `/api/orders/salesReturn/${sRet.id}/post`, { wh: w2.id, note: '尝试入他店仓' }, tk1);
  assert.equal(unauthRes.status, 403, 'unauthorized warehouse must be rejected on salesReturn post');

  // Shared warehouse succeeds and keeps storeId = w1
  const okRet = await h.admin('POST', `/api/orders/salesReturn/${sRet.id}/post`, { wh: wShared.id, note: '共享仓退货入库' }, tk1);
  assert.equal(okRet.status, 200, JSON.stringify(okRet.data));
  const retDoc = (await h.ok('GET', '/api/data')).data.stockDocs.find(d => d.id === okRet.data.stockDocId);
  assert.equal(retDoc.wh, wShared.id);
  assert.equal(retDoc.storeId, 'w1', 'shared warehouse return stockDoc must preserve business storeId w1');

  // purchaseReturn also validates warehouse permission & disabled status
  const po = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, storeId: 'w1', date: day(), items: [{ productId: p.id, qty: 2, price: 10 }] });
  await h.ok('POST', `/api/orders/purchase/${po.id}/approve`, {});
  await h.ok('POST', `/api/orders/purchase/${po.id}/inbound`, { wh: wShared.id });
  const pRet = await h.ok('POST', '/api/orders/purchaseReturn', { partyId: sup.id, storeId: 'w1', srcId: po.id, date: day(), items: [{ productId: p.id, srcLine: 0, qty: 1, price: 10 }] });
  assert.equal((await h.admin('POST', `/api/orders/purchaseReturn/${pRet.id}/post`, { wh: wOff.id, note: '停用仓' }, tk1)).status, 400);
  assert.equal((await h.admin('POST', `/api/orders/purchaseReturn/${pRet.id}/post`, { wh: w2.id, note: '无权限仓' }, tk1)).status, 403);
  const okPRet = await h.admin('POST', `/api/orders/purchaseReturn/${pRet.id}/post`, { wh: wShared.id, note: '共享仓采退' }, tk1);
  assert.equal(okPRet.status, 200);
  const pRetDoc = (await h.ok('GET', '/api/data')).data.stockDocs.find(d => d.srcOrderId === pRet.id);
  assert.equal(pRetDoc.storeId, 'w1');
});

test('#188 P1-03: fixed bundle salesReturn reverses historical shipment components & costs, blocks unlinked or mismatched multi-BOM', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'bom', 'sales', 'purchase', 'parties', 'finance'], docApprove: { in: false, out: false } });

  const cust = await h.ok('POST', '/api/customers', { name: '套餐客户' });
  const compA = await h.ok('POST', '/api/products', { name: '子件A', unit: '个', stock: 0, cost: 10, price: 20 });
  const compB = await h.ok('POST', '/api/products', { name: '子件B', unit: '个', stock: 0, cost: 20, price: 40 });
  const compC = await h.ok('POST', '/api/products', { name: '子件C', unit: '个', stock: 0, cost: 30, price: 60 });
  await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', date: day(), wh: 'w1', items: [
    { productId: compA.id, qty: 20, price: 10 },
    { productId: compB.id, qty: 20, price: 20 },
    { productId: compC.id, qty: 20, price: 30 },
  ] });

  const bundle = await h.ok('POST', '/api/products', {
    name: '历史固定套餐',
    unit: '套',
    stock: 0,
    cost: 0,
    price: 100,
    isBundle: true,
  });
  await h.ok('PUT', `/api/products/${bundle.id}/bom`, {
    lines: [{ productId: compA.id, qty: 2 }, { productId: compB.id, qty: 1 }],
  });

  // Ship 2 bundles with BOM v1 (A×2 @ 10, B×1 @ 20)
  const so = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: day(), items: [{ productId: bundle.id, qty: 2, price: 100 }] });
  await h.ok('POST', `/api/orders/sales/${so.id}/ship`, { wh: 'w1' });

  // Mutate bundle BOM to v2 (A×5, C×3) and raise current costs (A->50, B->80)
  await h.ok('PUT', `/api/products/${bundle.id}/bom`, {
    lines: [{ productId: compA.id, qty: 5 }, { productId: compC.id, qty: 3 }],
  });
  await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', date: day(), wh: 'w1', items: [
    { productId: compA.id, qty: 10, price: 50 },
    { productId: compB.id, qty: 10, price: 80 },
  ] });

  // Unlinked bundle return must be blocked (409)
  const unlinkedRet = await h.ok('POST', '/api/orders/salesReturn', { partyId: cust.id, date: day(), items: [{ productId: bundle.id, qty: 1, price: 100 }] });
  const unlinkedPost = await h.admin('POST', `/api/orders/salesReturn/${unlinkedRet.id}/post`, { wh: 'w1', note: '无原单尝试' });
  assert.equal(unlinkedPost.status, 409, 'unlinked bundle return must be blocked');
  assert.match(unlinkedPost.data?.error || '', /原销售单/);

  // Linked bundle return (qty=1) MUST reverse v1 (A×2 @ 10, B×1 @ 20) — NOT C, NOT v2 qty, NOT new costs
  const before = (await h.ok('GET', '/api/data')).data.products;
  const aBefore = before.find(x => x.id === compA.id).stock;
  const bBefore = before.find(x => x.id === compB.id).stock;
  const cBefore = before.find(x => x.id === compC.id).stock;

  const ret = await h.ok('POST', '/api/orders/salesReturn', { partyId: cust.id, srcId: so.id, date: day(), items: [{ productId: bundle.id, srcLine: 0, qty: 1, price: 100 }] });
  const posted = await h.ok('POST', `/api/orders/salesReturn/${ret.id}/post`, { wh: 'w1', note: '按历史出库冲回' });
  const snap = (await h.ok('GET', '/api/data')).data;
  const retDoc = snap.stockDocs.find(d => d.id === posted.stockDocId);
  assert.equal(retDoc.items.length, 2, 'must reverse exactly 2 historical components (A, B)');
  const itemA = retDoc.items.find(x => x.productId === compA.id);
  const itemB = retDoc.items.find(x => x.productId === compB.id);
  assert.equal(itemA.qty, 2, 'A qty must be 2 (v1), not 5 (v2)');
  assert.equal(itemA.price, 10, 'A cost must be historical 10, not current cost');
  assert.equal(itemB.qty, 1, 'B qty must be 1 (v1)');
  assert.equal(itemB.price, 20, 'B cost must be historical 20, not current cost');
  assert.equal(snap.products.find(x => x.id === compA.id).stock, aBefore + 2);
  assert.equal(snap.products.find(x => x.id === compB.id).stock, bBefore + 1);
  assert.equal(snap.products.find(x => x.id === compC.id).stock, cBefore, 'C must not be touched');
  assert.equal(posted.items[0].cost, 40, 'bundle return unit cost = 2*10 + 1*20 = 40');

  // Multi-shipment with divergent BOM ratios must block (409)
  const so2 = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: day(), items: [{ productId: bundle.id, qty: 2, price: 100 }] });
  await h.ok('POST', `/api/orders/sales/${so2.id}/ship`, { wh: 'w1', items: [{ productId: bundle.id, sourceLine: 0, qty: 1 }] });
  await h.ok('PUT', `/api/products/${bundle.id}/bom`, {
    lines: [{ productId: compA.id, qty: 1 }, { productId: compB.id, qty: 1 }],
  });
  await h.ok('POST', `/api/orders/sales/${so2.id}/ship`, { wh: 'w1', items: [{ productId: bundle.id, sourceLine: 0, qty: 1 }] });
  const ret2 = await h.ok('POST', '/api/orders/salesReturn', { partyId: cust.id, srcId: so2.id, date: day(), items: [{ productId: bundle.id, srcLine: 0, qty: 1, price: 100 }] });
  const mismatch = await h.admin('POST', `/api/orders/salesReturn/${ret2.id}/post`, { wh: 'w1', note: '多批BOM不一致' });
  assert.equal(mismatch.status, 409, 'divergent multi-BOM shipment must be blocked');
  assert.match(mismatch.data?.error || '', /多批不同子件构成/);
});

test('#189 P2-09: 58mm/80mm thermal receipts use order currency symbol instead of hardcoded ¥', () => {
  const c = vm.createContext({
    db: { settings: { company: '测试商行', currency: { purchase: 'CNY', sales: 'PHP', rate: 8, cnyToPhp: 8 } } },
    sum: (a, f) => a.reduce((s, x) => s + (f(x) || 0), 0),
    esc: v => String(v ?? ''),
    ORD: { sales: { paidKey: 'received' } },
    SLIP_KINDS: { sales: { name: '销售单', meta: ['no'] } },
    SLIP_META: { no: '单号' },
    isReceiptPaper: p => p === 'pos58' || p === 'pos80',
    hasFeat: () => true,
    fmtPrice: n => Number(n).toFixed(2),
    receiptBarcodeSvg: () => '<svg></svg>',
    slipData: (_, o) => ({ items: o.items, meta: { no: o.no }, discount: o.discount || 0, shippingFee: o.shippingFee || 0, remark: '' }),
    slipTpl: () => ({ meta: { no: true }, cols: [], receiptBarcode: false }),
  });
  installCurrencyUI(c);
  vm.runInContext(extract('function slipRender(', '\nfunction orderPrint('), c);
  const phpOrder = { no: 'SO-PHP', currency: 'PHP', received: 500, offset: 100, discount: 50, shippingFee: 20, items: [{ p: { name: '芒果干', spec: '袋' }, qty: 2, unit: '袋', price: 500, amount: 1000 }] };
  for (const paper of ['pos58', 'pos80']) {
    const out = c.slipRender('sales', phpOrder, { showMoney: true, paper });
    assert.ok(out.includes('₱1,000.00'), `${paper} must render ₱1,000.00`);
    assert.ok(out.includes('-₱50.00'), `${paper} must render discount with ₱`);
    assert.ok(out.includes('₱20.00'), `${paper} must render shippingFee with ₱`);
    assert.ok(out.includes('₱970.00'), `${paper} must render payable with ₱`);
    assert.ok(out.includes('₱400.00'), `${paper} must render paid with ₱`);
    assert.ok(out.includes('₱100.00'), `${paper} must render offset with ₱`);
    assert.ok(!out.includes('¥'), `${paper} PHP receipt must not contain hardcoded ¥`);
  }
  const cnyOrder = { ...phpOrder, no: 'SO-CNY', currency: 'CNY' };
  const cnyOut = c.slipRender('sales', cnyOrder, { showMoney: true, paper: 'pos80' });
  assert.ok(cnyOut.includes('¥1,000.00'), 'CNY receipt must keep ¥');
  assert.ok(!cnyOut.includes('₱'), 'CNY receipt must not contain ₱');
});

test('#190 P2-10: cloud/server.js thresholds align with cloud/tunnel.js (140MiB frame, 100MiB backup body, 180s timeout)', () => {
  assert.match(cloudTunnelSrc, /140\s*\*\s*1024\s*\*\s*1024/);
  assert.match(cloudServerSrc, /big\s*>\s*140n\s*\*\s*1024n\s*\*\s*1024n/, 'cloud/server.js WS single frame limit must be 140MiB');
  assert.doesNotMatch(cloudServerSrc, /big\s*>\s*30n\s*\*\s*1024n\s*\*\s*1024n/);
  assert.match(cloudServerSrc, /isBackupRoute=\/\^\\\/api\\\/\(cloud\|backup\|restore\|local-backups\)/, 'backup route regex must exist');
  assert.match(cloudServerSrc, /post&&\/\^\\\/api\\\/\(cloud\|backup\|restore\|local-backups\)\/\.test\(route\)\?100:/, 'backup POST body limit must be 100MiB');
  assert.match(cloudServerSrc, /isBackupRoute\s*\?\s*180000\s*:\s*30000/, 'backup proxy timeout must be 180000ms and normal routes 30000ms');
  assert.match(cloudServerSrc, /item\.timeoutMs\|\|30000/, 'streaming chunk timeout must honor item.timeoutMs');
});
