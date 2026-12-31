import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SERVER = path.join(ROOT, 'src/server.js');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

async function startServer(t, { password = 'TestPassword123!' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-ip-'));
  const port = 21000 + Math.floor(Math.random() * 15000);
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1', '--no-open'], {
    env: { ...process.env, ERP_DATA: dir, ERP_HOST: '127.0.0.1', XERP_NO_DEMO: '1', XERP_ADMIN_PASSWORD: password, TZ: 'Asia/Shanghai' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { try { child.kill('SIGTERM'); } catch {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const base = `http://127.0.0.1:${port}`;
  const req = async (method, p, body, token) => {
    const res = await fetch(base + p, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  };
  const ok = async (method, p, body, token) => {
    const r = await req(method, p, body, token);
    assert.equal(r.status, 200, `${method} ${p} failed (${r.status}): ${JSON.stringify(r.body)}`);
    return r.body;
  };
  for (let i = 0; i < 60; i++) {
    try { const r = await req('GET', '/api/health'); if (r.status === 200 || r.status === 404) break; } catch {}
    await new Promise(r => setTimeout(r, 150));
  }
  const login = await ok('POST', '/api/login', { username: 'admin', password });
  const token = login.token;
  await ok('PUT', '/api/settings', { company: '通用测试公司', modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties', 'reports'] }, token);
  return { base, req, ok, token, dir, port };
}

test('1. Default OFF isolation: disabled ledger blocks APIs, summary returns disabled, visibleData empty', async t => {
  const h = await startServer(t);
  const cfg = await h.ok('GET', '/api/inbound-parcels/config', undefined, h.token);
  assert.equal(cfg.enabled, false);
  const sumOff = await h.ok('GET', '/api/inbound-parcels/summary', undefined, h.token);
  assert.equal(sumOff.enabled, false);
  assert.equal(sumOff.pendingCount, 0);
  const blockedList = await h.req('GET', '/api/inbound-parcels', undefined, h.token);
  assert.equal(blockedList.status, 400);
  const blockedCreate = await h.req('POST', '/api/inbound-parcels/stations', { name: 'S1' }, h.token);
  assert.equal(blockedCreate.status, 400);
  const dataOff = await h.ok('GET', '/api/data', undefined, h.token);
  assert.deepEqual(dataOff.data ? dataOff.data.inboundParcels : dataOff.inboundParcels, []);
});

test('2. 9 custom stations, multi-route templates, template edit immutability, station delete protection', async t => {
  const h = await startServer(t);
  await h.ok('PUT', '/api/inbound-parcels/config', { enabled: true }, h.token);

  // Create 9 custom generic stations
  const stations = [];
  for (let i = 1; i <= 9; i++) {
    const s = await h.ok('POST', '/api/inbound-parcels/stations', {
      name: `自定义站点-${i}`,
      address: `示例地址区-${i} 号`,
      kind: i === 1 ? '收货点' : i === 9 ? '终点站' : '中转站',
      sortOrder: i * 10,
    }, h.token);
    stations.push(s);
  }
  assert.equal(stations.length, 9);

  // Create routes: direct (1-stop), 2-stop, 4-stop, 9-stop
  const rDirect = await h.ok('POST', '/api/inbound-parcels/routes', { name: '直达单站路线', stationIds: [stations[8].id] }, h.token);
  const r2 = await h.ok('POST', '/api/inbound-parcels/routes', { name: '两站路线', stationIds: [stations[0].id, stations[8].id] }, h.token);
  const r4 = await h.ok('POST', '/api/inbound-parcels/routes', { name: '四站路线', stationIds: [stations[0].id, stations[2].id, stations[5].id, stations[8].id] }, h.token);
  const r9 = await h.ok('POST', '/api/inbound-parcels/routes', { name: '九站全链路线', stationIds: stations.map(s => s.id) }, h.token);
  assert.equal(rDirect.stationIds.length, 1);
  assert.equal(r9.stationIds.length, 9);

  // Register a parcel on r2
  const p = await h.ok('POST', '/api/inbound-parcels', { trackingNo: '000111222333444', routeId: r2.id, carrier: '示例物流', supplierName: '示例供应商A', totalPieces: 3 }, h.token);
  assert.equal(p.trackingNo, '000111222333444', 'leading zeros preserved');
  assert.equal(p.routeSteps.length, 2);
  assert.equal(p.carrierTrackingStatus, '未查询');

  // Edit route template & rename station -> existing parcel snapshot MUST stay unchanged!
  await h.ok('PUT', `/api/inbound-parcels/stations/${stations[0].id}`, { name: '改名后站点-1', address: '新地址' }, h.token);
  await h.ok('PUT', `/api/inbound-parcels/routes/${r2.id}`, { name: '改名两站路线', stationIds: [stations[1].id, stations[3].id, stations[8].id] }, h.token);
  const listed = await h.ok('GET', '/api/inbound-parcels', undefined, h.token);
  const afterP = listed.items.find(x => x.id === p.id);
  assert.equal(afterP.routeName, '两站路线');
  assert.equal(afterP.routeSteps.length, 2);
  assert.equal(afterP.routeSteps[0].stationName, '自定义站点-1', 'station rename must not rewrite historical parcel snapshot');

  // Station referenced by history cannot be deleted (400), disable allowed
  const delBlocked = await h.req('DELETE', `/api/inbound-parcels/stations/${stations[0].id}`, undefined, h.token);
  assert.equal(delBlocked.status, 400);
  assert.match(delBlocked.body.error, /停用/);
  await h.ok('PUT', `/api/inbound-parcels/stations/${stations[0].id}`, { enabled: false }, h.token);

  // Delete route template allowed while parcel snapshot stays intact
  await h.ok('DELETE', `/api/inbound-parcels/routes/${r4.id}`, undefined, h.token);
  const stillThere = (await h.ok('GET', '/api/inbound-parcels', undefined, h.token)).items.find(x => x.id === p.id);
  assert.equal(stillThere.routeSteps.length, 2);
});

test('3. 100 synthetic parcels: sequential confirm, skip block, idempotent duplicate scan, exception, LIFO undo, final-only completion, zero stock/finance impact', async t => {
  const h = await startServer(t);
  await h.ok('PUT', '/api/inbound-parcels/config', { enabled: true }, h.token);
  const s1 = await h.ok('POST', '/api/inbound-parcels/stations', { name: '站A', kind: '收货点', sortOrder: 10 }, h.token);
  const s2 = await h.ok('POST', '/api/inbound-parcels/stations', { name: '站B', kind: '中转站', sortOrder: 20 }, h.token);
  const s3 = await h.ok('POST', '/api/inbound-parcels/stations', { name: '站C', kind: '终点站', sortOrder: 30 }, h.token);
  const rt = await h.ok('POST', '/api/inbound-parcels/routes', { name: '三站标准线', stationIds: [s1.id, s2.id, s3.id] }, h.token);

  const beforeData = (await h.ok('GET', '/api/data', undefined, h.token));
  const bd = beforeData.data || beforeData;
  const beforeLogs = (bd.stockLogs || []).length;
  const beforeDocs = (bd.stockDocs || []).length;
  const beforeFin = (bd.finance || []).length;

  // Create 100 synthetic parcels via batch-text
  const lines = Array.from({ length: 100 }, (_, i) => `${String(i + 1).padStart(6, '0')}999999999999,物流${i % 3 + 1},供应商${i % 5 + 1},ORD-${i + 1},2,地址${i % 8 + 1}`);
  const batchRes = await h.ok('POST', '/api/inbound-parcels/batch-text', { text: lines.join('\n'), routeId: rt.id }, h.token);
  assert.equal(batchRes.createdCount, 100);
  const p0 = batchRes.created[0];

  // Skip-station blocked (attempt step 2 before step 0)
  const skipRes = await h.req('POST', `/api/inbound-parcels/${p0.id}/confirm`, { stationId: s3.id, receiver: '张三' }, h.token);
  assert.equal(skipRes.status, 400);
  assert.match(skipRes.body.error, /禁止跳站/);

  // Confirm step 1 (s1) -> status 在途 (NOT 已完成!)
  const c1 = await h.ok('POST', '/api/inbound-parcels/scan-confirm', { trackingNo: p0.trackingNo, stationId: s1.id, receiver: '签收甲', pieces: 2 }, h.token);
  assert.equal(c1.parcel.status, '在途');
  assert.equal(c1.completed, false);

  // Idempotent duplicate scan at s1
  const dup = await h.ok('POST', '/api/inbound-parcels/scan-confirm', { trackingNo: p0.trackingNo, stationId: s1.id, receiver: '另一个人', pieces: 99 }, h.token);
  assert.equal(dup.idempotent, true);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.parcel.routeSteps[0].receiver, '签收甲', 'duplicate scan must not overwrite original receiver');
  assert.equal(dup.parcel.routeSteps[0].pieces, 2, 'duplicate scan must not double count pieces');

  // Mark exception at s2 -> confirm blocked until resolved
  const exc = await h.ok('POST', `/api/inbound-parcels/${p0.id}/exception`, { reason: '外箱潮湿' }, h.token);
  assert.equal(exc.status, '异常');
  const blockedConfirm = await h.req('POST', `/api/inbound-parcels/${p0.id}/confirm`, { stationId: s2.id }, h.token);
  assert.equal(blockedConfirm.status, 400);
  const resolved = await h.ok('POST', `/api/inbound-parcels/${p0.id}/resolve-exception`, { note: '内部完好' }, h.token);
  assert.equal(resolved.status, '在途');

  // Confirm s2 -> still 在途; confirm s3 -> 已完成!
  const c2 = await h.ok('POST', `/api/inbound-parcels/${p0.id}/confirm`, { stationId: s2.id, receiver: '签收乙' }, h.token);
  assert.equal(c2.parcel.status, '在途');
  const c3 = await h.ok('POST', `/api/inbound-parcels/${p0.id}/confirm`, { stationId: s3.id, receiver: '签收丙' }, h.token);
  assert.equal(c3.parcel.status, '已完成');
  assert.equal(c3.completed, true);

  // Undo without reason rejected; undo with reason reverts ONLY final step and keeps full audit trail
  const undoNoReason = await h.req('POST', `/api/inbound-parcels/${p0.id}/undo-step`, { reason: '' }, h.token);
  assert.equal(undoNoReason.status, 400);
  const undone = await h.ok('POST', `/api/inbound-parcels/${p0.id}/undo-step`, { reason: '误扫末站' }, h.token);
  assert.equal(undone.status, '在途');
  assert.equal(undone.routeSteps[2].status, 'pending');
  assert.ok(undone.logs.some(lg => lg.action === 'undo_step' && lg.previousReceiver === '签收丙' && lg.reason === '误扫末站'));

  // Zero stock/finance side effects
  const afterData = await h.ok('GET', '/api/data', undefined, h.token);
  const ad = afterData.data || afterData;
  assert.equal((ad.stockLogs || []).length, beforeLogs);
  assert.equal((ad.stockDocs || []).length, beforeDocs);
  assert.equal((ad.finance || []).length, beforeFin);
});

test('4. Consolidation, partial arrival, split preserving history, and per-parcel final verification', async t => {
  const h = await startServer(t);
  await h.ok('PUT', '/api/inbound-parcels/config', { enabled: true }, h.token);
  const s1 = await h.ok('POST', '/api/inbound-parcels/stations', { name: '仓点1' }, h.token);
  const rt = await h.ok('POST', '/api/inbound-parcels/routes', { name: '直达', stationIds: [s1.id] }, h.token);
  const p1 = await h.ok('POST', '/api/inbound-parcels', { trackingNo: 'T-CON-1', routeId: rt.id, totalPieces: 2 }, h.token);
  const p2 = await h.ok('POST', '/api/inbound-parcels', { trackingNo: 'T-CON-2', routeId: rt.id, totalPieces: 3 }, h.token);
  const p3 = await h.ok('POST', '/api/inbound-parcels', { trackingNo: 'T-CON-3', routeId: rt.id, totalPieces: 1 }, h.token);

  const cons = await h.ok('POST', '/api/inbound-parcels/consolidations', { masterTrackingNo: 'MASTER-001', parcelIds: [p1.id, p2.id, p3.id] }, h.token);
  assert.equal(cons.status, '已合并');

  // Verify p1 only -> 部分到达/核对中
  const v1 = await h.ok('POST', `/api/inbound-parcels/consolidations/${cons.id}/verify-parcel`, { parcelId: p1.id, confirmFinalStep: true, verifiedPieces: 2 }, h.token);
  assert.equal(v1.consolidation.status, '部分到达/核对中');
  assert.equal(v1.parcel.status, '已完成');

  // Split p3 out -> p3 preserves its independent history and logs split
  const sp = await h.ok('POST', `/api/inbound-parcels/consolidations/${cons.id}/split`, { parcelIds: [p3.id] }, h.token);
  assert.equal(sp.consolidation.parcelIds.length, 2);

  // Verify remaining p2 -> consolidation completes 已全部核对!
  const v2 = await h.ok('POST', `/api/inbound-parcels/consolidations/${cons.id}/verify-parcel`, { parcelId: p2.id, confirmFinalStep: true, verifiedPieces: 3 }, h.token);
  assert.equal(v2.consolidation.status, '已全部核对');

  const all = (await h.ok('GET', '/api/inbound-parcels', undefined, h.token)).items;
  const p3After = all.find(x => x.id === p3.id);
  assert.equal(p3After.consolidationId, '');
  assert.ok(p3After.logs.some(lg => lg.action === 'consolidation_split'));
});

test('5. Synthetic 155 rows x 50 columns Alibaba/1688 import: leading zeros, 20-digit tracking, dedup, multi-tracking, empty review, zero sensitive leakage', async t => {
  const h = await startServer(t);
  await h.ok('PUT', '/api/inbound-parcels/config', { enabled: true }, h.token);
  const s1 = await h.ok('POST', '/api/inbound-parcels/stations', { name: '收货总站' }, h.token);
  const rt = await h.ok('POST', '/api/inbound-parcels/routes', { name: '默认收货', stationIds: [s1.id] }, h.token);

  // Build 50 columns (7 Alibaba-style logistics columns + 43 unrelated/sensitive columns)
  const extraHeaders = Array.from({ length: 43 }, (_, i) => `无关敏感列_${i + 1}`);
  const headers = ['订单编号', '卖家公司名', '物流公司', '运单号', '收货地址', '件数', '货品标题', ...extraHeaders];
  assert.equal(headers.length, 50);

  const sensitiveToken = 'SECRET_SENSITIVE_ID_99998888';
  const rows = [];
  for (let i = 0; i < 155; i++) {
    let orderNo = `ALI20261231${String(i).padStart(6, '0')}`;
    let tracking = `000${String(1000000000000000n + BigInt(i))}`; // leading zero + 19 digits
    if (i === 0) tracking = '98765432109876543210'; // 20-digit tracking no
    else if (i === 1 || i === 2) tracking = '000999888777666555'; // duplicate product rows share same tracking!
    else if (i === 3) tracking = 'MULTI0001, MULTI0002'; // 1 order -> 2 tracking nos!
    else if (i === 4 || i === 5) tracking = ''; // empty tracking rows -> manual review
    const extras = extraHeaders.map(() => `${sensitiveToken}_${i}`);
    rows.push([orderNo, `示例卖家_${i % 10}`, `快递商_${i % 3}`, tracking, `示例地址_${i % 4}`, '1', `货品_${i}`, ...extras]);
  }
  assert.equal(rows.length, 155);

  const prev = await h.ok('POST', '/api/inbound-parcels/import/preview', { headers, rows, includeEmptyTracking: true }, h.token);
  assert.equal(prev.stats.rawRowCount, 155);
  assert.equal(prev.stats.ignoredColumnCount, 43);
  assert.equal(prev.stats.mergedRowCount, 1, '2 rows share 000999888777666555 -> 1 merged');
  assert.equal(prev.stats.splitMultiTrackingCount, 1, '1 order with 2 tracking nos -> +1 split');
  assert.equal(prev.stats.emptyTrackingCount, 2);
  // 155 - 2 empty - 1 merged + 1 split = 153 unique parcels
  assert.equal(prev.stats.uniqueParcelCount, 153);
  assert.equal(prev.stats.willCommitCount, 155);
  assert.ok(!JSON.stringify(prev).includes(sensitiveToken), 'NO sensitive unmapped column value may appear in preview');

  const committed = await h.ok('POST', '/api/inbound-parcels/import/commit', { headers, rows, defaultRouteId: rt.id, includeEmptyTracking: true }, h.token);
  assert.equal(committed.createdCount, 155);
  assert.equal(committed.emptyReviewCount, 2);
  assert.ok(!JSON.stringify(committed).includes(sensitiveToken), 'NO sensitive unmapped column value may appear in commit response');

  const allRes = await h.ok('GET', '/api/inbound-parcels', undefined, h.token);
  assert.equal(allRes.items.length, 155);
  assert.ok(allRes.items.some(p => p.trackingNo === '98765432109876543210'), '20-digit tracking preserved');
  assert.ok(allRes.items.some(p => p.trackingNo === '000999888777666555'), 'leading zeros preserved');
  assert.ok(allRes.items.some(p => p.trackingNo === 'MULTI0001') && allRes.items.some(p => p.trackingNo === 'MULTI0002'), 'multi-tracking split');
  assert.equal(allRes.kpis.needsReview, 2);
  assert.ok(!JSON.stringify(allRes).includes(sensitiveToken), 'NO sensitive unmapped column value persisted in DB');
});

test('6. Backup/restore round-trip & legacy backup compatibility (LEGACY_OPT_COLS)', async t => {
  const h = await startServer(t);
  await h.ok('PUT', '/api/inbound-parcels/config', { enabled: true }, h.token);
  const s1 = await h.ok('POST', '/api/inbound-parcels/stations', { name: '备份站1' }, h.token);
  const rt = await h.ok('POST', '/api/inbound-parcels/routes', { name: '备份线', stationIds: [s1.id] }, h.token);
  await h.ok('POST', '/api/inbound-parcels', { trackingNo: 'BAK-0001', routeId: rt.id }, h.token);

  const bak = await h.ok('GET', '/api/backup', undefined, h.token);
  assert.equal(bak.settings.inboundParcelConfig.enabled, true);
  assert.equal(bak.data.inboundParcels.length, 1);

  // Restore full backup into fresh server
  const h2 = await startServer(t);
  await h2.ok('POST', '/api/restore', bak, h2.token);
  const after = await h2.ok('GET', '/api/inbound-parcels', undefined, h2.token);
  assert.equal(after.items.length, 1);
  assert.equal(after.items[0].trackingNo, 'BAK-0001');

  // Restore legacy backup missing parcel collections into fresh server (schemaVersion 1)
  const h3 = await startServer(t);
  const legBak = JSON.parse(JSON.stringify(bak));
  legBak.schemaVersion = 1;
  delete legBak.data.parcelStations;
  delete legBak.data.parcelRoutes;
  delete legBak.data.inboundParcels;
  delete legBak.data.parcelConsolidations;
  await h3.ok('POST', '/api/restore', legBak, h3.token);
});

test('7. Honest local photo recognition check in index.html (never fakes OCR)', () => {
  assert.match(HTML, /typeof window\.BarcodeDetector === 'function'/);
  assert.match(HTML, /不调用外部 OCR 服务，也绝不伪造识别能力/);
});
