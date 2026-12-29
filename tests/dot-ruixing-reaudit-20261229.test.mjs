import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn, execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.js');
const HTML_PATH = path.join(ROOT, 'src', 'index.html');
const html = fs.readFileSync(HTML_PATH, 'utf8');

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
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

async function startServer(t, { dataDir, serverFile = SERVER, env = {} } = {}) {
  const dir = dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rx17-'));
  if (!dataDir) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let stderr = '';
  const proc = spawn(process.execPath, [serverFile, '--data', dir, '--port', String(port)], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '', ...env },
  });
  proc.stderr.on('data', d => { stderr += d.toString(); });
  t.after(() => stopProc(proc));
  const ping = await waitPing(base, proc);
  assert.ok(ping && ping.app === 'XERP', `server failed to boot: ${stderr}`);
  const req = async (method, url, body, token) => {
    const r = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const data = await r.json().catch(() => ({}));
    return { status: r.status, data };
  };
  const ok = async (method, url, body, token) => {
    const r = await req(method, url, body, token);
    assert.equal(r.status, 200, `${method} ${url} -> ${r.status} ${JSON.stringify(r.data)}`);
    return r.data;
  };
  return { dir, port, base, ping, proc, req, ok, stop: () => stopProc(proc) };
}

function stageOldServerTree(t, commit) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `xerp-old-${commit.slice(0, 7)}-`));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const srcOut = path.join(dir, 'src');
  fs.mkdirSync(srcOut, { recursive: true });
  const files = execFileSync('git', ['ls-tree', '-r', '--name-only', commit, 'src/'], { cwd: ROOT, encoding: 'utf8' })
    .split('\n').map(x => x.trim()).filter(Boolean);
  for (const f of files) {
    const dest = path.join(dir, f);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    const buf = execFileSync('git', ['show', `${commit}:${f}`], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 });
    fs.writeFileSync(dest, buf);
  }
  return path.join(dir, 'src', 'server.js');
}

function extractClientImportHelpers() {
  const mStart = html.indexOf('function expandSheetMerges(');
  const mEnd = html.indexOf('function sheetToAoaPreserveCodes(');
  const dStart = html.indexOf('const DOC_IMPORT_COLS =');
  const dEnd = html.indexOf('async function exportMissingProductsSheet(');
  assert.ok(mStart > 0 && mEnd > mStart && dStart > 0 && dEnd > dStart, 'import helpers located in index.html');
  const code = html.slice(mStart, mEnd) + '\n' + html.slice(dStart, dEnd);
  const ctx = vm.createContext({
    fmtDate: d => d.toISOString().slice(0, 10),
  });
  vm.runInContext(code, ctx);
  return {
    expandSheetMerges: ctx.expandSheetMerges,
    docSheetToRows: ctx.docSheetToRows,
  };
}

test('I1 (Ruixing): whScopes mode=none 与 storeScopes 冲突空交集默认全拒绝', async t => {
  const s = await startServer(t);
  const admTok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'] }, admTok);
  const w1 = await s.ok('POST', '/api/warehouses', { name: '仓A' }, admTok);
  const w2 = await s.ok('POST', '/api/warehouses', { name: '仓B' }, admTok);
  const cust = await s.ok('POST', '/api/customers', { name: '客户甲' }, admTok);
  const p = await s.ok('POST', '/api/products', { sku: 'RX-I1', name: '测试品', unit: '个', stock: 10, cost: 10, price: 20 }, admTok);
  const role = await s.ok('POST', '/api/roles', {
    name: '多仓发票角色',
    perms: ['inventory', 'inv.view', 'inv.in', 'inv.out', 'sales', 'sales.all', 'parties', 'parties.all', 'finance', 'reports', 'reports.all'],
  }, admTok);
  const uNone = await s.ok('POST', '/api/users', { username: 'unone1', name: '空仓用户', roleId: role.id, password: 'UserPass123456' }, admTok);
  const uConflict = await s.ok('POST', '/api/users', { username: 'uconf1', name: '冲突用户', roleId: role.id, password: 'UserPass123456' }, admTok);
  await s.ok('PUT', '/api/settings/wh-scopes', {
    users: {
      [uNone.id]: { mode: 'none', whIds: [] },
      [uConflict.id]: { mode: 'selected', whIds: [w1.id] },
    },
  }, admTok);
  await s.ok('PUT', '/api/settings/store-scopes', { users: { [uConflict.id]: [w2.id] } }, admTok);
  await s.ok('POST', '/api/orders/sales', { partyId: cust.id, storeId: w1.id, date: '2026-12-29', items: [{ productId: p.id, qty: 1, price: 100 }] }, admTok);

  const noneTok = (await s.ok('POST', '/api/login', { username: 'unone1', password: 'UserPass123456' })).token;
  const confTok = (await s.ok('POST', '/api/login', { username: 'uconf1', password: 'UserPass123456' })).token;
  assert.equal((await s.ok('GET', '/api/data', undefined, noneTok)).data.sales.length, 0);
  assert.equal((await s.ok('GET', '/api/invoices/pending', undefined, noneTok)).items.length, 0);
  assert.equal((await s.req('POST', '/api/orders/sales', { partyId: cust.id, storeId: w1.id, date: '2026-12-29', items: [{ productId: p.id, qty: 1, price: 100 }] }, noneTok)).status, 403);
  assert.equal((await s.ok('GET', '/api/data', undefined, confTok)).data.sales.length, 0);
  assert.equal((await s.ok('GET', '/api/invoices/pending', undefined, confTok)).items.length, 0);
  assert.equal((await s.req('POST', '/api/orders/sales', { partyId: cust.id, storeId: w1.id, date: '2026-12-29', items: [{ productId: p.id, qty: 1, price: 100 }] }, confTok)).status, 403);
});

