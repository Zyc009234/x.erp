import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start } from './helpers/open-api.mjs';

const root = path.resolve(import.meta.dirname, '..');
const html = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

test('Wave 1 API: 1/4 B01 sales-only pending invoice never leaks purchases; 4/4 B01 atomic preRefund; 4/4 B02/B03 masking & pay auth; 3/4 B02 creditOverrideForParty', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', { modules: ['dashboard', 'inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'] });
    const data0 = await h.ok('GET', '/api/data');
    const dd = data0.data || data0;
    const sup = await h.ok('POST', '/api/suppliers', { name: 'W1供应商' });
    const prod = await h.ok('POST', '/api/products', { name: 'W1商品', unit: '个', cost: 25, price: 50 });
    const acct = dd.accounts[0];
    const wh = dd.warehouses[0];

    const po = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-20', wh: wh.id, items: [{ productId: prod.id, unit: prod.unit, qty: 2, price: 25 }] });
    await h.ok('POST', `/api/orders/purchase/${po.id}/approve`, {});
    const pret = await h.ok('POST', '/api/orders/purchaseReturn', { partyId: sup.id, date: '2026-12-20', wh: wh.id, items: [{ productId: prod.id, unit: prod.unit, qty: 1, price: 50 }] });
    const payRes = await h.ok('POST', `/api/orders/purchaseReturn/${pret.id}/pay`, { amount: 10, account: acct.id, date: '2026-12-20' });
    const fid = payRes.lastFinanceId;
    assert.ok(fid);

    // 1/4 B01: sales-only user calling /api/invoices/pending must NOT see any purchase orders
    const rSales = await h.ok('POST', '/api/roles', { name: '仅销售', perms: ['sales'] });
    await h.ok('POST', '/api/users', { username: 'salesonly', name: '销售员', password: 'Password1!', roleId: rSales.id });
    const salesTok = (await h.admin('POST', '/api/login', { username: 'salesonly', password: 'Password1!' })).data.token;
    const pendSales = await h.admin('GET', '/api/invoices/pending', undefined, salesTok);
    assert.equal(pendSales.status, 200);
    assert.equal((pendSales.data.items || []).filter(i => i.orderKind === 'purchase').length, 0, 'sales-only must not see purchase pending invoices');

    // 4/4 B02/B03: purchase-only user without inv.cost & finance gets _priceMasked, zero finance rows for POs, and 403 deleting refund
    const rPo = await h.ok('POST', '/api/roles', { name: '仅采购无成本', perms: ['purchase'] });
    await h.ok('POST', '/api/users', { username: 'poonly', name: '采购员', password: 'Password1!', roleId: rPo.id });
    const poTok = (await h.admin('POST', '/api/login', { username: 'poonly', password: 'Password1!' })).data.token;
    const poData0 = (await h.admin('GET', '/api/data', undefined, poTok)).data;
    const poData = poData0.data || poData0;
    const maskedPo = poData.purchases.find(x => x.id === po.id);
    assert.equal(maskedPo._priceMasked, true);
    assert.equal(poData.finance.filter(f => f.ref === pret.no).length, 0, 'purchase-only without cost/finance must not receive refund finance rows');
    const del403 = await h.admin('DELETE', `/api/orders/purchaseReturn/${pret.id}/pays/${fid}`, { mode: 'preRefund', expectedAmount: 10 }, poTok);
    assert.equal(del403.status, 403);

    // 4/4 B01: stale expectedAmount / expectedVersion returns 409; valid atomic delete succeeds idempotently
    const staleAmt = await h.admin('DELETE', `/api/orders/purchaseReturn/${pret.id}/pays/${fid}`, { mode: 'preRefund', expectedAmount: 35, expectedOrderStatus: '待出库' });
    assert.equal(staleAmt.status, 409);
    await h.ok('PUT', `/api/orders/purchaseReturn/${pret.id}/pays/${fid}`, { amount: 20, date: '2026-12-20', account: acct.id });
    const staleVer = await h.admin('DELETE', `/api/orders/purchaseReturn/${pret.id}/pays/${fid}`, { mode: 'preRefund', expectedAmount: 10, expectedVersion: 0, expectedOrderStatus: '待出库' });
    assert.equal(staleVer.status, 409);
    const rmKey = 'rm-key-123';
    const okDel = await h.admin('DELETE', `/api/orders/purchaseReturn/${pret.id}/pays/${fid}`, { mode: 'preRefund', expectedAmount: 20, expectedVersion: 1, expectedOrderStatus: '待出库', expectedAccount: acct.id, expectedCurrency: 'CNY', removeKey: rmKey });
    assert.equal(okDel.status, 200);
    const idemDel = await h.admin('DELETE', `/api/orders/purchaseReturn/${pret.id}/pays/${fid}`, { mode: 'preRefund', expectedAmount: 20, expectedVersion: 1, expectedOrderStatus: '待出库', expectedAccount: acct.id, expectedCurrency: 'CNY', removeKey: rmKey });
    assert.equal(idemDel.status, 200);

    // 3/4 B02: creditOverrideForParty mismatch returns 409
    const c1 = await h.ok('POST', '/api/customers', { name: '甲客', creditLimit: 10 });
    const c2 = await h.ok('POST', '/api/customers', { name: '乙客', creditLimit: 10 });
    const mismatch = await h.admin('POST', '/api/orders/sales', { partyId: c2.id, date: '2026-12-20', creditOverrideReason: '给甲客的理由', creditOverrideForParty: c1.id, items: [{ productId: prod.id, unit: prod.unit, qty: 1, price: 50 }] });
    assert.equal(mismatch.status, 409);
  } finally {
    await h.close();
  }
});

test('Wave 1 UI guards: 2/4 B01 clearCrossUserUiState, 4/4 I01 preRefund banner, 3/4 I03 bubble, 3/4 I04 draft fields, 3/4 I05 isCopy flow', () => {
  assert.ok(html.includes('function clearCrossUserUiState()'));
  assert.ok(html.includes("ms.value = ''"));
  assert.ok(html.includes('id="ovPreRefTopAlert"'));
  assert.ok(html.includes("new Event('change', { bubbles: true })"));
  assert.ok(html.includes("invoiceReq:val('oInvReq')"));
  assert.ok(html.includes("batchId:val('oBatchId')"));
  assert.ok(html.includes("supplierBatch:val('oSupBatch')"));
  assert.ok(html.includes('isCopy:true'));
  assert.ok(html.includes('无权查看结算'));
});
