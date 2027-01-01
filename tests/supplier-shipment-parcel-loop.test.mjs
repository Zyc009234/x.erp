import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import net from 'node:net';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'src/server.js');
const PW = 'TestPassword123!';

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
    srv.on('error', reject);
  });
}

async function waitPing(base) {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) return; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error('Server failed to start: ' + base);
}

async function startMocks(t) {
  const kdnCalls = [];
  const kd100Calls = [];
  const KDN_KEY = 'MOCK_KDN_SECRET_9999';
  const KD100_KEY = 'MOCK_KD100_SECRET_8888';
  const KD100_CUST = 'MOCK_CUST_7777';

  const kdnSrv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const params = new URLSearchParams(raw);
      const data = JSON.parse(params.get('RequestData') || '{}');
      kdnCalls.push({ url: req.url, data });
      let resp = { Success: true, State: '2', Traces: [{ AcceptTime: '2026-12-30 10:00:00', AcceptStation: '快递鸟测试在途' }] };
      if (String(data.LogisticCode).includes('DELIV')) {
        resp = { Success: true, State: '3', Traces: [{ AcceptTime: '2026-12-30 12:00:00', AcceptStation: '快递鸟测试已签收' }] };
      } else if (String(data.LogisticCode).includes('FAIL')) {
        resp = { Success: false, Reason: `认证失败 ${KDN_KEY}` };
      } else if (String(data.LogisticCode).includes('EMPTY')) {
        resp = { Success: true, State: '0', Traces: [] };
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(resp));
    });
  });

  const kd100Srv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const params = new URLSearchParams(raw);
      const customer = params.get('customer') || '';
      const sign = params.get('sign') || '';
      const paramStr = params.get('param') || '{}';
      const expectedSign = crypto.createHash('md5').update(paramStr + KD100_KEY + KD100_CUST, 'utf8').digest('hex').toUpperCase();
      const param = JSON.parse(paramStr);
      kd100Calls.push({ url: req.url, customer, sign, expectedSign, param });
      let resp = {
        result: true, returnCode: '200', message: 'ok', state: '0',
        data: [{ ftime: '2026-12-30 11:00:00', context: '快递100测试在途' }],
      };
      if (sign !== expectedSign) {
        resp = { result: false, returnCode: '403', message: `签名错误 ${KD100_KEY}` };
      } else if (String(param.num).includes('DELIV')) {
        resp = {
          result: true, returnCode: '200', message: 'ok', state: '3',
          data: [{ ftime: '2026-12-30 14:00:00', context: '快递100测试已签收' }],
        };
      } else if (String(param.num).includes('FAIL')) {
        resp = { result: false, returnCode: '502', message: `查询失败 ${KD100_KEY}` };
      } else if (String(param.num).includes('EMPTY')) {
        resp = { result: true, returnCode: '200', message: 'ok', state: '0', data: [] };
      } else if (String(param.num).includes('DIFF')) {
        resp = { result: true, returnCode: '200', message: 'ok', state: '2', data: [{ ftime: '2026-12-30 15:00:00', context: '疑难件待核实' }] };
      }
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(resp));
    });
  });

  await new Promise(r => kdnSrv.listen(0, '127.0.0.1', r));
  await new Promise(r => kd100Srv.listen(0, '127.0.0.1', r));
  t.after(() => { kdnSrv.close(); kd100Srv.close(); });

  return {
    kdnBase: `http://127.0.0.1:${kdnSrv.address().port}`,
    kd100Base: `http://127.0.0.1:${kd100Srv.address().port}`,
    kdnCalls,
    kd100Calls,
    KDN_KEY,
    KD100_KEY,
    KD100_CUST,
  };
}

async function startServer(t, { dataDir = null, extraEnv = {} } = {}) {
  const ownDir = !dataDir;
  const dir = dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-ssloop-'));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const proc = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1', '--no-open'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      TZ: 'Asia/Shanghai',
      ERP_DATA: dir,
      ERP_HOST: '127.0.0.1',
      XERP_NO_DEMO: '1',
      XERP_ADMIN_PASSWORD: PW,
      XERP_STATS_URL: '',
      XERP_FEEDBACK_URL: '',
      XERP_CLOUD_URL: '',
      ...extraEnv,
    },
  });
  let closed = false;
  const stop = async () => {
    if (closed) return;
    closed = true;
    proc.kill('SIGTERM');
    await new Promise(r => {
      proc.once('exit', r);
      setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} r(); }, 2000);
    });
    if (ownDir) fs.rmSync(dir, { recursive: true, force: true });
  };
  t.after(stop);
  await waitPing(base);

  const req = async (method, p, body, tok = '') => {
    const r = await fetch(base + p, {
      method,
      headers: {
        ...(tok ? { Authorization: 'Bearer ' + tok } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: r.status, data, text };
  };
  const ok = async (m, p, b, tok) => {
    const r = await req(m, p, b, tok);
    assert.equal(r.status, 200, `${m} ${p} -> ${r.status}: ${r.text}`);
    return r.data;
  };
  const token = (await ok('POST', '/api/login', { username: 'admin', password: PW })).token;
  return { base, dir, req, ok, token, stop };
}

test('1. Default switches OFF preserve legacy behavior and block disabled APIs', async t => {
  const h = await startServer(t);
  const cfg = await h.ok('GET', '/api/inbound-parcels/config', undefined, h.token);
  assert.equal(cfg.enabled, false);
  assert.equal(cfg.supplierShipmentEnabled, false);
  assert.equal(cfg.trackingQuery.provider, 'manual');
  assert.equal(cfg.trackingQuery.autoQueryEnabled, false);

  const r1 = await h.req('GET', '/api/supplier-shipments', undefined, h.token);
  assert.equal(r1.status, 400);
  const r2 = await h.req('GET', '/api/supplier-shipments/po-summary', undefined, h.token);
  assert.equal(r2.status, 400);

  const data = await h.ok('GET', '/api/data', undefined, h.token);
  assert.deepEqual(data.data.supplierShipments, [], 'empty when switch OFF');
  assert.equal(data.settings.kuaidi100.hasKey, false);
  assert.equal(data.settings.kuaidi100.key, undefined, 'secret never leaked');
});

test('2. Full supplier shipment + 200/199 discrepancy + reship + parcel receipt + edit/withdraw protection', async t => {
  const h = await startServer(t);
  await h.ok('PUT', '/api/settings', {
    modules: ['dashboard', 'inventory', 'products', 'purchase', 'parties', 'finance'],
  }, h.token);
  await h.ok('PUT', '/api/inbound-parcels/config', {
    enabled: true,
    supplierShipmentEnabled: true,
    trackingQuery: { provider: 'manual', autoQueryEnabled: false },
  }, h.token);

  const st1 = await h.ok('POST', '/api/inbound-parcels/stations', { name: '中转站A', kind: '中转站', sortOrder: 10 }, h.token);
  const st2 = await h.ok('POST', '/api/inbound-parcels/stations', { name: '总仓终点', kind: '终点站', sortOrder: 20 }, h.token);
  const rt = await h.ok('POST', '/api/inbound-parcels/routes', { name: '双站标准', stationIds: [st1.id, st2.id] }, h.token);

  const sup = await h.ok('POST', '/api/suppliers', { name: '测试供应商甲' }, h.token);
  const prodA = await h.ok('POST', '/api/products', { sku: 'SS-A', name: '物料A', unit: '个', cost: 10, price: 20 }, h.token);
  const prodB = await h.ok('POST', '/api/products', { sku: 'SS-B', name: '物料B', unit: '箱', cost: 50, price: 80 }, h.token);
  const po = await h.ok('POST', '/api/orders/purchase', {
    supplierId: sup.id,
    partyId: sup.id,
    date: '2026-12-30',
    items: [
      { productId: prodA.id, qty: 200, price: 10 },
      { productId: prodB.id, qty: 50, price: 50 },
    ],
  }, h.token);
  await h.ok('POST', `/api/orders/purchase/${po.id}/approve`, {}, h.token);

  // Check initial PO summary: 未发货
  const sm0 = await h.ok('GET', `/api/supplier-shipments/po-summary/${po.id}`, undefined, h.token);
  assert.equal(sm0.shipStatus, '未发货');
  assert.equal(sm0.unshippedQty, 250);

  // Urge unshipped PO
  const urge = await h.ok('POST', '/api/supplier-shipments/urge', { purchaseOrderId: po.id, note: '本周急用' }, h.token);
  assert.equal(urge.ok, true);
  assert.match(urge.text, /物料A.*200/);

  // Shipment 1: 200 of Item A across 2 packages via SF (courier)
  const ss1 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: po.id,
    shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 200 }],
    packages: [
      { trackingNo: 'SF100001', carrier: '顺丰', pieces: 2, routeId: rt.id },
      { trackingNo: 'SF100002', carrier: '顺丰', pieces: 1, routeId: rt.id },
    ],
  }, h.token);
  assert.equal(ss1.parcelIds.length, 2);
  assert.equal(ss1.totalPieces, 3);
  assert.equal(ss1.totalShippedQty, 200);

  // Overship rejected (409)
  const overRes = await h.req('POST', '/api/supplier-shipments', {
    purchaseOrderId: po.id,
    items: [{ poLineIndex: 0, shippedQty: 1 }],
    packages: [{ trackingNo: 'SF999999', carrier: '顺丰', pieces: 1 }],
  }, h.token);
  assert.equal(overRes.status, 409);

  // Duplicate tracking rejected (409)
  const dupRes = await h.req('POST', '/api/supplier-shipments', {
    purchaseOrderId: po.id,
    items: [{ poLineIndex: 1, shippedQty: 10 }],
    packages: [{ trackingNo: 'SF100001', carrier: '顺丰', pieces: 1 }],
  }, h.token);
  assert.equal(dupRes.status, 409);

  // Shipment 2: 30 of Item B via non-courier 同城货运 with plateNo
  const cfg = await h.ok('GET', '/api/inbound-parcels/config', undefined, h.token);
  const cityMode = cfg.transportModes.find(m => m.supportsCarrierQuery === false);
  const ss2 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: po.id,
    shipDate: '2026-12-30',
    items: [{ poLineIndex: 1, shippedQty: 30 }],
    packages: [{ transportModeId: cityMode.id, plateNo: '粤B12345', pieces: 4, routeId: rt.id }],
  }, h.token);
  assert.equal(ss2.poShipStatus, '部分发货');
  assert.equal(ss2.poUnshippedQty, 20);

  // Confirm edit & withdraw work on untouched Shipment 2 -> releases unshipped qty & withdraws linked parcel
  const ss2Edit = await h.ok('PUT', `/api/supplier-shipments/${ss2.id}`, {
    items: [{ poLineIndex: 1, shippedQty: 25 }],
  }, h.token);
  assert.equal(ss2Edit.totalShippedQty, 25);
  await h.ok('POST', `/api/supplier-shipments/${ss2.id}/withdraw`, { reason: '司机未发车' }, h.token);
  const smAfterW = await h.ok('GET', `/api/supplier-shipments/po-summary/${po.id}`, undefined, h.token);
  assert.equal(smAfterW.lines[1].unshippedQty, 50);

  // Verify parcels from withdrawn shipment are excluded from active pending receipts
  const pAfterW = await h.ok('GET', '/api/inbound-parcels', undefined, h.token);
  const wp = pAfterW.items.find(x => x.id === ss2.parcelIds[0]);
  assert.equal(wp.status, '已撤回');

  // Confirm both stops on BOTH parcels of Shipment 1 -> stock MUST still be 0 & finance unchanged!
  for (const pid of ss1.parcelIds) {
    await h.ok('POST', `/api/inbound-parcels/${pid}/confirm`, { stationId: st1.id, entryMode: 'self', receiver: '门卫', pieces: 1 }, h.token);
    await h.ok('POST', `/api/inbound-parcels/${pid}/confirm`, { stationId: st2.id, entryMode: 'self', receiver: '仓管', pieces: 1 }, h.token);
  }
  const dAfterRecv = await h.ok('GET', '/api/data', undefined, h.token);
  assert.equal(dAfterRecv.data.products.find(p => p.id === prodA.id).stock || 0, 0, 'terminal receipt MUST NOT change stock');
  assert.equal((dAfterRecv.data.finance || []).length, 0, 'terminal receipt MUST NOT create finance record');

  // Confirmed shipment cannot be silently edited or withdrawn
  const blkEdit = await h.req('PUT', `/api/supplier-shipments/${ss1.id}`, { items: [{ poLineIndex: 0, shippedQty: 150 }] }, h.token);
  assert.equal(blkEdit.status, 409);
  const blkWith = await h.req('POST', `/api/supplier-shipments/${ss1.id}/withdraw`, { reason: '误操作' }, h.token);
  assert.equal(blkWith.status, 409);

  // Warehouse receives 199 of 200 on PO -> discrepancy = 1!
  const whId = dAfterRecv.meta.defaultWh || dAfterRecv.data.warehouses[0].id;
  await h.ok('POST', `/api/orders/purchase/${po.id}/inbound`, {
    wh: whId,
    date: '2026-12-30',
    items: [{ productId: prodA.id, qty: 199 }],
  }, h.token);
  const smDisc = await h.ok('GET', `/api/supplier-shipments/po-summary/${po.id}`, undefined, h.token);
  assert.equal(smDisc.lines[0].receivedQty, 199);
  assert.equal(smDisc.lines[0].discrepancyQty, 1);
  assert.equal(smDisc.hasDiscrepancy, true);

  // Resolve discrepancy as confirm_short_reship -> re-opens 1 shippable without touching stock/finance
  await h.ok('POST', `/api/supplier-shipments/${ss1.id}/discrepancy`, {
    lineIndex: 0, shortQty: 1, action: 'confirm_short_reship', reason: '200发199收，少1件补发',
  }, h.token);
  const smReopen = await h.ok('GET', `/api/supplier-shipments/po-summary/${po.id}`, undefined, h.token);
  assert.equal(smReopen.lines[0].unshippedQty, 1);

  // Reship 1 item with new waybill -> receive 1 -> total 200/200 received!
  const ss3 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: po.id,
    isReship: true,
    shipDate: '2026-12-31',
    items: [{ poLineIndex: 0, shippedQty: 1 }],
    packages: [{ trackingNo: 'SF100003', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  assert.equal(ss3.isReship, true);
  await h.ok('POST', `/api/orders/purchase/${po.id}/inbound`, {
    wh: whId,
    date: '2026-12-31',
    items: [{ productId: prodA.id, qty: 1 }],
  }, h.token);
  const smDone = await h.ok('GET', `/api/supplier-shipments/po-summary/${po.id}`, undefined, h.token);
  assert.equal(smDone.lines[0].receivedQty, 200);
  assert.equal(smDone.lines[0].discrepancyQty, 0);
  assert.equal(smDone.lines[0].unshippedQty, 0);

  // Check filters on GET /api/supplier-shipments (includeWithdrawn, orderNo, lastStation)
  const fWith = await h.ok('GET', '/api/supplier-shipments?includeWithdrawn=1', undefined, h.token);
  assert.equal(fWith.items.length, 3);
  const fDone = await h.ok('GET', '/api/supplier-shipments?transportStatus=' + encodeURIComponent('终点已签收'), undefined, h.token);
  assert.equal(fDone.items.length, 1);
  assert.equal(fDone.items[0].id, ss1.id);
});

