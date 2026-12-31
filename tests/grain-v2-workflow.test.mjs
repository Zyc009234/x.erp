import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const NODE = process.execPath;
const PORT = 18949;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-grain-v2-'));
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
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: r.status, data };
}

test.before(async () => {
  srv = startServer(PORT, tmpDir);
  await srv.waitReady();
  const login = await req('POST', '/api/login', { username: 'admin', password: 'admin123' });
  assert.equal(login.status, 200);
  token = login.data.token;
  const modsAll = ['inventory', 'products', 'bom', 'production', 'projects', 'dashboard', 'sales', 'purchase', 'engineering', 'repairs', 'parties', 'finance', 'hr', 'reports', 'shipping', 'agri'];
  assert.equal((await req('PUT', '/api/settings', { modules: modsAll })).status, 200);
  assert.equal((await req('PUT', '/api/agri-approval', { farm: false, grain: false })).status, 200);
});

test.after(() => {
  if (srv) srv.stop();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('Grain v2 full workflow: vehicle -> multi-cat in -> dual-cust mixed out -> transport -> return -> confirm -> settle', async () => {
  // 0. Create grain product
  const pRes = await req('POST', '/api/products', {
    sku: 'GR-CORN-V2', name: '东北玉米', unit: 'kg', price: 2.6, cost: 2.1, category: '粮食'
  });
  assert.equal(pRes.status, 200);
  const prod = pRes.data;

  // 1. Vehicle with idCard & attachments (no forced freight fields)
  const vRes = await req('POST', '/api/grain-vehicles', {
    plateNo: '黑A88888', driver: '王师傅', phone: '13800138000',
    idCard: '230101198501011234', tareWeight: 15000,
    attachments: ['data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII='], note: '半挂车'
  });
  assert.equal(vRes.status, 200);
  assert.equal(vRes.data.idCard, '230101198501011234');
  assert.equal(vRes.data.attachments.length, 1);

  // 2. Multi-category inbound grain doc (烘干 + 代售)
  const inRes = await req('POST', '/api/graindocs', {
    dir: 'in', grainType: 'dry',
    categories: ['烘干', '代售'],
    productId: prod.id, farmerName: '张三农户',
    vehicleId: vRes.data.id, plateNo: '黑A88888', driverName: '王师傅', driverPhone: '13800138000',
    grossWeight: 65000, tareWeight: 15000, moisture: 14, stdMoisture: 14, impurity: 0,
    unitPrice: 2.2, freightFee: 0
  });
  assert.equal(inRes.status, 200);
  assert.deepEqual(inRes.data.categories, ['烘干', '代售']);
  assert.equal(inRes.data.category, '烘干、代售');
  assert.equal(inRes.data.netWeight, 50000);

  // 3. Outbound grain doc with dual customer (售粮方 + 粮站) & mixed splits (gross/tare/selfWeight)
  const outRes = await req('POST', '/api/graindocs', {
    dir: 'out', grainType: 'dry',
    productId: prod.id, farmerName: '混合售粮方', stationName: '中储粮一库',
    saleMode: 'mixed',
    vehicleId: vRes.data.id, plateNo: '黑A88888', driverName: '王师傅', driverPhone: '13800138000',
    grossWeight: 45000, tareWeight: 15000, moisture: 14, stdMoisture: 14, impurity: 0,
    unitPrice: 2.5, freightFee: 0,
    splits: [
      { customerName: '客户甲', grossWeight: 33000, tareWeight: 15000, selfWeight: 18000 },
      { customerName: '客户乙', grossWeight: 27000, tareWeight: 15000, selfWeight: 12000 }
    ]
  });
  assert.equal(outRes.status, 200);
  const outDoc = outRes.data;
  assert.equal(outDoc.stationName, '中储粮一库');
  assert.equal(outDoc.saleMode, 'mixed');
  assert.equal(outDoc.splits.length, 2);
  assert.equal(outDoc.netWeight, 30000);

  // 4. Confirmation MUST be blocked (409) before transport is approved
  const blockedConf = await req('POST', '/api/grain-confirmations', {
    confirmType: 'station', outDocId: outDoc.id, stationWeight: 29800, stationPrice: 2.52
  });
  assert.equal(blockedConf.status, 409);

  // 5. Transport create -> edit (otherFees + invoiceFee) -> approve -> batch-pay
  const trCreate = await req('POST', '/api/grain-transports', {
    docKind: 'out', docId: outDoc.id, vehicleId: vRes.data.id,
    feeMode: '按吨', unitFee: 50, weight: 30000,
    otherFees: [{ name: '压车费', amount: 200 }], invoiceFee: 100
  });
  assert.equal(trCreate.status, 200);
  assert.equal(trCreate.data.baseFee, 1500);
  assert.equal(trCreate.data.totalFee, 1800);

  const trEdit = await req('PUT', `/api/grain-transports/${trCreate.data.id}`, {
    otherFees: [{ name: '压车费', amount: 200 }, { name: '下车费', amount: 150 }],
    invoiceFee: 150
  });
  assert.equal(trEdit.status, 200);
  assert.equal(trEdit.data.totalFee, 2000);

  const trApp = await req('POST', `/api/grain-transports/${trCreate.data.id}/approve`, {});
  assert.equal(trApp.status, 200);
  assert.equal(trApp.data.status, '已审核');

  // Verify outbound doc received synced freightFee & transportNo
  const dataAfterTr = (await req('GET', '/api/data')).data.data;
  const syncedOut = dataAfterTr.grainDocs.find(d => d.id === outDoc.id);
  assert.equal(syncedOut.freightFee, 2000);
  assert.equal(syncedOut.transportNo, trCreate.data.no);

  const trBatchPay = await req('POST', '/api/grain-transports/batch-pay', {
    ids: [trCreate.data.id]
  });
  assert.equal(trBatchPay.status, 200);
  assert.equal(trBatchPay.data.count, 1);
  assert.equal(trBatchPay.data.totalPaid, 2000);

  // 6. Station confirmation & customer confirmation -> approve (auto stock adjustment for diffWeight = -200kg)
  const stConf = await req('POST', '/api/grain-confirmations', {
    confirmType: 'station', outDocId: outDoc.id,
    stationWeight: 29800, stationPrice: 2.52, otherFee: 100
  });
  assert.equal(stConf.status, 200);
  assert.equal(stConf.data.diffWeight, -200);
  assert.equal(stConf.data.freightFee, 2000);
  assert.equal(stConf.data.allocations.length, 2);

  // Duplicate station confirmation for same outDoc MUST be blocked (409)
  const dupConf = await req('POST', '/api/grain-confirmations', {
    confirmType: 'station', outDocId: outDoc.id, stationWeight: 29800, stationPrice: 2.52
  });
  assert.equal(dupConf.status, 409);

  // Customer confirmation for same outDoc is allowed (dual customer accounting)
  const cuConf = await req('POST', '/api/grain-confirmations', {
    confirmType: 'customer', outDocId: outDoc.id,
    stationWeight: 29800, stationPrice: 2.48, otherFee: 50
  });
  assert.equal(cuConf.status, 200);

  // Approve station confirmation -> triggers stock adjustment (+200kg back to stock because stationWeight < outWeight)
  const beforeStock = (await req('GET', '/api/data')).data.data.products.find(p => p.id === prod.id).stock;
  const stApp = await req('POST', `/api/grain-confirmations/${stConf.data.id}/approve`, {});
  assert.equal(stApp.status, 200);
  assert.equal(stApp.data.status, '已审核');
  assert.ok(stApp.data.adjStockDocNo, 'should create stock adjustment doc');
  const afterStock = (await req('GET', '/api/data')).data.data.products.find(p => p.id === prod.id).stock;
  assert.equal(afterStock - beforeStock, 200);

  // Approve customer confirmation (must NOT double-adjust stock)
  const cuApp = await req('POST', `/api/grain-confirmations/${cuConf.data.id}/approve`, {});
  assert.equal(cuApp.status, 200);
  const afterStock2 = (await req('GET', '/api/data')).data.data.products.find(p => p.id === prod.id).stock;
  assert.equal(afterStock2, afterStock);

  // 7. Grain return linked to outbound -> approve -> stock IN + lossWeight diff
  const retRes = await req('POST', '/api/grain-returns', {
    outDocId: outDoc.id, grossWeight: 44500, tareWeight: 15000, reason: '扦样退货'
  });
  assert.equal(retRes.status, 200);
  assert.equal(retRes.data.returnWeight, 29500);
  assert.equal(retRes.data.lossWeight, 500);

  const retApp = await req('POST', `/api/grain-returns/${retRes.data.id}/approve`, {});
  assert.equal(retApp.status, 200);
  assert.equal(retApp.data.status, '已入库');
  assert.ok(retApp.data.stockDocNo);
  const afterReturnStock = (await req('GET', '/api/data')).data.data.products.find(p => p.id === prod.id).stock;
  assert.equal(afterReturnStock - afterStock2, 29500);

  // 8. Grain summary settlement created from approved confirmationIds -> approve -> sign -> pay
  const gsRes = await req('POST', '/api/grain-settlements', {
    confirmationIds: [stConf.data.id], title: '中储粮一库汇总结算'
  });
  assert.equal(gsRes.status, 200);
  assert.deepEqual(gsRes.data.confirmNos, [stConf.data.no]);
  assert.equal(gsRes.data.allocations.length, 2);
  assert.equal(gsRes.data.allocations[0].confirmNo, stConf.data.no);

  const gsApp = await req('POST', `/api/grain-settlements/${gsRes.data.id}/approve`, {});
  assert.equal(gsApp.status, 200);
  const gsSig = await req('PUT', `/api/grain-settlements/${gsRes.data.id}/signature`, { signature: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=' });
  assert.equal(gsSig.status, 200);
  const gsPay = await req('POST', `/api/grain-settlements/${gsRes.data.id}/pay`, { amount: gsRes.data.totalAmount });
  assert.equal(gsPay.status, 200);
  assert.equal(gsPay.data.status, '已结算');

  // 9. Verify GET /api/data includes all 3 new collections (excluding seeded demo_ samples)
  const finalData = (await req('GET', '/api/data')).data.data;
  const nonDemo = arr => (Array.isArray(arr) ? arr : []).filter(x => !String(x?.id || '').startsWith('demo_'));
  assert.equal(nonDemo(finalData.grainTransports).length, 1);
  assert.equal(nonDemo(finalData.grainReturns).length, 1);
  assert.equal(nonDemo(finalData.grainConfirmations).length, 2);
});
