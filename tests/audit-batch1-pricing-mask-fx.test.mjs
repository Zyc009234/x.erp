import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

test('Audit Batch 1 (B01, B02, H01, H02, H03, M01): pack-unit convert, masking, legacy zero-price block, idempotent revoke, currency & live ref refresh', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'],
      currency: { purchase: 'CNY', sales: 'PHP', rate: 9.65 }
    });
    const rApp = await h.ok('POST', '/api/roles', { name: '请购审批员', perms: ['purchase.request', 'purchase.request.approve', 'purchase'] });
    await h.ok('POST', '/api/users', { username: 'pr_approver', name: '审批员', password: 'Password123!', roleId: rApp.id });
    await h.ok('PUT', '/api/purchase-request-flow', { steps: [{ name: '审批', approvers: ['pr_approver'], mode: 'any' }] });
    const tokApp = (await h.ok('POST', '/api/login', { username: 'pr_approver', password: 'Password123!' }, null)).token;
    const sup = await h.ok('POST', '/api/suppliers', { name: '包装测试供应商' });
    const prod = await h.ok('POST', '/api/products', {
      name: '螺丝盒', unit: '个', cost: 2, price: 8,
      units: [{ name: '箱', rate: 10 }]
    });

    // B01: 1箱=10个, request 2箱 (=20个), convert with confirmMode base price 3.80 + freight 20 -> baseUnitPrice=3.80, goods=76, total=96
    const pr1 = await h.ok('POST', '/api/purchase-requests', {
      idempotencyKey: crypto.randomUUID(),
      date: '2026-12-23', purpose: '包装测试备货',
      items: [{ productId: prod.id, unit: '箱', qty: 2, estimatedPrice: 40 }]
    });
    const pr1Sub0 = await h.ok('POST', `/api/purchase-requests/${pr1.id}/actions/submit`, { version: pr1.version, idempotencyKey: crypto.randomUUID() });
    const pr1Sub = await h.ok('POST', `/api/purchase-requests/${pr1.id}/actions/approve`, { version: pr1Sub0.version, idempotencyKey: crypto.randomUUID() }, tokApp);
    const conv1 = await h.ok('POST', '/api/purchase-requests/convert', {
      idempotencyKey: crypto.randomUUID(),
      confirmMode: true, supplierId: sup.id, date: '2026-12-23', currency: 'PHP', exchangeRateSnapshot: 9.65,
      sources: [{ requestId: pr1Sub.id, lineId: pr1Sub.items[0].lineId, version: pr1Sub.version, qty: 20, price: 3.8, priceMode: 'base', priceUnit: '个', freight: 20 }]
    });
    const po1 = conv1.orders ? conv1.orders[0] : conv1;
    assert.equal(po1.items[0].qty, 20);
    assert.equal(po1.items[0].price, 3.8);
    assert.equal(po1.items[0].supplierUnitPrice, 3.8);
    assert.equal(+(po1.items[0].qty * po1.items[0].price + (po1.items[0].freight || 0)).toFixed(2), 96);
    // H03: currency PHP saved accurately via FX.currencies
    assert.equal(po1.currency, 'PHP');
    assert.equal(po1.exchangeRateSnapshot, 9.65);

    // H01: Legacy convert without confirmMode, no quote, no estimatedPrice -> must be rejected (no silent 0-price PO)
    const prodNoPrice = await h.ok('POST', '/api/products', { name: '无报价新品', unit: '个', cost: 10, price: 20 });
    const prNoEst = await h.ok('POST', '/api/purchase-requests', {
      idempotencyKey: crypto.randomUUID(),
      date: '2026-12-23', purpose: '无报价测试',
      items: [{ productId: prodNoPrice.id, unit: '个', qty: 5 }]
    });
    const prNoEstSub0 = await h.ok('POST', `/api/purchase-requests/${prNoEst.id}/actions/submit`, { version: prNoEst.version, idempotencyKey: crypto.randomUUID() });
    const prNoEstSub = await h.ok('POST', `/api/purchase-requests/${prNoEst.id}/actions/approve`, { version: prNoEstSub0.version, idempotencyKey: crypto.randomUUID() }, tokApp);
    const legacyZero = await h.admin('POST', '/api/purchase-requests/convert', {
      idempotencyKey: crypto.randomUUID(),
      supplierId: sup.id, date: '2026-12-23',
      sources: [{ requestId: prNoEstSub.id, lineId: prNoEstSub.items[0].lineId, version: prNoEstSub.version, qty: 5 }]
    });
    assert.equal(legacyZero.status, 400);

    // H02: Revoking purchase.request.price must re-mask on idempotent replay
    const rWithP = await h.ok('POST', '/api/roles', { name: '带估价请购', perms: ['purchase.request', 'purchase.request.price'] });
    const uReq = await h.ok('POST', '/api/users', { username: 'req_u1', name: '请购员1', password: 'Password123!', roleId: rWithP.id });
    const tokReq1 = (await h.ok('POST', '/api/login', { username: 'req_u1', password: 'Password123!' }, null)).token;
    const idemPr = crypto.randomUUID();
    const prSaved = await h.ok('POST', '/api/purchase-requests', {
      idempotencyKey: idemPr, date: '2026-12-23', purpose: '幂等撤权测试',
      items: [{ productId: prod.id, unit: '个', qty: 5, estimatedPrice: 42 }]
    }, tokReq1);
    assert.equal(prSaved.items[0].estimatedPrice, 42);
    // Revoke purchase.request.price from role and re-login
    await h.ok('PUT', `/api/roles/${rWithP.id}`, { name: '无估价请购', perms: ['purchase.request'] });
    const tokReq2 = (await h.ok('POST', '/api/login', { username: 'req_u1', password: 'Password123!' }, null)).token;
    const prReplay = await h.ok('POST', '/api/purchase-requests', {
      idempotencyKey: idemPr, date: '2026-12-23', purpose: '幂等撤权测试',
      items: [{ productId: prod.id, unit: '个', qty: 5, estimatedPrice: 42 }]
    }, tokReq2);
    assert.equal(prReplay.priceHidden, true);
    assert.equal(prReplay.items[0].estimatedPrice, null);

    // B02: Warehouse user without inv.cost must not see supplierUnitPrice, freightByLeg, landedCarrierCny, etc.
    const rWh = await h.ok('POST', '/api/roles', { name: '纯仓管', perms: ['inv.in', 'inv.view'] });
    await h.ok('POST', '/api/users', { username: 'wh_only', name: '纯仓管员', password: 'Password123!', roleId: rWh.id });
    const tokWh = (await h.ok('POST', '/api/login', { username: 'wh_only', password: 'Password123!' }, null)).token;
    const whData = await h.ok('GET', '/api/data', undefined, tokWh);
    const seenPo = whData.data.purchases.find(x => x.id === po1.id);
    if (seenPo) {
      assert.equal(seenPo.landedCarrierCny, undefined);
      assert.equal(seenPo.freightLegSummary, undefined);
      assert.equal(seenPo.items[0].supplierUnitPrice, undefined);
      assert.equal(seenPo.items[0].freightByLeg, undefined);
      assert.equal(seenPo.items[0].price, undefined);
    }
    assert.ok(uReq.id);

    // H03 & M01 UI static checks
    assert.match(HTML, /const curCfg=db\.settings\?\.currency\|\|\{\}/, 'H03 reads db.settings.currency');
    assert.match(HTML, /refreshRowRef\(idx\)/, 'M01 refreshes estimated landed cost on input');
    assert.match(HTML, /priceMode:'base'/, 'B01 sends explicit priceMode: base');
  } finally {
    await h.close();
  }
});
