import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(root, 'src', 'server.js');
const HTML = fs.readFileSync(path.join(root, 'src', 'index.html'), 'utf8');

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-po-ship-'));
  const port = 38400 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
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
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  };
  return { req };
}

test('#100 index.html 脚本语法与前端 poShipModeSummary / poShipModeText 汇总正确', () => {
  const s = HTML.lastIndexOf('<script>');
  const e = HTML.lastIndexOf('</script>');
  new vm.Script(HTML.slice(s + 8, e));
  assert.match(HTML, /data-split-ship=/);
  assert.match(HTML, /function poShipModeSummary\(o\)/);
  assert.match(HTML, /function poShipModeText\(o\)/);
});

test('#100 采购单空运/船运同商品拆行：按 lineId 核销、分别逾期、按运输方式汇总在途、独立到岸成本不串摊', async t => {
  const { req } = await startServer(t);
  const tok = (await req('POST', '/api/login', { username: 'admin', password: 'admin123' })).json.token;
  const initData = (await req('GET', '/api/data', undefined, tok)).json;
  const initMods = initData.settings?.modules || initData.data?.settings?.modules || [];
  assert.equal((await req('PUT', '/api/settings', { modules: [...new Set([...initMods, 'purchase', 'sales', 'finance', 'parties'])] }, tok)).status, 200);

  const supRes = await req('POST', '/api/suppliers', { name: '海外供应链' }, tok);
  assert.equal(supRes.status, 200, supRes.text);
  const sup = supRes.json;
  const prodRes = await req('POST', '/api/products', { sku: 'AIRSEA-1', name: '精密电机', unit: '台', cost: 0, price: 200 }, tok);
  assert.equal(prodRes.status, 200, prodRes.text);
  const prod = prodRes.json;

  // 1) 同商品拆空运 20（运费 400 -> 到岸单价 120，已逾期）+ 船运 80（运费 160 -> 到岸单价 102，未逾期）
  const poRes = await req('POST', '/api/orders/purchase', {
    supplierId: sup.id,
    partyId: sup.id,
    date: '2026-12-01',
    items: [
      { productId: prod.id, unit: '台', qty: 20, price: 100, shipMode: '空运', etaDate: '2026-12-10', transportNo: 'AIR-888', freight: 400 },
      { productId: prod.id, unit: '台', qty: 80, price: 100, shipMode: '船运', etaDate: '2027-02-01', transportNo: 'SEA-999', freight: 160 },
    ],
  }, tok);
  assert.equal(poRes.status, 200, poRes.text);
  const po = poRes.json;
  assert.equal(po.items.length, 2);
  assert.equal(po.landedCost, 560);
  assert.equal(po.landedMethod, 'line');
  assert.equal(po.items[0].shipMode, '空运');
  assert.equal(po.items[0].transportNo, 'AIR-888');
  assert.equal(po.items[0].tax.landedCents, 40000);
  assert.equal(po.items[1].shipMode, '船运');
  assert.equal(po.items[1].transportNo, 'SEA-999');
  assert.equal(po.items[1].tax.landedCents, 16000);
  assert.notEqual(po.items[0].lineId, po.items[1].lineId);

  // 2) 到货追踪工作台：空运逾期、船运未逾期，汇总准确
  const boardRes = await req('GET', '/api/orders/purchase/arrival-tracker', undefined, tok);
  assert.equal(boardRes.status, 200, boardRes.text);
  const bPo1 = boardRes.json.rows.find(x => x.id === po.id);
  assert.ok(bPo1);
  assert.equal(bPo1.overdue, true);
  assert.equal(bPo1.overdueLines, 1);
  const air1 = bPo1.shipModeSummary.find(x => x.mode === '空运');
  const sea1 = bPo1.shipModeSummary.find(x => x.mode === '船运');
  assert.equal(air1.totalQty, 20);
  assert.equal(air1.inTransitQty, 20);
  assert.equal(air1.overdueQty, 20);
  assert.equal(sea1.totalQty, 80);
  assert.equal(sea1.inTransitQty, 80);
  assert.equal(sea1.overdueQty, 0);

  // 审核通过采购单后开始分批核销
  assert.equal((await req('POST', `/api/orders/purchase/${po.id}/approve`, {}, tok)).status, 200);

  // 3) 仅核销空运行 20 台（严格按 lineId 匹配）-> 入库单价严格为 120，逾期清零
  const recvAir = await req('POST', `/api/orders/purchase/${po.id}/receive`, {
    items: [{ lineId: po.items[0].lineId, productId: prod.id, qty: 20 }],
  }, tok);
  assert.equal(recvAir.status, 200, recvAir.text);
  assert.equal(recvAir.json.doc.items[0].price, 120);
  assert.equal(recvAir.json.arrival.overdue, false);
  assert.equal(recvAir.json.arrival.overdueLines, 0);
  const air2 = recvAir.json.arrival.shipModeSummary.find(x => x.mode === '空运');
  const sea2 = recvAir.json.arrival.shipModeSummary.find(x => x.mode === '船运');
  assert.equal(air2.arrivedQty, 20);
  assert.equal(air2.inTransitQty, 0);
  assert.equal(sea2.arrivedQty, 0);
  assert.equal(sea2.inTransitQty, 80);

  // 4) 分批核销船运行 30 台 -> 入库单价严格为 102（不与空运运费串摊）
  const recvSea = await req('POST', `/api/orders/purchase/${po.id}/receive`, {
    items: [{ lineId: po.items[1].lineId, productId: prod.id, qty: 30 }],
  }, tok);
  assert.equal(recvSea.status, 200, recvSea.text);
  assert.equal(recvSea.json.doc.items[0].price, 102);
  const sea3 = recvSea.json.arrival.shipModeSummary.find(x => x.mode === '船运');
  assert.equal(sea3.arrivedQty, 30);
  assert.equal(sea3.inTransitQty, 50);

  // 5) 非法运输方式拦截
  const badRes = await req('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-20',
    items: [{ productId: prod.id, unit: '台', qty: 5, price: 100, shipMode: '火箭运' }],
  }, tok);
  assert.equal(badRes.status, 400);

  // 6) 老单据（无 shipMode）兼容
  const legacyRes = await req('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-20',
    items: [{ productId: prod.id, unit: '台', qty: 5, price: 100 }],
  }, tok);
  assert.equal(legacyRes.status, 200, legacyRes.text);
  assert.equal(legacyRes.json.items[0].shipMode, undefined);
});
