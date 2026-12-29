import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import net from 'node:net';

async function freePort() {
  return new Promise(res => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  });
}

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-todos-b3-'));
  const port = await freePort();
  const child = spawn(process.execPath, [path.resolve('src/server.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_ADMIN_PASSWORD: 'AdminTest123!', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let ready = false;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server start timeout')), 15000);
    const onData = chunk => { if (String(chunk).includes('已启动')) { ready = true; clearTimeout(timer); resolve(); } };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('exit', code => { if (!ready) { clearTimeout(timer); reject(new Error(`server exited ${code}`)); } });
  });
  t.after(() => new Promise(resolve => {
    child.once('exit', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} resolve(); });
    child.kill('SIGTERM');
    setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000).unref();
  }));
  const base = `http://127.0.0.1:${port}`;
  const req = async (method, urlPath, body, token) => {
    const r = await fetch(base + urlPath, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    let data = {};
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { status: r.status, data };
  };
  const login = await req('POST', '/api/login', { username: 'admin', password: 'AdminTest123!' });
  assert.equal(login.status, 200);
  return { req, token: login.data.token };
}

test('#237 configurable docNoRules (sequential + date_random) & #228 manual doc no override without consuming counter', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'] }, token);
  const c = (await req('POST', '/api/customers', { name: '客A', contact: '张', phone: '13800138000' }, token)).data;
  const p = (await req('POST', '/api/products', { sku: 'SKU-237', name: '货A', unit: '个', cost: 10, price: 20, stock: 50 }, token)).data;

  // Manual override on sales does NOT consume auto counter
  const m1 = await req('POST', '/api/orders/sales', { no: 'HIST-2025-001', partyId: c.id, date: '2026-12-28', items: [{ productId: p.id, qty: 1, unit: '个', price: 20 }] }, token);
  assert.equal(m1.status, 200, JSON.stringify(m1.data));
  assert.equal(m1.data.no, 'HIST-2025-001');
  // Duplicate manual no -> 409
  assert.equal((await req('POST', '/api/orders/sales', { no: 'HIST-2025-001', partyId: c.id, date: '2026-12-28', items: [{ productId: p.id, qty: 1, unit: '个', price: 20 }] }, token)).status, 409);
  // Invalid format -> 400
  assert.equal((await req('POST', '/api/orders/sales', { no: '中文单号!', partyId: c.id, date: '2026-12-28', items: [{ productId: p.id, qty: 1, unit: '个', price: 20 }] }, token)).status, 400);
  // Next auto sales order still starts at 001
  const a1 = await req('POST', '/api/orders/sales', { partyId: c.id, date: '2026-12-28', items: [{ productId: p.id, qty: 1, unit: '个', price: 20 }] }, token);
  assert.match(a1.data.no, /^SO\d{8}001$/);

  // Switch sales to date_random with 6 digits, purchase to sequential 5 digits startNo 100 no date
  await req('PUT', '/api/settings', {
    docNoRules: {
      sales: { mode: 'date_random', randDigits: 6 },
      purchase: { mode: 'sequential', digits: 5, startNo: 100, includeDate: false },
    },
  }, token);
  const r1 = await req('POST', '/api/orders/sales', { partyId: c.id, date: '2026-12-28', items: [{ productId: p.id, qty: 1, unit: '个', price: 20 }] }, token);
  assert.match(r1.data.no, /^SO\d{8}\d{6}$/);
  const po1 = await req('POST', '/api/orders/purchase', { partyId: (await req('POST', '/api/suppliers', { name: '供A', contact: '李', phone: '13900139000' }, token)).data.id, date: '2026-12-28', items: [{ productId: p.id, qty: 1, unit: '个', price: 10 }] }, token);
  assert.equal(po1.data.no, 'PO00100');

  // Quotation manual override
  const q1 = await req('POST', '/api/quotations', { no: 'QT-OLD-99', partyId: c.id, date: '2026-12-28', validUntil: '2027-01-28', items: [{ productId: p.id, qty: 1, unit: '个', price: 20 }] }, token);
  assert.equal(q1.status, 200, JSON.stringify(q1.data));
  assert.equal(q1.data.no, 'QT-OLD-99');
});

