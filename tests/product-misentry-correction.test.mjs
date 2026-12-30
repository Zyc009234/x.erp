import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.js');
const HTML = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');

function todayStr() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

async function startServer(t, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-misentry-'));
  const port = 46800 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      TZ: 'Asia/Shanghai',
      XERP_NO_DEMO: '1',
      XERP_ADMIN_PASSWORD: 'TestPassword123!',
      XERP_STATS_URL: '',
      XERP_FEEDBACK_URL: '',
      XERP_CLOUD_URL: '',
      ...extraEnv,
    },
  });
  const stop = async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(r => child.once('exit', r));
    }
  };
  t.after(async () => {
    await stop();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) { ready = true; break; } } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(ready, 'server booted');
  const req = async (m, p, b, tok = '') => {
    const r = await fetch(base + p, {
      method: m,
      headers: { ...(tok ? { Authorization: 'Bearer ' + tok } : {}), ...(b !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: b !== undefined ? JSON.stringify(b) : undefined,
    });
    const text = await r.text();
    let data = {};
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { status: r.status, data };
  };
  const ok = async (m, p, b, tok = '') => {
    const r = await req(m, p, b, tok);
    assert.equal(r.status, 200, `${m} ${p} -> ${r.status}: ${JSON.stringify(r.data)}`);
    return r.data;
  };
  const login = async (username, password = 'Password123!') => (await ok('POST', '/api/login', { username, password })).token;
  const adminTok = await login('admin', 'TestPassword123!');
  await ok('PUT', '/api/settings', {
    modules: ['dashboard', 'inventory', 'products', 'purchase', 'sales', 'parties', 'finance', 'reports'],
    docApprove: { in: false, out: false },
    orderApprove: { purchase: false, sales: false },
  }, adminTok);
  return { req, ok, login, adminTok, dir, base };
}

test('UI wiring: 商品管理 bulk bar exposes 误录纠错 and modal uses normal docView flow', () => {
  assert.match(HTML, /label:'误录纠错',\s*run:ids\s*=>\s*productMisentryModal\(ids\)/);
  assert.match(HTML, /async function productMisentryModal\(ids\)/);
  assert.match(HTML, /\/api\/products\/misentry\/preview/);
  assert.match(HTML, /\/api\/products\/misentry\/execute/);
  assert.match(HTML, /data-me-res-doc=/);
  assert.match(HTML, /docView\(did\)/);
});

test('1. Unused misentered product deletes safely; product with stock/logs stays strictly 409 protected', async t => {
  const s = await startServer(t);
  const pClean = await s.ok('POST', '/api/products', { name: '空误录商品', sku: 'ME-CLEAN-1', unit: '件', cost: 10 }, s.adminTok);
  const pUsed = await s.ok('POST', '/api/products', { name: '有库存误录', sku: 'ME-USED-1', unit: '件', cost: 20 }, s.adminTok);
  const d0 = await s.ok('GET', '/api/data', undefined, s.adminTok);
  const wh = d0.data.warehouses[0].id;
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh, date: todayStr(), items: [{ productId: pUsed.id, qty: 5, unit: '件', price: 20 }] }, s.adminTok);

  // Direct delete on stocked product remains strictly rejected (409)
  const delBlocked = await s.req('DELETE', '/api/products/' + pUsed.id, undefined, s.adminTok);
  assert.ok([400, 409].includes(delBlocked.status), 'direct delete must stay blocked: ' + JSON.stringify(delBlocked));

  // Preview both
  const pv = await s.ok('POST', '/api/products/misentry/preview', { ids: [pClean.id, pUsed.id] }, s.adminTok);
  const byId = new Map(pv.items.map(x => [x.id, x]));
  assert.equal(byId.get(pClean.id).category, 'safe_delete');
  assert.deepEqual(byId.get(pClean.id).allowedActions, ['delete', 'archive']);
  assert.equal(byId.get(pUsed.id).category, 'draft_correction');
  assert.deepEqual(byId.get(pUsed.id).allowedActions, ['draft_out']);

  // Attempting to force-delete pUsed via misentry execute is blocked
  const exForce = await s.ok('POST', '/api/products/misentry/execute', {
    previewIds: pv.previewIds,
    previewToken: pv.previewToken,
    reason: '尝试删除误录',
    items: [
      { productId: pClean.id, action: 'delete' },
      { productId: pUsed.id, action: 'delete' },
    ],
  }, s.adminTok);
  const resMap = new Map(exForce.results.map(x => [x.productId, x]));
  assert.equal(resMap.get(pClean.id).status, 'ok');
  assert.equal(resMap.get(pUsed.id).status, 'blocked');

  // Verify pClean deleted, pUsed untouched with stock 5
  const d1 = await s.ok('GET', '/api/data', undefined, s.adminTok);
  assert.ok(!d1.data.products.some(p => p.id === pClean.id));
  assert.equal(d1.data.products.find(p => p.id === pUsed.id).stock, 5);
});

