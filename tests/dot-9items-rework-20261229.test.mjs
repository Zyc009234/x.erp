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
