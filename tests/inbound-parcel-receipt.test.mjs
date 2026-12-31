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
  assert.equal(p.carrierTrackingStatus, '未配置');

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

test('8. Self vs proxy receipt attribution, validation, and undo audit snapshot', async t => {
  const h = await startServer(t);
  await h.ok('PUT', '/api/inbound-parcels/config', { enabled: true }, h.token);
  const s1 = await h.ok('POST', '/api/inbound-parcels/stations', { name: '门岗A' }, h.token);
  const s2 = await h.ok('POST', '/api/inbound-parcels/stations', { name: '仓库B' }, h.token);
  const rt = await h.ok('POST', '/api/inbound-parcels/routes', { name: '两站线', stationIds: [s1.id, s2.id] }, h.token);
  const p = await h.ok('POST', '/api/inbound-parcels', { trackingNo: 'ATTR-0001', routeId: rt.id, totalPieces: 2 }, h.token);

  // Proxy confirm without actual receiver -> rejected 400
  const badProxy = await h.req('POST', `/api/inbound-parcels/${p.id}/confirm`, { stationId: s1.id, entryMode: 'proxy', receiver: '' }, h.token);
  assert.equal(badProxy.status, 400);
  assert.match(badProxy.body.error, /实际签收人/);

  // Valid proxy confirm via scan-confirm -> records actual receiver + operator + proxy + scan
  const c1 = await h.ok('POST', '/api/inbound-parcels/scan-confirm', {
    trackingNo: 'ATTR-0001', stationId: s1.id, entryMode: 'proxy', receiver: '门岗值班员甲', pieces: 2, note: '电话核实后代录',
  }, h.token);
  assert.equal(c1.parcel.routeSteps[0].entryMode, 'proxy');
  assert.equal(c1.parcel.routeSteps[0].confirmChannel, 'scan');
  assert.equal(c1.parcel.routeSteps[0].receiver, '门岗值班员甲');
  assert.equal(c1.parcel.routeSteps[0].confirmedBy, '管理员');

  // Self confirm at s2 -> receiver defaults to operator, entryMode self, confirmChannel manual
  const c2 = await h.ok('POST', `/api/inbound-parcels/${p.id}/confirm`, { stationId: s2.id, entryMode: 'self' }, h.token);
  assert.equal(c2.parcel.routeSteps[1].entryMode, 'self');
  assert.equal(c2.parcel.routeSteps[1].confirmChannel, 'manual');
  assert.equal(c2.parcel.routeSteps[1].receiver, '管理员');
  assert.equal(c2.parcel.routeSteps[1].confirmedBy, '管理员');
  assert.equal(c2.parcel.status, '已完成');

  // Undo captures full attribution snapshot
  const undone = await h.ok('POST', `/api/inbound-parcels/${p.id}/undo-step`, { reason: '测试撤销归属留痕' }, h.token);
  const log = undone.logs.find(x => x.action === 'undo_step');
  assert.equal(log.previousEntryMode, 'self');
  assert.equal(log.previousConfirmChannel, 'manual');
  assert.equal(log.previousConfirmedBy, '管理员');
});

