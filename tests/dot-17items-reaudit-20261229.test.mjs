import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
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
  const dir = dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-dot17-'));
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
  const start = html.indexOf('function expandSheetMerges(');
  const end = html.indexOf('async function exportMissingProductsSheet(');
  assert.ok(start > 0 && end > start, 'import helpers located in index.html');
  const code = html.slice(start, end);
  const ctx = vm.createContext({
    IMPORT_COLS: [
      ['sku', '商品编码', ['编码', 'SKU']],
      ['barcode', '条码', []],
      ['regNo', '注册证号', []],
      ['prodLicense', '生产许可证号', []],
      ['defaultBin', '默认货位', []],
      ['wh', '仓库', ['仓库名称']],
    ],
    fmtDate: d => d.toISOString().slice(0, 10),
  });
  vm.runInContext(code, ctx);
  return {
    expandSheetMerges: ctx.expandSheetMerges,
    docSheetToRows: ctx.docSheetToRows,
    sheetToAoaPreserveCodes: ctx.sheetToAoaPreserveCodes,
  };
}

test('I1: 多仓组合范围统一交集与默认拒绝（storeScopes + whAccessScopes 含空范围、只读仓、粮食发票与待开票）', async t => {
  const s = await startServer(t);
  const admTok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'agri'] }, admTok);

  const w1 = await s.ok('POST', '/api/warehouses', { name: '仓A' }, admTok);
  const w2 = await s.ok('POST', '/api/warehouses', { name: '仓B' }, admTok);
  const w3 = await s.ok('POST', '/api/warehouses', { name: '仓C' }, admTok);
  const cust = await s.ok('POST', '/api/customers', { name: '客户一' }, admTok);
  const p = await s.ok('POST', '/api/products', { sku: 'I1-P1', name: '范围测试品', unit: '个', stock: 10, cost: 10, price: 20 }, admTok);

  const role = await s.ok('POST', '/api/roles', {
    name: '多仓发票角色',
    perms: ['inventory', 'inv.view', 'inv.in', 'inv.out', 'sales', 'sales.all', 'parties', 'parties.all', 'finance', 'grain.view', 'reports', 'reports.all'],
  }, admTok);
  const uRo = await s.ok('POST', '/api/users', { username: 'uro1', name: '读A写空', roleId: role.id, password: 'UserPass123456' }, admTok);
  const uEmpty = await s.ok('POST', '/api/users', { username: 'uemp1', name: '显式空范围', roleId: role.id, password: 'UserPass123456' }, admTok);

  // uRo: storeScopes=[w1,w2], whAccessScopes={ readWhIds:[w1,w3], writeWhIds:[] } -> 读交集仅 w1, 写为空
  // uEmpty: whAccessScopes={ readWhIds:[], writeWhIds:[] } -> 显式空，默认全拒绝
  await s.ok('PUT', '/api/settings/store-scopes', { users: { [uRo.id]: [w1.id, w2.id] } }, admTok);
  await s.ok('PUT', `/api/users/${uRo.id}`, { username: 'uro1', name: '读A写空', roleId: role.id, readWhIds: [w1.id, w3.id], writeWhIds: [] }, admTok);
  // 模拟备份恢复/直接写入显式空 whAccessScopes 条目，验证默认拒绝不放行
  {
    const dbTmp = new DatabaseSync(path.join(s.dir, 'erp.db'));
    const cur = JSON.parse(dbTmp.prepare("SELECT value FROM meta WHERE key='settings'").get().value);
    cur.whAccessScopes = { ...(cur.whAccessScopes || {}), [uEmpty.id]: { readWhIds: [], writeWhIds: [] } };
    dbTmp.prepare("UPDATE meta SET value=? WHERE key='settings'").run(JSON.stringify(cur));
    dbTmp.close();
  }

  const so1 = await s.ok('POST', '/api/orders/sales', { partyId: cust.id, storeId: w1.id, date: '2026-12-29', items: [{ productId: p.id, qty: 1, price: 100 }] }, admTok);
  const so2 = await s.ok('POST', '/api/orders/sales', { partyId: cust.id, storeId: w2.id, date: '2026-12-29', items: [{ productId: p.id, qty: 1, price: 200 }] }, admTok);
  const so3 = await s.ok('POST', '/api/orders/sales', { partyId: cust.id, storeId: w3.id, date: '2026-12-29', items: [{ productId: p.id, qty: 1, price: 300 }] }, admTok);
  // 管理员建一张未关联单据的无 storeId 发票，验证空范围用户不会看到
  await s.ok('POST', '/api/invoices', { dir: 'out', amount: 50, partyName: '未关联票', invType: '普票', invNo: 'INV-NO-LINK-1', date: '2026-12-29', status: '已开具' }, admTok);

  const roTok = (await s.ok('POST', '/api/login', { username: 'uro1', password: 'UserPass123456' })).token;
  const empTok = (await s.ok('POST', '/api/login', { username: 'uemp1', password: 'UserPass123456' })).token;

  const roData = await s.ok('GET', '/api/data', undefined, roTok);
  assert.deepEqual(roData.data.sales.map(x => x.id), [so1.id], 'read intersection must yield only w1');
  const roPend = await s.ok('GET', '/api/invoices/pending', undefined, roTok);
  assert.deepEqual(roPend.items.map(x => x.orderId), [so1.id], 'pending invoices must use same combined intersection');
  const roRem = await s.ok('GET', '/api/invoices/reminders', undefined, roTok);
  assert.ok(roRem.items.every(x => x.orderId === so1.id));

  // 只读仓 w1 禁止通过销售单写入
  const writeDenied = await s.req('POST', '/api/orders/sales', { partyId: cust.id, storeId: w1.id, date: '2026-12-29', items: [{ productId: p.id, qty: 1, price: 100 }] }, roTok);
  assert.equal(writeDenied.status, 403, 'read-only wh must deny writes via assertStoreAllowed');

  // 显式空范围用户默认全拒绝
  const empData = await s.ok('GET', '/api/data', undefined, empTok);
  assert.equal(empData.data.sales.length, 0);
  assert.equal(empData.data.invoices.length, 0);
  assert.equal(empData.data.finance.length, 0);
  assert.equal((await s.ok('GET', '/api/invoices/pending', undefined, empTok)).items.length, 0);
  assert.equal((await s.ok('GET', '/api/grain/invoice-status', undefined, empTok)) ? Object.keys((await s.ok('GET', '/api/grain/invoice-status', undefined, empTok)).grain).length : 0, 0);
});

