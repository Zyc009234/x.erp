import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { start, root } from './helpers/open-api.mjs';

const HTML = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

test('P0 regression: no saleCurrency() typo, #oWideBtn targets #modal, modal responsive clamp & reset', () => {
  assert.ok(!/\bsaleCurrency\s*\(/.test(HTML), 'Found undefined saleCurrency() typo in src/index.html');
  assert.ok(!HTML.includes("$('#modalMask .modal')"), '#oWideBtn must not use non-existent #modalMask');
  assert.ok(HTML.includes("const modalEl = $('#modal');"));
  assert.ok(HTML.includes('.modal.xl{width:min(1120px,calc(100vw - 24px));max-width:calc(100vw - 24px)}'));
  assert.ok(HTML.includes("m.style.width = ''; m.style.height = '';"));
  assert.ok(HTML.includes('.quick-combo section{display:flex;flex-direction:column;min-height:0;max-height:100%;width:100%;'));
});

test('P0 regression: sales order prodHover & costWarningHtml execute cleanly on pick, price edit (below/equal/above cost), PHP currency, and editing existing sales order', () => {
  const s = HTML.indexOf('  const showSaleCost = kind === \'sales\' && canCost();');
  const e = HTML.indexOf('  if ($(\'#oWideBtn\')) {', s);
  assert.ok(s > 0 && e > s);
  const snippet = HTML.slice(s, e);

  const ctx = vm.createContext({
    kind: 'sales',
    db: { settings: { currency: { sales: 'CNY', cnyToPhp: 8 } } },
    canCost: () => true,
    salesCurrency: () => ctx.db.settings.currency?.sales || 'CNY',
    stockText: (p, q) => `${q}${p.unit}`,
    moneyPrice: (v, code = 'CNY') => `${code === 'PHP' ? '₱' : '¥'}${Number(v || 0).toFixed(2)}`,
    rateOf: (p, u) => (u === '箱' ? 10 : 1),
  });
  vm.runInContext(snippet + '\nthis._prodHover = prodHover; this._costWarningHtml = costWarningHtml;', ctx);

  const prod = { id: 'p1', name: '油量表', sku: 'YLB-01', spec: 'DN25', unit: '个', stock: 50, price: 30, cost: 20 };

  // 1) Selecting product on new sales order -> prodHover & costWarningHtml succeed with NO ReferenceError
  const hover = ctx._prodHover(prod);
  assert.ok(hover.includes('油量表'));
  assert.ok(hover.includes('¥30.00'));
  assert.ok(hover.includes('¥20.00'));

  // 2) Normal price (above cost)
  const okHtml = ctx._costWarningHtml(prod, { unit: '个', price: 30 });
  assert.ok(okHtml.includes('¥20.00'));
  assert.ok(!okHtml.includes('低于成本') && !okHtml.includes('平价出库'));

  // 3) Below cost warning
  const lowHtml = ctx._costWarningHtml(prod, { unit: '个', price: 15 });
  assert.ok(lowHtml.includes('低于成本'));

  // 4) Equal to cost warning (packaging unit 1箱=10个 -> cost 200)
  const eqHtml = ctx._costWarningHtml(prod, { unit: '箱', price: 200 });
  assert.ok(eqHtml.includes('平价出库'));

  // 5) Editing existing sales order under PHP sales currency (160 PHP / 8 = 20 CNY == cost)
  ctx.db.settings.currency.sales = 'PHP';
  const phpHover = ctx._prodHover(prod);
  assert.ok(phpHover.includes('₱30.00'));
  const phpEq = ctx._costWarningHtml(prod, { unit: '个', price: 160 });
  assert.ok(phpEq.includes('平价出库'));
  const phpLow = ctx._costWarningHtml(prod, { unit: '个', price: 100 });
  assert.ok(phpLow.includes('低于成本'));
});

test('P0 E2E: create and edit sales order via server API succeeds', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'parties'], orderApprove: { sales: false } });
  const d = (await h.ok('GET', '/api/data')).meta.businessDate;
  const prod = await h.ok('POST', '/api/products', { sku: 'YLB-01', name: '油量表', unit: '个', cost: 20, price: 35, stock: 50 });
  const cust = await h.ok('POST', '/api/customers', { name: '海通格（青岛）成套产业有限公司', address: '山东济南' });
  const created = await h.ok('POST', '/api/orders/sales', {
    partyId: cust.id, date: d, address: cust.address,
    items: [{ productId: prod.id, unit: '个', qty: 2, price: 35 }],
  });
  assert.equal(created.items.length, 1);
  const edited = await h.ok('PUT', `/api/orders/sales/${created.id}`, {
    partyId: cust.id, date: d, address: cust.address, version: created.version,
    items: [{ productId: prod.id, unit: '个', qty: 3, price: 32, lineId: created.items[0].lineId }],
  });
  assert.equal(edited.items[0].qty, 3);
  assert.equal(edited.items[0].price, 32);
});
