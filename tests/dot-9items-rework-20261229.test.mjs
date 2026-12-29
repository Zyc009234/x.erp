import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);
const XLSX = require('../src/vendor/xlsx.full.min.js');
const ledgerPaths = require('../src/ledger-paths.js');

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SERVER = path.join(ROOT, 'src/server.js');
const PORTAL = path.join(ROOT, 'src/portal.js');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

function freePort() {
  return new Promise(resolve => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function startServer(t, { dataDir, env = {} } = {}) {
  const ownDir = !dataDir;
  const dir = dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-d9-'));
  const port = await freePort();
  const proc = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port)], {
    env: { ...process.env, XERP_DEMO: '0', XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', err = '';
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { proc.kill(); reject(new Error('server timeout: ' + out + err)); }, 15000);
    proc.stdout.on('data', c => { out += c.toString(); if (out.includes(String(port))) { clearTimeout(timer); resolve(); } });
    proc.stderr.on('data', c => { err += c.toString(); });
    proc.once('exit', code => { clearTimeout(timer); reject(new Error(`exit ${code}: ${out}${err}`)); });
  });
  const base = `http://127.0.0.1:${port}`;
  const req = async (method, url, body, token) => {
    const res = await fetch(base + url, {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    let data;
    try { data = JSON.parse(text); } catch { data = text; }
    return { status: res.status, data };
  };
  const ok = async (method, url, body, token) => {
    const r = await req(method, url, body, token);
    assert.equal(r.status, 200, `${method} ${url} -> ${r.status}: ${JSON.stringify(r.data)}`);
    return r.data;
  };
  const stop = () => new Promise(resolve => {
    if (proc.exitCode !== null) return resolve();
    const tm = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 3000);
    proc.once('exit', () => { clearTimeout(tm); resolve(); });
    try { proc.kill('SIGTERM'); } catch { clearTimeout(tm); resolve(); }
  });
  t.after(async () => {
    await stop();
    if (ownDir) fs.rmSync(dir, { recursive: true, force: true });
  });
  return { base, dataDir: dir, port, req, ok, stop };
}

async function startPortal(t, dataDir, env = {}) {
  const port = await freePort();
  const basePort = await freePort();
  const proc = spawn(process.execPath, [PORTAL, '--data', dataDir, '--port', String(port), '--base-port', String(basePort)], {
    env: { ...process.env, XERP_DEMO: '0', XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '', err = '';
  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${base}/api/portal/status`);
      if (r.status === 200 || r.status === 503) break;
    } catch {}
    await new Promise(r => setTimeout(r, 150));
  }
  const stop = () => new Promise(resolve => {
    if (proc.exitCode !== null) return resolve();
    const tm = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 3000);
    proc.once('exit', () => { clearTimeout(tm); resolve(); });
    try { proc.kill('SIGTERM'); } catch { clearTimeout(tm); resolve(); }
  });
  t.after(stop);
  proc.stdout.on('data', c => { out += c.toString(); });
  proc.stderr.on('data', c => { err += c.toString(); });
  return { base, port, stop, logs: () => out + err };
}

function extractClientImport() {
  const s1 = HTML.indexOf('const IMPORT_COLS =');
  const e1 = HTML.indexOf('async function readSheet(', s1);
  assert.ok(s1 > 0 && e1 > s1, 'IMPORT_COLS slice');
  const s2 = HTML.indexOf('function expandSheetMerges(', e1);
  const e2 = HTML.indexOf('function buildProductTemplateData(', s2);
  assert.ok(s2 > 0 && e2 > s2, 'sheetToAoaPreserveCodes slice');
  const s3 = HTML.indexOf('const DOC_IMPORT_COLS =');
  const e3 = HTML.indexOf('async function exportMissingProductsSheet(', s3);
  assert.ok(s3 > 0 && e3 > s3, 'DOC_IMPORT_COLS + docSheetToRows slice');
  const ctx = {
    XLSX,
    fmtDate: d => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`,
    customDefs: () => [],
  };
  vm.createContext(ctx);
  vm.runInContext(HTML.slice(s1, e1) + '\n' + HTML.slice(s2, e2) + '\n' + HTML.slice(s3, e3), ctx);
  return ctx;
}

test('P1-I2: 历史无 lineId 同 SKU 两行异价 (1×10 + 1×20) 全仓看板金额为 30 非 20；缺标识异价标示估算', async t => {
  const s = await startServer(t);
  const tok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'reports', 'purchase'], docApprove: { in: false, out: false } }, tok);
  const p = await s.ok('POST', '/api/products', { sku: 'I2-LEG-SKU', name: '历史异价商品', unit: '件', cost: 10 }, tok);
  await s.stop();

  // 直接构造旧版历史入库单与无 stockLineId 的两条 stockLogs（1件×10元 + 1件×20元）
  const db = new DatabaseSync(path.join(s.dataDir, 'erp.db'));
  const docId = 'doc-leg-i2-1';
  const docNo = 'RK20261215001';
  db.prepare('INSERT INTO docs (col, id, data) VALUES (?, ?, ?)').run(
    'stockDocs', docId,
    JSON.stringify({
      id: docId, no: docNo, dir: 'in', type: '采购入库', date: '2026-12-15', status: '正常', wh: 'w_main',
      items: [
        { productId: p.id, qty: 1, unit: '件', price: 10 },
        { productId: p.id, qty: 1, unit: '件', price: 20 },
      ],
    }),
  );
  db.prepare('INSERT INTO docs (col, id, data) VALUES (?, ?, ?)').run(
    'stockLogs', 'sl-leg-1',
    JSON.stringify({ id: 'sl-leg-1', productId: p.id, qty: 1, kind: '采购入库', ref: docNo, wh: 'w_main', cost: 10, date: '2026-12-15' }),
  );
  db.prepare('INSERT INTO docs (col, id, data) VALUES (?, ?, ?)').run(
    'stockLogs', 'sl-leg-2',
    JSON.stringify({ id: 'sl-leg-2', productId: p.id, qty: 1, kind: '采购入库', ref: docNo, wh: 'w_main', cost: 20, date: '2026-12-15' }),
  );
  // 历史另一张同 SKU 多行异价单，logs 行数与明细不匹配，用于验证金额守恒 + 估算警告
  const docId2 = 'doc-leg-i2-2';
  const docNo2 = 'RK20261216001';
  db.prepare('INSERT INTO docs (col, id, data) VALUES (?, ?, ?)').run(
    'stockDocs', docId2,
    JSON.stringify({
      id: docId2, no: docNo2, dir: 'in', type: '采购入库', date: '2026-12-16', status: '正常', wh: 'w_main',
      items: [
        { productId: p.id, qty: 1, unit: '件', price: 10 },
        { productId: p.id, qty: 1, unit: '件', price: 10 },
      ],
    }),
  );
  db.prepare('INSERT INTO docs (col, id, data) VALUES (?, ?, ?)').run(
    'stockLogs', 'sl-leg-3',
    JSON.stringify({ id: 'sl-leg-3', productId: p.id, qty: 0.5, kind: '采购入库', ref: docNo2, wh: 'w_main', cost: 10, date: '2026-12-16' }),
  );
  db.prepare('INSERT INTO docs (col, id, data) VALUES (?, ?, ?)').run(
    'stockLogs', 'sl-leg-4',
    JSON.stringify({ id: 'sl-leg-4', productId: p.id, qty: 0.5, kind: '采购入库', ref: docNo2, wh: 'w_main', cost: 30, date: '2026-12-16' }),
  );
  db.prepare('INSERT INTO docs (col, id, data) VALUES (?, ?, ?)').run(
    'stockLogs', 'sl-leg-5',
    JSON.stringify({ id: 'sl-leg-5', productId: p.id, qty: 1, kind: '采购入库', ref: docNo2, wh: 'w_main', cost: 40, date: '2026-12-16' }),
  );
  db.close();

  const s2 = await startServer(t, { dataDir: s.dataDir });
  const tok2 = (await s2.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  const ov1 = await s2.ok('GET', '/api/reports/inventory-overview?from=2026-12-15&to=2026-12-15', undefined, tok2);
  assert.equal(ov1.kpis.purchaseReceipt.qtyByUnit.breakdown[0].qty, 2, 'qty should be 2');
  assert.equal(ov1.kpis.purchaseReceipt.amount, 30, '1×10 + 1×20 must equal 30, not 20');

  const ov2 = await s2.ok('GET', '/api/reports/inventory-overview?from=2026-12-16&to=2026-12-16', undefined, tok2);
  assert.equal(ov2.kpis.purchaseReceipt.amount, 60, 'conserved log total: 0.5*10 + 0.5*30 + 1*40 = 60');
  assert.equal(ov2.warnings.estimatedDemandUnitAttribution, true, 'ambiguous historical multi-line log must flag estimation');
  assert.ok(ov2.warnings.notes.some(n => n.includes('估算')), 'notes should mention estimation');
});