test('I2: 需求单位超收与退货数量金额分别按准确关联行归属，与全仓对平', async t => {
  const s = await startServer(t);
  const tok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'purchase', 'parties', 'reports'], docApprove: { in: false, out: false } }, tok);
  const wh = await s.ok('POST', '/api/warehouses', { name: '中心仓' }, tok);
  const duA = await s.ok('POST', '/api/demand-units', { name: '需求甲' }, tok);
  const sup = await s.ok('POST', '/api/suppliers', { name: '供应商A' }, tok);
  const p = await s.ok('POST', '/api/products', { sku: 'I2-P1', name: '超收测试料', unit: '个', cost: 10, price: 20 }, tok);

  const roleAppr = await s.ok('POST', '/api/roles', { name: '请购审批人', perms: ['purchase', 'purchase.request.view', 'purchase.request.approve'] }, tok);
  await s.ok('POST', '/api/users', { username: 'prappr', name: '审批员', roleId: roleAppr.id, password: 'ApprPassword123' }, tok);
  const apprTok = (await s.ok('POST', '/api/login', { username: 'prappr', password: 'ApprPassword123' })).token;
  await s.ok('PUT', '/api/purchase-request-flow', { steps: [{ name: '审批', mode: 'any', approvers: ['prappr'] }] }, tok);
  const pr = await s.ok('POST', '/api/purchase-requests', {
    idempotencyKey: 'pr-i2-key-123456',
    date: '2026-12-20',
    planMonth: '2026-12',
    purpose: '超收测试备料',
    demandUnitId: duA.id,
    steps: [{ name: '审批', mode: 'any', approvers: ['prappr'] }],
    items: [{ productId: p.id, qty: 10, estPrice: 10, demandUnitId: duA.id }],
  }, tok);
  const prSub = await s.ok('POST', `/api/purchase-requests/${pr.id}/actions/submit`, { version: pr.version, idempotencyKey: 'pr-i2-sub-123456' }, tok);
  const prApp = await s.ok('POST', `/api/purchase-requests/${pr.id}/actions/approve`, { version: prSub.version, idempotencyKey: 'pr-i2-app-123456' }, apprTok);
  const poRes = await s.ok('POST', '/api/purchase-requests/convert', {
    idempotencyKey: 'pr-i2-conv-123456',
    supplierId: sup.id,
    date: '2026-12-20',
    wh: wh.id,
    storeId: wh.id,
    sources: [{ requestId: pr.id, lineId: pr.items[0].lineId, version: prApp.version, qty: 10, price: 10 }],
  }, tok);
  const poId = poRes.orders?.[0]?.id || poRes.purchaseOrder?.id || poRes.order?.id || poRes.id;
  assert.ok(poId, JSON.stringify(poRes));

  // 计划 10 件：先按关联 PO 入库 10 件，再按同计划直接采购入库 4 件（产生超收 overQty=4），合计到货 14 件 / 140 元
  await s.ok('POST', `/api/orders/purchase/${poId}/approve`, {}, tok);
  const rcDoc = await s.ok('POST', `/api/orders/purchase/${poId}/receive`, {
    wh: wh.id, date: '2026-12-21', items: [{ productId: p.id, qty: 10 }],
  }, tok);
  assert.ok(rcDoc.doc?.id || rcDoc.id || rcDoc.stockDoc?.id || rcDoc.stockDocId || rcDoc.no, JSON.stringify(rcDoc));
  const ovDoc = await s.ok('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', wh: wh.id, date: '2026-12-21', planNo: pr.no,
    items: [{ productId: p.id, qty: 4, price: 10 }],
  }, tok);
  assert.ok(ovDoc.id);

  // 退货 6 件（先模拟 4 件超收冲回 + 2 件计划内冲回的 return_reversal 关联，验证 qty+overQty 与全仓严格对平）
  const ret = await s.ok('POST', '/api/orders/purchaseReturn', {
    partyId: sup.id, srcId: poId, date: '2026-12-22', storeId: wh.id,
    items: [{ productId: p.id, srcLine: 0, qty: 6, price: 10 }],
  }, tok);
  await s.ok('POST', `/api/orders/purchaseReturn/${ret.id}/post`, { wh: wh.id, date: '2026-12-22', note: '超收退货冲回', reason: '超收退货冲回' }, tok);
  // 核实并模拟超收冲回关联（qty=-2, overQty=-4），验证需求单位报表不漏算 overQty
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
  assert.equal(duOv.kpis.purchaseReceipt.qtyByUnit.breakdown[0].qty, allOv.kpis.purchaseReceipt.qtyByUnit.breakdown[0].qty, 'receipt qty matches');
  assert.equal(duOv.kpis.purchaseReceipt.amount, allOv.kpis.purchaseReceipt.amount, 'receipt amount matches');
  assert.equal(duOv.kpis.purchaseReceipt.returnQtyByUnit.breakdown[0].qty, allOv.kpis.purchaseReceipt.returnQtyByUnit.breakdown[0].qty, 'return qty incl overQty matches all-wh');
  assert.equal(duOv.kpis.purchaseReceipt.returnAmount, allOv.kpis.purchaseReceipt.returnAmount, 'return amount matches all-wh');
  assert.equal(duOv.kpis.purchaseReceipt.returnQtyByUnit.breakdown[0].qty, 6);
  assert.equal(duOv.kpis.purchaseReceipt.returnAmount, 60);
});