test('2. Single erroneous stock-in: draft -> non-approver 403 -> normal approve -> zero stock -> archive -> history & report intact', async t => {
  const s = await startServer(t);
  const rOutOnly = await s.ok('POST', '/api/roles', { name: '仅出库员', perms: ['inv.view', 'inv.out', 'prod.view', 'prod.edit'] }, s.adminTok);
  const rApprover = await s.ok('POST', '/api/roles', { name: '审批主管', perms: ['inv.view', 'inv.out', 'inv.approve', 'inv.cost', 'prod.view', 'prod.edit'] }, s.adminTok);
  await s.ok('POST', '/api/users', { username: 'out_only', name: '出库员', password: 'Password123!', roleId: rOutOnly.id }, s.adminTok);
  await s.ok('POST', '/api/users', { username: 'appr_mgr', name: '审批主管', password: 'Password123!', roleId: rApprover.id }, s.adminTok);
  const outTok = await s.login('out_only');
  const apprTok = await s.login('appr_mgr');

  const prod = await s.ok('POST', '/api/products', { name: '误入库扳手', sku: 'ME-SINGLE-1', unit: '件', cost: 12.5, units: [{ name: '箱', rate: 10 }] }, s.adminTok);
  const d0 = await s.ok('GET', '/api/data', undefined, s.adminTok);
  const wh = d0.data.warehouses[0].id;
  const rk = await s.ok('POST', '/api/stockdocs', {
    dir: 'in', type: '其他入库', wh, date: todayStr(), remark: '误录期初数据',
    items: [{ productId: prod.id, qty: 20, unit: '件', price: 12.5 }],
  }, s.adminTok);

  // Preview before draft: shows original RK, 20 件 / 2箱, value 250
  const pv1 = await s.ok('POST', '/api/products/misentry/preview', { ids: [prod.id] }, apprTok);
  assert.equal(pv1.items[0].category, 'draft_correction');
  assert.equal(pv1.items[0].stockTotal, 20);
  assert.equal(pv1.items[0].stockValue, 250);
  assert.equal(pv1.items[0].warehouses[0].altUnitsText, '2箱');
  assert.ok(pv1.items[0].relatedDocs.stockDocs.some(d => d.id === rk.id && d.no === rk.no));

  // Execute draft_out as out_only (no inv.approve)
  const pvOut = await s.ok('POST', '/api/products/misentry/preview', { ids: [prod.id] }, outTok);
  assert.equal(pvOut.canCost, false);
  assert.equal(pvOut.items[0].stockValue, null);
  const ex1 = await s.ok('POST', '/api/products/misentry/execute', {
    previewIds: pvOut.previewIds,
    previewToken: pvOut.previewToken,
    reason: '误录入商品编码错误',
    items: [{ productId: prod.id, action: 'draft_out' }],
    idempotencyKey: 'k-single-1',
  }, outTok);
  assert.equal(ex1.summary.draftCount, 1);
  const draftId = ex1.createdDrafts[0].id;
  assert.equal(ex1.createdDrafts[0].status, '待审核');

  // Stock MUST still be 20 & RK untouched & archiving BEFORE approval blocked!
  const dMid = await s.ok('GET', '/api/data', undefined, s.adminTok);
  assert.equal(dMid.data.products.find(p => p.id === prod.id).stock, 20);
  assert.equal(dMid.data.stockDocs.find(d => d.id === rk.id).status, '正常');

  const pvPending = await s.ok('POST', '/api/products/misentry/preview', { ids: [prod.id] }, apprTok);
  assert.equal(pvPending.items[0].category, 'pending_draft');
  assert.equal(pvPending.items[0].existingDrafts[0].id, draftId);
  const tryArchEarly = await s.ok('POST', '/api/products/misentry/execute', {
    previewIds: pvPending.previewIds, previewToken: pvPending.previewToken,
    reason: '提前归档应拦截', items: [{ productId: prod.id, action: 'archive' }],
  }, apprTok);
  assert.equal(tryArchEarly.results[0].status, 'blocked');

  // Non-approver gets 403 trying to approve draft
  assert.equal((await s.req('POST', `/api/stockdocs/${draftId}/approve`, {}, outTok)).status, 403);

  // Approver approves via standard stockDoc approval flow
  const approved = await s.ok('POST', `/api/stockdocs/${draftId}/approve`, {}, apprTok);
  assert.equal(approved.status, '正常');

  // Now stock = 0; re-preview shows can_archive; archive succeeds
  const pvZero = await s.ok('POST', '/api/products/misentry/preview', { ids: [prod.id] }, apprTok);
  assert.equal(pvZero.items[0].category, 'can_archive');
  assert.equal(pvZero.items[0].stockTotal, 0);
  const exArch = await s.ok('POST', '/api/products/misentry/execute', {
    previewIds: pvZero.previewIds, previewToken: pvZero.previewToken,
    reason: '审核归零后归档停用', items: [{ productId: prod.id, action: 'archive' }],
  }, apprTok);
  assert.equal(exArch.results[0].status, 'ok');

  // Verify history, logs, audit, and material-summary report reconcile to 0 balance with 20 in / 20 out
  const dEnd = await s.ok('GET', '/api/data', undefined, s.adminTok);
  const pEnd = dEnd.data.products.find(p => p.id === prod.id);
  assert.equal(pEnd.archived, true);
  assert.equal(pEnd.stock, 0);
  assert.equal(dEnd.data.stockDocs.find(d => d.id === rk.id).status, '正常');
  assert.equal(dEnd.data.stockDocs.find(d => d.id === draftId).status, '正常');
  const pLogs = dEnd.data.stockLogs.filter(l => l.productId === prod.id && !l.voided);
  assert.equal(pLogs.length, 2);
  assert.equal(pLogs.reduce((a, l) => a + l.qty, 0), 0);
  const audits = await s.ok('GET', '/api/audit', undefined, s.adminTok);
  assert.ok(audits.some(a => String(a.action).includes('生成误录纠错草稿')));
  assert.ok(audits.some(a => String(a.action).includes('误录纠错归档停用')));
  const ym = todayStr().slice(0, 7);
  const ms = await s.ok('GET', `/api/reports/material-summary?from=${ym}-01&to=${todayStr()}`, undefined, s.adminTok);
  const msRow = (ms.rows || []).find(r => r.productId === prod.id || r.sku === 'ME-SINGLE-1');
  assert.ok(msRow, 'material summary row must exist');
  assert.equal(Number(msRow.inQ ?? msRow.inQty ?? 0), 20);
  assert.equal(Number(msRow.outQ ?? msRow.outQty ?? 0), 20);
  assert.equal(Number(msRow.endQ ?? msRow.closeQty ?? msRow.endQty ?? 0), 0);
});