test('9. Per-station batch file import confirm: preview classifies ready/dup/batch-dup/skip/exception/not-found/invalid, commit only confirms target station', async t => {
  const h = await startServer(t);
  await h.ok('PUT', '/api/inbound-parcels/config', { enabled: true }, h.token);
  const s1 = await h.ok('POST', '/api/inbound-parcels/stations', { name: '第一站' }, h.token);
  const s2 = await h.ok('POST', '/api/inbound-parcels/stations', { name: '第二站' }, h.token);
  const rt = await h.ok('POST', '/api/inbound-parcels/routes', { name: '双站批量线', stationIds: [s1.id, s2.id] }, h.token);

  const pReady = await h.ok('POST', '/api/inbound-parcels', { trackingNo: 'BI-READY-1', routeId: rt.id, totalPieces: 2 }, h.token);
  const pDup = await h.ok('POST', '/api/inbound-parcels', { trackingNo: 'BI-DUP-1', routeId: rt.id, totalPieces: 1 }, h.token);
  await h.ok('POST', `/api/inbound-parcels/${pDup.id}/confirm`, { stationId: s1.id, receiver: '已签甲' }, h.token);
  const pExc = await h.ok('POST', '/api/inbound-parcels', { trackingNo: 'BI-EXC-1', routeId: rt.id, totalPieces: 1 }, h.token);
  await h.ok('POST', `/api/inbound-parcels/${pExc.id}/exception`, { reason: '破损' }, h.token);
  await h.ok('POST', '/api/inbound-parcels', { trackingNo: 'BI-PROXY-BAD', routeId: rt.id, totalPieces: 1 }, h.token);

  const headers = ['运单号', '实际签收人', '包裹件数', '签收方式', '备注'];
  const rows = [
    ['BI-READY-1', '收货员A', '2', '核实代录', '核实已到'],
    ['BI-READY-1', '收货员A', '2', '本人签收', '批内重复'],
    ['BI-DUP-1', '新签收人', '99', '本人签收', '站点已签'],
    ['BI-EXC-1', '收货员A', '1', '本人签收', '异常件'],
    ['BI-NOT-EXIST', '收货员A', '1', '本人签收', '未登记'],
    ['BI-PROXY-BAD', '', '1', '核实代录', '缺实际签收人'],
  ];

  // Preview at Station 1
  const prev1 = await h.ok('POST', '/api/inbound-parcels/confirm-import/preview', { stationId: s1.id, headers, rows }, h.token);
  assert.equal(prev1.summary.ready, 1);
  assert.equal(prev1.summary.inBatchDuplicate, 1);
  assert.equal(prev1.summary.duplicate, 1);
  assert.equal(prev1.summary.exceptionBlocked, 1);
  assert.equal(prev1.summary.notFound, 1);
  assert.equal(prev1.summary.invalidRow, 1);

  // Preview BI-READY-1 at Station 2 BEFORE Station 1 is confirmed -> skip_blocked!
  const prevSkip = await h.ok('POST', '/api/inbound-parcels/confirm-import/preview', {
    stationId: s2.id, headers, rows: [['BI-READY-1', '终站员', '2', '本人签收', '']],
  }, h.token);
  assert.equal(prevSkip.summary.skipBlocked, 1);
  assert.equal(prevSkip.summary.ready, 0);

  // Commit at Station 1 -> confirms ONLY BI-READY-1 at Station 1 (NEVER auto-confirms Station 2!)
  const committed = await h.ok('POST', '/api/inbound-parcels/confirm-import/commit', { stationId: s1.id, headers, rows }, h.token);
  assert.equal(committed.confirmedCount, 1);
  assert.equal(committed.completedCount, 0);
  assert.equal(committed.skippedDuplicateCount, 2);
  assert.equal(committed.blockedCount, 3);

  const listed = (await h.ok('GET', '/api/inbound-parcels', undefined, h.token)).items;
  const rAfter = listed.find(x => x.id === pReady.id);
  assert.equal(rAfter.status, '在途');
  assert.equal(rAfter.routeSteps[0].status, 'confirmed');
  assert.equal(rAfter.routeSteps[0].confirmChannel, 'batch_import');
  assert.equal(rAfter.routeSteps[0].entryMode, 'proxy');
  assert.equal(rAfter.routeSteps[0].receiver, '收货员A');
  assert.equal(rAfter.routeSteps[1].status, 'pending', 'must NEVER auto-confirm subsequent station');

  const dAfter = listed.find(x => x.id === pDup.id);
  assert.equal(dAfter.routeSteps[0].receiver, '已签甲', 'duplicate batch row must not overwrite existing receiver');
  assert.equal(dAfter.routeSteps[0].pieces, 1, 'duplicate batch row must not double count pieces');
});

