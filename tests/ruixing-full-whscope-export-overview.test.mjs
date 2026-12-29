import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.js');
const HTML = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-full-r-'));
  const port = 44200 + Math.floor(Math.random() * 600);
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
  return { req, login, adminToken };
}

test('Packaging parity & generic design: inventory-overview.js synced in Dockerfile/Windows/fnOS, zero customer hardcode', () => {
  for (const rel of ['Dockerfile', 'windows/build-windows.ps1', 'fnos/build-fnos.ps1']) {
    const txt = fs.readFileSync(path.join(ROOT, rel), 'utf8');
    assert.ok(txt.includes('inventory-overview.js'), `${rel} must package src/inventory-overview.js`);
  }
  const ovSrc = fs.readFileSync(path.join(ROOT, 'src/inventory-overview.js'), 'utf8');
  assert.doesNotMatch(ovSrc, /瑞星|维护中心|电仪中心|十三类|13大类/);
  const srvSrc = fs.readFileSync(SERVER, 'utf8');
  const whBlock = srvSrc.slice(srvSrc.indexOf('function resolveUserWhPolicy'), srvSrc.indexOf('function resolveStrictImportWh'));
  assert.doesNotMatch(whBlock, /瑞星/);
});

test('Multi-warehouse isolation (whScopes): legacy compat, single/multi/all/none, shared wh requires explicit grant, archived wh fail-closed, transfer guard, dynamic revocation, backup restore', async t => {
  const { req, login, adminToken } = await startServer(t);
  const b0 = (await req('GET', '/api/backup', undefined, adminToken)).data.data;
  const wA = b0.warehouses[0].id;
  const wB = (await req('POST', '/api/warehouses', { name: '二号仓', code: 'WB' }, adminToken)).data.id;
  const wC = (await req('POST', '/api/warehouses', { name: '三号仓', code: 'WC' }, adminToken)).data.id;
  const wS = (await req('POST', '/api/warehouses', { name: '共享中心仓', code: 'WS', shared: true }, adminToken)).data.id;
  const wArch = (await req('POST', '/api/warehouses', { name: '停用仓', code: 'WA' }, adminToken)).data.id;

  const p1 = (await req('POST', '/api/products', { sku: 'MW-1', name: '测试料', unit: '个', cost: 10, stock: 0 }, adminToken)).data;
  await req('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wA, date: '2026-12-20', items: [{ productId: p1.id, qty: 10, price: 10 }] }, adminToken);
  await req('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wB, date: '2026-12-20', items: [{ productId: p1.id, qty: 20, price: 10 }] }, adminToken);
  await req('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wC, date: '2026-12-20', items: [{ productId: p1.id, qty: 40, price: 10 }] }, adminToken);
  await req('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wS, date: '2026-12-20', items: [{ productId: p1.id, qty: 80, price: 10 }] }, adminToken);

  const role = (await req('POST', '/api/roles', {
    name: '仓管通用',
    perms: ['dashboard', 'prod.view', 'prod.edit', 'inv.view', 'inv.in', 'inv.out', 'inv.check', 'inv.transfer', 'inv.export', 'reports', 'inv.cost'],
  }, adminToken)).data;
  const u1 = (await req('POST', '/api/users', { username: 'u_mw1', name: '测试员1', password: 'Password123!', roleId: role.id }, adminToken)).data;
  const u2 = (await req('POST', '/api/users', { username: 'u_mw2', name: '无权员', password: 'Password123!', roleId: role.id }, adminToken)).data;
  const u3 = (await req('POST', '/api/users', { username: 'u_mw3', name: '全仓覆盖员', password: 'Password123!', roleId: role.id }, adminToken)).data;
  const tok1 = await login('u_mw1', 'Password123!');
  const tok2 = await login('u_mw2', 'Password123!');
  const tok3 = await login('u_mw3', 'Password123!');

  // 1) Unconfigured legacy behavior: sees all 4 warehouses & total stock 150
  const d0 = (await req('GET', '/api/data', undefined, tok1)).data;
  const p0 = (d0.products || d0.data?.products).find(x => x.id === p1.id);
  assert.equal(p0.stock, 150, 'Unconfigured user must retain full warehouse access (未配置≠无权限)');

  // 2) Configure role = selected [wA, wB] (shared wS NOT checked!), u2 = none, u3 = all override
  const setSc = await req('PUT', '/api/settings/wh-scopes', {
    roles: { [role.id]: { mode: 'selected', whIds: [wA, wB], defaultWh: wB } },
    users: {
      [u2.id]: { mode: 'none', whIds: [], defaultWh: '' },
      [u3.id]: { mode: 'all', whIds: [], defaultWh: wA },
    },
  }, adminToken);
  assert.equal(setSc.status, 200, setSc.text);

  // u1 inherits [wA, wB]: stock = 30, CANNOT see wC or shared wS!
  const d1 = (await req('GET', '/api/data', undefined, tok1)).data;
  const p1v = (d1.products || d1.data?.products).find(x => x.id === p1.id);
  const w1Ids = (d1.warehouses || d1.data?.warehouses).map(w => w.id);
  assert.equal(p1v.stock, 30, 'Multi-warehouse user must see ONLY wA+wB stock (10+20=30)');
  assert.ok(w1Ids.includes(wA) && w1Ids.includes(wB) && !w1Ids.includes(wC) && !w1Ids.includes(wS), 'Shared warehouse must NOT be auto-allowed under whScopes');
  assert.equal(d1.settings.userWhScope.defaultWh, wB);

  // Direct API probes: wC and shared wS return 403!
  assert.equal((await req('GET', `/api/reports/material-summary?wh=${wC}`, undefined, tok1)).status, 403);
  assert.equal((await req('GET', `/api/reports/material-summary?wh=${wS}`, undefined, tok1)).status, 403);
  assert.equal((await req('GET', `/api/reports/inventory-overview?wh=${wC}`, undefined, tok1)).status, 403);
  assert.equal((await req('GET', `/api/reports/dept-consumption?wh=${wC}`, undefined, tok1)).status, 403);
  assert.equal((await req('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wC, date: '2026-12-28', items: [{ productId: p1.id, qty: 1 }] }, tok1)).status, 403);
  assert.equal((await req('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wS, date: '2026-12-28', items: [{ productId: p1.id, qty: 1 }] }, tok1)).status, 403);
  assert.equal((await req('POST', '/api/products/import', { wh: wC, rows: [{ sku: 'IMP-DENY', name: '禁入', stock: 1 }] }, tok1)).status, 403);

  // Cross-warehouse transfer: wA -> wB allowed (200), wA -> wC blocked (403), wC -> wA blocked (403)
  assert.equal((await req('POST', '/api/transfers', { from: wA, to: wC, items: [{ productId: p1.id, qty: 1 }] }, tok1)).status, 403);
  assert.equal((await req('POST', '/api/transfers', { from: wC, to: wA, items: [{ productId: p1.id, qty: 1 }] }, tok1)).status, 403);
  const trOk = await req('POST', '/api/transfers', { from: wA, to: wB, items: [{ productId: p1.id, qty: 2 }] }, tok1);
  assert.equal(trOk.status, 200, trOk.text);

  // Voiding cross-warehouse transfer A -> C created by admin must be 403 for u1
  const trAC = (await req('POST', '/api/transfers', { from: wA, to: wC, items: [{ productId: p1.id, qty: 1 }] }, adminToken)).data;
  assert.equal((await req('POST', `/api/transfers/${trAC.id}/void`, { reason: '越权作废' }, tok1)).status, 403);

  // 3) u2 (mode='none'): empty warehouses, 0 stock, 403 writes, empty overview
  const d2 = (await req('GET', '/api/data', undefined, tok2)).data;
  assert.equal((d2.warehouses || d2.data?.warehouses).length, 0);
  assert.equal((d2.products || d2.data?.products).find(x => x.id === p1.id).stock, 0);
  assert.equal((await req('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wA, date: '2026-12-28', items: [{ productId: p1.id, qty: 1 }] }, tok2)).status, 403);
  const ov2 = (await req('GET', '/api/reports/inventory-overview', undefined, tok2)).data;
  assert.equal(ov2.scope.mode, 'none');
  assert.equal(ov2.kpis.endingStock.skuCount, 0);

  // 4) u3 (user override mode='all'): sees all warehouses & stock 150
  const d3 = (await req('GET', '/api/data', undefined, tok3)).data;
  assert.equal((d3.products || d3.data?.products).find(x => x.id === p1.id).stock, 150);

  // 5) Dynamic revocation: remove wB from u1 immediately invalidates cache!
  await req('PUT', '/api/settings/wh-scopes', {
    roles: { [role.id]: { mode: 'selected', whIds: [wA, wB], defaultWh: wB } },
    users: { [u1.id]: { mode: 'selected', whIds: [wA], defaultWh: wA } },
  }, adminToken);
  const d1After = (await req('GET', '/api/data', undefined, tok1)).data;
  assert.equal((d1After.products || d1After.data?.products).find(x => x.id === p1.id).stock, 7, 'After revoking wB, u1 sees ONLY wA (10-2-1=7)');
  assert.equal((await req('GET', `/api/reports/material-summary?wh=${wB}`, undefined, tok1)).status, 403);

  // 6) Explicit grant of shared warehouse works; archived-only user fails closed (does NOT widen!)
  await req('PUT', '/api/warehouses/' + wArch, { name: '停用仓', code: 'WA', archived: true }, adminToken);
  await req('PUT', '/api/settings/wh-scopes', {
    roles: { [role.id]: { mode: 'selected', whIds: [wA, wS], defaultWh: wA } },
    users: { [u2.id]: { mode: 'selected', whIds: [wArch], defaultWh: '' } },
  }, adminToken);
  const d1Shared = (await req('GET', '/api/data', undefined, tok1)).data;
  assert.equal((d1Shared.products || d1Shared.data?.products).find(x => x.id === p1.id).stock, 87, 'Explicit shared grant adds wS (7+80=87)');
  const d2Arch = (await req('GET', '/api/data', undefined, tok2)).data;
  assert.equal((d2Arch.products || d2Arch.data?.products).find(x => x.id === p1.id).stock, 0, 'Archived bound warehouse must stay fail-closed');

  // 7) Backup & restore preserves whScopes
  const bak = (await req('GET', '/api/backup', undefined, adminToken)).data;
  assert.ok(bak.settings.whScopes && bak.settings.whScopes.roles[role.id]);
  await req('PUT', '/api/settings/wh-scopes', { roles: {}, users: {} }, adminToken);
  assert.equal((await req('POST', '/api/restore', bak, adminToken)).status, 200);
  const scAfter = (await req('GET', '/api/settings/wh-scopes', undefined, adminToken)).data;
  assert.deepEqual(scAfter.roles[role.id].whIds, [wA, wS]);
});

test('Grouped category export: natural sort, mixed units split, exact reconciliation, ambiguous sheet, cost & wh masking', async t => {
  const { req, login, adminToken } = await startServer(t);
  await req('PUT', '/api/categories', {
    list: ['十三、管道类', '二、五金类', '五金A/螺栓', '机械B/螺栓'],
  }, adminToken);
  const w2 = (await req('POST', '/api/warehouses', { name: '二仓', code: 'W2' }, adminToken)).data.id;
  const p1 = (await req('POST', '/api/products', { sku: 'G1', name: '钢管', unit: '吨', category: '十三、管道类', cost: 1000, stock: 2 }, adminToken)).data;
  const p2 = (await req('POST', '/api/products', { sku: 'G2', name: '管件', unit: '个', category: '十三、管道类', cost: 50, stock: 10 }, adminToken)).data;
  const p3 = (await req('POST', '/api/products', { sku: 'G3', name: '垫片', unit: '个', category: '二、五金类', cost: 5, stock: 20 }, adminToken)).data;
  const p4 = (await req('POST', '/api/products', { sku: 'G4', name: '歧义螺栓', unit: '盒', category: '螺栓', cost: 12, stock: 5 }, adminToken)).data;
  const p5 = (await req('POST', '/api/products', { sku: 'G5', name: '未分类品', unit: '个', category: '', cost: 8, stock: 3 }, adminToken)).data;
  await req('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: w2, date: '2026-12-20', items: [{ productId: p5.id, qty: 10, price: 8 }] }, adminToken);

  const exp = (await req('GET', '/api/reports/material-summary-export-data?mode=grouped&from=2026-12-01&to=2026-12-31', undefined, adminToken)).data;
  const names = exp.groups.map(g => g.topCat);
  assert.ok(names.indexOf('二、五金类') < names.indexOf('十三、管道类'), 'Natural sort must place 二 before 十三');
  assert.equal(names.at(-1), '未分类', '未分类 must always sort last');

  // Mixed units in 十三、管道类: never summed together!
  const g13 = exp.groups.find(g => g.topCat === '十三、管道类');
  assert.equal(g13.mixedUnits, true);
  assert.equal(g13.endQ.num, null);
  assert.ok(g13.endQ.text.includes('2 吨') && g13.endQ.text.includes('10 个'));
  assert.equal(g13.endA, 2500); // 2*1000 + 10*50

  // Strict reconciliation: detail sum == group subtotal sum == grand total
  const detSum = exp.groups.flatMap(g => g.rows).reduce((s, r) => s + r.endA, 0);
  const subSum = exp.groups.reduce((s, g) => s + g.endA, 0);
  assert.equal(Math.round(detSum * 100), Math.round(subSum * 100));
  assert.equal(Math.round(subSum * 100), Math.round(exp.grandTotal.endA * 100));

  // Ambiguous sheet populated
  assert.ok(exp.ambiguousRows.some(r => r.sku === 'G4' && r.candidates.length === 2));

  // No cost perm strips all amounts
  const ncRole = (await req('POST', '/api/roles', { name: '无成本导出', perms: ['inv.view', 'inv.export'] }, adminToken)).data;
  await req('POST', '/api/users', { username: 'u_nc', name: '无成本', password: 'Password123!', roleId: ncRole.id }, adminToken);
  const ncTok = await login('u_nc', 'Password123!');
  const expNc = (await req('GET', '/api/reports/material-summary-export-data?mode=grouped&from=2026-12-01&to=2026-12-31', undefined, ncTok)).data;
  assert.equal(expNc.canCost, false);
  assert.equal(expNc.grandTotal.endA, null);
  assert.equal(expNc.groups[0].endA, null);
  assert.equal(expNc.groups[0].rows[0].endA, null);
});

test('Inventory & Procurement Overview (5A + 5B): cross-month cutoff, draft exclusion, return reversal, over-receipt, cross-wh masking, alerts, reconciliation', async t => {
  const { req, login, adminToken } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['inventory', 'products', 'purchase', 'sales', 'parties', 'finance', 'hr', 'reports'] }, adminToken);
  const b0 = (await req('GET', '/api/backup', undefined, adminToken)).data.data;
  const wA = b0.warehouses[0].id;
  const wCenter = (await req('POST', '/api/warehouses', { name: '中心收货仓', code: 'WC' }, adminToken)).data.id;
  const duA = (await req('POST', '/api/demand-units', { name: '维护一区' }, adminToken)).data;
  const p = (await req('POST', '/api/products', { sku: 'OV-1', name: '核心备件', unit: '个', cost: 100, price: 150, stock: 0, safety: 50 }, adminToken)).data;
  const sup = (await req('POST', '/api/suppliers', { name: '供应商甲', contact: '李', phone: '13800001111' }, adminToken)).data;

  // Draft PR must NOT count as submitted
  await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: '草稿申请',
    date: '2026-11-10', planMonth: '2026-11', demandUnitId: duA.id,
    items: [{ productId: p.id, qty: 10, unit: '个', demandUnitId: duA.id }],
  }, adminToken);

  // Create approver user
  const apprRole = (await req('POST', '/api/roles', { name: '请购审批员', perms: ['purchase', 'purchase.request.approve', 'inv.view'] }, adminToken)).data;
  await req('POST', '/api/users', { username: 'appr_ov', name: '审批员', password: 'Password123!', roleId: apprRole.id }, adminToken);
  const apprTok = await login('appr_ov', 'Password123!');

  // Formal PR submitted in Nov (100 units), approved, converted to PO in wCenter
  const prDraft = (await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: '核心备件计划',
    date: '2026-11-20', planMonth: '2026-11', needDate: '2026-12-01', demandUnitId: duA.id,
    items: [{ productId: p.id, qty: 100, unit: '个', estimatedPrice: 100, demandUnitId: duA.id, planMonth: '2026-11' }],
  }, adminToken)).data;
  const sub = await req('POST', `/api/purchase-requests/${prDraft.id}/actions/submit`, {
    idempotencyKey: crypto.randomUUID(), version: prDraft.version,
    steps: [{ name: '审批', mode: 'all', approvers: ['appr_ov'] }],
  }, adminToken);
  assert.equal(sub.status, 200, sub.text);
  const prApp = await req('POST', `/api/purchase-requests/${prDraft.id}/actions/approve`, {
    idempotencyKey: crypto.randomUUID(), version: sub.data.version,
  }, apprTok);
  assert.equal(prApp.status, 200, prApp.text);
  const pr = prApp.data;

  const conv = await req('POST', '/api/purchase-requests/convert', {
    idempotencyKey: crypto.randomUUID(), supplierId: sup.id, date: '2026-11-22', wh: wCenter,
    sources: [{ requestId: pr.id, lineId: pr.items[0].lineId, version: pr.version, qty: 100, price: 100 }],
  }, adminToken);
  assert.equal(conv.status, 200, conv.text);
  const poId = conv.data.purchase?.id || conv.data.id;
  const poApp = await req('POST', `/api/orders/purchase/${poId}/approve`, {}, adminToken);
  assert.equal(poApp.status, 200, poApp.text);

  // Partial receipt 60 in Dec (in wCenter!)
  const recDec = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', wh: wCenter, date: '2026-12-05', srcOrderId: poId, srcOrderKind: 'purchase',
    items: [{ productId: p.id, qty: 60, unit: '个', price: 100 }],
  }, adminToken);
  assert.equal(recDec.status, 200, recDec.text);

  // Remaining 40 via PO + 5 over-receipt via planNo on 2026-12-28 (future relative to 2026-12-10 cutoff!)
  const recLate = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', wh: wCenter, date: '2026-12-28', srcOrderId: poId, srcOrderKind: 'purchase',
    items: [{ productId: p.id, qty: 40, unit: '个', price: 100 }],
  }, adminToken);
  assert.equal(recLate.status, 200, recLate.text);

  const recOver = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', wh: wCenter, date: '2026-12-28', planNo: pr.no,
    items: [{ productId: p.id, qty: 5, unit: '个', price: 100 }],
  }, adminToken);
  assert.equal(recOver.status, 200, recOver.text);

  // Purchase return reversal of 5 on 2026-12-28 (so net received for plan = 100)
  const retDoc = await req('POST', '/api/stockdocs', {
    dir: 'out', type: '采购退货', wh: wCenter, date: '2026-12-28',
    items: [{ productId: p.id, qty: 5, unit: '个', price: 100 }],
  }, adminToken);
  assert.equal(retDoc.status, 200, retDoc.text);

  // Unplanned purchase receipt (counts in actual receipts, NOT inflating approved plan)
  await req('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', wh: wA, date: '2026-12-15',
    items: [{ productId: p.id, qty: 5, price: 100 }],
  }, adminToken);

  // Consumption outbound
  await req('POST', '/api/stockdocs', {
    dir: 'out', type: '其他出库', wh: wA, date: '2026-12-16', useDept: '维修班',
    items: [{ productId: p.id, qty: 2, price: 100 }],
  }, adminToken);

  // Cutoff query: to=2026-12-10 must show arrived=60, pending=40 (NOT including Dec 28 receipt!)
  // Note: PR was formally submitted via /actions/submit using wall-clock today (UTC), so ovCut(to=2026-12-10)
  // correctly excludes the later submission timestamp from planSubmitted while still tracking planMonth 2026-11 execution!
  const ovCut = (await req('GET', '/api/reports/inventory-overview?from=2026-11-01&to=2026-12-10', undefined, adminToken)).data;
  const subToday = new Date().toISOString().slice(0, 10);
  assert.equal(ovCut.kpis.planSubmitted.docCount, subToday <= '2026-12-10' ? 1 : 0, 'firstSubmitInfo uses real submit timestamp');
  assert.equal(ovCut.kpis.purchaseReceipt.docCount, 1);
  assert.equal(ovCut.kpis.planPending.lineCount, 1);
  assert.equal(ovCut.kpis.planPending.overdueLines, 1, 'Past needDate 2026-12-01 with remaining 40 must be overdue');
  assert.equal(ovCut.kpis.rates.completionRate, 60);
  // Monthly summary balance must NOT accumulate across months (matches Dec 10 ending stock = 60)
  assert.equal(ovCut.kpis.endingStock.endingValue, 6000);
  assert.equal(ovCut.byMonthTotal.endValue, 6000);

  // Full cutoff: to=max(2026-12-28, subToday) -> draft excluded (docCount=1), 100% completed, 0 pending, ending stock = 100 + 5 - 2 = 103
  const fullTo = subToday > '2026-12-28' ? subToday : '2026-12-28';
  const ovFull = (await req('GET', `/api/reports/inventory-overview?from=2026-11-01&to=${fullTo}`, undefined, adminToken)).data;
  assert.equal(ovFull.kpis.planSubmitted.docCount, 1, 'Draft PR must be excluded');
  assert.equal(ovFull.kpis.planSubmitted.lineCount, 1);
  assert.equal(ovFull.kpis.rates.completionRate, 100);
  assert.equal(ovFull.kpis.planPending.lineCount, 0);
  assert.equal(ovFull.kpis.endingStock.endingValue, 10300);
  assert.equal(ovFull.kpis.purchaseReceipt.docCount, 4, '2 PO receipts + 1 over-receipt + 1 unplanned receipt');
  assert.equal(ovFull.kpis.purchaseReceipt.returnDocs, 1, '1 purchase return');
  assert.equal(ovFull.rankings.consumptionTop10.length, 1);
  assert.equal(ovFull.rankings.consumptionTop10[0].qty, 2);

  // Map duA -> wA after central receiving in wCenter (tests cross-warehouse central receiving masking!)
  const updDu = await req('PUT', `/api/demand-units/${duA.id}`, { name: '维护一区', storeId: wA }, adminToken);
  assert.equal(updDu.status, 200, updDu.text);
  await req('PUT', '/api/warehouses/' + wA, { name: b0.warehouses[0].name, demandUnitId: duA.id }, adminToken);

  // Cross-warehouse central receiving masking: user bound ONLY to wA sees PR completed (100%), crossWhRestricted=true, NO wCenter docNo leaked!
  const aRole = (await req('POST', '/api/roles', { name: 'A仓专员', perms: ['dashboard', 'inv.view', 'reports', 'purchase.request'] }, adminToken)).data;
  const uA = (await req('POST', '/api/users', { username: 'u_wa_only', name: 'A仓员', password: 'Password123!', roleId: aRole.id }, adminToken)).data;
  await req('PUT', '/api/settings/wh-scopes', { users: { [uA.id]: { mode: 'selected', whIds: [wA], defaultWh: wA } } }, adminToken);
  const aTok = await login('u_wa_only', 'Password123!');
  const ovA = (await req('GET', '/api/reports/inventory-overview?from=2026-11-01&to=2026-12-28', undefined, aTok)).data;
  assert.equal(ovA.kpis.rates.completionRate, 100, 'Cross-warehouse receipt must NOT falsely report 0%');
  assert.equal(ovA.warnings.crossWhRestrictedLines, 1);
  assert.equal(ovA.drill.planLines[0].crossWhRestricted, true);
  assert.equal(ovA.drill.planLines[0].receipts.length, 0, 'Unauthorized central warehouse receipt details must NOT leak');
  assert.equal(ovA.kpis.endingStock.qtyByUnit.text, '3 个', 'wA physical stock is 5 - 2 = 3');

  // Verify parity with material-summary API
  const msA = (await req('GET', '/api/reports/material-summary?from=2026-11-01&to=2026-12-28', undefined, aTok)).data;
  assert.equal(msA.rows.find(r => r.productId === p.id).endQ, 3);

  // Closed remainder check: PR of 20 units, convert 10 to PO, close remainder -> chaseRemainingQty = 10, closedUnallocRem = 10
  const pr2Draft = (await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: '关闭余量计划',
    date: '2026-11-21', planMonth: '2026-11', demandUnitId: duA.id,
    items: [{ productId: p.id, qty: 20, unit: '个', estimatedPrice: 100, demandUnitId: duA.id, planMonth: '2026-11' }],
  }, adminToken)).data;
  const sub2 = await req('POST', `/api/purchase-requests/${pr2Draft.id}/actions/submit`, {
    idempotencyKey: crypto.randomUUID(), version: pr2Draft.version,
    steps: [{ name: '审批', mode: 'all', approvers: ['appr_ov'] }],
  }, adminToken);
  const pr2 = (await req('POST', `/api/purchase-requests/${pr2Draft.id}/actions/approve`, {
    idempotencyKey: crypto.randomUUID(), version: sub2.data.version,
  }, apprTok)).data;
  const conv2 = await req('POST', '/api/purchase-requests/convert', {
    idempotencyKey: crypto.randomUUID(), supplierId: sup.id, date: '2026-11-23', wh: wA,
    sources: [{ requestId: pr2.id, lineId: pr2.items[0].lineId, version: pr2.version, qty: 10, price: 100 }],
  }, adminToken);
  assert.equal(conv2.status, 200, conv2.text);
  const pr2Cur = (await req('GET', `/api/purchase-requests/${pr2.id}`, undefined, adminToken)).data;
  const cl2 = await req('POST', `/api/purchase-requests/${pr2.id}/actions/close`, {
    idempotencyKey: crypto.randomUUID(), version: pr2Cur.version, reason: '剩余无需采购',
  }, adminToken);
  assert.equal(cl2.status, 200, cl2.text);
  const ovCl = (await req('GET', '/api/reports/inventory-overview?from=2026-11-01&to=2026-12-28', undefined, adminToken)).data;
  const clLine = ovCl.drill.planLines.find(x => x.requestId === pr2.id);
  assert.ok(clLine, 'Closed PR line must still appear');
  assert.equal(clLine.closed, true);
  assert.equal(clLine.closedUnallocRem, 10);
  assert.equal(clLine.remainingQty, 20);
  assert.equal(clLine.chaseRemainingQty, 10, 'Chasing remaining qty should only track converted PO qty (10), not closed unallocated (10)');
});