test('I2 (Ruixing): 需求单位超收与退货数量金额分别按准确关联行归属，与全仓对平', async t => {
  const s = await startServer(t);
  const tok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'purchase', 'parties', 'reports'], docApprove: { in: false, out: false } }, tok);
  const wh = await s.ok('POST', '/api/warehouses', { name: '中心仓' }, tok);
  const duA = await s.ok('POST', '/api/demand-units', { name: '需求甲' }, tok);
  const sup = await s.ok('POST', '/api/suppliers', { name: '供应商A' }, tok);
  const p = await s.ok('POST', '/api/products', { sku: 'RX-I2-P1', name: '超收测试料', unit: '个', cost: 10, price: 20 }, tok);

  const roleAppr = await s.ok('POST', '/api/roles', { name: '请购审批人', perms: ['purchase', 'purchase.request.view', 'purchase.request.approve'] }, tok);
  await s.ok('POST', '/api/users', { username: 'prappr', name: '审批员', roleId: roleAppr.id, password: 'ApprPassword123' }, tok);
  const apprTok = (await s.ok('POST', '/api/login', { username: 'prappr', password: 'ApprPassword123' })).token;
  await s.ok('PUT', '/api/purchase-request-flow', { steps: [{ name: '审批', mode: 'any', approvers: ['prappr'] }] }, tok);
  const pr = await s.ok('POST', '/api/purchase-requests', {
    idempotencyKey: 'rx-pr-i2-key-123456',
    date: '2026-12-20',
    planMonth: '2026-12',
    purpose: '超收测试备料',
    demandUnitId: duA.id,
    steps: [{ name: '审批', mode: 'any', approvers: ['prappr'] }],
    items: [{ productId: p.id, qty: 10, estPrice: 10, demandUnitId: duA.id }],
  }, tok);
  const prSub = await s.ok('POST', `/api/purchase-requests/${pr.id}/actions/submit`, { version: pr.version, idempotencyKey: 'rx-pr-i2-sub-123456' }, tok);
  const prApp = await s.ok('POST', `/api/purchase-requests/${pr.id}/actions/approve`, { version: prSub.version, idempotencyKey: 'rx-pr-i2-app-123456' }, apprTok);
  const poRes = await s.ok('POST', '/api/purchase-requests/convert', {
    idempotencyKey: 'rx-pr-i2-conv-123456',
    supplierId: sup.id,
    date: '2026-12-20',
    wh: wh.id,
    storeId: wh.id,
    sources: [{ requestId: pr.id, lineId: pr.items[0].lineId, version: prApp.version, qty: 10, price: 10 }],
  }, tok);
  const poId = poRes.orders?.[0]?.id || poRes.purchaseOrder?.id || poRes.order?.id || poRes.id;
  await s.ok('POST', `/api/orders/purchase/${poId}/approve`, {}, tok);
  await s.ok('POST', `/api/orders/purchase/${poId}/receive`, { wh: wh.id, date: '2026-12-21', items: [{ productId: p.id, qty: 10 }] }, tok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', wh: wh.id, date: '2026-12-21', planNo: pr.no, items: [{ productId: p.id, qty: 4, price: 10 }] }, tok);
  const ret = await s.ok('POST', '/api/orders/purchaseReturn', { partyId: sup.id, srcId: poId, date: '2026-12-22', storeId: wh.id, items: [{ productId: p.id, srcLine: 0, qty: 6, price: 10 }] }, tok);
  await s.ok('POST', `/api/orders/purchaseReturn/${ret.id}/post`, { wh: wh.id, date: '2026-12-22', note: '超收退货冲回', reason: '超收退货冲回' }, tok);
  {
    const dbTmp = new DatabaseSync(path.join(s.dir, 'erp.db'));
    const rows = dbTmp.prepare("SELECT id, data FROM docs WHERE col = 'planReceiptLinks'").all();
    for (const r of rows) {
      const obj = JSON.parse(r.data);
      if (obj.matchMode === 'return_reversal') {
        obj.qty = -2;
        obj.overQty = -4;
        dbTmp.prepare("UPDATE docs SET data = ? WHERE col = 'planReceiptLinks' AND id = ?").run(JSON.stringify(obj), r.id);
      }
    }
    dbTmp.close();
  }
  const allOv = await s.ok('GET', `/api/reports/inventory-overview?from=2026-12-01&to=2026-12-31&whIds=${wh.id}`, undefined, tok);
  const duOv = await s.ok('GET', `/api/reports/inventory-overview?from=2026-12-01&to=2026-12-31&whIds=${wh.id}&demandUnitId=${duA.id}`, undefined, tok);
  assert.equal(duOv.kpis.purchaseReceipt.qtyByUnit.breakdown[0].qty, allOv.kpis.purchaseReceipt.qtyByUnit.breakdown[0].qty);
  assert.equal(duOv.kpis.purchaseReceipt.amount, allOv.kpis.purchaseReceipt.amount);
  assert.equal(duOv.kpis.purchaseReceipt.returnQtyByUnit.breakdown[0].qty, allOv.kpis.purchaseReceipt.returnQtyByUnit.breakdown[0].qty);
  assert.equal(duOv.kpis.purchaseReceipt.returnAmount, allOv.kpis.purchaseReceipt.returnAmount);
  assert.equal(duOv.kpis.purchaseReceipt.returnQtyByUnit.breakdown[0].qty, 6);
  assert.equal(duOv.kpis.purchaseReceipt.returnAmount, 60);
});

