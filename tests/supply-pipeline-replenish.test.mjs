import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.js');
const INDEX_HTML = path.join(ROOT, 'src', 'index.html');

async function startServer(t, { extraEnv = {} } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-spr-'));
  const port = 48000 + Math.floor(Math.random() * 1500);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dataDir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '', ...extraEnv },
  });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString(); });
  const stop = async () => {
    if (child.exitCode === null) {
      await new Promise(resolve => {
        child.once('exit', resolve);
        try { child.kill('SIGTERM'); } catch { resolve(); }
        setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000);
      });
    }
  };
  t.after(async () => {
    await stop();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  });
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) { ready = true; break; } } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(ready, `server failed to start: ${stderr}`);
  const req = async (method, p, body, token) => {
    const h = { 'Content-Type': 'application/json' };
    if (token) h.Authorization = 'Bearer ' + token;
    const res = await fetch(base + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, data, text };
  };
  const login = async (username, password) => {
    const r = await req('POST', '/api/login', { username, password });
    assert.equal(r.status, 200, `login ${username} failed: ${r.text}`);
    return r.data.token;
  };
  const adminToken = await login('admin', 'admin123');
  return { req, login, adminToken, dataDir, base, stop };
}

const todayStr = () => {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

async function enableParcelAndShipment(req, token) {
  const m = await req('PUT', '/api/settings', { modules: ['dashboard', 'inventory', 'products', 'purchase', 'parties', 'finance'] }, token);
  assert.equal(m.status, 200, m.text);
  const r1 = await req('PUT', '/api/inbound-parcels/config', { enabled: true, supplierShipmentEnabled: true }, token);
  assert.equal(r1.status, 200, r1.text);
  const st = await req('POST', '/api/inbound-parcels/stations', { name: '总仓收货点', address: '1号门', kind: '终点站', sortOrder: 10 }, token);
  assert.equal(st.status, 200, st.text);
  return st.data.station || st.data;
}

function loadClientPipeline(dataSnap) {
  const html = fs.readFileSync(INDEX_HTML, 'utf8');
  const mMetrics = html.match(/function computePoLineShipmentMetrics\([\s\S]*?(?=\nfunction supplyPipelineCfg\(\))/);
  const mCfg = html.match(/function supplyPipelineCfg\(\)[\s\S]*?(?=\n\/\* ---------- 补货建议)/);
  assert.ok(mCfg, 'could not extract client supplyPipelineCfg/computeSupplyPipeline');
  const ctx = {
    db: { ...dataSnap.data, settings: dataSnap.settings },
    META: { defaultWh: 'w1' },
    isAdmin: () => true,
    can: () => true,
    whs: () => dataSnap.data.warehouses || [],
    byId: (arr, id) => (arr || []).find(x => x.id === id) || null,
    whQty: (p, wid) => !wid ? (+p.stock || 0) : (+(p.wh && p.wh[wid] != null ? p.wh[wid] : 0)),
    esc: s => String(s ?? ''),
    num: n => String(n ?? 0),
    badge: t => t,
    Math, Number, String, Array, Object, Map, Set,
  };
  vm.createContext(ctx);
  vm.runInContext((mMetrics ? mMetrics[0] + '\n' : '') + mCfg[0], ctx);
  return ctx.computeSupplyPipeline;
}

test('1. Core example: stock=5, approved-unshipped=50, shipped-unreceived=50 => pending=100, physical stock stays 5, low-stock alert preserved, pending-approval isolated, FE/BE parity', async t => {
  const { req, adminToken } = await startServer(t);
  await enableParcelAndShipment(req, adminToken);
  const supRes = await req('POST', '/api/suppliers', { name: '示例供应商A' }, adminToken);
  const sup = supRes.data.supplier || supRes.data;
  const pRes = await req('POST', '/api/products', { sku: 'SPR-EX1', name: '关键密封件', spec: 'S1', unit: '件', stock: 5, safety: 20, cost: 10 }, adminToken);
  const prod = pRes.data.product || pRes.data;

  const po1R = await req('POST', '/api/orders/purchase', { partyId: sup.id, supplierId: sup.id, date: todayStr(), items: [{ productId: prod.id, qty: 50, price: 10 }] }, adminToken);
  assert.equal(po1R.status, 200, po1R.text);
  const po1 = po1R.data;
  if (po1.status === '待审核') await req('POST', `/api/orders/purchase/${po1.id}/approve`, {}, adminToken);

  // PO2: approved, shipped 50 (in transit, not received yet)
  const po2R = await req('POST', '/api/orders/purchase', { partyId: sup.id, supplierId: sup.id, date: todayStr(), items: [{ productId: prod.id, qty: 50, price: 10 }] }, adminToken);
  assert.equal(po2R.status, 200, po2R.text);
  const po2 = po2R.data;
  if (po2.status === '待审核') await req('POST', `/api/orders/purchase/${po2.id}/approve`, {}, adminToken);
  const sh2 = await req('POST', '/api/supplier-shipments', {
    purchaseOrderId: po2.id,
    shipDate: todayStr(),
    items: [{ poLineIndex: 0, shippedQty: 50 }],
    packages: [{ trackingNo: 'YT-EX-002', pieces: 2 }],
  }, adminToken);
  assert.equal(sh2.status, 200, sh2.text);

  // PO3: pending approval 30 (must remain isolated!)
  await req('PUT', '/api/settings', { approve: { sales: false, purchase: true, stockDoc: false } }, adminToken);
  const po3R = await req('POST', '/api/orders/purchase', { partyId: sup.id, supplierId: sup.id, date: todayStr(), items: [{ productId: prod.id, qty: 30, price: 10 }] }, adminToken);
  assert.equal(po3R.status, 200, po3R.text);
  const po3 = po3R.data;
  assert.equal(po3.status, '待审核');

  const pipeRes = await req('GET', `/api/inventory/supply-pipeline?productId=${prod.id}`, undefined, adminToken);
  assert.equal(pipeRes.status, 200, pipeRes.text);
  const b = pipeRes.data.byProductId[prod.id];
  assert.equal(b.stock, 5); // Physical stock NEVER inflated
  assert.equal(b.isLowStock, true); // Physical low-stock alert PRESERVED!
  assert.equal(b.pendingApprovalQty, 30); // Independent!
  assert.equal(b.orderedUnshippedQty, 50); // PO1
  assert.equal(b.inTransitQty, 50); // PO2
  assert.equal(b.arrivedPendingStockInQty, 0);
  assert.equal(b.shippedUnreceivedQty, 50);
  assert.equal(b.cumulativePendingQty, 100); // ZERO double-counting!
  assert.equal(b.coverageTag, '在途');

  // FE/BE exact parity check
  const gd = (await req('GET', '/api/data', undefined, adminToken)).data;
  const fePipe = loadClientPipeline(gd)('');
  const fb = fePipe.byProductId[prod.id];
  assert.equal(fb.stock, b.stock);
  assert.equal(fb.pendingApprovalQty, b.pendingApprovalQty);
  assert.equal(fb.orderedUnshippedQty, b.orderedUnshippedQty);
  assert.equal(fb.inTransitQty, b.inTransitQty);
  assert.equal(fb.arrivedPendingStockInQty, b.arrivedPendingStockInQty);
  assert.equal(fb.cumulativePendingQty, b.cumulativePendingQty);
  assert.equal(fb.coverageTag, b.coverageTag);

  // Reject PO3 -> pendingApproval drops to 0
  const rejR = await req('POST', `/api/orders/purchase/${po3.id}/reject`, { reason: '测试取消' }, adminToken);
  assert.equal(rejR.status, 200, rejR.text);
  const pipeAfterVoid = (await req('GET', `/api/inventory/supply-pipeline?productId=${prod.id}`, undefined, adminToken)).data.byProductId[prod.id];
  assert.equal(pipeAfterVoid.pendingApprovalQty, 0);
  assert.equal(pipeAfterVoid.cumulativePendingQty, 100);
});

test('2. Full 200 -> 200 shipped -> arrived -> 199 received -> confirm_short_reship 1 -> reship 1 -> receive 1 & confirm_short_close', async t => {
  const { req, adminToken } = await startServer(t);
  const station = await enableParcelAndShipment(req, adminToken);
  const sup = (await req('POST', '/api/suppliers', { name: '示例供应商B' }, adminToken)).data;
  const prod = (await req('POST', '/api/products', { sku: 'SPR-200', name: '标准法兰', spec: 'DN50', unit: '件', stock: 0, safety: 10, cost: 5 }, adminToken)).data;

  const po = (await req('POST', '/api/orders/purchase', { partyId: sup.id || sup.supplier?.id, date: todayStr(), items: [{ productId: prod.id, qty: 200, price: 5 }] }, adminToken)).data;
  if (po.status === '待审核') await req('POST', `/api/orders/purchase/${po.id}/approve`, {}, adminToken);

  // Ship 200 (explicitly pass routeId so parcel is created)
  const rt = (await req('POST', '/api/inbound-parcels/routes', { name: '单站收货', stationIds: [station.id] }, adminToken)).data;
  const sh1R = await req('POST', '/api/supplier-shipments', {
    purchaseOrderId: po.id, shipDate: todayStr(), items: [{ poLineIndex: 0, shippedQty: 200 }],
    packages: [{ trackingNo: 'SF-200-A', pieces: 4, routeId: rt.id }],
  }, adminToken);
  assert.equal(sh1R.status, 200, sh1R.text);
  const sh1 = sh1R.data;
  assert.equal(sh1.parcelIds?.length, 1, JSON.stringify(sh1));

  // Confirm final station arrived (stock still 0, bucket moves inTransit -> arrivedPendingStockIn!)
  const conf = await req('POST', `/api/inbound-parcels/${sh1.parcelIds[0]}/confirm`, { stationId: station.id, pieces: 4, receiver: '仓管甲', entryMode: 'self' }, adminToken);
  assert.equal(conf.status, 200, conf.text);
  let b = (await req('GET', `/api/inventory/supply-pipeline?productId=${prod.id}`, undefined, adminToken)).data.byProductId[prod.id];
  assert.equal(b.stock, 0);
  assert.equal(b.inTransitQty, 0);
  assert.equal(b.arrivedPendingStockInQty, 200);
  assert.equal(b.coverageTag, '到货待入库');

  // Actual receive 199 via inbound stockdoc
  const in199 = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', date: todayStr(), srcOrderId: po.id,
    items: [{ productId: prod.id, qty: 199, unit: '件', price: 5, srcLine: 0 }],
  }, adminToken);
  assert.equal(in199.status, 200, in199.text);

  b = (await req('GET', `/api/inventory/supply-pipeline?productId=${prod.id}`, undefined, adminToken)).data.byProductId[prod.id];
  assert.equal(b.stock, 199);
  assert.equal(b.arrivedPendingStockInQty, 1);
  assert.equal(b.cumulativePendingQty, 1);

  // Confirm shortage 1 for reship -> re-opens unshipped=1
  const d1 = await req('POST', `/api/supplier-shipments/${sh1.id}/discrepancy`, { lineIndex: 0, shortQty: 1, action: 'confirm_short_reship', reason: '少发1件待补' }, adminToken);
  assert.equal(d1.status, 200, d1.text);
  b = (await req('GET', `/api/inventory/supply-pipeline?productId=${prod.id}`, undefined, adminToken)).data.byProductId[prod.id];
  assert.equal(b.orderedUnshippedQty, 1);
  assert.equal(b.arrivedPendingStockInQty, 0);
  assert.equal(b.cumulativePendingQty, 1);

  // Reship 1 -> receive 1 -> pipeline clears to 0
  const sh2 = await req('POST', '/api/supplier-shipments', {
    purchaseOrderId: po.id, shipDate: todayStr(), isReship: true, items: [{ poLineIndex: 0, shippedQty: 1 }],
    packages: [{ trackingNo: 'SF-200-RESHIP', pieces: 1 }],
  }, adminToken);
  assert.equal(sh2.status, 200, sh2.text);
  const in1 = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', date: todayStr(), srcOrderId: po.id,
    items: [{ productId: prod.id, qty: 1, unit: '件', price: 5, srcLine: 0 }],
  }, adminToken);
  assert.equal(in1.status, 200, in1.text);
  b = (await req('GET', `/api/inventory/supply-pipeline?productId=${prod.id}`, undefined, adminToken)).data.byProductId[prod.id];
  assert.equal(b.stock, 200);
  assert.equal(b.cumulativePendingQty, 0);
  assert.equal(b.coverageTag, '');

  // Test confirm_short_close closes discrepancy & open qty without changing stock
  const poC = (await req('POST', '/api/orders/purchase', { partyId: sup.id || sup.supplier?.id, date: todayStr(), items: [{ productId: prod.id, qty: 10, price: 5 }] }, adminToken)).data;
  if (poC.status === '待审核') await req('POST', `/api/orders/purchase/${poC.id}/approve`, {}, adminToken);
  const shC = (await req('POST', '/api/supplier-shipments', { purchaseOrderId: poC.id, shipDate: todayStr(), items: [{ poLineIndex: 0, shippedQty: 10 }], packages: [{ trackingNo: 'SF-CLOSE', pieces: 1 }] }, adminToken)).data;
  await req('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: todayStr(), srcOrderId: poC.id, items: [{ productId: prod.id, qty: 8, unit: '件', price: 5, srcLine: 0 }] }, adminToken);
  const closeRes = await req('POST', `/api/supplier-shipments/${shC.id}/discrepancy`, { lineIndex: 0, shortQty: 2, action: 'confirm_short_close', reason: '协商退差不补发' }, adminToken);
  assert.equal(closeRes.status, 200, closeRes.text);
  b = (await req('GET', `/api/inventory/supply-pipeline?productId=${prod.id}`, undefined, adminToken)).data.byProductId[prod.id];
  assert.equal(b.stock, 208); // Physical stock untouched by close!
  assert.equal(b.cumulativePendingQty, 0);
});

