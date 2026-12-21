import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.js');
const HTML = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-univ121-'));
  const port = 40200 + Math.floor(Math.random() * 400);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  const req = async (method, p, body, token) => {
    const h = { 'Content-Type': 'application/json' };
    if (token) h.Authorization = 'Bearer ' + token;
    const res = await fetch(base + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, data, text };
  };
  const login = async () => {
    const r = await req('POST', '/api/login', { username: 'admin', password: 'admin123' });
    assert.equal(r.status, 200);
    return r.data;
  };
  return { req, login };
}

test('#121 P0-1 & P0-2 backend: fresh CNY DB has no forced GCash; switching to USD supports USD cost/payroll/finance; switching to PHP auto-seeds GCash', async (t) => {
  const { req, login } = await startServer(t);
  const admin = await login();
  const getD = async () => (await req('GET', '/api/data', undefined, admin.token)).data.data;

  // Enable HR + finance + sales + products
  const modRes = await req('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'hr', 'reports'],
  }, admin.token);
  assert.equal(modRes.status, 200);

  // P0-1: Fresh CNY DB must NOT force-seed GCash
  const d0 = await getD();
  assert.equal(d0.accounts.some(a => a.kind === 'GCash'), false, 'fresh CNY DB should not auto-seed GCash');
  assert.equal(d0.accounts.length, 4);

  // P0-2: Before FX is configured, foreign payroll / foreign opening cost / foreign finance are rejected
  const badCost = await req('POST', '/api/products', {
    sku: 'FX-BAD', name: '未配汇率', unit: '个', cost: 10, costCurrency: 'USD',
  }, admin.token);
  assert.equal(badCost.status, 400);

  // Enable USD (1 CNY = 0.14 USD) -> USD opening cost, USD employee payroll, USD finance ALL work (not PHP-only!)
  const setUsd = await req('PUT', '/api/settings', {
    currency: { purchase: 'CNY', sales: 'USD', rate: 0.14 },
  }, admin.token);
  assert.equal(setUsd.status, 200, setUsd.text);

  // USD opening cost (14 USD / 0.14 = 100 CNY)
  const usdProd = await req('POST', '/api/products', {
    sku: 'FX-USD-1', name: '美元成本商品', unit: '个', cost: 14, costCurrency: 'USD', price: 20,
  }, admin.token);
  assert.equal(usdProd.status, 200, usdProd.text);
  assert.equal(usdProd.data.cost, 100);

  // Free-text nationality + USD payroll
  const usdEmp = await req('POST', '/api/employees', {
    name: 'Alex', nationality: '新加坡', position: '销售', idCard: 'S1234567A',
    payType: '月薪', payCurrency: 'USD', salary: 2000, joinDate: '2026-01-01', status: '在职',
  }, admin.token);
  assert.equal(usdEmp.status, 200, usdEmp.text);
  assert.equal(usdEmp.data.nationality, '新加坡');
  assert.equal(usdEmp.data.payCurrency, 'USD');

  const prUsd = await req('POST', '/api/payrolls/generate', { month: '2026-12', currency: 'USD' }, admin.token);
  assert.equal(prUsd.status, 200, prUsd.text);
  assert.equal(prUsd.data.currency, 'USD');
  assert.equal(prUsd.data.totalPay, 2000);

  // USD DB still does NOT auto-seed GCash
  const dUsd = await getD();
  assert.equal(dUsd.accounts.some(a => a.kind === 'GCash'), false);

  // Manual GCash account creation still works anytime
  const manualGcash = await req('POST', '/api/accounts', {
    name: 'GCash 钱包', kind: 'GCash', opening: 0,
  }, admin.token);
  assert.equal(manualGcash.status, 200, manualGcash.text);
  assert.equal(manualGcash.data.kind, 'GCash');
});