test('P1-I5: 真实 XLSX 超长 18 位数字单号/编码报错且不归并；文本长号与前导零保留，预览/提交同口径', async t => {
  const imp = extractClientImport();
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ['单据编号', '日期', '方向', '仓库', '商品编码', '数量', '单价'],
    [123456789012345678, 46381, '入库', 12, 'SKU-OK', 1, 10],
    [123456789012345679, 46381, '入库', 12, 'SKU-OK', 2, 10],
    ['20261229000000000123', 46381, '入库', 12, 'SKU-OK', 3, 10],
  ]);
  ws['D2'].z = '0000'; ws['D2'].w = '0012';
  ws['D3'].z = '0000'; ws['D3'].w = '0012';
  ws['D4'].z = '0000'; ws['D4'].w = '0012';
  ws['C2'].t = 's'; ws['C3'].t = 's'; ws['C4'].t = 's';
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const wb2 = XLSX.read(buf, { type: 'buffer' });
  const aoa = imp.sheetToAoaPreserveCodes(XLSX, wb2.Sheets[wb2.SheetNames[0]], wb2);
  const rows = imp.docSheetToRows(aoa, {});
  assert.ok(rows[0]._unsafeCodeCols?.includes('doc'), 'row 0 numeric 18-digit doc must be flagged unsafe');
  assert.ok(rows[1]._unsafeCodeCols?.includes('doc'), 'row 1 numeric 18-digit doc must be flagged unsafe');
  assert.ok(!rows[2]._unsafeCodeCols?.includes('doc'), 'row 2 text 20-digit doc must be allowed');
  assert.equal(rows[2].doc, '20261229000000000123');
  assert.equal(rows[2].wh, '0012');

  const s = await startServer(t);
  const tok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'reports'], docApprove: { in: false, out: false } }, tok);
  await s.ok('POST', '/api/warehouses', { code: '0012', name: '十二号仓' }, tok);
  await s.ok('POST', '/api/products', { sku: 'SKU-OK', name: '正常商品', unit: '件', cost: 10 }, tok);

  const pvBad = await s.ok('POST', '/api/stockdocs/import/preview', { rows }, tok);
  assert.equal(pvBad.summary.error, 2, 'both unsafe numeric doc rows must error');
  assert.match(pvBad.rows[0].errs.join(';'), /文本格式/);
  assert.match(pvBad.rows[1].errs.join(';'), /文本格式/);
  assert.doesNotMatch(pvBad.rows[0].errs.join(';'), /\[object Object\]/);
  assert.equal(pvBad.rows[2].status, 'matched', 'text 20-digit doc row should match cleanly');

  const subBad = await s.req('POST', '/api/stockdocs/import', { rows }, tok);
  assert.equal(subBad.status, 400, 'commit must reject unsafe rows with same rule');

  // 仅提交合法文本长单号 + 前导零仓码行
  const okRows = [rows[2]];
  const subOk = await s.ok('POST', '/api/stockdocs/import', { rows: okRows }, tok);
  assert.equal(subOk.docs, 1);
  assert.ok(Array.isArray(subOk.numbers) && subOk.numbers.length === 1);
  const allData = await s.ok('GET', '/api/data', undefined, tok);
  const impDoc = (allData.data.stockDocs || []).find(d => d.no === subOk.numbers[0]);
  assert.ok(impDoc, 'imported doc with text 20-digit docNo must exist');
  assert.equal(impDoc.importSource?.key ? true : false, true);
});

test('P1-I6 & P1-W2/W6(portal): 共享 ledger-paths 校验、迁移阻断与身份不确定告警、残留临时目录阻断启动', async t => {
  // 共享 ledger-paths 校验
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-lp-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));
  const coDir = path.join(tmpRoot, 'companies', 'c1');
  fs.mkdirSync(coDir, { recursive: true });
  const c1Db = path.join(coDir, 'erp.db');
  const d1 = new DatabaseSync(c1Db); d1.exec('CREATE TABLE t(id TEXT)'); d1.close();
  const dupCheck = ledgerPaths.validatePortalLedgers([
    { code: 'c1', name: 'C1', dir: coDir, enabled: 1 },
    { code: 'c2', name: 'C2', dir: coDir, enabled: 1 },
  ], tmpRoot);
  assert.equal(dupCheck.ok, false);
  assert.ok(dupCheck.violations.some(v => v.codeError === 'DUPLICATE_LEDGER_PATH'));

  const unregCheck = ledgerPaths.validatePortalLedgers([{ code: 'c3', name: 'C3', dir: '', enabled: 1 }], tmpRoot);
  assert.equal(unregCheck.ok, false);
  assert.ok(unregCheck.violations.some(v => v.codeError === 'UNREGISTERED_DIR'));

  // 独立服务身份元数据损坏 -> deploymentIdentityCertain: false, autoSwitchAllowed: false
  const s = await startServer(t);
  fs.writeFileSync(path.join(s.dataDir, '.deployment-meta.json'), '{not-valid-json', 'utf8');
  const pingUnc = await s.ok('GET', '/api/ping');
  assert.equal(pingUnc.deploymentIdentityCertain, false);
  assert.equal(pingUnc.autoSwitchAllowed, false);

  // 门户残留 .deployment-migration-state.json -> 启动 503 阻断
  const pDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-pmig-'));
  t.after(() => fs.rmSync(pDir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(pDir, '.deployment-migration-state.json'), JSON.stringify({ phase: 'rollback_failed' }));
  const portal = await startPortal(t, pDir);
  const stRes = await fetch(`${portal.base}/api/portal/status`);
  assert.equal(stRes.status, 503);
  const stJson = await stRes.json();
  assert.match(stJson.error || '', /迁移事务/);
});

