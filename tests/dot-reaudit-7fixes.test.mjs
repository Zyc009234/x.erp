import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

test('Dot re-audit 1/4 B03: exact per-order cent-capped invoice allocation (149.99 -> 50/50/49.99; zero-rem rejects +0.01)', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', { modules: ['dashboard', 'inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'] });
    const c = await h.ok('POST', '/api/customers', { name: '分摊客户' });
    const p = await h.ok('POST', '/api/products', { name: '分摊商品', sku: 'ALLOC-1', unit: '个', cost: 10, price: 50, stock: 200 });
    const o1 = await h.ok('POST', '/api/orders/sales', { partyId: c.id, date: '2026-12-26', items: [{ productId: p.id, qty: 1, price: 50 }] });
    const o2 = await h.ok('POST', '/api/orders/sales', { partyId: c.id, date: '2026-12-26', items: [{ productId: p.id, qty: 1, price: 50 }] });
    const o3 = await h.ok('POST', '/api/orders/sales', { partyId: c.id, date: '2026-12-26', items: [{ productId: p.id, qty: 1, price: 50 }] });

    const inv = await h.ok('POST', '/api/invoices', {
      dir: 'out', date: '2026-12-26', status: '已开具', invNo: 'FP-ALLOC-14999',
      partyId: c.id, partyName: c.name, amount: 149.99, taxRate: 13,
      orderLinks: [
        { orderKind: 'sales', orderId: o1.id },
        { orderKind: 'sales', orderId: o2.id },
        { orderKind: 'sales', orderId: o3.id },
      ],
    });
    const allocs = inv.orderLinks.map(l => l.allocatedAmount);
    assert.deepEqual(allocs, [50, 50, 49.99], `expected [50, 50, 49.99], got ${JSON.stringify(allocs)}`);
    assert.equal(Number(allocs.reduce((s, x) => s + x, 0).toFixed(2)), 149.99);
    for (const a of allocs) assert.ok(a <= 50, `per-order allocation ${a} must not exceed 50`);

    // Already fully invoiced 10.00 order MUST reject extra 0.01 (HTTP 400)
    const o10 = await h.ok('POST', '/api/orders/sales', { partyId: c.id, date: '2026-12-26', items: [{ productId: p.id, qty: 1, price: 10 }] });
    await h.ok('POST', '/api/invoices', {
      dir: 'out', date: '2026-12-26', status: '已开具', invNo: 'FP-ALLOC-10',
      partyId: c.id, partyName: c.name, amount: 10, taxRate: 13,
      orderKind: 'sales', orderId: o10.id,
    });
    const overRes = await h.admin('POST', '/api/invoices', {
      dir: 'out', date: '2026-12-26', status: '已开具', invNo: 'FP-ALLOC-10-EXTRA',
      partyId: c.id, partyName: c.name, amount: 0.01, taxRate: 13,
      orderKind: 'sales', orderId: o10.id,
    });
    assert.equal(overRes.status, 400, 'extra 0.01 on fully invoiced order must be rejected 400');

    // Remaining 0.01 on o3 succeeds; extra 0.01 fails 400
    await h.ok('POST', '/api/invoices', {
      dir: 'out', date: '2026-12-26', status: '已开具', invNo: 'FP-ALLOC-REM01',
      partyId: c.id, partyName: c.name, amount: 0.01, taxRate: 13,
      orderKind: 'sales', orderId: o3.id,
    });
    const over3 = await h.admin('POST', '/api/invoices', {
      dir: 'out', date: '2026-12-26', status: '已开具', invNo: 'FP-ALLOC-REM02',
      partyId: c.id, partyName: c.name, amount: 0.01, taxRate: 13,
      orderKind: 'sales', orderId: o3.id,
    });
    assert.equal(over3.status, 400, 'fourth 0.01 on exhausted order must be rejected 400');
  } finally {
    await h.close();
  }
});

