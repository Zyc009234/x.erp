import { test } from 'node:test';
import assert from 'node:assert/strict';
import { start } from './helpers/open-api.mjs';

test('#202 quotation online share, expiry 410, revoke 404, zero cost leakage, and downstream contract/project/purchase', async t => {
  const srv = await start();
  t.after(srv.close);
  await srv.ok('PUT', '/api/settings', {
    company: '华东贸易',
    modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'contracts', 'projects'],
  });

  const cust = await srv.ok('POST', '/api/customers', { name: '保定客户' });
  const sup = await srv.ok('POST', '/api/suppliers', { name: '河北供应商' });
  const prod = await srv.ok('POST', '/api/products', { name: '伺服电机', sku: 'SM-202', unit: '台', price: 1000, cost: 432.15 });

  // Create quote
  const q = await srv.ok('POST', '/api/quotations', {
    partyId: cust.id, date: '2026-12-27', validUntil: '2099-12-31',
    remark: '含税报价', discount: 100, shippingFee: 50,
    items: [{ productId: prod.id, unit: '台', qty: 2, price: 1000, note: '标准款' }],
  });
  assert.equal(q.status, '草稿');

  // Enable online share
  const sh = await srv.ok('POST', `/api/quotations/${q.id}/share`, { action: 'enable', expiresAt: '2099-12-31' });
  assert.ok(sh.shareToken && sh.shareToken.length >= 32);

  // Public JSON & HTML check: zero cost/margin/internal leakage
  const pubJsonRes = await fetch(`${srv.base}/q/default/${sh.shareToken}?format=json`);
  assert.equal(pubJsonRes.status, 200);
  const pubJson = await pubJsonRes.json();
  assert.equal(pubJson.totalAmount, 1950);
  assert.equal(pubJson.items[0].unitPrice, 1000);
  const rawPubStr = JSON.stringify(pubJson);
  assert.ok(!rawPubStr.includes('432.15'), 'cost must not leak');
  assert.ok(!rawPubStr.includes('creatorId'));
  assert.ok(!rawPubStr.includes('customerId'));

  const pubHtmlRes = await fetch(`${srv.base}/q/default/${sh.shareToken}`);
  assert.equal(pubHtmlRes.status, 200);
  assert.match(pubHtmlRes.headers.get('content-security-policy') || '', /default-src 'none'/);
  const pubHtml = await pubHtmlRes.text();
  assert.match(pubHtml, /华东贸易/);
  assert.match(pubHtml, /伺服电机/);
  assert.ok(!pubHtml.includes('432.15'));

  // Wrong company prefix in standalone mode returns 404 (no fallback)
  const badCo = await fetch(`${srv.base}/q/otherco/${sh.shareToken}?format=json`);
  assert.equal(badCo.status, 404);

  // Expired quote returns 410
  await srv.ok('POST', `/api/quotations/${q.id}/share`, { action: 'enable', expiresAt: '2020-01-01' });
  const expRes = await fetch(`${srv.base}/q/default/${sh.shareToken}?format=json`);
  assert.equal(expRes.status, 410);
  // Re-enable valid expiry
  await srv.ok('POST', `/api/quotations/${q.id}/share`, { action: 'enable', expiresAt: '2099-12-31' });

  // Quote -> Contract succeeds; Confirmation rejects quotation with 409
  const ct = await srv.ok('POST', '/api/contracts/from-documents', { links: [{ kind: 'quotation', id: q.id }], idempotencyKey: 'qt-ct-test-001' });
  assert.equal(ct.amount, 1950);
  const confFail = await srv.admin('POST', `/api/contracts/${ct.id}/confirmations`, { version: ct.version, links: [{ kind: 'quotation', id: q.id }], idempotencyKey: 'qt-conf-test-001' });
  assert.equal(confFail.status, 409);

  // Quote -> Project + propagation on convert
  const prjRes = await srv.ok('POST', `/api/quotations/${q.id}/to-project`, { name: '保定伺服项目' });
  assert.equal(prjRes.project.name, '保定伺服项目');
  const qAfterProj = prjRes.quotation;
  assert.equal(qAfterProj.projectId, prjRes.project.id);

  // Quote -> Purchase Request
  const pr = await srv.ok('POST', `/api/quotations/${q.id}/to-purchase-request`, { purpose: '报价备货' });
  assert.equal(pr.srcQuoteId, q.id);
  assert.equal(pr.items[0].qty, 2);

  // Quote -> Purchase Seed -> PO traceability
  const seed = await srv.ok('GET', `/api/quotations/${q.id}/purchase-seed`);
  assert.equal(seed.srcQuoteId, q.id);
  assert.equal(seed.items[0].price, 432.15);
  const po = await srv.ok('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-27', srcQuoteId: q.id,
    items: seed.items.map(i => ({ productId: i.productId, unit: i.unit, qty: i.qty, price: i.price })),
  });
  assert.equal(po.srcQuoteId, q.id);
  assert.equal(po.projectId, prjRes.project.id);

  // Convert accepted quote to sales order propagates projectId
  const qLatest = (await srv.ok('GET', '/api/data')).data.quotations.find(x => x.id === q.id);
  const qAcc = await srv.ok('POST', `/api/quotations/${q.id}/actions/accept`, { version: qLatest.version, confirmation: '微信确认' });
  const sale = await srv.ok('POST', `/api/quotations/${q.id}/actions/convert`, { version: qAcc.version });
  assert.equal(sale.projectId, prjRes.project.id);

  // Revoke share link -> 404
  await srv.ok('POST', `/api/quotations/${q.id}/share`, { action: 'revoke' });
  const revRes = await fetch(`${srv.base}/q/default/${sh.shareToken}?format=json`);
  assert.equal(revRes.status, 404);
});
