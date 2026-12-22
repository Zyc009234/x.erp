import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.js');
const HTML = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-p1-122-'));
  const port = 39800 + Math.floor(Math.random() * 400);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString(); });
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
    return { status: res.status, data, text, stderr };
  };
  const login = async (username, password) => {
    const r = await req('POST', '/api/login', { username, password });
    assert.equal(r.status, 200, `login ${username} failed: ${r.text}`);
    return r.data.token;
  };
  const adminToken = await login('admin', 'admin123');
  // 启用采购/销售/库存/基础模块以便测试完整链路
  await req('PUT', '/api/settings', { modules: ['inventory', 'products', 'purchase', 'sales', 'parties', 'finance', 'hr', 'reports'] }, adminToken);
  return { base, req, login, adminToken, dir };
}

test('Phase 1 (#122): 需求单位主档 CRUD、空主档兼容、停用拦截、采购申请与转采购单', async t => {
  const { req, login, adminToken } = await startServer(t);

  // 1. 空主档时查询返回空数组，采购申请仍可兼容旧 dept 自由文本创建
  const emptyList = await req('GET', '/api/demand-units', undefined, adminToken);
  assert.equal(emptyList.status, 200);
  assert.deepEqual(emptyList.data, []);

  const p1 = (await req('POST', '/api/products', { sku: 'M001', name: '轴承', unit: '套', cost: 25, price: 40, stock: 0 }, adminToken)).data;
  const supA = (await req('POST', '/api/suppliers', { name: '参考供应商A' }, adminToken)).data;
  const supB = (await req('POST', '/api/suppliers', { name: '正式供应商B' }, adminToken)).data;

  const legacyPr = await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(),
    purpose: '空主档兼容测试',
    dept: '老车间自由文本',
    items: [{ productId: p1.id, qty: 10, unit: '套', estimatedPrice: 25 }],
  }, adminToken);
  assert.equal(legacyPr.status, 200, legacyPr.text);
  assert.equal(legacyPr.data.demandUnitName, '老车间自由文本');
  assert.equal(legacyPr.data.demandUnitId, '');

  // 2. 创建需求单位固定主档（多级、别名、关联部门）
  const duRoot = await req('POST', '/api/demand-units', {
    code: 'DU-PROD', name: '生产中心', type: '部门', aliases: '生产部，制造中心', dept: '生产部', enabled: true,
  }, adminToken);
  assert.equal(duRoot.status, 200, duRoot.text);
  assert.deepEqual(duRoot.data.aliases, ['生产部', '制造中心']);

  const duShop1 = await req('POST', '/api/demand-units', {
    name: '一车间', parentId: duRoot.data.id, type: '车间', aliases: ['1车间', '一车'], enabled: true,
  }, adminToken);
  assert.equal(duShop1.status, 200, duShop1.text);
  assert.match(duShop1.data.code, /^DU\d{3}$/);

  // 重复名称 / 重复编码 / 自引用 / 循环引用拦截
  assert.equal((await req('POST', '/api/demand-units', { name: '一车间' }, adminToken)).status, 409);
  assert.equal((await req('POST', '/api/demand-units', { code: 'du-prod', name: '另一个' }, adminToken)).status, 409);
  assert.equal((await req('PUT', '/api/demand-units/' + duRoot.data.id, { ...duRoot.data, parentId: duRoot.data.id }, adminToken)).status, 400);
  assert.equal((await req('PUT', '/api/demand-units/' + duRoot.data.id, { ...duRoot.data, parentId: duShop1.data.id }, adminToken)).status, 400);

  // 有下级单位禁止删除
  assert.equal((await req('DELETE', '/api/demand-units/' + duRoot.data.id, undefined, adminToken)).status, 409);

  // 3. 采购申请选固定需求单位 + 选填参考供应商
  const pr1 = await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(),
    purpose: '一车间月度备件申请',
    demandUnitId: duShop1.data.id,
    refSupplierId: supA.id,
    items: [{ productId: p1.id, qty: 20, unit: '套', estimatedPrice: 25 }],
  }, adminToken);
  assert.equal(pr1.status, 200, pr1.text);
  assert.equal(pr1.data.demandUnitId, duShop1.data.id);
  assert.equal(pr1.data.demandUnitName, '一车间');
  assert.equal(pr1.data.refSupplierId, supA.id);
  assert.equal(pr1.data.refSupplierName, '参考供应商A');

  // 已被采购申请引用不能删除
  assert.equal((await req('DELETE', '/api/demand-units/' + duShop1.data.id, undefined, adminToken)).status, 409);

  // 4. 停用单位：新建申请选择停用单位被拦截 409；已有申请仍可查看且标 demandUnitDisabled=true，编辑保留原单位允许
  const disRes = await req('PUT', '/api/demand-units/' + duShop1.data.id, { ...duShop1.data, enabled: false }, adminToken);
  assert.equal(disRes.status, 200);
  assert.equal(disRes.data.enabled, false);

  const blockedPr = await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(),
    purpose: '尝试选停用单位',
    demandUnitId: duShop1.data.id,
    items: [{ productId: p1.id, qty: 5, unit: '套' }],
  }, adminToken);
  assert.equal(blockedPr.status, 409);

  const viewPr1 = await req('GET', '/api/purchase-requests/' + pr1.data.id, undefined, adminToken);
  assert.equal(viewPr1.status, 200);
  assert.equal(viewPr1.data.demandUnitName, '一车间');
  assert.equal(viewPr1.data.demandUnitDisabled, true);

  // 审批通过并转采购单（转单时改选正式供应商 B）
  const apprRole = await req('POST', '/api/roles', { name: '请购审批角色', perms: ['purchase', 'purchase.request.approve', 'inv.view'] }, adminToken);
  assert.equal(apprRole.status, 200, apprRole.text);
  const approverRes = await req('POST', '/api/users', { username: 'appr1', name: '审批员', password: 'Password123!', roleId: apprRole.data.id }, adminToken);
  assert.equal(approverRes.status, 200, approverRes.text);
  const apprToken = await login('appr1', 'Password123!');

  const subRes = await req('POST', `/api/purchase-requests/${pr1.data.id}/actions/submit`, {
    idempotencyKey: crypto.randomUUID(),
    version: pr1.data.version,
    steps: [{ name: '经理审批', mode: 'all', approvers: ['appr1'] }],
  }, adminToken);
  assert.equal(subRes.status, 200, subRes.text);
  const okRes = await req('POST', `/api/purchase-requests/${pr1.data.id}/actions/approve`, { idempotencyKey: crypto.randomUUID(), version: subRes.data.version }, apprToken);
  assert.equal(okRes.status, 200, okRes.text);
  assert.equal(okRes.data.status, '批准');

  const convRes = await req('POST', '/api/purchase-requests/convert', {
    idempotencyKey: crypto.randomUUID(),
    supplierId: supB.id,
    sources: [{ requestId: pr1.data.id, lineId: okRes.data.items[0].lineId, version: okRes.data.version, qty: 20 }],
  }, adminToken);
  assert.equal(convRes.status, 200, convRes.text);
  assert.equal(convRes.data.supplierId, supB.id);
  assert.equal(convRes.data.demandUnitId, duShop1.data.id);
  assert.equal(convRes.data.demandUnitName, '一车间');

  // 未引用需求单位可正常删除
  const duTmp = (await req('POST', '/api/demand-units', { name: '临时部门' }, adminToken)).data;
  assert.equal((await req('DELETE', '/api/demand-units/' + duTmp.id, undefined, adminToken)).status, 200);
});

