import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.js');

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-p2-123-'));
  const port = 40200 + Math.floor(Math.random() * 400);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  const req = async (method, p, body, token) => {
    const h = { 'Content-Type': 'application/json' };
    if (token) h.Authorization = 'Bearer ' + token;
    const res = await fetch(base + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, data, text };
  };
  const login = async (username, password) => {
    const r = await req('POST', '/api/login', { username, password });
    assert.equal(r.status, 200, `login ${username} failed: ${r.text}`);
    return r.data.token;
  };
  const adminToken = await login('admin', 'admin123');
  await req('PUT', '/api/settings', { modules: ['inventory', 'products', 'purchase', 'sales', 'parties', 'finance', 'hr', 'reports'] }, adminToken);

  // 创建审批员，便于批准采购申请
  const apprRole = (await req('POST', '/api/roles', { name: '请购审批员', perms: ['purchase', 'purchase.request.approve', 'inv.view'] }, adminToken)).data;
  await req('POST', '/api/users', { username: 'appr_p2', name: '审批员', password: 'Password123!', roleId: apprRole.id }, adminToken);
  const apprToken = await login('appr_p2', 'Password123!');

  const approvePr = async (pr) => {
    const sub = await req('POST', `/api/purchase-requests/${pr.id}/actions/submit`, {
      idempotencyKey: crypto.randomUUID(), version: pr.version,
      steps: [{ name: '审批', mode: 'all', approvers: ['appr_p2'] }],
    }, adminToken);
    assert.equal(sub.status, 200, sub.text);
    const ok = await req('POST', `/api/purchase-requests/${pr.id}/actions/approve`, {
      idempotencyKey: crypto.randomUUID(), version: sub.data.version,
    }, apprToken);
    assert.equal(ok.status, 200, ok.text);
    return ok.data;
  };

  return { req, login, adminToken, apprToken, approvePr };
}

