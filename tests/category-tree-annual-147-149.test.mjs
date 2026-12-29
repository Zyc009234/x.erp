import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = new URL('..', import.meta.url).pathname;
const SERVER = path.join(ROOT, 'src/server.js');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-147-'));
  const port = 21400 + Math.floor(Math.random() * 400);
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
  await req('PUT', '/api/settings', { modules: ['inventory', 'products', 'reports'] }, token);
  return { req, token };
}

test('#147: importing L3-only coded categories auto-mounts under major category & auto-creates missing parent; preview shows level & parent; rehome-by-prefix migrates legacy L1 categories without losing product links', async t => {
  const { req, token } = await startServer(t);

  // 1) Dry-run import with only L3 column (A/B empty, 33 preset NOT imported yet)
  const dry = await req('POST', '/api/categories/import', {
    dryRun: true,
    rows: [
      { level1: '', level2: '', level3: '270358-成套手工工具' },
      { level1: '', level2: '', level3: '270104-剪刀' },
    ],
  }, token);
  assert.equal(dry.status, 200, JSON.stringify(dry.data));
  assert.ok(dry.data.autoCreatedParents.includes('27、工具'), 'should auto-create missing parent 27、工具');
  assert.equal(dry.data.previewRows[0].path, '27、工具/270358-成套手工工具');
  assert.equal(dry.data.previewRows[0].level, 2);
  assert.equal(dry.data.previewRows[0].parent, '27、工具');
  assert.equal(dry.data.previewRows[0].autoMounted, true);

  // 2) Simulate legacy L1 coded category (imported with autoMountPrefix: false) + product linked to it
  const legImp = await req('POST', '/api/categories/import', {
    autoMountPrefix: false,
    rows: [{ path: '270320-钳子' }],
  }, token);
  assert.equal(legImp.status, 200);
  const prod = (await req('POST', '/api/products', {
    sku: '27032001', name: '尖嘴钳', unit: '把', category: '270320-钳子', cost: 15, stock: 10,
  }, token)).data;
  assert.equal(prod.category, '270320-钳子');

  // Rehome preview -> commit -> product category updated to 27、工具/270320-钳子
  const rhDry = await req('POST', '/api/categories/rehome-by-prefix', { dryRun: true }, token);
  assert.equal(rhDry.status, 200);
  assert.equal(rhDry.data.count, 1);
  assert.equal(rhDry.data.mappings[0].to, '27、工具/270320-钳子');
  assert.equal(rhDry.data.affectedProducts, 1);

  const rhRun = await req('POST', '/api/categories/rehome-by-prefix', {}, token);
  assert.equal(rhRun.status, 200);
  assert.equal(rhRun.data.affectedProducts, 1);
  const pAfter = (await req('GET', '/api/data', undefined, token)).data.data.products.find(x => x.id === prod.id);
  assert.equal(pAfter.category, '27、工具/270320-钳子');
});

test('#149: annual 12-month export excludes Dec-created products from Jan-Nov and aggregates by explicit top major category without guessing', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/categories', { list: ['27、工具/270104-剪刀'] }, token);
  // Create product on today (2026-12-23) with opening stock 150
  const p = (await req('POST', '/api/products', {
    sku: '27010401', name: '剪刀', unit: '把', category: '270104-剪刀', cost: 10, stock: 150,
  }, token)).data;
  assert.ok(p.id);
  const pUn = (await req('POST', '/api/products', {
    sku: '13290201', name: '未映射弯头', unit: '个', category: '132902 弯头', cost: 10, stock: 5,
  }, token)).data;
  assert.ok(pUn.id);

  const yr = await req('GET', '/api/reports/material-summary-year?year=2026', undefined, token);
  assert.equal(yr.status, 200);
  assert.equal(yr.data.months.length, 12);

  // Months 1..11 must NOT contain the Dec-created product p
  for (let m = 0; m < 11; m++) {
    assert.ok(!yr.data.months[m].rows.some(r => r.productId === p.id), `month ${m + 1} should not list Dec-created product`);
  }
  // Month 12 MUST contain the product and aggregate explicitly mapped 270104-剪刀 under 27、工具, while unmapped 132902 弯头 stays literal
  const dec = yr.data.months[11];
  const pRow = dec.rows.find(r => r.productId === p.id);
  assert.ok(pRow, 'month 12 must contain Dec-created product');
  assert.equal(pRow.endQ, 150);
  const tc27 = dec.byTopCat.find(c => c.topCat === '27、工具');
  assert.ok(tc27, 'month 12 byTopCat must aggregate mapped 270104-剪刀 under 27、工具');
  assert.equal(tc27.itemCount, 1);
  assert.ok(dec.byTopCat.some(c => c.topCat === '132902 弯头'), 'unmapped 132902 弯头 must remain literal');
  assert.ok(!dec.byTopCat.some(c => c.topCat === '13、电线电缆'), 'must NOT guess 132902 弯头 into 13、电线电缆');
});

test('#148 UI: category tree picker wired into product modal with search, any-level pick, and prod.edit-gated quick add', () => {
  assert.match(HTML, /id="pCatTreeBtn"/);
  assert.match(HTML, /function openCategoryTreePicker\(/);
  assert.match(HTML, /data-ct-pick=/);
  assert.match(HTML, /data-ct-sib=/);
  assert.match(HTML, /data-ct-sub=/);
});
