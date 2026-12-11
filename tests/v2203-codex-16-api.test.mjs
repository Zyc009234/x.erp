import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { setup, day, key } from './helpers/audit-v2182.mjs';
import { start } from './helpers/open-api.mjs';

const fx = createRequire(import.meta.url)('../src/currency.js');
const currency = { purchase: 'CNY', sales: 'PHP', cnyToPhp: 8 };
const sale = (h, c, p, extra = {}) => h.ok('POST', '/api/orders/sales', {
  partyId: c.id, date: day(), items: [{ productId: p.id, qty: 2, price: 100 }], ...extra,
});
const row = (p, extra = {}) => ({ doc: key(), date: day(), dir: 'in', sku: p.sku, qty: 2, price: 5, ...extra });
const importRows = (h, rows) => h.admin('POST', '/api/stockdocs/import', { rows });
const amount = (v, code, side) => v.lines.filter(l => l.subjectCode === code).reduce((n, l) => n + l[side + 'Cents'], 0);

test('01 checkout identity never bypasses sales approval for an ordinary operator, but still deduplicates retries', async t => {
  const h = await setup(t, false), p = await h.product(), c = await h.party();
  await h.ok('PUT', '/api/settings', { orderApprove: { sales: true, purchase: false } });
  const clerk = await h.user(['sales', 'parties.all', 'inv.view', 'inv.out', 'prod.view']);
  const body = { partyId: c.id, date: day(), checkoutId: key(), items: [{ productId: p.id, qty: 1, price: 10 }] };
  const o = await h.ok('POST', '/api/orders/sales', body, clerk.token);
  assert.equal(o.status, '待审核');
  assert.equal((await h.ok('POST', '/api/orders/sales', body, clerk.token)).id, o.id);
  assert.equal((await h.admin('POST', `/api/orders/sales/${o.id}/ship`, {}, clerk.token)).status, 400);
  assert.equal((await h.data()).products[0].stock, 30);
  await h.ok('POST', `/api/orders/sales/${o.id}/approve`, {});
  assert.equal((await h.ok('POST', `/api/orders/sales/${o.id}/ship`, {}, clerk.token)).status, '已发货');
  assert.equal((await h.data()).products[0].stock, 29);
});

test('02 ambiguous product names reject the whole import; unique SKU and barcode select the intended specification', async t => {
  const h = await setup(t, false), name = key();
  const a = await h.product({ name, sku: 'A-' + key(), spec: '100ml' });
  const b = await h.product({ name, sku: 'B-' + key(), spec: '500ml', barcode: '690' + Date.now() });
  const bad = await importRows(h, [row(a), row(a, { sku: '', name, dir: 'out' })]);
  assert.equal(bad.status, 400); assert.match(bad.data.error, /同名.*编码或条码/);
  assert.equal((await h.data()).stockDocs.length, 0);
  assert.equal((await importRows(h, [row(a, { dir: 'out' })])).status, 200);
  assert.equal((await importRows(h, [row(b, { sku: '', barcode: b.barcode, dir: 'out' })])).status, 200);
  for (const p of (await h.data()).products) assert.equal(p.stock, 28);
});

test('03 repeated imports survive restart without double stock posting; changed or voided source identities are refused', async t => {
  let h = await start(); t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products'], docApprove: { in: false, out: false } });
  const p = await h.ok('POST', '/api/products', { name: key(), sku: key(), unit: '个', stock: 10, cost: 5, price: 10 });
  const rows = [row(p)], first = await importRows(h, rows); assert.equal(first.status, 200);
  const dir = h.dir; await h.close(false); h = await start('server', { dir });
  const again = await importRows(h, rows); assert.equal(again.status, 200);
  assert.deepEqual(again.data.numbers, first.data.numbers);
  let d = (await h.ok('GET', '/api/data')).data;
  assert.equal(d.products[0].stock, 12); assert.equal(d.stockDocs.length, 1);
  assert.equal((await importRows(h, [{ ...rows[0], qty: 3 }])).status, 409);
  await h.ok('POST', `/api/stockdocs/${d.stockDocs[0].id}/void`, { reason: '来源更正' });
  assert.equal((await importRows(h, rows)).status, 409);
  assert.equal((await h.ok('GET', '/api/data')).data.products[0].stock, 10);
});

test('03 source identities also deduplicate sales/purchase imports, pending approvals and unnamed rows', async t => {
  const h = await setup(t, false), p = await h.product(), c = await h.party(), su = await h.party(true);
  await h.ok('PUT', '/api/settings', { orderApprove: { sales: true, purchase: true }, docApprove: { in: true, out: true } });
  for (const r of [row(p, { dir: 'sales', party: c.id }), row(p, { dir: 'purchase', party: su.id }), row(p), row(p, { doc: '' })]) {
    const first = await importRows(h, [r]), next = await importRows(h, [r]);
    assert.equal(first.status, 200, JSON.stringify(first)); assert.equal(next.status, 200);
    assert.deepEqual(next.data.numbers, first.data.numbers);
  }
  const d = await h.data(); assert.equal(d.sales.length, 1); assert.equal(d.purchases.length, 1);
  assert.equal(d.stockDocs.length, 2); assert.equal(d.products[0].stock, 30);
});