test('3. Multi-provider (manual/kdn/kuaidi100), Dot P1 #2 empty-scope fix, Dot P2 edit trace reset & archive', async t => {
  const mocks = await startMocks(t);
  const h = await startServer(t, {
    extraEnv: { XERP_KDN_BASE: mocks.kdnBase, XERP_KD100_BASE: mocks.kd100Base },
  });
  await h.ok('PUT', '/api/inbound-parcels/config', {
    enabled: true,
    trackingQuery: { provider: 'manual', autoQueryEnabled: false, domesticPlanEnabled: true, internationalPlanEnabled: false, minIntervalMinutes: 60, dailyQuota: 20, maxFailRetries: 2 },
  }, h.token);
  await h.ok('POST', '/api/inbound-parcels/stations', { name: '终点', kind: '终点站', sortOrder: 10 }, h.token);

  const p1 = await h.ok('POST', '/api/inbound-parcels', { trackingNo: 'ZTO111', carrier: '中通' }, h.token);
  const p2 = await h.ok('POST', '/api/inbound-parcels', { trackingNo: 'ZTO_DELIV_222', carrier: '中通' }, h.token);
  await h.ok('POST', '/api/inbound-parcels', { trackingNo: 'ZTO333', carrier: '中通' }, h.token);
  await h.ok('POST', '/api/inbound-parcels', { trackingNo: 'ZTO444', carrier: '中通' }, h.token);
  await h.ok('POST', '/api/inbound-parcels', { trackingNo: 'ZTO555', carrier: '中通' }, h.token);

  // Manual provider makes ZERO external calls
  const manRes = await h.ok('POST', `/api/inbound-parcels/${p1.id}/query-tracking`, { force: true }, h.token);
  assert.equal(manRes.skipped, true);
  assert.equal(manRes.status, '未配置');
  assert.equal(mocks.kdnCalls.length, 0);
  assert.equal(mocks.kd100Calls.length, 0);

  // Configure KDNiao & switch strictly to 'kdn'
  await h.ok('PUT', '/api/settings/kdn', { ebid: 'E1234', key: mocks.KDN_KEY }, h.token);
  await h.ok('PUT', '/api/inbound-parcels/config', { trackingQuery: { provider: 'kdn' } }, h.token);

  // Dot P1 #2: Empty-scope batch query MUST NOT touch the 5 unrelated parcels!
  const empty1 = await h.ok('POST', '/api/inbound-parcels/query-tracking/batch', { parcelIds: [] }, h.token);
  assert.equal(empty1.emptyScope, true);
  assert.equal(empty1.queried, 0);
  const empty2 = await h.ok('POST', '/api/inbound-parcels/query-tracking/batch', {}, h.token);
  assert.equal(empty2.emptyScope, true);
  const empty3 = await h.ok('POST', '/api/inbound-parcels/query-tracking/batch', { filter: { q: 'NON_EXISTENT_999' } }, h.token);
  assert.equal(empty3.emptyScope, true);
  assert.equal(mocks.kdnCalls.length, 0, 'ZERO external calls on empty scope');

  // Switch strictly to 'kuaidi100' without credentials -> MUST NOT silently fall back to KDNiao!
  await h.ok('PUT', '/api/inbound-parcels/config', { trackingQuery: { provider: 'kuaidi100' } }, h.token);
  const noKd100 = await h.ok('POST', `/api/inbound-parcels/${p1.id}/query-tracking`, { force: true }, h.token);
  assert.equal(noKd100.skipped, true);
  assert.equal(noKd100.status, '未配置');
  assert.equal(mocks.kdnCalls.length, 0, 'MUST NOT silently fall back to KDNiao');

  // Configure Kuaidi100 & verify secret stripped in GET /api/settings/kuaidi100 and /api/data
  const saved = await h.ok('PUT', '/api/settings/kuaidi100', { customer: mocks.KD100_CUST, key: mocks.KD100_KEY }, h.token);
  assert.equal(saved.configured, true);
  assert.equal(saved.hasKey, true);
  assert.equal(saved.key, undefined);
  const testConn = await h.ok('POST', '/api/settings/kuaidi100/test', {}, h.token);
  assert.equal(testConn.ok, true);

  // Query p1 & p2 via Kuaidi100 (verifies exact official MD5 uppercase signature!)
  const r1 = await h.ok('POST', `/api/inbound-parcels/${p1.id}/query-tracking`, { force: true }, h.token);
  assert.equal(r1.ok, true);
  assert.equal(r1.provider, 'kuaidi100');
  assert.equal(r1.status, '运输中');
  const lastCall = mocks.kd100Calls[mocks.kd100Calls.length - 1];
  assert.equal(lastCall.sign, lastCall.expectedSign);
  assert.equal(lastCall.param.com, 'zhongtong');

  const r2 = await h.ok('POST', `/api/inbound-parcels/${p2.id}/query-tracking`, { force: true }, h.token);
  assert.equal(r2.status, '承运商签收');
  assert.equal(r2.parcel.status, '待签收', 'external delivery never auto-completes station receipt');

  // Dot P2: Editing p1 trackingNo archives old traces into trackingHistory & resets status so old trace NEVER pollutes new waybill
  const p1Edited = await h.ok('PUT', `/api/inbound-parcels/${p1.id}`, { trackingNo: 'ZTO_NEW_111' }, h.token);
  assert.equal(p1Edited.trackingNo, 'ZTO_NEW_111');
  assert.equal(p1Edited.carrierTraces.length, 0);
  assert.equal(p1Edited.carrierTrackingStatus, '未查询');
  assert.equal(p1Edited.trackingHistory.length, 1);
  assert.equal(p1Edited.trackingHistory[0].trackingNo, 'ZTO111');
  assert.equal(p1Edited.trackingHistory[0].carrierTraces.length, 1);

  // Verify secret scrubbed on failed Kuaidi100 response
  const pFail = await h.ok('POST', '/api/inbound-parcels', { trackingNo: 'ZTO_FAIL_999', carrier: '中通' }, h.token);
  const rFail = await h.ok('POST', `/api/inbound-parcels/${pFail.id}/query-tracking`, { force: true }, h.token);
  assert.equal(rFail.ok, false);
  assert.ok(!String(rFail.reason).includes(mocks.KD100_KEY), 'API key must be scrubbed');

  // Confirm batch query with explicit filter queries ONLY matching parcel
  mocks.kd100Calls.length = 0;
  const fBatch = await h.ok('POST', '/api/inbound-parcels/query-tracking/batch', { filter: { q: 'ZTO333' }, force: true }, h.token);
  assert.equal(fBatch.emptyScope, false);
  assert.equal(fBatch.queried, 1);
  assert.equal(mocks.kd100Calls.length, 1);
  assert.equal(mocks.kd100Calls[0].param.num, 'ZTO333');
});

test('4. Dot P1 #1: Server-side auto-poll scheduler runs on timer, stops on quota/delivered/retries, persists across restart', async t => {
  const mocks = await startMocks(t);
  const sharedDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-ss-poll-'));
  t.after(() => fs.rmSync(sharedDir, { recursive: true, force: true }));

  const h1 = await startServer(t, {
    dataDir: sharedDir,
    extraEnv: { XERP_KDN_BASE: mocks.kdnBase, XERP_PARCEL_POLL_TICK_MS: '150' },
  });
  await h1.ok('PUT', '/api/settings/kdn', { ebid: 'EPOLL', key: mocks.KDN_KEY }, h1.token);
  await h1.ok('PUT', '/api/inbound-parcels/config', {
    enabled: true,
    trackingQuery: { provider: 'kdn', autoQueryEnabled: true, domesticPlanEnabled: true, minIntervalMinutes: 60, dailyQuota: 5, maxFailRetries: 2 },
  }, h1.token);
  await h1.ok('POST', '/api/inbound-parcels/stations', { name: '终点', kind: '终点站', sortOrder: 10 }, h1.token);
  await h1.ok('POST', '/api/inbound-parcels', { trackingNo: 'ZTO_AUTO_1', carrier: '中通' }, h1.token);
  await h1.ok('POST', '/api/inbound-parcels', { trackingNo: 'ZTO_DELIV_AUTO_2', carrier: '中通' }, h1.token);

  // Wait for real timer tick to execute auto-poll!
  let st1 = null;
  for (let i = 0; i < 30; i++) {
    await new Promise(r => setTimeout(r, 120));
    st1 = await h1.ok('GET', '/api/inbound-parcels/auto-poll/status', undefined, h1.token);
    if (st1.usage.used >= 2) break;
  }
  assert.ok(st1.state.totalRuns >= 1, 'scheduler must have run automatically on timer');
  assert.equal(st1.usage.used, 2, 'must have queried both eligible parcels once');
  const callsAfterRun1 = mocks.kdnCalls.length;
  assert.equal(callsAfterRun1, 2);

  // Wait extra ticks -> minIntervalMinutes & delivered stop condition must prevent re-querying!
  await new Promise(r => setTimeout(r, 400));
  assert.equal(mocks.kdnCalls.length, 2, 'must not re-query inside minIntervalMinutes or after delivered');
  await h1.stop();

  // Restart server on SAME dataDir -> persistent usage & lastCarrierQueryAt prevent duplicate querying!
  const h2 = await startServer(t, {
    dataDir: sharedDir,
    extraEnv: { XERP_KDN_BASE: mocks.kdnBase, XERP_PARCEL_POLL_TICK_MS: '150' },
  });
  await new Promise(r => setTimeout(r, 400));
  const st2 = await h2.ok('GET', '/api/inbound-parcels/auto-poll/status', undefined, h2.token);
  assert.equal(st2.usage.used, 2, 'usage must persist across restart');
  assert.equal(mocks.kdnCalls.length, 2, 'must not double-query across restart');
});

