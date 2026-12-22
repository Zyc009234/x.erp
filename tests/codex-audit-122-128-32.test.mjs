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