test('03 replay protection never grants an unrelated operator access to another customer order', async t => {
  const h = await setup(t, false), p = await h.product(), c = await h.party();
  const rows = [row(p, { dir: 'sales', party: c.id })]; assert.equal((await importRows(h, rows)).status, 200);
  const u = await h.user(['sales']);
  const replay = await h.admin('POST', '/api/stockdocs/import', { rows }, u.token);
  assert.equal(replay.status, 403); assert.equal((await h.data()).sales.length, 1);
});

test('04 PHP deposits retain currency; fallback and CNY base conversion cover existing missing-currency deposits', async t => {
  const h = await setup(t, false), p = await h.product(), c = await h.party();
  await h.ok('PUT', '/api/settings', { currency });
  const o = await sale(h, c, p, { deposit: 200 });
  const f = (await h.data()).finance.find(f => f.ref === o.no);
  assert.equal(f.currency, 'PHP'); assert.equal(f.amount, 200);
  assert.equal(fx.convert(f.amount, fx.finance({ currency }, f), 'CNY', { currency }), 25);
  assert.equal(fx.finance({ currency }, { category: '销售定金' }), 'PHP');
  assert.equal(fx.finance({ currency }, { category: '销售定金', currency: 'CNY' }), 'CNY');
});

test('05 deposit posts to advance receipts, partial shipments clear it once, and void/reissue reallocates without premature revenue', async t => {
  const h = await setup(t), p = await h.product(), c = await h.party();
  const o = await sale(h, c, p, { deposit: 150, taxMode: 'inclusive', items: [{ productId: p.id, qty: 2, price: 100, taxRate: 0 }] });
  assert.deepEqual((await h.generate()).errors, []);
  const deposit = (await h.vouchers()).find(v => v.sourceKey.startsWith('finance:'));
  assert.equal(amount(deposit, '2203', 'credit'), 15000); assert.equal(amount(deposit, '6001', 'credit'), 0);
  await h.post(deposit);
  const ship = () => h.ok('POST', `/api/orders/sales/${o.id}/ship`, { items: [{ line: 0, productId: p.id, unit: '个', qty: 1 }] });
  const first = await ship(); assert.deepEqual((await h.generate()).errors, []);
  let v = (await h.vouchers()).find(v => v.sourceKey === 'stockDocs:' + first.lastStockDocId && v.status === 'draft');
  assert.equal(amount(v, '2203', 'debit'), 10000); assert.equal(amount(v, '6001', 'credit'), 10000); await h.post(v);
  const second = await ship(); assert.deepEqual((await h.generate()).errors, []);
  v = (await h.vouchers()).find(v => v.sourceKey === 'stockDocs:' + second.lastStockDocId && v.status === 'draft');
  assert.equal(amount(v, '2203', 'debit'), 5000); await h.post(v);
  assert.equal((await h.generate()).created, 0);
  await h.ok('POST', `/api/stockdocs/${first.lastStockDocId}/void`, { reason: '重新发货' });
  assert.deepEqual((await h.generate()).errors, []);
  for (const draft of (await h.vouchers()).filter(v => v.status === 'draft')) await h.post(draft);
  const report = await h.ok('GET', `/api/accounting/books/${h.book.id}/report`);
  assert.equal(report.rows.find(x => x.subjectCode === '2203').balanceCents, -5000);
});

test('04/05 PHP deposit and its shipment allocation are converted to the CNY book exactly once', async t => {
  const h = await setup(t), p = await h.product(), c = await h.party();
  await h.ok('PUT', '/api/settings', { currency });
  const o = await sale(h, c, p, { deposit: 200, taxMode: 'inclusive', items: [{ productId: p.id, qty: 2, price: 100, taxRate: 0 }] });
  assert.deepEqual((await h.generate()).errors, []);
  const receipt = (await h.vouchers()).find(v => v.sourceKey.startsWith('finance:'));
  assert.equal(amount(receipt, '2203', 'credit'), 2500); assert.equal(amount(receipt, '1002', 'debit'), 2500);
  const shipped = await h.ok('POST', `/api/orders/sales/${o.id}/ship`, {});
  assert.deepEqual((await h.generate()).errors, []);
  const v = (await h.vouchers()).find(v => v.sourceKey === 'stockDocs:' + shipped.lastStockDocId && v.status === 'draft');
  assert.equal(amount(v, '2203', 'debit'), 2500); assert.equal(amount(v, '6001', 'credit'), 2500);
});