test('P2-I9: 历史多条同日缺 ISO 退货单分币保守 fail-closed (409)；未完成退货编辑同步快照与模式', async t => {
  const s = await startServer(t);
  const tok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'purchase', 'parties', 'finance'], docApprove: { in: false, out: false } }, tok);
  const sup = await s.ok('POST', '/api/suppliers', { name: 'I9多记录供应商' }, tok);
  const p = await s.ok('POST', '/api/products', { sku: 'I9-MULTI', name: '分币品', unit: '件', cost: 10 }, tok);
  const batch = await s.ok('POST', '/api/purchase-batches', { name: '批M', date: '2026-12-10' }, tok);
  const po = await s.ok('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-10', batchId: batch.id,
    items: [{ productId: p.id, qty: 3, price: 10 }],
  }, tok);
  await s.ok('POST', `/api/purchase-batches/${batch.id}/freight-legs`, {
    stage: '海运', settlementParty: 'supplier', currency: 'CNY', amount: 1.00, exchangeRate: 1, date: '2026-12-10',
  }, tok);
  await s.ok('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { fromLegs: true, method: 'qty' }, tok);
  await s.ok('POST', `/api/orders/purchase/${po.id}/approve`, {}, tok);
  await s.ok('POST', `/api/orders/purchase/${po.id}/receive`, { date: '2026-12-10', items: [{ productId: p.id, qty: 3 }] }, tok);

  // 普通新建与编辑未完成采购退货 -> freightRefundMode 与 freightAllocSnapshot 同步
  const rBody = { partyId: sup.id, srcId: po.id, date: '2026-12-20', freightRefundMode: 'supplier_leg', items: [{ productId: p.id, srcLine: 0, qty: 1, price: 10 }] };
  const ret = await s.ok('POST', '/api/orders/purchaseReturn', rBody, tok);
  assert.equal(ret.freightRefundMode, 'supplier_leg');
  assert.equal(ret.items[0].freightAllocSnapshot?.mode, 'supplier_leg');
  const retEdited = await s.ok('PUT', `/api/orders/purchaseReturn/${ret.id}`, { ...rBody, freightRefundMode: 'none' }, tok);
  assert.equal(retEdited.freightRefundMode, 'none');
  assert.equal(retEdited.items[0].freightAllocSnapshot?.mode, 'none');

  // 合成两条同日已作废且缺完整 ISO 的历史退货单（端点 0 与 2 相同? 实际 100/3 下 0->33, 1->33, 2->34，子集 1 与 2 差异必须 fail-closed 409）
  const v1 = await s.ok('POST', '/api/orders/purchaseReturn', { partyId: sup.id, srcId: po.id, date: '2026-12-21', idempotencyKey: 'i9-void-111111', freightRefundMode: 'supplier_leg', items: [{ productId: p.id, srcLine: 0, qty: 1, price: 10 }] }, tok);
  const v2 = await s.ok('POST', '/api/orders/purchaseReturn', { partyId: sup.id, srcId: po.id, date: '2026-12-21', idempotencyKey: 'i9-void-222222', freightRefundMode: 'supplier_leg', items: [{ productId: p.id, srcLine: 0, qty: 1, price: 10 }] }, tok);
  await s.ok('POST', `/api/orders/purchaseReturn/${v1.id}/cancel`, { reason: '作废1' }, tok);
  await s.ok('POST', `/api/orders/purchaseReturn/${v2.id}/cancel`, { reason: '作废2' }, tok);
  const idemTarget = 'i9-target-333333';
  const targetBody = { partyId: sup.id, srcId: po.id, date: '2026-12-21', idempotencyKey: idemTarget, freightRefundMode: 'supplier_leg', items: [{ productId: p.id, srcLine: 0, qty: 1, price: 10 }] };
  const target = await s.ok('POST', '/api/orders/purchaseReturn', targetBody, tok);
  await s.stop();

  const db = new DatabaseSync(path.join(s.dataDir, 'erp.db'));
  for (const id of [v1.id, v2.id]) {
    const row = db.prepare('SELECT data FROM docs WHERE col = ? AND id = ?').get('purchaseReturns', id);
    const obj = JSON.parse(row.data);
    delete obj.createdAtIso;
    obj.createdAt = '2026-12-21';
    obj.voidedAt = '2026-12-21'; // 粗粒度同日作废
    db.prepare('UPDATE docs SET data = ? WHERE col = ? AND id = ?').run(JSON.stringify(obj), 'purchaseReturns', id);
  }
  {
    const row = db.prepare('SELECT data FROM docs WHERE col = ? AND id = ?').get('purchaseReturns', target.id);
    const obj = JSON.parse(row.data);
    delete obj.createdAtIso;
    delete obj.freightRefundMode;
    obj.createdAt = '2026-12-21';
    obj.items.forEach(it => { delete it.freightAllocSnapshot; });
    obj.idempotencyFingerprint = crypto.createHash('sha256').update(JSON.stringify({
      partyId: sup.id, srcId: po.id, date: '2026-12-21',
      items: [[p.id, 1, '件', 10, 0]],
    })).digest('hex');
    obj.idempotencyFingerprintVersion = 1;
    db.prepare('UPDATE docs SET data = ? WHERE col = ? AND id = ?').run(JSON.stringify(obj), 'purchaseReturns', target.id);
  }
  db.close();

  const s2 = await startServer(t, { dataDir: s.dataDir });
  const tok2 = (await s2.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  const replay = await s2.req('POST', '/api/orders/purchaseReturn', targetBody, tok2);
  assert.equal(replay.status, 409, 'ambiguous multi same-day void records affecting cent split must fail-closed 409');
});

