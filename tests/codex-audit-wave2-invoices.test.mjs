import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start } from './helpers/open-api.mjs';

const root = path.resolve(import.meta.dirname, '..');
const html = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

test('Wave 2 API: 1/4 B02 idempotencyKey prevents duplicate blank invoice; 1/4 B04 appendVersion conflict returns 409; 1/4 G03 rejects creating voided invoice; 4/4 B04 stores currency', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', { modules: ['dashboard', 'inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'] });
    const cust = await h.ok('POST', '/api/customers', { name: 'W2客户' });
    const prod = await h.ok('POST', '/api/products', { name: 'W2商品', unit: '个', cost: 20, price: 50 });
    const s1 = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-20', items: [{ productId: prod.id, unit: prod.unit, qty: 1, price: 50 }] });
    const s2 = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-20', items: [{ productId: prod.id, unit: prod.unit, qty: 1, price: 50 }] });
    const s3 = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-20', items: [{ productId: prod.id, unit: prod.unit, qty: 1, price: 50 }] });

    // 1/4 G03: cannot directly create 已作废 invoice
    const voidCreate = await h.admin('POST', '/api/invoices', { dir: 'out', partyId: cust.id, partyName: cust.name, amount: 15, status: '已作废' });
    assert.equal(voidCreate.status, 400);

    // 1/4 B02: duplicate submit with same idempotencyKey returns exact same invoice
    const r1 = await h.ok('POST', '/api/invoices', { dir: 'out', partyId: cust.id, partyName: cust.name, orderKind: 'sales', orderId: s1.id, amount: 50, taxRate: 13, status: '待开具', idempotencyKey: 'idem-double-click-1' });
    const r2 = await h.ok('POST', '/api/invoices', { dir: 'out', partyId: cust.id, partyName: cust.name, orderKind: 'sales', orderId: s1.id, amount: 50, taxRate: 13, status: '待开具', idempotencyKey: 'idem-double-click-1' });
    assert.equal(r1.id, r2.id);

    // 1/4 B04: appendToExisting enforces appendInvoiceId & appendVersion
    const issued = await h.ok('POST', '/api/invoices', { dir: 'out', partyId: cust.id, partyName: cust.name, orderKind: 'sales', orderId: s2.id, amount: 40, taxRate: 13, invNo: 'FP-B04-001', status: '已开具' });
    const bumped = await h.ok('PUT', `/api/invoices/${issued.id}`, { ...issued, amount: 45 });
    assert.equal(bumped.version, issued.version + 1);
    const staleAppend = await h.admin('POST', '/api/invoices', { dir: 'out', partyId: cust.id, partyName: cust.name, orderKind: 'sales', orderId: s3.id, amount: 40, taxRate: 13, invNo: 'FP-B04-001', status: '已开具', appendToExisting: true, appendInvoiceId: issued.id, appendVersion: issued.version });
    assert.equal(staleAppend.status, 409);
    assert.equal(staleAppend.data.code, 'INVOICE_DUPLICATE_SAME_PARTY');
    const okAppend = await h.ok('POST', '/api/invoices', { dir: 'out', partyId: cust.id, partyName: cust.name, orderKind: 'sales', orderId: s3.id, amount: 45, taxRate: 13, invNo: 'FP-B04-001', status: '已开具', appendToExisting: true, appendInvoiceId: issued.id, appendVersion: bumped.version });
    assert.equal(okAppend.appended, true);
    assert.equal(okAppend.orderLinks.length, 2);

    // 4/4 B04: pending response includes draftedPendingAmount & currency
    const pend = await h.ok('GET', '/api/invoices/pending');
    const pS1 = pend.items.find(i => i.orderId === s1.id);
    assert.ok(pS1 && pS1.currency === 'CNY');
    assert.ok(pS1.draftedPendingAmount > 0, 'should report drafted pending amount separately');
  } finally {
    await h.close();
  }
});

test('Wave 2 UI guards: 1/4 B03/B05/I01/I02/I03/G02/G03 & 4/4 B04/I04/I05/I07/G04', () => {
  assert.ok(html.includes('function invCurrencyOf(inv)'));
  assert.ok(html.includes('电子普通发票'));
  assert.ok(html.includes('电子专用发票'));
  assert.ok(html.includes('const _ivModalToken = Symbol'));
  assert.ok(html.includes('appendInvoiceId: ex.id, appendVersion: ex.version || 0'));
  assert.ok(html.includes('idempotencyKey: _invIdemKey'));
  assert.ok(html.includes('const invListKey =') || html.includes("const listKey = subTab === 'in' ? 'invlist_in' : 'invlist_out'"));
  assert.ok(html.includes("if (key === 'invlist_out' || key === 'invlist_in') ? 'invlist' : key") || html.includes("(key === 'invlist_out' || key === 'invlist_in') ? 'invlist' : key"));
  assert.ok(html.includes('id="invPendingRetry"'));
  assert.ok(html.includes('已生效税额合计（不含待开）'));
  assert.ok(html.includes('续办待开票'));
  assert.ok(html.includes('已有附件（'));
});
