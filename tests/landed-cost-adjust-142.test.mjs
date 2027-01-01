import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = new URL('..', import.meta.url).pathname;
const SERVER = path.join(ROOT, 'src/server.js');

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-142-'));
  const port = 20600 + Math.floor(Math.random() * 400);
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

test('#142 T11: post-receipt freight adjustment 650 -> 945 (+295) splits accurately between unsold inventory (40%) and sold COGS (60%)', async t => {
  const { req, token } = await startServer(t);
  const sup = (await req('POST', '/api/suppliers', { name: '海运供货商' }, token)).data;
  const cust = (await req('POST', '/api/customers', { name: '买家客户' }, token)).data;
  const p = (await req('POST', '/api/products', { name: '标准箱货', sku: 'BOX-142', unit: '个', supplierPrice: 10, price: 30 }, token)).data;

  // Purchase 100 pcs @ 10 with estimated freight 650 (initial landed cost = 16.5/pc)
  const po = (await req('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-23', landedCost: 650, landedMethod: 'qty',
    items: [{ productId: p.id, unit: '个', qty: 100, price: 10 }],
  }, token)).data;

  // Before inbound, landed-cost-adjustment must be rejected (use direct freight edit instead)
  const earlyAdj = await req('POST', '/api/landed-cost-adjustments', { purchaseId: po.id, estimatedFreight: 650, actualFreight: 945 }, token);
  assert.equal(earlyAdj.status, 409);

  // Receive all 100 pcs into stock -> cost = 16.50
  assert.equal((await req('POST', `/api/orders/purchase/${po.id}/inbound`, {}, token)).status, 200);

  // Sell & ship 60 pcs -> 40 pcs remain in stock, 60 pcs already sold
  const so = (await req('POST', '/api/orders/sales', {
    partyId: cust.id, date: '2026-12-23', items: [{ productId: p.id, unit: '个', qty: 60, price: 30 }],
  }, token)).data;
  assert.equal((await req('POST', `/api/orders/sales/${so.id}/ship`, {}, token)).status, 200);

  // Post-receipt actual sea freight bill arrives: 945 instead of 650 -> delta = +295
  // 40% unsold -> inventoryDelta = +118.00 (cost per remaining pc increases by 118/40 = +2.95 -> 16.50 + 2.95 = 19.45)
  // 60% sold -> cogsDelta = +177.00
  const adj = await req('POST', '/api/landed-cost-adjustments', {
    purchaseId: po.id, estimatedFreight: 650, actualFreight: 945, note: '海运涨价 650->945',
  }, token);
  assert.equal(adj.status, 200, JSON.stringify(adj.data));
  assert.equal(adj.data.delta, 295);
  assert.equal(adj.data.inventoryDelta, 118);
  assert.equal(adj.data.cogsDelta, 177);
  assert.equal(adj.data.lines[0].unsoldQty, 40);
  assert.equal(adj.data.lines[0].soldQty, 60);
  assert.equal(adj.data.lines[0].newCost, 19.45);

  // Verify adjustment list API returns the record (excluding seeded demo_ samples)
  const listRes = await req('GET', '/api/landed-cost-adjustments', undefined, token);
  assert.equal(listRes.status, 200);
  const mine = listRes.data.filter(x => !String(x?.id || '').startsWith('demo_'));
  assert.equal(mine.length, 1);
  assert.equal(mine[0].no, adj.data.no);
});
