import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const NODE = process.execPath;
const PORT = 18945;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-fb5-'));
const baseUrl = `http://127.0.0.1:${PORT}`;
let srv = null;
let token = '';

function startServer(port, dataDir) {
  const proc = spawn(NODE, [path.join(ROOT, 'src', 'server.js'), '--port', String(port), '--data', dataDir], {
    env: { ...process.env, TZ: 'Asia/Shanghai' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  proc.stdout.on('data', d => { logs += d.toString(); });
  proc.stderr.on('data', d => { logs += d.toString(); });
  return {
    proc,
    async waitReady() {
      for (let i = 0; i < 80; i++) {
        try { const r = await fetch(`http://127.0.0.1:${port}/api/ping`); if (r.ok) return; } catch {}
        await new Promise(r => setTimeout(r, 150));
      }
      throw new Error('Server did not start: ' + logs);
    },
    stop() { try { proc.kill('SIGTERM'); } catch {} }
  };
}

async function req(method, url, body) {
  const r = await fetch(baseUrl + url, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: 'Bearer ' + token } : {})
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}

test.before(async () => {
  srv = startServer(PORT, tmpDir);
  await srv.waitReady();
  const login = await req('POST', '/api/login', { username: 'admin', password: 'admin123' });
  assert.equal(login.status, 200);
  token = login.json.token;
  const modsAll = ['inventory', 'products', 'bom', 'production', 'projects', 'dashboard', 'sales', 'purchase', 'engineering', 'repairs', 'parties', 'finance', 'hr', 'reports', 'shipping', 'agri'];
  assert.equal((await req('PUT', '/api/settings', { modules: modsAll })).status, 200);
});

test.after(() => {
  if (srv) srv.stop();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('#210 前端所有 UUID 生成均经由 safeUUID() 兼容 HTTP 非安全上下文', () => {
  const html = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');
  assert.ok(html.includes('function safeUUID()'));
  const stripped = html
    .replace(/function safeUUID\(\)\s*\{[\s\S]*?\n\}/, '')
    .replace(/typeof safeUUID\s*===\s*'function'\s*\?\s*safeUUID\(\)\s*:\s*crypto\.randomUUID\(\)/g, '');
  const rawCalls = [...stripped.matchAll(/crypto\.randomUUID\s*\(/g)];
  assert.equal(rawCalls.length, 0, '不允许出现未受 safeUUID() 保护的裸 crypto.randomUUID() 调用');
});

test('#203 允许小数商品支持最多 4 位小数入库、出库与盘点', async () => {
  const pRes = await req('POST', '/api/products', { name: '精密原料', unit: 'kg', cost: 100, price: 200, stock: 0, dec: true });
  assert.equal(pRes.status, 200);
  const prod = pRes.json;

  // 4 位小数入库单
  const docIn = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '其他入库', date: '2026-12-05',
    items: [{ productId: prod.id, qty: 1.2345, price: 100 }]
  });
  assert.equal(docIn.status, 200, JSON.stringify(docIn.json));

  // 超过 4 位小数拒绝
  const docBad = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '其他入库', date: '2026-12-05',
    items: [{ productId: prod.id, qty: 1.23456, price: 100 }]
  });
  assert.equal(docBad.status, 400);

  // 4 位小数出库单
  const docOut = await req('POST', '/api/stockdocs', {
    dir: 'out', type: '其他出库', date: '2026-12-05',
    items: [{ productId: prod.id, qty: 0.2345 }]
  });
  assert.equal(docOut.status, 200, JSON.stringify(docOut.json));

  // 4 位小数盘点单（实盘 1.5678，盘盈精确为 +0.5678，库存精确为 1.5678）
  const ck = await req('POST', '/api/checkdocs', { scope: '全部商品', productIds: [prod.id] });
  assert.equal(ck.status, 200, JSON.stringify(ck.json));
  const ckPost = await req('POST', `/api/checkdocs/${ck.json.id}/post`, {
    lines: [{ productId: prod.id, counted: 1.5678 }]
  });
  assert.equal(ckPost.status, 200, JSON.stringify(ckPost.json));
  assert.equal(ckPost.json.lines[0].diff, 0.5678);
  const dataAfter = await req('GET', '/api/data');
  assert.equal(dataAfter.json.data.products.find(x => x.id === prod.id).stock, 1.5678);
});

test('#202 生产订单、工程结算单支持安全删除', async () => {
  const mat = (await req('POST', '/api/products', { name: '原料X', unit: '个', cost: 10, price: 20, stock: 100 })).json;
  const fin = (await req('POST', '/api/products', { name: '成品Y', unit: '个', cost: 20, price: 50, stock: 0 })).json;
  const bom = await req('PUT', `/api/products/${fin.id}/bom`, { lines: [{ productId: mat.id, qty: 2 }] });
  assert.equal(bom.status, 200, JSON.stringify(bom.json));

  const po = await req('POST', '/api/production-orders', { productId: fin.id, qty: 5, date: '2026-12-05', idempotencyKey: 'fb5-po-1' });
  assert.equal(po.status, 200, JSON.stringify(po.json));
  const delPo = await req('DELETE', `/api/production-orders/${po.json.id}`);
  assert.equal(delPo.status, 200);

  const eg = await req('POST', '/api/engjobs', {
    name: '测试水电工程', date: '2026-12-05',
    items: [{ productId: mat.id, qty: 2, price: 20 }],
    labors: [{ name: '人工', days: 1, rate: 300, amount: 300 }],
    miscs: []
  });
  assert.equal(eg.status, 200, JSON.stringify(eg.json));
  const delEg = await req('DELETE', `/api/engjobs/${eg.json.id}`);
  assert.equal(delEg.status, 200, JSON.stringify(delEg.json));
  const boot = await req('GET', '/api/data');
  const matAfter = boot.json.data.products.find(p => p.id === mat.id);
  assert.equal(matAfter.stock, 100, '删除工程单后已扣材料应自动冲回库存');
});

test('#200 维修自定义故障话术、常用收费项预设及配件保修期', async () => {
  const cfg = await req('PUT', '/api/settings', {
    repairFaultChips: ['屏幕不亮', '电源烧毁'],
    repairServicePresets: [{ name: '上门费用', amount: 50, warranty: '无', note: '市区' }]
  });
  assert.equal(cfg.status, 200);
  const p = (await req('POST', '/api/products', { name: 'U盘', unit: '个', cost: 30, price: 88, stock: 10 })).json;
  const rp = await req('POST', '/api/repairs', {
    deviceName: '台式机', date: '2026-12-05',
    parts: [{ productId: p.id, qty: 1, price: 88, warranty: '一年 / 365天' }],
    serviceItems: [{ name: '安装系统', amount: 10, warranty: '30天' }]
  });
  assert.equal(rp.status, 200, JSON.stringify(rp.json));
  assert.equal(rp.json.parts[0].warranty, '一年 / 365天');
  const upd = await req('PUT', `/api/repairs/${rp.json.id}`, { updatePartPrice: { index: 0, price: 80, warranty: '两年' } });
  assert.equal(upd.status, 200);
  assert.equal(upd.json.parts[0].warranty, '两年');
  assert.equal(upd.json.parts[0].price, 80);
});

test('#205 车辆管理、烘干结算（会计审核→出纳支付）与粮食汇总结算单（预结算编辑→审核→签字→结算）', async () => {
  await req('PUT', '/api/agri-approval', { farm: false, grain: false });
  const veh = await req('POST', '/api/grain-vehicles', { plateNo: '川ACW129', driver: '刘开荣', phone: '13800001111', feeMode: '按吨', unitFee: 50, taxFee: 10, otherFee: 20 });
  assert.equal(veh.status, 200, JSON.stringify(veh.json));

  const prod = (await req('POST', '/api/products', { name: '中晚籼稻谷', unit: 'kg', cost: 2.4, price: 2.6, stock: 5000 })).json;
  const gIn = await req('POST', '/api/graindocs', {
    dir: 'in', category: '烘干', date: '2026-12-05', farmerName: '农户甲', productId: prod.id,
    vehicleId: veh.json.id, plateNo: '川ACW129', grossWeight: 3000, tareWeight: 1000, moisture: 20, stdMoisture: 14, impurity: 1, unitPrice: 2.44
  });
  assert.equal(gIn.status, 200, JSON.stringify(gIn.json));
  assert.equal(gIn.json.vehicleId, veh.json.id);

  // 出库关联多张入库单
  const gOut = await req('POST', '/api/graindocs', {
    dir: 'out', date: '2026-12-05', farmerName: '储备粮直属库', productId: prod.id,
    linkedInDocIds: [gIn.json.id], grossWeight: 2500, tareWeight: 1000, moisture: 13.5, stdMoisture: 14, impurity: 1, unitPrice: 2.685
  });
  assert.equal(gOut.status, 200, JSON.stringify(gOut.json));
  assert.deepEqual(gOut.json.linkedInDocIds, [gIn.json.id]);

  // 烘干结算：新建 -> 未审核禁止支付 -> 会计审核 -> 出纳支付
  const ds = await req('POST', '/api/drying-settlements', { docIds: [gIn.json.id], rateUnit: '元/吨', rate: 60, extraFee: 10 });
  assert.equal(ds.status, 200, JSON.stringify(ds.json));
  assert.equal(ds.json.totalWetWeight, 2000);
  assert.equal(ds.json.totalAmount, 130);
  assert.equal((await req('POST', `/api/drying-settlements/${ds.json.id}/pay`, {})).status, 400);
  assert.equal((await req('POST', `/api/drying-settlements/${ds.json.id}/approve`, {})).status, 200);
  const dsPay = await req('POST', `/api/drying-settlements/${ds.json.id}/pay`, {});
  assert.equal(dsPay.status, 200);
  assert.equal(dsPay.json.status, '已结算');

  // 粮食汇总结算单：新建 -> 修改预结算 -> 会计审核 -> 签字 -> 出纳结算
  const gs = await req('POST', '/api/grain-settlements', {
    docIds: [gOut.json.id], title: '12月储备粮汇总', stationWeight: 1500, stationPrice: 2.685, deductPct: 1,
    allocations: [{ customerName: '客户A', selfWeight: 1500, ratio: 1, allocWeight: 1485, unitPrice: 2.685, freightFee: 0, settleAmount: 3987.23 }]
  });
  assert.equal(gs.status, 200, JSON.stringify(gs.json));
  const gsEdit = await req('PUT', `/api/grain-settlements/${gs.json.id}`, {
    allocations: [{ customerName: '客户A', selfWeight: 1500, ratio: 1, allocWeight: 1485, unitPrice: 2.685, freightFee: 87.23, settleAmount: 3900 }]
  });
  assert.equal(gsEdit.status, 200);
  assert.equal(gsEdit.json.totalAmount, 3900);
  assert.equal((await req('POST', `/api/grain-settlements/${gs.json.id}/approve`, {})).status, 200);
  const PNG_1X1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN90AAAAASUVORK5CYII=';
  assert.equal((await req('PUT', `/api/grain-settlements/${gs.json.id}/signature`, { signature: PNG_1X1 })).status, 200);
  const gsPay = await req('POST', `/api/grain-settlements/${gs.json.id}/pay`, {});
  assert.equal(gsPay.status, 200);
  assert.equal(gsPay.json.status, '已结算');

  // 校验 GET /api/data 正确返回车辆、烘干结算、粮食汇总结算单
  const snap = await req('GET', '/api/data');
  assert.equal(snap.status, 200);
  assert.ok(snap.json.data.grainVehicles.some(v => v.id === veh.json.id), 'GET /api/data 必须返回已登记车辆');
  assert.ok(snap.json.data.dryingSettlements.some(s => s.id === ds.json.id), 'GET /api/data 必须返回烘干结算单');
  assert.ok(snap.json.data.grainSettlements.some(s => s.id === gs.json.id), 'GET /api/data 必须返回粮食汇总结算单');
});