test('Phase 2 (#123): 行级需求单位/原需求数量 + 采购单分批到货/超收封顶/滞后到货矩阵 + 4指标严格分开定义', async t => {
  const { req, adminToken, approvePr } = await startServer(t);

  const du1 = (await req('POST', '/api/demand-units', { code: 'W1', name: '一车间', type: '车间', aliases: ['1车间'] }, adminToken)).data;
  const du2 = (await req('POST', '/api/demand-units', { code: 'W2', name: '二车间', type: '车间' }, adminToken)).data;
  const duOff = (await req('POST', '/api/demand-units', { code: 'WOFF', name: '停用车间', enabled: false }, adminToken)).data;
  const sup = (await req('POST', '/api/suppliers', { name: '标准供应商' }, adminToken)).data;
  const p1 = (await req('POST', '/api/products', { sku: 'SKU-1', name: '阀门', unit: '个', cost: 100, price: 150, stock: 0 }, adminToken)).data;
  const p2 = (await req('POST', '/api/products', { sku: 'SKU-2', name: '法兰', unit: '片', cost: 100, price: 150, stock: 0 }, adminToken)).data;

  // 行级选停用单位拦截 409
  const badPr = await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: '停用行级校验', date: '2026-10-12',
    items: [{ productId: p1.id, qty: 10, unit: '个', demandUnitId: duOff.id }],
  }, adminToken);
  assert.equal(badPr.status, 409);

  // 单张申请含 2 个不同需求单位行级归属 + origQty vs qty + 10 月计划
  const prDraft = (await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: '10月多车间联合计划', date: '2026-10-12', needDate: '2026-10-25', planMonth: '2026-10',
    items: [
      { productId: p1.id, origQty: 25, qty: 20, unit: '个', estimatedPrice: 100, demandUnitId: du1.id, planMonth: '2026-10' },
      { productId: p2.id, origQty: 20, qty: 20, unit: '片', estimatedPrice: 100, demandUnitId: du2.id, planMonth: '2026-10' },
    ],
  }, adminToken)).data;
  assert.equal(prDraft.items[0].demandUnitName, '一车间');
  assert.equal(prDraft.items[1].demandUnitName, '二车间');
  assert.equal(prDraft.items[0].origQty, 25);
  assert.ok(prDraft.items[0].lineId && prDraft.items[1].lineId && prDraft.items[0].lineId !== prDraft.items[1].lineId);

  const pr = await approvePr(prDraft);

  // 只把第 1 行（一车间 20 个阀门）转采购单，第 2 行暂不转采购 -> 便于验证 4 指标严格分开！
  const po = (await req('POST', '/api/purchase-requests/convert', {
    idempotencyKey: crypto.randomUUID(), supplierId: sup.id,
    sources: [{ requestId: pr.id, lineId: pr.items[0].lineId, version: pr.version, qty: 20 }],
  }, adminToken)).data;
  const poApp = await req('POST', `/api/orders/purchase/${po.id}/approve`, {}, adminToken);
  assert.equal(poApp.status, 200, poApp.text);
  assert.equal(poApp.data.status, '已审核');

  // 滞后到货：10月12日计划，11月12日分两批入库（先 12 个，再 13 个 = 25 个，超收 5 个；且入库单价涨到 120）
  const in1 = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', date: '2026-11-12', srcOrderId: po.id, srcOrderKind: 'purchase', allowOver: true,
    items: [{ productId: p1.id, qty: 12, unit: '个', price: 120 }],
  }, adminToken);
  assert.equal(in1.status, 200, in1.text);

  const in2 = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', date: '2026-11-20', planNo: pr.no,
    items: [{ productId: p1.id, qty: 13, unit: '个', price: 120 }],
  }, adminToken);
  assert.equal(in2.status, 200, in2.text);

  // 核查看板：总计划 40 件(2行各20件，估算额各2000共4000)；已转采购 20 件；已到货 20 件(超收5封顶20)
  // 4 指标预期：执行率=20/40=0.5，到货率=20/20=1.0，计划完成率=2000/4000=0.5（不受涨价120和超收5影响），种类率=1/2=0.5！
  const board = (await req('GET', '/api/reports/purchase-plan-board?year=2026&quarter=Q4', undefined, adminToken)).data;
  assert.equal(board.kpis.totalLines, 2);
  assert.equal(board.kpis.executionRate, 0.5);
  // H04：到货率仅统计已转采购关联到货（12/20=0.6），计划完成率统计全口径到货（2000/4000=0.5）
  assert.equal(board.kpis.poArrivalRate, 0.6);
  assert.equal(board.kpis.totalArrivedQty, 20);
  assert.equal(board.kpis.planCompletionRate, 0.5);
  assert.equal(board.kpis.kindCompletionRate, 0.5);
  assert.equal(board.kpis.fullArrivedLines, 1);
  assert.equal(board.kpis.unarrivedLines, 1);
  assert.equal(board.kpis.totalOverQty, 5);
  // 逐月到货矩阵：10月计划在11月到货20
  const m10 = board.byMonth.find(m => m.key === '2026-10');
  assert.equal(m10.arrivalMatrix['2026-11'], 20);
  // 按需求单位汇总：一车间 100%，二车间 0%
  const bDu1 = board.byDemandUnit.find(u => u.key === '一车间');
  const bDu2 = board.byDemandUnit.find(u => u.key === '二车间');
  assert.equal(bDu1.planCompletionRate, 1);
  assert.equal(bDu2.planCompletionRate, 0);

  // 作废第 2 张入库单（13件含5超收） -> 核销回退至 12 件，超收归 0，第 1 行变为部分到货
  const v2 = await req('POST', `/api/stockdocs/${in2.data.id}/void`, { reason: '测试作废冲回' }, adminToken);
  assert.equal(v2.status, 200, v2.text);
  const boardAfterVoid = (await req('GET', '/api/reports/purchase-plan-board?year=2026&month=2026-10', undefined, adminToken)).data;
  const line1 = boardAfterVoid.lines.find(l => l.productId === p1.id);
  assert.equal(line1.arrivedQty, 12);
  assert.equal(line1.overQty, 0);
  assert.equal(line1.status, '已逾期'); // needDate 2026-10-25 < today 2026-12-21 且未全额到货
  assert.equal(boardAfterVoid.kpis.kindCompletionRate, 0);
  assert.equal(boardAfterVoid.kpis.planCompletionRate, 0.3); // 1200 / 4000 = 0.3
});