test('Dot re-audit 2/4 B01: late native scan callback after logout/account-switch/cancel never opens globalSearch or fills input', () => {
  const start = html.indexOf('let _sessionSeq = 0, _scanReqSeq = 0');
  const end = html.indexOf('function showLogin(');
  assert.ok(start > 0 && end > start);
  const helperCode = html.slice(start, end);

  const cbStart = html.indexOf('window.__xerpScanResult = (code, reqId) => {');
  const cbEnd = html.indexOf('// 返回键：先关弹窗', cbStart);
  assert.ok(cbStart > 0 && cbEnd > cbStart);
  const cbCode = html.slice(cbStart, cbEnd);

  let cancelCalls = 0, scanCalls = 0, searchCalls = [];
  const store = { token: 'tok-admin' };
  const ctx = {
    window: {},
    NATIVE: { scan: () => { scanCalls++; }, cancelScan: () => { cancelCalls++; } },
    LS: { get: k => store[k] || '' },
    _curSessionCo: () => 'co1',
    ME: { id: 'u1', name: 'Admin' },
    pendingComboScan: null,
    lastInput: null,
    PAGES: {},
    visiblePage: () => false,
    db: { sales: [], purchases: [], salesReturns: [], purchaseReturns: [], products: [] },
    findProduct: () => null,
    parseAgriQr: () => null,
    can: () => false,
    globalSearch: q => searchCalls.push(q),
    document: { getElementById: () => null, querySelectorAll: () => [] },
    ui: {},
    lists: {},
    uxNoticeHistory: [],
    lastDataText: 'x',
    lastDataHash: 'h',
    $: () => null,
  };
  vm.createContext(ctx);
  vm.runInContext(`${helperCode}\n${cbCode}`, ctx);

  // Admin initiates scan
  const req1 = ctx._beginNativeScan();
  assert.equal(scanCalls, 1);

  // Admin logs out / switches to restricted user -> cancels pending scan
  ctx.clearCrossUserUiState();
  assert.equal(cancelCalls, 1);
  store.token = 'tok-limited';
  ctx.ME = { id: 'u2', name: 'Limited' };

  // Delayed callback from admin's scan arrives -> MUST be ignored!
  ctx.window.__xerpScanResult('SO-SECRET-999', req1.id);
  ctx.window.__xerpScanResult('SO-SECRET-999');
  assert.deepEqual(searchCalls, [], 'late scan callback must NEVER open globalSearch');

  // New user initiates valid scan -> works once, duplicate callback ignored
  const req2 = ctx._beginNativeScan();
  ctx.window.__xerpScanResult('VALID-SCAN-001', req2.id);
  assert.deepEqual(searchCalls, ['VALID-SCAN-001']);
  ctx.window.__xerpScanResult('DUPLICATE-CALLBACK', req2.id);
  assert.deepEqual(searchCalls, ['VALID-SCAN-001'], 'single-use scan token must ignore replay');

  // Mismatched reqId ignored even within same session
  ctx._beginNativeScan();
  ctx.window.__xerpScanResult('WRONG-ID-SCAN', 99999);
  assert.deepEqual(searchCalls, ['VALID-SCAN-001']);
});

test('Dot re-audit 4/4 B04: invModal formats PHP currency consistently across net, tax, order opts, chips & dup dialogs', () => {
  assert.ok(html.includes('id="ivCurrency"'), 'invModal must include explicit currency select');
  assert.ok(html.includes('id="ivAmtLbl"'), 'invModal amount label must update with resolved currency');
  assert.ok(html.includes("const ordCur = typeof invOrdCurrency === 'function' ? invOrdCurrency(r.k, r.o)"), 'orderOptsFor must format each order with its own currency');
  assert.ok(html.includes("$('#ivNet').textContent = money(net, cur); $('#ivTax').textContent = money(tax, cur);"), 'calc must use resolved original currency');
  assert.ok(html.includes('money(sumOrd, cur)'), 'order chips total must use resolved original currency');
  assert.ok(html.includes('不同币种的订单不能合并关联同一张发票'), 'mixed-currency link must be rejected in invModal');
  assert.ok(html.includes("const exCur = ex.currency || 'CNY';"), 'duplicate dialog must use existing invoice currency without falling back to body.currency');
  assert.ok(html.includes('money(ex.amount, exCur)'), 'duplicate dialog amount must be formatted with exCur');
  assert.ok(html.includes('发票币种不一致，无法追加'), 'cross-currency duplicate must block append with clear message');
});