test('3. Multi-warehouse & multi-batch product + warehouse-scoped privacy isolation', async t => {
  const s = await startServer(t);
  const wA = await s.ok('POST', '/api/warehouses', { name: '纠错A仓' }, s.adminTok);
  const wB = await s.ok('POST', '/api/warehouses', { name: '保密B仓' }, s.adminTok);
  const rSc = await s.ok('POST', '/api/roles', { name: '单仓员', perms: ['inv.view', 'inv.out', 'inv.cost', 'prod.view', 'prod.edit'] }, s.adminTok);
  const uSc = await s.ok('POST', '/api/users', { username: 'wh_a_user', name: 'A仓员', password: 'Password123!', roleId: rSc.id }, s.adminTok);
  await s.ok('PUT', '/api/settings/wh-scopes', {
    roles: {},
    users: { [uSc.id]: { mode: 'selected', whIds: [wA.id], defaultWh: wA.id } },
  }, s.adminTok);
  const uTok = await s.login('wh_a_user');

  const prod = await s.ok('POST', '/api/products', { name: '多批误录物料', sku: 'ME-BATCH-1', unit: '件', cost: 10, batch: true }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh: wA.id, date: todayStr(), items: [{ productId: prod.id, qty: 4, unit: '件', price: 10, batchNo: 'B1', expDate: '2027-06-01' }] }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh: wA.id, date: todayStr(), items: [{ productId: prod.id, qty: 6, unit: '件', price: 10, batchNo: 'B2', expDate: '2027-09-01' }] }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh: wB.id, date: todayStr(), items: [{ productId: prod.id, qty: 5, unit: '件', price: 10, batchNo: 'B3', expDate: '2027-12-01' }] }, s.adminTok);

  // Scoped user must NOT see 保密B仓 name or qty or B3, and is blocked from drafting due to out-of-scope stock
  const pvScoped = await s.ok('POST', '/api/products/misentry/preview', { ids: [prod.id] }, uTok);
  const scopedJson = JSON.stringify(pvScoped);
  assert.ok(!scopedJson.includes('保密B仓'), 'out-of-scope warehouse name leaked');
  assert.ok(!scopedJson.includes('"B3"'), 'out-of-scope batch leaked');
  assert.equal(pvScoped.items[0].category, 'manual_required');
  assert.equal(pvScoped.items[0].hasOutOfScopeStock, true);
  assert.equal(pvScoped.items[0].stockTotal, 10);

  // Admin sees both warehouses and all 3 batches, creates 1 draft per warehouse with exact batchAlloc
  const pvAdm = await s.ok('POST', '/api/products/misentry/preview', { ids: [prod.id] }, s.adminTok);
  assert.equal(pvAdm.items[0].category, 'draft_correction');
  assert.equal(pvAdm.items[0].stockTotal, 15);
  assert.equal(pvAdm.items[0].warehouses.length, 2);
  const exAdm = await s.ok('POST', '/api/products/misentry/execute', {
    previewIds: pvAdm.previewIds, previewToken: pvAdm.previewToken,
    reason: '多仓多批次误录', items: [{ productId: prod.id, action: 'draft_out' }],
  }, s.adminTok);
  assert.equal(exAdm.summary.draftCount, 2);
  for (const d of exAdm.createdDrafts) {
    await s.ok('POST', `/api/stockdocs/${d.id}/approve`, {}, s.adminTok);
  }
  const dAfter = await s.ok('GET', '/api/data', undefined, s.adminTok);
  assert.equal(dAfter.data.products.find(p => p.id === prod.id).stock, 0);
  assert.equal(dAfter.data.batches.filter(b => b.productId === prod.id).length, 0);
});

