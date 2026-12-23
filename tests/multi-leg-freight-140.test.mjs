import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = new URL('..', import.meta.url).pathname;
const SERVER = path.join(ROOT, 'src/server.js');

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-140-'));
  const port = 19800 + Math.floor(Math.random() * 400);
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, XERP_NO_OPEN: '1' },
    stdio: 'ignore',
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  const req = async (method, p, body, token = '') => {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(base + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const txt = await r.text();
    let data = null;
    try { data = JSON.parse(txt); } catch { data = txt; }
    return { status: r.status, data };
  };
  const token = (await req('POST', '/api/login', { username: 'admin', password: 'admin123' })).data.token;
  const s1 = await req('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'],
    orderApprove: { sales: false, purchase: false },
  }, token);
  assert.equal(s1.status, 200);
  await req('PUT', '/api/settings', { currency: { purchase: 'CNY', sales: 'PHP', rate: 10, cnyToPhp: 10 } }, token);
  return { req, token };
}

test('#140 T06/T07/T08/T12/T13: domestic 435 (255.81/153.88/25.31) + sea 1992 (727/538/727) = 2427 with per-leg allocations, reconcile status, and carrier vs supplier payable separation', async t => {
  const { req, token } = await startServer(t);
  const sup = (await req('POST', '/api/suppliers', { name: '货源工厂' }, token)).data;
  const pA = (await req('POST', '/api/products', { name: '货品A', sku: 'A1', unit: '个', supplierPrice: 10, volume: 0.2, weight: 5 }, token)).data;
  const pB = (await req('POST', '/api/products', { name: '货品B', sku: 'B1', unit: '个', supplierPrice: 20, volume: 0.3, weight: 8 }, token)).data;
  const pC = (await req('POST', '/api/products', { name: '货品C', sku: 'C1', unit: '个', supplierPrice: 30, volume: 0.1, weight: 2 }, token)).data;

  const poA = (await req('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-23', items: [{ productId: pA.id, unit: '个', qty: 100, price: 10 }] }, token)).data;
  const poB = (await req('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-23', items: [{ productId: pB.id, unit: '个', qty: 50, price: 20 }] }, token)).data;
  const poC = (await req('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-23', items: [{ productId: pC.id, unit: '个', qty: 20, price: 30 }] }, token)).data;

  const batch = (await req('POST', '/api/purchase-batches', { name: '12月船运柜01', shipMode: '船运' }, token)).data;
  await req('POST', `/api/purchase-batches/${batch.id}/orders`, { orderIds: [poA.id, poB.id, poC.id], action: 'add' }, token);

  // T06: Domestic 435 manual exact split (255.81, 153.88, 25.31), collected by supplier
  const legDom = await req('POST', `/api/purchase-batches/${batch.id}/freight-legs`, {
    stage: 'domestic', stageLabel: '国内段', currency: 'CNY', amount: 435,
    allocationMethod: 'manual', settlementParty: 'supplier', carrier: '国内供应商代发',
    manualOrderAmounts: { [poA.id]: 255.81, [poB.id]: 153.88, [poC.id]: 25.31 },
  }, token);
  assert.equal(legDom.status, 200, JSON.stringify(legDom.data));

  // T07: International Sea 1992 manual exact split (727, 538, 727), independent carrier
  const legSea = await req('POST', `/api/purchase-batches/${batch.id}/freight-legs`, {
    stage: 'international', stageLabel: '海运段', currency: 'CNY', amount: 1992, shipMode: '船运',
    allocationMethod: 'manual', settlementParty: 'carrier', carrier: '海运货代公司',
    manualOrderAmounts: { [poA.id]: 727, [poB.id]: 538, [poC.id]: 727 },
  }, token);
  assert.equal(legSea.status, 200, JSON.stringify(legSea.data));

  // T12: Pay sea leg BEFORE allocating -> reconcile must show paidCny=1992, allocatedCny=0, unallocatedCny=2427
  const accts = (await req('GET', '/api/data', undefined, token)).data.data.accounts;
  const cnyAcct = accts.find(a => !a.off && (!a.currency || a.currency === 'CNY'));
  const paySea = await req('POST', `/api/purchase-batches/${batch.id}/freight-legs/${legSea.data.leg.id}/pay`, { account: cnyAcct.id, date: '2026-12-23' }, token);
  assert.equal(paySea.status, 200);

  const recBefore = (await req('GET', `/api/purchase-batches/${batch.id}/freight-reconcile`, undefined, token)).data;
  assert.equal(recBefore.summary.legsTotalCny, 2427);
  assert.equal(recBefore.summary.paidCny, 1992);
  assert.equal(recBefore.summary.allocatedCny, 0);
  assert.equal(recBefore.summary.unallocatedCny, 2427);

  // Dry-run preview first
  const prev = await req('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { dryRun: true, fromLegs: true }, token);
  assert.equal(prev.status, 200);
  assert.equal(prev.data.allocations.find(a => a.orderId === poA.id).landedCost, 982.81);
  assert.equal(prev.data.allocations.find(a => a.orderId === poB.id).landedCost, 691.88);
  assert.equal(prev.data.allocations.find(a => a.orderId === poC.id).landedCost, 752.31);

  // T08: Commit per-leg allocation
  const alloc = await req('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { fromLegs: true }, token);
  assert.equal(alloc.status, 200, JSON.stringify(alloc.data));
  assert.equal(alloc.data.batch.freight, 2427);
  assert.equal(alloc.data.freightAllocations.length, 6);

  const recAfter = (await req('GET', `/api/purchase-batches/${batch.id}/freight-reconcile`, undefined, token)).data;
  assert.equal(recAfter.summary.allocatedCny, 2427);
  assert.equal(recAfter.summary.diffCny, 0);
  const rowA = recAfter.orderMatrix.find(r => r.orderId === poA.id);
  const rowB = recAfter.orderMatrix.find(r => r.orderId === poB.id);
  const rowC = recAfter.orderMatrix.find(r => r.orderId === poC.id);
  assert.equal(rowA.byLeg[legDom.data.leg.id], 255.81);
  assert.equal(rowA.byLeg[legSea.data.leg.id], 727);
  assert.equal(rowA.landedCost, 982.81);
  assert.equal(rowB.landedCost, 691.88);
  assert.equal(rowC.landedCost, 752.31);

  // T13: Verify independent carrier freight (727) does NOT inflate supplier payable on poA, while supplier-collected domestic (255.81) DOES
  const dataAfter = (await req('GET', '/api/data', undefined, token)).data.data;
  const poAAfter = dataAfter.purchases.find(o => o.id === poA.id);
  assert.equal(poAAfter.landedCarrierCny, 727);
  assert.equal(poAAfter.landedSupplierCny, 255.81);
  assert.equal(poAAfter.items[0].freightByLeg.length, 2);
  // Bare goods 1000 + supplier domestic 255.81 = 1255.81 (carrier 727 excluded from supplier payable)
  assert.equal(+(poAAfter.taxSummary.grossCents / 100 - poAAfter.landedCarrierCny).toFixed(2), 1255.81);
});

