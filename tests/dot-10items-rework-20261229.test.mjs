import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { spawn, execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.js');
const PORTAL = path.join(ROOT, 'src', 'portal.js');
const HTML_PATH = path.join(ROOT, 'src', 'index.html');
const html = fs.readFileSync(HTML_PATH, 'utf8');
const XLSX = require(path.join(ROOT, 'src', 'vendor', 'xlsx.full.min.js'));

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
  });
}

async function waitPing(base, proc) {
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(base + '/api/ping');
      if (r.ok) return await r.json();
    } catch {}
    if (proc && proc.exitCode !== null) return null;
    await new Promise(r => setTimeout(r, 100));
  }
  return null;
}

async function stopProc(proc) {
  if (!proc || proc.exitCode !== null) return;
  await new Promise(resolve => {
    const timer = setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 4000);
    proc.once('exit', () => { clearTimeout(timer); resolve(); });
    try { proc.kill('SIGTERM'); } catch { clearTimeout(timer); resolve(); }
  });
  await new Promise(r => setTimeout(r, 250));
}

async function startNode(t, entryFile, { dataDir, extraArgs = [], env = {} } = {}) {
  const dir = dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-dot10-'));
  if (!dataDir) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let stderr = '';
  const proc = spawn(process.execPath, [entryFile, '--data', dir, '--port', String(port), ...extraArgs], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '', ...env },
  });
  proc.stderr.on('data', d => { stderr += d.toString(); });
  t.after(() => stopProc(proc));
  const ping = await waitPing(base, proc);
  assert.ok(ping && ping.app === 'XERP', `boot failed: ${stderr}`);
  const req = async (method, url, body, token, extraHeaders = {}) => {
    const r = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}), ...extraHeaders },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    return { status: r.status, data };
  };
  const ok = async (method, url, body, token, extraHeaders = {}) => {
    const r = await req(method, url, body, token, extraHeaders);
    assert.equal(r.status, 200, `${method} ${url} -> ${r.status} ${JSON.stringify(r.data)}`);
    return r.data;
  };
  return { dir, port, base, ping, proc, req, ok, stop: () => stopProc(proc) };
}

function stageOldServerTree(t, commit) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `xerp-old-${commit.slice(0, 7)}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = execFileSync('git', ['ls-tree', '-r', '--name-only', commit, 'src/'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n').map(x => x.trim()).filter(Boolean);
  for (const f of files) {
    const dest = path.join(dir, f);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, execFileSync('git', ['show', `${commit}:${f}`], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 }));
  }
  return path.join(dir, 'src', 'server.js');
}

function extractClientImport() {
  const pStart = html.indexOf('const IMPORT_COLS =');
  const pEnd = html.indexOf('async function readSheet(');
  const hStart = html.indexOf('function expandSheetMerges(');
  const hEnd = html.indexOf('function sheetToRows(');
  const dStart = html.indexOf('const DOC_IMPORT_COLS =');
  const dEnd = html.indexOf('async function exportMissingProductsSheet(');
  assert.ok(pStart > 0 && pEnd > pStart && hStart > 0 && hEnd > hStart && dStart > 0 && dEnd > dStart);
  const ctx = vm.createContext({
    fmtDate: d => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`,
  });
  vm.runInContext(html.slice(pStart, pEnd) + '\n' + html.slice(dStart, dEnd) + '\n' + html.slice(hStart, hEnd), ctx);
  return {
    sheetToAoaPreserveCodes: ctx.sheetToAoaPreserveCodes,
    docSheetToRows: ctx.docSheetToRows,
    excelSerialToYmd: ctx.excelSerialToYmd,
  };
}