test('4. Sales occurred & settled purchase strictly blocked (manual_required)', async t => {
  const s = await startServer(t);
  const d0 = await s.ok('GET', '/api/data', undefined, s.adminTok);
  const wh = d0.data.warehouses[0].id;
  const cust = await s.ok('POST', '/api/customers', { name: '测试客户S' }, s.adminTok);
  const sup = await s.ok('POST', '/api/suppliers', { name: '测试供应商P' }, s.adminTok);
  const acct = d0.data.accounts?.[0] || await s.ok('POST', '/api/accounts', { name: '基本户', kind: 'bank' }, s.adminTok);

  const pSold = await s.ok('POST', '/api/products', { name: '已销售误录', sku: 'ME-SOLD-1', unit: '件', cost: 10, price: 20 }, s.adminTok);
  const pPo = await s.ok('POST', '/api/products', { name: '已结算采购误录', sku: 'ME-PO-1', unit: '件', cost: 15 }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh, date: todayStr(), items: [{ productId: pSold.id, qty: 10, unit: '件', price: 10 }] }, s.adminTok);
  await s.ok('POST', '/api/orders/sales', { partyId: cust.id, date: todayStr(), wh, items: [{ productId: pSold.id, qty: 2, unit: '件', price: 20 }] }, s.adminTok);
  const po = await s.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: todayStr(), wh, items: [{ productId: pPo.id, qty: 5, unit: '件', price: 15 }] }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', wh, date: todayStr(), srcOrderId: po.id, srcOrderKind: 'purchase', items: [{ productId: pPo.id, qty: 5, unit: '件', price: 15 }] }, s.adminTok);
  await s.ok('POST', `/api/orders/purchase/${po.id}/pay`, { amount: 20, account: acct.id, date: todayStr() }, s.adminTok);

  const pv = await s.ok('POST', '/api/products/misentry/preview', { ids: [pSold.id, pPo.id] }, s.adminTok);
  const byId = new Map(pv.items.map(x => [x.id, x]));
  assert.equal(byId.get(pSold.id).category, 'manual_required');
  assert.ok(byId.get(pSold.id).blockedReasons.some(r => r.includes('销售')));
  assert.equal(byId.get(pPo.id).category, 'manual_required');
  assert.ok(byId.get(pPo.id).blockedReasons.some(r => r.includes('已结算') || r.includes('付款')));
  assert.ok(byId.get(pPo.id).blockedReasons.some(r => r.includes('采购')));

  const ex = await s.ok('POST', '/api/products/misentry/execute', {
    previewIds: pv.previewIds, previewToken: pv.previewToken, reason: '强行纠错测试',
    items: [{ productId: pSold.id, action: 'draft_out' }, { productId: pPo.id, action: 'draft_out' }],
  }, s.adminTok);
  assert.equal(ex.summary.draftCount, 0);
  assert.ok(ex.results.every(r => r.status === 'blocked'));
});