test('I3 #157: 专项分仓内部跨分区调拨不得重复累计全仓出入，且默认关闭口径保持', async t => {
  const s = await startServer(t);
  const tok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  const defCfg = await s.ok('GET', '/api/settings/special-material-config', undefined, tok);
  assert.equal(defCfg.enabled, false, 'default disabled preserved');

  const nmWh = await s.ok('POST', '/api/warehouses', { name: '普通仓' }, tok);
  const spWh = await s.ok('POST', '/api/warehouses', { name: '专项仓' }, tok);
  await s.ok('PUT', '/api/settings/special-material-config', { enabled: true, mode: 'warehouse', designatedWhIds: [spWh.id] }, tok);

  const p = await s.ok('POST', '/api/products', { sku: 'I3-P1', name: '专项料', unit: '件', cost: 10 }, tok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', wh: nmWh.id, date: '2026-12-20', items: [{ productId: p.id, qty: 10, price: 10 }] }, tok);
  // 跨分区调拨 4 件：普通仓 → 专项仓
  const tr = await s.ok('POST', '/api/transfers', { from: nmWh.id, to: spWh.id, date: '2026-12-21', items: [{ productId: p.id, qty: 4 }] }, tok);
  assert.ok(tr.id);

  const rep = await s.ok('GET', '/api/reports/special-material-summary?from=2026-12-01&to=2026-12-31', undefined, tok);
  assert.equal(rep.specialTotal.inQ.breakdown[0].qty, 4, 'special partition sees 4 in');
  assert.equal(rep.normalTotal.outQ.breakdown[0].qty, 4, 'normal partition sees 4 out');
  assert.equal(rep.reconciledTotal.inQ.breakdown[0].qty, 10, 'whole-warehouse union must NOT double-count internal transfer in');
  assert.equal(rep.reconciledTotal.outQ.text, '0', 'whole-warehouse union must NOT double-count internal transfer out');
  assert.equal(rep.reconciledTotal.endQ.breakdown[0].qty, 10);
  assert.equal(rep.internalTransferOffset.inQ.breakdown[0].qty, 4);
  assert.equal(rep.internalTransferOffset.outQ.breakdown[0].qty, 4);
});

test('I4 & I7 #244: 维修稳定行 ID 成本保护（重命名/重排/同名/删行边界）+ 外协已结算供应商锁定', async t => {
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
    outsourceVendor: '甲外协',
    outsourceCost: 80,
    serviceItems: [
      { name: '检测费', amount: 100, cost: 30 },
      { name: '检测费', amount: 200, cost: 70 },
      { name: '免费清洁', amount: 0, cost: 0 },
    ],
  }, admTok);
  const [l1, l2, l3] = ro.serviceItems;
  assert.ok(l1.lineId && l2.lineId && l3.lineId && l1.lineId !== l2.lineId);

  // 无成本权限查看（通过 /api/data）：返回 lineId 但脱敏 cost
  const ncView = (await s.ok('GET', '/api/data', undefined, ncTok)).data.repairOrders.find(x => x.id === ro.id);
  assert.ok(ncView);
  assert.equal(ncView.serviceItems[0].cost, undefined);
  assert.equal(ncView.serviceItems[0].lineId, l1.lineId);

  // 无成本权限：重命名 + 重排 + 新增同名行 + 删除 0 成本行 -> 原有隐藏成本精准留在原行
  const updRes = await s.ok('PUT', `/api/repairs/${ro.id}`, {
    version: ncView.version,
    serviceItems: [
      { lineId: l2.lineId, name: '检测费-改名B', amount: 220 },
      { lineId: l1.lineId, name: '检测费-改名A', amount: 110 },
      { name: '检测费-改名A', amount: 50 }, // 新增同名行，成本必为 0
    ],
  }, ncTok);
  assert.equal(updRes.serviceItems.length, 3);
  const admCheck = (await s.ok('GET', '/api/data', undefined, admTok)).data.repairOrders.find(x => x.id === ro.id);
  assert.equal(admCheck.serviceItems.find(x => x.lineId === l2.lineId).cost, 70);
  assert.equal(admCheck.serviceItems.find(x => x.lineId === l1.lineId).cost, 30);
  assert.equal(admCheck.serviceItems[2].cost, 0);

  // 无成本权限：禁止删除含隐藏成本的行（403）
  const delHidden = await s.req('PUT', `/api/repairs/${ro.id}`, {
    version: admCheck.version,
    serviceItems: [{ lineId: l1.lineId, name: '检测费-改名A', amount: 110 }],
  }, ncTok);
  assert.equal(delHidden.status, 403);

  // 无成本权限：禁止显式提交 cost 字段（即使 0 也 403）
  const sendZeroCost = await s.req('PUT', `/api/repairs/${ro.id}`, {
    version: admCheck.version,
    serviceItems: [{ lineId: l1.lineId, name: 'x', amount: 100, cost: 0 }],
  }, ncTok);
  assert.equal(sendZeroCost.status, 403);

  // I7: 已结算外协后禁止直接改供应商（409），撤销结算后可改
  const paidRo = await s.ok('POST', `/api/repairs/${ro.id}/outsource-pay`, {
    vendor: '甲外协', amount: 80, date: '2026-12-29', version: admCheck.version,
  }, admTok);
  const chgPaidVendor = await s.req('PUT', `/api/repairs/${ro.id}`, {
    version: paidRo.version, outsourceVendor: '乙外协',
  }, admTok);
  assert.equal(chgPaidVendor.status, 409, 'cannot change vendor while outsource is paid');
  const undone = await s.ok('DELETE', `/api/repairs/${ro.id}/outsource-pay`, { version: paidRo.version }, admTok);
  const changedOk = await s.ok('PUT', `/api/repairs/${ro.id}`, { version: undone.version, outsourceVendor: '乙外协' }, admTok);
  assert.equal(changedOk.outsourceVendor, '乙外协');
});