test('P1-N1 & P2-N2/#386: 含设计任务单人不可自验收(保持SoD)、多人独立验收结项、立项撤回最小权限仅提交人', async t => {
  const s = await startServer(t);
  const k = () => crypto.randomUUID();
  const tok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'projects', 'production', 'bom'] }, tok);

  // 创建独立审批员（仅 view + approve，无 project.edit）与独立验收员
  const apprRole = await s.ok('POST', '/api/roles', { name: '仅立项审批员', perms: ['project.view', 'project.approve', 'project.document', 'project.publish'] }, tok);
  const apprUser = await s.ok('POST', '/api/users', { username: 'p_appr', name: '立项审批员', password: 'password123', roleId: apprRole.id }, tok);
  const apprTok = (await s.ok('POST', '/api/login', { username: 'p_appr', password: 'password123' })).token;

  const accRole = await s.ok('POST', '/api/roles', { name: '任务验收员', perms: ['project.view', 'project.accept', 'project.close'] }, tok);
  const accUser = await s.ok('POST', '/api/users', { username: 'p_acc', name: '验收员', password: 'password123', roleId: accRole.id }, tok);
  const accTok = (await s.ok('POST', '/api/login', { username: 'p_acc', password: 'password123' })).token;

  const p = await s.ok('POST', '/api/projects', { name: '含设计任务项目', code: 'TASK-1', idempotencyKey: k() }, tok);
  await s.ok('POST', `/api/projects/${p.id}/members`, { userId: apprUser.id, role: 'reviewer', idempotencyKey: k() }, tok);
  await s.ok('POST', `/api/projects/${p.id}/members`, { userId: accUser.id, role: 'acceptor', idempotencyKey: k() }, tok);
  // 设计任务在立项草稿期添加（避免立项后需走计划变更流程）
  const task = await s.ok('POST', `/api/projects/${p.id}/tasks`, { name: '结构设计', kind: '设计', weight: 100, startDate: '2026-12-01', endDate: '2026-12-30', assigneeId: '', idempotencyKey: k() }, tok);
  const pAfterTask = (await s.ok('GET', `/api/projects/${p.id}`, undefined, tok)).project;

  // N2: 立项撤回最小权限：提交人撤回 200；独立审批人（无 project.edit / 非提交人）撤回 403
  const sub1 = await s.ok('POST', `/api/projects/${p.id}/actions/submit`, { version: pAfterTask.version, idempotencyKey: k() }, tok);
  const apprWd = await s.req('POST', `/api/projects/${p.id}/actions/withdraw`, { version: sub1.version, idempotencyKey: k() }, apprTok);
  assert.equal(apprWd.status, 403, 'approver without submitter/edit must NOT withdraw proposal');
  const ownWd = await s.ok('POST', `/api/projects/${p.id}/actions/withdraw`, { version: sub1.version, idempotencyKey: k() }, tok);
  assert.equal(ownWd.status, '草稿');

  // N2: 独立审批员可调 reject 驳回；撤回后管理员重新提交并由审批员批准
  const sub2 = await s.ok('POST', `/api/projects/${p.id}/actions/submit`, { version: ownWd.version, idempotencyKey: k() }, tok);
  const rej = await s.ok('POST', `/api/projects/${p.id}/actions/reject`, { version: sub2.version, reason: '补充周期', idempotencyKey: k() }, apprTok);
  assert.equal(rej.status, '草稿');
  const sub3 = await s.ok('POST', `/api/projects/${p.id}/actions/submit`, { version: rej.version, idempotencyKey: k() }, tok);
  const app = await s.ok('POST', `/api/projects/${p.id}/actions/approve`, { version: sub3.version, idempotencyKey: k() }, apprTok);
  assert.equal(app.status, '执行中');

  // N2: 图纸 A 已发布后，新版本 B 撤回/重提不影响 A 的 currentVersionId；非提交人审核员无权撤回 B
  const up = async (name, bytes) => {
    const buf = Buffer.from(bytes);
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    const u = await s.ok('POST', `/api/projects/${p.id}/uploads`, { name, size: buf.length, sha256: sha, idempotencyKey: k() }, tok);
    await s.ok('POST', `/api/projects/${p.id}/uploads/${u.id}/chunks`, { seq: 0, data: buf.toString('base64'), idempotencyKey: k() }, tok);
    return s.ok('POST', `/api/projects/${p.id}/uploads/${u.id}/complete`, { idempotencyKey: k() }, tok);
  };
  const fA = await up('dwgA.pdf', '%PDF-1.7\nA\n');
  const vA = await s.ok('POST', `/api/projects/${p.id}/documents`, { title: '设计图', revision: 'A', fileId: fA.id, idempotencyKey: k() }, tok);
  await s.ok('POST', `/api/projects/${p.id}/document-versions/${vA.id}/actions/submit`, { idempotencyKey: k() }, tok);
  await s.ok('POST', `/api/projects/${p.id}/document-versions/${vA.id}/actions/publish`, { idempotencyKey: k() }, apprTok);

  const fB = await up('dwgB.pdf', '%PDF-1.7\nB\n');
  const vB = await s.ok('POST', `/api/projects/${p.id}/documents`, { title: '设计图', documentId: vA.documentId, revision: 'B', fileId: fB.id, idempotencyKey: k() }, tok);
  await s.ok('POST', `/api/projects/${p.id}/document-versions/${vB.id}/actions/submit`, { idempotencyKey: k() }, tok);
  const revWdB = await s.req('POST', `/api/projects/${p.id}/document-versions/${vB.id}/actions/withdraw`, { idempotencyKey: k() }, apprTok);
  assert.equal(revWdB.status, 403, 'reviewer cannot withdraw submitter doc version');
  const wdB = await s.ok('POST', `/api/projects/${p.id}/document-versions/${vB.id}/actions/withdraw`, { idempotencyKey: k() }, tok);
  assert.equal(wdB.status, '草稿');
  const docAfter = await s.ok('GET', `/api/projects/${p.id}/documents`, undefined, tok);
  assert.equal(docAfter.documents.find(d => d.id === vA.documentId).currentVersionId, vA.id, 'published version A must remain current');

  // N1: 含设计任务项目：提交人自验收必须 403（未擅自放宽），由独立验收员完成 -> 项目验收 -> 结项
  const tSub = await s.ok('POST', `/api/projects/${p.id}/tasks/${task.id}/status`, { version: task.version, status: '待验收', progress: 100, note: '已完成设计', idempotencyKey: k() }, tok);
  const selfAcc = await s.req('POST', `/api/projects/${p.id}/tasks/${task.id}/status`, { version: tSub.version, status: '已完成', progress: 100, note: '自验', idempotencyKey: k() }, tok);
  assert.equal(selfAcc.status, 403, 'task self-acceptance must stay blocked (SoD)');
  const indAcc = await s.ok('POST', `/api/projects/${p.id}/tasks/${task.id}/status`, { version: tSub.version, status: '已完成', progress: 100, note: '独立验收通过', idempotencyKey: k() }, accTok);
  assert.equal(indAcc.status, '已完成');

  const pAcc = await s.ok('POST', `/api/projects/${p.id}/actions/accept`, { version: app.version, idempotencyKey: k() }, accTok);
  const pClose = await s.ok('POST', `/api/projects/${p.id}/actions/close`, { version: pAcc.version, idempotencyKey: k() }, accTok);
  assert.equal(pClose.status, '已完结');
});