test('10. Optional PO link, parcel-vs-item qty separation, partial/shortage inbound handoff, duplicate-inbound block & standalone parcel', async t => {
  const h = await startServer(t);
  await h.ok('PUT', '/api/inbound-parcels/config', { enabled: true }, h.token);
  const s1 = await h.ok('POST', '/api/inbound-parcels/stations', { name: '总仓收货点' }, h.token);
  const rt = await h.ok('POST', '/api/inbound-parcels/routes', { name: '直达', stationIds: [s1.id] }, h.token);

  const init = (await h.ok('GET', '/api/data', undefined, h.token));
  const idata = init.data || init;
  const wh = idata.warehouses[0];
  const sup = await h.ok('POST', '/api/suppliers', { name: '测试供应商PO', contact: 'S', phone: '13900000010' }, h.token);
  const prod = await h.ok('POST', '/api/products', { sku: 'PO-SKU-1', name: '测试关联物料', unit: '件', price: 20, cost: 10 }, h.token);
  const po = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, storeId: wh.id, date: '2026-12-30', items: [{ productId: prod.id, qty: 10, price: 10 }] }, h.token);
  await h.ok('POST', `/api/orders/purchase/${po.id}/approve`, {}, h.token);

  // Check po-options endpoint
  const opts = await h.ok('GET', '/api/inbound-parcels/po-options', undefined, h.token);
  const opt = opts.find(x => x.id === po.id);
  assert.ok(opt && opt.items[0].sku === 'PO-SKU-1' && opt.items[0].qty === 10);

  // Register parcel: 2 physical boxes containing 10 product units
  const p = await h.ok('POST', '/api/inbound-parcels', {
    trackingNo: 'PO-TRK-001', routeId: rt.id, totalPieces: 2,
    purchaseOrderId: po.id,
    linkedItems: [{ productId: prod.id, sku: 'PO-SKU-1', name: '测试关联物料', unit: '件', expectedQty: 10, poLineIndex: 0 }],
  }, h.token);
  assert.equal(p.totalPieces, 2);
  assert.equal(p.linkedItems[0].expectedQty, 10);
  assert.equal(p.purchaseOrderNo, po.no);

  // Standalone parcel without PO
  const pSolo = await h.ok('POST', '/api/inbound-parcels', { trackingNo: 'SOLO-TRK-001', routeId: rt.id, totalPieces: 1 }, h.token);
  assert.equal(pSolo.purchaseOrderId, '');

  const before = (await h.ok('GET', '/api/data', undefined, h.token));
  const bd = before.data || before;
  const beforeLogs = (bd.stockLogs || []).length;
  const beforeDocs = (bd.stockDocs || []).length;
  const beforeFin = (bd.finance || []).length;

  // Final station confirm BOTH parcels -> ZERO auto stock-in, ZERO auto finance!
  const c1 = await h.ok('POST', `/api/inbound-parcels/${p.id}/confirm`, { stationId: s1.id, receiver: '仓管甲', entryMode: 'self' }, h.token);
  assert.equal(c1.completed, true);
  assert.equal(c1.parcel.poInboundStatus.fullyInbounded, false);
  assert.equal(c1.parcel.poInboundStatus.remainingQty, 10);
  assert.equal(c1.parcel.poInboundStatus.canInboundNow, true);

  await h.ok('POST', `/api/inbound-parcels/${pSolo.id}/confirm`, { stationId: s1.id, receiver: '仓管甲', entryMode: 'self' }, h.token);

  const mid = (await h.ok('GET', '/api/data', undefined, h.token));
  const md = mid.data || mid;
  assert.equal((md.stockLogs || []).length, beforeLogs, 'parcel final confirm must NOT create stockLogs');
  assert.equal((md.stockDocs || []).length, beforeDocs, 'parcel final confirm must NOT create stockDocs');
  assert.equal((md.finance || []).length, beforeFin, 'parcel final confirm must NOT create finance entries');

  // Manual partial inbound (shortage / batch 1: 6 of 10)
  await h.ok('POST', `/api/orders/purchase/${po.id}/inbound`, { wh: wh.id, date: '2026-12-30', items: [{ productId: prod.id, lineIndex: 0, qty: 6 }] }, h.token);
  let cur = (await h.ok('GET', '/api/inbound-parcels', undefined, h.token)).items.find(x => x.id === p.id);
  assert.equal(cur.poInboundStatus.partiallyInbounded, true);
  assert.equal(cur.poInboundStatus.totalReceivedQty, 6);
  assert.equal(cur.poInboundStatus.remainingQty, 4);
  assert.equal(cur.poInboundStatus.fullyInbounded, false);

  // Batch 2 inbound (remaining 4 of 10) -> PO fully inbounded -> duplicate inbound blocked!
  await h.ok('POST', `/api/orders/purchase/${po.id}/inbound`, { wh: wh.id, date: '2026-12-30', items: [{ productId: prod.id, lineIndex: 0, qty: 4 }] }, h.token);
  cur = (await h.ok('GET', '/api/inbound-parcels', undefined, h.token)).items.find(x => x.id === p.id);
  assert.equal(cur.poInboundStatus.fullyInbounded, true);
  assert.equal(cur.poInboundStatus.remainingQty, 0);
  assert.equal(cur.poInboundStatus.canInboundNow, false);
});

test('11. P1-1: scan-confirm requires explicit stationId, rejects off-route station, idempotent repeat never advances, supports waybillNo', async t => {
  const h = await startServer(t);
  await h.ok('PUT', '/api/inbound-parcels/config', { enabled: true }, h.token);
  const s1 = await h.ok('POST', '/api/inbound-parcels/stations', { name: '扫描站1' }, h.token);
  const s2 = await h.ok('POST', '/api/inbound-parcels/stations', { name: '扫描站2' }, h.token);
  const sOther = await h.ok('POST', '/api/inbound-parcels/stations', { name: '无关站X' }, h.token);
  const rt = await h.ok('POST', '/api/inbound-parcels/routes', { name: '两站扫描线', stationIds: [s1.id, s2.id] }, h.token);
  const p = await h.ok('POST', '/api/inbound-parcels', { trackingNo: 'SCAN-P1-001', waybillNo: 'WB-P1-001', routeId: rt.id, totalPieces: 2 }, h.token);

  // Blank stationId rejected 400
  const noSt = await h.req('POST', '/api/inbound-parcels/scan-confirm', { trackingNo: 'SCAN-P1-001' }, h.token);
  assert.equal(noSt.status, 400);
  assert.match(noSt.body.error, /站点/);

  // Off-route station rejected 400 (never silently falls back to currentStepIndex!)
  const offSt = await h.req('POST', '/api/inbound-parcels/scan-confirm', { trackingNo: 'SCAN-P1-001', stationId: sOther.id }, h.token);
  assert.equal(offSt.status, 400);
  assert.match(offSt.body.error, /路线/);

  // Confirm s1 via trackingNo
  const c1 = await h.ok('POST', '/api/inbound-parcels/scan-confirm', { trackingNo: 'SCAN-P1-001', stationId: s1.id, receiver: '甲' }, h.token);
  assert.equal(c1.parcel.status, '在途');
  assert.equal(c1.parcel.routeSteps[0].status, 'confirmed');
  assert.equal(c1.parcel.routeSteps[1].status, 'pending');

  // Repeat scan at s1 returns 200 idempotent duplicate and NEVER advances to s2!
  const dup = await h.ok('POST', '/api/inbound-parcels/scan-confirm', { trackingNo: 'SCAN-P1-001', stationId: s1.id, receiver: '乙', pieces: 9 }, h.token);
  assert.equal(dup.idempotent, true);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.parcel.status, '在途');
  assert.equal(dup.parcel.routeSteps[0].receiver, '甲');
  assert.equal(dup.parcel.routeSteps[1].status, 'pending', 'repeat scan at s1 MUST NOT advance to s2');

  // Confirm s2 via waybillNo
  const c2 = await h.ok('POST', '/api/inbound-parcels/scan-confirm', { trackingNo: 'WB-P1-001', stationId: s2.id, receiver: '丙' }, h.token);
  assert.equal(c2.completed, true);
  assert.equal(c2.parcel.status, '已完成');
});