test('#121 P0-1 PHP auto-seed: switching fresh DB to PHP auto-seeds GCash for PHP users', async (t) => {
  const { req, login } = await startServer(t);
  const admin = await login();
  const setPhp = await req('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'finance'],
    currency: { purchase: 'CNY', sales: 'PHP', rate: 8 },
  }, admin.token);
  assert.equal(setPhp.status, 200, setPhp.text);
  const d = (await req('GET', '/api/data', undefined, admin.token)).data.data;
  assert.equal(d.accounts.some(a => a.kind === 'GCash'), true, 'switching to PHP should auto-seed GCash once');
});

test('#121 P0-3 & P1-4/5/6 frontend: multi-currency Shopee import (USD/SGD/PHP), collapsed 33-cat details, universal price monitor copy, grainInCurrency & agri-gated 农产品收购', () => {
  const s = HTML.lastIndexOf('<script>');
  const e = HTML.lastIndexOf('</script>');
  const mainScript = HTML.slice(s + 8, e);
  assert.doesNotThrow(() => new vm.Script(mainScript));

  // P1-4: 33-cat & migrate-legacy inside <details>
  assert.match(HTML, /<details[^>]*><summary[^>]*>行业预设与旧分类迁移工具（可选）<\/summary>[\s\S]*id="nlSeed33"[\s\S]*id="nlMigLegacy"[\s\S]*<\/details>/);

  // P1-5: universal price monitor button & modal title
  assert.ok(HTML.includes('data-act="priceMonitorModal">外部比价监控</button>'));
  assert.ok(HTML.includes('外部比价与每日行情监控'));

  // P1-6: grainInCurrency uses salesCurrency(), not hardcoded PHP; 农产品收购 gated by hasMod('agri')
  assert.ok(!HTML.includes("db.settings?.currency?.sales==='PHP'?convertCurrency(v,'CNY','PHP')"));
  assert.ok(HTML.includes("t !== '农产品收购' || hasMod('agri')"));

  // P0-3: Test ecommercePreset + ecommerceCheckAmounts with USD Shopee native sheet!
  const pStart = mainScript.indexOf('function ecommerceUnsafeStatus');
  const pEnd = mainScript.indexOf('function ecommerceMappedRows');
  assert.ok(pStart > 0 && pEnd > pStart);
  const ctx = {
    ecommerceSchema: () => ({ head: ['外部订单号', '订单状态', '商家SKU', '数量'], optional: ['币种', '明细标识', '售后状态', '图片链接'] }),
    ecommerceImageHeader: () => false,
  };
  vm.runInNewContext(mainScript.slice(pStart, pEnd), ctx);

  const usdHeader = [
    'Order ID', 'Order Status', 'Order Paid Time', 'Return / Refund Status', 'Returned quantity',
    'SKU Reference No.', 'Product Name', 'Variation Name', 'Quantity', 'Original Price',
    'Total Discount(USD)', 'Product Subtotal', "Products' Price Paid by Buyer (USD)",
    'Buyer Paid Shipping Fee', 'Grand Total', 'Receiver Name', 'Phone Number', 'Delivery Address',
    'Province', 'City', 'District', 'Remark from buyer', 'Note',
  ];
  const usdRow = [
    'ORD-USD-1', 'To ship', '2026-12-20 10:00', 'No return', '0',
    'SKU-1', 'Widget', 'Blue', '2', '50.00',
    '10.00', '90.00', '90.00',
    '5.00', '95.00', 'John Doe', '1234567890', '123 Main St',
    'CA', 'LA', 'Downtown', '', '',
  ];
  const preset = ctx.ecommercePreset([usdHeader, usdRow], 'shopee');
  assert.ok(preset);
  assert.equal(preset.blocked.length, 0, `USD Shopee preset should not be blocked: ${JSON.stringify(preset.blocked)}`);
  const out = { _row: 2, '数量': 2 };
  assert.doesNotThrow(() => ctx.ecommerceCheckAmounts(usdRow, usdHeader, out, true));
  assert.equal(out['币种'], 'USD');
});