test('Dot7-I2: 历史三行无标识同SKU(1/2/3, 日志1/3/2=10+60+30)守恒100.00元；1分拆两需求单位得0.01+0.00=0.01', async t => {
  const s = await startServer(t);
  const tok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'purchase', 'reports'], costMethod: 'avg' }, tok);
  const p = await s.ok('POST', '/api/products', { sku: 'D7-I2-3L', name: '三行历史料', unit: '件', cost: 10, price: 20 }, tok);
  const p1c = await s.ok('POST', '/api/products', { sku: 'D7-I2-1C', name: '一分钱料', unit: '件', cost: 0.01, price: 0.01 }, tok);
  const duA = await s.ok('POST', '/api/demand-units', { name: '单位甲', code: 'DUA7' }, tok);
  const duB = await s.ok('POST', '/api/demand-units', { name: '单位乙', code: 'DUB7' }, tok);

  // 合成历史无稳定 lineId 三行入库：明细 1/2/3，真实日志顺序 1×10 + 3×20(=60) + 2×15(=30) = 100.00
  const td = new Date().toISOString().slice(0, 10);
  const db = new DatabaseSync(path.join(s.dataDir, 'erp.db'));
  const docId = 'd7i2-doc-3l';
  const docNo = 'RK-D7I2-3L';
  db.prepare('INSERT INTO docs (col, id, data, updated_at) VALUES (?,?,?,?)').run(
    'stockDocs', docId,
    JSON.stringify({
      id: docId, no: docNo, date: td, dir: 'in', type: '采购入库', wh: 'main', status: '正常',
      items: [
        { productId: p.id, qty: 1, unit: '件' },
        { productId: p.id, qty: 2, unit: '件' },
        { productId: p.id, qty: 3, unit: '件' },
      ],
    }),
    new Date().toISOString(),
  );
  const insLog = db.prepare('INSERT INTO docs (col, id, data, updated_at) VALUES (?,?,?,?)');
  [[1, 10], [3, 20], [2, 15]].forEach(([qty, cost], idx) => {
    const lid = `d7i2-log-${idx}`;
    insLog.run('stockLogs', lid, JSON.stringify({
      id: lid, date: td, productId: p.id, wh: 'main', qty, cost, costCents: Math.round(qty * cost * 100),
      kind: '采购入库', ref: docNo,
    }), new Date().toISOString());
  });

  // 合成 0.01 元由两需求单位各 1 件共享的入库单 + planReceiptLinks
  const prAId = 'd7i2-pr-a', prBId = 'd7i2-pr-b';
  db.prepare('INSERT INTO docs (col, id, data, updated_at) VALUES (?,?,?,?)').run('purchaseRequests', prAId, JSON.stringify({
    id: prAId, no: 'PR-D7A', date: td, status: '已批准', demandUnitId: duA.id, items: [{ lineId: 'la1', productId: p1c.id, qty: 1, unit: '件' }],
  }), new Date().toISOString());
  db.prepare('INSERT INTO docs (col, id, data, updated_at) VALUES (?,?,?,?)').run('purchaseRequests', prBId, JSON.stringify({
    id: prBId, no: 'PR-D7B', date: td, status: '已批准', demandUnitId: duB.id, items: [{ lineId: 'lb1', productId: p1c.id, qty: 1, unit: '件' }],
  }), new Date().toISOString());
  const d1cId = 'd7i2-doc-1c', d1cNo = 'RK-D7I2-1C';
  db.prepare('INSERT INTO docs (col, id, data, updated_at) VALUES (?,?,?,?)').run('stockDocs', d1cId, JSON.stringify({
    id: d1cId, no: d1cNo, date: td, dir: 'in', type: '采购入库', wh: 'main', status: '正常',
    items: [{ productId: p1c.id, qty: 2, unit: '件', costCents: 1 }],
  }), new Date().toISOString());
  db.prepare('INSERT INTO docs (col, id, data, updated_at) VALUES (?,?,?,?)').run('planReceiptLinks', 'd7i2-rl-a', JSON.stringify({
    id: 'd7i2-rl-a', requestId: prAId, requestLineId: 'la1', stockDocId: d1cId, productId: p1c.id, qty: 1, overQty: 0,
  }), new Date().toISOString());
  db.prepare('INSERT INTO docs (col, id, data, updated_at) VALUES (?,?,?,?)').run('planReceiptLinks', 'd7i2-rl-b', JSON.stringify({
    id: 'd7i2-rl-b', requestId: prBId, requestLineId: 'lb1', stockDocId: d1cId, productId: p1c.id, qty: 1, overQty: 0,
  }), new Date().toISOString());
  db.close();

  const ovAll = await s.ok('GET', `/api/reports/inventory-overview?from=${td}&to=${td}`, undefined, tok);
  assert.equal(ovAll.kpis.purchaseReceipt.amount, 100.01, `total receiptAmount must be exact 100.01 (100.00 + 0.01), got ${ovAll.kpis.purchaseReceipt.amount}`);
  assert.equal(ovAll.warnings?.estimatedDemandUnitAttribution, true, 'ambiguous 3-line history must flag estimatedDemandUnitAttribution');

  const ovA = await s.ok('GET', `/api/reports/inventory-overview?from=${td}&to=${td}&demandUnitId=${duA.id}`, undefined, tok);
  const ovB = await s.ok('GET', `/api/reports/inventory-overview?from=${td}&to=${td}&demandUnitId=${duB.id}`, undefined, tok);
  const sumCents = Math.round((ovA.kpis.purchaseReceipt.amount + ovB.kpis.purchaseReceipt.amount) * 100);
  assert.equal(sumCents, 1, `1 cent split across 2 DUs must equal 1 cent total (not 2 cents), got ${ovA.kpis.purchaseReceipt.amount} + ${ovB.kpis.purchaseReceipt.amount}`);
});