test('12. P1-2: consolidation verify requires real final station, positive pieces, shortage status, undo/exception invalidation sync', async t => {
  const h = await startServer(t);
  await h.ok('PUT', '/api/inbound-parcels/config', { enabled: true }, h.token);
  const s1 = await h.ok('POST', '/api/inbound-parcels/stations', { name: '中转站A' }, h.token);
  const s2 = await h.ok('POST', '/api/inbound-parcels/stations', { name: '终点站B' }, h.token);
  const rt = await h.ok('POST', '/api/inbound-parcels/routes', { name: '双站合并线', stationIds: [s1.id, s2.id] }, h.token);
  const p1 = await h.ok('POST', '/api/inbound-parcels', { trackingNo: 'CON-REAL-1', routeId: rt.id, totalPieces: 4 }, h.token);
  const p2 = await h.ok('POST', '/api/inbound-parcels', { trackingNo: 'CON-REAL-2', routeId: rt.id, totalPieces: 2 }, h.token);
  const cons = await h.ok('POST', '/api/inbound-parcels/consolidations', { masterTrackingNo: 'M-REAL-1', parcelIds: [p1.id, p2.id] }, h.token);

  // Zero/missing pieces rejected 400
  const badPcs = await h.req('POST', `/api/inbound-parcels/consolidations/${cons.id}/verify-parcel`, { parcelId: p1.id, confirmFinalStep: true, verifiedPieces: 0 }, h.token);
  assert.equal(badPcs.status, 400);

  // Cannot skip intermediate station even with confirmFinalStep: true
  const skipMid = await h.req('POST', `/api/inbound-parcels/consolidations/${cons.id}/verify-parcel`, { parcelId: p1.id, confirmFinalStep: true, verifiedPieces: 4 }, h.token);
  assert.equal(skipMid.status, 400);
  assert.match(skipMid.body.error, /跳过/);

  // Confirm s1 on both
  await h.ok('POST', `/api/inbound-parcels/${p1.id}/confirm`, { stationId: s1.id, receiver: 'A1' }, h.token);
  await h.ok('POST', `/api/inbound-parcels/${p2.id}/confirm`, { stationId: s1.id, receiver: 'A2' }, h.token);

  // Without confirmFinalStep, cannot verify before final station completed
  const preFin = await h.req('POST', `/api/inbound-parcels/consolidations/${cons.id}/verify-parcel`, { parcelId: p1.id, verifiedPieces: 4 }, h.token);
  assert.equal(preFin.status, 400);

  // Shortage verification on p1 (3 of 4 pieces) -> 存在缺件/异常待处理 (NEVER 已全部核对!)
  const shortRes = await h.ok('POST', `/api/inbound-parcels/consolidations/${cons.id}/verify-parcel`, { parcelId: p1.id, confirmFinalStep: true, verifiedPieces: 3, receiver: 'B1' }, h.token);
  assert.equal(shortRes.shortage, true);
  assert.equal(shortRes.verified, false);
  assert.equal(shortRes.consolidation.status, '存在缺件/异常待处理');

  // Re-verify p1 with full 4 pieces -> 部分到达/核对中
  const ok1 = await h.ok('POST', `/api/inbound-parcels/consolidations/${cons.id}/verify-parcel`, { parcelId: p1.id, verifiedPieces: 4 }, h.token);
  assert.equal(ok1.verified, true);
  assert.equal(ok1.consolidation.status, '部分到达/核对中');

  // Verify p2 with full 2 pieces -> 已全部核对
  const ok2 = await h.ok('POST', `/api/inbound-parcels/consolidations/${cons.id}/verify-parcel`, { parcelId: p2.id, confirmFinalStep: true, verifiedPieces: 2, receiver: 'B2' }, h.token);
  assert.equal(ok2.consolidation.status, '已全部核对');

  // Undo p2 final step -> invalidates verification, status drops from 已全部核对!
  await h.ok('POST', `/api/inbound-parcels/${p2.id}/undo-step`, { reason: '复核有误' }, h.token);
  let consList = await h.ok('GET', '/api/inbound-parcels/consolidations', undefined, h.token);
  let curC = consList.find(x => x.id === cons.id);
  assert.equal(curC.status, '部分到达/核对中');
  assert.equal(curC.verifiedMap[p2.id].verified, false);
  assert.equal(curC.verifiedMap[p2.id].invalidated, true);

  // Exception on p2 -> consolidation status 存在缺件/异常待处理; verify rejected 400
  await h.ok('POST', `/api/inbound-parcels/${p2.id}/exception`, { reason: '破损' }, h.token);
  consList = await h.ok('GET', '/api/inbound-parcels/consolidations', undefined, h.token);
  assert.equal(consList.find(x => x.id === cons.id).status, '存在缺件/异常待处理');
  const excVerify = await h.req('POST', `/api/inbound-parcels/consolidations/${cons.id}/verify-parcel`, { parcelId: p2.id, confirmFinalStep: true, verifiedPieces: 2 }, h.token);
  assert.equal(excVerify.status, 400);

  // Resolve exception -> stays invalidated (NOT falsely 已全部核对)
  await h.ok('POST', `/api/inbound-parcels/${p2.id}/resolve-exception`, { note: '已复核' }, h.token);
  consList = await h.ok('GET', '/api/inbound-parcels/consolidations', undefined, h.token);
  assert.equal(consList.find(x => x.id === cons.id).status, '部分到达/核对中');
});

