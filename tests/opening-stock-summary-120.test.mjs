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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-open120-'));
  const port = 39800 + Math.floor(Math.random() * 400);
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

test('#120 end-to-end: product import opening stock takes effect AND stockSummary / materialDetail / ledger record it as opening balance (期初结存), not period inbound (本期入库)', async (t) => {
  const { req, login } = await startServer(t);
  const admin = await login();

  // 1. Import new product with opening stock 100 @ cost 10
  const imp = await req('POST', '/api/products/import', {
    rows: [{ _row: 2, sku: 'OPEN-100', name: '期初测试品', unit: '个', cost: 10, price: 20, stock: 100, category: '食品饮料/饮品' }],
    update: true,
  }, admin.token);
  assert.equal(imp.status, 200, imp.text);
  assert.equal(imp.data.created, 1);

  const getD = async () => (await req('GET', '/api/data', undefined, admin.token)).data.data;

  // Verify real-time stock took effect and stockLog kind is '期初库存'
  let d = await getD();
  const prod = d.products.find(p => p.sku === 'OPEN-100');
  assert.ok(prod);
  assert.equal(prod.stock, 100);
  const openLogs = d.stockLogs.filter(l => l.productId === prod.id && l.kind === '期初库存');
  assert.equal(openLogs.length, 1);
  assert.equal(openLogs[0].qty, 100);
  const openDate = openLogs[0].date;

  // 2. Re-importing existing SKU does NOT overwrite stock
  const reImp = await req('POST', '/api/products/import', {
    rows: [{ _row: 2, sku: 'OPEN-100', name: '期初测试品改名', stock: 999 }],
    update: true,
  }, admin.token);
  assert.equal(reImp.status, 200);
  assert.equal(reImp.data.updated, 1);
  d = await getD();
  assert.equal(d.products.find(p => p.id === prod.id).stock, 100);

  // 3. Do a real inbound (+50 @ ¥14) and outbound (-30) on the same day
  const inDoc = await req('POST', '/api/stockdocs', {
    dir: 'in', date: openDate, type: '采购入库', wh: 'w1',
    items: [{ productId: prod.id, qty: 50, price: 14 }],
  }, admin.token);
  assert.equal(inDoc.status, 200, inDoc.text);
  const outDoc = await req('POST', '/api/stockdocs', {
    dir: 'out', date: openDate, type: '销售出库', wh: 'w1',
    items: [{ productId: prod.id, qty: 30, price: 20 }],
  }, admin.token);
  assert.equal(outDoc.status, 200, outDoc.text);

  d = await getD();
  const pAfter = d.products.find(p => p.id === prod.id);
  assert.equal(pAfter.stock, 120);

  // 4. Evaluate actual frontend stockSummary, buildMaterialDetailSummary & ledger logic in VM
  const s = HTML.lastIndexOf('<script>');
  const e = HTML.lastIndexOf('</script>');
  const mainScript = HTML.slice(s + 8, e);
  assert.doesNotThrow(() => new vm.Script(mainScript));

  const startIdx = mainScript.indexOf('const isTransferLog =');
  const endIdx = mainScript.indexOf('async function exportMaterialDetailSummary()');
  assert.ok(startIdx > 0 && endIdx > startIdx);
  const slice = mainScript.slice(startIdx, endIdx);

  const ctx = {
    db: { products: [pAfter], stockLogs: d.stockLogs.filter(l => l.productId === prod.id), checkDocs: [] },
    META: { defaultWh: 'w1' },
    logsByProduct: () => ({ [pAfter.id]: d.stockLogs.filter(l => l.productId === prod.id) }),
    whQty: (p, wh) => wh ? ((p.wh && p.wh[wh]) || 0) : (p.stock || 0),
    topCatOf: c => String(c || '').split('/')[0] || '未分类',
    today: () => openDate,
    fmtDate: dt => dt.toISOString().slice(0, 10),
    agingRows: () => [],
  };
  vm.runInNewContext(slice + '\nthis.__isOpeningLog = isOpeningLog;', ctx);

  // 4a. Current period containing openDate: opening stock MUST be in beginQ, NOT inQ!
  const ym = openDate.slice(0, 7);
  const curRows = ctx.stockSummary(`${ym}-01`, openDate, '');
  assert.equal(curRows.length, 1);
  const r = curRows[0];
  assert.equal(r.beginQ, 100, '期初结存应为 100');
  assert.equal(r.beginA, 1000, '期初金额应按期初成本 ¥10 计算 = 1000');
  assert.equal(r.inQ, 50, '本期入库应仅为真实采购入库 50，不含期初库存');
  assert.equal(r.inA, 700, '本期入库金额应为 50 * 14 = 700');
  assert.equal(r.outQ, 30, '本期出库应为 30');
  assert.equal(r.endQ, 120, '期末结存应为 120');
  assert.equal(r.beginQ + r.inQ - r.outQ, r.endQ, '期初 + 本期入 - 本期出 === 期末');

  // 4b. Material detail summary (物资明细汇总): yearBeginQ = 100, cumInQ = 50
  const md = ctx.buildMaterialDetailSummary(`${ym}-01`, openDate, '')[0];
  assert.equal(md.yearBeginQ, 100);
  assert.equal(md.yearBeginA, 1000);
  assert.equal(md.cumInQ, 50);
  assert.equal(md.cumOutQ, 30);
  assert.equal(md.endQ, 120);

  // 4c. Period BEFORE opening stock date -> 0
  const prevRows = ctx.stockSummary('2020-01-01', '2020-01-31', '');
  assert.equal(prevRows[0].beginQ, 0);
  assert.equal(prevRows[0].inQ, 0);
  assert.equal(prevRows[0].endQ, 0);

  // 4d. Period AFTER opening stock date -> rolled over as beginQ = 120, inQ = 0
  const nextRows = ctx.stockSummary('2099-01-01', '2099-01-31', '');
  assert.equal(nextRows[0].beginQ, 120);
  assert.equal(nextRows[0].inQ, 0);
  assert.equal(nextRows[0].endQ, 120);

  // 4e. Ledger drill-down excludes '期初库存' so running balance equals r.endQ
  const ledgerLogs = d.stockLogs.filter(l => l.productId === prod.id && l.date >= `${ym}-01` && l.date <= openDate && !ctx.__isOpeningLog(l));
  assert.equal(ledgerLogs.length, 2);
  let bal = r.beginQ;
  for (const l of ledgerLogs) bal += l.qty;
  assert.equal(bal, r.endQ);
});
