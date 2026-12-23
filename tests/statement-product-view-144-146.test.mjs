import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';

const ROOT = new URL('..', import.meta.url).pathname;
const SERVER = path.join(ROOT, 'src/server.js');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-144-'));
  const port = 21000 + Math.floor(Math.random() * 400);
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
  const login = async (u, p) => (await req('POST', '/api/login', { username: u, password: p })).data.token;
  const token = await login('admin', 'admin123');
  await req('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'],
    orderApprove: { sales: false, purchase: false },
  }, token);
  return { req, login, token };
}

test('#145 statement print marks reconciled orders persistently (unprinted stays unmarked, undo requires finance/admin)', async t => {
  const { req, login, token } = await startServer(t);
  const cust = (await req('POST', '/api/customers', { name: '对账客户小邓' }, token)).data;
  const p = (await req('POST', '/api/products', { name: '配件X', sku: 'PX-01', unit: '个', price: 50, cost: 20, stock: 100 }, token)).data;
  const so1 = (await req('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-23', items: [{ productId: p.id, unit: '个', qty: 2, price: 50 }] }, token)).data;
  const so2 = (await req('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-23', items: [{ productId: p.id, unit: '个', qty: 3, price: 50 }] }, token)).data;

  // Before printing: neither order has reconciledAt
  const before = (await req('GET', '/api/data', undefined, token)).data.data.sales;
  assert.equal(before.find(o => o.id === so1.id).reconciledAt, undefined);
  assert.equal(before.find(o => o.id === so2.id).reconciledAt, undefined);

  // Mark only so1 as printed/reconciled
  const mark = await req('POST', '/api/statements/mark-reconciled', {
    partyName: cust.name, from: '2026-12-01', to: '2026-12-31',
    orderRefs: [{ kind: 'sales', id: so1.id }],
  }, token);
  assert.equal(mark.status, 200);
  assert.equal(mark.data.updated, 1);

  const after = (await req('GET', '/api/data', undefined, token)).data.data.sales;
  assert.ok(after.find(o => o.id === so1.id).reconciledAt, 'printed order must be marked reconciled');
  assert.equal(after.find(o => o.id === so2.id).reconciledAt, undefined, 'unprinted order must NOT be marked');

  // Non-finance user cannot undo
  const rPrint = (await req('POST', '/api/roles', { name: '仅打印角色', perms: ['inv.view', 'inv.print'] }, token)).data;
  await req('POST', '/api/users', { username: 'printer_only', name: '打印员', password: 'pw123456', roleId: rPrint.id }, token);
  const pTok = await login('printer_only', 'pw123456');
  const badUndo = await req('POST', '/api/statements/mark-reconciled', { undo: true, orderRefs: [{ kind: 'sales', id: so1.id }] }, pTok);
  assert.equal(badUndo.status, 403);

  // Admin undo clears reconciledAt
  const okUndo = await req('POST', '/api/statements/mark-reconciled', { undo: true, orderRefs: [{ kind: 'sales', id: so1.id }] }, token);
  assert.equal(okUndo.status, 200);
  const afterUndo = (await req('GET', '/api/data', undefined, token)).data.data.sales;
  assert.equal(afterUndo.find(o => o.id === so1.id).reconciledAt, undefined);
});

test('#144 & #146 UI: statement direct payment buttons & read-only prodViewModal masks cost/supplierPrice for salesperson without prod.edit', () => {
  assert.match(HTML, /id="stDirectRecv"/);
  assert.match(HTML, /id="stDirectPay"/);
  assert.match(HTML, /id="stRecFilter"/);
  assert.match(HTML, /tbtn\('查看', 'prodView', p\.id\)/);

  const start = HTML.indexOf('function prodViewModal(');
  const end = HTML.indexOf('/* ---------- BOM', start);
  assert.ok(start > 0 && end > start);
  const src = HTML.slice(start, end);

  let rendered = '';
  const ctx = {
    $: () => null,
    byId: (arr, id) => arr.find(x => x.id === id),
    db: {
      products: [{ id: 'p1', sku: 'S1', name: '精密阀门', spec: 'DN20', unit: '个', price: 88, cost: 35, supplierPrice: 30, weight: 2.5, volume: 0.02, packL: 20, packW: 10, packH: 10, stock: 50, wh: { w1: 50 }, whBins: { w1: 'A-01-02' }, defaultBin: 'A-01-02' }],
      warehouses: [{ id: 'w1', name: '主仓' }],
    },
    canCost: () => false,
    canSalePrice: () => true,
    can: perm => perm === 'prod.view',
    salesCurrency: () => 'CNY',
    prodBin: (p, wid) => p.whBins?.[wid] || p.defaultBin || '',
    prodCbm: p => p.volume || 0,
    customDefs: () => [],
    customText: () => '',
    META: { defaultWh: 'w1' },
    esc: x => String(x ?? ''),
    topCatOf: () => '未分类',
    moneyPrice: v => '¥' + v,
    num: v => String(v),
    badge: s => `<span>${s}</span>`,
    openModal: s => { rendered = s; },
    modalHead: s => `<h3>${s}</h3>`,
    loadAuthImgs: () => {},
    toast: () => {},
  };
  vm.createContext(ctx);
  vm.runInContext(src + '\nprodViewModal("p1");', ctx);
  assert.match(rendered, /¥88/, 'salesperson should see sale price');
  assert.match(rendered, /2\.5 kg/, 'salesperson should see weight');
  assert.match(rendered, /A-01-02/, 'salesperson should see bin/shelf code');
  assert.doesNotMatch(rendered, /供应商单价|成本价|¥35|¥30/, 'salesperson without inv.cost MUST NOT see cost or supplierPrice');
  assert.doesNotMatch(rendered, /编辑商品/, 'salesperson without prod.edit MUST NOT see edit button');
});