test('Branch 3 (Z 20:49): received 67/67, partial 100/50, pending-approval excluded, and in-transit 50 shows 0 discrepancy (FE/BE parity)', async t => {
  const vm = await import('node:vm');
  const h = await startServer(t);
  await h.ok('PUT', '/api/settings', {
    modules: ['dashboard', 'inventory', 'products', 'purchase', 'parties', 'finance'],
    orderApprove: { purchase: true, sales: false },
  }, h.token);
  await h.ok('PUT', '/api/inbound-parcels/config', {
    enabled: true,
    supplierShipmentEnabled: true,
    trackingQuery: { provider: 'manual', autoQueryEnabled: false },
  }, h.token);
  const st = await h.ok('POST', '/api/inbound-parcels/stations', { name: '总仓收货口', kind: '终点站', sortOrder: 10 }, h.token);
  const rt = await h.ok('POST', '/api/inbound-parcels/routes', { name: '直达总仓', stationIds: [st.id] }, h.token);
  const sup = await h.ok('POST', '/api/suppliers', { name: '测试供方Z3' }, h.token);
  const pA = await h.ok('POST', '/api/products', { sku: 'Z3-A', name: '物料甲', unit: '件', cost: 10 }, h.token);
  const pB = await h.ok('POST', '/api/products', { sku: 'Z3-B', name: '物料乙', unit: '件', cost: 20 }, h.token);
  const pC = await h.ok('POST', '/api/products', { sku: 'Z3-C', name: '物料丙', unit: '件', cost: 30 }, h.token);
  const pD = await h.ok('POST', '/api/products', { sku: 'Z3-D', name: '物料丁', unit: '件', cost: 40 }, h.token);
  const d0 = await h.ok('GET', '/api/data', undefined, h.token);
  const whId = d0.meta.defaultWh || d0.data.warehouses[0].id;

  const html = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');
  const psStart = html.indexOf('function poShipStats(po)');
  const psEnd = html.indexOf('const SS_STATUS_COLOR =');
  assert.ok(psStart > 0 && psEnd > psStart);
  const evalPoShipStats = (po, snap) => {
    const ctx = { db: { ...snap.data, settings: snap.settings } };
    vm.createContext(ctx);
    vm.runInContext(html.slice(psStart, psEnd), ctx);
    return ctx.poShipStats(po);
  };

  // 1) PO 67/67 directly received (0 shipments) -> unshipped=0, shipStatus='已收齐', discrepancy=0
  const po67 = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-31', items: [{ productId: pA.id, qty: 67, price: 10 }] }, h.token);
  await h.ok('POST', `/api/orders/purchase/${po67.id}/approve`, {}, h.token);
  await h.ok('POST', `/api/orders/purchase/${po67.id}/inbound`, { wh: whId, date: '2026-12-31', items: [{ productId: pA.id, qty: 67 }] }, h.token);
  const sm67 = await h.ok('GET', `/api/supplier-shipments/po-summary/${po67.id}`, undefined, h.token);
  assert.equal(sm67.unshippedQty, 0);
  assert.equal(sm67.receivedQty, 67);
  assert.equal(sm67.shipStatus, '已收齐');
  assert.equal(sm67.discrepancyQty, 0);

  // 2) PO 100/50 directly partially received (0 shipments) -> unshipped=50 (NOT 100!), shipStatus='部分已收', discrepancy=0
  const po100 = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-31', items: [{ productId: pB.id, qty: 100, price: 20 }] }, h.token);
  await h.ok('POST', `/api/orders/purchase/${po100.id}/approve`, {}, h.token);
  await h.ok('POST', `/api/orders/purchase/${po100.id}/inbound`, { wh: whId, date: '2026-12-31', items: [{ productId: pB.id, qty: 50 }] }, h.token);
  const sm100 = await h.ok('GET', `/api/supplier-shipments/po-summary/${po100.id}`, undefined, h.token);
  assert.equal(sm100.unshippedQty, 50);
  assert.equal(sm100.receivedQty, 50);
  assert.equal(sm100.shipStatus, '部分已收');
  assert.equal(sm100.discrepancyQty, 0);

  // 3) Pending-approval PO (80) -> excluded from po-summary list, unshipped=0, shipStatus='待审核', ship/urge return 400
  const poPend = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-31', items: [{ productId: pC.id, qty: 80, price: 30 }] }, h.token);
  assert.equal(poPend.status, '待审核');
  const smPend = await h.ok('GET', `/api/supplier-shipments/po-summary/${poPend.id}`, undefined, h.token);
  assert.equal(smPend.shipStatus, '待审核');
  assert.equal(smPend.unshippedQty, 0);
  const listPend = await h.ok('GET', '/api/supplier-shipments/po-summary', undefined, h.token);
  assert.ok(!listPend.items.some(x => x.purchaseOrderId === poPend.id), 'pending-approval PO MUST be excluded from unshipped list');
  assert.equal((await h.req('POST', '/api/supplier-shipments', { purchaseOrderId: poPend.id, shipDate: '2026-12-31', items: [{ poLineIndex: 0, shippedQty: 10 }] }, h.token)).status, 400);
  assert.equal((await h.req('POST', '/api/supplier-shipments/urge', { purchaseOrderId: poPend.id }, h.token)).status, 400);

  // 4) PO 50 shipped in transit (parcel NOT confirmed arrived, received=0) -> discrepancyQty=0!
  const po50 = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-31', items: [{ productId: pD.id, qty: 50, price: 40 }] }, h.token);
  await h.ok('POST', `/api/orders/purchase/${po50.id}/approve`, {}, h.token);
  await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: po50.id, shipDate: '2026-12-31',
    items: [{ poLineIndex: 0, shippedQty: 50 }],
    packages: [{ trackingNo: 'Z3-TRANSIT-50', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  const sm50 = await h.ok('GET', `/api/supplier-shipments/po-summary/${po50.id}`, undefined, h.token);
  assert.equal(sm50.inTransitShippedQty, 50);
  assert.equal(sm50.discrepancyQty, 0, 'in-transit unarrived 50 MUST NOT show shortage discrepancy');
  assert.equal(sm50.hasDiscrepancy, false);
  const discOnly = await h.ok('GET', '/api/supplier-shipments?discrepancyOnly=1', undefined, h.token);
  assert.equal(discOnly.items.length, 0);
  assert.equal(discOnly.kpis.discrepancy, 0);

  // 5) Split shipment: PO 100, 50 arrived & received 50 + 50 in transit -> discrepancyQty=0!
  const poSplit = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-31', items: [{ productId: pD.id, qty: 100, price: 40 }] }, h.token);
  await h.ok('POST', `/api/orders/purchase/${poSplit.id}/approve`, {}, h.token);
  const sArr = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poSplit.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 50 }],
    packages: [{ trackingNo: 'Z3-SPLIT-1', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  await h.ok('POST', `/api/inbound-parcels/${sArr.parcelIds[0]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 1 }, h.token);
  await h.ok('POST', `/api/orders/purchase/${poSplit.id}/inbound`, { wh: whId, date: '2026-12-31', items: [{ productId: pD.id, qty: 50 }] }, h.token);
  await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poSplit.id, shipDate: '2026-12-31',
    items: [{ poLineIndex: 0, shippedQty: 50 }],
    packages: [{ trackingNo: 'Z3-SPLIT-2', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  const smSplit = await h.ok('GET', `/api/supplier-shipments/po-summary/${poSplit.id}`, undefined, h.token);
  assert.equal(smSplit.arrivedShippedQty, 50);
  assert.equal(smSplit.inTransitShippedQty, 50);
  assert.equal(smSplit.receivedQty, 50);
  assert.equal(smSplit.discrepancyQty, 0);
  assert.equal(smSplit.hasDiscrepancy, false);

  // Verify FE poShipStats parity for ALL 5 POs
  const snap = await h.ok('GET', '/api/data', undefined, h.token);
  for (const [poId, sm] of [[po67.id, sm67], [po100.id, sm100], [poPend.id, smPend], [po50.id, sm50], [poSplit.id, smSplit]]) {
    const poObj = snap.data.purchases.find(x => x.id === poId);
    const fe = evalPoShipStats(poObj, snap);
    assert.equal(fe.shipStatus, sm.shipStatus, `${poObj.no} shipStatus`);
    assert.equal(fe.unshippedQty, sm.unshippedQty, `${poObj.no} unshippedQty`);
    assert.equal(fe.discrepancyQty, sm.discrepancyQty, `${poObj.no} discrepancyQty`);
    assert.equal(fe.inTransitQty, sm.inTransitShippedQty, `${poObj.no} inTransitQty`);
  }
});

test('Branch 3 (Z 22:02): direct receive 20 before ship 50 in transit (30/50/0 parity), multi-parcel partial arrival, legacy & restricted FE fallbacks', async t => {
  const vm = await import('node:vm');
  const h = await startServer(t);
  await h.ok('PUT', '/api/settings', {
    modules: ['dashboard', 'inventory', 'products', 'purchase', 'parties', 'finance'],
    orderApprove: { purchase: true, sales: false },
  }, h.token);
  await h.ok('PUT', '/api/inbound-parcels/config', {
    enabled: true,
    supplierShipmentEnabled: true,
    trackingQuery: { provider: 'manual', autoQueryEnabled: false },
  }, h.token);
  const st = await h.ok('POST', '/api/inbound-parcels/stations', { name: 'Z22收货口', kind: '终点站', sortOrder: 10 }, h.token);
  const rt = await h.ok('POST', '/api/inbound-parcels/routes', { name: 'Z22直达', stationIds: [st.id] }, h.token);
  const sup = await h.ok('POST', '/api/suppliers', { name: 'Z22供应商' }, h.token);
  const p1 = await h.ok('POST', '/api/products', { sku: 'Z22-A', name: '轴承Z22', unit: '件', cost: 10, safety: 10 }, h.token);
  const p2 = await h.ok('POST', '/api/products', { sku: 'Z22-B', name: '法兰Z22', unit: '件', cost: 20, safety: 10 }, h.token);
  const p3 = await h.ok('POST', '/api/products', { sku: 'Z22-C', name: '阀门Z22', unit: '件', cost: 30, safety: 10 }, h.token);
  const d0 = await h.ok('GET', '/api/data', undefined, h.token);
  const whId = d0.meta.defaultWh || d0.data.warehouses[0].id;

  const html = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');
  const psStart = html.indexOf('function poShipStats(po)');
  const psEnd = html.indexOf('const SS_STATUS_COLOR =');
  const mStart = html.indexOf('function computePoLineShipmentMetrics(');
  const mEnd = html.indexOf('function supplyPipelineCfg()');
  const pipeStart = html.indexOf('function computeSupplyPipeline(');
  const pipeEnd = html.indexOf('\n/* ---------- 补货建议');
  assert.ok(psStart > 0 && psEnd > psStart && mStart > 0 && mEnd > mStart && pipeStart > 0 && pipeEnd > pipeStart);

  const evalPoShipStatsStandalone = (po, snap, overrideStockDocs) => {
    const ctx = { db: { ...snap.data, settings: snap.settings, ...(overrideStockDocs ? { stockDocs: overrideStockDocs } : {}) } };
    vm.createContext(ctx);
    vm.runInContext(html.slice(psStart, psEnd), ctx);
    return ctx.poShipStats(po);
  };
  const evalPoShipStatsShared = (po, snap, overrideStockDocs) => {
    const ctx = { db: { ...snap.data, settings: snap.settings, ...(overrideStockDocs ? { stockDocs: overrideStockDocs } : {}) } };
    vm.createContext(ctx);
    vm.runInContext(html.slice(mStart, mEnd) + '\n' + html.slice(psStart, psEnd), ctx);
    return ctx.poShipStats(po);
  };
  const evalClientPipeline = (snap, pid) => {
    const ctx = {
      db: { ...snap.data, settings: snap.settings },
      META: { defaultWh: whId },
      isAdmin: () => true,
      can: () => true,
      whs: () => snap.data.warehouses || [],
      byId: (arr, id) => (arr || []).find(x => x.id === id) || null,
      whQty: (p, wid) => !wid ? (+p.stock || 0) : (+(p.wh && p.wh[wid] != null ? p.wh[wid] : 0)),
      esc: s => String(s ?? ''),
      num: n => String(n ?? 0),
      badge: t => t,
      Math, Number, String, Array, Object, Map, Set,
    };
    vm.createContext(ctx);
    vm.runInContext(html.slice(mStart, mEnd) + '\nfunction supplyPipelineCfg(){return {showPipelineTags:true,showPurchaseOpenHint:true,replenishIncludePendingApproval:false};}\n' + html.slice(pipeStart, pipeEnd), ctx);
    return ctx.computeSupplyPipeline('', { productId: pid }).byProductId[pid];
  };

  // === Scenario 1: PO 100 -> direct receive 20 -> ship 50 in transit ===
  const po1 = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-31', items: [{ productId: p1.id, qty: 100, price: 10 }] }, h.token);
  await h.ok('POST', `/api/orders/purchase/${po1.id}/approve`, {}, h.token);
  const rec20 = await h.ok('POST', `/api/orders/purchase/${po1.id}/inbound`, { wh: whId, date: '2026-12-31', items: [{ productId: p1.id, qty: 20 }] }, h.token);
  const rec20DocId = rec20.lastStockDocId;
  await new Promise(r => setTimeout(r, 20));
  const sh50 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: po1.id, shipDate: '2026-12-31',
    items: [{ poLineIndex: 0, shippedQty: 50 }],
    packages: [{ trackingNo: 'Z22-S1-50', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  assert.ok(Array.isArray(sh50.priorStockDocIds) && sh50.priorStockDocIds.includes(rec20DocId), `expected ${rec20DocId} in ${JSON.stringify(sh50.priorStockDocIds)}`);
  assert.equal(sh50.priorLineReceived[0], 20);

  const sm1 = await h.ok('GET', `/api/supplier-shipments/po-summary/${po1.id}`, undefined, h.token);
  assert.equal(sm1.unshippedQty, 30, 'PO 100, direct rec 20, ship 50 -> unshipped=30');
  assert.equal(sm1.inTransitShippedQty, 50, 'inTransit=50');
  assert.equal(sm1.arrivedPendingStockInQty, 0);
  assert.equal(sm1.unreceivedQty, 80);
  assert.equal(sm1.directReceivedQty, 20);
  assert.equal(sm1.shipmentReceivedQty, 0);
  assert.equal(sm1.discrepancyQty, 0, 'must NOT report false shortage');
  assert.equal(sm1.shipStatus, '部分发货');

  const pipe1 = (await h.ok('GET', `/api/inventory/supply-pipeline?productId=${p1.id}`, undefined, h.token)).byProductId[p1.id];
  assert.equal(pipe1.orderedUnshippedQty, 30);
  assert.equal(pipe1.inTransitQty, 50);
  assert.equal(pipe1.arrivedPendingStockInQty, 0);
  assert.equal(pipe1.cumulativePendingQty, 80);
  assert.equal(pipe1.approvedOrders[0].poDiscrepancyQty, 0);

  // Verify ALL frontend paths match: shared, standalone, computeSupplyPipeline, AND restricted user without db.stockDocs!
  const snap1 = await h.ok('GET', '/api/data', undefined, h.token);
  const po1Obj = snap1.data.purchases.find(x => x.id === po1.id);
  for (const [lbl, fe] of [
    ['shared', evalPoShipStatsShared(po1Obj, snap1)],
    ['standalone', evalPoShipStatsStandalone(po1Obj, snap1)],
    ['restricted(no stockDocs)', evalPoShipStatsShared(po1Obj, snap1, [])],
    ['standalone restricted(no stockDocs)', evalPoShipStatsStandalone(po1Obj, snap1, [])],
  ]) {
    assert.equal(fe.unshippedQty, 30, `${lbl} unshippedQty`);
    assert.equal(fe.inTransitQty, 50, `${lbl} inTransitQty`);
    assert.equal(fe.arrivedPendingStockInQty, 0, `${lbl} arrivedPendingStockInQty`);
    assert.equal(fe.discrepancyQty, 0, `${lbl} discrepancyQty`);
    assert.equal(fe.directReceivedQty, 20, `${lbl} directReceivedQty`);
    assert.equal(fe.shipStatus, '部分发货', `${lbl} shipStatus`);
  }
  const fePipe1 = evalClientPipeline(snap1, p1.id);
  assert.equal(fePipe1.orderedUnshippedQty, 30);
  assert.equal(fePipe1.inTransitQty, 50);
  assert.equal(fePipe1.arrivedPendingStockInQty, 0);
  assert.equal(fePipe1.approvedOrders[0].poDiscrepancyQty, 0);

  // Legacy shipment simulation (without priorStockDocIds/priorLineReceived) uses createdAt fallback
  const snapLegacy = structuredClone(snap1);
  for (const s of snapLegacy.data.supplierShipments) {
    if (s.id === sh50.id) { delete s.priorStockDocIds; delete s.priorLineReceived; }
  }
  const feLeg = evalPoShipStatsShared(snapLegacy.data.purchases.find(x => x.id === po1.id), snapLegacy);
  assert.equal(feLeg.unshippedQty, 30, 'legacy createdAt fallback unshipped=30');
  assert.equal(feLeg.inTransitQty, 50, 'legacy createdAt fallback inTransit=50');
  assert.equal(feLeg.discrepancyQty, 0, 'legacy createdAt fallback discrepancy=0');

  // Editing untouched shipment 50 -> 15 allowed (direct rec 20 is NOT shipment-received!)
  const edit15 = await h.ok('PUT', `/api/supplier-shipments/${sh50.id}`, { items: [{ poLineIndex: 0, shippedQty: 15 }] }, h.token);
  assert.equal(edit15.totalShippedQty, 15);
  await h.ok('PUT', `/api/supplier-shipments/${sh50.id}`, { items: [{ poLineIndex: 0, shippedQty: 50 }] }, h.token);

  // Shipping 31 must be rejected (409), shipping 30 must succeed (200)
  const over31 = await h.req('POST', '/api/supplier-shipments', {
    purchaseOrderId: po1.id, shipDate: '2026-12-31',
    items: [{ poLineIndex: 0, shippedQty: 31 }],
    packages: [{ trackingNo: 'Z22-OVER31', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  assert.equal(over31.status, 409, 'shipping 31 when unshipped=30 must fail 409');

  // Voiding prior direct-receive stockDoc restores unshippedQty=50
  const voidR = await h.ok('POST', `/api/stockdocs/${rec20DocId}/void`, { reason: '撤回测试' }, h.token);
  assert.equal(voidR.status, '已作废');
  const smAfterVoid = await h.ok('GET', `/api/supplier-shipments/po-summary/${po1.id}`, undefined, h.token);
  assert.equal(smAfterVoid.unshippedQty, 50);
  assert.equal(smAfterVoid.inTransitShippedQty, 50);
  assert.equal(smAfterVoid.discrepancyQty, 0);

  // Re-receive 20 directly (before sh50? no, create fresh PO for arrival+shortage test) -> test shipment arriving + receiving 49 => disc=1
  await h.ok('POST', `/api/inbound-parcels/${sh50.parcelIds[0]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 1 }, h.token);
  await h.ok('POST', `/api/orders/purchase/${po1.id}/inbound`, { wh: whId, date: '2026-12-31', items: [{ productId: p1.id, qty: 49 }] }, h.token);
  const smArr49 = await h.ok('GET', `/api/supplier-shipments/po-summary/${po1.id}`, undefined, h.token);
  assert.equal(smArr49.discrepancyQty, 1);
  assert.equal(smArr49.arrivedPendingStockInQty, 1);
  assert.equal(smArr49.unshippedQty, 50);

  // === Scenario 2: Multi-parcel single shipment partial arrival (P1 arrived + receive 50, P2 in transit) ===
  const po2 = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-31', items: [{ productId: p2.id, qty: 100, price: 20 }] }, h.token);
  await h.ok('POST', `/api/orders/purchase/${po2.id}/approve`, {}, h.token);
  const sh2 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: po2.id, shipDate: '2026-12-31',
    items: [{ poLineIndex: 0, shippedQty: 100 }],
    packages: [
      { trackingNo: 'Z22-MP-1', carrier: '顺丰', pieces: 1, routeId: rt.id },
      { trackingNo: 'Z22-MP-2', carrier: '顺丰', pieces: 1, routeId: rt.id },
    ],
  }, h.token);
  await h.ok('POST', `/api/inbound-parcels/${sh2.parcelIds[0]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 1 }, h.token);
  await h.ok('POST', `/api/orders/purchase/${po2.id}/inbound`, { wh: whId, date: '2026-12-31', items: [{ productId: p2.id, qty: 50 }] }, h.token);
  const smMp1 = await h.ok('GET', `/api/supplier-shipments/po-summary/${po2.id}`, undefined, h.token);
  assert.equal(smMp1.discrepancyQty, 0, 'multi-parcel partial arrival with remaining in transit MUST NOT report shortage');
  assert.equal(smMp1.inTransitShippedQty, 50);
  assert.equal(smMp1.arrivedPendingStockInQty, 0);
  const discMp = await h.ok('GET', `/api/supplier-shipments?purchaseOrderId=${po2.id}&discrepancyOnly=1`, undefined, h.token);
  assert.equal(discMp.items.length, 0);
  const snap2 = await h.ok('GET', '/api/data', undefined, h.token);
  const feMp = evalPoShipStatsShared(snap2.data.purchases.find(x => x.id === po2.id), snap2);
  assert.equal(feMp.discrepancyQty, 0);
  assert.equal(feMp.inTransitQty, 50);
  const pipeMp = evalClientPipeline(snap2, p2.id);
  assert.equal(pipeMp.inTransitQty, 50);
  assert.equal(pipeMp.approvedOrders[0].poDiscrepancyQty, 0);

  // Confirm P2 arrived too -> now arrivedPending=50, discrepancy=50
  await h.ok('POST', `/api/inbound-parcels/${sh2.parcelIds[1]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 1 }, h.token);
  const smMp2 = await h.ok('GET', `/api/supplier-shipments/po-summary/${po2.id}`, undefined, h.token);
  assert.equal(smMp2.arrivedPendingStockInQty, 50);
  assert.equal(smMp2.discrepancyQty, 50);
  await h.ok('POST', `/api/orders/purchase/${po2.id}/inbound`, { wh: whId, date: '2026-12-31', items: [{ productId: p2.id, qty: 50 }] }, h.token);
  const smMp3 = await h.ok('GET', `/api/supplier-shipments/po-summary/${po2.id}`, undefined, h.token);
  assert.equal(smMp3.discrepancyQty, 0);
  assert.equal(smMp3.unreceivedQty, 0);

  // === Scenario 3: Multi-shipment partial arrival with 1 short (S1 50 arrived, S2 50 in transit, receive 49 -> disc=1 NOT 51!) ===
  const po3 = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-31', items: [{ productId: p3.id, qty: 100, price: 30 }] }, h.token);
  await h.ok('POST', `/api/orders/purchase/${po3.id}/approve`, {}, h.token);
  const s3a = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: po3.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 50 }],
    packages: [{ trackingNo: 'Z22-MS-1', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: po3.id, shipDate: '2026-12-31',
    items: [{ poLineIndex: 0, shippedQty: 50 }],
    packages: [{ trackingNo: 'Z22-MS-2', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  await h.ok('POST', `/api/inbound-parcels/${s3a.parcelIds[0]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 1 }, h.token);
  await h.ok('POST', `/api/orders/purchase/${po3.id}/inbound`, { wh: whId, date: '2026-12-31', items: [{ productId: p3.id, qty: 49 }] }, h.token);
  const sm3 = await h.ok('GET', `/api/supplier-shipments/po-summary/${po3.id}`, undefined, h.token);
  assert.equal(sm3.arrivedPendingStockInQty, 1);
  assert.equal(sm3.inTransitShippedQty, 50);
  assert.equal(sm3.discrepancyQty, 1, 'only arrived short 1 should be discrepancy, NOT in-transit 50');
  const pipe3 = (await h.ok('GET', `/api/inventory/supply-pipeline?productId=${p3.id}`, undefined, h.token)).byProductId[p3.id];
  assert.equal(pipe3.arrivedPendingStockInQty, 1);
  assert.equal(pipe3.inTransitQty, 50);
  assert.equal(pipe3.approvedOrders[0].poDiscrepancyQty, 1);
});

test('R2 packaging unit base-qty parity (no double rate), multi-shipment no-stockDocs parity & withdrawal with unrelated direct receipt', async t => {
  const vm = await import('node:vm');
  const fs = await import('node:fs');
  const h = await startServer(t);
  await h.ok('PUT', '/api/settings', {
    modules: ['dashboard', 'inventory', 'products', 'purchase', 'parties', 'finance'],
    orderApprove: { purchase: true, sales: false },
  }, h.token);
  await h.ok('PUT', '/api/inbound-parcels/config', {
    enabled: true,
    supplierShipmentEnabled: true,
    trackingQuery: { provider: 'manual', autoQueryEnabled: false },
  }, h.token);
  const whId = (await h.ok('GET', '/api/data', undefined, h.token)).data.warehouses[0].id;
  const sup = await h.ok('POST', '/api/suppliers', { name: 'R2包装供应商' }, h.token);
  const st = await h.ok('POST', '/api/inbound-parcels/stations', { name: 'R2终点仓', kind: '终点站', sortOrder: 10 }, h.token);
  const rt = await h.ok('POST', '/api/inbound-parcels/routes', { name: 'R2直达', stationIds: [st.id] }, h.token);

  // 1) Packaging unit (1箱 = 10件): PO 10箱 = 100件 -> direct receive 2箱 (20件) -> ship 50件 -> receive 3箱 (30件)
  const pkgP = await h.ok('POST', '/api/products', { sku: 'R2-PKG-1', name: '箱装零件', unit: '件', units: [{ name: '箱', rate: 10 }], price: 100, cost: 60 }, h.token);
  const poPkg = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-31', items: [{ productId: pkgP.id, qty: 10, unit: '箱', price: 600 }] }, h.token);
  await h.ok('POST', `/api/orders/purchase/${poPkg.id}/approve`, {}, h.token);
  await h.ok('POST', `/api/orders/purchase/${poPkg.id}/inbound`, { wh: whId, date: '2026-12-30', items: [{ productId: pkgP.id, qty: 2, unit: '箱' }] }, h.token);
  const sPkg = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poPkg.id, shipDate: '2026-12-31',
    items: [{ poLineIndex: 0, shippedQty: 50 }],
    packages: [{ trackingNo: 'R2-PKG-TRK1', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  const smPkg1 = await h.ok('GET', `/api/supplier-shipments/po-summary/${poPkg.id}`, undefined, h.token);
  assert.equal(smPkg1.orderedQty, 100);
  assert.equal(smPkg1.directReceivedQty, 20, 'direct 2箱 must be 20件 NOT 200件');
  assert.equal(smPkg1.shipmentReceivedQty, 0);
  assert.equal(smPkg1.inTransitShippedQty, 50);
  assert.equal(smPkg1.unshippedQty, 30);

  // Receive 3箱 (30件) against shipment 50件 -> shipmentReceived=30, inTransit=20, unshipped=30
  await h.ok('POST', `/api/orders/purchase/${poPkg.id}/inbound`, { wh: whId, date: '2026-12-31', items: [{ productId: pkgP.id, qty: 3, unit: '箱' }] }, h.token);
  const smPkg2 = await h.ok('GET', `/api/supplier-shipments/po-summary/${poPkg.id}`, undefined, h.token);
  assert.equal(smPkg2.directReceivedQty, 20);
  assert.equal(smPkg2.shipmentReceivedQty, 30);
  assert.equal(smPkg2.inTransitShippedQty, 20);
  assert.equal(smPkg2.unshippedQty, 30);
  assert.equal(smPkg2.unreceivedQty, 50);

  // 2) Client VM parity check: both computePoShipmentMetricsClient & standalone poShipStats match server WITH AND WITHOUT stockDocs
  const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  const extractFn = name => {
    const start = html.indexOf(`function ${name}(`);
    let p = html.indexOf('(', start), pd = 0, s = '';
    for (; p < html.length; p++) {
      const ch = html[p];
      if (s) { if (ch === '\\') { p++; continue; } if (ch === s) s = ''; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { s = ch; continue; }
      if (ch === '(') pd++; else if (ch === ')') { pd--; if (!pd) break; }
    }
    let i = html.indexOf('{', p), d = 0; s = '';
    for (; i < html.length; i++) {
      const ch = html[i];
      if (s) { if (ch === '\\') { i++; continue; } if (ch === s) s = ''; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { s = ch; continue; }
      if (ch === '{') d++; else if (ch === '}') { d--; if (!d) return html.slice(start, i + 1); }
    }
    throw new Error('missing ' + name);
  };
  const allData = (await h.ok('GET', '/api/data', undefined, h.token)).data;
  const shipsData = await h.ok('GET', '/api/supplier-shipments', undefined, h.token);
  const poRec = allData.purchases.find(x => x.id === poPkg.id);
  const runFe = (withDocs, useStandalone) => {
    const ctx = vm.createContext({
      db: {
        settings: allData.settings,
        purchases: allData.purchases,
        stockDocs: withDocs ? allData.stockDocs : [],
        supplierShipments: shipsData.items || allData.supplierShipments || [],
        inboundParcels: allData.inboundParcels || [],
        products: allData.products,
      },
      round4: n => Math.round((+n || 0) * 10000) / 10000,
    });
    vm.runInContext(`${useStandalone ? '' : extractFn('computePoLineShipmentMetrics')}\n${extractFn('poShipStats')}`, ctx);
    return ctx.poShipStats(poRec);
  };
  for (const [withDocs, standalone] of [[true, false], [false, false], [true, true], [false, true]]) {
    const fe = runFe(withDocs, standalone);
    assert.equal(fe.directReceivedQty, 20, `fe direct (withDocs=${withDocs},standalone=${standalone})`);
    assert.equal(fe.shipmentReceivedQty, 30, `fe shipRec (withDocs=${withDocs},standalone=${standalone})`);
    assert.equal(fe.inTransitQty, 20, `fe inTransit (withDocs=${withDocs},standalone=${standalone})`);
    assert.equal(fe.unshippedQty, 30, `fe unshipped (withDocs=${withDocs},standalone=${standalone})`);
  }

  // 3) Multi-shipment no-stockDocs checkpoint parity: direct 10 -> S1 30 -> receive 40 -> S2 40
  const mp = await h.ok('POST', '/api/products', { sku: 'R2-MS-1', name: '多批无单对账品', unit: '件', price: 10, cost: 5 }, h.token);
  const poMs = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-31', items: [{ productId: mp.id, qty: 100, price: 5 }] }, h.token);
  await h.ok('POST', `/api/orders/purchase/${poMs.id}/approve`, {}, h.token);
  await h.ok('POST', `/api/orders/purchase/${poMs.id}/inbound`, { wh: whId, date: '2026-12-30', items: [{ productId: mp.id, qty: 10 }] }, h.token);
  await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poMs.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 30 }],
    packages: [{ trackingNo: 'R2-MS-S1', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  await h.ok('POST', `/api/orders/purchase/${poMs.id}/inbound`, { wh: whId, date: '2026-12-31', items: [{ productId: mp.id, qty: 30 }] }, h.token);
  const sMs2 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poMs.id, shipDate: '2026-12-31',
    items: [{ poLineIndex: 0, shippedQty: 40 }],
    packages: [{ trackingNo: 'R2-MS-S2', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  const smMsSrv = await h.ok('GET', `/api/supplier-shipments/po-summary/${poMs.id}`, undefined, h.token);
  const allData2 = (await h.ok('GET', '/api/data', undefined, h.token)).data;
  const shipsData2 = await h.ok('GET', '/api/supplier-shipments', undefined, h.token);
  const poMsRec = allData2.purchases.find(x => x.id === poMs.id);
  const runFeMs = (withDocs, useStandalone) => {
    const ctx = vm.createContext({
      db: {
        settings: allData2.settings,
        purchases: allData2.purchases,
        stockDocs: withDocs ? allData2.stockDocs : [],
        supplierShipments: shipsData2.items || allData2.supplierShipments || [],
        inboundParcels: allData2.inboundParcels || [],
        products: allData2.products,
      },
      round4: n => Math.round((+n || 0) * 10000) / 10000,
    });
    vm.runInContext(`${useStandalone ? '' : extractFn('computePoLineShipmentMetrics')}\n${extractFn('poShipStats')}`, ctx);
    return ctx.poShipStats(poMsRec);
  };
  const feMsNoDocs = runFeMs(false, false);
  const feMsNoDocsStandalone = runFeMs(false, true);
  assert.equal(smMsSrv.directReceivedQty, 10);
  assert.equal(smMsSrv.shipmentReceivedQty, 30);
  assert.equal(smMsSrv.inTransitShippedQty, 40);
  assert.equal(smMsSrv.unshippedQty, 20);
  for (const fe of [feMsNoDocs, feMsNoDocsStandalone]) {
    assert.equal(fe.directReceivedQty, smMsSrv.directReceivedQty, 'no-stockDocs direct must match server');
    assert.equal(fe.shipmentReceivedQty, smMsSrv.shipmentReceivedQty, 'no-stockDocs shipRec must match server');
    assert.equal(fe.inTransitQty, smMsSrv.inTransitShippedQty, 'no-stockDocs inTransit must match server');
    assert.equal(fe.unshippedQty, smMsSrv.unshippedQty, 'no-stockDocs unshipped must match server');
  }

  // 4) Withdrawal: unconfirmed/unreceived S2 allowed despite S1 receipt & prior direct receipt 10!
  const wdS2 = await h.req('POST', `/api/supplier-shipments/${sMs2.id}/withdraw`, { reason: '未发出更正' }, h.token);
  assert.equal(wdS2.status, 200, JSON.stringify(wdS2.data));

  // Unconfirmed/unreceived shipment on PO with unrelated direct receipt 20 MUST withdraw cleanly (200)
  const wp = await h.ok('POST', '/api/products', { sku: 'R2-WD-1', name: '撤回测试品', unit: '件', price: 10, cost: 5 }, h.token);
  const poWd = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-31', items: [{ productId: wp.id, qty: 100, price: 5 }] }, h.token);
  await h.ok('POST', `/api/orders/purchase/${poWd.id}/approve`, {}, h.token);
  await h.ok('POST', `/api/orders/purchase/${poWd.id}/inbound`, { wh: whId, date: '2026-12-30', items: [{ productId: wp.id, qty: 20 }] }, h.token);
  const sWd = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poWd.id, shipDate: '2026-12-31',
    items: [{ poLineIndex: 0, shippedQty: 30 }],
    packages: [{ trackingNo: 'R2-WD-TRK1', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  const wdOk = await h.req('POST', `/api/supplier-shipments/${sWd.id}/withdraw`, { reason: '录错重发' }, h.token);
  assert.equal(wdOk.status, 200, JSON.stringify(wdOk.data));

  // Shipment WITH attributed receipt MUST still be blocked (409)
  const wdBlocked = await h.req('POST', `/api/supplier-shipments/${sPkg.id}/withdraw`, { reason: '尝试撤回已入库批次' }, h.token);
  assert.equal(wdBlocked.status, 409, JSON.stringify(wdBlocked.data));
});

test('R4 (Z 23:39): per-shipment discrepancy isolation (S1 received + S2 in transit) & void-aware priorLineReceived / poShipmentMetrics parity', async t => {
  const vm = await import('node:vm');
  const fs = await import('node:fs');
  const htmlSrc = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  const extractFn = name => {
    const start = htmlSrc.indexOf(`function ${name}(`);
    let p = htmlSrc.indexOf('(', start), pd = 0, s = '';
    for (; p < htmlSrc.length; p++) {
      const ch = htmlSrc[p];
      if (s) { if (ch === '\\') { p++; continue; } if (ch === s) s = ''; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { s = ch; continue; }
      if (ch === '(') pd++; else if (ch === ')') { pd--; if (!pd) break; }
    }
    let i = htmlSrc.indexOf('{', p), d = 0; s = '';
    for (; i < htmlSrc.length; i++) {
      const ch = htmlSrc[i];
      if (s) { if (ch === '\\') { i++; continue; } if (ch === s) s = ''; continue; }
      if (ch === '"' || ch === "'" || ch === '`') { s = ch; continue; }
      if (ch === '{') d++; else if (ch === '}') { d--; if (!d) return htmlSrc.slice(start, i + 1); }
    }
    throw new Error('missing ' + name);
  };
  const evalPo = (standalone, poObj, snap, docsOverride) => {
    const ctx = vm.createContext({
      db: {
        settings: snap.data.settings,
        purchases: snap.data.purchases,
        stockDocs: docsOverride !== undefined ? docsOverride : (snap.data.stockDocs || []),
        supplierShipments: snap.data.supplierShipments || [],
        inboundParcels: snap.data.inboundParcels || [],
        products: snap.data.products || [],
        ...(snap.data.poShipmentMetrics ? { poShipmentMetrics: snap.data.poShipmentMetrics } : {}),
      },
      round4: n => Math.round((+n || 0) * 10000) / 10000,
    });
    vm.runInContext(`${standalone ? '' : extractFn('computePoLineShipmentMetrics')}\n${extractFn('poShipStats')}`, ctx);
    return ctx.poShipStats(poObj);
  };
  const evalPoShipStatsShared = (poObj, snap, docsOverride) => evalPo(false, poObj, snap, docsOverride);
  const evalPoShipStatsStandalone = (poObj, snap, docsOverride) => evalPo(true, poObj, snap, docsOverride);

  const h = await startServer(t);
  await h.ok('PUT', '/api/settings', {
    modules: ['dashboard', 'inventory', 'products', 'purchase', 'parties', 'finance'],
    orderApprove: { purchase: true, sales: false },
  }, h.token);
  await h.ok('PUT', '/api/inbound-parcels/config', {
    enabled: true, supplierShipmentEnabled: true,
    trackingQuery: { provider: 'manual', autoQueryEnabled: false },
  }, h.token);
  const d0 = await h.ok('GET', '/api/data', undefined, h.token);
  const whId = d0.meta.defaultWh || d0.data.warehouses[0].id;
  const sup = await h.ok('POST', '/api/suppliers', { name: 'R4供应商' }, h.token);
  const st = await h.ok('POST', '/api/inbound-parcels/stations', { name: 'R4终点仓', kind: '终点站', sortOrder: 10 }, h.token);
  const rt = await h.ok('POST', '/api/inbound-parcels/routes', { name: 'R4直达', stationIds: [st.id] }, h.token);

  // Create a restricted purchase-only user (NO inv.view -> data.stockDocs === [])
  const roleRes = await h.ok('POST', '/api/roles', { name: 'R4采购只读无库存', perms: ['purchase'] }, h.token);
  await h.ok('POST', '/api/users', { username: 'r4_buyer', password: 'BuyerPass!123', name: '采购员R4', roleId: roleRes.id }, h.token);
  const buyerTok = (await h.ok('POST', '/api/login', { username: 'r4_buyer', password: 'BuyerPass!123' })).token;

  // === P1-1a: S1=30 (no parcel confirmed) received 30 + S2=40 still in transit (received 0) -> discrepancy === 0! ===
  const pA = await h.ok('POST', '/api/products', { sku: 'R4-P1A', name: 'R4多批零差异品', unit: '件', cost: 10, safety: 100 }, h.token);
  const poA = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-30', items: [{ productId: pA.id, qty: 100, price: 10 }] }, h.token);
  await h.ok('POST', `/api/orders/purchase/${poA.id}/approve`, {}, h.token);
  await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poA.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 30 }],
    packages: [{ trackingNo: 'R4-A-S1', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  await h.ok('POST', `/api/orders/purchase/${poA.id}/inbound`, { wh: whId, date: '2026-12-30', items: [{ productId: pA.id, qty: 30 }] }, h.token);
  await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poA.id, shipDate: '2026-12-31',
    items: [{ poLineIndex: 0, shippedQty: 40 }],
    packages: [{ trackingNo: 'R4-A-S2', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);

  const smA = await h.ok('GET', `/api/supplier-shipments/po-summary/${poA.id}`, undefined, h.token);
  assert.equal(smA.shipmentReceivedQty, 30);
  assert.equal(smA.inTransitShippedQty, 40);
  assert.equal(smA.unshippedQty, 30);
  assert.equal(smA.discrepancyQty, 0, 'P1-1a: in-transit S2 MUST NOT be counted as shortage');
  const discA = await h.ok('GET', `/api/supplier-shipments?purchaseOrderId=${poA.id}&discrepancyOnly=1`, undefined, h.token);
  assert.equal(discA.items.length, 0);
  const pipeA = (await h.ok('GET', `/api/inventory/supply-pipeline?productId=${pA.id}`, undefined, h.token)).byProductId[pA.id];
  assert.equal(pipeA.approvedOrders[0].poDiscrepancyQty, 0);
  const snapA = await h.ok('GET', '/api/data', undefined, h.token);
  const poAObj = snapA.data.purchases.find(x => x.id === poA.id);
  for (const [lbl, fe] of [
    ['shared', evalPoShipStatsShared(poAObj, snapA)],
    ['standalone', evalPoShipStatsStandalone(poAObj, snapA)],
    ['restricted(no stockDocs)', evalPoShipStatsShared(poAObj, snapA, [])],
    ['standalone restricted(no stockDocs)', evalPoShipStatsStandalone(poAObj, snapA, [])],
  ]) {
    assert.equal(fe.discrepancyQty, 0, `${lbl} P1-1a discrepancyQty`);
    assert.equal(fe.inTransitQty, 40, `${lbl} P1-1a inTransitQty`);
    assert.equal(fe.unshippedQty, 30, `${lbl} P1-1a unshippedQty`);
  }

  // === P1-1b: S1=30 (no parcel confirmed) received 28 (short 2) + S2=40 in transit -> discrepancy === 2 (NOT 42!) ===
  const pB = await h.ok('POST', '/api/products', { sku: 'R4-P1B', name: 'R4首单短缺品', unit: '件', cost: 10 }, h.token);
  const poB = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-30', items: [{ productId: pB.id, qty: 100, price: 10 }] }, h.token);
  await h.ok('POST', `/api/orders/purchase/${poB.id}/approve`, {}, h.token);
  await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poB.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 30 }],
    packages: [{ trackingNo: 'R4-B-S1', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  await h.ok('POST', `/api/orders/purchase/${poB.id}/inbound`, { wh: whId, date: '2026-12-30', items: [{ productId: pB.id, qty: 28 }] }, h.token);
  await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poB.id, shipDate: '2026-12-31',
    items: [{ poLineIndex: 0, shippedQty: 40 }],
    packages: [{ trackingNo: 'R4-B-S2', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  const smB = await h.ok('GET', `/api/supplier-shipments/po-summary/${poB.id}`, undefined, h.token);
  assert.equal(smB.discrepancyQty, 2, 'P1-1b: ONLY S1 shortage 2 (NOT 42)');
  assert.equal(smB.inTransitShippedQty, 42);
  const snapB = await h.ok('GET', '/api/data', undefined, h.token);
  const poBObj = snapB.data.purchases.find(x => x.id === poB.id);
  assert.equal(evalPoShipStatsShared(poBObj, snapB).discrepancyQty, 2);
  assert.equal(evalPoShipStatsStandalone(poBObj, snapB).discrepancyQty, 2);

  // === P1-1c: S1=30 arrived & received 30 + S2=40 arrived awaiting stock-in (received=0) -> discrepancy === 0! ===
  const pC = await h.ok('POST', '/api/products', { sku: 'R4-P1C', name: 'R4次批待入品', unit: '件', cost: 10 }, h.token);
  const poC = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-30', items: [{ productId: pC.id, qty: 100, price: 10 }] }, h.token);
  await h.ok('POST', `/api/orders/purchase/${poC.id}/approve`, {}, h.token);
  const cS1 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poC.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 30 }],
    packages: [{ trackingNo: 'R4-C-S1', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  await h.ok('POST', `/api/inbound-parcels/${cS1.parcelIds[0]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 1 }, h.token);
  await h.ok('POST', `/api/orders/purchase/${poC.id}/inbound`, { wh: whId, date: '2026-12-30', items: [{ productId: pC.id, qty: 30 }] }, h.token);
  const cS2 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poC.id, shipDate: '2026-12-31',
    items: [{ poLineIndex: 0, shippedQty: 40 }],
    packages: [{ trackingNo: 'R4-C-S2', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  await h.ok('POST', `/api/inbound-parcels/${cS2.parcelIds[0]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 1 }, h.token);
  const smC = await h.ok('GET', `/api/supplier-shipments/po-summary/${poC.id}`, undefined, h.token);
  assert.equal(smC.discrepancyQty, 0, 'P1-1c: S2 arrived awaiting stock-in (received=0) MUST NOT be flagged as shortage');
  assert.equal(smC.arrivedPendingStockInQty, 40);

  // === P1-2a: Direct receive RK1=20 -> S1=50 -> void RK1 -> receive RK2=20 -> restricted buyer (stockDocs=[]) matches server! ===
  const pV = await h.ok('POST', '/api/products', { sku: 'R4-P2V', name: 'R4作废直收品', unit: '件', cost: 10 }, h.token);
  const poV = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-30', items: [{ productId: pV.id, qty: 100, price: 10 }] }, h.token);
  await h.ok('POST', `/api/orders/purchase/${poV.id}/approve`, {}, h.token);
  await h.ok('POST', `/api/orders/purchase/${poV.id}/inbound`, { wh: whId, date: '2026-12-30', items: [{ productId: pV.id, qty: 20 }] }, h.token);
  const docsBefore = (await h.ok('GET', '/api/data', undefined, h.token)).data.stockDocs;
  const rk1Id = docsBefore.find(d => d.srcOrderId === poV.id && d.dir === 'in' && d.status === '正常').id;
  await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poV.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 50 }],
    packages: [{ trackingNo: 'R4-V-S1', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  await h.ok('POST', `/api/stockdocs/${rk1Id}/void`, { reason: '作废早期直收' }, h.token);
  await h.ok('POST', `/api/orders/purchase/${poV.id}/inbound`, { wh: whId, date: '2026-12-31', items: [{ productId: pV.id, qty: 20 }] }, h.token);

  const smV = await h.ok('GET', `/api/supplier-shipments/po-summary/${poV.id}`, undefined, h.token);
  assert.equal(smV.directReceivedQty, 0);
  assert.equal(smV.shipmentReceivedQty, 20);
  assert.equal(smV.inTransitShippedQty, 30);
  assert.equal(smV.unshippedQty, 50);

  const buyerSnap = await h.ok('GET', '/api/data', undefined, buyerTok);
  assert.equal(buyerSnap.data.stockDocs.length, 0, 'restricted buyer has no stockDocs');
  assert.ok(buyerSnap.data.poShipmentMetrics?.[poV.id], 'server attaches authoritative poShipmentMetrics');
  const poVBuyer = buyerSnap.data.purchases.find(x => x.id === poV.id);
  // Check both WITH poShipmentMetrics and WITH poShipmentMetrics stripped (live projected priorLineReceivedSynced=true)
  const snapNoMap = structuredClone(buyerSnap);
  delete snapNoMap.data.poShipmentMetrics;
  for (const [lbl, sn] of [['with poShipmentMetrics', buyerSnap], ['without map (synced prior)', snapNoMap]]) {
    for (const [flbl, fn] of [['shared', evalPoShipStatsShared], ['standalone', evalPoShipStatsStandalone]]) {
      const fe = fn(poVBuyer, sn, []);
      assert.equal(fe.directReceivedQty, 0, `${lbl}/${flbl} directReceivedQty`);
      assert.equal(fe.shipmentReceivedQty, 20, `${lbl}/${flbl} shipmentReceivedQty`);
      assert.equal(fe.inTransitQty, 30, `${lbl}/${flbl} inTransitQty`);
      assert.equal(fe.unshippedQty, 50, `${lbl}/${flbl} unshippedQty`);
      assert.equal(fe.attributionUncertain, false, `${lbl}/${flbl} attributionUncertain`);
    }
  }

  // === P1-2b: Artificially stale snapshot (stockDocs=[], no poShipmentMetrics, unsynced priorLineReceived) -> uncertain, NO false shortage! ===
  const staleSnap = structuredClone(buyerSnap);
  delete staleSnap.data.poShipmentMetrics;
  for (const s of staleSnap.data.supplierShipments) {
    if (s.purchaseOrderId === poV.id) {
      s.priorLineReceived = { 0: 20 };
      delete s.priorLineReceivedSynced;
    }
  }
  const feStaleShared = evalPoShipStatsShared(poVBuyer, staleSnap, []);
  const feStaleStandalone = evalPoShipStatsStandalone(poVBuyer, staleSnap, []);
  assert.equal(feStaleShared.attributionUncertain, true, 'shared must flag stale unsynced snapshot as uncertain');
  assert.equal(feStaleStandalone.attributionUncertain, true, 'standalone must flag stale unsynced snapshot as uncertain');
  assert.equal(feStaleShared.discrepancyQty, 0, 'shared must NOT invent false shortage from stale snapshot');
  assert.equal(feStaleStandalone.discrepancyQty, 0, 'standalone must NOT invent false shortage from stale snapshot');
});

test('Z 2027-01-01 00:33 P1: out-of-order shipment arrival preserves receipt-time attribution; legacy timestamp replay; ambiguous multi-arrived & explicit supplierShipmentId', async t => {
  const h = await startServer(t);
  await h.ok('PUT', '/api/settings', {
    modules: ['dashboard', 'inventory', 'products', 'purchase', 'parties'],
    orderApprove: { purchase: false, sales: false },
    docApprove: { in: false, out: false },
  }, h.token);
  await h.ok('PUT', '/api/inbound-parcels/config', { enabled: true, supplierShipmentEnabled: true }, h.token);
  const st = await h.ok('POST', '/api/inbound-parcels/stations', { name: '终点总仓', address: '1号门', kind: '终点站', sortOrder: 10 }, h.token);
  const rt = await h.ok('POST', '/api/inbound-parcels/routes', { name: '直达总仓', stationIds: [st.id] }, h.token);
  const sup = await h.ok('POST', '/api/suppliers', { name: 'Z0033测试供应商' }, h.token);
  const whId = 'w1';
  const rRole = await h.ok('POST', '/api/roles', { name: 'Z0033采购查看', perms: ['purchase'] }, h.token);
  await h.ok('POST', '/api/users', { username: 'z0033_buyer', password: 'Password123!', name: '采购员', roleId: rRole.id }, h.token);
  const buyerTok = (await h.ok('POST', '/api/login', { username: 'z0033_buyer', password: 'Password123!' })).token;

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const vm = (await import('node:vm')).default;
  const htmlSrc = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');
  const extractFn = name => {
    const start = htmlSrc.indexOf(`function ${name}(`);
    assert.ok(start > 0, `missing ${name}`);
    let i = htmlSrc.indexOf('{', start), d = 0;
    for (; i < htmlSrc.length; i++) {
      const ch = htmlSrc[i];
      if (ch === '{') d++; else if (ch === '}') { d--; if (!d) return htmlSrc.slice(start, i + 1); }
    }
    throw new Error('missing ' + name);
  };
  const evalPo = (standalone, poObj, snap, docsOverride) => {
    const ctx = vm.createContext({
      db: {
        settings: snap.data.settings,
        purchases: snap.data.purchases,
        stockDocs: docsOverride !== undefined ? docsOverride : (snap.data.stockDocs || []),
        supplierShipments: snap.data.supplierShipments || [],
        inboundParcels: snap.data.inboundParcels || [],
        products: snap.data.products || [],
        ...(snap.data.poShipmentMetrics ? { poShipmentMetrics: snap.data.poShipmentMetrics } : {}),
      },
      round4: n => Math.round((+n || 0) * 10000) / 10000,
    });
    vm.runInContext(`${standalone ? '' : extractFn('computePoLineShipmentMetrics')}\n${extractFn('poShipStats')}`, ctx);
    return ctx.poShipStats(poObj);
  };
  const evalPoShipStatsShared = (poObj, snap, docsOverride) => evalPo(false, poObj, snap, docsOverride);
  const evalPoShipStatsStandalone = (poObj, snap, docsOverride) => evalPo(true, poObj, snap, docsOverride);

  // === Case 1: Exact Z 00:33 scenario ===
  // PO=100 -> S1=40 (registered first, in transit) -> S2=30 (registered second, arrives first & stocked in D1=30) -> later S1 arrives (NOT stocked in yet)
  const p1 = await h.ok('POST', '/api/products', { sku: 'Z0033-P1', name: '错序到货测试品', unit: '件', cost: 10 }, h.token);
  const po1 = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-30', items: [{ productId: p1.id, qty: 100, price: 10 }] }, h.token);
  const s1 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: po1.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 40 }],
    packages: [{ trackingNo: 'Z0033-S1', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  await sleep(15);
  const s2 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: po1.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 30 }],
    packages: [{ trackingNo: 'Z0033-S2', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  await sleep(15);
  // S2 confirmed arrived first
  await h.ok('POST', `/api/inbound-parcels/${s2.parcelIds[0]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 1 }, h.token);
  await sleep(15);
  // Stock in D1=30 (without explicit supplierShipmentId — auto-attributed at receipt time strictly to arrived S2!)
  await h.ok('POST', `/api/orders/purchase/${po1.id}/inbound`, { wh: whId, date: '2026-12-30', items: [{ productId: p1.id, qty: 30 }] }, h.token);
  await sleep(15);
  // Later S1 arrives at terminal WITHOUT being stocked in yet
  await h.ok('POST', `/api/inbound-parcels/${s1.parcelIds[0]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 1 }, h.token);

  const sm1 = await h.ok('GET', `/api/supplier-shipments/po-summary/${po1.id}`, undefined, h.token);
  assert.equal(sm1.receivedQty, 30);
  assert.equal(sm1.shipmentReceivedQty, 30);
  assert.equal(sm1.arrivedPendingStockInQty, 40, 'S1 40 must stay pending stock-in');
  assert.equal(sm1.inTransitShippedQty, 0);
  assert.equal(sm1.unshippedQty, 30);
  assert.equal(sm1.discrepancyQty, 0, 'MUST NOT steal S2 receipt onto S1 and invent shortage 10!');
  assert.equal(sm1.attributionUncertain, false);

  const pipe1 = (await h.ok('GET', `/api/inventory/supply-pipeline?productId=${p1.id}`, undefined, h.token)).byProductId[p1.id];
  assert.equal(pipe1.stock, 30, 'physical stock must stay 30');
  const po1Ships = pipe1.approvedOrders[0].shipments;
  const po1S1 = po1Ships.find(x => x.id === s1.id);
  const po1S2 = po1Ships.find(x => x.id === s2.id);
  assert.equal(po1S1.receivedQty, 0, 'S1 receivedQty must remain 0');
  assert.equal(po1S1.remainingQty, 40, 'S1 remainingQty must remain 40');
  assert.equal(po1S2.receivedQty, 30, 'S2 receivedQty must remain 30');
  assert.equal(po1S2.remainingQty, 0, 'S2 remainingQty must remain 0');

  const fullSnap1 = await h.ok('GET', '/api/data', undefined, h.token);
  const buyerSnap1 = await h.ok('GET', '/api/data', undefined, buyerTok);
  const po1Obj = fullSnap1.data.purchases.find(x => x.id === po1.id);
  for (const [lbl, fn, sn, docs] of [
    ['shared full', evalPoShipStatsShared, fullSnap1, undefined],
    ['standalone full', evalPoShipStatsStandalone, fullSnap1, undefined],
    ['shared buyer(no stockDocs)', evalPoShipStatsShared, buyerSnap1, []],
    ['standalone buyer(no stockDocs)', evalPoShipStatsStandalone, buyerSnap1, []],
  ]) {
    const fe = fn(po1Obj, sn, docs);
    assert.equal(fe.discrepancyQty, 0, `${lbl} discrepancyQty`);
    assert.equal(fe.arrivedPendingStockInQty, 40, `${lbl} arrivedPendingStockInQty`);
    assert.equal(fe.unshippedQty, 30, `${lbl} unshippedQty`);
    assert.equal(fe.attributionUncertain, false, `${lbl} attributionUncertain`);
  }

  // === Case 2: Legacy D1 WITHOUT shipmentAttribution (timestamp-aware replay still attributes D1 -> S2!) ===
  const d1Doc = fullSnap1.data.stockDocs.find(d => d.srcOrderId === po1.id && d.dir === 'in' && d.status === '正常');
  assert.ok(d1Doc?.shipmentAttribution?.lines?.length, 'new D1 must persist shipmentAttribution');
  const legacySnap = structuredClone(fullSnap1);
  const legDoc = legacySnap.data.stockDocs.find(d => d.id === d1Doc.id);
  delete legDoc.shipmentAttribution;
  for (const [lbl, fn] of [['shared legacy', evalPoShipStatsShared], ['standalone legacy', evalPoShipStatsStandalone]]) {
    const fe = fn(po1Obj, legacySnap);
    assert.equal(fe.discrepancyQty, 0, `${lbl} must NOT falsely report shortage 10`);
    assert.equal(fe.arrivedPendingStockInQty, 40, `${lbl} arrivedPendingStockInQty`);
    assert.equal(fe.unshippedQty, 30, `${lbl} unshippedQty`);
  }
  // Verify backend legacy replay too via backup/restore without shipmentAttribution
  const bk = await h.ok('GET', '/api/backup', undefined, h.token);
  const bkD1 = bk.data.stockDocs.find(d => d.id === d1Doc.id);
  delete bkD1.shipmentAttribution;
  await h.ok('POST', '/api/restore', bk, h.token);
  const smLegacy = await h.ok('GET', `/api/supplier-shipments/po-summary/${po1.id}`, undefined, h.token);
  assert.equal(smLegacy.discrepancyQty, 0, 'backend legacy replay discrepancyQty');
  assert.equal(smLegacy.arrivedPendingStockInQty, 40, 'backend legacy replay arrivedPendingStockInQty');
  assert.equal(smLegacy.unshippedQty, 30, 'backend legacy replay unshippedQty');

  // === Case 3: Ambiguous multi-arrived partial receipt (both S1=40 & S2=30 arrived before D1=30, NO supplierShipmentId) ===
  const pAm = await h.ok('POST', '/api/products', { sku: 'Z0033-PAM', name: '双到货归属待核品', unit: '件', cost: 10 }, h.token);
  const poAm = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-30', items: [{ productId: pAm.id, qty: 100, price: 10 }] }, h.token);
  const amS1 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poAm.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 40 }],
    packages: [{ trackingNo: 'Z0033-AM1', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  const amS2 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poAm.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 30 }],
    packages: [{ trackingNo: 'Z0033-AM2', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  await h.ok('POST', `/api/inbound-parcels/${amS1.parcelIds[0]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 1 }, h.token);
  await h.ok('POST', `/api/inbound-parcels/${amS2.parcelIds[0]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 1 }, h.token);
  await h.ok('POST', `/api/orders/purchase/${poAm.id}/inbound`, { wh: whId, date: '2026-12-30', items: [{ productId: pAm.id, qty: 30 }] }, h.token);

  const smAm = await h.ok('GET', `/api/supplier-shipments/po-summary/${poAm.id}`, undefined, h.token);
  assert.equal(smAm.attributionUncertain, true, 'must flag ambiguous multi-arrived partial receipt');
  assert.equal(smAm.discrepancyQty, 0, 'ambiguous receipt MUST NOT invent false shortage');
  assert.equal(smAm.arrivedPendingStockInQty, 40);
  assert.equal(smAm.unshippedQty, 30);

  // Explicit supplierShipmentId resolves ambiguity cleanly!
  const pEx = await h.ok('POST', '/api/products', { sku: 'Z0033-PEX', name: '显式发货归属品', unit: '件', cost: 10 }, h.token);
  const poEx = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-30', items: [{ productId: pEx.id, qty: 100, price: 10 }] }, h.token);
  const exS1 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poEx.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 40 }],
    packages: [{ trackingNo: 'Z0033-EX1', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  const exS2 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poEx.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 30 }],
    packages: [{ trackingNo: 'Z0033-EX2', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  await h.ok('POST', `/api/inbound-parcels/${exS1.parcelIds[0]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 1 }, h.token);
  await h.ok('POST', `/api/inbound-parcels/${exS2.parcelIds[0]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 1 }, h.token);
  // Explicitly receive 30 against S2 -> 0 discrepancy, NOT uncertain!
  await h.ok('POST', `/api/orders/purchase/${poEx.id}/inbound`, { wh: whId, date: '2026-12-30', supplierShipmentId: exS2.id, items: [{ productId: pEx.id, qty: 30 }] }, h.token);
  const smEx = await h.ok('GET', `/api/supplier-shipments/po-summary/${poEx.id}`, undefined, h.token);
  assert.equal(smEx.attributionUncertain, false);
  assert.equal(smEx.discrepancyQty, 0);
  assert.equal(smEx.arrivedPendingStockInQty, 40);
  assert.equal(smEx.unshippedQty, 30);

  // Explicit receive 30 against S1 (which shipped 40) -> exact shortage 10!
  const pEx2 = await h.ok('POST', '/api/products', { sku: 'Z0033-PEX2', name: '显式短缺归属品', unit: '件', cost: 10 }, h.token);
  const poEx2 = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-30', items: [{ productId: pEx2.id, qty: 100, price: 10 }] }, h.token);
  const ex2S1 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poEx2.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 40 }],
    packages: [{ trackingNo: 'Z0033-EX21', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  await h.ok('POST', `/api/inbound-parcels/${ex2S1.parcelIds[0]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 1 }, h.token);
  await h.ok('POST', `/api/orders/purchase/${poEx2.id}/inbound`, { wh: whId, date: '2026-12-30', supplierShipmentId: ex2S1.id, items: [{ productId: pEx2.id, qty: 30 }] }, h.token);
  const smEx2 = await h.ok('GET', `/api/supplier-shipments/po-summary/${poEx2.id}`, undefined, h.token);
  assert.equal(smEx2.attributionUncertain, false);
  assert.equal(smEx2.discrepancyQty, 10);

  // Invalid supplierShipmentId rejected cleanly (400)
  const badShip = await h.req('POST', `/api/orders/purchase/${poEx2.id}/inbound`, { wh: whId, date: '2026-12-30', supplierShipmentId: exS1.id, items: [{ productId: pEx2.id, qty: 10 }] }, h.token);
  assert.equal(badShip.status, 400);

  // === Case 4: Packaging unit (箱 rate=10) + pending docApprove.in approval + voiding D1 ===
  const pBox = await h.ok('POST', '/api/products', { sku: 'Z0033-BOX', name: '箱装错序品', unit: '件', units: [{ name: '箱', rate: 10 }], cost: 50 }, h.token);
  await h.ok('PUT', '/api/settings', { docApprove: { in: true, out: false } }, h.token);
  const poBox = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-30', items: [{ productId: pBox.id, unit: '箱', qty: 10, price: 50 }] }, h.token);
  const bS1 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poBox.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 4, shipUnit: '箱' }],
    packages: [{ trackingNo: 'Z0033-BS1', carrier: '顺丰', pieces: 4, routeId: rt.id }],
  }, h.token);
  await sleep(15);
  const bS2 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poBox.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 3, shipUnit: '箱' }],
    packages: [{ trackingNo: 'Z0033-BS2', carrier: '顺丰', pieces: 3, routeId: rt.id }],
  }, h.token);
  await sleep(15);
  await h.ok('POST', `/api/inbound-parcels/${bS2.parcelIds[0]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 3 }, h.token);
  await sleep(15);
  await h.ok('POST', `/api/orders/purchase/${poBox.id}/inbound`, { wh: whId, date: '2026-12-30', items: [{ productId: pBox.id, unit: '箱', qty: 3 }] }, h.token);
  const boxSnap = await h.ok('GET', '/api/data', undefined, h.token);
  const pendDoc = boxSnap.data.stockDocs.find(d => d.srcOrderId === poBox.id && d.dir === 'in' && d.status === '待审核');
  assert.ok(pendDoc, 'expected pending inbound stockDoc when docApprove.in=true');
  assert.equal(pendDoc.status, '待审核');
  await h.ok('POST', `/api/stockdocs/${pendDoc.id}/approve`, {}, h.token);
  await sleep(15);
  await h.ok('POST', `/api/inbound-parcels/${bS1.parcelIds[0]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 4 }, h.token);
  const smBox = await h.ok('GET', `/api/supplier-shipments/po-summary/${poBox.id}`, undefined, h.token);
  assert.equal(smBox.receivedQty, 30);
  assert.equal(smBox.arrivedPendingStockInQty, 40);
  assert.equal(smBox.unshippedQty, 30);
  assert.equal(smBox.discrepancyQty, 0);
  // Voiding the approved doc restores arrivedPendingStockInQty=70, receivedQty=0, discrepancyQty=0
  await h.ok('POST', `/api/stockdocs/${pendDoc.id}/void`, { reason: '作废重核' }, h.token);
  const smBoxVoid = await h.ok('GET', `/api/supplier-shipments/po-summary/${poBox.id}`, undefined, h.token);
  assert.equal(smBoxVoid.receivedQty, 0);
  assert.equal(smBoxVoid.arrivedPendingStockInQty, 70);
  assert.equal(smBoxVoid.unshippedQty, 30);
  assert.equal(smBoxVoid.discrepancyQty, 0);
});

test('Z 2027-01-01 07:31 P1: ambiguous pending receipt does not steal explicit shipment capacity; manual reconciliation closure & pending edit/void/multi-unit', async t => {
  const h = await startServer(t);
  await h.ok('PUT', '/api/settings', {
    modules: ['dashboard', 'inventory', 'products', 'purchase', 'parties'],
    orderApprove: { purchase: false, sales: false },
    docApprove: { in: false, out: false },
  }, h.token);
  await h.ok('PUT', '/api/inbound-parcels/config', { enabled: true, supplierShipmentEnabled: true }, h.token);
  const st = await h.ok('POST', '/api/inbound-parcels/stations', { name: '终点总仓', address: '1号门', kind: '终点站', sortOrder: 10 }, h.token);
  const rt = await h.ok('POST', '/api/inbound-parcels/routes', { name: '直达总仓', stationIds: [st.id] }, h.token);
  const sup = await h.ok('POST', '/api/suppliers', { name: 'Z0731测试供应商' }, h.token);
  const whId = 'w1';
  const rRole = await h.ok('POST', '/api/roles', { name: 'Z0731只读采购', perms: ['purchase'] }, h.token);
  await h.ok('POST', '/api/users', { username: 'z0731_reader', password: 'Password123!', name: '只读员', roleId: rRole.id }, h.token);
  const readerTok = (await h.ok('POST', '/api/login', { username: 'z0731_reader', password: 'Password123!' })).token;

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const vm = (await import('node:vm')).default;
  const htmlSrc = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');
  const extractFn = name => {
    const start = htmlSrc.indexOf(`function ${name}(`);
    assert.ok(start > 0, `missing ${name}`);
    let i = htmlSrc.indexOf('{', start), d = 0;
    for (; i < htmlSrc.length; i++) {
      const ch = htmlSrc[i];
      if (ch === '{') d++; else if (ch === '}') { d--; if (!d) return htmlSrc.slice(start, i + 1); }
    }
    throw new Error('missing ' + name);
  };
  const evalPo = (standalone, poObj, snap, docsOverride) => {
    const ctx = vm.createContext({
      db: {
        settings: snap.data.settings,
        purchases: snap.data.purchases,
        stockDocs: docsOverride !== undefined ? docsOverride : (snap.data.stockDocs || []),
        supplierShipments: snap.data.supplierShipments || [],
        inboundParcels: snap.data.inboundParcels || [],
        products: snap.data.products || [],
        ...(snap.data.poShipmentMetrics ? { poShipmentMetrics: snap.data.poShipmentMetrics } : {}),
      },
      round4: n => Math.round((+n || 0) * 10000) / 10000,
    });
    vm.runInContext(`${standalone ? '' : extractFn('computePoLineShipmentMetrics')}\n${extractFn('poShipStats')}`, ctx);
    return ctx.poShipStats(poObj);
  };

  // === Case 1: Exact Z 07:31 scenario ===
  // PO=100, S1=40 & S2=30 both arrived -> D1=30 unattributed (ambiguous) -> D2=40 explicit S1
  const p1 = await h.ok('POST', '/api/products', { sku: 'Z0731-P1', name: '待核后显式测试品', unit: '件', cost: 10 }, h.token);
  const po1 = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-30', items: [{ productId: p1.id, qty: 100, price: 10 }] }, h.token);
  const s1 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: po1.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 40 }],
    packages: [{ trackingNo: 'Z0731-S1', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  await sleep(15);
  const s2 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: po1.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 30 }],
    packages: [{ trackingNo: 'Z0731-S2', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  await sleep(15);
  await h.ok('POST', `/api/inbound-parcels/${s1.parcelIds[0]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 1 }, h.token);
  await h.ok('POST', `/api/inbound-parcels/${s2.parcelIds[0]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 1 }, h.token);
  await sleep(15);
  // D1 = 30 unattributed -> ambiguous
  await h.ok('POST', `/api/orders/purchase/${po1.id}/inbound`, { wh: whId, date: '2026-12-30', items: [{ productId: p1.id, qty: 30 }] }, h.token);
  await sleep(15);
  // D2 = 40 explicit S1 -> MUST persist 40 on S1, 0 direct (NOT 10 + 30 direct!)
  await h.ok('POST', `/api/orders/purchase/${po1.id}/inbound`, { wh: whId, date: '2026-12-30', supplierShipmentId: s1.id, items: [{ productId: p1.id, qty: 40 }] }, h.token);

  const snap1 = await h.ok('GET', '/api/data', undefined, h.token);
  const po1Docs = snap1.data.stockDocs.filter(d => d.srcOrderId === po1.id && d.dir === 'in' && d.status === '正常')
    .sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
  assert.equal(po1Docs.length, 2);
  const [d1, d2] = po1Docs;
  assert.equal(d1.shipmentAttribution.lines[0].mode, 'ambiguous');
  assert.equal(d2.supplierShipmentId, s1.id);
  assert.equal(d2.shipmentAttribution.lines[0].mode, 'explicit');
  assert.deepEqual(d2.shipmentAttribution.lines[0].allocations, [{ shipmentId: s1.id, qty: 40 }]);
  assert.equal(d2.shipmentAttribution.lines[0].directQty, 0, 'explicit 40 on S1 MUST NOT spill 30 to direct!');

  const sm1 = await h.ok('GET', `/api/supplier-shipments/po-summary/${po1.id}`, undefined, h.token);
  assert.equal(sm1.receivedQty, 70);
  assert.equal(sm1.shipmentReceivedQty, 70);
  assert.equal(sm1.directReceivedQty, 0, 'directReceivedQty must be 0');
  assert.equal(sm1.arrivedPendingStockInQty, 0);
  assert.equal(sm1.inTransitShippedQty, 0);
  assert.equal(sm1.unshippedQty, 30);
  assert.equal(sm1.discrepancyQty, 0);
  assert.equal(sm1.attributionUncertain, true);

  const pipe1 = (await h.ok('GET', `/api/inventory/supply-pipeline?productId=${p1.id}`, undefined, h.token)).byProductId[p1.id];
  assert.equal(pipe1.stock, 70);
  assert.equal(pipe1.orderedUnshippedQty, 30);
  assert.equal(pipe1.arrivedPendingStockInQty, 0);
  const p1S1 = pipe1.approvedOrders[0].shipments.find(x => x.id === s1.id);
  const p1S2 = pipe1.approvedOrders[0].shipments.find(x => x.id === s2.id);
  assert.equal(p1S1.receivedQty, 40);
  assert.equal(p1S1.confirmedRemainingQty, 0);
  assert.equal(p1S2.receivedQty, 30);
  assert.equal(p1S2.confirmedRemainingQty, 30);

  const readerSnap1 = await h.ok('GET', '/api/data', undefined, readerTok);
  const po1Obj = snap1.data.purchases.find(x => x.id === po1.id);
  for (const [lbl, stFlag, sn, docs] of [
    ['shared full', false, snap1, undefined],
    ['standalone full', true, snap1, undefined],
    ['shared reader(no stockDocs)', false, readerSnap1, []],
    ['standalone reader(no stockDocs)', true, readerSnap1, []],
  ]) {
    const fe = evalPo(stFlag, po1Obj, sn, docs);
    assert.equal(fe.receivedQty, 70, `${lbl} receivedQty`);
    assert.equal(fe.shipmentReceivedQty, 70, `${lbl} shipmentReceivedQty`);
    assert.equal(fe.directReceivedQty, 0, `${lbl} directReceivedQty`);
    assert.equal(fe.arrivedPendingStockInQty, 0, `${lbl} arrivedPendingStockInQty`);
    assert.equal(fe.unshippedQty, 30, `${lbl} unshippedQty`);
    assert.equal(fe.discrepancyQty, 0, `${lbl} discrepancyQty`);
    assert.equal(fe.attributionUncertain, true, `${lbl} attributionUncertain`);
  }

  // === Case 2: GET po-attribution + invalid reconciliation guards + manual reconciliation closure ===
  const attrBefore = await h.ok('GET', `/api/supplier-shipments/po-attribution/${po1.id}`, undefined, h.token);
  assert.equal(attrBefore.hasAmbiguous, true);
  const attrD1 = attrBefore.docs.find(d => d.id === d1.id);
  const attrD2 = attrBefore.docs.find(d => d.id === d2.id);
  assert.equal(attrD1.isAmbiguous, true);
  assert.equal(attrD2.isAmbiguous, false);

  // Over-allocating D1=30 onto already-full S1 must 409!
  const badOver = await h.req('POST', '/api/supplier-shipments/reconcile-attribution', {
    docId: d1.id, mode: 'shipment', supplierShipmentId: s1.id, note: '尝试超配',
  }, h.token);
  assert.equal(badOver.status, 409, JSON.stringify(badOver));

  // Unbalanced split sum must 400!
  const badSum = await h.req('POST', '/api/supplier-shipments/reconcile-attribution', {
    docId: d1.id, mode: 'split', lines: [{ lineIndex: 0, allocations: [{ shipmentId: s2.id, qty: 20 }], directQty: 5 }],
  }, h.token);
  assert.equal(badSum.status, 400, JSON.stringify(badSum));

  // Read-only user with purchase perm (actually canWrite allows purchase? Wait: reader has 'purchase' which IS in canWrite in inbound-parcels)
  // Verify viewer-only role ('inv.view') is strictly 403!
  const vRole = await h.ok('POST', '/api/roles', { name: 'Z0731仅查看', perms: ['inv.view'] }, h.token);
  await h.ok('POST', '/api/users', { username: 'z0731_viewer', password: 'Password123!', name: '查看员', roleId: vRole.id }, h.token);
  const viewerTok = (await h.ok('POST', '/api/login', { username: 'z0731_viewer', password: 'Password123!' })).token;
  const badPerm = await h.req('POST', '/api/supplier-shipments/reconcile-attribution', {
    docId: d1.id, mode: 'shipment', supplierShipmentId: s2.id,
  }, viewerTok);
  assert.equal(badPerm.status, 403, JSON.stringify(badPerm));

  // Valid manual reconciliation: D1=30 -> S2
  const stockLogsBefore = (await h.ok('GET', '/api/data', undefined, h.token)).data.stockLogs.length;
  const recOk = await h.ok('POST', '/api/supplier-shipments/reconcile-attribution', {
    docId: d1.id, mode: 'shipment', supplierShipmentId: s2.id, note: '核对运单确认本批为S2',
  }, h.token);
  assert.equal(recOk.ok, true);
  assert.equal(recOk.poSummary.attributionUncertain, false);
  assert.equal(recOk.poSummary.receivedQty, 70);
  assert.equal(recOk.poSummary.shipmentReceivedQty, 70);
  assert.equal(recOk.poSummary.directReceivedQty, 0);
  assert.equal(recOk.poSummary.arrivedPendingStockInQty, 0);
  assert.equal(recOk.poSummary.unshippedQty, 30);
  assert.equal(recOk.poSummary.discrepancyQty, 0);
  const snapAfterRec = await h.ok('GET', '/api/data', undefined, h.token);
  assert.equal(snapAfterRec.data.stockLogs.length, stockLogsBefore, 'reconciliation must NOT create extra stockLogs');
  assert.equal(snapAfterRec.data.products.find(p => p.id === p1.id).stock, 70, 'reconciliation must NOT change stock');

  // Split & direct reconciliation check on a fresh PO
  const pSp = await h.ok('POST', '/api/products', { sku: 'Z0731-SP', name: '拆分直收核对品', unit: '件', cost: 10 }, h.token);
  const poSp = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-30', items: [{ productId: pSp.id, qty: 100, price: 10 }] }, h.token);
  const spS1 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poSp.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 40 }],
    packages: [{ trackingNo: 'Z0731-SP1', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  const spS2 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poSp.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 30 }],
    packages: [{ trackingNo: 'Z0731-SP2', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  await h.ok('POST', `/api/inbound-parcels/${spS1.parcelIds[0]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 1 }, h.token);
  await h.ok('POST', `/api/inbound-parcels/${spS2.parcelIds[0]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 1 }, h.token);
  await h.ok('POST', `/api/orders/purchase/${poSp.id}/inbound`, { wh: whId, date: '2026-12-30', items: [{ productId: pSp.id, qty: 30 }] }, h.token);
  const spDoc = (await h.ok('GET', '/api/data', undefined, h.token)).data.stockDocs.find(d => d.srcOrderId === poSp.id && d.dir === 'in' && d.status === '正常');
  // Split 20 S1 + 10 S2 -> both partially received, discrepancyQty reflects real remaining on both
  const spRes = await h.ok('POST', '/api/supplier-shipments/reconcile-attribution', {
    docId: spDoc.id, mode: 'split', note: '混箱拆点',
    lines: [{ lineIndex: 0, allocations: [{ shipmentId: spS1.id, qty: 20 }, { shipmentId: spS2.id, qty: 10 }], directQty: 0 }],
  }, h.token);
  assert.equal(spRes.poSummary.attributionUncertain, false);
  assert.equal(spRes.poSummary.shipmentReceivedQty, 30);
  assert.equal(spRes.poSummary.directReceivedQty, 0);
  assert.equal(spRes.poSummary.discrepancyQty, 40, 'after confirming 20/40 on S1 and 10/30 on S2, real shortage is 20+20=40');
  // Re-reconcile as direct receipt -> both shipments have 0 received, unshipped shrinks by 30
  const dirRes = await h.ok('POST', '/api/supplier-shipments/reconcile-attribution', {
    docId: spDoc.id, mode: 'direct', note: '实为客户自提直收',
  }, h.token);
  assert.equal(dirRes.poSummary.directReceivedQty, 30);
  assert.equal(dirRes.poSummary.shipmentReceivedQty, 0);
  assert.equal(dirRes.poSummary.arrivedPendingStockInQty, 70);
  assert.equal(dirRes.poSummary.unshippedQty, 0);
  assert.equal(dirRes.poSummary.discrepancyQty, 0);

  // === Case 3: Pending edit updating supplierShipmentId + approval + voiding D2 + multi-unit ===
  const pBox = await h.ok('POST', '/api/products', { sku: 'Z0731-BOX', name: '箱装核对品', unit: '件', units: [{ name: '箱', rate: 10 }], cost: 50 }, h.token);
  await h.ok('PUT', '/api/settings', { docApprove: { in: true, out: false } }, h.token);
  const poBox = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-30', items: [{ productId: pBox.id, unit: '箱', qty: 10, price: 50 }] }, h.token);
  const bS1 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poBox.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 4, shipUnit: '箱' }],
    packages: [{ trackingNo: 'Z0731-BS1', carrier: '顺丰', pieces: 4, routeId: rt.id }],
  }, h.token);
  const bS2 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poBox.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 3, shipUnit: '箱' }],
    packages: [{ trackingNo: 'Z0731-BS2', carrier: '顺丰', pieces: 3, routeId: rt.id }],
  }, h.token);
  await h.ok('POST', `/api/inbound-parcels/${bS1.parcelIds[0]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 4 }, h.token);
  await h.ok('POST', `/api/inbound-parcels/${bS2.parcelIds[0]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 3 }, h.token);
  // Create pending doc initially pointing to bS2, edit to bS1 via PUT /api/stockdocs/:id, then approve!
  await h.ok('POST', `/api/orders/purchase/${poBox.id}/inbound`, { wh: whId, date: '2026-12-30', supplierShipmentId: bS2.id, items: [{ productId: pBox.id, unit: '箱', qty: 4 }] }, h.token);
  const pendDoc = (await h.ok('GET', '/api/data', undefined, h.token)).data.stockDocs.find(d => d.srcOrderId === poBox.id && d.dir === 'in' && d.status === '待审核');
  assert.equal(pendDoc.supplierShipmentId, bS2.id);
  const edited = await h.ok('PUT', `/api/stockdocs/${pendDoc.id}`, {
    dir: 'in', type: '采购入库', wh: whId, date: '2026-12-30', srcOrderId: poBox.id, srcOrderKind: 'purchase',
    supplierShipmentId: bS1.id, items: [{ productId: pBox.id, unit: '箱', qty: 4, sourceLine: 0 }],
  }, h.token);
  assert.equal(edited.supplierShipmentId, bS1.id);
  await h.ok('POST', `/api/stockdocs/${pendDoc.id}/approve`, {}, h.token);
  const smBox = await h.ok('GET', `/api/supplier-shipments/po-summary/${poBox.id}`, undefined, h.token);
  assert.equal(smBox.receivedQty, 40);
  assert.equal(smBox.shipmentReceivedQty, 40);
  assert.equal(smBox.directReceivedQty, 0);
  assert.equal(smBox.arrivedPendingStockInQty, 30);
  assert.equal(smBox.unshippedQty, 30);
  assert.equal(smBox.discrepancyQty, 0);
  // Voiding approved doc restores arrivedPendingStockInQty=70
  await h.ok('POST', `/api/stockdocs/${pendDoc.id}/void`, { reason: '测试作废' }, h.token);
  const smBoxVoid = await h.ok('GET', `/api/supplier-shipments/po-summary/${poBox.id}`, undefined, h.token);
  assert.equal(smBoxVoid.receivedQty, 0);
  assert.equal(smBoxVoid.arrivedPendingStockInQty, 70);
  assert.equal(smBoxVoid.unshippedQty, 30);
  assert.equal(smBoxVoid.discrepancyQty, 0);

  // === Case 4: Legacy doc without shipmentAttribution -> flagged ambiguous & reconciled to S1=40 revealing true shortage 10 ===
  await h.ok('PUT', '/api/settings', { docApprove: { in: false, out: false } }, h.token);
  const pLg = await h.ok('POST', '/api/products', { sku: 'Z0731-LEG', name: '历史歧义核对品', unit: '件', cost: 10 }, h.token);
  const poLg = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-30', items: [{ productId: pLg.id, qty: 100, price: 10 }] }, h.token);
  const lgS1 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poLg.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 40 }],
    packages: [{ trackingNo: 'Z0731-LG1', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  const lgS2 = await h.ok('POST', '/api/supplier-shipments', {
    purchaseOrderId: poLg.id, shipDate: '2026-12-30',
    items: [{ poLineIndex: 0, shippedQty: 30 }],
    packages: [{ trackingNo: 'Z0731-LG2', carrier: '顺丰', pieces: 1, routeId: rt.id }],
  }, h.token);
  await h.ok('POST', `/api/inbound-parcels/${lgS1.parcelIds[0]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 1 }, h.token);
  await h.ok('POST', `/api/inbound-parcels/${lgS2.parcelIds[0]}/confirm`, { stationId: st.id, entryMode: 'self', receiver: '仓管', pieces: 1 }, h.token);
  await h.ok('POST', `/api/orders/purchase/${poLg.id}/inbound`, { wh: whId, date: '2026-12-30', items: [{ productId: pLg.id, qty: 30 }] }, h.token);
  const bkLg = await h.ok('GET', '/api/backup', undefined, h.token);
  const bkLgDoc = bkLg.data.stockDocs.find(d => d.srcOrderId === poLg.id && d.dir === 'in' && d.status === '正常');
  assert.ok(bkLgDoc, 'expected active legacy doc');
  delete bkLgDoc.shipmentAttribution;
  await h.ok('POST', '/api/restore', bkLg, h.token);
  const attrLg = await h.ok('GET', `/api/supplier-shipments/po-attribution/${poLg.id}`, undefined, h.token);
  assert.equal(attrLg.hasAmbiguous, true, 'legacy ambiguous doc must be flagged');
  const attrLgDoc = attrLg.docs.find(d => d.id === bkLgDoc.id);
  assert.equal(attrLgDoc?.isAmbiguous, true);
  const recLg = await h.ok('POST', '/api/supplier-shipments/reconcile-attribution', {
    docId: bkLgDoc.id, mode: 'shipment', supplierShipmentId: lgS1.id, note: '历史单确认归属S1，少收10件',
  }, h.token);
  assert.equal(recLg.poSummary.attributionUncertain, false);
  assert.equal(recLg.poSummary.discrepancyQty, 10, 'binding 30 onto S1(40) must reveal real shortage 10');
  assert.equal(recLg.poSummary.shipmentReceivedQty, 30);
  assert.equal(recLg.poSummary.directReceivedQty, 0);
  assert.equal((await h.ok('GET', '/api/data', undefined, h.token)).data.products.find(p => p.id === pLg.id).stock, 30, 'stock must remain 30');
});