test('P1-I2: 需求单位异价同 SKU 精确分摊（A入5×10 B入9×20超收2 A退1×10 B退3×20；以及双行手动10/20不平均为15/15）', async t => {
  const s = await startNode(t, SERVER);
  const tok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'purchase', 'parties', 'reports'], docApprove: { in: false, out: false } }, tok);
  const wh = await s.ok('POST', '/api/warehouses', { name: '中心仓' }, tok);
  const duA = await s.ok('POST', '/api/demand-units', { name: '需求A' }, tok);
  const duB = await s.ok('POST', '/api/demand-units', { name: '需求B' }, tok);
  const sup = await s.ok('POST', '/api/suppliers', { name: '异价供应商' }, tok);
  const p = await s.ok('POST', '/api/products', { sku: 'I2-DIFF-PRICE', name: '异价同SKU', unit: '个', cost: 10 }, tok);

  const roleAppr = await s.ok('POST', '/api/roles', { name: '审批', perms: ['purchase', 'purchase.request.view', 'purchase.request.approve'] }, tok);
  await s.ok('POST', '/api/users', { username: 'appr1', name: '审批', roleId: roleAppr.id, password: 'ApprPassword123' }, tok);
  const apprTok = (await s.ok('POST', '/api/login', { username: 'appr1', password: 'ApprPassword123' })).token;
  await s.ok('PUT', '/api/purchase-request-flow', { steps: [{ name: '审', mode: 'any', approvers: ['appr1'] }] }, tok);

  const prA = await s.ok('POST', '/api/purchase-requests', {
    idempotencyKey: 'i2-pra-123456', date: '2026-12-10', planMonth: '2026-12', purpose: 'A需求', demandUnitId: duA.id,
    steps: [{ name: '审', mode: 'any', approvers: ['appr1'] }],
    items: [{ productId: p.id, qty: 5, estPrice: 10, demandUnitId: duA.id }],
  }, tok);
  const prASub = await s.ok('POST', `/api/purchase-requests/${prA.id}/actions/submit`, { version: prA.version, idempotencyKey: 'i2-pra-sub-1234' }, tok);
  const prAApp = await s.ok('POST', `/api/purchase-requests/${prA.id}/actions/approve`, { version: prASub.version, idempotencyKey: 'i2-pra-app-1234' }, apprTok);

  const prB = await s.ok('POST', '/api/purchase-requests', {
    idempotencyKey: 'i2-prb-123456', date: '2026-12-10', planMonth: '2026-12', purpose: 'B需求', demandUnitId: duB.id,
    steps: [{ name: '审', mode: 'any', approvers: ['appr1'] }],
    items: [{ productId: p.id, qty: 7, estPrice: 20, demandUnitId: duB.id }],
  }, tok);
  const prBSub = await s.ok('POST', `/api/purchase-requests/${prB.id}/actions/submit`, { version: prB.version, idempotencyKey: 'i2-prb-sub-1234' }, tok);
  const prBApp = await s.ok('POST', `/api/purchase-requests/${prB.id}/actions/approve`, { version: prBSub.version, idempotencyKey: 'i2-prb-app-1234' }, apprTok);

  const poRes = await s.ok('POST', '/api/purchase-requests/convert', {
    idempotencyKey: 'i2-conv-123456', supplierId: sup.id, date: '2026-12-10', wh: wh.id, storeId: wh.id,
    sources: [
      { requestId: prA.id, lineId: prA.items[0].lineId, version: prAApp.version, qty: 5, price: 10 },
      { requestId: prB.id, lineId: prB.items[0].lineId, version: prBApp.version, qty: 7, price: 20 },
    ],
  }, tok);
  const poObj = poRes.orders?.[0] || poRes.purchaseOrder || poRes.order || poRes;
  const poId = poObj.id;
  const poDetail = (await s.ok('GET', '/api/data', undefined, tok)).data.purchases.find(x => x.id === poId);
  await s.ok('POST', `/api/orders/purchase/${poId}/approve`, {}, tok);
  // A入 5×10, B入 7×20 + 计划外超收 2×20（合计 B入 9×20，其中 2 件超收）
  await s.ok('POST', `/api/orders/purchase/${poId}/receive`, {
    wh: wh.id, date: '2026-12-12',
    items: [
      { productId: p.id, lineId: poDetail.items[0].lineId, qty: 5, price: 10 },
      { productId: p.id, lineId: poDetail.items[1].lineId, qty: 7, price: 20 },
    ],
  }, tok);
  await s.ok('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', wh: wh.id, date: '2026-12-12', planNo: prB.no,
    items: [{ productId: p.id, qty: 2, price: 20 }],
  }, tok);
  // A退 1×10, B退 3×20
  const ret = await s.ok('POST', '/api/orders/purchaseReturn', {
    partyId: sup.id, srcId: poId, date: '2026-12-15', storeId: wh.id,
    items: [
      { productId: p.id, srcLine: 0, qty: 1, price: 10 },
      { productId: p.id, srcLine: 1, qty: 3, price: 20 },
    ],
  }, tok);
  await s.ok('POST', `/api/orders/purchaseReturn/${ret.id}/post`, { wh: wh.id, date: '2026-12-15', note: '异价退货', reason: '异价退货' }, tok);

  const ovA = await s.ok('GET', `/api/reports/inventory-overview?from=2026-12-01&to=2026-12-31&wh=${wh.id}&demandUnitId=${duA.id}`, undefined, tok);
  const ovB = await s.ok('GET', `/api/reports/inventory-overview?from=2026-12-01&to=2026-12-31&wh=${wh.id}&demandUnitId=${duB.id}`, undefined, tok);
  assert.equal(ovA.kpis.purchaseReceipt.amount, 50, 'A in 5*10 = 50');
  assert.equal(ovB.kpis.purchaseReceipt.amount, 180, 'B in 9*20 = 180');
  assert.equal(ovA.kpis.purchaseReceipt.returnAmount, 10, 'A return 1*10 = 10 (not 17.5)');
  assert.equal(ovB.kpis.purchaseReceipt.returnAmount, 60, 'B return 3*20 = 60 (not 52.5)');
  assert.equal(ovA.kpis.purchaseReceipt.netAmount, 40, 'A net = 40');
  assert.equal(ovB.kpis.purchaseReceipt.netAmount, 120, 'B net = 120');

  // 场景 2：同一入库单同 SKU 两行各 1 件，成本 10 / 20，精确手动核销不得平均成 15 / 15
  const prC = await s.ok('POST', '/api/purchase-requests', {
    idempotencyKey: 'i2-prc-123456', date: '2026-12-16', planMonth: '2026-12', purpose: 'C需求', demandUnitId: duA.id,
    steps: [{ name: '审', mode: 'any', approvers: ['appr1'] }],
    items: [{ productId: p.id, qty: 1, estPrice: 10, demandUnitId: duA.id }],
  }, tok);
  const prCSub = await s.ok('POST', `/api/purchase-requests/${prC.id}/actions/submit`, { version: prC.version, idempotencyKey: 'i2-prc-sub-1234' }, tok);
  const prCApp = await s.ok('POST', `/api/purchase-requests/${prC.id}/actions/approve`, { version: prCSub.version, idempotencyKey: 'i2-prc-app-1234' }, apprTok);
  const prD = await s.ok('POST', '/api/purchase-requests', {
    idempotencyKey: 'i2-prd-123456', date: '2026-12-16', planMonth: '2026-12', purpose: 'D需求', demandUnitId: duB.id,
    steps: [{ name: '审', mode: 'any', approvers: ['appr1'] }],
    items: [{ productId: p.id, qty: 1, estPrice: 20, demandUnitId: duB.id }],
  }, tok);
  const prDSub = await s.ok('POST', `/api/purchase-requests/${prD.id}/actions/submit`, { version: prD.version, idempotencyKey: 'i2-prd-sub-1234' }, tok);
  const prDApp = await s.ok('POST', `/api/purchase-requests/${prD.id}/actions/approve`, { version: prDSub.version, idempotencyKey: 'i2-prd-app-1234' }, apprTok);

  const p2 = await s.ok('POST', '/api/products', { sku: 'I2-MANUAL-2L', name: '双行异价', unit: '个', cost: 10 }, tok);
  const prE = await s.ok('POST', '/api/purchase-requests', {
    idempotencyKey: 'i2-pre-123456', date: '2026-12-16', planMonth: '2026-12', purpose: 'E需求', demandUnitId: duA.id,
    steps: [{ name: '审', mode: 'any', approvers: ['appr1'] }],
    items: [{ productId: p2.id, qty: 1, estPrice: 10, demandUnitId: duA.id }],
  }, tok);
  const prESub = await s.ok('POST', `/api/purchase-requests/${prE.id}/actions/submit`, { version: prE.version, idempotencyKey: 'i2-pre-sub-1234' }, tok);
  await s.ok('POST', `/api/purchase-requests/${prE.id}/actions/approve`, { version: prESub.version, idempotencyKey: 'i2-pre-app-1234' }, apprTok);
  const prF = await s.ok('POST', '/api/purchase-requests', {
    idempotencyKey: 'i2-prf-123456', date: '2026-12-16', planMonth: '2026-12', purpose: 'F需求', demandUnitId: duB.id,
    steps: [{ name: '审', mode: 'any', approvers: ['appr1'] }],
    items: [{ productId: p2.id, qty: 1, estPrice: 20, demandUnitId: duB.id }],
  }, tok);
  const prFSub = await s.ok('POST', `/api/purchase-requests/${prF.id}/actions/submit`, { version: prF.version, idempotencyKey: 'i2-prf-sub-1234' }, tok);
  await s.ok('POST', `/api/purchase-requests/${prF.id}/actions/approve`, { version: prFSub.version, idempotencyKey: 'i2-prf-app-1234' }, apprTok);
  const sd2 = await s.ok('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', wh: wh.id, date: '2026-12-17',
    items: [
      { productId: p2.id, qty: 1, price: 10 },
      { productId: p2.id, qty: 1, price: 20 },
    ],
    planAllocations: [
      { requestId: prE.id, requestLineId: prE.items[0].lineId, qty: 1, stockItemIdx: 0 },
      { requestId: prF.id, requestLineId: prF.items[0].lineId, qty: 1, stockItemIdx: 1 },
    ],
  }, tok);
  assert.ok(sd2.id && prCApp.id && prDApp.id);
  const ov2A = await s.ok('GET', `/api/reports/inventory-overview?from=2026-12-17&to=2026-12-17&wh=${wh.id}&demandUnitId=${duA.id}`, undefined, tok);
  const ov2B = await s.ok('GET', `/api/reports/inventory-overview?from=2026-12-17&to=2026-12-17&wh=${wh.id}&demandUnitId=${duB.id}`, undefined, tok);
  assert.equal(ov2A.kpis.purchaseReceipt.amount, 10, 'exact line 0 cost must be 10, not 15');
  assert.equal(ov2B.kpis.purchaseReceipt.amount, 20, 'exact line 1 cost must be 20, not 15');

  // 场景 3：模拟历史关联缺少 stockLineId/stockItemIdx/unitPrice -> 明确输出估算警告
  {
    const dbTmp = new DatabaseSync(path.join(s.dir, 'erp.db'));
    for (const r of dbTmp.prepare("SELECT id, data FROM docs WHERE col = 'planReceiptLinks'").all()) {
      const obj = JSON.parse(r.data);
      if (obj.stockDocId === sd2.id) {
        delete obj.stockLineId; delete obj.stockItemIdx; delete obj.unitPrice;
        dbTmp.prepare("UPDATE docs SET data = ? WHERE col = 'planReceiptLinks' AND id = ?").run(JSON.stringify(obj), r.id);
      }
    }
    dbTmp.close();
  }
  await s.ok('PUT', '/api/settings', { note: 'bust-cache' }, tok);
  const ov2Est = await s.ok('GET', `/api/reports/inventory-overview?from=2026-12-17&to=2026-12-17&wh=${wh.id}&demandUnitId=${duA.id}`, undefined, tok);
  assert.equal(ov2Est.warnings.estimatedDemandUnitAttribution, true);
  assert.ok(ov2Est.warnings.notes.some(n => n.includes('估算')));
});

