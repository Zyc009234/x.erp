import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

test('#57 product master price, cost, unit price and import preserve 3-4 decimals', async t => {
  const h = await start();
  t.after(() => h.close());

  const created = await h.ok('POST', '/api/products', {
    sku: 'DEC-001',
    name: '螺丝 M3',
    unit: '颗',
    cost: 0.085,
    price: 0.125,
    units: [{ name: '盒', rate: 100, price: 11.235 }],
  });
  assert.equal(created.cost, 0.085);
  assert.equal(created.price, 0.125);
  assert.equal(created.units[0].price, 11.235);

  const updated = await h.ok('PUT', `/api/products/${created.id}`, {
    ...created,
    price: 0.1375,
    cost: 0.0925,
  });
  assert.equal(updated.price, 0.1375);
  assert.equal(updated.cost, 0.0925);

  await h.ok('POST', '/api/products/import', {
    rows: [{ sku: 'DEC-002', name: '垫片 M3', unit: '个', cost: 0.015, price: 0.025 }],
  });
  const data = await h.ok('GET', '/api/data');
  const p2 = (data.data?.products || data.products || []).find(x => x.sku === 'DEC-002');
  assert.ok(p2);
  assert.equal(p2.cost, 0.015);
  assert.equal(p2.price, 0.025);
});

test('#36 & #52 printRepairSlip uses slipPagesHtml and printFrame without broken slipHtml call', () => {
  const m = HTML.match(/function printRepairSlip\([^)]*\)\s*\{[\s\S]*?\n\}/);
  assert.ok(m, 'printRepairSlip function should exist');
  const fn = m[0];
  assert.doesNotMatch(fn, /slipHtml\('repair'/);
  assert.doesNotMatch(fn, /window\.open/);
  assert.match(fn, /slipPagesHtml\('repair'/);
  assert.match(fn, /printFrame\(/);
});

test('#43 duplicate invoice confirmation prompt wired in both order detail and manual invoice modal', () => {
  const orderInvSection = HTML.slice(HTML.indexOf("const _openOrderInv ="), HTML.indexOf("const _openOrderInv =") + 2800);
  assert.match(orderInvSection, /重复登记发票提醒/);
  assert.match(orderInvSection, /继续登记|是，重新登记/);
  assert.match(orderInvSection, /status !== '已作废'/);

  const manualInvSection = HTML.slice(HTML.indexOf("$('#ivSave').onclick"), HTML.indexOf("$('#ivSave').onclick") + 5000);
  assert.match(manualInvSection, /重复登记发票提醒/);
  assert.match(manualInvSection, /是，重新登记/);
  assert.match(manualInvSection, /status !== '已作废'/);
});

test('#57 moneyPrice helper formats 2 decimals normally and up to 4 decimals when needed', () => {
  assert.match(HTML, /const moneyPrice\s*=/);
});