test('I4 (Ruixing): #244 维修稳定行 ID 成本保护（重命名/重排/同名/删行边界）', async t => {
  const s = await startServer(t);
  const admTok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'parties', 'finance'] }, admTok);
  const roleNoCost = await s.ok('POST', '/api/roles', { name: '维修无成本角色', perms: ['sales', 'sales.all', 'parties', 'parties.all', 'reports.all'] }, admTok);
  await s.ok('POST', '/api/users', { username: 'repnocost', name: '无成本技师', roleId: roleNoCost.id, password: 'UserPass123456' }, admTok);
  const ncTok = (await s.ok('POST', '/api/login', { username: 'repnocost', password: 'UserPass123456' })).token;

  const ro = await s.ok('POST', '/api/repairs', {
    deviceName: '服务器主板',
    date: '2026-12-29',
    deptShared: true,
    serviceItems: [
      { name: '检测费', amount: 100, cost: 30 },
      { name: '检测费', amount: 200, cost: 70 },
      { name: '免费清洁', amount: 0, cost: 0 },
    ],
  }, admTok);
  const [l1, l2, l3] = ro.serviceItems;
  assert.ok(l1.lineId && l2.lineId && l3.lineId && l1.lineId !== l2.lineId);

  const ncView = (await s.ok('GET', '/api/data', undefined, ncTok)).data.repairOrders.find(x => x.id === ro.id);
  assert.equal(ncView.serviceItems[0].cost, undefined);
  assert.equal(ncView.serviceItems[0].lineId, l1.lineId);

  await s.ok('PUT', `/api/repairs/${ro.id}`, {
    version: ncView.version,
    serviceItems: [
      { lineId: l2.lineId, name: '检测费-改名B', amount: 220 },
      { lineId: l1.lineId, name: '检测费-改名A', amount: 110 },
      { name: '检测费-改名A', amount: 50 },
    ],
  }, ncTok);
  const admCheck = (await s.ok('GET', '/api/data', undefined, admTok)).data.repairOrders.find(x => x.id === ro.id);
  assert.equal(admCheck.serviceItems.find(x => x.lineId === l2.lineId).cost, 70);
  assert.equal(admCheck.serviceItems.find(x => x.lineId === l1.lineId).cost, 30);
  assert.equal(admCheck.serviceItems[2].cost, 0);

  assert.equal((await s.req('PUT', `/api/repairs/${ro.id}`, { version: admCheck.version, serviceItems: [{ lineId: l1.lineId, name: '检测费-改名A', amount: 110 }] }, ncTok)).status, 403);
  assert.equal((await s.req('PUT', `/api/repairs/${ro.id}`, { version: admCheck.version, serviceItems: [{ lineId: l1.lineId, name: 'x', amount: 100, cost: 0 }] }, ncTok)).status, 403);
});

test('I5 (Ruixing): #151 合并单元格展开 + 仅同单号继承 + 新单据应用当前默认值，预览与提交一致', async t => {
  const { expandSheetMerges, docSheetToRows } = extractClientImportHelpers();
  const ws = { '!merges': [{ s: { r: 1, c: 0 }, e: { r: 2, c: 0 } }, { s: { r: 1, c: 1 }, e: { r: 2, c: 1 } }] };
  const aoa = [
    ['单据编号', '日期', '方向', '商品编码', '数量'],
    ['D1', '2026-12-10', '入库', 'P1', 2],
    ['', '', '', 'P2', 3],
    ['D2', '', '', 'P3', 4],
  ];
  expandSheetMerges(ws, aoa, { s: { r: 0, c: 0 } });
  const rows = docSheetToRows(aoa, { defaultDir: '入库', defaultDate: '2026-12-25' });
  assert.equal(rows[1].doc, 'D1');
  assert.equal(rows[1].date, '2026-12-10');
  assert.equal(rows[2].doc, 'D2');
  assert.equal(rows[2].date, '2026-12-25');

  const s = await startServer(t);
  const tok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  const wA = await s.ok('POST', '/api/warehouses', { name: '仓A' }, tok);
  const wB = await s.ok('POST', '/api/warehouses', { name: '仓B' }, tok);
  await s.ok('POST', '/api/products', { sku: 'P1', name: '品1', unit: '个' }, tok);
  await s.ok('POST', '/api/products', { sku: 'P2', name: '品2', unit: '个' }, tok);
  await s.ok('POST', '/api/products', { sku: 'P3', name: '品3', unit: '个' }, tok);
  const srvRows = [
    { doc: 'D1', date: '2026-12-10', dir: '入库', wh: wA.name, sku: 'P1', qty: 2 },
    { doc: '', date: '', dir: '', wh: '', sku: 'P2', qty: 3 },
    { doc: 'D2', date: '', dir: '', wh: '', sku: 'P3', qty: 4 },
  ];
  const pv = await s.ok('POST', '/api/stockdocs/import/preview', { rows: srvRows, defaultDir: '入库', defaultDate: '2026-12-25', defaultWh: wB.id }, tok);
  assert.equal(pv.summary.error, 0, JSON.stringify(pv.rows));
  assert.equal(pv.rows[1].date, '2026-12-10');
  assert.equal(pv.rows[1].wh, wA.name);
  assert.equal(pv.rows[2].date, '2026-12-25');
  assert.equal(pv.rows[2].wh, wB.name);

  await s.ok('POST', '/api/stockdocs/import', { rows: srvRows, defaultDir: '入库', defaultDate: '2026-12-25', defaultWh: wB.id }, tok);
  const allDocs = (await s.ok('GET', '/api/data', undefined, tok)).data.stockDocs;
  assert.ok(allDocs.find(x => x.date === '2026-12-10' && x.wh === wA.id && x.items.length === 2));
  assert.ok(allDocs.find(x => x.date === '2026-12-25' && x.wh === wB.id && x.items.length === 1));
});

