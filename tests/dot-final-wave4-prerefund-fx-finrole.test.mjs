import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

test('Dot W4 — 4/4 B01: pre-refund DELETE requires full confirmation snapshot (409 when missing or stale, 200 when matching)', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', { modules: ['dashboard', 'inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'] });
    const c = await h.ok('POST', '/api/customers', { name: '预退客户' });
    const p = await h.ok('POST', '/api/products', { name: '预退商品', unit: '个', cost: 10, price: 50, stock: 100 });
    const so = await h.ok('POST', '/api/orders/sales', { partyId: c.id, date: '2026-12-26', items: [{ productId: p.id, unit: '个', qty: 1, price: 50 }] });
    await h.ok('POST', `/api/orders/sales/${so.id}/ship`, { wh: (await h.ok('GET', '/api/data')).data.warehouses[0].id });
    const sr = await h.ok('POST', '/api/orders/salesReturn', { partyId: c.id, date: '2026-12-26', srcId: so.id, items: [{ productId: p.id, unit: '个', qty: 1, price: 50 }] });
    const acct = (await h.ok('GET', '/api/data')).data.accounts[0];
    const paid = await h.ok('POST', `/api/orders/salesReturn/${sr.id}/pay`, { amount: 10, account: acct.id, date: '2026-12-26' });
    const fid = paid.lastFinanceId;

    // 1) Missing snapshot WITHOUT mode -> MUST return 409 because sr is an unposted pre-refunded return!
    const rNoSnap = await h.admin('DELETE', `/api/orders/salesReturn/${sr.id}/pays/${fid}`, {});
    assert.equal(rNoSnap.status, 409, 'missing snapshot on pre-refund return must be rejected');

    // 2) Partial snapshot with mode:'preRefund' -> MUST return 409
    const rPartial = await h.admin('DELETE', `/api/orders/salesReturn/${sr.id}/pays/${fid}`, { mode: 'preRefund', expectedAmount: 10 });
    assert.equal(rPartial.status, 409, 'partial snapshot must be rejected');

    // 3) Full matching snapshot -> 200
    const finRec = (await h.ok('GET', '/api/data')).data.finance.find(f => f.id === fid);
    const rOk = await h.admin('DELETE', `/api/orders/salesReturn/${sr.id}/pays/${fid}`, {
      mode: 'preRefund',
      expectedOrderStatus: sr.status,
      expectedVersion: finRec.version || 0,
      expectedAmount: finRec.amount,
      expectedAccount: finRec.account,
      expectedCurrency: finRec.currency || 'CNY',
      removeKey: 'dot-w4-rem-001',
    });
    assert.equal(rOk.status, 200);
    assert.equal(rOk.data.refunded, 0);

    // 4) Idempotent replay with same removeKey -> 200
    const rReplay = await h.admin('DELETE', `/api/orders/salesReturn/${sr.id}/pays/${fid}`, {
      mode: 'preRefund',
      expectedOrderStatus: sr.status,
      expectedVersion: finRec.version || 0,
      expectedAmount: finRec.amount,
      expectedAccount: finRec.account,
      expectedCurrency: finRec.currency || 'CNY',
      removeKey: 'dot-w4-rem-001',
    });
    assert.equal(rReplay.status, 200);
  } finally {
    await h.close();
  }
});

test('Dot W4 — 4/4 B04: pageFinance money() respects explicit currency arg (no shadowing)', () => {
  const fnIdx = html.indexOf('function pageFinance() {');
  const slice = html.slice(fnIdx, fnIdx + 260);
  assert.ok(slice.includes('const _gMoney = typeof _rootMoney === \'function\' ? _rootMoney : globalThis.money;'), 'must preserve global 2-arg money without TDZ');
  assert.ok(slice.includes('const money = (v, cur) => (cur ? _gMoney(v, cur) : _finTabMoney(v));'), 'local money must pass explicit cur to global formatter');

  // Functional check simulating real browser top-level const (globalThis.money is undefined, _rootMoney is defined)
  const ctx = vm.createContext({
    ui: { finTab: 'inv' },
    currencyMoney: () => v => `¥${Number(v).toFixed(2)}`,
    _rootMoney: (v, cur) => `${cur === 'PHP' ? '₱' : '¥'}${Number(v).toFixed(2)}`,
    globalThis: {},
  });
  vm.runInContext(`${slice.split('\n').slice(1, 4).join('\n')}; res=[money(100,'CNY'), money(80,'PHP'), money(50)];`, ctx);
  assert.deepEqual(Array.from(ctx.res), ['¥100.00', '₱80.00', '¥50.00']);
});

test('Dot W4 — 4/4 N01: masked purchase order trusts server invoiceSummary and finance role sees pay pane', () => {
  assert.ok(html.includes("const invList = canFin && !o._priceMasked && Array.isArray(db.invoices) ? db.invoices : null;"), 'orderInvoiceMeta must trust server invoiceSummary when _priceMasked');
  assert.ok(html.includes("const canViewPays = !priceMasked || can('finance');"), 'orderView must allow finance role to view pay pane even when purchase cost is masked');
});