test('Phase 1 (#122): 出入库使用部门(新建/导入异常行)、按车间领用消耗明细(成本与销售分列)、盘点账实一致与库龄分档对平', async t => {
  const { req, adminToken } = await startServer(t);

  // 准备商品（含期初与不同历史年份入库）
  const pA = (await req('POST', '/api/products', { sku: 'P-A', name: '剪刀', unit: '把', cost: 10, price: 25, stock: 0 }, adminToken)).data;
  const pB = (await req('POST', '/api/products', { sku: 'P-B', name: '钳子', unit: '把', cost: 33.33, price: 60, stock: 0 }, adminToken)).data;
  const pC = (await req('POST', '/api/products', { sku: 'P-C', name: '扳手', unit: '把', cost: 20, price: 35, stock: 10 }, adminToken)).data;
  const pD = (await req('POST', '/api/products', { sku: 'P-D', name: '螺丝刀', unit: '把', cost: 15, price: 25, stock: 10 }, adminToken)).data;

  // 开启允许补录历史日期，构造跨 4 个库龄档位的入库
  const d3yPlus = '2022-06-01'; // > 3 年
  const d2_3y = '2024-06-01';   // 2-3 年
  const d1_2y = '2025-06-01';   // 1-2 年
  const d1y = '2026-10-01';     // 1 年内

  for (const [dt, qty] of [[d3yPlus, 10], [d2_3y, 10], [d1_2y, 10], [d1y, 10]]) {
    const r = await req('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: dt, party: '供应商X', useDept: '物资总库',
      items: [{ productId: pA.id, qty, unit: '把', price: 10 }],
    }, adminToken);
    assert.equal(r.status, 200, r.text);
  }
  // pB 构造带小数的 3 档库龄（测试尾差对齐）
  for (const [dt, qty] of [[d3yPlus, 1], [d1_2y, 1], [d1y, 1]]) {
    const r = await req('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: dt, party: '供应商X',
      items: [{ productId: pB.id, qty, unit: '把', price: 33.33 }],
    }, adminToken);
    assert.equal(r.status, 200, r.text);
  }

  // 多部门领用出库（一车间领料成本出库 + 销售出库含销售价 + 二车间批量导入）
  const out1 = await req('POST', '/api/stockdocs', {
    dir: 'out', type: '领料出库', date: '2026-12-10', party: '', useDept: '一车间',
    items: [{ productId: pA.id, qty: 5, unit: '把' }], // 成本 50，销售 0
  }, adminToken);
  assert.equal(out1.status, 200, out1.text);
  assert.equal(out1.data.useDept, '一车间');

  const out2 = await req('POST', '/api/stockdocs', {
    dir: 'out', type: '销售出库', date: '2026-12-11', party: '客户甲', useDept: '销售一部',
    items: [{ productId: pA.id, qty: 4, unit: '把', sale: 25 }], // 成本 40，销售 100
  }, adminToken);
  assert.equal(out2.status, 200, out2.text);

  // 批量导入出库单：同单继承 useDept
  const impOk = await req('POST', '/api/stockdocs/import', {
    rows: [
      { doc: 'IMP-OUT-1', date: '2026-12-12', dir: '出库', type: '领料出库', useDept: '二车间', sku: 'P-A', qty: 3 },
      { doc: '', date: '', dir: '', type: '', useDept: '', sku: 'P-C', qty: 2 },
    ],
  }, adminToken);
  assert.equal(impOk.status, 200, impOk.text);

  // 批量导入异常行：同单号 useDept 不一致应拦截 400
  const impBad = await req('POST', '/api/stockdocs/import', {
    rows: [
      { doc: 'IMP-BAD-1', date: '2026-12-12', dir: '出库', type: '领料出库', useDept: '一车间', sku: 'P-A', qty: 1 },
      { doc: 'IMP-BAD-1', date: '2026-12-12', dir: '出库', type: '领料出库', useDept: '二车间', sku: 'P-C', qty: 1 },
    ],
  }, adminToken);
  assert.equal(impBad.status, 400);
  assert.match(impBad.text, /使用部门\/领用车间/);

  // 核对按部门/车间领用消耗汇总与明细（领用成本与销售金额分列）
  const dc = await req('GET', '/api/reports/dept-consumption?from=2026-12-01&to=2026-12-31&dir=out', undefined, adminToken);
  assert.equal(dc.status, 200, dc.text);
  assert.equal(dc.data.canCost, true);
  assert.equal(dc.data.canSale, true);
  const s1 = dc.data.summary.find(x => x.useDept === '一车间');
  const s2 = dc.data.summary.find(x => x.useDept === '二车间');
  const sSale = dc.data.summary.find(x => x.useDept === '销售一部');
  assert.equal(s1.totalCostAmount, 50);
  assert.equal(s1.totalSalesAmount, 0);
  assert.equal(s2.totalCostAmount, 70); // 3*10 + 2*20
  assert.equal(s2.totalSalesAmount, 0);
  assert.equal(sSale.totalCostAmount, 40);
  assert.equal(sSale.totalSalesAmount, 100);

  // 创建盘点单：pA 实盘=期末(28) -> 账实一致；pC 实盘=10(账面8 -> 盘盈后账面变10，为测盘盈/盘亏我们先盘完再出一笔模拟盘后差异)
  // 更直观：盘点 pA=28(一致)，pB=3(一致)，pC=8(一致)，然后 pC 盘完后再出库 1（实盘8 vs 期末7 -> 盘盈+1），pD 盘完后再入库 2（实盘10 vs 期末12 -> 盘亏-2）
  const ck = await req('POST', '/api/checkdocs', { scope: '全部', date: '2026-12-15' }, adminToken);
  assert.equal(ck.status, 200, ck.text);
  const ckId = ck.data.id;
  await req('PUT', `/api/checkdocs/${ckId}`, {
    lines: [
      { productId: pA.id, counted: 28 },
      { productId: pC.id, counted: 8 },
      { productId: pD.id, counted: 10 },
    ],
  }, adminToken);
  const ckPost = await req('POST', `/api/checkdocs/${ckId}/post`, {}, adminToken);
  assert.equal(ckPost.status, 200, ckPost.text);

  // 盘点后制造差异用于验证报表状态（pC 再出 1，pD 再入 2；pB 未录入盘点）
  await req('POST', '/api/stockdocs', { dir: 'out', type: '领料出库', date: '2026-12-16', useDept: '一车间', items: [{ productId: pC.id, qty: 1, unit: '把' }] }, adminToken);
  await req('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: '2026-12-16', items: [{ productId: pD.id, qty: 2, unit: '把', price: 15 }] }, adminToken);

  const ms = await req('GET', '/api/reports/material-summary?from=2026-12-01&to=2026-12-31', undefined, adminToken);
  assert.equal(ms.status, 200, ms.text);
  const rA = ms.data.rows.find(r => r.productId === pA.id);
  const rB = ms.data.rows.find(r => r.productId === pB.id);
  const rC = ms.data.rows.find(r => r.productId === pC.id);
  const rD = ms.data.rows.find(r => r.productId === pD.id);

  assert.equal(rA.checkStatus, '账实一致');
  assert.equal(rA.checkDiff, 0);
  assert.equal(rB.checkStatus, '未盘点');
  assert.equal(rC.checkStatus, '盘盈');
  assert.equal(rC.checkDiff, 1);
  assert.equal(rD.checkStatus, '盘亏');
  assert.equal(rD.checkDiff, -2);

  // 库龄分档金额小计必须严格等于期末金额（误差 0.00）
  for (const r of [rA, rB, rC, rD]) {
    const sum4 = +(r.age1Y + r.age1_2Y + r.age2_3Y + r.age3YPlus).toFixed(2);
    assert.equal(sum4, r.ageSubTotal, `${r.sku} sum4=${sum4} != ageSubTotal=${r.ageSubTotal}`);
    assert.equal(r.ageSubTotal, r.endA, `${r.sku} ageSubTotal=${r.ageSubTotal} != endA=${r.endA}`);
  }
  // 验证 pB 3档均 >0 且小计 = 99.99
  assert.equal(rB.endA, 99.99);
  assert.ok(rB.age1Y > 0 && rB.age1_2Y > 0 && rB.age3YPlus > 0);
  assert.equal(rB.ageSubTotal, 99.99);
});