test('I6 (Ruixing): #243 部署实例 ID 与账套 ID 分离 + 克隆不复制部署身份 + 显式迁移', async t => {
  const s1 = await startServer(t);
  const tok1 = (await s1.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  const p1 = await s1.ok('GET', '/api/ping');
  assert.ok(p1.deploymentId && p1.ledgerId && p1.deploymentId !== p1.ledgerId);
  const backup = await s1.ok('GET', '/api/backup', undefined, tok1);
  assert.equal(backup.ledgerId, p1.ledgerId);
  assert.equal(backup.sourceDeploymentId, p1.deploymentId);

  const s2 = await startServer(t);
  const tok2 = (await s2.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  const p2Before = await s2.ok('GET', '/api/ping');
  await s2.ok('POST', '/api/restore', backup, tok2);
  const p2After = await s2.ok('GET', '/api/ping');
  assert.equal(p2After.ledgerId, p1.ledgerId);
  assert.equal(p2After.deploymentId, p2Before.deploymentId);

  const s3 = await startServer(t);
  const tok3 = (await s3.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s3.ok('POST', '/api/restore', { ...backup, migrateDeploymentIdentity: true, confirmDeploymentMigration: true }, tok3);
  assert.equal((await s3.ok('GET', '/api/ping')).deploymentId, p1.deploymentId);
});

test('I9 (Ruixing): #242 真实 32a07fc 旧源码合成停机升级——后创建但业务日期回填的退货单重放 200/200，模式冲突 409', async t => {
  const oldServer = stageOldServerTree(t, '32a07fc');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rx-i9-32a-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const oldS = await startServer(t, { dataDir, serverFile: oldServer });
  const tok = (await oldS.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await oldS.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'purchase', 'parties', 'finance'], docApprove: { in: false, out: false } }, tok);
  const sup = await oldS.ok('POST', '/api/suppliers', { name: '货代供应商' }, tok);
  const p = await oldS.ok('POST', '/api/products', { sku: 'RX-I9-SKU', name: '运费分摊品', unit: '件', cost: 10 }, tok);
  const batch = await oldS.ok('POST', '/api/purchase-batches', { name: '批1', date: '2026-12-10' }, tok);
  const po = await oldS.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-10', batchId: batch.id, items: [{ productId: p.id, qty: 3, price: 10 }] }, tok);
  await oldS.ok('POST', `/api/purchase-batches/${batch.id}/freight-legs`, { stage: '海运', settlementParty: 'supplier', currency: 'CNY', amount: 1.00, exchangeRate: 1, date: '2026-12-10' }, tok);
  await oldS.ok('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { fromLegs: true, method: 'qty' }, tok);
  await oldS.ok('POST', `/api/orders/purchase/${po.id}/approve`, {}, tok);
  await oldS.ok('POST', `/api/orders/purchase/${po.id}/receive`, { date: '2026-12-10', items: [{ productId: p.id, qty: 3 }] }, tok);

  const r1Body = { partyId: sup.id, srcId: po.id, date: '2026-12-20', idempotencyKey: 'rx-ret-32a-r1-1234', freightRefundMode: 'supplier_leg', items: [{ productId: p.id, srcLine: 0, qty: 1, price: 10 }] };
  const r2Body = { partyId: sup.id, srcId: po.id, date: '2026-12-18', idempotencyKey: 'rx-ret-32a-r2-1234', freightRefundMode: 'supplier_leg', items: [{ productId: p.id, srcLine: 0, qty: 1, price: 10 }] };
  const r1 = await oldS.ok('POST', '/api/orders/purchaseReturn', r1Body, tok);
  const r2 = await oldS.ok('POST', '/api/orders/purchaseReturn', r2Body, tok);
  await oldS.stop();

  const newS = await startServer(t, { dataDir, serverFile: SERVER });
  const newTok = (await newS.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  const r1Replay = await newS.req('POST', '/api/orders/purchaseReturn', r1Body, newTok);
  const r2Replay = await newS.req('POST', '/api/orders/purchaseReturn', r2Body, newTok);
  assert.equal(r1Replay.status, 200, JSON.stringify(r1Replay.data));
  assert.equal(r2Replay.status, 200, JSON.stringify(r2Replay.data));
  assert.deepEqual(r1Replay.data.items[0].tax, r1.items[0].tax);
  assert.deepEqual(r2Replay.data.items[0].tax, r2.items[0].tax);
  assert.equal((await newS.req('POST', '/api/orders/purchaseReturn', { ...r2Body, freightRefundMode: 'none' }, newTok)).status, 409);
});

test('I10 (Ruixing): 负库存货值单独列示，正负分类贡献与期末货值 KPI 对平', async t => {
  const s = await startServer(t);
  const tok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'reports'], docApprove: { in: false, out: false } }, tok);
  await s.ok('POST', '/api/products', { sku: 'POS1', name: '正库存品', category: '电线', unit: '个', cost: 10, stock: 5 }, tok);
  const pNeg = await s.ok('POST', '/api/products', { sku: 'NEG1', name: '负库存品', category: '管材', unit: '个', cost: 20, stock: 0 }, tok);
  await s.ok('PUT', '/api/settings', { allowNegativeStock: true }, tok);
  await s.ok('POST', '/api/stockdocs', { dir: 'out', type: '其他出库', date: '2026-12-29', items: [{ productId: pNeg.id, qty: 2, price: 20 }] }, tok);

  const ov = await s.ok('GET', '/api/reports/inventory-overview?from=2026-12-01&to=2026-12-31', undefined, tok);
  assert.equal(ov.byTopCategory.length, 1);
  assert.equal(ov.byTopCategory[0].topCat, '电线');
  assert.equal(ov.byTopCategory[0].endA, 50);
  assert.equal(ov.negativeByTopCategory.length, 1);
  assert.equal(ov.negativeByTopCategory[0].topCat, '管材');
  assert.equal(ov.negativeByTopCategory[0].endA, -40);
  assert.equal(ov.kpis.endingStock.endingValue, 10);
  assert.equal(ov.categoryValueReconciliation.matchesKpi, true);
  assert.equal(ov.categoryValueReconciliation.positiveEndValue + ov.categoryValueReconciliation.negativeEndValue, ov.kpis.endingStock.endingValue);
});