test('I5 #151: 合并单元格展开 + 仅同单号继承 + 新单据应用当前默认值，预览与提交一致', async t => {
  const { expandSheetMerges, docSheetToRows } = extractClientImportHelpers();
  const ws = { '!merges': [{ s: { r: 1, c: 0 }, e: { r: 2, c: 0 } }, { s: { r: 1, c: 1 }, e: { r: 2, c: 1 } }] };
  const aoa = [
    ['单据编号', '日期', '方向', '商品编码', '数量'],
    ['D1', '2026-12-10', '入库', 'P1', 2],
    ['', '', '', 'P2', 3],
    ['D2', '', '', 'P3', 4], // 新单据，不应继承 D1 的日期/方向！
  ];
  expandSheetMerges(ws, aoa, { s: { r: 0, c: 0 } });
  const rows = docSheetToRows(aoa, { defaultDir: '入库', defaultDate: '2026-12-25' });
  assert.equal(rows[0].doc, 'D1');
  assert.equal(rows[1].doc, 'D1');
  assert.equal(rows[1].date, '2026-12-10');
  assert.equal(rows[1].dir, '入库');
  assert.equal(rows[2].doc, 'D2');
  assert.equal(rows[2].date, '2026-12-25', 'new doc must apply defaultDate instead of inheriting D1 date');

  // 服务端预览与提交一致（含新单据不继承上一单日期/仓库）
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
  assert.equal(pv.rows[1].doc, 'D1');
  assert.equal(pv.rows[1].date, '2026-12-10');
  assert.equal(pv.rows[1].wh, wA.name);
  assert.equal(pv.rows[2].doc, 'D2');
  assert.equal(pv.rows[2].date, '2026-12-25');
  assert.equal(pv.rows[2].wh, wB.name);

  await s.ok('POST', '/api/stockdocs/import', { rows: srvRows, defaultDir: '入库', defaultDate: '2026-12-25', defaultWh: wB.id }, tok);
  const allDocs = (await s.ok('GET', '/api/data', undefined, tok)).data.stockDocs;
  const d1 = allDocs.find(x => x.date === '2026-12-10');
  const d2 = allDocs.find(x => x.date === '2026-12-25');
  assert.ok(d1 && d1.wh === wA.id && d1.items.length === 2);
  assert.ok(d2 && d2.wh === wB.id && d2.items.length === 1);
});