test('Phase 1 (#122): 跨门店隔离 + 权限脱敏（无成本/无销售价权限）', async t => {
  const { req, login, adminToken } = await startServer(t);

  // 启用多仓库，建仓库 B
  const whList = (await req('GET', '/api/data', undefined, adminToken)).data.data.warehouses;
  const whA = whList[0].id;
  const whB = (await req('POST', '/api/warehouses', { name: '二号门店仓' }, adminToken)).data.id;

  const p1 = (await req('POST', '/api/products', { sku: 'ISO-1', name: '隔离测试件', unit: '个', cost: 50, price: 88, stock: 0 }, adminToken)).data;
  await req('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', wh: whA, date: '2026-12-05', items: [{ productId: p1.id, qty: 10, unit: '个', price: 50 }] }, adminToken);
  await req('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', wh: whB, date: '2026-12-05', items: [{ productId: p1.id, qty: 20, unit: '个', price: 50 }] }, adminToken);
  await req('POST', '/api/stockdocs', { dir: 'out', type: '销售出库', wh: whA, date: '2026-12-10', useDept: 'A店车间', items: [{ productId: p1.id, qty: 2, unit: '个', sale: 88 }] }, adminToken);
  await req('POST', '/api/stockdocs', { dir: 'out', type: '销售出库', wh: whB, date: '2026-12-10', useDept: 'B店车间', items: [{ productId: p1.id, qty: 5, unit: '个', sale: 88 }] }, adminToken);

  // 建门店 A 和门店 B 专属需求单位
  const duA = (await req('POST', '/api/demand-units', { name: 'A店专属单位', storeId: whA }, adminToken)).data;
  const duB = (await req('POST', '/api/demand-units', { name: 'B店专属单位', storeId: whB }, adminToken)).data;

  // 创建仅绑定 whA、且无 inv.cost / inv.price / sales 权限的库管员
  const clerkRole = await req('POST', '/api/roles', { name: '无价库管角色', perms: ['inv.view', 'purchase.request'] }, adminToken);
  assert.equal(clerkRole.status, 200, clerkRole.text);
  const uRes = await req('POST', '/api/users', {
    username: 'clerk_a', name: 'A店库管', password: 'Password123!',
    roleId: clerkRole.data.id,
  }, adminToken);
  assert.equal(uRes.status, 200, uRes.text);
  const scopeRes = await req('PUT', '/api/settings/store-scopes', { roles: {}, users: { [uRes.data.id]: [whA] } }, adminToken);
  assert.equal(scopeRes.status, 200, scopeRes.text);
  const clerkToken = await login('clerk_a', 'Password123!');

  // 1. 需求单位跨门店隔离：看不到 B 店专属单位，也不能选 B 店专属单位提申请
  const duSeen = await req('GET', '/api/demand-units', undefined, clerkToken);
  assert.equal(duSeen.status, 200);
  assert.ok(duSeen.data.some(u => u.id === duA.id));
  assert.ok(!duSeen.data.some(u => u.id === duB.id));

  const crossPr = await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(),
    purpose: '越权选B店需求单位', demandUnitId: duB.id, items: [{ productId: p1.id, qty: 1, unit: '个' }],
  }, clerkToken);
  assert.equal(crossPr.status, 403);

  // 2. 领用消耗报表：跨门店隔离 + 成本/销售金额双重脱敏
  const dcA = await req('GET', '/api/reports/dept-consumption?from=2026-12-01&to=2026-12-31&dir=out', undefined, clerkToken);
  assert.equal(dcA.status, 200, dcA.text);
  assert.equal(dcA.data.canCost, false);
  assert.equal(dcA.data.canSale, false);
  assert.ok(dcA.data.summary.every(s => s.useDept !== 'B店车间'));
  assert.equal(dcA.data.summary[0].totalCostAmount, null);
  assert.equal(dcA.data.summary[0].totalSalesAmount, null);
  assert.equal(dcA.data.details[0].costAmount, null);
  assert.equal(dcA.data.details[0].salesAmount, null);
  assert.equal((await req('GET', `/api/reports/dept-consumption?from=2026-12-01&to=2026-12-31&wh=${whB}`, undefined, clerkToken)).status, 403);

  // 3. 物资明细报表：跨门店隔离 + 金额与库龄金额脱敏
  const msA = await req('GET', '/api/reports/material-summary?from=2026-12-01&to=2026-12-31', undefined, clerkToken);
  assert.equal(msA.status, 200, msA.text);
  assert.equal(msA.data.canCost, false);
  const rowA = msA.data.rows.find(r => r.productId === p1.id);
  assert.equal(rowA.endQ, 8); // 仅 A 店 10 - 2 = 8，不含 B 店 15
  assert.equal(rowA.endA, null);
  assert.equal(rowA.age1Y, null);
  assert.equal(rowA.ageSubTotal, null);
  assert.equal((await req('GET', `/api/reports/material-summary?from=2026-12-01&to=2026-12-31&wh=${whB}`, undefined, clerkToken)).status, 403);
});