test('Dot7-I5: 41位两个不同末位文本单号预览/提交均报错且不截断归并；超长sku/barcode/planNo拒绝', async t => {
  const s = await startServer(t);
  const tok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s.ok('POST', '/api/products', { sku: 'D7-I5-OK', name: '普通料', unit: '件', cost: 5, price: 10 }, tok);
  const td = new Date().toISOString().slice(0, 10);
  const docA = 'D'.repeat(40) + '1';
  const docB = 'D'.repeat(40) + '2';

  const prev = await s.ok('POST', '/api/stockdocs/import/preview', {
    rows: [
      { doc: docA, date: td, dir: '入库', wh: 'main', sku: 'D7-I5-OK', qty: 1, price: 5 },
      { doc: docB, date: td, dir: '入库', wh: 'main', sku: 'D7-I5-OK', qty: 2, price: 5 },
    ],
  }, tok);
  assert.equal(prev.summary.error, 2, 'both 41-char doc numbers must error in preview');
  assert.equal(prev.summary.matched, 0, 'overlong doc numbers must NOT be marked matched');
  assert.equal(prev.rows[0].doc, docA, 'preview must preserve full 41-char docA without truncating to 40');
  assert.equal(prev.rows[1].doc, docB, 'preview must preserve full 41-char docB without truncating to 40');
  assert.match(prev.rows[0].errs.join('；'), /超过系统上限 40/);

  const imp = await s.req('POST', '/api/stockdocs/import', {
    rows: [
      { doc: docA, date: td, dir: '入库', wh: 'main', sku: 'D7-I5-OK', qty: 1, price: 5 },
      { doc: docB, date: td, dir: '入库', wh: 'main', sku: 'D7-I5-OK', qty: 2, price: 5 },
    ],
  }, tok);
  assert.equal(imp.status, 400);

  // 商品导入：超长 sku/barcode 同样报错且不截断合并
  const skuA = 'S'.repeat(64) + 'A';
  const skuB = 'S'.repeat(64) + 'B';
  const pPrev = await s.ok('POST', '/api/products/import/preview', {
    rows: [
      { sku: skuA, name: '超长A', unit: '件' },
      { sku: skuB, name: '超长B', unit: '件' },
    ],
  }, tok);
  assert.equal(pPrev.rows.length, 2);
  assert.equal(pPrev.rows[0].status, '错误');
  assert.equal(pPrev.rows[1].status, '错误');
  assert.match(pPrev.rows[0].errors.join('；'), /超过系统上限 64/);
  assert.equal(pPrev.rows[0].sku, skuA);
  assert.equal(pPrev.rows[1].sku, skuB);

  // 正常 20 位文本与前导零保留
  const okDoc = '00202612290000000001';
  const okPrev = await s.ok('POST', '/api/stockdocs/import/preview', {
    rows: [{ doc: okDoc, date: td, dir: '入库', wh: '', sku: 'D7-I5-OK', qty: 1, price: 5 }],
  }, tok);
  assert.equal(okPrev.summary.matched, 1, JSON.stringify(okPrev));
  assert.equal(okPrev.rows[0].doc, okDoc);
});

test('Dot7-I9: 未出库采购退货仅改备注省略 freightRefundMode 时保持 supplier_leg 与金额 12/3 不变；显式切换 none/supplier_leg 正常', async t => {
  const s = await startServer(t);
  const tok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'parties', 'purchase', 'finance'], purchaseFreight: true }, tok);
  const sup = await s.ok('POST', '/api/suppliers', { name: 'Dot7供应商' }, tok);
  const p = await s.ok('POST', '/api/products', { sku: 'D7-I9-SKU', name: '运费料', unit: '件', cost: 10, price: 20 }, tok);
  const td = new Date().toISOString().slice(0, 10);

  // 建采购批次：供应商段运费 2，货代段运费 3，裸货款 10 -> 含总运费 15
  const batch = await s.ok('POST', '/api/purchase-batches', { name: 'D7I9批', date: td }, tok);
  const po = await s.ok('POST', '/api/orders/purchase', {
    partyId: sup.id, date: td, batchId: batch.id, taxMode: 'inclusive',
    items: [{ productId: p.id, qty: 1, price: 10, taxRate: 0, deductible: false }],
  }, tok);
  await s.ok('POST', `/api/purchase-batches/${batch.id}/freight-legs`, { stage: '国内段', settlementParty: 'supplier', currency: 'CNY', amount: 2, exchangeRate: 1, date: td }, tok);
  await s.ok('POST', `/api/purchase-batches/${batch.id}/freight-legs`, { stage: '货代段', settlementParty: 'carrier', currency: 'CNY', amount: 3, exchangeRate: 1, date: td }, tok);
  await s.ok('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { fromLegs: true, method: 'qty' }, tok);
  await s.ok('POST', `/api/orders/purchase/${po.id}/approve`, {}, tok);
  await s.ok('POST', `/api/orders/purchase/${po.id}/receive`, { date: td, items: [{ productId: p.id, qty: 1 }] }, tok);

  // 新建未出库采购退货（supplier_leg -> 退货款 12，未退运费 3）
  const pr = await s.ok('POST', '/api/orders/purchaseReturn', {
    partyId: sup.id, srcId: po.id, date: td, freightRefundMode: 'supplier_leg',
    items: [{ productId: p.id, srcLine: 0, qty: 1, price: 12 }],
  }, tok);
  assert.equal(pr.freightRefundMode, 'supplier_leg');
  assert.equal(pr.items[0].price, 12);
  assert.equal(pr.items[0].carrierFreightUnrefunded, 3);
  assert.equal(pr.items[0].freightAllocSnapshot.mode, 'supplier_leg');

  // 旧客户端只改备注、省略 freightRefundMode -> 金额必须仍为 12 / 3，快照仍为 supplier_leg
  const editedRemark = await s.ok('PUT', `/api/orders/purchaseReturn/${pr.id}`, {
    partyId: sup.id, srcId: po.id, date: td, remark: '仅改备注',
    items: [{ productId: p.id, srcLine: 0, qty: 1, price: 12 }],
  }, tok);
  assert.equal(editedRemark.freightRefundMode, 'supplier_leg');
  assert.equal(editedRemark.items[0].price, 12);
  assert.equal(editedRemark.items[0].carrierFreightUnrefunded, 3);
  assert.equal(editedRemark.items[0].freightAllocSnapshot.mode, 'supplier_leg');
  assert.equal(editedRemark.items[0].freightAllocSnapshot.unref, 3);

  // 显式切换到 none -> 货款 10，未退运费 5，快照 none
  const switchedNone = await s.ok('PUT', `/api/orders/purchaseReturn/${pr.id}`, {
    partyId: sup.id, srcId: po.id, date: td, freightRefundMode: 'none', remark: '改none',
    items: [{ productId: p.id, srcLine: 0, qty: 1, price: 10 }],
  }, tok);
  assert.equal(switchedNone.freightRefundMode, 'none');
  assert.equal(switchedNone.items[0].price, 10);
  assert.equal(switchedNone.items[0].carrierFreightUnrefunded, 5);
  assert.equal(switchedNone.items[0].freightAllocSnapshot.mode, 'none');
  assert.equal(switchedNone.items[0].freightAllocSnapshot.unref, 5);

  // 再显式切回 supplier_leg -> 12 / 3
  const switchedBack = await s.ok('PUT', `/api/orders/purchaseReturn/${pr.id}`, {
    partyId: sup.id, srcId: po.id, date: td, freightRefundMode: 'supplier_leg', remark: '改回supplier_leg',
    items: [{ productId: p.id, srcLine: 0, qty: 1, price: 12 }],
  }, tok);
  assert.equal(switchedBack.freightRefundMode, 'supplier_leg');
  assert.equal(switchedBack.items[0].price, 12);
  assert.equal(switchedBack.items[0].carrierFreightUnrefunded, 3);
  assert.equal(switchedBack.items[0].freightAllocSnapshot.mode, 'supplier_leg');
});