test('06 statement matching uses CNY equivalents and candidates; equal raw PHP amounts are rejected and rate changes require review', async t => {
  const h = await setup(t, false), p = await h.product(), c = await h.party();
  await h.ok('PUT', '/api/settings', { currency });
  const o = await sale(h, c, p); await h.ok('POST', `/api/orders/sales/${o.id}/pay`, { amount: 100 });
  const f = (await h.data()).finance[0];
  const statement = value => h.write('/api/bank-statements', { account: f.account, rows: [{ externalId: key(), date: day(), type: 'income', amount: value }] });
  const wrong = await statement(100);
  assert.equal((await h.admin('POST', `/api/bank-statements/${wrong.id}/match`, { version: wrong.version, rowId: wrong.rows[0].id, financeIds: [f.id], idempotencyKey: key() })).status, 400);
  let s = await statement(12.5);
  let view = await h.ok('GET', '/api/bank-statements/' + s.id);
  assert.equal(view.currency, 'CNY'); assert.equal(view.rows[0].candidates[0].id, f.id);
  assert.equal(view.rows[0].availableFlows[0].currency, 'PHP'); assert.equal(view.rows[0].availableFlows[0].baseAmount, 12.5);
  s = await h.write(`/api/bank-statements/${s.id}/match`, { version: s.version, rowId: s.rows[0].id, financeIds: [f.id] });
  assert.equal(s.rows[0].status, '已勾对');
  await h.ok('PUT', '/api/settings', { currency: { ...currency, cnyToPhp: 10 } });
  view = await h.ok('GET', '/api/bank-statements/' + s.id); assert.match(view.rows[0].status, /待复核/);
  assert.equal((await h.admin('POST', '/api/bank-statements', { currency: 'PHP', account: f.account, rows: [{ externalId: key(), date: day(), type: 'income', amount: 100 }], idempotencyKey: key() })).status, 400);
});

test('07 deposit edit/delete keeps received and deposit consistent with later receipts and removes the finance record', async t => {
  const h = await setup(t, false), p = await h.product(), c = await h.party();
  const o = await sale(h, c, p, { deposit: 50 }), f = (await h.data()).finance[0];
  await h.ok('POST', `/api/orders/sales/${o.id}/pay`, { amount: 30 });
  let edited = await h.ok('PUT', `/api/orders/sales/${o.id}/pays/${f.id}`, { amount: 40, date: day(), account: f.account });
  assert.equal(edited.deposit, 40); assert.equal(edited.received, 70);
  edited = await h.ok('DELETE', `/api/orders/sales/${o.id}/pays/${f.id}`);
  assert.equal(edited.deposit, 0); assert.equal(edited.received, 30);
  assert.equal((await h.data()).finance.some(x => x.id === f.id), false);
});

test('08 credit exposure subtracts new deposits without weakening unpaid order checks or admin override', async t => {
  const h = await setup(t, false), p = await h.product(), c = await h.ok('POST', '/api/customers', { name: key(), creditLimit: 100 });
  const paid = await sale(h, c, p, { deposit: 200 }); assert.equal(paid.received, 200);
  assert.equal((await h.admin('POST', '/api/orders/sales', { partyId: c.id, date: day(), deposit: 99, items: [{ productId: p.id, qty: 2, price: 100 }] })).status, 409);
  const partial = await sale(h, c, p, { deposit: 100 }); assert.equal(partial.received, 100);
});

test('09/10 customer-as-supplier retains terms, supports purchase import and merged supplier payment', async t => {
  const h = await setup(t, false), p = await h.product(), c = await h.ok('POST', '/api/customers', { name: key(), paymentDays: 30 });
  const a = await h.ok('POST', '/api/orders/purchase', { partyId: c.id, date: day(), items: [{ productId: p.id, qty: 1, price: 5 }] });
  assert.equal(a.paymentDays, 30); assert.notEqual(a.dueDate, day());
  const imported = await importRows(h, [row(p, { dir: 'purchase', party: c.id })]); assert.equal(imported.status, 200);
  const orders = (await h.data()).purchases; assert.equal(orders.length, 2); assert.ok(orders.every(o => o.paymentDays === 30));
  const r = await h.ok('POST', '/api/party-payments/batch', { partyType: 'supplier', partyId: c.id, orderIds: orders.map(o => o.id), amount: 15, date: day() });
  assert.equal(r.amount, 15); assert.ok((await h.data()).purchases.every(o => o.paid > 0));
});

test('11 stock/order import uses the same decimal/unit validation as manual entry and rolls back invalid precision', async t => {
  const h = await setup(t, false), p = await h.product({ dec: true, unit: 'kg', units: [{ name: '袋', rate: 2 }] }), c = await h.party();
  assert.equal((await importRows(h, [row(p, { qty: 0.5, unit: '袋' })])).status, 200);
  assert.equal((await h.data()).products[0].stock, 31);
  assert.equal((await importRows(h, [row(p, { qty: 0.12345 })])).status, 400);
  assert.equal((await importRows(h, [row(p, { qty: 0.5, dir: 'sales', party: c.id })])).status, 200);
  const integer = await h.product(); assert.equal((await importRows(h, [row(integer, { qty: 0.5 })])).status, 400);
});