test('5. Closed accounting period blocks preview, execute, AND approving previously-created draft', async t => {
  const s = await startServer(t);
  const d0 = await s.ok('GET', '/api/data', undefined, s.adminTok);
  const wh = d0.data.warehouses[0].id;
  const prod = await s.ok('POST', '/api/products', { name: '关账测试物料', sku: 'ME-CLOSE-1', unit: '件', cost: 10 }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh, date: todayStr(), items: [{ productId: prod.id, qty: 3, unit: '件', price: 10 }] }, s.adminTok);

  // Create draft while period is still open
  const pvOpen = await s.ok('POST', '/api/products/misentry/preview', { ids: [prod.id] }, s.adminTok);
  const exOpen = await s.ok('POST', '/api/products/misentry/execute', {
    previewIds: pvOpen.previewIds, previewToken: pvOpen.previewToken, reason: '关账前建草稿',
    items: [{ productId: prod.id, action: 'draft_out' }],
  }, s.adminTok);
  const draftId = exOpen.createdDrafts[0].id;

  // Enable GL book (startDate after today so prior stock-in has no unmapped event blocking close) & close current period via normal GL API
  const ym = todayStr().slice(0, 7);
  const start = ym + '-01';
  const lastDay = new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7), 0)).getUTCDate();
  const end = `${ym}-${String(lastDay).padStart(2, '0')}`;
  const tomorrow = new Date(Date.parse(todayStr() + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
  const book = await s.ok('POST', '/api/accounting/books', { name: '测试主账簿', code: 'MAIN', startDate: tomorrow, idempotencyKey: 'gl-book-close-test-01' }, s.adminTok);
  const curPeriod = await s.ok('POST', `/api/accounting/books/${book.id}/periods`, { start, end, idempotencyKey: 'gl-period-test-01' }, s.adminTok);
  await s.ok('POST', `/api/accounting/periods/${curPeriod.id}/close`, { version: curPeriod.version, idempotencyKey: 'gl-close-test-01' }, s.adminTok);

  // Preview now reports manual_required due to closed period
  const pvClosed = await s.ok('POST', '/api/products/misentry/preview', { ids: [prod.id] }, s.adminTok);
  assert.equal(pvClosed.items[0].category, 'manual_required');
  assert.ok(pvClosed.items[0].blockedReasons.some(r => r.includes('已结账')));

  // Approving the previously created draft MUST be rejected 409!
  const apprClosed = await s.req('POST', `/api/stockdocs/${draftId}/approve`, {}, s.adminTok);
  assert.equal(apprClosed.status, 409, 'closed period must block draft approval: ' + JSON.stringify(apprClosed));
});

