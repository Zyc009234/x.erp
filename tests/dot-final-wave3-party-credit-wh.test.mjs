import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

test('Dot W3 — 3/4 B01 + N01: paid formal order rejects customer switch (409)', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', { modules: ['dashboard', 'inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'] });
    const c1 = await h.ok('POST', '/api/customers', { name: '客户甲' });
    const c2 = await h.ok('POST', '/api/customers', { name: '客户乙' });
    const p = await h.ok('POST', '/api/products', { name: '商品A', unit: '个', cost: 10, price: 50, stock: 100 });
    const so = await h.ok('POST', '/api/orders/sales', {
      partyId: c1.id, date: '2026-12-26', deposit: 5,
      items: [{ productId: p.id, unit: '个', qty: 1, price: 50 }],
    });
    const sw = await h.admin('PUT', `/api/orders/sales/${so.id}`, {
      partyId: c2.id, date: '2026-12-26', deposit: 5,
      items: [{ productId: p.id, unit: '个', qty: 1, price: 50 }],
    });
    assert.equal(sw.status, 409, 'paid formal order must reject party switch');
  } finally {
    await h.close();
  }
});

test('Dot W3 — 3/4 B02 + N02: credit override requires explicit target party binding; same-amount customer switch re-checks exposure', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', { modules: ['dashboard', 'inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'] });
    const cBig = await h.ok('POST', '/api/customers', { name: '高额度甲', creditLimit: 1000 });
    const cLow = await h.ok('POST', '/api/customers', { name: '低额度乙', creditLimit: 10 });
    const p = await h.ok('POST', '/api/products', { name: '商品B', unit: '个', cost: 10, price: 50, stock: 100 });

    // Omitted creditOverrideForParty -> 409
    const rOmit = await h.admin('POST', '/api/orders/sales', {
      partyId: cLow.id, date: '2026-12-26', creditOverrideReason: '甲专用理由',
      items: [{ productId: p.id, unit: '个', qty: 1, price: 50 }],
    });
    assert.equal(rOmit.status, 409);
    assert.equal(rOmit.data.code, 'CREDIT_OVERRIDE_REQUIRED');

    // Empty creditOverrideForParty -> 409
    const rEmpty = await h.admin('POST', '/api/orders/sales', {
      partyId: cLow.id, date: '2026-12-26', creditOverrideReason: '空绑定理由', creditOverrideForParty: '',
      items: [{ productId: p.id, unit: '个', qty: 1, price: 50 }],
    });
    assert.equal(rEmpty.status, 409);

    // Explicit matching party -> 200
    const rOk = await h.ok('POST', '/api/orders/sales', {
      partyId: cLow.id, date: '2026-12-26', creditOverrideReason: '特批乙', creditOverrideForParty: cLow.id,
      items: [{ productId: p.id, unit: '个', qty: 1, price: 50 }],
    });
    assert.equal(rOk.creditOverrideForParty, cLow.id);

    // Same-amount formal order switched from high-credit to low-credit without override -> 409 (3/4 N02)
    const soBig = await h.ok('POST', '/api/orders/sales', {
      partyId: cBig.id, date: '2026-12-26',
      items: [{ productId: p.id, unit: '个', qty: 1, price: 50 }],
    });
    const rSwitch = await h.admin('PUT', `/api/orders/sales/${soBig.id}`, {
      partyId: cLow.id, date: '2026-12-26',
      items: [{ productId: p.id, unit: '个', qty: 1, price: 50 }],
    });
    assert.equal(rSwitch.status, 409, 'same-amount switch to low-credit customer must require override');
  } finally {
    await h.close();
  }
});

test('Dot W3 — 3/4 N03: downgraded buyer does NOT receive historical purchase draft prices from GET /api/order-drafts', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', { modules: ['dashboard', 'inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'] });
    const role = await h.ok('POST', '/api/roles', { name: '采购含成本', perms: ['purchase', 'inv.cost', 'prod.view', 'parties'] });
    const u = await h.ok('POST', '/api/users', { username: 'buyer_w3', name: '采购员', password: 'Password123!', roleId: role.id });
    const tok1 = (await h.ok('POST', '/api/login', { username: 'buyer_w3', password: 'Password123!' })).token;
    const req = async (m, pth, b, tok) => {
      const r = await fetch(h.base + pth, { method: m, headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + tok }, body: b === undefined ? undefined : JSON.stringify(b) });
      return { status: r.status, data: await r.json().catch(() => ({})) };
    };
    const dr = await req('POST', '/api/order-drafts', {
      id: 'dr-w3-1', kind: 'purchase', title: '保密草稿',
      payload: { landedCost: 88, items: [{ productId: 'p1', qty: 2, price: 123.45, freight: 12 }] },
    }, tok1);
    assert.equal(dr.status, 200);

    // Downgrade role: remove inv.cost
    await h.ok('PUT', `/api/roles/${role.id}`, { name: '采购不含成本', perms: ['purchase', 'prod.view', 'parties'] });
    const tok2 = (await h.ok('POST', '/api/login', { username: 'buyer_w3', password: 'Password123!' })).token;
    const got = await req('GET', '/api/order-drafts', undefined, tok2);
    assert.equal(got.status, 200);
    const mine = got.data.find(x => x.id === 'dr-w3-1');
    assert.ok(mine && mine._priceMasked === true);
    assert.equal(mine.payload.landedCost, undefined);
    assert.equal(mine.payload.items[0].price, undefined);
    assert.equal(mine.payload.items[0].freight, undefined);
    assert.ok(u.id);
  } finally {
    await h.close();
  }
});

test('Dot W3 — 3/4 B03/N04, I04, I06, G01, G06 UI guards in index.html', () => {
  assert.ok(html.includes('const whScopeLabel = (wh, whKind) =>'), 'whScopeLabel helper must exist');
  assert.ok(html.includes('const r = stockSummary(from, to, wh, whKind).find(x => x.p.id === pid);'), 'ledger must pass whKind to stockSummary');
  assert.ok(html.includes('schemaVersion:2,partyId:val(\'oParty\')'), 'uxOrderPayload must emit schemaVersion:2');
  assert.ok(html.includes('历史草稿缺少部分字段'), 'legacy draft missing fields must display warning');
  assert.ok(html.includes("if ($('#oFreightRate')?.value !== ''"), 'fold summary must include shippingTaxRate');
  assert.ok(html.includes("CREDIT_OVERRIDE_REQUIRED"), 'onOrderErr must auto-open credit override fold');
  assert.ok(html.includes("{t:'未结金额',cls:'num',r:o=>(o._priceMasked"), 'masked 未结金额 must show 无权限 instead of ¥0.00');
});
