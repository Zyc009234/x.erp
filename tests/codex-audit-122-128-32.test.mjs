import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(root, 'src', 'server.js');

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-audit32-'));
  const port = 39600 + Math.floor(Math.random() * 300);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  const req = async (method, p, body, token = '') => {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(base + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const txt = await r.text();
    let data = null;
    try { data = JSON.parse(txt); } catch { data = txt; }
    return { status: r.status, data };
  };
  const login = await req('POST', '/api/login', { username: 'admin', password: 'admin123' });
  assert.equal(login.status, 200);
  await req('PUT', '/api/settings', { modules: ['dashboard', 'products', 'inventory', 'purchase', 'sales', 'parties', 'finance', 'reports'] }, login.data.token);
  return { req, token: login.data.token };
}

test('Batch 2+3 (B01/B02/B03/B04/B07/H01/H03/H04/M01/M02): 核销错商品拦截、非采购入库不核销、精确行匹配、包装单位金额、已核销禁取消删除、别名唯一性', async t => {
  const { req, token } = await startServer(t);
  const sup = (await req('POST', '/api/suppliers', { name: '供应商1', contact: '张', phone: '13800001111' }, token)).data;
  const du1 = (await req('POST', '/api/demand-units', { name: '一车间', code: 'DU1', aliases: ['车间A'] }, token)).data;
  const du2 = (await req('POST', '/api/demand-units', { name: '二车间', code: 'DU2', aliases: ['车间B'] }, token)).data;

  // M01：别名冲突拦截
  const badAlias = await req('POST', '/api/demand-units', { name: '三车间', code: 'DU3', aliases: ['车间A'] }, token);
  assert.equal(badAlias.status, 409);

  // 商品 X（支持箱=10件）与商品 Y
  const pX = (await req('POST', '/api/products', { sku: 'PX', name: '商品X', unit: '件', units: [{ name: '箱', rate: 10 }], cost: 50, price: 100 }, token)).data;
  const pY = (await req('POST', '/api/products', { sku: 'PY', name: '商品Y', unit: '件', cost: 20, price: 40 }, token)).data;

  // M02：非法月份 13 拦截
  const badMonth = await req('POST', '/api/purchase-requests', {
    purpose: '非法月测试', idempotencyKey: 'pr-bad-m-1',
    items: [{ productId: pX.id, qty: 1, unit: '件', planMonth: '2026-13' }],
  }, token);
  assert.equal(badMonth.status, 400);

  // 审批人
  const rApp = (await req('POST', '/api/roles', { name: '审批员', perms: ['purchase.request.approve', 'purchase.request'] }, token)).data;
  await req('POST', '/api/users', { username: 'appr1', name: '审批人', password: 'Password123!', roleId: rApp.id }, token);
  const apprToken = (await req('POST', '/api/login', { username: 'appr1', password: 'Password123!' })).data.token;

  // B04：2箱（每箱10件，每箱100元）→ 基本单位 20 件，总金额应为 200 元（非 2000）
  // B03：同商品 1月 10件 + 2月 10件，合并转采购，收第二行 3 件应核销到 2月
  const pr = (await req('POST', '/api/purchase-requests', {
    purpose: '双月测试', idempotencyKey: 'pr-dual-1', demandUnitId: du1.id,
    items: [
      { productId: pX.id, qty: 1, unit: '箱', estimatedPrice: 100, planMonth: '2026-01', demandUnitId: du1.id },
      { productId: pX.id, qty: 1, unit: '箱', estimatedPrice: 100, planMonth: '2026-02', demandUnitId: du2.id },
    ],
  }, token)).data;
  const sub = (await req('POST', `/api/purchase-requests/${pr.id}/actions/submit`, { version: pr.version, idempotencyKey: 'submit-dual-001', steps: [{ name: '审', approvers: ['appr1'], mode: 'all' }] }, token)).data;
  const app = (await req('POST', `/api/purchase-requests/${pr.id}/actions/approve`, { version: sub.version, idempotencyKey: 'approve-dual-001' }, apprToken)).data;
  assert.equal(app.status, '批准');

  // M01：行级引用的需求单位禁止删除
  const delDu2 = await req('DELETE', `/api/demand-units/${du2.id}`, undefined, token);
  assert.equal(delDu2.status, 409);

  // B01：入库商品 Y 1 件，指定核销商品 X 25 件 → 必须拒绝（400）并回滚！
  const badRec = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', date: '2026-12-20',
    items: [{ productId: pY.id, qty: 1, price: 20 }],
    planAllocations: [{ requestId: pr.id, requestLineId: app.items[0].lineId, qty: 25 }],
  }, token);
  assert.equal(badRec.status, 400);

  // B02：其他入库（非采购入库）不得自动核销采购计划
  const otherIn = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '其他入库', date: '2026-12-20',
    items: [{ productId: pX.id, qty: 2, price: 10 }],
  }, token);
  assert.equal(otherIn.status, 200);
  const bAfterOther = (await req('GET', '/api/reports/purchase-plan-board?year=2026', undefined, token)).data;
  assert.equal(bAfterOther.kpis.totalArrivedQty, 0);
  // B04：计划总金额严格为 200（2箱×100元），不是 2000
  assert.equal(bAfterOther.kpis.totalPlanAmount, 200);

  // B03：两行合并转采购，仅收第 2 行（2月计划）3 件 → 必须核销到 2月，1月为 0！
  const po = (await req('POST', '/api/purchase-requests/convert', {
    supplierId: sup.id, idempotencyKey: 'conv-dual-1',
    sources: [
      { requestId: pr.id, lineId: app.items[0].lineId, version: app.version, qty: 10 },
      { requestId: pr.id, lineId: app.items[1].lineId, version: app.version, qty: 10 },
    ],
  }, token)).data;
  assert.equal(po.items.length, 2);
  await req('POST', `/api/orders/purchase/${po.id}/approve`, {}, token);
  const inLine2 = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', date: '2026-12-20', srcOrderKind: 'purchase', srcOrderId: po.id,
    items: [{ productId: pX.id, qty: 3, unit: '件', price: 10, sourceLineId: po.items[1].lineId }],
  }, token);
  assert.equal(inLine2.status, 200);
  const bAfterL2 = (await req('GET', '/api/reports/purchase-plan-board?year=2026', undefined, token)).data;
  const lineJan = bAfterL2.lines.find(l => l.planMonth === '2026-01');
  const lineFeb = bAfterL2.lines.find(l => l.planMonth === '2026-02');
  assert.equal(lineJan.arrivedQty, 0);
  assert.equal(lineFeb.arrivedQty, 3);

  // B07：已有直接入库核销的采购申请禁止取消
  const prDirect = (await req('POST', '/api/purchase-requests', {
    purpose: '直接核销禁取消', idempotencyKey: 'pr-dir-1',
    items: [{ productId: pY.id, qty: 5, unit: '件', planMonth: '2026-12' }],
  }, token)).data;
  const subD = (await req('POST', `/api/purchase-requests/${prDirect.id}/actions/submit`, { version: prDirect.version, idempotencyKey: 'submit-dir-001', steps: [{ name: '审', approvers: ['appr1'], mode: 'all' }] }, token)).data;
  const appD = (await req('POST', `/api/purchase-requests/${prDirect.id}/actions/approve`, { version: subD.version, idempotencyKey: 'approve-dir-001' }, apprToken)).data;
  await req('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', date: '2026-12-20', planNo: appD.no,
    items: [{ productId: pY.id, qty: 3, price: 20 }],
  }, token);
  const cancelRes = await req('POST', `/api/purchase-requests/${appD.id}/actions/cancel`, { version: appD.version, idempotencyKey: 'cancel-dir-001' }, token);
  assert.equal(cancelRes.status, 409);
});