test('3. Multi-shipment PO discrepancy attribution (not double-counted!), explicit over-ship, multi-wh & multi-unit, shipment module OFF, scope isolation', async t => {
  const { req, login, adminToken } = await startServer(t);
  await enableParcelAndShipment(req, adminToken);
  const sup = (await req('POST', '/api/suppliers', { name: '多仓供应商' }, adminToken)).data;
  const w2 = (await req('POST', '/api/warehouses', { name: '分仓二', code: 'W2' }, adminToken)).data;
  const prod = (await req('POST', '/api/products', {
    sku: 'SPR-MU', name: '多单位阀门', spec: 'V1', unit: '件', stock: 0, safety: 50, cost: 10,
    units: [{ name: '箱', rate: 10, price: 150 }],
  }, adminToken)).data;

  // PO1: 20 箱 (= 200 件) to w1, split across 2 shipments (100 + 100), receive 199 => PO discrepancy=1 unattributed!
  const po1R = await req('POST', '/api/orders/purchase', {
    partyId: sup.id, supplierId: sup.id, storeId: 'w1', date: todayStr(),
    items: [{ productId: prod.id, unit: '箱', qty: 20, price: 100 }],
  }, adminToken);
  assert.equal(po1R.status, 200, po1R.text);
  const po1 = po1R.data;
  if (po1.status === '待审核') await req('POST', `/api/orders/purchase/${po1.id}/approve`, {}, adminToken);

  const s1a = await req('POST', '/api/supplier-shipments', { purchaseOrderId: po1.id, shipDate: todayStr(), items: [{ poLineIndex: 0, shippedQty: 10, shipUnit: '箱' }], packages: [{ trackingNo: 'M-1A', pieces: 1 }] }, adminToken);
  assert.equal(s1a.status, 200, s1a.text);
  const s1b = await req('POST', '/api/supplier-shipments', { purchaseOrderId: po1.id, shipDate: todayStr(), items: [{ poLineIndex: 0, shippedQty: 10, shipUnit: '箱' }], packages: [{ trackingNo: 'M-1B', pieces: 1 }] }, adminToken);
  assert.equal(s1b.status, 200, s1b.text);

  // Over-shipment rejected by default (409), allowed with explicit flag + reason
  const overBlocked = await req('POST', '/api/supplier-shipments', { purchaseOrderId: po1.id, shipDate: todayStr(), items: [{ poLineIndex: 0, shippedQty: 5 }], packages: [{ trackingNo: 'M-OV1', pieces: 1 }] }, adminToken);
  assert.equal(overBlocked.status, 409);
  const overOk = await req('POST', '/api/supplier-shipments', { purchaseOrderId: po1.id, shipDate: todayStr(), allowOverShip: true, overShipReason: '供应商多发5件备品', items: [{ poLineIndex: 0, shippedQty: 5 }], packages: [{ trackingNo: 'M-OV2', pieces: 1 }] }, adminToken);
  assert.equal(overOk.status, 200, overOk.text);

  // Receive 199 => PO discrepancy = 205 - 199 = 6 across 3 shipments => unattributed per shipment, KPI counts 1 unique PO!
  await req('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: todayStr(), srcOrderId: po1.id, wh: 'w1', items: [{ productId: prod.id, qty: 199, unit: '件', price: 10, srcLine: 0 }] }, adminToken);
  const shipList = (await req('GET', `/api/supplier-shipments?purchaseOrderId=${po1.id}`, undefined, adminToken)).data;
  assert.equal(shipList.items.length, 3);
  assert.equal(shipList.kpis.discrepancy, 1, 'KPI must count unique POs with discrepancy, NOT duplicate per shipment!');
  assert.equal(shipList.kpis.discrepancyShipments, 3);
  for (const sr of shipList.items) {
    assert.equal(sr.poDiscrepancyQty, 6);
    assert.equal(sr.discrepancyAttribution, 'po_level_unattributed');
    assert.equal(sr.shipmentDiscrepancyQty, null);
    assert.equal(sr.poOverShipQty, 5);
  }

  // PO2: 30 件 to 分仓二 (unshipped)
  const po2 = (await req('POST', '/api/orders/purchase', { partyId: sup.id, storeId: w2.id, date: todayStr(), items: [{ productId: prod.id, unit: '件', qty: 30, price: 10 }] }, adminToken)).data;
  if (po2.status === '待审核') await req('POST', `/api/orders/purchase/${po2.id}/approve`, {}, adminToken);

  // Multi-warehouse reconciliation: w1 + w2 === all
  const pAll = (await req('GET', `/api/inventory/supply-pipeline?productId=${prod.id}`, undefined, adminToken)).data.byProductId[prod.id];
  const pW1 = (await req('GET', `/api/inventory/supply-pipeline?wh=w1&productId=${prod.id}`, undefined, adminToken)).data.byProductId[prod.id];
  const pW2 = (await req('GET', `/api/inventory/supply-pipeline?wh=${w2.id}&productId=${prod.id}`, undefined, adminToken)).data.byProductId[prod.id];
  assert.equal(pW1.cumulativePendingQty, 1); // 200 - 199 (overShip 5 stays separate!)
  assert.equal(pW1.overShipQty, 5);
  assert.equal(pW2.cumulativePendingQty, 30);
  assert.equal(pAll.cumulativePendingQty, pW1.cumulativePendingQty + pW2.cumulativePendingQty);

  // Warehouse scope isolation: user restricted to w2 cannot see w1 PO
  const rRole = (await req('POST', '/api/roles', { name: '二仓查看员', perms: ['inv.view', 'purchase'] }, adminToken)).data;
  const uRes = await req('POST', '/api/users', { username: 'w2_only', password: 'Password123!', name: '二仓员', roleId: rRole.id }, adminToken);
  assert.equal(uRes.status, 200, uRes.text);
  const uId = (uRes.data.user || uRes.data).id;
  const scRes = await req('PUT', '/api/settings/wh-scopes', { roles: {}, users: { [uId]: { mode: 'selected', whIds: [w2.id], defaultWh: w2.id } } }, adminToken);
  assert.equal(scRes.status, 200, scRes.text);
  const w2Tok = await login('w2_only', 'Password123!');
  const w2View = (await req('GET', `/api/inventory/supply-pipeline?productId=${prod.id}`, undefined, w2Tok)).data.byProductId[prod.id];
  assert.equal(w2View.cumulativePendingQty, 30);
  assert.equal(w2View.approvedOrders.length, 1);
  assert.equal(w2View.approvedOrders[0].whId, w2.id);

  // Turn Supplier Shipment OFF -> open qty still shown, labeled shipStatusUnknown (NOT orderedUnshipped!)
  await req('PUT', '/api/inbound-parcels/config', { enabled: false, supplierShipmentEnabled: false }, adminToken);
  const offPipe = (await req('GET', `/api/inventory/supply-pipeline?productId=${prod.id}`, undefined, adminToken)).data;
  assert.equal(offPipe.supplierShipmentEnabled, false);
  const offB = offPipe.byProductId[prod.id];
  assert.equal(offB.orderedUnshippedQty, 0);
  assert.equal(offB.shipStatusUnknownQty, 31);
  assert.equal(offB.cumulativePendingQty, 31);
  assert.equal(offB.coverageTag, '已审未收');

  // supplyPipelineConfig persistence + backup/restore
  const setCfg = await req('PUT', '/api/settings', { supplyPipelineConfig: { showPipelineTags: true, showPurchaseOpenHint: false, replenishIncludePendingApproval: true } }, adminToken);
  assert.equal(setCfg.status, 200, setCfg.text);
  const bk = await req('GET', '/api/backup', undefined, adminToken);
  const srv2 = await startServer(t);
  await srv2.req('POST', '/api/restore', bk.data, srv2.adminToken);
  const gd2 = await srv2.req('GET', '/api/data', undefined, srv2.adminToken);
  assert.deepEqual(gd2.data.settings.supplyPipelineConfig, { showPipelineTags: true, showPurchaseOpenHint: false, replenishIncludePendingApproval: true });
});