test('Dot re-audit 2/4 I05 + 4/4 I08: warehouse-only user can inbound/ship within allowed warehouse (200, masked) and cannot edit/cross-store (403)', async () => {
  const h = await start();
  const req = async (m, pth, b, tok) => {
    const r = await fetch(h.base + pth, {
      method: m,
      headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) },
      body: b === undefined ? undefined : JSON.stringify(b),
    });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };
  try {
    await h.ok('PUT', '/api/settings', { modules: ['dashboard', 'inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'] });
    const wh1 = (await h.ok('GET', '/api/data')).data.warehouses[0]?.id || 'main';
    const wh2 = (await h.ok('POST', '/api/warehouses', { name: '二号门店仓' })).id;
    const c = await h.ok('POST', '/api/customers', { name: '仓管发客户' });
    const s = await h.ok('POST', '/api/suppliers', { name: '仓管收供应商' });
    const p = await h.ok('POST', '/api/products', { name: '仓管测试品', sku: 'WH-ACT-1', unit: '个', cost: 25, price: 80, stock: 50, whStocks: { [wh1]: 50 } });

    const role = await h.ok('POST', '/api/roles', { name: '纯仓管', perms: ['inv.view', 'inv.in', 'inv.out'] });
    const u = await h.ok('POST', '/api/users', { username: 'wh_only_u', name: '仓管小李', password: 'password123', roleId: role.id });
    await h.ok('PUT', '/api/settings/store-scopes', { users: { [u.id]: [wh1] }, roles: {} });
    const tok = (await h.ok('POST', '/api/login', { username: 'wh_only_u', password: 'password123' })).token;

    // Create PO & SO in allowed wh1, plus cross-store PO & SO in wh2
    const po1 = await h.ok('POST', '/api/orders/purchase', { partyId: s.id, date: '2026-12-26', storeId: wh1, wh: wh1, items: [{ productId: p.id, qty: 10, price: 25 }] });
    await h.ok('POST', `/api/orders/purchase/${po1.id}/approve`, {});
    const so1 = await h.ok('POST', '/api/orders/sales', { partyId: c.id, date: '2026-12-26', storeId: wh1, wh: wh1, items: [{ productId: p.id, qty: 6, price: 80 }] });

    const po2 = await h.ok('POST', '/api/orders/purchase', { partyId: s.id, date: '2026-12-26', storeId: wh2, wh: wh2, items: [{ productId: p.id, qty: 5, price: 25 }] });
    await h.ok('POST', `/api/orders/purchase/${po2.id}/approve`, {});
    const so2 = await h.ok('POST', '/api/orders/sales', { partyId: c.id, date: '2026-12-26', storeId: wh2, wh: wh2, items: [{ productId: p.id, qty: 3, price: 80 }] });

    // Partial inbound PO1 in wh1 -> 200, prices masked
    const rInPart = await req('POST', `/api/orders/purchase/${po1.id}/inbound`, { wh: wh1, items: [{ line: 0, productId: p.id, unit: '个', qty: 4 }] }, tok);
    assert.equal(rInPart.status, 200, `wh partial inbound failed: ${JSON.stringify(rInPart.data)}`);
    assert.equal(rInPart.data._priceMasked, true);
    assert.equal(rInPart.data.items[0].price, undefined);

    // Remaining inbound PO1 -> 200
    const rInRest = await req('POST', `/api/orders/purchase/${po1.id}/inbound`, { wh: wh1, items: [{ line: 0, productId: p.id, unit: '个', qty: 6 }] }, tok);
    assert.equal(rInRest.status, 200);
    assert.equal(rInRest.data.status, '已入库');

    // Partial ship SO1 from wh1 -> 200, prices masked
    const rShipPart = await req('POST', `/api/orders/sales/${so1.id}/ship`, { wh: wh1, items: [{ line: 0, productId: p.id, unit: '个', qty: 2 }] }, tok);
    assert.equal(rShipPart.status, 200, `wh partial ship failed: ${JSON.stringify(rShipPart.data)}`);
    assert.equal(rShipPart.data._priceMasked, true);
    assert.equal(rShipPart.data.items[0].price, undefined);

    // Remaining ship SO1 -> 200
    const rShipRest = await req('POST', `/api/orders/sales/${so1.id}/ship`, { wh: wh1, items: [{ line: 0, productId: p.id, unit: '个', qty: 4 }] }, tok);
    assert.equal(rShipRest.status, 200);
    assert.equal(rShipRest.data.status, '已发货');

    // Cross-store PO2/SO2 -> 403
    assert.equal((await req('POST', `/api/orders/purchase/${po2.id}/inbound`, { wh: wh2, items: [{ line: 0, productId: p.id, unit: '个', qty: 5 }] }, tok)).status, 403);
    assert.equal((await req('POST', `/api/orders/sales/${so2.id}/ship`, { wh: wh2, items: [{ line: 0, productId: p.id, unit: '个', qty: 3 }] }, tok)).status, 403);

    // Unauthorized non-fulfillment actions -> 403
    assert.equal((await req('POST', `/api/orders/purchase/${po1.id}/unapprove`, {}, tok)).status, 403);
    assert.equal((await req('POST', `/api/orders/sales/${so1.id}/pay`, { amount: 10 }, tok)).status, 403);
    assert.equal((await req('POST', `/api/orders/sales/${so1.id}/complete`, {}, tok)).status, 403);
    assert.equal((await req('PUT', `/api/orders/sales/${so1.id}`, { items: [] }, tok)).status, 403);
  } finally {
    await h.close();
  }
});

test('Dot re-audit 1/4 G05 + 3/4 G05: landscape single-row toolbar & 44x44px touch target rules', () => {
  assert.match(html, /\.ux-draft-bar #uxDraftRetryBtn\{min-width:44px;min-height:44px;/);
  const lsIdx = html.indexOf('@media screen and (max-height:460px) and (orientation:landscape)');
  const lsBlock = html.slice(lsIdx, html.indexOf('/* ================= end landscape overrides', lsIdx));
  assert.match(lsBlock, /\.page-head:not\(:has\(\.btn\)\)\{display:none\}/);
  assert.match(lsBlock, /\.toolbar\{[^}]*flex-wrap:nowrap!important;overflow-x:auto/);
  assert.match(lsBlock, /\.ux-order-tools \.btn\{min-height:44px;min-width:44px;/);
  assert.match(lsBlock, /\.tabs \.tab\{min-height:44px;min-width:44px;/);
  assert.match(lsBlock, /\.tbl\.list-tbl \.tbtn,\.tbl\.list-tbl \.ops-more>summary\.tbtn\{min-height:44px;min-width:44px;/);
  assert.match(lsBlock, /--mob-tabbar-h:44px/);
});