test('Batch 4+5 (B08/B09/B10/B11/H07/H09): 货位跨仓隔离、跨货位出库作废精确恢复、开关切换无负库存、有库存货位禁删、分货位复盘', async t => {
  const { req, token } = await startServer(t);
  const wh1 = (await req('POST', '/api/warehouses', { name: '货位仓1', kind: 'warehouse', binQtyEnabled: true }, token)).data;
  const wh2 = (await req('POST', '/api/warehouses', { name: '门店仓2', kind: 'store' }, token)).data;
  const binA = (await req('POST', '/api/warehouse-bins', { whId: wh1.id, code: 'A-01' }, token)).data;
  const binB = (await req('POST', '/api/warehouse-bins', { whId: wh1.id, code: 'B-02' }, token)).data;
  const p = (await req('POST', '/api/products', { sku: 'BIN-P1', name: '货位商品', unit: '件', cost: 10, price: 20 }, token)).data;

  // 未分配入 5，货位 A 入 15 → 总 20
  await req('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: '2026-12-20', wh: wh1.id, items: [{ productId: p.id, qty: 5, price: 10 }] }, token);
  await req('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: '2026-12-20', wh: wh1.id, items: [{ productId: p.id, qty: 15, price: 10, bin: binA.code }] }, token);

  // H07：不存在的货位编码拒绝入库；存有 15 件的非默认货位 A 禁止删除
  const badBinIn = await req('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: '2026-12-20', wh: wh1.id, items: [{ productId: p.id, qty: 1, price: 10, bin: 'NO-SUCH-BIN' }] }, token);
  assert.equal(badBinIn.status, 400);
  const delBinA = await req('DELETE', `/api/warehouse-bins/${binA.id}`, undefined, token);
  assert.equal(delBinA.status, 409);

  // B08：门店 2 账号看不到门店/仓 1 的 binStock
  const role2 = (await req('POST', '/api/roles', { name: '二店员', perms: ['prod.view', 'inv.view'] }, token)).data;
  const u2 = (await req('POST', '/api/users', { username: 'store2u', name: '二店员', password: 'Password123!', roleId: role2.id }, token)).data;
  await req('PUT', '/api/settings/store-scopes', { roles: {}, users: { [u2.id]: [wh2.id] } }, token);
  const u2Token = (await req('POST', '/api/login', { username: 'store2u', password: 'Password123!' })).data.token;
  const u2Data = (await req('GET', '/api/data', undefined, u2Token)).data;
  const u2Prod = u2Data.data.products.find(x => x.id === p.id);
  assert.equal(Boolean(u2Prod.binStock && u2Prod.binStock[wh1.id]), false);

  // B09：未指定货位出库 10（扣未分配 5 + 货位A 5）再作废 → 精确恢复 5 + 15！
  const outDoc = (await req('POST', '/api/stockdocs', { dir: 'out', type: '领料出库', date: '2026-12-20', wh: wh1.id, items: [{ productId: p.id, qty: 10 }] }, token)).data;
  const voidRes = await req('POST', `/api/stockdocs/${outDoc.id}/void`, { reason: '测试作废' }, token);
  assert.equal(voidRes.status, 200);
  const stockAfterVoid = (await req('GET', `/api/warehouse-bins/stock?wh=${wh1.id}`, undefined, token)).data;
  const itemAfterVoid = stockAfterVoid.items.find(x => x.productId === p.id);
  const qtyUn = itemAfterVoid.bins.find(b => b.binKey === '__unassigned__')?.qty || 0;
  const qtyA = itemAfterVoid.bins.find(b => b.binKey === binA.id)?.qty || 0;
  assert.equal(qtyUn, 5);
  assert.equal(qtyA, 15);

  // B10：关闭货位管理后出库 10，再重新开启 → 不得产生负数货位！
  await req('PUT', `/api/warehouses/${wh1.id}`, { name: '货位仓1', kind: 'warehouse', binQtyEnabled: false }, token);
  await req('POST', '/api/stockdocs', { dir: 'out', type: '领料出库', date: '2026-12-20', wh: wh1.id, items: [{ productId: p.id, qty: 10 }] }, token);
  await req('PUT', `/api/warehouses/${wh1.id}`, { name: '货位仓1', kind: 'warehouse', binQtyEnabled: true }, token);
  const stockAfterToggle = (await req('GET', `/api/warehouse-bins/stock?wh=${wh1.id}`, undefined, token)).data;
  const itemAfterToggle = stockAfterToggle.items.find(x => x.productId === p.id);
  assert.equal(itemAfterToggle.whQty, 10);
  assert.equal(itemAfterToggle.bins.every(b => b.qty >= 0), true);

  // B11：分货位盘点（同商品两货位）支持复盘确认
  await req('POST', '/api/warehouse-bins/move', { wh: wh1.id, productId: p.id, fromBin: binA.id, toBin: binB.id, qty: 4 }, token);
  const ck = (await req('POST', '/api/checkdocs', { wh: wh1.id, byBin: true, reviewRequired: true, productIds: [p.id] }, token)).data;
  assert.ok(ck.lines.length >= 2);
  const rChk = (await req('POST', '/api/roles', { name: '复盘专员', perms: ['inv.view', 'inv.check', 'inv.checkpost'] }, token)).data;
  await req('POST', '/api/users', { username: 'checker2', name: '复盘员', password: 'Password123!', roleId: rChk.id }, token);
  const chk2Token = (await req('POST', '/api/login', { username: 'checker2', password: 'Password123!' })).data.token;
  const savedCk = (await req('PUT', `/api/checkdocs/${ck.id}`, {
    version: ck.version,
    lines: ck.lines.map(l => ({ productId: l.productId, binId: l.binId, counted: l.book })),
  }, token)).data;
  const revRes = await req('POST', `/api/check-tasks/${ck.id}/review`, {
    version: savedCk.version,
    lines: savedCk.lines.map(l => ({ lineId: l.lineId, productId: l.productId, binId: l.binId, counted: l.book })),
  }, chk2Token);
  assert.equal(revRes.status, 200);
});

test('Batch 1+6+7 (B06/B12/B13/H05/H10/H11/H12): 跨店/无财务权禁付运费、独立运费不增供应商应付、自定义汇率优先、已分摊禁删段、无成本权禁改单价、作废流水不计入月报', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', { currency: { purchase: 'CNY', sales: 'PHP', rate: 8 } }, token);
  const accPhp = (await req('POST', '/api/accounts', { name: 'PHP钱包', kind: 'GCash', currency: 'PHP', opening: 10000 }, token)).data;
  const sup = (await req('POST', '/api/suppliers', { name: '供应商F', contact: '王', phone: '13700001111' }, token)).data;
  const prod = (await req('POST', '/api/products', { sku: 'FP1', name: '运费测试品', unit: '个', supplierPrice: 10, cost: 10, price: 200 }, token)).data;
  const po = (await req('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-20', items: [{ productId: prod.id, qty: 100, price: 10 }] }, token)).data;
  const batch = (await req('POST', '/api/purchase-batches', { name: '测试柜', code: 'BF1', shipMode: '船运' }, token)).data;
  await req('POST', `/api/purchase-batches/${batch.id}/orders`, { orderIds: [po.id], action: 'add' }, token);

  // H11：系统汇率 8，手填汇率 10，800 PHP 必须按 10 换算为 80 CNY（不是 100 CNY）
  const leg = (await req('POST', `/api/purchase-batches/${batch.id}/freight-legs`, {
    stage: 'international', currency: 'PHP', amount: 800, exchangeRate: 10, carrier: '货代X',
  }, token)).data;
  assert.equal(leg.leg.exchangeRate, 10);
  assert.equal(leg.leg.cnyAmount, 80);

  // B12：无财务权限的采购员不能支付运费（403）
  const rPurNoFin = (await req('POST', '/api/roles', { name: '无财务采购', perms: ['purchase', 'inv.cost', 'prod.edit'] }, token)).data;
  await req('POST', '/api/users', { username: 'purnofin', name: '采购员', password: 'Password123!', roleId: rPurNoFin.id }, token);
  const purNoFinToken = (await req('POST', '/api/login', { username: 'purnofin', password: 'Password123!' })).data.token;
  const payDenied = await req('POST', `/api/purchase-batches/${batch.id}/freight-legs/${leg.leg.id}/pay`, { account: accPhp.id, date: '2026-12-20' }, purNoFinToken);
  assert.equal(payDenied.status, 403);

  // H12：无成本权限商品编辑员不能修改 supplierPrice，且 PUT batch 不泄露 freightLegs
  const rNoCost = (await req('POST', '/api/roles', { name: '无成本编辑', perms: ['prod.view', 'prod.edit', 'purchase'] }, token)).data;
  await req('POST', '/api/users', { username: 'nocost1', name: '普通编辑', password: 'Password123!', roleId: rNoCost.id }, token);
  const noCostToken = (await req('POST', '/api/login', { username: 'nocost1', password: 'Password123!' })).data.token;
  await req('PUT', `/api/products/${prod.id}`, { name: '运费测试品', unit: '个', supplierPrice: 999 }, noCostToken);
  const prodCheck = (await req('GET', '/api/data', undefined, token)).data.data.products.find(x => x.id === prod.id);
  assert.equal(prodCheck.supplierPrice, 10);
  const batchUpd = await req('PUT', `/api/purchase-batches/${batch.id}`, { note: '改备注' }, noCostToken);
  assert.equal(batchUpd.status, 200);
  assert.equal('freightLegs' in batchUpd.data, false);

  // B13 + H10：分摊 80 CNY 独立运费后，供应商应付仍为 1000（不是 1080），且禁止直接删除已分摊运费段
  const alloc = await req('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { method: 'amount' }, token);
  assert.equal(alloc.status, 200);
  const delAfterAlloc = await req('DELETE', `/api/purchase-batches/${batch.id}/freight-legs/${leg.leg.id}`, undefined, token);
  assert.equal(delAfterAlloc.status, 409);

  // 付款给供应商 1000 元应正好结清（若多算运费 1080 则不会结清或超付报错）
  const payLeg = await req('POST', `/api/purchase-batches/${batch.id}/freight-legs/${leg.leg.id}/pay`, { account: accPhp.id, date: '2026-12-20' }, token);
  assert.equal(payLeg.status, 200);
  assert.ok(payLeg.data.finance.storeId);
  const paySup = await req('POST', `/api/orders/purchase/${po.id}/pay`, { amount: 1000, date: '2026-12-20', method: '银行转账' }, token);
  assert.equal(paySup.status, 200);
  const paySupExtra = await req('POST', `/api/orders/purchase/${po.id}/pay`, { amount: 1, date: '2026-12-20', method: '银行转账' }, token);
  assert.equal(paySupExtra.status, 400);

  // H05：入库 5 件后作废，全年/月报汇总收入与支出均为 0
  const in5 = (await req('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', date: '2026-12-20', items: [{ productId: prod.id, qty: 5, price: 10 }] }, token)).data;
  await req('POST', `/api/stockdocs/${in5.id}/void`, { reason: '作废测试' }, token);
  const yr = (await req('GET', '/api/reports/material-summary-year?year=2026', undefined, token)).data;
  const dec = yr.months.find(m => m.month === '2026-12');
  const decRow = dec.rows.find(r => r.productId === prod.id);
  assert.equal(decRow.inQ, 0);
  assert.equal(decRow.outQ, 0);
  assert.ok(Array.isArray(dec.byTopCat));
});

test('Re-check Batch 1+2 (R02/R03/R04/R05/R06/R07/R08/R12/R13/R14/M01): 货位防负/调拨作废/区域盘点/小数移位/退货精准行/改行唯一ID/包装单位/跨店隔离/手核禁覆盖/分价不均摊', async t => {
  const { req, token } = await startServer(t);
  const wh1 = (await req('POST', '/api/warehouses', { name: '货位主仓R', binQtyEnabled: true }, token)).data;
  const wh2 = (await req('POST', '/api/warehouses', { name: '货位分仓R', binQtyEnabled: true }, token)).data;
  const bA1 = (await req('POST', '/api/warehouse-bins', { whId: wh1.id, code: 'A-01', name: 'A区01', room: 'A区' }, token)).data;
  const bB1 = (await req('POST', '/api/warehouse-bins', { whId: wh1.id, code: 'B-01', name: 'B区01', room: 'B区' }, token)).data;
  const b2A = (await req('POST', '/api/warehouse-bins', { whId: wh2.id, code: 'C-01', name: 'C区01', room: 'C区' }, token)).data;
  const p = (await req('POST', '/api/products', { sku: 'RC1', name: '复查品1', unit: '件', cost: 10, price: 20, dec: false, units: [{ name: '箱', rate: 10 }] }, token)).data;

  // R02: 入库到 bA1 后移到 bB1，再作废原入库单必须 409 拦截，不能产生 -10 负货位库存
  const in10 = (await req('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wh1.id, date: '2026-12-20', items: [{ productId: p.id, qty: 10, price: 10, bin: bA1.code }] }, token)).data;
  // R14: dec=false 时小数移位必须 400
  const decMove = await req('POST', '/api/warehouse-bins/move', { wh: wh1.id, fromBinId: bA1.id, toBinId: bB1.id, productId: p.id, qty: 1.5 }, token);
  assert.equal(decMove.status, 400);
  const okMove = await req('POST', '/api/warehouse-bins/move', { wh: wh1.id, fromBinId: bA1.id, toBinId: bB1.id, productId: p.id, qty: 10 }, token);
  assert.equal(okMove.status, 200);
  const voidNeg = await req('POST', `/api/stockdocs/${in10.id}/void`, { reason: '应被409拦截' }, token);
  assert.equal(voidNeg.status, 409);

  // R13: byBin + binRoom 过滤盘点必须只包含匹配区域的货位（先在 A区也入 2 件，确保两区都有库存）
  await req('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wh1.id, date: '2026-12-20', items: [{ productId: p.id, qty: 2, price: 10, bin: bA1.code }] }, token);
  const ckZone = (await req('POST', '/api/checkdocs', { wh: wh1.id, byBin: true, binRoom: 'A区', productIds: [p.id] }, token)).data;
  assert.equal(ckZone.lines.length, 1);
  assert.equal(ckZone.lines[0].binId, bA1.id);

  // R03: 调拨出库（wh1 -> wh2）作废后必须精确恢复原货位库存（bA1=2, bB1=10）
  const tr = (await req('POST', '/api/transfers', { from: wh1.id, to: wh2.id, date: '2026-12-20', items: [{ productId: p.id, qty: 4 }] }, token)).data;
  assert.ok(Array.isArray(tr.items[0].fromBinAlloc) && tr.items[0].fromBinAlloc.length > 0);
  const trVoid = await req('POST', `/api/transfers/${tr.id}/void`, { reason: '作废调拨' }, token);
  assert.equal(trVoid.status, 200);
  const dAfterTr = (await req('GET', '/api/data', undefined, token)).data.data;
  const pAfterTr = dAfterTr.products.find(x => x.id === p.id);
  assert.equal(pAfterTr.binStock[wh1.id][bA1.id], 2);
  assert.equal(pAfterTr.binStock[wh1.id][bB1.id], 10);

  // M01: 需求单位名称与另一单位编码冲突必须 409
  const du1 = (await req('POST', '/api/demand-units', { code: 'DU-X1', name: '一车间X' }, token)).data;
  const duConflict = await req('POST', '/api/demand-units', { code: 'DU-X2', name: 'DU-X1' }, token);
  assert.equal(duConflict.status, 409);

  // R05: 采购申请插入新行不传 lineId 不得复用旧位置 lineId 导致重复
  const req1Res = await req('POST', '/api/purchase-requests', {
    purpose: '复查改行测试', demandUnitId: du1.id, idempotencyKey: 'rc-pr-0001',
    items: [{ productId: p.id, qty: 10, unit: '件', estimatedPrice: 10, planMonth: '2026-10' }],
  }, token);
  assert.equal(req1Res.status, 200, JSON.stringify(req1Res.data));
  const req1 = req1Res.data;
  const oldLid = req1.items[0].lineId;
  const reqUpd = (await req('PUT', `/api/purchase-requests/${req1.id}`, {
    version: req1.version,
    idempotencyKey: 'rc-pr-upd-01',
    purpose: '复查改行测试',
    items: [
      { productId: p.id, qty: 5, unit: '件', estimatedPrice: 10, planMonth: '2026-10' }, // 插入到第0位的新行
      { lineId: oldLid, productId: p.id, qty: 10, unit: '件', estimatedPrice: 10, planMonth: '2026-10' },
    ],
  }, token)).data;
  assert.notEqual(reqUpd.items[0].lineId, reqUpd.items[1].lineId);
  assert.equal(reqUpd.items[1].lineId, oldLid);

  // 审批人（用于批准 req1 / reqOct / reqNov）
  const rApp = (await req('POST', '/api/roles', { name: '复查审批员', perms: ['purchase.request.approve', 'purchase.request'] }, token)).data;
  await req('POST', '/api/users', { username: 'rcappr1', name: '复查审', password: 'Password123!', roleId: rApp.id }, token);
  const apprToken = (await req('POST', '/api/login', { username: 'rcappr1', password: 'Password123!' })).data.token;
  const approvePr = async (prObj, key) => {
    const s = (await req('POST', `/api/purchase-requests/${prObj.id}/actions/submit`, { version: prObj.version, idempotencyKey: `submit-${key}-01`, steps: [{ name: '审', approvers: ['rcappr1'], mode: 'all' }] }, token)).data;
    return (await req('POST', `/api/purchase-requests/${prObj.id}/actions/approve`, { version: s.version, idempotencyKey: `approve-${key}-01` }, apprToken)).data;
  };
  await approvePr(reqUpd, 'req1');

  // R06: match-preview 包装单位换算（2箱=20件）+ 看板返回基本单位 unit='件'
  const mp = await req('POST', '/api/purchase-plans/match-preview', {
    rows: [{ productId: p.id, qty: 2, unit: '箱', planNo: req1.no }],
  }, token);
  assert.equal(mp.status, 200);
  assert.equal(mp.data.results[0].qty, 20);
  const brd0 = (await req('GET', '/api/reports/purchase-plan-board?year=2026', undefined, token)).data;
  const brdLine = brd0.lines.find(l => l.requestId === req1.id);
  assert.equal(brdLine.unit, '件');

  // R04 + R08 + R12: 双行不同价采购单收货、手核禁覆盖明确PO入库、退货按 srcLine 精准冲回
  const sup = (await req('POST', '/api/suppliers', { name: '供应商R', contact: '李', phone: '13800002222' }, token)).data;
  const reqOctRaw = (await req('POST', '/api/purchase-requests', { purpose: '10月计划', demandUnitId: du1.id, idempotencyKey: 'rc-pr-oct-01', items: [{ productId: p.id, qty: 10, unit: '件', estimatedPrice: 10, planMonth: '2026-10' }] }, token)).data;
  const reqNovRaw = (await req('POST', '/api/purchase-requests', { purpose: '11月计划', demandUnitId: du1.id, idempotencyKey: 'rc-pr-nov-01', items: [{ productId: p.id, qty: 10, unit: '件', estimatedPrice: 50, planMonth: '2026-11' }] }, token)).data;
  const reqOct = await approvePr(reqOctRaw, 'oct');
  const reqNov = await approvePr(reqNovRaw, 'nov');
  const po = (await req('POST', '/api/purchase-requests/convert', {
    supplierId: sup.id, idempotencyKey: 'conv-r04-r12-01',
    sources: [
      { requestId: reqOct.id, lineId: reqOct.items[0].lineId, version: reqOct.version, qty: 10 },
      { requestId: reqNov.id, lineId: reqNov.items[0].lineId, version: reqNov.version, qty: 10 },
    ],
  }, token)).data;
  await req('POST', `/api/orders/purchase/${po.id}/approve`, {}, token);
  const rcvDoc = (await req('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', date: '2026-11-15',
    srcOrderKind: 'purchase', srcOrderId: po.id,
    items: [
      { productId: p.id, qty: 10, unit: '件', price: 10, sourceLineId: po.items[0].lineId },
      { productId: p.id, qty: 10, unit: '件', price: 50, sourceLineId: po.items[1].lineId },
    ],
  }, token)).data;
  const brdAfterRcv = (await req('GET', '/api/reports/purchase-plan-board?year=2026', undefined, token)).data;
  const octL = brdAfterRcv.lines.find(l => l.requestId === reqOct.id);
  const novL = brdAfterRcv.lines.find(l => l.requestId === reqNov.id);
  // R12: 两行不同单价 10 与 50，到货金额应分别是 100 与 500，而不是各 300
  assert.equal(octL.actualAmount, 100);
  assert.equal(novL.actualAmount, 500);

  // R08: 禁止手动核销覆盖已有关联 PO 的入库单（409）
  const overwriteRes = await req('POST', '/api/purchase-plans/reconcile', {
    stockDocId: rcvDoc.id,
    allocations: [{ planId: reqOct.id, planLineId: reqOct.items[0].lineId, productId: p.id, qty: 5 }],
  }, token);
  assert.equal(overwriteRes.status, 409);

  // R04: 退回第 2 行（11月计划那行，srcLine=1）4 件，必须只冲回 11 月（novL=6），不误冲 10 月（octL=10）
  const ret = await req('POST', '/api/orders/purchaseReturn', {
    partyId: sup.id, srcId: po.id, date: '2026-11-20',
    items: [{ productId: p.id, qty: 4, unit: '件', price: 50, srcLine: 1 }],
  }, token);
  assert.equal(ret.status, 200);
  const retPost = await req('POST', `/api/orders/purchaseReturn/${ret.data.id}/post`, { note: 'R04精准行退货' }, token);
  assert.equal(retPost.status, 200, JSON.stringify(retPost.data));
  const brdAfterRet = (await req('GET', '/api/reports/purchase-plan-board?year=2026', undefined, token)).data;
  assert.equal(brdAfterRet.lines.find(l => l.requestId === reqOct.id).arrivedQty, 10);
  assert.equal(brdAfterRet.lines.find(l => l.requestId === reqNov.id).arrivedQty, 6);
});

test('Re-check Batch 3+4 (R09/R10/R11/R01/M03/M06): 跨店合批隔离、运费汇率快照不漂移、已分摊禁加段与金额一致校验、静态护栏', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', { currency: { purchase: 'CNY', sales: 'PHP', rate: 8 } }, token);
  const whS1 = (await req('POST', '/api/warehouses', { name: '门店A仓' }, token)).data;
  const whS2 = (await req('POST', '/api/warehouses', { name: '门店B仓' }, token)).data;
  const rS2 = (await req('POST', '/api/roles', { name: '门店B专员', perms: ['purchase', 'prod.view', 'inv.view'] }, token)).data;
  const uS2 = (await req('POST', '/api/users', { username: 'storeb1', name: 'B店员', password: 'Password123!', roleId: rS2.id }, token)).data;
  await req('PUT', '/api/settings/store-scopes', { roles: {}, users: { [uS2.id]: [whS2.id] } }, token);
  const s2Token = (await req('POST', '/api/login', { username: 'storeb1', password: 'Password123!' })).data.token;

  const sup = (await req('POST', '/api/suppliers', { name: '供应商R3', contact: '赵', phone: '13600003333' }, token)).data;
  const prod = (await req('POST', '/api/products', { sku: 'FR3', name: '合批隔离品', unit: '个', supplierPrice: 10, cost: 10, price: 200 }, token)).data;
  const po1 = (await req('POST', '/api/orders/purchase', { partyId: sup.id, wh: whS1.id, date: '2026-12-20', items: [{ productId: prod.id, qty: 10, price: 10 }] }, token)).data;
  const batch = (await req('POST', '/api/purchase-batches', { name: 'A店合批', code: 'BA1', shipMode: '船运' }, token)).data;
  await req('POST', `/api/purchase-batches/${batch.id}/orders`, { orderIds: [po1.id], action: 'add' }, token);

  // R09: B店用户 GET /api/data 不能看到 A店的合批
  const s2Data = (await req('GET', '/api/data', undefined, s2Token)).data.data;
  assert.equal((s2Data.purchaseBatches || []).some(b => b.id === batch.id), false);

  // R10: 支付 800 PHP（手填汇率 10 -> 80 CNY）后修改系统汇率为 12，历史流水与账户余额仍按 10 计（不漂移）
  const accPhp = (await req('POST', '/api/accounts', { name: 'PHP测试账户', kind: 'GCash', currency: 'PHP', opening: 0 }, token)).data;
  const leg = (await req('POST', `/api/purchase-batches/${batch.id}/freight-legs`, {
    stage: 'international', currency: 'PHP', amount: 800, exchangeRate: 10, carrier: '货代Y',
  }, token)).data.leg;
  const payRes = await req('POST', `/api/purchase-batches/${batch.id}/freight-legs/${leg.id}/pay`, { account: accPhp.id, date: '2026-12-20' }, token);
  assert.equal(payRes.status, 200);
  assert.equal(payRes.data.finance.exchangeRate, 10);
  await req('PUT', '/api/settings', { currency: { purchase: 'CNY', sales: 'PHP', rate: 12 } }, token);
  const balRes = await req('GET', '/api/accounts/balances', undefined, token);
  assert.equal(balRes.status, 200);
  assert.equal(Number(balRes.data[accPhp.id]), -80);

  // R11: 存在运费段时手填不一致的 freight 必须 400；分摊后再新增运费段必须 409
  const badAlloc = await req('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { method: 'amount', freight: 999 }, token);
  assert.equal(badAlloc.status, 400);
  const okAlloc = await req('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { method: 'amount' }, token);
  assert.equal(okAlloc.status, 200);
  const addAfterAlloc = await req('POST', `/api/purchase-batches/${batch.id}/freight-legs`, {
    stage: 'domestic', currency: 'CNY', amount: 50, carrier: '顺丰',
  }, token);
  assert.equal(addAfterAlloc.status, 409);

  // R01 / M03 / M06 静态护栏校验
  const html = fs.readFileSync(path.join(root, 'src', 'index.html'), 'utf8');
  const tunnelJs = fs.readFileSync(path.join(root, 'cloud', 'tunnel.js'), 'utf8');
  assert.ok(html.includes('const lineKey = l => l.lineId'), 'R01: checkOpen 必须按 lineId/binId 建键');
  assert.ok(html.includes('docManualReconcileModal'), 'M03: 入库单详情必须提供手动核销入口');
  assert.ok(tunnelJs.includes('100 * 1024 * 1024'), 'M06: tunnel.js 备份路由必须放宽至 100MB');
});

test('Re-check2 Batch 1+2+3 (B02/B03/B04/B05/B06/H01/H02/H04/M04): 维修作废恢复货位/错货位导入拒绝/主档区域优先/跨店核销拦截/PO追溯防覆盖/非采购禁手核/批次跨店写403/银行对账锁定汇率/分摊精确到分', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', { currency: { purchase: 'CNY', sales: 'PHP', rate: 8 } }, token);
  const wh1 = (await req('POST', '/api/warehouses', { name: '货位总仓2', binQtyEnabled: true }, token)).data;
  const whB = (await req('POST', '/api/warehouses', { name: 'B门店仓2' }, token)).data;
  const bA = (await req('POST', '/api/warehouse-bins', { whId: wh1.id, code: 'A-01', room: 'A区' }, token)).data;
  const bB = (await req('POST', '/api/warehouse-bins', { whId: wh1.id, code: 'B-01', room: 'B区' }, token)).data;
  const bC1 = (await req('POST', '/api/warehouse-bins', { whId: wh1.id, code: 'C-1', room: 'D区' }, token)).data;
  const bC2 = (await req('POST', '/api/warehouse-bins', { whId: wh1.id, code: 'C-2', room: 'C区' }, token)).data;
  const p = (await req('POST', '/api/products', { sku: 'RC2-1', name: '二轮复查品', unit: '件', cost: 10, price: 20 }, token)).data;

  // B02: A=12, B=8 -> 维修领料 14 件 -> 作废维修单必须精确恢复 A=12, B=8, 未分配=0
  await req('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wh1.id, date: '2026-12-20', items: [{ productId: p.id, qty: 12, price: 10, bin: bA.code }] }, token);
  await req('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wh1.id, date: '2026-12-20', items: [{ productId: p.id, qty: 8, price: 10, bin: bB.code }] }, token);
  const rep = (await req('POST', '/api/repairs', {
    wh: wh1.id, date: '2026-12-20', deviceName: '空压机', faultDesc: '异响',
    parts: [{ productId: p.id, qty: 14, price: 20 }],
  }, token)).data;
  const repVoid = await req('POST', `/api/repairs/${rep.id}/void`, { reason: '测试作废恢复货位' }, token);
  assert.equal(repVoid.status, 200);
  const pAfterRep = (await req('GET', '/api/data', undefined, token)).data.data.products.find(x => x.id === p.id);
  assert.equal(pAfterRep.binStock[wh1.id][bA.id], 12);
  assert.equal(pAfterRep.binStock[wh1.id][bB.id], 8);
  assert.equal(pAfterRep.binStock[wh1.id].__unassigned__ || 0, 0);

  // H04: C-1 主档归属 D区、C-2 归属 C区 -> 按 C区盘点只能出现 C-2，不能因编码前缀混入 C-1
  await req('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wh1.id, date: '2026-12-20', items: [{ productId: p.id, qty: 3, price: 10, bin: bC1.code }, { productId: p.id, qty: 5, price: 10, bin: bC2.code }] }, token);
  const ckC = (await req('POST', '/api/checkdocs', { wh: wh1.id, byBin: true, binRoom: 'C区', productIds: [p.id] }, token)).data;
  assert.equal(ckC.lines.length, 1);
  assert.equal(ckC.lines[0].binId, bC2.id);

  // H01: 分货位盘点导入缺货位或错误货位必须 400 拒绝
  const impNoBin = await req('POST', `/api/check-tasks/${ckC.id}/import`, { version: ckC.version, rows: [{ code: p.sku, counted: 5 }] }, token);
  assert.equal(impNoBin.status, 400);
  const impBadBin = await req('POST', `/api/check-tasks/${ckC.id}/import`, { version: ckC.version, rows: [{ code: p.sku, bin: 'NO-SUCH-BIN', counted: 5 }] }, token);
  assert.equal(impBadBin.status, 400);

  // B03 + B04 + H02: 跨店计划核销拦截、PO追溯防覆盖、其他入库禁手动核销、重复手动核销拦截
  const duA = (await req('POST', '/api/demand-units', { code: 'DU-SA', name: 'A店需求部', storeId: wh1.id }, token)).data;
  const rApp = (await req('POST', '/api/roles', { name: '二轮审', perms: ['purchase.request.approve', 'purchase.request'] }, token)).data;
  await req('POST', '/api/users', { username: 'r2appr', name: '审2', password: 'Password123!', roleId: rApp.id }, token);
  const apprTk = (await req('POST', '/api/login', { username: 'r2appr', password: 'Password123!' })).data.token;
  const mkPr = async (pm, key) => {
    const pr = (await req('POST', '/api/purchase-requests', { purpose: '计划' + pm, demandUnitId: duA.id, idempotencyKey: key, items: [{ productId: p.id, qty: 10, unit: '件', estimatedPrice: 10, planMonth: pm }] }, token)).data;
    const s = (await req('POST', `/api/purchase-requests/${pr.id}/actions/submit`, { version: pr.version, idempotencyKey: 'sub-' + key, steps: [{ name: '审', approvers: ['r2appr'], mode: 'all' }] }, token)).data;
    return (await req('POST', `/api/purchase-requests/${pr.id}/actions/approve`, { version: s.version, idempotencyKey: 'app-' + key }, apprTk)).data;
  };
  const prJan = await mkPr('2026-01', 'r2-pr-jan-01');
  const prFeb = await mkPr('2026-02', 'r2-pr-feb-01');

  // B03: B店入库预览与手动核销不得冲 A店计划
  const mpB = await req('POST', '/api/purchase-plans/match-preview', { rows: [{ productId: p.id, qty: 4, wh: whB.id }] }, token);
  assert.equal(mpB.data.results[0].candidates.length, 0);
  const inB = (await req('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', wh: whB.id, date: '2026-12-20', items: [{ productId: p.id, qty: 4, price: 10 }] }, token)).data;
  const crossRec = await req('POST', '/api/purchase-plans/reconcile', { stockDocId: inB.id, allocations: [{ requestId: prJan.id, requestLineId: prJan.items[0].lineId, qty: 4 }] }, token);
  assert.equal(crossRec.status, 403);

  // H02: 其他入库调用手动核销必须 400
  const otherIn = (await req('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wh1.id, date: '2026-12-20', items: [{ productId: p.id, qty: 3, price: 10, bin: bA.code }] }, token)).data;
  const otherRec = await req('POST', '/api/purchase-plans/reconcile', { stockDocId: otherIn.id, allocations: [{ requestId: prJan.id, requestLineId: prJan.items[0].lineId, qty: 3 }] }, token);
  assert.equal(otherRec.status, 400);

  // B04: PO 关联 1 月计划，入库时传 2 月 planAllocations 必须 409 拒绝
  const sup = (await req('POST', '/api/suppliers', { name: '供应商R2', contact: '周', phone: '13900004444' }, token)).data;
  const po = (await req('POST', '/api/purchase-requests/convert', { supplierId: sup.id, idempotencyKey: 'r2-conv-01', sources: [{ requestId: prJan.id, lineId: prJan.items[0].lineId, version: prJan.version, qty: 5 }] }, token)).data;
  await req('POST', `/api/orders/purchase/${po.id}/approve`, {}, token);
  const badOverride = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', wh: wh1.id, date: '2026-12-20', srcOrderKind: 'purchase', srcOrderId: po.id,
    items: [{ productId: p.id, qty: 3, price: 10, bin: bA.code, sourceLineId: po.items[0].lineId }],
    planAllocations: [{ requestId: prFeb.id, requestLineId: prFeb.items[0].lineId, qty: 3 }],
  }, token);
  assert.equal(badOverride.status, 409);

  // B05: 受限 B 店用户新建采购单关联 A 店批次必须 403
  const batchA = (await req('POST', '/api/purchase-batches', { name: 'A店批', code: 'BA-R2', shipMode: '船运' }, token)).data;
  const poA = (await req('POST', '/api/orders/purchase', { partyId: sup.id, storeId: wh1.id, date: '2026-12-20', items: [{ productId: p.id, qty: 2, price: 10 }] }, token)).data;
  await req('POST', `/api/purchase-batches/${batchA.id}/orders`, { orderIds: [poA.id], action: 'add' }, token);
  const rStoreB = (await req('POST', '/api/roles', { name: 'B店采购', perms: ['purchase', 'prod.view', 'inv.view'] }, token)).data;
  const uStoreB = (await req('POST', '/api/users', { username: 'bpur2', name: 'B采购', password: 'Password123!', roleId: rStoreB.id }, token)).data;
  await req('PUT', '/api/settings/store-scopes', { roles: {}, users: { [uStoreB.id]: [whB.id] } }, token);
  const bToken = (await req('POST', '/api/login', { username: 'bpur2', password: 'Password123!' })).data.token;
  const crossBatchPo = await req('POST', '/api/orders/purchase', { partyId: sup.id, storeId: whB.id, batchId: batchA.id, date: '2026-12-20', items: [{ productId: p.id, qty: 1, price: 10 }] }, bToken);
  assert.equal(crossBatchPo.status, 403);

  // B06 + M04: 800 PHP @ 手工汇率 10 -> 80 CNY；系统汇率改为 5 后银行对账 80 CNY 仍精确勾对 200；分摊 80.01 返回 400
  const accPhp = (await req('POST', '/api/accounts', { name: 'PHP对账账户', kind: 'GCash', currency: 'PHP', opening: 0 }, token)).data;
  const leg = (await req('POST', `/api/purchase-batches/${batchA.id}/freight-legs`, { stage: 'international', currency: 'PHP', amount: 800, exchangeRate: 10, carrier: '货代Z' }, token)).data.leg;
  const payLeg = await req('POST', `/api/purchase-batches/${batchA.id}/freight-legs/${leg.id}/pay`, { account: accPhp.id, date: '2026-12-20' }, token);
  assert.equal(payLeg.status, 200);
  await req('PUT', '/api/settings', { currency: { purchase: 'CNY', sales: 'PHP', rate: 5 } }, token);
  const stmt = (await req('POST', '/api/bank-statements', {
    account: accPhp.id, name: '对账单R2', idempotencyKey: 'r2-stmt-001',
    rows: [{ externalId: 'EXT-80-01', date: '2026-12-20', type: 'expense', amount: 80 }],
  }, token)).data;
  const mRes = await req('POST', `/api/bank-statements/${stmt.id}/match`, {
    version: stmt.version, rowId: stmt.rows[0].id, financeIds: [payLeg.data.finance.id], idempotencyKey: 'r2-match-01',
  }, token);
  assert.equal(mRes.status, 200, JSON.stringify(mRes.data));
  assert.equal(mRes.data.rows[0].status, '已勾对');
  // M04: 80.01 差一分钱必须 400
  const allocCent = await req('POST', `/api/purchase-batches/${batchA.id}/allocate-freight`, { method: 'amount', freight: 80.01 }, token);
  assert.equal(allocCent.status, 400);
});

test('Re-check2 Batch 4+5 (B07/H03/H05/M06): 指定入库行分价核销/部分货位盘点不标账实一致/年报大类归集对齐/云备份旧网关20MB放行', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/categories', { list: ['二十七、工具', '二十七、工具/270104-剪刀'] }, token);
  const wh1 = (await req('POST', '/api/warehouses', { name: '货位仓4', binQtyEnabled: true }, token)).data;
  const bA = (await req('POST', '/api/warehouse-bins', { whId: wh1.id, code: 'Z-01', room: 'Z区' }, token)).data;
  const bB = (await req('POST', '/api/warehouse-bins', { whId: wh1.id, code: 'Y-01', room: 'Y区' }, token)).data;
  const p = (await req('POST', '/api/products', { sku: 'RC4-1', name: '剪刀R4', category: '270104-剪刀', unit: '把', cost: 10, price: 20 }, token)).data;

  // B07: 同入库单第 0 行 1 件@10、第 1 行 1 件@50；只手核第 1 行 -> 计划内 50、计划外 10；再次手核同一单必须 409
  const du = (await req('POST', '/api/demand-units', { code: 'DU-R4', name: '四车间' }, token)).data;
  const rApp = (await req('POST', '/api/roles', { name: '四轮审', perms: ['purchase.request.approve', 'purchase.request'] }, token)).data;
  await req('POST', '/api/users', { username: 'r4appr', name: '审4', password: 'Password123!', roleId: rApp.id }, token);
  const apprTk = (await req('POST', '/api/login', { username: 'r4appr', password: 'Password123!' })).data.token;
  const pr0 = (await req('POST', '/api/purchase-requests', { purpose: '分价测试', demandUnitId: du.id, idempotencyKey: 'r4-pr-0001', items: [{ productId: p.id, qty: 1, unit: '把', estimatedPrice: 50, planMonth: '2026-12' }] }, token)).data;
  const sub = (await req('POST', `/api/purchase-requests/${pr0.id}/actions/submit`, { version: pr0.version, idempotencyKey: 'r4-sub-001', steps: [{ name: '审', approvers: ['r4appr'], mode: 'all' }] }, token)).data;
  const pr = (await req('POST', `/api/purchase-requests/${pr0.id}/actions/approve`, { version: sub.version, idempotencyKey: 'r4-app-001' }, apprTk)).data;

  const doc2 = (await req('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', wh: wh1.id, date: '2026-12-20',
    items: [
      { productId: p.id, qty: 1, price: 10, bin: bA.code },
      { productId: p.id, qty: 1, price: 50, bin: bA.code },
    ],
  }, token)).data;
  // 先清空可能自动核销的（这里因为没有 PO 且只有 1 个计划，会自动核销；所以建第二个计划使之歧义不自动核销，或检验手工指定 itemIdx=1）
  // 改用另建商品 p2 与两个计划触发歧义，确保不自动核销后再手动指定 itemIdx=1
  const p2 = (await req('POST', '/api/products', { sku: 'RC4-2', name: '分价专用品', unit: '件', cost: 10, price: 20 }, token)).data;
  const prA0 = (await req('POST', '/api/purchase-requests', { purpose: 'A', demandUnitId: du.id, idempotencyKey: 'r4-pra-001', items: [{ productId: p2.id, qty: 1, unit: '件', estimatedPrice: 50, planMonth: '2026-11' }] }, token)).data;
  const prA = (await req('POST', `/api/purchase-requests/${prA0.id}/actions/approve`, { version: (await req('POST', `/api/purchase-requests/${prA0.id}/actions/submit`, { version: prA0.version, idempotencyKey: 'r4-suba-01', steps: [{ name: '审', approvers: ['r4appr'], mode: 'all' }] }, token)).data.version, idempotencyKey: 'r4-appa-01' }, apprTk)).data;
  const prB0 = (await req('POST', '/api/purchase-requests', { purpose: 'B', demandUnitId: du.id, idempotencyKey: 'r4-prb-001', items: [{ productId: p2.id, qty: 1, unit: '件', estimatedPrice: 50, planMonth: '2026-12' }] }, token)).data;
  await req('POST', `/api/purchase-requests/${prB0.id}/actions/approve`, { version: (await req('POST', `/api/purchase-requests/${prB0.id}/actions/submit`, { version: prB0.version, idempotencyKey: 'r4-subb-01', steps: [{ name: '审', approvers: ['r4appr'], mode: 'all' }] }, token)).data.version, idempotencyKey: 'r4-appb-01' }, apprTk);
  const docSplit = (await req('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', wh: wh1.id, date: '2026-12-20',
    items: [
      { productId: p2.id, qty: 1, price: 10, bin: bA.code },
      { productId: p2.id, qty: 1, price: 50, bin: bA.code },
    ],
  }, token)).data;
  const recLine2 = await req('POST', '/api/purchase-plans/reconcile', {
    stockDocId: docSplit.id,
    allocations: [{ requestId: prA.id, requestLineId: prA.items[0].lineId, itemIdx: 1, qty: 1 }],
  }, token);
  assert.equal(recLine2.status, 200, JSON.stringify(recLine2.data));
  // 重复手动核销同一入库单必须 409
  const recDup = await req('POST', '/api/purchase-plans/reconcile', {
    stockDocId: docSplit.id,
    allocations: [{ requestId: prA.id, requestLineId: prA.items[0].lineId, itemIdx: 0, qty: 1 }],
  }, token);
  assert.equal(recDup.status, 409);
  const brd = (await req('GET', '/api/reports/purchase-plan-board?year=2026', undefined, token)).data;
  const lineA = brd.lines.find(l => l.requestId === prA.id);
  assert.equal(lineA.actualAmount, 50, '指定核销第2行(50元)时计划内到货金额必须为50');
  const unpP2 = brd.unplanned.items.filter(u => u.productId === p2.id);
  assert.equal(unpP2.reduce((s, x) => s + x.amount, 0), 10, '未核销的第1行(10元)必须归入计划外金额10');

  // H03 + M06: Z区 5 件 + Y区 15 件 -> 只盘 Z区 5 件（实盘5）-> 不得标为「账实一致」，须标「部分盘点（未全覆盖）」；且年报将 270104-剪刀归入「二十七、工具」
  await req('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wh1.id, date: '2026-12-20', items: [{ productId: p.id, qty: 3, price: 10, bin: bA.code }, { productId: p.id, qty: 15, price: 10, bin: bB.code }] }, token);
  const ckZ = (await req('POST', '/api/checkdocs', { wh: wh1.id, byBin: true, binRoom: 'Z区', productIds: [p.id] }, token)).data;
  await req('POST', `/api/checkdocs/${ckZ.id}/post`, { version: ckZ.version, lines: [{ lineId: ckZ.lines[0].lineId, productId: p.id, binId: bA.id, counted: ckZ.lines[0].book }] }, token);
  const yr = (await req('GET', `/api/reports/material-summary-year?year=2026&wh=${wh1.id}`, undefined, token)).data;
  const dec = yr.months.find(m => m.month === '2026-12');
  const pRow = dec.rows.find(r => r.productId === p.id);
  assert.notEqual(pRow.checkStatus, '账实一致', '仅盘点部分货位不得标为全仓账实一致');
  assert.match(pRow.checkStatus, /部分盘点/);
  assert.ok(dec.byTopCat.some(c => c.topCat === '二十七、工具'), 'M06: 年报大类汇总应与单月 topCatOf 一致，将 270104-剪刀归入二十七、工具');

  // H05: 确认 /api/cloud/download/:id 命中备份大文件正则
  const serverJs = fs.readFileSync(path.join(root, 'src', 'server.js'), 'utf8');
  const mRe = serverJs.match(/const isBackupPath = (\/.*\/i)\.test/);
  assert.ok(mRe, 'server.js 应定义 isBackupPath');
  const re = eval(mRe[1]);
  assert.equal(re.test('/api/cloud/download/bk-20261221'), true);
  assert.equal(re.test('/api/local-backups/file.db'), true);
  assert.equal(re.test('/large'), false);
});

test('Final Re-check (F02/F03/F04/F05/F06/F07/F08/F09/F10/F11): 全量业务行为回归', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', { currency: { purchase: 'CNY', sales: 'PHP', rate: 8 } }, token);
  const whA = (await req('POST', '/api/warehouses', { name: 'F总仓A', kind: 'warehouse', binQtyEnabled: true }, token)).data;
  const whB = (await req('POST', '/api/warehouses', { name: 'F门店仓B', kind: 'store' }, token)).data;
  const whDept = (await req('POST', '/api/warehouses', { name: 'F车间二级仓', kind: 'dept', binQtyEnabled: true }, token)).data;
  const bC = (await req('POST', '/api/warehouse-bins', { whId: whDept.id, code: 'C-01', room: 'C区' }, token)).data;
  const bD = (await req('POST', '/api/warehouse-bins', { whId: whDept.id, code: 'D-01', room: 'D区' }, token)).data;
  const bA1 = (await req('POST', '/api/warehouse-bins', { whId: whA.id, code: 'A-01', room: 'A区' }, token)).data;
  const p = (await req('POST', '/api/products', { sku: 'FP-01', name: '终审品', unit: '件', cost: 10, price: 20, units: [{ name: '箱', rate: 10 }] }, token)).data;

  // F05: 车间二级仓 C区5件、D区15件 -> 仅盘点 C区实盘5件 -> 车间总表 siteCheckStatus='部分盘点'；若实盘4件 -> '存在差异'（绝非账实一致）
  await req('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: whDept.id, date: '2026-12-20', items: [{ productId: p.id, qty: 5, price: 10, bin: bC.code }, { productId: p.id, qty: 15, price: 10, bin: bD.code }] }, token);
  const ckPart1 = (await req('POST', '/api/checkdocs', { wh: whDept.id, byBin: true, binRoom: 'C区', productIds: [p.id] }, token)).data;
  await req('POST', `/api/checkdocs/${ckPart1.id}/post`, { version: ckPart1.version, lines: [{ lineId: ckPart1.lines[0].lineId, productId: p.id, binId: bC.id, counted: 5 }] }, token);
  const ds1 = (await req('GET', '/api/reports/dept-stock?to=2026-12-22', undefined, token)).data;
  const site1 = ds1.sites.find(s => s.whId === whDept.id);
  assert.equal(site1.siteCheckStatus, '部分盘点', 'F05: 部分盘点一致时车间总表不得标为账实一致');
  const ckPart2 = (await req('POST', '/api/checkdocs', { wh: whDept.id, byBin: true, binRoom: 'C区', productIds: [p.id] }, token)).data;
  await req('POST', `/api/checkdocs/${ckPart2.id}/post`, { version: ckPart2.version, lines: [{ lineId: ckPart2.lines[0].lineId, productId: p.id, binId: bC.id, counted: 4 }] }, token);
  const ds2 = (await req('GET', '/api/reports/dept-stock?to=2026-12-22', undefined, token)).data;
  assert.equal(ds2.sites.find(s => s.whId === whDept.id).siteCheckStatus, '存在差异', 'F05: 部分盘点盘亏时车间总表必须标为存在差异');

  // F06: 完整全货位盘点（20/20 -> 账实一致），随后正常采购入库 2 件 -> 历史盘点仍保持「账实一致」，不得变「部分盘点」
  await req('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: whA.id, date: '2026-12-20', items: [{ productId: p.id, qty: 20, price: 10, bin: bA1.code }] }, token);
  const ckFull = (await req('POST', '/api/checkdocs', { wh: whA.id, byBin: true, productIds: [p.id] }, token)).data;
  await req('POST', `/api/checkdocs/${ckFull.id}/post`, { version: ckFull.version, lines: ckFull.lines.map(l => ({ lineId: l.lineId, productId: l.productId, binId: l.binId, counted: l.book })) }, token);
  await req('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', wh: whA.id, date: '2026-12-21', items: [{ productId: p.id, qty: 2, price: 10, bin: bA1.code }] }, token);
  const yrF06 = (await req('GET', `/api/reports/material-summary-year?year=2026&wh=${whA.id}`, undefined, token)).data;
  const rowF06 = yrF06.months.find(m => m.month === '2026-12').rows.find(r => r.productId === p.id);
  assert.equal(rowF06.checkStatus, '账实一致', 'F06: 完整盘点后正常入库不得篡改历史盘点结论为部分盘点');

  // F08: 手工申请 2 箱（1箱=10件）未传 origQty -> origQty 必须为 2（不是 20）
  const duA = (await req('POST', '/api/demand-units', { code: 'DU-FA', name: 'A店车间', storeId: whA.id }, token)).data;
  const rApp = (await req('POST', '/api/roles', { name: '终审员', perms: ['purchase.request.approve', 'purchase.request'] }, token)).data;
  await req('POST', '/api/users', { username: 'fappr', name: '终审', password: 'Password123!', roleId: rApp.id }, token);
  const apprTk = (await req('POST', '/api/login', { username: 'fappr', password: 'Password123!' })).data.token;
  const prRaw = (await req('POST', '/api/purchase-requests', {
    purpose: '包装单位手工申请', demandUnitId: duA.id, idempotencyKey: 'f08-pr-0001',
    items: [{ productId: p.id, qty: 2, unit: '箱', estimatedPrice: 100, planMonth: '2026-12' }],
  }, token)).data;
  assert.equal(prRaw.items[0].origQty, 2, 'F08: 手工申请 2 箱原需求数量应为 2');
  assert.equal(prRaw.items[0].qty, 20, 'F08: 换算后基本数量应为 20');
  const prSub = (await req('POST', `/api/purchase-requests/${prRaw.id}/actions/submit`, { version: prRaw.version, idempotencyKey: 'f08-sub-001', steps: [{ name: '审', approvers: ['fappr'], mode: 'all' }] }, token)).data;
  const prA = (await req('POST', `/api/purchase-requests/${prRaw.id}/actions/approve`, { version: prSub.version, idempotencyKey: 'f08-app-001' }, apprTk)).data;
  // F04-1: /api/data 必须下发已批准的 purchaseRequests，导入窗口才能触发 match-preview
  const dataF04 = (await req('GET', '/api/data', undefined, token)).data.data;
  assert.ok((dataF04.purchaseRequests || []).some(pr => pr.id === prA.id && pr.status === '批准'), 'F04-1: /api/data 应下发 purchaseRequests');

  // F02: B 店入库指定 A 店 planNo 必须 403；A 店计划转 PO 向 B 店仓库收货必须 403
  const crossPlanNo = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', wh: whB.id, date: '2026-12-21', planNo: prA.no,
    items: [{ productId: p.id, qty: 4, price: 10 }],
  }, token);
  assert.equal(crossPlanNo.status, 403, 'F02: 指定跨门店 planNo 入库必须 403');
  const sup = (await req('POST', '/api/suppliers', { name: '终审供应商', contact: '孙', phone: '13500005555' }, token)).data;
  const poA = (await req('POST', '/api/purchase-requests/convert', { supplierId: sup.id, idempotencyKey: 'f02-conv-01', sources: [{ requestId: prA.id, lineId: prA.items[0].lineId, version: prA.version, qty: 10 }] }, token)).data;
  await req('POST', `/api/orders/purchase/${poA.id}/approve`, {}, token);
  const crossPoIn = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', wh: whB.id, date: '2026-12-21', srcOrderKind: 'purchase', srcOrderId: poA.id,
    items: [{ productId: p.id, qty: 3, price: 10, sourceLineId: poA.items[0].lineId }],
  }, token);
  assert.equal(crossPoIn.status, 403, 'F02: A店计划转PO向B店仓库收货必须 403');

  // F03: 其他入库填写有效 planNo 必须 400 拒绝，不能消耗采购计划
  const otherWithPlan = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '其他入库', wh: whA.id, date: '2026-12-21', planNo: prA.no,
    items: [{ productId: p.id, qty: 4, price: 10, bin: bA1.code }],
  }, token);
  assert.equal(otherWithPlan.status, 400, 'F03: 其他入库填写计划单号必须 400');

  // F04-2 + F04-3: 独立候选预览不跨行提前扣余量；批量导入只给第2行(50元)传分配 -> 计划内50、计划外10
  const pSplit = (await req('POST', '/api/products', { sku: 'FP-02', name: '导入分价品', unit: '件', cost: 10, price: 20 }, token)).data;
  const prS0 = (await req('POST', '/api/purchase-requests', { purpose: '分价', demandUnitId: duA.id, idempotencyKey: 'f04-pr-0001', items: [{ productId: pSplit.id, qty: 1, unit: '件', estimatedPrice: 50, planMonth: '2026-12' }] }, token)).data;
  const prS = (await req('POST', `/api/purchase-requests/${prS0.id}/actions/approve`, { version: (await req('POST', `/api/purchase-requests/${prS0.id}/actions/submit`, { version: prS0.version, idempotencyKey: 'f04-sub-001', steps: [{ name: '审', approvers: ['fappr'], mode: 'all' }] }, token)).data.version, idempotencyKey: 'f04-app-001' }, apprTk)).data;
  // F04-3: independent=true 时，两行同商品都能看到候选计划（第2行不会变成0候选）
  const mpIndep = await req('POST', '/api/purchase-plans/match-preview', {
    independent: true,
    rows: [
      { productId: pSplit.id, qty: 1, wh: whA.id },
      { productId: pSplit.id, qty: 1, wh: whA.id },
    ],
  }, token);
  assert.equal(mpIndep.data.results[0].candidates.length, 1);
  assert.equal(mpIndep.data.results[1].candidates.length, 1, 'F04-3: 手动核销预览第2行也必须保留候选计划');
  // F04-2: 批量导入同单两行（第1行10元、第2行50元），仅第2行带 planAllocations
  const impRes = await req('POST', '/api/stockdocs/import', {
    rows: [
      { doc: 'IMP-F04-1', date: '2026-12-21', dir: '入库', type: '采购入库', wh: whA.name, sku: pSplit.sku, qty: 1, unit: '件', price: 10 },
      { doc: 'IMP-F04-1', date: '2026-12-21', dir: '入库', type: '采购入库', wh: whA.name, sku: pSplit.sku, qty: 1, unit: '件', price: 50, planAllocations: [{ requestId: prS.id, requestLineId: prS.items[0].lineId, qty: 1 }] },
    ],
  }, token);
  assert.equal(impRes.status, 200, JSON.stringify(impRes.data));
  const brdF04 = (await req('GET', '/api/reports/purchase-plan-board?year=2026', undefined, token)).data;
  assert.equal(brdF04.lines.find(l => l.requestId === prS.id).actualAmount, 50, 'F04-2: 导入核销第2行(50元)计划内金额必须为50');
  assert.equal(brdF04.unplanned.items.filter(u => u.productId === pSplit.id).reduce((s, x) => s + x.amount, 0), 10, 'F04-2: 未核销第1行(10元)必须归入计划外10');

  // F07: 1 PHP @ 汇率 8 (=0.125 CNY) -> 账户扣款 0.13 (9999.87) 与银行勾对 0.13 完全一致
  const accHalf = (await req('POST', '/api/accounts', { name: '半分钱测试账户', kind: 'GCash', currency: 'PHP', opening: 10000 }, token)).data;
  const batchF7 = (await req('POST', '/api/purchase-batches', { name: '半分钱批', code: 'BF7', shipMode: '船运' }, token)).data;
  const legF7 = (await req('POST', `/api/purchase-batches/${batchF7.id}/freight-legs`, { stage: 'international', currency: 'PHP', amount: 1, exchangeRate: 8, carrier: '货代F7' }, token)).data.leg;
  const payF7 = await req('POST', `/api/purchase-batches/${batchF7.id}/freight-legs/${legF7.id}/pay`, { account: accHalf.id, date: '2026-12-21' }, token);
  assert.equal(payF7.status, 200);
  const balF7 = (await req('GET', '/api/accounts/balances', undefined, token)).data;
  assert.equal(balF7[accHalf.id], 9999.87, 'F07: 1 PHP / 8 = 0.125 CNY 扣款必须对称四舍五入为 0.13，余额 9999.87');
  const stmtF7 = (await req('POST', '/api/bank-statements', { account: accHalf.id, name: 'F7对账', idempotencyKey: 'f07-stmt-01', rows: [{ externalId: 'F7-01', date: '2026-12-21', type: 'expense', amount: 0.13 }] }, token)).data;
  const mF7 = await req('POST', `/api/bank-statements/${stmtF7.id}/match`, { version: stmtF7.version, rowId: stmtF7.rows[0].id, financeIds: [payF7.data.finance.id], idempotencyKey: 'f07-m-01' }, token);
  assert.equal(mF7.status, 200);
  assert.equal(mF7.data.rows[0].status, '已勾对');

  // F09: 24 MiB 不可压缩随机文件经 cloud/tunnel.js wsFrame + wsRead 完整传输不被 30 MiB 断流
  const vm = await import('node:vm');
  const crypto = await import('node:crypto');
  const { EventEmitter } = await import('node:events');
  const tunnelCode = fs.readFileSync(path.join(root, 'cloud', 'tunnel.js'), 'utf8');
  const wsSnippet = tunnelCode.slice(tunnelCode.indexOf('function wsFrame('), tunnelCode.indexOf('async function lookupSlug('));
  const wsCtx = vm.createContext({ Buffer, crypto });
  vm.runInContext(wsSnippet, wsCtx);
  const rand24 = crypto.randomBytes(24 * 1024 * 1024);
  const payloadStr = JSON.stringify({ type: 'res', id: 'f09', status: 200, body: rand24.toString('base64') });
  const frame = wsCtx.wsFrame(Buffer.from(payloadStr));
  assert.ok(frame.length > 30 * 1024 * 1024, '24MiB 随机数据 Base64 帧必须超过原 30MiB 限制');
  const sock = new EventEmitter();
  let destroyed = false, receivedMsg = '';
  sock.destroy = () => { destroyed = true; };
  sock.end = () => {};
  sock.write = () => {};
  wsCtx.wsRead(sock, msg => { receivedMsg = msg; });
  sock.emit('data', frame);
  assert.equal(destroyed, false, 'F09: 24MiB 随机备份帧不得被 wsRead 断流销毁');
  assert.equal(JSON.parse(receivedMsg).body.length, rand24.toString('base64').length);

  // F10 + F11: 单月报表对无历史流水老商品正确标记 ageEstimated=true，页面包含 ssWhKind 筛选控件
  const html = fs.readFileSync(path.join(root, 'src', 'index.html'), 'utf8');
  const agStart = html.indexOf('function agingRows(');
  const agEnd = html.indexOf('function pageAging(', agStart);
  const agCtx = vm.createContext({
    db: { products: [{ id: 'old1', sku: 'OLD1', name: '老商品', stock: 20, cost: 10, createdAt: '2024-01-01' }], warehouses: [] },
    logsByProduct: () => ({}),
    logWh: () => 'w1',
    whQty: p => p.stock,
    isTransferLog: () => false,
    today: () => '2026-12-22',
    sum: (a, f) => a.reduce((s, x) => s + f(x), 0),
    AGE_BUCKETS: [[30], [90], [180], [365], [Infinity]],
  });
  vm.runInContext(html.slice(agStart, agEnd), agCtx);
  const agOut = agCtx.agingRows(90, '', '2026-12-22');
  assert.equal(agOut[0].estimated, true, 'F10: 无历史流水的老商品必须标记 estimated=true');
  assert.ok(html.includes('id="ssWhKind"'), 'F11: 收发存页面必须提供主仓/车间仓筛选控件 ssWhKind');
});
