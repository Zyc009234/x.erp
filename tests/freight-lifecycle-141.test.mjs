import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = new URL('..', import.meta.url).pathname;
const SERVER = path.join(ROOT, 'src/server.js');

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-141-'));
  const port = 20200 + Math.floor(Math.random() * 400);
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
  await req('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'],
    orderApprove: { sales: false, purchase: false },
  }, token);
  return { req, token };
}

test('#141 T15/T16/T17/T18: 30/70 partial receipt per-leg freight split, purchase return carrier-freight separation, unpay/void rollback, and read-only history audit', async t => {
  const { req, token } = await startServer(t);
  const sup = (await req('POST', '/api/suppliers', { name: '全链路供应商' }, token)).data;
  const p = (await req('POST', '/api/products', { name: '测试件', sku: 'LC-01', unit: '个', supplierPrice: 3.8, volume: 0.1, weight: 1 }, token)).data;
  const po = (await req('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-23', items: [{ productId: p.id, unit: '个', qty: 100, price: 3.8 }] }, token)).data;
  const batch = (await req('POST', '/api/purchase-batches', { name: '批次141', shipMode: '船运' }, token)).data;
  await req('POST', `/api/purchase-batches/${batch.id}/orders`, { orderIds: [po.id], action: 'add' }, token);

  const leg1 = (await req('POST', `/api/purchase-batches/${batch.id}/freight-legs`, {
    stage: 'domestic', stageLabel: '国内段', currency: 'CNY', amount: 15, allocationMethod: 'amount', settlementParty: 'supplier',
  }, token)).data.leg;
  const leg2 = (await req('POST', `/api/purchase-batches/${batch.id}/freight-legs`, {
    stage: 'international', stageLabel: '海运段', currency: 'CNY', amount: 35, allocationMethod: 'amount', settlementParty: 'carrier',
  }, token)).data.leg;

  const alloc = await req('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { fromLegs: true }, token);
  assert.equal(alloc.status, 200);
  assert.equal(alloc.data.batch.freight, 50);

  // T15: Partial receipt 30 then 70 -> landedCents must split 1500 (30%) and 3500 (70%), sum === 5000 cents (¥50.00)
  const in1 = await req('POST', `/api/orders/purchase/${po.id}/inbound`, { items: [{ lineId: po.items[0].lineId, productId: p.id, unit: '个', qty: 30 }] }, token);
  assert.equal(in1.status, 200, JSON.stringify(in1.data));
  const in2 = await req('POST', `/api/orders/purchase/${po.id}/inbound`, { items: [{ lineId: po.items[0].lineId, productId: p.id, unit: '个', qty: 70 }] }, token);
  assert.equal(in2.status, 200, JSON.stringify(in2.data));
  const docs = (await req('GET', '/api/data', undefined, token)).data.data.stockDocs.filter(d => d.srcOrderId === po.id && d.status === '正常');
  assert.equal(docs.length, 2);
  const landedSum = docs.reduce((s, d) => s + (d.items[0].tax?.landedCents || 0), 0);
  assert.equal(landedSum, 5000, '30/70 partial receipts landedCents must sum exactly to 5000 cents');
  assert.equal(docs[0].items[0].tax.freightByLeg.length, 2);

  // T16: Purchase return of 10 pcs at bare price 3.8 (even if caller passes landed 4.3, default mode='none' caps supplier refund at bare 3.8 & records carrierFreightUnrefunded)
  const ret = await req('POST', '/api/orders/purchaseReturn', {
    partyId: sup.id, srcId: po.id, date: '2026-12-23', freightRefundMode: 'none',
    items: [{ productId: p.id, unit: '个', qty: 10, price: 4.3, srcLine: 0 }],
  }, token);
  assert.equal(ret.status, 200, JSON.stringify(ret.data));
  assert.equal(ret.data.items[0].price, 3.8);
  // freightRefundMode='none' excludes both supplier leg (1.5) and carrier leg (3.5) = 5.0 unrefunded freight (unified with priceOrder / audit-batch2-freight-return.test.mjs:62 now that allocateBatchFreightCore sets pricingVersion=1)
  assert.equal(ret.data.items[0].carrierFreightUnrefunded, 5);

  // T17: Pay carrier leg then unpay (reverses finance record cleanly)
  const accts = (await req('GET', '/api/data', undefined, token)).data.data.accounts;
  const cnyAcct = accts.find(a => !a.off && (!a.currency || a.currency === 'CNY'));
  const payRes = await req('POST', `/api/purchase-batches/${batch.id}/freight-legs/${leg2.id}/pay`, { account: cnyAcct.id, date: '2026-12-23' }, token);
  assert.equal(payRes.status, 200);
  const unpayRes = await req('POST', `/api/purchase-batches/${batch.id}/freight-legs/${leg2.id}/unpay`, {}, token);
  assert.equal(unpayRes.status, 200);
  assert.equal(unpayRes.data.leg.paid, false);

  // T17b (Final Audit B1 - H06 Blocker 11): Cancelling an allocated PO is blocked 409 until freight allocation is cleared
  const po2 = (await req('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-23', items: [{ productId: p.id, unit: '个', qty: 10, price: 3.8 }] }, token)).data;
  const batch2 = (await req('POST', '/api/purchase-batches', { name: '作废回滚批', shipMode: '船运' }, token)).data;
  await req('POST', `/api/purchase-batches/${batch2.id}/orders`, { orderIds: [po2.id], action: 'add' }, token);
  await req('POST', `/api/purchase-batches/${batch2.id}/freight-legs`, { stage: 'domestic', currency: 'CNY', amount: 20, allocationMethod: 'amount' }, token);
  await req('POST', `/api/purchase-batches/${batch2.id}/allocate-freight`, { fromLegs: true }, token);
  const blockedCancel = await req('POST', `/api/orders/purchase/${po2.id}/cancel`, {}, token);
  assert.equal(blockedCancel.status, 409);
  const clearAlloc = await req('POST', `/api/purchase-batches/${batch2.id}/allocate-freight`, { freight: 0, method: 'amount' }, token);
  assert.equal(clearAlloc.status, 200);
  const cancelRes = await req('POST', `/api/orders/purchase/${po2.id}/cancel`, {}, token);
  assert.equal(cancelRes.status, 200);

  // T18: Read-only history audit detects mismatched batch2 (legs 20 vs allocated 0) without modifying historical costs
  const auditRes = await req('GET', '/api/reports/freight-history-audit', undefined, token);
  assert.equal(auditRes.status, 200);
  assert.ok(auditRes.data.mismatchedBatches.some(b => b.batchId === batch2.id && b.diffCny === 20));
});