test('13. P1-3 & P2-1: station/route edit preserves snapshots, stagnant alert threshold, last/next station enrichment & ?stagnant=1', async t => {
  const h = await startServer(t);
  await h.ok('PUT', '/api/inbound-parcels/config', { enabled: true, stagnantAlertEnabled: true, stagnantHours: 2 }, h.token);
  const s1 = await h.ok('POST', '/api/inbound-parcels/stations', { name: '原站1', address: '地址1', kind: '收货点', sortOrder: 10 }, h.token);
  const s2 = await h.ok('POST', '/api/inbound-parcels/stations', { name: '原站2', address: '地址2', kind: '终点站', sortOrder: 20 }, h.token);
  const rt = await h.ok('POST', '/api/inbound-parcels/routes', { name: '顺序线', stationIds: [s1.id, s2.id] }, h.token);

  const pOld = await h.ok('POST', '/api/inbound-parcels', { trackingNo: 'STAG-OLD-1', routeId: rt.id }, h.token);
  const pNew = await h.ok('POST', '/api/inbound-parcels', { trackingNo: 'STAG-NEW-1', routeId: rt.id }, h.token);

  // Confirm s1 on pOld with receivedAt 5 hours ago -> stagnant!
  const fiveHoursAgo = new Date(Date.now() - 5 * 36e5).toISOString();
  await h.ok('POST', `/api/inbound-parcels/${pOld.id}/confirm`, { stationId: s1.id, receiver: '值班甲', receivedAt: fiveHoursAgo }, h.token);

  // Confirm s1 on pNew right now -> NOT stagnant!
  await h.ok('POST', `/api/inbound-parcels/${pNew.id}/confirm`, { stationId: s1.id, receiver: '值班乙' }, h.token);

  // Edit station name/address/sortOrder & reorder route template -> pOld snapshot unchanged!
  await h.ok('PUT', `/api/inbound-parcels/stations/${s1.id}`, { name: '改名站1', address: '新址1', sortOrder: 99, remark: '已编辑' }, h.token);
  await h.ok('PUT', `/api/inbound-parcels/routes/${rt.id}`, { name: '反序线', stationIds: [s2.id, s1.id] }, h.token);

  const stagOnly = await h.ok('GET', '/api/inbound-parcels?stagnant=1', undefined, h.token);
  assert.equal(stagOnly.items.length, 1);
  assert.equal(stagOnly.items[0].trackingNo, 'STAG-OLD-1');
  assert.equal(stagOnly.items[0].lastConfirmedStation, '原站1');
  assert.equal(stagOnly.items[0].nextPendingStation, '原站2');
  assert.ok(stagOnly.items[0].stagnantHoursElapsed >= 4.9);
  assert.equal(stagOnly.items[0].isStagnant, true);
  assert.equal(stagOnly.kpis.stagnant, 1);

  const sum = await h.ok('GET', '/api/inbound-parcels/summary', undefined, h.token);
  assert.equal(sum.stagnantCount, 1);
});