test('I6 #243: 部署实例 ID 与账套 ID 分离 + 克隆不复制部署身份 + 三端严禁无确认自动切换', async t => {
  const s1 = await startServer(t);
  const tok1 = (await s1.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s1.ok('PUT', '/api/settings', { company: '同公司名' }, tok1);
  const p1 = await s1.ok('GET', '/api/ping');
  assert.ok(p1.deploymentId && p1.ledgerId && p1.deploymentId !== p1.ledgerId);

  const backup = await s1.ok('GET', '/api/backup', undefined, tok1);
  assert.equal(backup.ledgerId, p1.ledgerId);
  assert.equal(backup.sourceDeploymentId, p1.deploymentId);

  // 普通备份导入到另一台独立部署实例：ledgerId 保留，deploymentId 绝不被覆盖！
  const s2 = await startServer(t);
  const tok2 = (await s2.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  const p2Before = await s2.ok('GET', '/api/ping');
  await s2.ok('POST', '/api/restore', backup, tok2);
  const p2After = await s2.ok('GET', '/api/ping');
  assert.equal(p2After.ledgerId, p1.ledgerId, 'ledgerId follows accounting backup');
  assert.equal(p2After.deploymentId, p2Before.deploymentId, 'normal clone must NOT overwrite target deploymentId');
  assert.notEqual(p2After.deploymentId, p1.deploymentId);

  // 显式迁移部署身份：才更新 deploymentId
  const s3 = await startServer(t);
  const tok3 = (await s3.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s3.ok('POST', '/api/restore', { ...backup, migrateDeploymentIdentity: true, confirmDeploymentMigration: true }, tok3);
  const p3After = await s3.ok('GET', '/api/ping');
  assert.equal(p3After.deploymentId, p1.deploymentId, 'explicit migration updates deploymentId');

  // 客户端三端源码严格策略核查
  for (const f of [
    'android/src/com/xerp/client/MainActivity.java',
    'android-mobile/src/com/xerp/mobile/MainActivity.java',
  ]) {
    const java = fs.readFileSync(path.join(ROOT, f), 'utf8');
    assert.match(java, /jo\.optString\("deploymentId"/);
    assert.match(java, /if \(targetSid\.isEmpty\(\) \|\| !curAutoAllowed \|\| hist\.size\(\) < 2\)/);
    assert.match(java, /boolean matched = cAuto && !cSid\.isEmpty\(\) && targetSid\.equals\(cSid\);/);
  }
  const ets = fs.readFileSync(path.join(ROOT, 'harmony-mobile/entry/src/main/ets/common/HarmonyCoreProtocol.ts'), 'utf8');
  assert.match(ets, /if \(!curSid \|\| currentAutoSwitchAllowed !== true\) return null;/);
  assert.match(ets, /return pSid\.length > 0 && pSid === curSid;/);
});

test('I8 #384: 真实 5d05a1b 旧源码合成停机升级项目文档删除幂等兼容与严格权限/目标校验', async t => {
  const oldServer = stageOldServerTree(t, '5d05a1b');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-i8-5d05-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const oldS = await startServer(t, { dataDir, serverFile: oldServer });
  const admTok = (await oldS.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await oldS.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'projects'] }, admTok);
  const proj = await oldS.ok('POST', '/api/projects', { idempotencyKey: 'proj-key-123456', name: '旧版项目', code: 'PRJ-5D05' }, admTok);
  const buf = Buffer.from('%PDF-1.4\n%old\n');
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const upInit = await oldS.ok('POST', `/api/projects/${proj.id}/uploads`, { name: 'a.pdf', size: buf.length, sha256, idempotencyKey: 'doc-up-init-123456' }, admTok);
  await oldS.ok('POST', `/api/projects/${proj.id}/uploads/${upInit.id}/chunks`, { seq: 0, data: buf.toString('base64'), idempotencyKey: 'doc-up-chk-123456' }, admTok);
  const fileObj = await oldS.ok('POST', `/api/projects/${proj.id}/uploads/${upInit.id}/complete`, { idempotencyKey: 'doc-up-done-123456' }, admTok);
  const up = await oldS.ok('POST', `/api/projects/${proj.id}/documents`, {
    idempotencyKey: 'doc-up-key-123456',
    title: '图纸V1',
    revision: 'A',
    fileId: fileObj.id,
  }, admTok);
  const vid = up.version?.id || up.versionId || up.id;
  const delKey = 'doc-del-key-123456';
  const oldDel = await oldS.req('DELETE', `/api/projects/${proj.id}/document-versions/${vid}`, { idempotencyKey: delKey }, admTok);
  assert.equal(oldDel.status, 200, JSON.stringify(oldDel.data));
  await oldS.stop();

  // 停机升级至当前源码
  const newS = await startServer(t, { dataDir, serverFile: SERVER });
  const newTok = (await newS.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  // 合法重放 -> 200
  const replayOk = await newS.req('DELETE', `/api/projects/${proj.id}/document-versions/${vid}`, { idempotencyKey: delKey }, newTok);
  assert.equal(replayOk.status, 200, JSON.stringify(replayOk.data));
  assert.equal(replayOk.data.id, vid);
  assert.equal(replayOk.data.deleted, true);

  // 不同目标 versionId 复用同键 -> 409
  const replayWrongVid = await newS.req('DELETE', `/api/projects/${proj.id}/document-versions/other-vid-999`, { idempotencyKey: delKey }, newTok);
  assert.equal(replayWrongVid.status, 409);

  // 无权限用户尝试重放 -> 403
  const roleNoProj = await newS.ok('POST', '/api/roles', { name: '无项目权', perms: ['inventory'] }, newTok);
  await newS.ok('POST', '/api/users', { username: 'noproj', name: '无权人', roleId: roleNoProj.id, password: 'UserPass123456' }, newTok);
  const noProjTok = (await newS.ok('POST', '/api/login', { username: 'noproj', password: 'UserPass123456' })).token;
  const replayDenied = await newS.req('DELETE', `/api/projects/${proj.id}/document-versions/${vid}`, { idempotencyKey: delKey }, noProjTok);
  assert.equal(replayDenied.status, 403);
});

test('I9 #242: 真实 32a07fc 旧源码合成停机升级——后创建但业务日期回填的退货单重放 200/200，模式冲突 409，历史金额不变', async t => {
  const oldServer = stageOldServerTree(t, '32a07fc');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-i9-32a-'));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const oldS = await startServer(t, { dataDir, serverFile: oldServer });
  const tok = (await oldS.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await oldS.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'purchase', 'parties', 'finance'], docApprove: { in: false, out: false } }, tok);
  const sup = await oldS.ok('POST', '/api/suppliers', { name: '货代供应商' }, tok);
  const p = await oldS.ok('POST', '/api/products', { sku: 'I9-SKU', name: '运费分摊品', unit: '件', cost: 10 }, tok);
  const batch = await oldS.ok('POST', '/api/purchase-batches', { name: '批1', date: '2026-12-10' }, tok);
  const po = await oldS.ok('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-10', batchId: batch.id,
    items: [{ productId: p.id, qty: 3, price: 10 }],
  }, tok);
  await oldS.ok('POST', `/api/purchase-batches/${batch.id}/freight-legs`, {
    stage: '海运', settlementParty: 'supplier', currency: 'CNY', amount: 1.00, exchangeRate: 1, date: '2026-12-10',
  }, tok);
  await oldS.ok('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { fromLegs: true, method: 'qty' }, tok);
  await oldS.ok('POST', `/api/orders/purchase/${po.id}/approve`, {}, tok);
  await oldS.ok('POST', `/api/orders/purchase/${po.id}/receive`, { date: '2026-12-10', items: [{ productId: p.id, qty: 3 }] }, tok);

  // R1 先创建（业务日期 2026-12-20），R2 后创建但业务日期回填 2026-12-18
  const r1Body = { partyId: sup.id, srcId: po.id, date: '2026-12-20', idempotencyKey: 'ret-32a-r1-1234', freightRefundMode: 'supplier_leg', items: [{ productId: p.id, srcLine: 0, qty: 1, price: 10 }] };
  const r2Body = { partyId: sup.id, srcId: po.id, date: '2026-12-18', idempotencyKey: 'ret-32a-r2-1234', freightRefundMode: 'supplier_leg', items: [{ productId: p.id, srcLine: 0, qty: 1, price: 10 }] };
  const r1 = await oldS.ok('POST', '/api/orders/purchaseReturn', r1Body, tok);
  const r2 = await oldS.ok('POST', '/api/orders/purchaseReturn', r2Body, tok);
  await oldS.stop();

  const newS = await startServer(t, { dataDir, serverFile: SERVER });
  const newTok = (await newS.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  const r1Replay = await newS.req('POST', '/api/orders/purchaseReturn', r1Body, newTok);
  const r2Replay = await newS.req('POST', '/api/orders/purchaseReturn', r2Body, newTok);
  assert.equal(r1Replay.status, 200, JSON.stringify(r1Replay.data));
  assert.equal(r2Replay.status, 200, JSON.stringify(r2Replay.data));
  assert.equal(r1Replay.data.id, r1.id);
  assert.equal(r2Replay.data.id, r2.id);
  assert.deepEqual(r1Replay.data.items[0].tax, r1.items[0].tax, 'historical amounts must stay unchanged');
  assert.deepEqual(r2Replay.data.items[0].tax, r2.items[0].tax, 'historical amounts must stay unchanged');

  // 不同 freightRefundMode 同键重放 -> 409
  const r2Conflict = await newS.req('POST', '/api/orders/purchaseReturn', { ...r2Body, freightRefundMode: 'none' }, newTok);
  assert.equal(r2Conflict.status, 409);
});

test('I10: 负库存货值单独列示，正负分类贡献与期末货值 KPI 对平', async t => {
  const s = await startServer(t);
  const tok = (await s.ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  await s.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'reports'], docApprove: { in: false, out: false } }, tok);
  const pPos = await s.ok('POST', '/api/products', { sku: 'POS1', name: '正库存品', category: '电线', unit: '个', cost: 10, stock: 5 }, tok);
  const pNeg = await s.ok('POST', '/api/products', { sku: 'NEG1', name: '负库存品', category: '管材', unit: '个', cost: 20, stock: 0 }, tok);
  // 允许负库存出库形成负库存
  await s.ok('PUT', '/api/settings', { allowNegativeStock: true }, tok);
  await s.ok('POST', '/api/stockdocs', { dir: 'out', type: '其他出库', date: '2026-12-29', items: [{ productId: pNeg.id, qty: 2, price: 20 }] }, tok);

  const ov = await s.ok('GET', '/api/reports/inventory-overview?from=2026-12-01&to=2026-12-31', undefined, tok);
  assert.equal(ov.byTopCategory.length, 1);
  assert.equal(ov.byTopCategory[0].topCat, '电线');
  assert.equal(ov.byTopCategory[0].endA, 50);
  assert.equal(ov.negativeByTopCategory.length, 1);
  assert.equal(ov.negativeByTopCategory[0].topCat, '管材');
  assert.equal(ov.negativeByTopCategory[0].endA, -40);
  assert.equal(ov.kpis.endingStock.positiveEndValue, 50);
  assert.equal(ov.kpis.endingStock.negativeEndValue, -40);
  assert.equal(ov.kpis.endingStock.endingValue, 10);
  assert.equal(ov.categoryValueReconciliation.matchesKpi, true);
  assert.equal(ov.categoryValueReconciliation.positiveEndValue + ov.categoryValueReconciliation.negativeEndValue, ov.kpis.endingStock.endingValue);
  assert.ok(pPos.id && pNeg.id);
});