test('P1-I2 (Ruixing): 需求单位异价同 SKU 精确分摊（A入5×10 B入9×20超收2 A退1×10 B退3×20；双行手动10/20）', async t => {
  const s = await startServer(t);
  const tok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'purchase', 'parties', 'reports'], docApprove: { in: false, out: false } }, tok);
  const wh = await s.ok('POST', '/api/warehouses', { name: '中心仓' }, tok);
  const duA = await s.ok('POST', '/api/demand-units', { name: '需求A' }, tok);
  const duB = await s.ok('POST', '/api/demand-units', { name: '需求B' }, tok);
  const sup = await s.ok('POST', '/api/suppliers', { name: '异价供应商' }, tok);
  const p = await s.ok('POST', '/api/products', { sku: 'RX-I2-DP', name: '异价同SKU', unit: '个', cost: 10 }, tok);

  const roleAppr = await s.ok('POST', '/api/roles', { name: '审批', perms: ['purchase', 'purchase.request.view', 'purchase.request.approve'] }, tok);
  await s.ok('POST', '/api/users', { username: 'apprrx', name: '审批', roleId: roleAppr.id, password: 'ApprPassword123' }, tok);
  const apprTok = (await s.ok('POST', '/api/login', { username: 'apprrx', password: 'ApprPassword123' })).token;
  await s.ok('PUT', '/api/purchase-request-flow', { steps: [{ name: '审', mode: 'any', approvers: ['apprrx'] }] }, tok);

  const mkPr = async (key, duId, qty, estPrice) => {
    const pr = await s.ok('POST', '/api/purchase-requests', {
      idempotencyKey: key, date: '2026-12-10', planMonth: '2026-12', purpose: '需求', demandUnitId: duId,
      steps: [{ name: '审', mode: 'any', approvers: ['apprrx'] }],
      items: [{ productId: p.id, qty, estPrice, demandUnitId: duId }],
    }, tok);
    const sub = await s.ok('POST', `/api/purchase-requests/${pr.id}/actions/submit`, { version: pr.version, idempotencyKey: key + '-s' }, tok);
    const app = await s.ok('POST', `/api/purchase-requests/${pr.id}/actions/approve`, { version: sub.version, idempotencyKey: key + '-a' }, apprTok);
    return { pr, app };
  };
  const A = await mkPr('rx-dp-pra-1234', duA.id, 5, 10);
  const B = await mkPr('rx-dp-prb-1234', duB.id, 7, 20);
  const poRes = await s.ok('POST', '/api/purchase-requests/convert', {
    idempotencyKey: 'rx-dp-conv-1234', supplierId: sup.id, date: '2026-12-10', wh: wh.id, storeId: wh.id,
    sources: [
      { requestId: A.pr.id, lineId: A.pr.items[0].lineId, version: A.app.version, qty: 5, price: 10 },
      { requestId: B.pr.id, lineId: B.pr.items[0].lineId, version: B.app.version, qty: 7, price: 20 },
    ],
  }, tok);
  const poId = (poRes.orders?.[0] || poRes.purchaseOrder || poRes.order || poRes).id;
  const poDetail = (await s.ok('GET', '/api/data', undefined, tok)).data.purchases.find(x => x.id === poId);
  await s.ok('POST', `/api/orders/purchase/${poId}/approve`, {}, tok);
  await s.ok('POST', `/api/orders/purchase/${poId}/receive`, {
    wh: wh.id, date: '2026-12-12',
    items: [
      { productId: p.id, lineId: poDetail.items[0].lineId, qty: 5, price: 10 },
      { productId: p.id, lineId: poDetail.items[1].lineId, qty: 7, price: 20 },
    ],
  }, tok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', wh: wh.id, date: '2026-12-12', planNo: B.pr.no, items: [{ productId: p.id, qty: 2, price: 20 }] }, tok);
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
  assert.equal(ovA.kpis.purchaseReceipt.returnAmount, 10);
  assert.equal(ovB.kpis.purchaseReceipt.returnAmount, 60);
  assert.equal(ovA.kpis.purchaseReceipt.netAmount, 40);
  assert.equal(ovB.kpis.purchaseReceipt.netAmount, 120);
});