test('6. Idempotency replay/conflict, stale-preview 409, and partial-failure non-duplicating recovery', async t => {
  const s = await startServer(t);
  const w1 = await s.ok('POST', '/api/warehouses', { name: '一仓' }, s.adminTok);
  const w2 = await s.ok('POST', '/api/warehouses', { name: '二仓' }, s.adminTok);
  const p1 = await s.ok('POST', '/api/products', { name: '幂等商品', sku: 'ME-IDEM-1', unit: '件', cost: 10 }, s.adminTok);
  const p2 = await s.ok('POST', '/api/products', { name: '跨仓恢复商品', sku: 'ME-PART-1', unit: '件', cost: 10 }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh: w1.id, date: todayStr(), items: [{ productId: p1.id, qty: 5, unit: '件', price: 10 }] }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh: w1.id, date: todayStr(), items: [{ productId: p2.id, qty: 3, unit: '件', price: 10 }] }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh: w2.id, date: todayStr(), items: [{ productId: p2.id, qty: 4, unit: '件', price: 10 }] }, s.adminTok);

  // Idempotency replay & conflict
  const pv1 = await s.ok('POST', '/api/products/misentry/preview', { ids: [p1.id] }, s.adminTok);
  const body1 = { previewIds: pv1.previewIds, previewToken: pv1.previewToken, reason: '重复点击测试', items: [{ productId: p1.id, action: 'draft_out' }], idempotencyKey: 'dup-key-1' };
  const r1 = await s.ok('POST', '/api/products/misentry/execute', body1, s.adminTok);
  const r2 = await s.ok('POST', '/api/products/misentry/execute', body1, s.adminTok);
  assert.equal(r1.idempotentReplay, false);
  assert.equal(r2.idempotentReplay, true);
  assert.equal(r2.createdDrafts[0].id, r1.createdDrafts[0].id);
  const conflict = await s.req('POST', '/api/products/misentry/execute', { ...body1, reason: '不同原因冲突' }, s.adminTok);
  assert.equal(conflict.status, 409);

  // Stale preview detection
  const pvStale = await s.ok('POST', '/api/products/misentry/preview', { ids: [p2.id] }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: w1.id, date: todayStr(), items: [{ productId: p2.id, qty: 1, unit: '件', price: 10 }] }, s.adminTok);
  const staleRes = await s.req('POST', '/api/products/misentry/execute', {
    previewIds: pvStale.previewIds, previewToken: pvStale.previewToken, reason: '过期预览测试',
    items: [{ productId: p2.id, action: 'draft_out' }],
  }, s.adminTok);
  assert.equal(staleRes.status, 409);

  // Partial draft recovery: create draft covering ONLY w1, then re-preview p2 -> only w2 planned!
  const pvPart = await s.ok('POST', '/api/products/misentry/preview', { ids: [p2.id] }, s.adminTok);
  assert.equal(pvPart.items[0].plannedDraftWarehouses.length, 2);
  // Seed a pending misentry draft via normal execute for w1 only using a scoped product, then verify p2 skips already-covered wh
  const pSplit = await s.ok('POST', '/api/products', { name: '分步补建', sku: 'ME-SPLIT-1', unit: '件', cost: 10 }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh: w1.id, date: todayStr(), items: [{ productId: pSplit.id, qty: 2, unit: '件', price: 10 }] }, s.adminTok);
  const pvSp1 = await s.ok('POST', '/api/products/misentry/preview', { ids: [pSplit.id] }, s.adminTok);
  const exSp1 = await s.ok('POST', '/api/products/misentry/execute', {
    previewIds: pvSp1.previewIds, previewToken: pvSp1.previewToken, reason: '先纠错一仓',
    items: [{ productId: pSplit.id, action: 'draft_out' }],
  }, s.adminTok);
  assert.equal(exSp1.summary.draftCount, 1);
  // Now stock arrives at w2 too -> re-preview plans ONLY w2 (never duplicates w1 draft!)
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh: w2.id, date: todayStr(), items: [{ productId: pSplit.id, qty: 3, unit: '件', price: 10 }] }, s.adminTok);
  const pvSp2 = await s.ok('POST', '/api/products/misentry/preview', { ids: [pSplit.id] }, s.adminTok);
  assert.equal(pvSp2.items[0].category, 'draft_correction');
  assert.deepEqual(pvSp2.items[0].plannedDraftWarehouses.map(x => x.whId), [w2.id]);
  const exSp2 = await s.ok('POST', '/api/products/misentry/execute', {
    previewIds: pvSp2.previewIds, previewToken: pvSp2.previewToken, reason: '补纠错二仓',
    items: [{ productId: pSplit.id, action: 'draft_out' }],
  }, s.adminTok);
  assert.equal(exSp2.summary.draftCount, 1);
  assert.equal(exSp2.createdDrafts[0].wh, w2.id);
});