test('14. Custom purchase sources, transport modes, non-courier plate/waybill-only parcels, no source guessing & sourcePendingCounts', async t => {
  const h = await startServer(t);
  await h.ok('PUT', '/api/inbound-parcels/config', { enabled: true }, h.token);
  const s1 = await h.ok('POST', '/api/inbound-parcels/stations', { name: '总站' }, h.token);
  const rt = await h.ok('POST', '/api/inbound-parcels/routes', { name: '直达', stationIds: [s1.id] }, h.token);

  // Custom purchase source CRUD
  const srcA = await h.ok('POST', '/api/inbound-parcels/purchase-sources', { name: '自定义渠道A', sortOrder: 5 }, h.token);
  await h.ok('PUT', `/api/inbound-parcels/purchase-sources/${srcA.id}`, { name: '渠道A改名' }, h.token);

  // Custom transport mode (non-courier)
  const mdTruck = await h.ok('POST', '/api/inbound-parcels/transport-modes', { name: '自有货车', supportsCarrierQuery: false, sortOrder: 5 }, h.token);

  // Non-courier parcel with only waybillNo + plateNo (NO trackingNo) -> needsTrackingReview MUST be false, status '不支持'
  const pTruck = await h.ok('POST', '/api/inbound-parcels', {
    purchaseSourceId: srcA.id,
    transportModeId: mdTruck.id,
    trackingNo: '',
    waybillNo: 'DISPATCH-2026-01',
    plateNo: 'DEMO-888',
    driverContact: '13800001111',
    supplierName: '供应商X',
    supplierContact: '联系人甲',
    totalPieces: 3,
    routeId: rt.id,
  }, h.token);
  assert.equal(pTruck.needsTrackingReview, false);
  assert.equal(pTruck.carrierTrackingStatus, '不支持');
  assert.equal(pTruck.purchaseSourceName, '渠道A改名');

  // Parcel with NO source specified -> stays blank (NEVER guessed!)
  const pNoSrc = await h.ok('POST', '/api/inbound-parcels', { trackingNo: 'NOSRC-001', routeId: rt.id }, h.token);
  assert.equal(pNoSrc.purchaseSourceId, '');
  assert.equal(pNoSrc.purchaseSourceName, '');

  // Source referenced by history cannot be deleted (400)
  const delSrc = await h.req('DELETE', `/api/inbound-parcels/purchase-sources/${srcA.id}`, undefined, h.token);
  assert.equal(delSrc.status, 400);
  const delMd = await h.req('DELETE', `/api/inbound-parcels/transport-modes/${mdTruck.id}`, undefined, h.token);
  assert.equal(delMd.status, 400);

  // Filter & sourcePendingCounts
  const all = await h.ok('GET', '/api/inbound-parcels', undefined, h.token);
  assert.ok(all.sourcePendingCounts.some(x => x.id === srcA.id && x.pendingCount === 1));
  assert.ok(all.sourcePendingCounts.some(x => x.id === '__none__' && x.pendingCount === 1));
  const fNone = await h.ok('GET', '/api/inbound-parcels?purchaseSource=__none__', undefined, h.token);
  assert.equal(fNone.items.length, 1);
  assert.equal(fNone.items[0].trackingNo, 'NOSRC-001');
  const fMd = await h.ok('GET', `/api/inbound-parcels?transportMode=${mdTruck.id}`, undefined, h.token);
  assert.equal(fMd.items.length, 1);
  assert.equal(fMd.items[0].waybillNo, 'DISPATCH-2026-01');

  // Import alias for purchaseSource & supplierContact (without guessing blank rows)
  const imp = await h.ok('POST', '/api/inbound-parcels/import/preview', {
    headers: ['运单号', '采购来源', '供应商联系人', '卖家公司名'],
    rows: [['IMP-SRC-1', '电商平台', '张三 13900000001', '卖家1'], ['IMP-SRC-2', '', '', '卖家2']],
  }, h.token);
  assert.equal(imp.parcels[0].purchaseSourceName, '电商平台');
  assert.equal(imp.parcels[0].supplierContact, '张三 13900000001');
  assert.equal(imp.parcels[1].purchaseSourceName, '', 'blank source MUST NOT be guessed');
});