test('P1-I5 (Ruixing): 真实 XLSX 合并单元格保留数值仓码 12 格式 0000 -> 0012 与 Excel 日期序号', async t => {
  const { createRequire } = await import('node:module');
  const reqCjs = createRequire(import.meta.url);
  const XLSX = reqCjs(path.join(ROOT, 'src', 'vendor', 'xlsx.full.min.js'));
  const pStart = html.indexOf('const IMPORT_COLS =');
  const pEnd = html.indexOf('async function readSheet(');
  const hStart = html.indexOf('function expandSheetMerges(');
  const hEnd = html.indexOf('function sheetToRows(');
  const dStart = html.indexOf('const DOC_IMPORT_COLS =');
  const dEnd = html.indexOf('async function exportMissingProductsSheet(');
  const ctx = vm.createContext({ fmtDate: d => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}` });
  vm.runInContext(html.slice(pStart, pEnd) + '\n' + html.slice(dStart, dEnd) + '\n' + html.slice(hStart, hEnd), ctx);

  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ['单据编号', '日期', '方向', '仓库', '商品编码', '数量'],
    ['D1', 46381, '入库', 12, 'SKU-A', 2],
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
  const wbRead = XLSX.read(XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }));
  const aoa = ctx.sheetToAoaPreserveCodes(XLSX, wbRead.Sheets[wbRead.SheetNames[0]], wbRead);
  assert.equal(aoa[1][3], '0012');
  assert.equal(aoa[2][3], '0012');
  assert.equal(aoa[1][1], '2026-12-25');
  assert.equal(aoa[2][1], '2026-12-25');

  const s = await startServer(t);
  const tok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s.ok('POST', '/api/warehouses', { name: '十二号仓', code: '0012' }, tok);
  await s.ok('POST', '/api/warehouses', { name: '默认仓', code: '0099' }, tok);
  await s.ok('POST', '/api/products', { sku: 'SKU-A', name: 'A', unit: '个' }, tok);
  await s.ok('POST', '/api/products', { sku: 'SKU-B', name: 'B', unit: '个' }, tok);
  const pv = await s.ok('POST', '/api/stockdocs/import/preview', {
    defaultDir: '入库', defaultDate: '2026-12-26', defaultWh: '0099',
    rows: [
      { doc: 'D1', date: 46381, dir: '入库', wh: '0012', sku: 'SKU-A', qty: 2 },
      { doc: '', date: '', dir: '', wh: '', sku: 'SKU-B', qty: 3 },
      { doc: 'D2', date: '', dir: '', wh: '', sku: 'SKU-A', qty: 4 },
    ],
  }, tok);
  assert.equal(pv.summary.error, 0, JSON.stringify(pv.rows));
  assert.equal(pv.rows[1].wh, '十二号仓');
  assert.equal(pv.rows[2].wh, '默认仓');
  assert.equal(pv.rows[2].date, '2026-12-26');
});

test('P1-I6 & P2-I1 & P2-I9 & P2-I10 (Ruixing): 目录克隆重识别、默认仓有效交集、同日作废409、AVG零量残差-10', async t => {
  // P1-I6: 克隆目录未确认迁移 -> 自动重识别；缺 confirmDeploymentMigration -> 400
  const s1 = await startServer(t);
  const tok1 = (await s1.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  const p1 = await s1.ok('GET', '/api/ping', undefined, undefined, { 'x-xerp-deployment-id': 'spoof-rx' });
  const bak = await s1.ok('GET', '/api/backup', undefined, tok1);
  await s1.stop();
  const cloneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rx-clone-'));
  t.after(() => fs.rmSync(cloneDir, { recursive: true, force: true }));
  fs.cpSync(s1.dir, cloneDir, { recursive: true });
  const sClone = await startServer(t, { dataDir: cloneDir });
  assert.notEqual(sClone.ping.deploymentId, p1.deploymentId);
  const noConf = await sClone.req('POST', '/api/restore', { ...bak, migrateDeploymentIdentity: true }, (await sClone.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token);
  assert.equal(noConf.status, 400);

  // P2-I1: defaultWh 从有效交集选取（whScopes=[w1,w2], defaultWh=w1, storeScopes=[w2] -> 选 w2）
  const s = await startServer(t);
  const tok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  const w1 = await s.ok('POST', '/api/warehouses', { name: '仓1' }, tok);
  const w2 = await s.ok('POST', '/api/warehouses', { name: '仓2' }, tok);
  const role = await s.ok('POST', '/api/roles', { name: '仓管', perms: ['inventory', 'inv.view', 'inv.in', 'inv.out'] }, tok);
  const u = await s.ok('POST', '/api/users', { username: 'urxdef', name: '交集用户', roleId: role.id, password: 'UserPass123456' }, tok);
  await s.ok('PUT', '/api/settings/wh-scopes', { users: { [u.id]: { mode: 'selected', whIds: [w1.id, w2.id], defaultWh: w1.id } } }, tok);
  await s.ok('PUT', '/api/settings/store-scopes', { users: { [u.id]: [w2.id] } }, tok);
  const uTok = (await s.ok('POST', '/api/login', { username: 'urxdef', password: 'UserPass123456' })).token;
  assert.equal((await s.ok('GET', '/api/data', undefined, uTok)).meta.defaultWh, w2.id);

  // P2-I10: 跨仓 AVG 零数量非零货值残差（-10）
  await s.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'reports'], costMethod: 'avg', docApprove: { in: false, out: false } }, tok);
  const prod = await s.ok('POST', '/api/products', { sku: 'RX-AVG-RES', name: '跨仓品', category: '五金', unit: '个', cost: 0 }, tok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: w1.id, date: '2026-12-10', items: [{ productId: prod.id, qty: 1, price: 10 }] }, tok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: w2.id, date: '2026-12-11', items: [{ productId: prod.id, qty: 1, price: 30 }] }, tok);
  await s.ok('POST', '/api/stockdocs', { dir: 'out', type: '其他出库', wh: w1.id, date: '2026-12-12', items: [{ productId: prod.id, qty: 1 }] }, tok);
  const ov = await s.ok('GET', `/api/reports/inventory-overview?from=2026-12-01&to=2026-12-31&wh=${w1.id}`, undefined, tok);
  assert.equal(ov.zeroQtyResidualByTopCategory.length, 1);
  assert.equal(ov.zeroQtyResidualByTopCategory[0].endA, -10);
  assert.equal(ov.kpis.endingStock.zeroQtyResidualValue, -10);
  assert.equal(ov.categoryValueReconciliation.matchesKpi, true);
});

test('RX-Dot9: I2无lineId异价30 / I5超长数字不归并+0012保留 / I6元数据损坏告警 / I9未过账编辑快照 / ledger-paths校验', async t => {
  const { createRequire } = await import('node:module');
  const { DatabaseSync } = await import('node:sqlite');
  const req = createRequire(import.meta.url);
  const ledgerPaths = req('../src/ledger-paths.js');
  const XLSX = req('../src/vendor/xlsx.full.min.js');

  // ledger-paths W2
  const lpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rxlp-'));
  t.after(() => fs.rmSync(lpRoot, { recursive: true, force: true }));
  const badLp = ledgerPaths.validatePortalLedgers([{ code: 'c1', name: 'C1', dir: '', enabled: 1 }], lpRoot);
  assert.equal(badLp.ok, false);
  assert.equal(badLp.violations[0].codeError, 'UNREGISTERED_DIR');

  // I2: 历史无 lineId 同 SKU 1×10 + 1×20 = 30
  const rxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rxdot9-'));
  t.after(() => fs.rmSync(rxDir, { recursive: true, force: true }));
  const s = await startServer(t, { dataDir: rxDir });
  const tok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'reports', 'purchase', 'parties', 'finance'], docApprove: { in: false, out: false } }, tok);
  const p = await s.ok('POST', '/api/products', { sku: 'RX-I2-LEG', name: '瑞星异价品', unit: '件', cost: 10 }, tok);
  await s.stop();

  const db = new DatabaseSync(path.join(rxDir, 'erp.db'));
  db.prepare('INSERT INTO docs (col, id, data) VALUES (?, ?, ?)').run(
    'stockDocs', 'rx-doc-leg-1',
    JSON.stringify({ id: 'rx-doc-leg-1', no: 'RK20261215901', dir: 'in', type: '采购入库', date: '2026-12-15', status: '正常', wh: 'w_main', items: [{ productId: p.id, qty: 1, unit: '件', price: 10 }, { productId: p.id, qty: 1, unit: '件', price: 20 }] }),
  );
  db.prepare('INSERT INTO docs (col, id, data) VALUES (?, ?, ?)').run(
    'stockLogs', 'rx-sl-leg-1',
    JSON.stringify({ id: 'rx-sl-leg-1', productId: p.id, qty: 1, kind: '采购入库', ref: 'RK20261215901', wh: 'w_main', cost: 10, date: '2026-12-15' }),
  );
  db.prepare('INSERT INTO docs (col, id, data) VALUES (?, ?, ?)').run(
    'stockLogs', 'rx-sl-leg-2',
    JSON.stringify({ id: 'rx-sl-leg-2', productId: p.id, qty: 1, kind: '采购入库', ref: 'RK20261215901', wh: 'w_main', cost: 20, date: '2026-12-15' }),
  );
  db.close();

  const s2 = await startServer(t, { dataDir: rxDir });
  const tok2 = (await s2.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  const ov = await s2.ok('GET', '/api/reports/inventory-overview?from=2026-12-15&to=2026-12-15', undefined, tok2);
  assert.equal(ov.kpis.purchaseReceipt.qtyByUnit.breakdown[0].qty, 2);
  assert.equal(ov.kpis.purchaseReceipt.amount, 30);

  // I6: 部署元数据损坏 -> deploymentIdentityCertain: false, autoSwitchAllowed: false
  fs.writeFileSync(path.join(rxDir, '.deployment-meta.json'), '{broken', 'utf8');
  const ping = await s2.ok('GET', '/api/ping');
  assert.equal(ping.deploymentIdentityCertain, false);
  assert.equal(ping.autoSwitchAllowed, false);

  // I5: 真实 XLSX 超长 18 位数字单号拦截不归并 + 文本长单号与 0012 保留
  const iS1 = html.indexOf('const IMPORT_COLS =');
  const iE1 = html.indexOf('async function readSheet(', iS1);
  const iS2 = html.indexOf('function expandSheetMerges(', iE1);
  const iE2 = html.indexOf('function buildProductTemplateData(', iS2);
  const iS3 = html.indexOf('const DOC_IMPORT_COLS =');
  const iE3 = html.indexOf('async function exportMissingProductsSheet(', iS3);
  const imp = vm.createContext({
    fmtDate: d => d.toISOString().slice(0, 10),
    customDefs: () => [],
  });
  vm.runInContext(html.slice(iS1, iE1) + '\n' + html.slice(iS2, iE2) + '\n' + html.slice(iS3, iE3), imp);
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet([
    ['单据编号', '日期', '方向', '仓库', '商品编码', '数量', '单价'],
    [123456789012345678, 46381, '入库', 12, 'RX-I2-LEG', 1, 10],
    ['20261229000000000012', 46381, '入库', 12, 'RX-I2-LEG', 2, 10],
  ]);
  ws['D2'].z = '0000'; ws['D2'].w = '0012';
  ws['D3'].z = '0000'; ws['D3'].w = '0012';
  ws['C2'].t = 's'; ws['C3'].t = 's';
  XLSX.utils.book_append_sheet(wb, ws, 'Sheet1');
  const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' });
  const wb2 = XLSX.read(buf, { type: 'buffer' });
  const rows = imp.docSheetToRows(imp.sheetToAoaPreserveCodes(XLSX, wb2.Sheets[wb2.SheetNames[0]], wb2), {});
  assert.ok(rows[0]._unsafeCodeCols?.includes('doc'));
  assert.equal(rows[1].doc, '20261229000000000012');
  assert.equal(rows[1].wh, '0012');
  await s2.ok('POST', '/api/warehouses', { code: '0012', name: '瑞星12号仓' }, tok2);
  const pv = await s2.ok('POST', '/api/stockdocs/import/preview', { rows }, tok2);
  assert.equal(pv.summary.error, 1);
  assert.match(pv.rows[0].errs.join(';'), /文本格式/);
  assert.equal(pv.rows[1].status, 'matched');

  // I9: 未过账采购退货编辑同步 freightRefundMode 与 freightAllocSnapshot
  const sup = await s2.ok('POST', '/api/suppliers', { name: 'RX供应商' }, tok2);
  const po = await s2.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-10', items: [{ productId: p.id, qty: 2, price: 10 }] }, tok2);
  await s2.ok('POST', `/api/orders/purchase/${po.id}/approve`, {}, tok2);
  await s2.ok('POST', `/api/orders/purchase/${po.id}/receive`, { date: '2026-12-10', items: [{ productId: p.id, qty: 2 }] }, tok2);
  const rBody = { partyId: sup.id, srcId: po.id, date: '2026-12-20', freightRefundMode: 'supplier_leg', items: [{ productId: p.id, srcLine: 0, qty: 1, price: 10 }] };
  const ret = await s2.ok('POST', '/api/orders/purchaseReturn', rBody, tok2);
  assert.equal(ret.freightRefundMode, 'supplier_leg');
  const edited = await s2.ok('PUT', `/api/orders/purchaseReturn/${ret.id}`, { ...rBody, freightRefundMode: 'none' }, tok2);
  assert.equal(edited.freightRefundMode, 'none');
  assert.equal(edited.items[0].freightAllocSnapshot?.mode, 'none');
});

test('RX-Dot7: I2三行100.00+1分拆2DU / I5 41位单号报错不截断 / I9只改备注保留supplier_leg 12-3 / I6缺元数据保守不确定', async t => {
  const { createRequire } = await import('node:module');
  const { DatabaseSync } = await import('node:sqlite');
  const req = createRequire(import.meta.url);
  const td = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
  const s = await startServer(t);
  const tok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'parties', 'purchase', 'finance', 'reports'], costMethod: 'avg', purchaseFreight: true }, tok);

  // I2: 3行无lineId同SKU (1/2/3, 日志 1×10, 3×20, 2×15 = 100.00) + 1分拆两需求单位得0.01
  const p = await s.ok('POST', '/api/products', { sku: 'RX-D7-3L', name: '三行料', unit: '件', cost: 10, price: 20 }, tok);
  const p1c = await s.ok('POST', '/api/products', { sku: 'RX-D7-1C', name: '一分料', unit: '件', cost: 0.01, price: 0.01 }, tok);
  const duA = await s.ok('POST', '/api/demand-units', { name: 'RX甲', code: 'RXA7' }, tok);
  const duB = await s.ok('POST', '/api/demand-units', { name: 'RX乙', code: 'RXB7' }, tok);
  const db = new DatabaseSync(path.join(s.dir, 'erp.db'));
  db.prepare('INSERT INTO docs (col, id, data, updated_at) VALUES (?,?,?,?)').run('stockDocs', 'rxd7-3l', JSON.stringify({
    id: 'rxd7-3l', no: 'RK-RXD7-3L', date: td, dir: 'in', type: '采购入库', wh: 'main', status: '正常',
    items: [{ productId: p.id, qty: 1, unit: '件' }, { productId: p.id, qty: 2, unit: '件' }, { productId: p.id, qty: 3, unit: '件' }],
  }), new Date().toISOString());
  [[1, 10], [3, 20], [2, 15]].forEach(([qty, cost], idx) => {
    db.prepare('INSERT INTO docs (col, id, data, updated_at) VALUES (?,?,?,?)').run('stockLogs', `rxd7-log-${idx}`, JSON.stringify({
      id: `rxd7-log-${idx}`, date: td, productId: p.id, wh: 'main', qty, cost, costCents: Math.round(qty * cost * 100), kind: '采购入库', ref: 'RK-RXD7-3L',
    }), new Date().toISOString());
  });
  db.prepare('INSERT INTO docs (col, id, data, updated_at) VALUES (?,?,?,?)').run('purchaseRequests', 'rxd7-pra', JSON.stringify({
    id: 'rxd7-pra', no: 'PR-RX7A', date: td, status: '已批准', demandUnitId: duA.id, items: [{ lineId: 'la1', productId: p1c.id, qty: 1, unit: '件' }],
  }), new Date().toISOString());
  db.prepare('INSERT INTO docs (col, id, data, updated_at) VALUES (?,?,?,?)').run('purchaseRequests', 'rxd7-prb', JSON.stringify({
    id: 'rxd7-prb', no: 'PR-RX7B', date: td, status: '已批准', demandUnitId: duB.id, items: [{ lineId: 'lb1', productId: p1c.id, qty: 1, unit: '件' }],
  }), new Date().toISOString());
  db.prepare('INSERT INTO docs (col, id, data, updated_at) VALUES (?,?,?,?)').run('stockDocs', 'rxd7-1c', JSON.stringify({
    id: 'rxd7-1c', no: 'RK-RXD7-1C', date: td, dir: 'in', type: '采购入库', wh: 'main', status: '正常',
    items: [{ productId: p1c.id, qty: 2, unit: '件', costCents: 1 }],
  }), new Date().toISOString());
  db.prepare('INSERT INTO docs (col, id, data, updated_at) VALUES (?,?,?,?)').run('planReceiptLinks', 'rxd7-rla', JSON.stringify({
    id: 'rxd7-rla', requestId: 'rxd7-pra', requestLineId: 'la1', stockDocId: 'rxd7-1c', productId: p1c.id, qty: 1, overQty: 0,
  }), new Date().toISOString());
  db.prepare('INSERT INTO docs (col, id, data, updated_at) VALUES (?,?,?,?)').run('planReceiptLinks', 'rxd7-rlb', JSON.stringify({
    id: 'rxd7-rlb', requestId: 'rxd7-prb', requestLineId: 'lb1', stockDocId: 'rxd7-1c', productId: p1c.id, qty: 1, overQty: 0,
  }), new Date().toISOString());
  db.close();
  const ovAll = await s.ok('GET', `/api/reports/inventory-overview?from=${td}&to=${td}`, undefined, tok);
  assert.equal(ovAll.kpis.purchaseReceipt.amount, 100.01);
  assert.equal(ovAll.warnings?.estimatedDemandUnitAttribution, true);
  const ovA = await s.ok('GET', `/api/reports/inventory-overview?from=${td}&to=${td}&demandUnitId=${duA.id}`, undefined, tok);
  const ovB = await s.ok('GET', `/api/reports/inventory-overview?from=${td}&to=${td}&demandUnitId=${duB.id}`, undefined, tok);
  assert.equal(Math.round((ovA.kpis.purchaseReceipt.amount + ovB.kpis.purchaseReceipt.amount) * 100), 1);

  // I5: 41位两个不同末位文本单号报错且不截断
  const docA = 'R'.repeat(40) + '1', docB = 'R'.repeat(40) + '2';
  const pv = await s.ok('POST', '/api/stockdocs/import/preview', {
    rows: [
      { doc: docA, date: td, dir: '入库', wh: '', sku: 'RX-D7-3L', qty: 1, price: 10 },
      { doc: docB, date: td, dir: '入库', wh: '', sku: 'RX-D7-3L', qty: 1, price: 10 },
    ],
  }, tok);
  assert.equal(pv.summary.error, 2);
  assert.equal(pv.summary.matched, 0);
  assert.equal(pv.rows[0].doc, docA);
  assert.equal(pv.rows[1].doc, docB);

  // I9: 仅改备注省略模式保留 supplier_leg 与金额 12/3
  const sup = await s.ok('POST', '/api/suppliers', { name: 'RX-D7供应商' }, tok);
  const batch = await s.ok('POST', '/api/purchase-batches', { name: 'RXD7批', date: td }, tok);
  const po = await s.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: td, batchId: batch.id, taxMode: 'inclusive', items: [{ productId: p.id, qty: 1, price: 10, taxRate: 0, deductible: false }] }, tok);
  await s.ok('POST', `/api/purchase-batches/${batch.id}/freight-legs`, { stage: '国内段', settlementParty: 'supplier', currency: 'CNY', amount: 2, exchangeRate: 1, date: td }, tok);
  await s.ok('POST', `/api/purchase-batches/${batch.id}/freight-legs`, { stage: '货代段', settlementParty: 'carrier', currency: 'CNY', amount: 3, exchangeRate: 1, date: td }, tok);
  await s.ok('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { fromLegs: true, method: 'qty' }, tok);
  await s.ok('POST', `/api/orders/purchase/${po.id}/approve`, {}, tok);
  await s.ok('POST', `/api/orders/purchase/${po.id}/receive`, { date: td, items: [{ productId: p.id, qty: 1 }] }, tok);
  const pr = await s.ok('POST', '/api/orders/purchaseReturn', { partyId: sup.id, srcId: po.id, date: td, freightRefundMode: 'supplier_leg', items: [{ productId: p.id, srcLine: 0, qty: 1, price: 12 }] }, tok);
  const editedNote = await s.ok('PUT', `/api/orders/purchaseReturn/${pr.id}`, { partyId: sup.id, srcId: po.id, date: td, remark: '只改备注', items: [{ productId: p.id, srcLine: 0, qty: 1, price: 12 }] }, tok);
  assert.equal(editedNote.freightRefundMode, 'supplier_leg');
  assert.equal(editedNote.items[0].price, 12);
  assert.equal(editedNote.items[0].carrierFreightUnrefunded, 3);
  assert.equal(editedNote.items[0].freightAllocSnapshot.mode, 'supplier_leg');

  // I6: 删除 .deployment-meta.json 后保守返回不确定且禁止自动切换
  const dDir = s.dir;
  await s.stop();
  fs.unlinkSync(path.join(dDir, '.deployment-meta.json'));
  const sMeta = await startServer(t, { dataDir: dDir });
  assert.equal(sMeta.ping.deploymentIdentityCertain, false);
  assert.equal(sMeta.ping.autoSwitchAllowed, false);
  void req;
});