test('#227 tax defaults, #229 invoice reminders & #231 stockOutDefaultCostPrice persistence', async t => {
  const { req, token } = await startServer(t);
  const setRes = await req('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'],
    taxpayerType: 'small', defaultTaxRate: 3, defaultTaxMode: 'inclusive',
    stockOutDefaultCostPrice: true, salesApproval: false, orderApprove: { purchase: false, sales: false },
  }, token);
  assert.equal(setRes.status, 200);
  const cfg = (await req('GET', '/api/data', undefined, token)).data.settings;
  assert.equal(cfg.taxpayerType, 'small');
  assert.equal(cfg.defaultTaxRate, 3);
  assert.equal(cfg.defaultTaxMode, 'inclusive');
  assert.equal(cfg.stockOutDefaultCostPrice, true);

  const p = (await req('POST', '/api/products', { sku: 'T229', name: '商品X', unit: '件', cost: 10, price: 100, stock: 50 }, token)).data;
  const cPre = (await req('POST', '/api/customers', { name: '先票客', contact: 'A', phone: '13800000001', invoiceReq: '先票后款', defaultTaxRate: '6' }, token)).data;
  const cSilent = (await req('POST', '/api/customers', { name: '不提醒客', contact: 'B', phone: '13800000002', invoiceReq: '等通知开票' }, token)).data;
  assert.equal(cPre.defaultTaxRate, '6');

  await req('POST', '/api/orders/sales', { partyId: cPre.id, date: '2026-12-28', items: [{ productId: p.id, qty: 2, unit: '件', price: 100 }] }, token);
  await req('POST', '/api/orders/sales', { partyId: cSilent.id, date: '2026-12-28', items: [{ productId: p.id, qty: 2, unit: '件', price: 100 }] }, token);

  const rem = await req('GET', '/api/invoices/reminders', undefined, token);
  assert.equal(rem.status, 200);
  assert.equal(rem.data.count, 1);
  assert.equal(rem.data.items[0].invoiceReq, '先票后款');
});

test('#160 bulk SKU rename (swap & preserve links) and safe retire check/delete/archive', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'parties'] }, token);
  const pA = (await req('POST', '/api/products', { sku: 'OLD-A', name: '商品A', unit: '个', cost: 5, price: 10, stock: 10 }, token)).data;
  const pB = (await req('POST', '/api/products', { sku: 'OLD-B', name: '商品B', unit: '个', cost: 5, price: 10, stock: 0 }, token)).data;
  const pEmpty = (await req('POST', '/api/products', { sku: 'OLD-EMPTY', name: '空商品', unit: '个', stock: 0 }, token)).data;
  const c = (await req('POST', '/api/customers', { name: '客户1', contact: 'A', phone: '13800000099' }, token)).data;
  const so = (await req('POST', '/api/orders/sales', { partyId: c.id, date: '2026-12-28', items: [{ productId: pA.id, qty: 1, unit: '个', price: 10 }] }, token)).data;

  // Collision check rejects duplicate target SKU
  const bad = await req('POST', '/api/products/batch-rename-sku', { rows: [{ id: pA.id, newSku: 'OLD-B' }], dryRun: true }, token);
  assert.equal(bad.data.errorCount, 1);

  // Swap OLD-A <-> OLD-B atomically succeeds & preserves sales order link
  const swapPrev = await req('POST', '/api/products/batch-rename-sku', { rows: [{ id: pA.id, newSku: 'OLD-B' }, { id: pB.id, newSku: 'OLD-A' }], dryRun: true }, token);
  assert.equal(swapPrev.data.errorCount, 0);
  const swapExec = await req('POST', '/api/products/batch-rename-sku', { rows: [{ id: pA.id, newSku: 'OLD-B' }, { id: pB.id, newSku: 'OLD-A' }], dryRun: false }, token);
  assert.equal(swapExec.status, 200);
  assert.equal(swapExec.data.count, 2);
  const data = (await req('GET', '/api/data', undefined, token)).data.data;
  assert.equal(data.products.find(x => x.id === pA.id).sku, 'OLD-B');
  assert.equal(data.sales.find(x => x.id === so.id).items[0].productId, pA.id);

  // Retire check: pA blocked (sales ref + stock), pEmpty deletable
  const chk = await req('POST', '/api/products/batch-retire-check', { ids: [pA.id, pEmpty.id] }, token);
  assert.equal(chk.data.deletableCount, 1);
  assert.equal(chk.data.blockedCount, 1);

  // Delete blocks pA, deletes pEmpty
  const delRes = await req('POST', '/api/products/batch-retire', { ids: [pA.id, pEmpty.id], action: 'delete' }, token);
  assert.equal(delRes.data.done, 1);
  assert.equal(delRes.data.skipped.length, 1);

  // Archive succeeds for pA
  const arcRes = await req('POST', '/api/products/batch-retire', { ids: [pA.id], action: 'archive' }, token);
  assert.equal(arcRes.data.done, 1);
  const after = (await req('GET', '/api/data', undefined, token)).data.data.products;
  assert.equal(after.find(x => x.id === pEmpty.id), undefined);
  assert.equal(after.find(x => x.id === pA.id).archived, true);
});