test('Phase 2 (#123): 歧义人工确认、计划外单独统计、手动补核销、批量导入指定计划单号与采购退货冲回', async t => {
  const { req, adminToken, approvePr } = await startServer(t);

  const du1 = (await req('POST', '/api/demand-units', { name: '一车间' }, adminToken)).data;
  const du2 = (await req('POST', '/api/demand-units', { name: '二车间' }, adminToken)).data;
  const sup = (await req('POST', '/api/suppliers', { name: '供应商甲' }, adminToken)).data;
  const p = (await req('POST', '/api/products', { sku: 'AMB-1', name: '密封圈', unit: '个', cost: 10, price: 20, stock: 0 }, adminToken)).data;

  // 同物料在 10 月和 11 月分别有两个不同车间的计划（制造多计划歧义）
  const prOct = await approvePr((await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: '10月计划', date: '2026-10-05', planMonth: '2026-10', demandUnitId: du1.id,
    items: [{ productId: p.id, qty: 10, unit: '个', estimatedPrice: 10 }],
  }, adminToken)).data);
  const prNov = await approvePr((await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: '11月计划', date: '2026-11-05', planMonth: '2026-11', demandUnitId: du2.id,
    items: [{ productId: p.id, qty: 10, unit: '个', estimatedPrice: 10 }],
  }, adminToken)).data);

  // 1. 匹配预览：无计划单号且无部门 -> 识别为 ambiguous 并给出 FIFO 建议（10月10 + 11月5）
  const prev = await req('POST', '/api/purchase-plans/match-preview', {
    rows: [{ sku: 'AMB-1', qty: 15 }],
  }, adminToken);
  assert.equal(prev.status, 200, prev.text);
  assert.equal(prev.data.results[0].status, 'ambiguous');
  assert.equal(prev.data.results[0].allocations.length, 2);
  assert.equal(prev.data.results[0].allocations[0].requestNo, prOct.no);
  assert.equal(prev.data.results[0].allocations[0].qty, 10);
  assert.equal(prev.data.results[0].allocations[1].requestNo, prNov.no);
  assert.equal(prev.data.results[0].allocations[1].qty, 5);

  // 2. 歧义未确认直接入库 -> 绝不静默盲扣，归入计划外入库统计
  const unpDoc = (await req('POST', '/api/stockdocs', {
    dir: 'in', type: '其他入库', date: '2026-11-12',
    items: [{ productId: p.id, qty: 4, unit: '个', price: 10 }],
  }, adminToken)).data;
  const b1 = (await req('GET', '/api/reports/purchase-plan-board?year=2026', undefined, adminToken)).data;
  assert.equal(b1.kpis.totalArrivedQty, 0);
  assert.equal(b1.unplanned.docCount, 1);
  assert.equal(b1.unplanned.items[0].qty, 4);

  // 3. 人工补核销该计划外入库单到 10 月计划 -> 计划外清零，10 月已到 4 件
  const rec = await req('POST', '/api/purchase-plans/reconcile', {
    stockDocId: unpDoc.id,
    allocations: [{ requestId: prOct.id, requestLineId: prOct.items[0].lineId, qty: 4 }],
  }, adminToken);
  assert.equal(rec.status, 200, rec.text);
  const b2 = (await req('GET', '/api/reports/purchase-plan-board?year=2026', undefined, adminToken)).data;
  assert.equal(b2.unplanned.docCount, 0);
  assert.equal(b2.lines.find(l => l.requestId === prOct.id).arrivedQty, 4);

  // 4. 批量导入入库：明确指定 planNo=prNov.no -> 自动精确核销 11 月计划 6 件
  const imp = await req('POST', '/api/stockdocs/import', {
    rows: [{ doc: 'IMP-PLAN-1', date: '2026-11-18', dir: '入库', type: '采购入库', planNo: prNov.no, sku: 'AMB-1', qty: 6, price: 10 }],
  }, adminToken);
  assert.equal(imp.status, 200, imp.text);
  const b3 = (await req('GET', '/api/reports/purchase-plan-board?year=2026', undefined, adminToken)).data;
  assert.equal(b3.lines.find(l => l.requestId === prNov.id).arrivedQty, 6);

  // 5. 采购退货冲回：把 10 月计划剩余 6 件转采购 -> 入库 6 件 -> 采购退货 2 件 -> 10 月已到回退到 8 件（4+6-2）
  const po = (await req('POST', '/api/purchase-requests/convert', {
    idempotencyKey: crypto.randomUUID(), supplierId: sup.id,
    sources: [{ requestId: prOct.id, lineId: prOct.items[0].lineId, version: prOct.version, qty: 6 }],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/purchase/${po.id}/approve`, {}, adminToken)).status, 200);
  const poIn = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', date: '2026-11-20', srcOrderId: po.id, srcOrderKind: 'purchase',
    items: [{ productId: p.id, qty: 6, unit: '个', price: 10 }],
  }, adminToken);
  assert.equal(poIn.status, 200, poIn.text);
  const bBeforeRet = (await req('GET', '/api/reports/purchase-plan-board?year=2026', undefined, adminToken)).data;
  assert.equal(bBeforeRet.lines.find(l => l.requestId === prOct.id).arrivedQty, 10);

  const ret = await req('POST', '/api/orders/purchaseReturn', {
    partyId: sup.id, srcId: po.id, date: '2026-11-22',
    items: [{ productId: p.id, qty: 2, unit: '个', price: 10, srcLine: 0 }],
  }, adminToken);
  assert.equal(ret.status, 200, ret.text);
  const retPost = await req('POST', `/api/orders/purchaseReturn/${ret.data.id}/post`, { note: '质量退货审核通过' }, adminToken);
  assert.equal(retPost.status, 200, retPost.text);

  const bAfterRet = (await req('GET', '/api/reports/purchase-plan-board?year=2026', undefined, adminToken)).data;
  assert.equal(bAfterRet.lines.find(l => l.requestId === prOct.id).arrivedQty, 8);
});

test('Phase 2 (#123): 看板跨门店隔离与无成本权限脱敏', async t => {
  const { req, login, adminToken, approvePr } = await startServer(t);

  const whA = (await req('GET', '/api/data', undefined, adminToken)).data.data.warehouses[0].id;
  const whB = (await req('POST', '/api/warehouses', { name: '分仓B' }, adminToken)).data.id;
  const duA = (await req('POST', '/api/demand-units', { name: 'A店单位', storeId: whA }, adminToken)).data;
  const duB = (await req('POST', '/api/demand-units', { name: 'B店单位', storeId: whB }, adminToken)).data;
  const p = (await req('POST', '/api/products', { sku: 'MASK-1', name: '脱敏物料', unit: '个', cost: 88, price: 120, stock: 0 }, adminToken)).data;

  await approvePr((await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: 'A店计划', date: '2026-12-01', demandUnitId: duA.id,
    items: [{ productId: p.id, qty: 10, unit: '个', estimatedPrice: 88 }],
  }, adminToken)).data);
  await approvePr((await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: 'B店计划', date: '2026-12-01', demandUnitId: duB.id,
    items: [{ productId: p.id, qty: 20, unit: '个', estimatedPrice: 88 }],
  }, adminToken)).data);

  // 无成本权限 + 绑定 whA 用户
  const role = (await req('POST', '/api/roles', { name: 'A店无成本看看板', perms: ['inv.view', 'purchase.request'] }, adminToken)).data;
  const u = (await req('POST', '/api/users', { username: 'board_a', name: 'A店员', password: 'Password123!', roleId: role.id }, adminToken)).data;
  await req('PUT', '/api/settings/store-scopes', { roles: {}, users: { [u.id]: [whA] } }, adminToken);
  const tokA = await login('board_a', 'Password123!');

  const bA = await req('GET', '/api/reports/purchase-plan-board?year=2026', undefined, tokA);
  assert.equal(bA.status, 200, bA.text);
  assert.equal(bA.data.canCost, false);
  assert.equal(bA.data.kpis.totalLines, 1); // 只能看 A 店，看不到 B 店
  assert.equal(bA.data.kpis.totalPlanAmount, null);
  assert.equal(bA.data.kpis.totalActualAmount, null);
  assert.equal(bA.data.lines[0].planAmount, null);
  assert.equal(bA.data.unplanned.totalAmount, null);
  assert.equal((await req('GET', `/api/reports/purchase-plan-board?year=2026&wh=${whB}`, undefined, tokA)).status, 403);
});