test('Dot7-I6: 缺 .deployment-meta.json 时保守返回不确定；三端客户端要求显式置信标志才自动切换', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-d7i6-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s1 = await startServer(t, { dataDir: dir });
  const p1 = await s1.ok('GET', '/api/ping');
  assert.equal(p1.deploymentIdentityCertain, true);
  assert.equal(p1.autoSwitchAllowed, true);
  await s1.stop();

  // 删除元数据文件但保留 .deployment-id -> 必须保守标记不确定且禁止自动切换
  fs.unlinkSync(path.join(dir, '.deployment-meta.json'));
  const s2 = await startServer(t, { dataDir: dir });
  const p2 = await s2.ok('GET', '/api/ping');
  assert.equal(p2.deploymentIdentityCertain, false);
  assert.equal(p2.autoSwitchAllowed, false);
  assert.ok(p2.deploymentIdentityWarning);
  await s2.stop();

  // Harmony 协议与 Android 双端静态契约
  const protoSrc = fs.readFileSync(path.join(ROOT, 'harmony-mobile/entry/src/main/ets/common/HarmonyCoreProtocol.ts'), 'utf8');
  assert.match(protoSrc, /if \(!curSid \|\| currentAutoSwitchAllowed !== true\) return null;/);
  assert.match(protoSrc, /if \(p\.deploymentIdentityCertain !== true \|\| p\.autoSwitchAllowed !== true\) return false;/);
  for (const rel of ['android/src/com/xerp/client/MainActivity.java', 'android-mobile/src/com/xerp/mobile/MainActivity.java']) {
    const j = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.match(j, /boolean certain = jo\.optBoolean\("deploymentIdentityCertain", false\);/);
    assert.match(j, /autoAllowed = certain && jo\.optBoolean\("autoSwitchAllowed", false\) && !sid\.isEmpty\(\);/);
    assert.match(j, /检测到历史服务器身份待确认，请手动选择确认连接/);
  }
  const portalSrc = fs.readFileSync(PORTAL, 'utf8');
  assert.match(portalSrc, /function removePortalMigrationStateStrict\(\)/);
  assert.match(portalSrc, /phase: 'cleanup_failed'/);
  assert.match(portalSrc, /outErr\.cleanupOk = false;/);
  assert.match(portalSrc, /outErr\.startupBlocked = true;/);
});

test('Dot7-N1/#386: 任务按钮/弹窗与服务端 project.accept/project.work 严格一致（5角色矩阵 + 不弱化SoD）', () => {
  const start = HTML.indexOf('function pmTaskStatus(t)');
  const end = HTML.indexOf('function pmProduce(t)');
  assert.ok(start > 0 && end > start);
  const fnCode = HTML.slice(start, end);

  const rowStart = HTML.indexOf('const projRunning = p.status === \'执行中\';');
  const rowEnd = HTML.indexOf('}).join(\'\') : `<tr><td colspan="5" class="empty">暂无任务</td></tr>`');
  assert.ok(rowStart > 0 && rowEnd > rowStart);
  const rowFnCode = `function renderRow(p, t, ME, can, esc) { ${HTML.slice(rowStart, rowEnd)} }`;

  const runCase = (perms, meId, task, projStatus = '执行中') => {
    const captured = { form: null, readOnlyHtml: '' };
    const canFn = perm => perms.includes(perm);
    const ctx = {
      ME: { id: meId },
      pmPageData: { project: { status: projStatus } },
      can: canFn,
      esc: s => String(s ?? ''),
      modalHead: s => s,
      openModal: html => { captured.readOnlyHtml = html; },
      pmForm: (title, tail, fields, data, note) => { captured.form = { title, tail, fields, data, note }; },
    };
    vm.runInNewContext(`${fnCode}\n${rowFnCode}`, ctx);
    const rowHtml = ctx.renderRow({ status: projStatus }, task, ctx.ME, canFn, ctx.esc);
    const btnMatch = rowHtml.match(/data-pm-task="[^"]*">([^<]+)<\/button>/);
    const btnLabel = btnMatch ? btnMatch[1] : '';
    ctx.pmTaskStatus(task);
    return { btnLabel, rowHtml, ...captured };
  };

  const pendingTask = { id: 't1', name: '结构设计', kind: '设计', weight: 100, startDate: '2026-12-01', endDate: '2026-12-30', status: '待验收', progress: 99, submittedBy: 'uExec', assigneeId: 'uExec' };

  // 1. 最小合法验收人（仅有 project.view/accept/close，无 project.approve/work/task）
  const rAcc = runCase(['project.view', 'project.accept', 'project.close'], 'uAcc', pendingTask);
  assert.equal(rAcc.btnLabel, '独立验收');
  assert.deepEqual([...rAcc.form.fields.find(f => f.n === 'status').opts], ['已完成']);
  assert.equal(rAcc.form.fields.some(f => f.n === 'progress'), false, 'accept-only modal must omit progress field');
  const accNoteField = rAcc.form.fields.find(f => f.n === 'note');
  assert.equal(accNoteField.l, '验收说明');
  assert.equal(accNoteField.req, 1);
  assert.equal(rAcc.form.data.progress, 100);

  // 2. 仅有立项审批权（project.approve，无 project.accept）
  const rAppr = runCase(['project.view', 'project.approve'], 'uAppr', pendingTask);
  assert.equal(rAppr.btnLabel, '查看状态');
  assert.equal(rAppr.form, null);
  assert.match(rAppr.readOnlyHtml, /验收任务/);

  // 3. 最小合法执行人（project.view + project.work，本人负责）
  const runTask = { ...pendingTask, status: '进行中', progress: 50, submittedBy: '' };
  const rExecRun = runCase(['project.view', 'project.work'], 'uExec', runTask);
  assert.equal(rExecRun.btnLabel, '更新进度');
  assert.deepEqual([...rExecRun.form.fields.find(f => f.n === 'status').opts], ['进行中', '阻塞', '待验收']);
  assert.equal(rExecRun.form.fields.some(f => f.n === 'progress'), true);
  assert.equal(rExecRun.form.fields.find(f => f.n === 'note').req, 1);
  // 提交待验收后本人不可验收
  const rExecSelf = runCase(['project.view', 'project.work'], 'uExec', pendingTask);
  assert.equal(rExecSelf.btnLabel, '更新进度');
  assert.deepEqual([...rExecSelf.form.fields.find(f => f.n === 'status').opts], ['进行中', '阻塞']);
  assert.match(rExecSelf.rowHtml, /待其他具备「验收任务」权限的成员验收/);
  assert.match(rExecSelf.form.note, /验收任务/);
  assert.match(rExecSelf.form.note, /成员管理/);

  // 3b. 兼有执行+验收权：非负责人无 project.task 仅可独立验收；有 project.task 可更新或验收
  const rBothNonAssignee = runCase(['project.view', 'project.work', 'project.accept'], 'uBoth', pendingTask);
  assert.equal(rBothNonAssignee.btnLabel, '独立验收');
  assert.deepEqual([...rBothNonAssignee.form.fields.find(f => f.n === 'status').opts], ['已完成']);
  const rBoth = runCase(['project.view', 'project.work', 'project.task', 'project.accept'], 'uBoth', pendingTask);
  assert.equal(rBoth.btnLabel, '更新 / 验收');
  assert.deepEqual([...rBoth.form.fields.find(f => f.n === 'status').opts], ['进行中', '阻塞', '已完成']);

  // 4. 非负责人仅持 project.work（无 project.task）-> 只读
  const rNonAssignee = runCase(['project.view', 'project.work'], 'uOther', pendingTask);
  assert.equal(rNonAssignee.btnLabel, '查看状态');
  assert.equal(rNonAssignee.form, null);
  assert.match(rNonAssignee.readOnlyHtml, /验收任务/);

  // 5. 仅持 project.task（无 project.work）-> 只读
  const rTaskOnly = runCase(['project.view', 'project.task'], 'uTaskOnly', runTask);
  assert.equal(rTaskOnly.btnLabel, '查看状态');
  assert.equal(rTaskOnly.form, null);
  assert.match(rTaskOnly.readOnlyHtml, /更新任务及报工/);
  assert.match(rTaskOnly.readOnlyHtml, /分派任务/);

  // 非执行中项目：只读提示弹窗，无提交表单
  const rClosed = runCase(['project.view', 'project.work', 'project.accept'], 'uAcc', { ...pendingTask, status: '已完成', progress: 100 }, '已完结');
  assert.equal(rClosed.btnLabel, '查看状态');
  assert.equal(rClosed.form, null);
  assert.match(rClosed.readOnlyHtml, /已完结/);
});