test('P1-I5: 真实 XLSX 合并单元格保留数值仓码 0007 前导零与 Excel 日期序号，预览与提交一致', async t => {
  const { sheetToAoaPreserveCodes, docSheetToRows } = extractClientImport();
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ['单据编号', '日期', '方向', '仓库', '商品编码', '数量'],
    ['D1', 46381, '入库', 7, 'SKU-A', 2],
    ['', '', '', '', 'SKU-B', 3],
    ['D2', '', '', '', 'SKU-A', 4],
  ]);
  ws['D2'].z = '0000';
  ws['B2'].z = 'yyyy-mm-dd';
  ws['!merges'] = [
    { s: { r: 1, c: 0 }, e: { r: 2, c: 0 } },
    { s: { r: 1, c: 1 }, e: { r: 2, c: 1 } },
    { s: { r: 1, c: 2 }, e: { r: 2, c: 2 } },
    { s: { r: 1, c: 3 }, e: { r: 2, c: 3 } },
  ];
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const wbRead = XLSX.read(buf);
  const aoa = sheetToAoaPreserveCodes(XLSX, wbRead.Sheets[wbRead.SheetNames[0]], wbRead);
  assert.equal(aoa[1][3], '0007');
  assert.equal(aoa[2][3], '0007', 'merged continuation row must preserve leading zeros 0007');
  assert.equal(aoa[1][1], '2026-12-25');
  assert.equal(aoa[2][1], '2026-12-25');

  const rows = docSheetToRows(aoa, { defaultDir: '入库', defaultDate: '2026-12-26' });
  assert.equal(rows[0].wh, '0007');
  assert.equal(rows[1].wh, '0007');
  assert.equal(rows[1].date, '2026-12-25');
  assert.equal(rows[2].doc, 'D2');
  assert.equal(rows[2].date, '2026-12-26', 'new doc applies explicit defaultDate');

  // 服务端预览与提交一致（含直接传 Excel 序号日期）
  const s = await startNode(t, SERVER);
  const tok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s.ok('POST', '/api/warehouses', { name: '七号仓', code: '0007' }, tok);
  await s.ok('POST', '/api/warehouses', { name: '默认仓', code: '0009' }, tok);
  await s.ok('POST', '/api/products', { sku: 'SKU-A', name: 'A', unit: '个' }, tok);
  await s.ok('POST', '/api/products', { sku: 'SKU-B', name: 'B', unit: '个' }, tok);
  const payload = {
    defaultDir: '入库',
    defaultDate: '2026-12-26',
    defaultWh: '0009',
    rows: [
      { doc: 'D1', date: 46381, dir: '入库', wh: '0007', sku: 'SKU-A', qty: 2 },
      { doc: '', date: '', dir: '', wh: '', sku: 'SKU-B', qty: 3 },
      { doc: 'D2', date: '', dir: '', wh: '', sku: 'SKU-A', qty: 4 },
    ],
  };
  const pv = await s.ok('POST', '/api/stockdocs/import/preview', payload, tok);
  assert.equal(pv.summary.error, 0, JSON.stringify(pv.rows));
  assert.equal(pv.rows[0].date, '2026-12-25');
  assert.equal(pv.rows[1].wh, '七号仓');
  assert.equal(pv.rows[2].date, '2026-12-26');
  assert.equal(pv.rows[2].wh, '默认仓');
  await s.ok('POST', '/api/stockdocs/import', payload, tok);
});