test('15. Pluggable carrier tracking via mock KDN HTTP server: states, plan gating, quota, retry cap, throttling, stop-query, zero secret leakage & zero side effects', async t => {
  const http = await import('node:http');
  const mockHits = [];
  const mockRoutes = new Map();
  const mockServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const params = new URLSearchParams(body);
      const data = JSON.parse(params.get('RequestData') || '{}');
      mockHits.push({ url: req.url, shipper: data.ShipperCode, code: data.LogisticCode });
      const handler = mockRoutes.get(data.LogisticCode);
      const out = handler ? handler(data) : { Success: true, State: '0', Traces: [], Reason: '' };
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(out));
    });
  });
  await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
  t.after(() => mockServer.close());
  const mockPort = mockServer.address().port;

  // Spawn isolated server with XERP_KDN_BASE pointing to local mock server
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-ip-kdn-'));
  const port = 21000 + Math.floor(Math.random() * 15000);
  const password = 'TestPassword123!';
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1', '--no-open'], {
    env: { ...process.env, ERP_DATA: dir, ERP_HOST: '127.0.0.1', XERP_NO_DEMO: '1', XERP_ADMIN_PASSWORD: password, XERP_KDN_BASE: `http://127.0.0.1:${mockPort}`, TZ: 'Asia/Shanghai' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  t.after(() => { try { child.kill('SIGTERM'); } catch {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  const base = `http://127.0.0.1:${port}`;
  const req = async (m, p, b, tok) => {
    const r = await fetch(base + p, { method: m, headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: `Bearer ${tok}` } : {}) }, body: b !== undefined ? JSON.stringify(b) : undefined });
    const txt = await r.text(); let j; try { j = JSON.parse(txt); } catch { j = txt; } return { status: r.status, body: j };
  };
  const ok = async (m, p, b, tok) => { const r = await req(m, p, b, tok); assert.equal(r.status, 200, `${m} ${p}: ${JSON.stringify(r.body)}`); return r.body; };
  for (let i = 0; i < 60; i++) { try { const r = await req('GET', '/api/health'); if (r.status === 200 || r.status === 404) break; } catch {} await new Promise(r => setTimeout(r, 150)); }
  const token = (await ok('POST', '/api/login', { username: 'admin', password })).token;
  await ok('PUT', '/api/settings', { company: 'Mock物流测试公司', modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties', 'reports'] }, token);

  // Configure fake KDN secrets
  const fakeEbid = 'SECRET_EBID_987654';
  const fakeKey = 'SECRET_APIKEY_XYZ123456';
  await ok('PUT', '/api/settings/kdn', { ebid: fakeEbid, key: fakeKey }, token);
  await ok('PUT', '/api/inbound-parcels/config', {
    enabled: true,
    trackingQuery: { provider: 'kdn', autoQueryEnabled: false, domesticPlanEnabled: true, internationalPlanEnabled: false, minIntervalMinutes: 60, dailyQuota: 10, maxFailRetries: 2 },
  }, token);

  const s1 = await ok('POST', '/api/inbound-parcels/stations', { name: '签收站1' }, token);
  const rt = await ok('POST', '/api/inbound-parcels/routes', { name: '直达', stationIds: [s1.id] }, token);

  const pNone = await ok('POST', '/api/inbound-parcels', { trackingNo: 'TRK-NONE', carrier: '圆通', routeId: rt.id }, token);
  const pUncol = await ok('POST', '/api/inbound-parcels', { trackingNo: 'TRK-UNCOL', carrier: '中通', routeId: rt.id }, token);
  const pTransit = await ok('POST', '/api/inbound-parcels', { trackingNo: 'TRK-TRANSIT', carrier: '顺丰', routeId: rt.id }, token);
  const pDeliv = await ok('POST', '/api/inbound-parcels', { trackingNo: 'TRK-DELIV', carrier: '韵达', routeId: rt.id }, token);
  const pIntl = await ok('POST', '/api/inbound-parcels', { trackingNo: 'TRK-DHL-1', carrier: 'DHL', routeId: rt.id }, token);
  const pFail = await ok('POST', '/api/inbound-parcels', { trackingNo: 'TRK-FAIL', carrier: '申通', routeId: rt.id }, token);
  const pPlate = await ok('POST', '/api/inbound-parcels', { transportModeId: 'mode-internal', plateNo: 'TEST-99', routeId: rt.id }, token);

  mockRoutes.set('TRK-NONE', () => ({ Success: true, State: '0', Traces: [], Reason: '' }));
  mockRoutes.set('TRK-UNCOL', () => ({ Success: true, State: '0', Traces: [], Reason: '暂未揽收' }));
  mockRoutes.set('TRK-TRANSIT', () => ({ Success: true, State: '2', Traces: [{ AcceptTime: '2026-12-30 10:00:00', AcceptStation: '到达转运中心' }], Reason: '' }));
  mockRoutes.set('TRK-DELIV', () => ({ Success: true, State: '3', Traces: [{ AcceptTime: '2026-12-30 12:00:00', AcceptStation: '已签收' }], Reason: '' }));
  mockRoutes.set('TRK-FAIL', () => ({ Success: false, Reason: `认证错误 ${fakeKey}` }));

  const before = (await ok('GET', '/api/data', undefined, token));
  const bd = before.data || before;
  const beforeLogs = (bd.stockLogs || []).length;
  const beforeFin = (bd.finance || []).length;

  assert.equal((await ok('POST', `/api/inbound-parcels/${pNone.id}/query-tracking`, { force: true }, token)).status, '无轨迹');
  assert.equal((await ok('POST', `/api/inbound-parcels/${pUncol.id}/query-tracking`, { force: true }, token)).status, '未揽收');
  assert.equal((await ok('POST', `/api/inbound-parcels/${pTransit.id}/query-tracking`, { force: true }, token)).status, '运输中');
  const dRes = await ok('POST', `/api/inbound-parcels/${pDeliv.id}/query-tracking`, { force: true }, token);
  assert.equal(dRes.status, '承运商签收');
  assert.equal(dRes.parcel.status, '待签收', 'carrier delivered MUST NOT auto-confirm internal receipt');
  assert.equal(dRes.parcel.routeSteps[0].status, 'pending');

  // Repeated query on 承运商签收 is skipped (0 extra hits!)
  const hitsBefore = mockHits.length;
  const dSkip = await ok('POST', `/api/inbound-parcels/${pDeliv.id}/query-tracking`, { force: true }, token);
  assert.equal(dSkip.skipped, true);
  assert.equal(mockHits.length, hitsBefore);

  // Throttling without force
  const thr = await ok('POST', `/api/inbound-parcels/${pTransit.id}/query-tracking`, { force: false }, token);
  assert.equal(thr.throttled, true);
  assert.equal(mockHits.length, hitsBefore);

  // International DHL blocked (plan disabled) & plate-only unsupported -> 0 mock hits
  const intlRes = await ok('POST', `/api/inbound-parcels/${pIntl.id}/query-tracking`, { force: true }, token);
  assert.equal(intlRes.status, '不支持');
  const plateRes = await ok('POST', `/api/inbound-parcels/${pPlate.id}/query-tracking`, { force: true }, token);
  assert.equal(plateRes.status, '不支持');
  assert.equal(mockHits.length, hitsBefore);

  // Enable international plan -> DHL allowed
  await ok('PUT', '/api/inbound-parcels/config', { trackingQuery: { internationalPlanEnabled: true } }, token);
  const intlOk = await ok('POST', `/api/inbound-parcels/${pIntl.id}/query-tracking`, { force: true }, token);
  assert.equal(intlOk.ok, true);

  // Failure retry cap (maxFailRetries: 2) + secret redaction!
  const f1 = await ok('POST', `/api/inbound-parcels/${pFail.id}/query-tracking`, { force: true }, token);
  assert.equal(f1.status, '查询失败');
  assert.ok(!f1.reason.includes(fakeKey), 'API key MUST be redacted from error reason');
  await ok('POST', `/api/inbound-parcels/${pFail.id}/query-tracking`, { force: true }, token);
  const hitsAtCap = mockHits.length;
  const f3 = await ok('POST', `/api/inbound-parcels/${pFail.id}/query-tracking`, { force: true }, token);
  assert.equal(f3.skipped, true);
  assert.equal(mockHits.length, hitsAtCap, 'must stop querying after maxFailRetries');

  // Zero secret leakage across entire list & config APIs
  const cfgCheck = await ok('GET', '/api/inbound-parcels/config', undefined, token);
  const listCheck = await ok('GET', '/api/inbound-parcels', undefined, token);
  assert.ok(!JSON.stringify(cfgCheck).includes(fakeKey) && !JSON.stringify(cfgCheck).includes(fakeEbid));
  assert.ok(!JSON.stringify(listCheck).includes(fakeKey) && !JSON.stringify(listCheck).includes(fakeEbid));

  // Zero stock/finance side effects
  const after = await ok('GET', '/api/data', undefined, token);
  const ad = after.data || after;
  assert.equal((ad.stockLogs || []).length, beforeLogs);
  assert.equal((ad.finance || []).length, beforeFin);

  // Disable tracking per parcel stops query
  await ok('PUT', `/api/inbound-parcels/${pNone.id}`, { trackingDisabled: true }, token);
  const disSkip = await ok('POST', `/api/inbound-parcels/${pNone.id}/query-tracking`, { force: true }, token);
  assert.equal(disSkip.skipped, true);
});

test('16. Full backup/restore preserves Z 14:36 config & legacy v3.2.1 { enabled: true } upgrades cleanly', async t => {
  const h = await startServer(t);
  await h.ok('PUT', '/api/inbound-parcels/config', {
    enabled: true,
    stagnantAlertEnabled: true,
    stagnantHours: 72,
    trackingQuery: { provider: 'kdn', autoQueryEnabled: false, domesticPlanEnabled: true, internationalPlanEnabled: true, minIntervalMinutes: 90, dailyQuota: 150, maxFailRetries: 4 },
  }, h.token);
  await h.ok('POST', '/api/inbound-parcels/purchase-sources', { name: '专用渠道Z' }, h.token);
  const bak = await h.ok('GET', '/api/backup', undefined, h.token);

  const h2 = await startServer(t);
  await h2.ok('POST', '/api/restore', bak, h2.token);
  const cfg2 = await h2.ok('GET', '/api/inbound-parcels/config', undefined, h2.token);
  assert.equal(cfg2.enabled, true);
  assert.equal(cfg2.stagnantHours, 72);
  assert.equal(cfg2.trackingQuery.dailyQuota, 150);
  assert.equal(cfg2.trackingQuery.internationalPlanEnabled, true);
  assert.ok(cfg2.purchaseSources.some(s => s.name === '专用渠道Z'));

  // Legacy v3.2.1 backup with only { enabled: true }
  const h3 = await startServer(t);
  const leg = JSON.parse(JSON.stringify(bak));
  leg.settings.inboundParcelConfig = { enabled: true };
  await h3.ok('POST', '/api/restore', leg, h3.token);
  const cfg3 = await h3.ok('GET', '/api/inbound-parcels/config', undefined, h3.token);
  assert.equal(cfg3.enabled, true);
  assert.equal(cfg3.stagnantHours, 48);
  assert.equal(cfg3.trackingQuery.autoQueryEnabled, false);
  assert.ok(cfg3.purchaseSources.length >= 3);
  assert.ok(cfg3.transportModes.length >= 4);
});