test('Dot7-N1/#386 HTTP: 最小合法执行人/独立验收人闭环（approve-only拒403，列表详情状态进度一致）', async t => {
  const s = await startServer(t);
  const k = () => crypto.randomUUID();
  const tok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'projects'] }, tok);

  const execRole = await s.ok('POST', '/api/roles', { name: '最小执行员', perms: ['project.view', 'project.work'] }, tok);
  const execUser = await s.ok('POST', '/api/users', { username: 'min_exec', name: '执行员', password: 'password123', roleId: execRole.id }, tok);
  const execTok = (await s.ok('POST', '/api/login', { username: 'min_exec', password: 'password123' })).token;

  const apprRole = await s.ok('POST', '/api/roles', { name: '仅立项审批员2', perms: ['project.view', 'project.approve'] }, tok);
  const apprUser = await s.ok('POST', '/api/users', { username: 'min_appr', name: '立项审批员2', password: 'password123', roleId: apprRole.id }, tok);
  const apprTok = (await s.ok('POST', '/api/login', { username: 'min_appr', password: 'password123' })).token;

  const accRole = await s.ok('POST', '/api/roles', { name: '最小验收员', perms: ['project.view', 'project.accept', 'project.close'] }, tok);
  const accUser = await s.ok('POST', '/api/users', { username: 'min_acc', name: '验收员2', password: 'password123', roleId: accRole.id }, tok);
  const accTok = (await s.ok('POST', '/api/login', { username: 'min_acc', password: 'password123' })).token;

  const p = await s.ok('POST', '/api/projects', { name: '最小角色闭环项目', code: 'MIN-N1', idempotencyKey: k() }, tok);
  await s.ok('POST', `/api/projects/${p.id}/members`, { userId: execUser.id, role: 'worker', idempotencyKey: k() }, tok);
  await s.ok('POST', `/api/projects/${p.id}/members`, { userId: apprUser.id, role: 'reviewer', idempotencyKey: k() }, tok);
  await s.ok('POST', `/api/projects/${p.id}/members`, { userId: accUser.id, role: 'acceptor', idempotencyKey: k() }, tok);
  const task = await s.ok('POST', `/api/projects/${p.id}/tasks`, {
    name: '接口联调', kind: '设计', weight: 100, startDate: '2026-12-01', endDate: '2026-12-30',
    assigneeId: execUser.id, idempotencyKey: k(),
  }, tok);
  const pAfterTask = (await s.ok('GET', `/api/projects/${p.id}`, undefined, tok)).project;
  const sub = await s.ok('POST', `/api/projects/${p.id}/actions/submit`, { version: pAfterTask.version, idempotencyKey: k() }, tok);
  const app = await s.ok('POST', `/api/projects/${p.id}/actions/approve`, { version: sub.version, idempotencyKey: k() }, apprTok);
  assert.equal(app.status, '执行中');

  // 最小执行人：更新进行中 50% -> 提交待验收 99% -> 自验收 403
  const t50 = await s.ok('POST', `/api/projects/${p.id}/tasks/${task.id}/status`, { version: task.version, status: '进行中', progress: 50, note: '已完成一半', idempotencyKey: k() }, execTok);
  assert.equal(t50.status, '进行中');
  assert.equal(t50.progress, 50);
  const tSub = await s.ok('POST', `/api/projects/${p.id}/tasks/${task.id}/status`, { version: t50.version, status: '待验收', progress: 99, note: '提交验收', idempotencyKey: k() }, execTok);
  assert.equal(tSub.status, '待验收');
  assert.equal(tSub.progress, 99);
  const selfAcc = await s.req('POST', `/api/projects/${p.id}/tasks/${task.id}/status`, { version: tSub.version, status: '已完成', progress: 100, note: '自审', idempotencyKey: k() }, execTok);
  assert.equal(selfAcc.status, 403, 'executor must NOT self-accept');

  // 仅立项审批员（无 project.accept）验收任务 403
  const apprAcc = await s.req('POST', `/api/projects/${p.id}/tasks/${task.id}/status`, { version: tSub.version, status: '已完成', progress: 100, note: '无验收权尝试', idempotencyKey: k() }, apprTok);
  assert.equal(apprAcc.status, 403, 'approve-only user must NOT accept task');

  // 最小验收员（无 project.approve/work/task）独立验收 -> 项目待验收 -> 结项
  const tDone = await s.ok('POST', `/api/projects/${p.id}/tasks/${task.id}/status`, { version: tSub.version, status: '已完成', note: '独立验收通过', idempotencyKey: k() }, accTok);
  assert.equal(tDone.status, '已完成');
  assert.equal(tDone.progress, 100);

  const pAcc = await s.ok('POST', `/api/projects/${p.id}/actions/accept`, { version: app.version, idempotencyKey: k() }, accTok);
  assert.equal(pAcc.status, '待验收');
  const pClose = await s.ok('POST', `/api/projects/${p.id}/actions/close`, { version: pAcc.version, idempotencyKey: k() }, accTok);
  assert.equal(pClose.status, '已完结');

  const listRow = (await s.ok('GET', '/api/projects', undefined, accTok)).find(r => r.id === p.id);
  const detail = await s.ok('GET', `/api/projects/${p.id}`, undefined, accTok);
  assert.ok(listRow, 'project must appear in list');
  assert.equal(listRow.status, detail.project.status);
  assert.equal(listRow.progress.percent, detail.progress.percent);
  assert.equal(listRow.progress.percent, 100);
});