test('P1-I6: 部署身份拒绝伪造头 + 整目录克隆自动重识别 + 显式确认迁移 + 门户子账套一致', async t => {
  const s1 = await startNode(t, SERVER);
  const p1 = await s1.ok('GET', '/api/ping', undefined, undefined, { 'x-xerp-deployment-id': 'spoofed-header-9999' });
  assert.notEqual(p1.deploymentId, 'spoofed-header-9999', 'server must ignore external x-xerp-deployment-id header');
  const tok1 = (await s1.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  const backup = await s1.ok('GET', '/api/backup', undefined, tok1);
  await s1.stop();

  // 整目录克隆到新路径：未确认迁移 -> 自动重识别新 deploymentId
  const cloneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-clone-auto-'));
  t.after(() => fs.rmSync(cloneDir, { recursive: true, force: true }));
  fs.cpSync(s1.dir, cloneDir, { recursive: true });
  const sClone = await startNode(t, SERVER, { dataDir: cloneDir });
  assert.notEqual(sClone.ping.deploymentId, p1.deploymentId, 'directory clone without confirmation must re-identify');
  await sClone.stop();

  // 整目录克隆 + 显式环境变量确认迁移 -> 保留原 deploymentId
  const migDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-clone-mig-'));
  t.after(() => fs.rmSync(migDir, { recursive: true, force: true }));
  fs.cpSync(s1.dir, migDir, { recursive: true });
  const sMig = await startNode(t, SERVER, { dataDir: migDir, env: { XERP_CONFIRM_DEPLOYMENT_MIGRATION: '1' } });
  assert.equal(sMig.ping.deploymentId, p1.deploymentId, 'confirmed migration keeps deploymentId');

  // POST /api/restore 缺 confirmDeploymentMigration 必须 400
  const sRst = await startNode(t, SERVER);
  const tokRst = (await sRst.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  const noConfirm = await sRst.req('POST', '/api/restore', { ...backup, migrateDeploymentIdentity: true }, tokRst);
  assert.equal(noConfirm.status, 400);
  await sRst.ok('POST', '/api/restore', { ...backup, migrateDeploymentIdentity: true, confirmDeploymentMigration: true }, tokRst);
  assert.equal((await sRst.ok('GET', '/api/ping')).deploymentId, p1.deploymentId);

  // Portal 模式下伪造头无效、子账套单独迁移拒 409、网关统一变更后身份一致
  const bPort = await freePort();
  const portal = await startNode(t, PORTAL, { extraArgs: ['--base-port', String(bPort)] });
  const pp1 = await portal.ok('GET', '/api/ping', undefined, undefined, { 'x-xerp-deployment-id': 'spoofed-portal-8888' });
  assert.notEqual(pp1.deploymentId, 'spoofed-portal-8888');
  const pAdm = (await portal.ok('POST', '/api/portal/login', { username: 'admin', password: 'admin123', company: 'default' })).token;
  const childDeny = await portal.req('POST', '/api/restore', { ...backup, migrateDeploymentIdentity: true, confirmDeploymentMigration: true }, pAdm);
  assert.equal(childDeny.status, 409);
  const noConfPortal = await portal.req('POST', '/api/portal/deployment-identity', { action: 'reidentify' }, pAdm);
  assert.equal(noConfPortal.status, 400);
  const reidRes = await portal.ok('POST', '/api/portal/deployment-identity', { action: 'reidentify', confirm: true }, pAdm);
  assert.notEqual(reidRes.deploymentId, pp1.deploymentId);
  const pp2 = await portal.ok('GET', '/api/ping');
  assert.equal(pp2.deploymentId, reidRes.deploymentId);
});

test('P2-I1: defaultWhFor 与 defaultStoreFor 从有效可写交集选取，避免首选仓与授权交集冲突', async t => {
  const s = await startNode(t, SERVER);
  const admTok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  const w1 = await s.ok('POST', '/api/warehouses', { name: '仓1' }, admTok);
  const w2 = await s.ok('POST', '/api/warehouses', { name: '仓2' }, admTok);
  const w3 = await s.ok('POST', '/api/warehouses', { name: '仓3' }, admTok);
  const role = await s.ok('POST', '/api/roles', { name: '仓管', perms: ['inventory', 'inv.view', 'inv.in', 'inv.out'] }, admTok);
  const u = await s.ok('POST', '/api/users', { username: 'u_def_w', name: '交集用户', roleId: role.id, password: 'UserPass123456' }, admTok);
  await s.ok('PUT', '/api/settings/wh-scopes', { users: { [u.id]: { mode: 'selected', whIds: [w1.id, w2.id], defaultWh: w1.id } } }, admTok);
  await s.ok('PUT', `/api/users/${u.id}`, { username: 'u_def_w', name: '交集用户', roleId: role.id, readWhIds: [w1.id, w3.id], writeWhIds: [w3.id, w2.id] }, admTok);
  const uTok = (await s.ok('POST', '/api/login', { username: 'u_def_w', password: 'UserPass123456' })).token;
  const data = await s.ok('GET', '/api/data', undefined, uTok);
  assert.equal(data.meta.defaultWh, w2.id, 'defaultWh must be effective writable intersection w2, not read-only w1 or out-of-scope w3');
});

test('P2-I9: 新退货持久化分摊快照；历史同日作废精度不足影响分摊时 fail-closed 返回 409', async t => {
  const oldServer = stageOldServerTree(t, '32a07fc');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-p2-i9-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const oldS = await startNode(t, oldServer, { dataDir });
  const tok = (await oldS.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await oldS.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'purchase', 'parties', 'finance'], docApprove: { in: false, out: false } }, tok);
  const sup = await oldS.ok('POST', '/api/suppliers', { name: '货代' }, tok);
  const p = await oldS.ok('POST', '/api/products', { sku: 'I9-AMB', name: '同日作废测试', unit: '件', cost: 10 }, tok);
  const batch = await oldS.ok('POST', '/api/purchase-batches', { name: '批1', date: '2026-12-10' }, tok);
  const po = await oldS.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-10', batchId: batch.id, items: [{ productId: p.id, qty: 3, price: 10 }] }, tok);
  await oldS.ok('POST', `/api/purchase-batches/${batch.id}/freight-legs`, { stage: '海运', settlementParty: 'supplier', currency: 'CNY', amount: 1.00, exchangeRate: 1, date: '2026-12-10' }, tok);
  await oldS.ok('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { fromLegs: true, method: 'qty' }, tok);
  await oldS.ok('POST', `/api/orders/purchase/${po.id}/approve`, {}, tok);
  await oldS.ok('POST', `/api/orders/purchase/${po.id}/receive`, { date: '2026-12-10', items: [{ productId: p.id, qty: 3 }] }, tok);

  const rVoidBody = { partyId: sup.id, srcId: po.id, date: '2026-12-15', idempotencyKey: 'i9-void-1234', freightRefundMode: 'supplier_leg', items: [{ productId: p.id, srcLine: 0, qty: 1, price: 10 }] };
  const r2Body = { partyId: sup.id, srcId: po.id, date: '2026-12-15', idempotencyKey: 'i9-r2-1234', freightRefundMode: 'supplier_leg', items: [{ productId: p.id, srcLine: 0, qty: 1, price: 10 }] };
  const rVoid = await oldS.ok('POST', '/api/orders/purchaseReturn', rVoidBody, tok);
  await oldS.ok('POST', '/api/orders/purchaseReturn', r2Body, tok);
  await oldS.stop();

  // 人为构造粗粒度同日作废（无 ISO 时刻，仅 date），验证新代码 fail-closed 返回 409
  {
    const dbTmp = new DatabaseSync(path.join(dataDir, 'erp.db'));
    const row = dbTmp.prepare("SELECT data FROM docs WHERE col = 'purchaseReturns' AND id = ?").get(rVoid.id);
    const obj = JSON.parse(row.data);
    obj.status = '已作废';
    obj.voidedAt = obj.createdAt; // 同日仅 YYYY-MM-DD 精度
    dbTmp.prepare("UPDATE docs SET data = ? WHERE col = 'purchaseReturns' AND id = ?").run(JSON.stringify(obj), rVoid.id);
    dbTmp.close();
  }

  const newS = await startNode(t, SERVER, { dataDir });
  const newTok = (await newS.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  const r2Ambig = await newS.req('POST', '/api/orders/purchaseReturn', r2Body, newTok);
  assert.equal(r2Ambig.status, 409, 'same-day coarse void precision affecting cent split must fail closed');

  // 新建退货必须持久化 freightAllocSnapshot
  const rNew = await newS.ok('POST', '/api/orders/purchaseReturn', {
    partyId: sup.id, srcId: po.id, date: '2026-12-16', idempotencyKey: 'i9-new-snap-1234', freightRefundMode: 'supplier_leg',
    items: [{ productId: p.id, srcLine: 0, qty: 1, price: 10 }],
  }, newTok);
  assert.ok(rNew.items[0].freightAllocSnapshot, 'new purchaseReturn must persist freightAllocSnapshot');
});

test('P2-I10: 跨仓 AVG 零数量非零货值残差（A入1×10, B入1×30, A出1×20 -> A量0余-10）单列并对平 KPI', async t => {
  const s = await startNode(t, SERVER);
  const tok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'reports'], costMethod: 'avg', docApprove: { in: false, out: false } }, tok);
  const whA = await s.ok('POST', '/api/warehouses', { name: '仓A' }, tok);
  const whB = await s.ok('POST', '/api/warehouses', { name: '仓B' }, tok);
  const p = await s.ok('POST', '/api/products', { sku: 'AVG-RES', name: '跨仓均价品', category: '五金', unit: '个', cost: 0 }, tok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: whA.id, date: '2026-12-10', items: [{ productId: p.id, qty: 1, price: 10 }] }, tok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: whB.id, date: '2026-12-11', items: [{ productId: p.id, qty: 1, price: 30 }] }, tok);
  await s.ok('POST', '/api/stockdocs', { dir: 'out', type: '其他出库', wh: whA.id, date: '2026-12-12', items: [{ productId: p.id, qty: 1 }] }, tok);

  const ovA = await s.ok('GET', `/api/reports/inventory-overview?from=2026-12-01&to=2026-12-31&wh=${whA.id}`, undefined, tok);
  assert.equal(ovA.byTopCategory.length, 0);
  assert.equal(ovA.negativeByTopCategory.length, 0);
  assert.equal(ovA.zeroQtyResidualByTopCategory.length, 1);
  assert.equal(ovA.zeroQtyResidualByTopCategory[0].topCat, '五金');
  assert.equal(ovA.zeroQtyResidualByTopCategory[0].endA, -10);
  assert.equal(ovA.kpis.endingStock.zeroQtyResidualValue, -10);
  assert.equal(ovA.kpis.endingStock.endingValue, -10);
  assert.equal(ovA.alerts.zeroQtyValueResiduals.length, 1);
  assert.equal(ovA.categoryValueReconciliation.matchesKpi, true);
  assert.equal(
    ovA.categoryValueReconciliation.positiveEndValue + ovA.categoryValueReconciliation.negativeEndValue + ovA.categoryValueReconciliation.zeroQtyResidualValue,
    ovA.kpis.endingStock.endingValue
  );
});