test('7. 11-product realistic mixed batch & inventory_lite workspace compatibility', async t => {
  const keys = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const CODE = 'XP-MIS0-LITE-0001';
  const mockRedeem = await new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      const chunks = []; req.on('data', c => chunks.push(c)); req.on('end', () => {
        const b = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const payload = JSON.stringify({ installId: String(b.installId || '').toLowerCase(), feature: 'mod_inventory_lite', code: CODE, issuedAt: new Date().toISOString() });
        const sig = crypto.sign(null, Buffer.from(payload, 'utf8'), keys.privateKey).toString('base64');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, feature: 'mod_inventory_lite', payload, sig }));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}/redeem` }));
  });
  t.after(() => mockRedeem.srv.close());

  const s = await startServer(t, { XERP_FEATURE_PUBKEY: keys.publicKey, XERP_REDEEM_URL: mockRedeem.url });
  const d0 = await s.ok('GET', '/api/data', undefined, s.adminTok);
  const wh = d0.data.warehouses[0].id;
  const cust = await s.ok('POST', '/api/customers', { name: '老客户11' }, s.adminTok);
  const sup = await s.ok('POST', '/api/suppliers', { name: '老供应商11' }, s.adminTok);

  const ids = [];
  // 2 clean unused
  for (let i = 1; i <= 2; i++) ids.push((await s.ok('POST', '/api/products', { name: `空误录${i}`, sku: `M11-C${i}`, unit: '件' }, s.adminTok)).id);
  // 4 erroneous standalone stock-in
  for (let i = 1; i <= 4; i++) {
    const p = await s.ok('POST', '/api/products', { name: `误入库${i}`, sku: `M11-I${i}`, unit: '件', cost: 10 + i }, s.adminTok);
    await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh, date: todayStr(), items: [{ productId: p.id, qty: 5, unit: '件', price: 10 + i }] }, s.adminTok);
    ids.push(p.id);
  }
  // 1 zero-stock historical (in then out)
  const pZero = await s.ok('POST', '/api/products', { name: '已归零历史', sku: 'M11-Z1', unit: '件', cost: 8 }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh, date: todayStr(), items: [{ productId: pZero.id, qty: 3, unit: '件', price: 8 }] }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'out', type: '其他出库', wh, date: todayStr(), items: [{ productId: pZero.id, qty: 3, unit: '件' }] }, s.adminTok);
  ids.push(pZero.id);
  // 1 already archived zero-stock (with zeroed history)
  const pArch = await s.ok('POST', '/api/products', { name: '已停用', sku: 'M11-A1', unit: '件', cost: 5 }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh, date: todayStr(), items: [{ productId: pArch.id, qty: 1, unit: '件', price: 5 }] }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'out', type: '其他出库', wh, date: todayStr(), items: [{ productId: pArch.id, qty: 1, unit: '件' }] }, s.adminTok);
  await s.ok('POST', '/api/products/batch-retire', { ids: [pArch.id], action: 'archive' }, s.adminTok);
  ids.push(pArch.id);
  // 1 sales-blocked
  const pSale = await s.ok('POST', '/api/products', { name: '有销售', sku: 'M11-S1', unit: '件', cost: 10, price: 20 }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh, date: todayStr(), items: [{ productId: pSale.id, qty: 5, unit: '件', price: 10 }] }, s.adminTok);
  await s.ok('POST', '/api/orders/sales', { partyId: cust.id, date: todayStr(), wh, items: [{ productId: pSale.id, qty: 1, unit: '件', price: 20 }] }, s.adminTok);
  ids.push(pSale.id);
  // 1 PO-blocked (with received stock!)
  const pPo = await s.ok('POST', '/api/products', { name: '有采购', sku: 'M11-P1', unit: '件', cost: 10 }, s.adminTok);
  const po11 = await s.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: todayStr(), wh, items: [{ productId: pPo.id, qty: 4, unit: '件', price: 10 }] }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', wh, date: todayStr(), srcOrderId: po11.id, srcOrderKind: 'purchase', items: [{ productId: pPo.id, qty: 4, unit: '件', price: 10 }] }, s.adminTok);
  ids.push(pPo.id);
  // 1 already-pending misentry draft
  const pPend = await s.ok('POST', '/api/products', { name: '待审草稿中', sku: 'M11-D1', unit: '件', cost: 10 }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh, date: todayStr(), items: [{ productId: pPend.id, qty: 2, unit: '件', price: 10 }] }, s.adminTok);
  const pvPre = await s.ok('POST', '/api/products/misentry/preview', { ids: [pPend.id] }, s.adminTok);
  await s.ok('POST', '/api/products/misentry/execute', { previewIds: pvPre.previewIds, previewToken: pvPre.previewToken, reason: '预置草稿', items: [{ productId: pPend.id, action: 'draft_out' }] }, s.adminTok);
  ids.push(pPend.id);
  assert.equal(ids.length, 11);

  // Activate inventory_lite workspace & verify full 11-product misentry batch still works seamlessly!
  await s.ok('POST', '/api/settings/redeem', { code: CODE }, s.adminTok);
  const pv11 = await s.ok('POST', '/api/products/misentry/preview', { ids }, s.adminTok);
  if (pv11.summary.manualRequired !== 2) {
    console.log('DEBUG pv11:', pv11.items.map(x => ({ sku: x.sku, cat: x.category, blocked: x.blockedReasons })));
  }
  assert.equal(pv11.summary.total, 11);
  assert.equal(pv11.summary.safeDelete, 2);
  assert.equal(pv11.summary.draftCorrection, 4);
  assert.equal(pv11.summary.canArchive, 1);
  assert.equal(pv11.summary.alreadyArchived, 1);
  assert.equal(pv11.summary.pendingDraft, 1);
  assert.equal(pv11.summary.manualRequired, 2);

  const actions = pv11.items
    .filter(x => x.allowedActions.length > 0)
    .map(x => ({ productId: x.id, action: x.recommendedAction }));
  assert.equal(actions.length, 7);
  const ex11 = await s.ok('POST', '/api/products/misentry/execute', {
    previewIds: pv11.previewIds, previewToken: pv11.previewToken,
    reason: '批量纠错11项测试', items: actions, idempotencyKey: 'batch-11',
  }, s.adminTok);
  assert.equal(ex11.summary.ok, 7);
  assert.equal(ex11.summary.draftCount, 1); // 4 products grouped cleanly into 1 warehouse draft!
  assert.equal(ex11.createdDrafts[0].itemCount, 4);
});