test('Phase 1 (#122): 前端 computeAgingAmountBucketsFE 与 buildMaterialDetailSummary 精确对平校验', () => {
  const s = HTML.lastIndexOf('<script>');
  const e = HTML.lastIndexOf('</script>');
  const mainScript = HTML.slice(s + 8, e);
  assert.doesNotThrow(() => new vm.Script(mainScript));

  const startIdx = mainScript.indexOf('function computeAgingAmountBucketsFE(');
  const endIdx = mainScript.indexOf('async function exportMaterialDetailSummary()');
  assert.ok(startIdx > 0 && endIdx > startIdx);
  const ctx = {
    today: () => '2026-12-21',
    db: { checkDocs: [] },
    META: { defaultWh: 'w1' },
    stockSummary: () => [],
    topCatOf: c => c || '未分类',
    agingRows: () => [],
  };
  vm.runInNewContext(mainScript.slice(startIdx, endIdx), ctx);

  const res = ctx.computeAgingAmountBucketsFE([
    { q: 1, d: '2022-01-01' },
    { q: 1, d: '2024-06-01' },
    { q: 1, d: '2025-06-01' },
    { q: 1, d: '2026-11-01' },
  ], 4, 100.01, '2026-12-21');
  assert.equal(+(res.age1Y + res.age1_2Y + res.age2_3Y + res.age3YPlus).toFixed(2), 100.01);
  assert.equal(res.ageSubTotal, 100.01);
});