test('#140 T09/T10/T14: foreign currency 7500 @ 9.65 -> 777.20 (system rate 10 unaffected), per-cbm billing, and missing volume/weight explicit error', async t => {
  const { req, token } = await startServer(t);
  const sup = (await req('POST', '/api/suppliers', { name: '海外货源' }, token)).data;
  const pOk = (await req('POST', '/api/products', { name: '有体积商品', sku: 'V-OK', unit: '个', supplierPrice: 10, volume: 0.5, weight: 5 }, token)).data;
  const pMiss = (await req('POST', '/api/products', { name: '缺体积商品', sku: 'V-MISS', unit: '个', supplierPrice: 10 }, token)).data;

  const po1 = (await req('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-23', items: [{ productId: pOk.id, unit: '个', qty: 10, price: 10 }, { productId: pMiss.id, unit: '个', qty: 10, price: 10 }] }, token)).data;
  const batch = (await req('POST', '/api/purchase-batches', { name: '外币与缺体积测试批', shipMode: '船运' }, token)).data;
  await req('POST', `/api/purchase-batches/${batch.id}/orders`, { orderIds: [po1.id], action: 'add' }, token);

  // T09 & T10: per_cbm 1 CBM * 7500 PHP @ custom rate 9.65 -> 777.20 CNY (system rate remains 10)
  const legPhp = await req('POST', `/api/purchase-batches/${batch.id}/freight-legs`, {
    stage: 'international', stageLabel: '海运段', currency: 'PHP',
    billingMethod: 'per_cbm', billableQty: 1, unitRate: 7500, exchangeRate: 9.65,
    allocationMethod: 'volume_weight', settlementParty: 'carrier',
  }, token);
  assert.equal(legPhp.status, 200, JSON.stringify(legPhp.data));
  assert.equal(legPhp.data.leg.amount, 7500);
  assert.equal(legPhp.data.leg.cnyAmount, 777.2);
  assert.equal(legPhp.data.leg.exchangeRate, 9.65);

  // T14: allocating volume_weight when pMiss lacks volume/weight MUST fail with explicit product name
  const badAlloc = await req('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { fromLegs: true, strictMeasure: true }, token);
  assert.equal(badAlloc.status, 400);
  assert.match(badAlloc.data.error, /缺体积商品/);

  // Switching leg to amount (bare goods) succeeds cleanly
  const updLeg = await req('PUT', `/api/purchase-batches/${batch.id}/freight-legs/${legPhp.data.leg.id}`, { allocationMethod: 'amount' }, token);
  assert.equal(updLeg.status, 200);
  const okAlloc = await req('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { fromLegs: true }, token);
  assert.equal(okAlloc.status, 200);
  assert.equal(okAlloc.data.batch.freight, 777.2);
});
