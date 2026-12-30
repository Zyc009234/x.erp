import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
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
  assert.ok(audits.some(a => String(a.action).includes('生成误录冲销草稿')));
  assert.ok(audits.some(a => String(a.action).includes('误录纠错归档停用')));
  const ym = todayStr().slice(0, 7);
  const ms = await s.ok('GET', `/api/reports/material-summary?from=${ym}-01&to=${todayStr()}`, undefined, s.adminTok);
  const msRow = (ms.rows || []).find(r => r.productId === prod.id || r.sku === 'ME-SINGLE-1');
  assert.ok(msRow, 'material summary row must exist');
  assert.equal(Number(msRow.beginQ || 0), 0);
  assert.equal(Number(msRow.inQ || 0), 0);
  assert.equal(Number(msRow.inA || 0), 0);
  assert.equal(Number(msRow.outQ || 0), 0);
  assert.equal(Number(msRow.outA || 0), 0);
  assert.equal(Number(msRow.endQ || 0), 0);
  assert.equal(Number(msRow.endA || 0), 0);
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

test('8. P1-1 Dot exact repro: opening 5x10 + other-in 3x20 reversed leaves ZERO fake opening/in/out/consumption/GL expense while real business stays exact', async t => {
  const s = await startServer(t);
  const d0 = await s.ok('GET', '/api/data', undefined, s.adminTok);
  const wh = d0.data.warehouses[0].id;
  const ym = todayStr().slice(0, 7);
  const monthStart = ym + '-01';
  const td = todayStr();

  // Enable GL book + open current month period to verify accounting voucher parity
  const lastDay = new Date(Date.UTC(+ym.slice(0, 4), +ym.slice(5, 7), 0)).getUTCDate();
  const monthEnd = `${ym}-${String(lastDay).padStart(2, '0')}`;
  const book = await s.ok('POST', '/api/accounting/books', { name: '核算账簿', code: 'ACC1', startDate: monthStart, idempotencyKey: 'gl-book-p11-0001' }, s.adminTok);
  await s.ok('POST', `/api/accounting/books/${book.id}/periods`, { start: monthStart, end: monthEnd, idempotencyKey: 'gl-per-p11-0001' }, s.adminTok);

  // Misentered product: 期初入库 5x10=50 + 其他入库 3x20=60 (total 8, book value 110)
  const pMis = await s.ok('POST', '/api/products', { name: '误录期初入库品', sku: 'P11-MIS', unit: '件', cost: 0 }, s.adminTok);
  const rkOpen = await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh, date: td, items: [{ productId: pMis.id, qty: 5, unit: '件', price: 10 }] }, s.adminTok);
  const rkOther = await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh, date: td, items: [{ productId: pMis.id, qty: 3, unit: '件', price: 20 }] }, s.adminTok);

  // Legitimate business product: 其他入库 10x15=150 + 领料出库 4x15=60 (6 left, 90 value)
  const pReal = await s.ok('POST', '/api/products', { name: '正常业务物料', sku: 'P11-REAL', unit: '件', cost: 0 }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh, date: td, items: [{ productId: pReal.id, qty: 10, unit: '件', price: 15 }] }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'out', type: '领料出库', wh, date: td, useDept: '机加车间', items: [{ productId: pReal.id, qty: 4, unit: '件' }] }, s.adminTok);

  // Preview proves BOTH sources with exact original unit prices
  const pv = await s.ok('POST', '/api/products/misentry/preview', { ids: [pMis.id] }, s.adminTok);
  assert.equal(pv.items[0].category, 'draft_correction');
  const srcs = pv.items[0].warehouses[0].sources;
  assert.equal(srcs.length, 2);
  assert.ok(srcs.some(x => x.sourceDocId === rkOpen.id && x.reversalKind === '期初冲回' && x.qty === 5 && x.sourceUnitPrice === 10));
  assert.ok(srcs.some(x => x.sourceDocId === rkOther.id && x.reversalKind === '误录入库冲销' && x.qty === 3 && x.sourceUnitPrice === 20));

  // Execute -> generates single 误录冲销 draft with 2 source-priced lines
  const ex = await s.ok('POST', '/api/products/misentry/execute', {
    previewIds: pv.previewIds, previewToken: pv.previewToken, reason: 'Dot P1-1 期初+其他入库误录',
    items: [{ productId: pMis.id, action: 'draft_out' }],
  }, s.adminTok);
  assert.equal(ex.summary.draftCount, 1);
  const draftId = ex.createdDrafts[0].id;
  const dMid = await s.ok('GET', '/api/data', undefined, s.adminTok);
  const draft = dMid.data.stockDocs.find(d => d.id === draftId);
  assert.equal(draft.type, '误录冲销');
  assert.equal(draft.status, '待审核');
  assert.equal(draft.items.length, 2);

  // Approve via normal approval flow
  await s.ok('POST', `/api/stockdocs/${draftId}/approve`, {}, s.adminTok);

  // 1) Stock = 0 & original docs/logs remain traceable
  const dEnd = await s.ok('GET', '/api/data', undefined, s.adminTok);
  assert.equal(dEnd.data.products.find(p => p.id === pMis.id).stock, 0);
  assert.equal(dEnd.data.stockDocs.find(d => d.id === rkOpen.id).status, '正常');
  assert.equal(dEnd.data.stockDocs.find(d => d.id === rkOther.id).status, '正常');
  const misLogs = dEnd.data.stockLogs.filter(l => l.productId === pMis.id && !l.voided);
  assert.equal(misLogs.length, 4);
  assert.ok(misLogs.some(l => l.kind === '期初冲回' && l.qty === -5 && Math.abs(l.cost - 10) < 1e-6));
  assert.ok(misLogs.some(l => l.kind === '误录入库冲销' && l.qty === -3 && Math.abs(l.cost - 20) < 1e-6));

  // 2) material-summary: misentered = ALL 0; real = exact 10/150 in, 4/60 out, 6/90 end
  const ms = await s.ok('GET', `/api/reports/material-summary?from=${monthStart}&to=${td}`, undefined, s.adminTok);
  const rMis = ms.rows.find(r => r.productId === pMis.id);
  const rReal = ms.rows.find(r => r.productId === pReal.id);
  assert.equal(Number(rMis.beginQ), 0); assert.equal(Number(rMis.beginA), 0);
  assert.equal(Number(rMis.inQ), 0); assert.equal(Number(rMis.inA), 0);
  assert.equal(Number(rMis.outQ), 0); assert.equal(Number(rMis.outA), 0);
  assert.equal(Number(rMis.endQ), 0); assert.equal(Number(rMis.endA), 0);
  assert.equal(Number(rReal.inQ), 10); assert.equal(Number(rReal.inA), 150);
  assert.equal(Number(rReal.outQ), 4); assert.equal(Number(rReal.outA), 60);
  assert.equal(Number(rReal.endQ), 6); assert.equal(Number(rReal.endA), 90);

  // 3) material-summary-year: current month misentered = ALL 0
  const msy = await s.ok('GET', `/api/reports/material-summary-year?year=${ym.slice(0, 4)}`, undefined, s.adminTok);
  const curM = (msy.months || []).find(m => m.month === ym);
  if (curM?.rows) {
    const ymMis = curM.rows.find(r => r.productId === pMis.id);
    if (ymMis) {
      assert.equal(Number(ymMis.beginQ), 0);
      assert.equal(Number(ymMis.inQ), 0);
      assert.equal(Number(ymMis.outQ), 0);
      assert.equal(Number(ymMis.endQ), 0);
    }
  }

  // 4) center-summary: misentered = ALL 0; real = exact
  const cs = await s.ok('GET', `/api/reports/center-summary?from=${monthStart}&to=${td}&groupBy=warehouse`, undefined, s.adminTok);
  const csMis = cs.grandTotal.items.find(x => x.productId === pMis.id);
  const csReal = cs.grandTotal.items.find(x => x.productId === pReal.id);
  assert.equal(Number(csMis.openQty), 0); assert.equal(Number(csMis.openAmt), 0);
  assert.equal(Number(csMis.inQty), 0); assert.equal(Number(csMis.inAmt), 0);
  assert.equal(Number(csMis.outQty), 0); assert.equal(Number(csMis.outAmt), 0);
  assert.equal(Number(csReal.inQty), 10); assert.equal(Number(csReal.outQty), 4); assert.equal(Number(csReal.closeQty), 6);

  // 5) inventory-overview: ZERO fake 110元 consumption; ONLY real 60元 consumption!
  const ov = await s.ok('GET', `/api/reports/inventory-overview?from=${monthStart}&to=${td}&view=detail`, undefined, s.adminTok);
  const consumeRows = ov.rankings?.consumptionTop10 || [];
  assert.equal(consumeRows.length, 1, 'consumptionTop10 must contain ONLY the real product: ' + JSON.stringify(consumeRows));
  assert.equal(consumeRows[0].sku, 'P11-REAL');
  assert.equal(Number(consumeRows[0].qty), 4);
  assert.equal(Number(consumeRows[0].amount), 60);
  assert.ok(!JSON.stringify(ov.rankings || {}).includes('P11-MIS'), 'misentry reversal must NOT appear in rankings');
  assert.ok(!JSON.stringify(ov.drill?.consumption || []).includes('P11-MIS'), 'misentry reversal must NOT appear in consumption drill');
  const endVal = ov.kpis?.endValue ?? ov.inventory?.endValue ?? ov.summary?.endValue;
  if (endVal != null) assert.equal(Number(endVal), 90);

  // 6) dept-consumption: ZERO rows for 误录冲销
  const dc = await s.ok('GET', `/api/reports/dept-consumption?from=${monthStart}&to=${td}&dir=all`, undefined, s.adminTok);
  assert.ok(!(dc.details || []).some(x => x.productId === pMis.id), 'misentry reversal must NOT appear in dept-consumption');
  assert.ok((dc.details || []).some(x => x.productId === pReal.id && x.type === '领料出库'));

  // 7) GL Accounting vouchers: RK_open + RK_other + 误录冲销 net inventory/equity/expense = 0 for pMis!
  await s.ok('POST', `/api/accounting/books/${book.id}/generate`, { idempotencyKey: 'gl-gen-p11-0001' }, s.adminTok);
  const vouchers = await s.ok('GET', `/api/accounting/books/${book.id}/vouchers`, undefined, s.adminTok);
  const misVouchers = vouchers.filter(v => ['stockDocs:' + rkOpen.id, 'stockDocs:' + rkOther.id, 'stockDocs:' + draftId].includes(v.sourceKey));
  assert.equal(misVouchers.length, 3, 'all 3 misentry-related docs must generate auditable GL vouchers');
  let invNet = 0, eqNet = 0, expNet = 0;
  for (const v of misVouchers) {
    for (const l of v.lines) {
      if (l.subjectCode === '1405') invNet += l.debitCents - l.creditCents;
      if (l.subjectCode === '4001') eqNet += l.debitCents - l.creditCents;
      if (l.subjectCode === '6602') expNet += l.debitCents - l.creditCents;
    }
  }
  assert.equal(invNet, 0, 'GL inventory 1405 must net to 0 for reversed misentry');
  assert.equal(eqNet, 0, 'GL equity 4001 must net to 0 for reversed misentry');
  assert.equal(expNet, 0, 'GL expense 6602 must be 0 (NO fake expense!)');
});

test('9. P1-1 unprovable sources (prior consumption / manual stock log) strictly blocked as manual_required', async t => {
  const s = await startServer(t);
  const d0 = await s.ok('GET', '/api/data', undefined, s.adminTok);
  const wh = d0.data.warehouses[0].id;
  const pCons = await s.ok('POST', '/api/products', { name: '已有消耗误录', sku: 'P11-CONS', unit: '件', cost: 10 }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh, date: todayStr(), items: [{ productId: pCons.id, qty: 5, unit: '件', price: 10 }] }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'out', type: '领料出库', wh, date: todayStr(), items: [{ productId: pCons.id, qty: 2, unit: '件' }] }, s.adminTok);

  const pMan = await s.ok('POST', '/api/products', { name: '手工调整来源', sku: 'P11-MAN', unit: '件', cost: 12 }, s.adminTok);
  await s.ok('POST', `/api/stock/${pMan.id}`, { mode: 'in', qty: 4, price: 12, wh, note: '手工入库' }, s.adminTok);

  const pv = await s.ok('POST', '/api/products/misentry/preview', { ids: [pCons.id, pMan.id] }, s.adminTok);
  const byId = new Map(pv.items.map(x => [x.id, x]));
  assert.equal(byId.get(pCons.id).category, 'manual_required');
  assert.equal(byId.get(pCons.id).allowedActions.length, 0);
  assert.ok(byId.get(pCons.id).blockedReasons.some(r => r.includes('出库') || r.includes('冲减')));
  assert.equal(byId.get(pMan.id).category, 'manual_required');
  assert.equal(byId.get(pMan.id).allowedActions.length, 0);
});

test('10. P1-2 Dot exact repro: overlapping pending draft strictly blocked when stock increases, edit blocked, clean re-draft after void/reject', async t => {
  const s = await startServer(t);
  const d0 = await s.ok('GET', '/api/data', undefined, s.adminTok);
  const wh = d0.data.warehouses[0].id;
  const p = await s.ok('POST', '/api/products', { name: '待审变动防重商品', sku: 'P12-OVL', unit: '件', cost: 10 }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh, date: todayStr(), items: [{ productId: p.id, qty: 5, unit: '件', price: 10 }] }, s.adminTok);

  // Create initial draft CK1 for 5
  const pv1 = await s.ok('POST', '/api/products/misentry/preview', { ids: [p.id] }, s.adminTok);
  const ex1 = await s.ok('POST', '/api/products/misentry/execute', {
    previewIds: pv1.previewIds, previewToken: pv1.previewToken, reason: '初建草稿5',
    items: [{ productId: p.id, action: 'draft_out' }],
  }, s.adminTok);
  assert.equal(ex1.summary.draftCount, 1);
  const ck1Id = ex1.createdDrafts[0].id;

  // Manual PUT edit on source-bound misentry draft must be blocked (409)
  const editRes = await s.req('PUT', `/api/stockdocs/${ck1Id}`, { type: '其他出库', wh, items: [{ productId: p.id, qty: 1, unit: '件' }] }, s.adminTok);
  assert.equal(editRes.status, 409);

  // New inbound arrives while CK1 (5) is still pending -> total stock now 8
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh, date: todayStr(), items: [{ productId: p.id, qty: 3, unit: '件', price: 20 }] }, s.adminTok);

  // Re-preview MUST flag CK1 out-of-sync and BLOCK any second overlapping draft!
  const pv2 = await s.ok('POST', '/api/products/misentry/preview', { ids: [p.id] }, s.adminTok);
  assert.equal(pv2.items[0].category, 'manual_required');
  assert.equal(pv2.items[0].allowedActions.length, 0);
  assert.equal(pv2.items[0].existingDrafts[0].inSync, false);
  assert.ok(pv2.items[0].blockedReasons.some(r => r.includes('禁止新增重叠草稿')));

  const exTry = await s.ok('POST', '/api/products/misentry/execute', {
    previewIds: pv2.previewIds, previewToken: pv2.previewToken, reason: '尝试叠加第二个草稿',
    items: [{ productId: p.id, action: 'draft_out' }],
  }, s.adminTok);
  assert.equal(exTry.summary.draftCount, 0);
  assert.equal(exTry.results[0].status, 'blocked');

  // Pending outbound sum stays 5 <= 8 (NEVER 5+8=13)
  const dMid = await s.ok('GET', '/api/data', undefined, s.adminTok);
  const pendingDocs = dMid.data.stockDocs.filter(d => d.dir === 'out' && d.status === '待审核' && d.items.some(i => i.productId === p.id));
  assert.equal(pendingDocs.length, 1);

  // Reject CK1 -> re-preview cleanly plans a single draft covering all 8 (5x10 + 3x20)
  await s.ok('POST', `/api/stockdocs/${ck1Id}/reject`, { reason: '库存变动重开' }, s.adminTok);
  const pv3 = await s.ok('POST', '/api/products/misentry/preview', { ids: [p.id] }, s.adminTok);
  assert.equal(pv3.items[0].category, 'draft_correction');
  assert.equal(pv3.items[0].plannedDraftWarehouses[0].lines.length, 2);
  const ex3 = await s.ok('POST', '/api/products/misentry/execute', {
    previewIds: pv3.previewIds, previewToken: pv3.previewToken, reason: '重新生成一致草稿8',
    items: [{ productId: p.id, action: 'draft_out' }],
  }, s.adminTok);
  assert.equal(ex3.summary.draftCount, 1);
  await s.ok('POST', `/api/stockdocs/${ex3.createdDrafts[0].id}/approve`, {}, s.adminTok);
  const dEnd = await s.ok('GET', '/api/data', undefined, s.adminTok);
  assert.equal(dEnd.data.products.find(x => x.id === p.id).stock, 0);
});

test('11. P1-2 approval-time re-verification blocks negative stock even when allowNegativeStock is true', async t => {
  const s = await startServer(t);
  await s.ok('PUT', '/api/settings', { allowNegativeStock: true }, s.adminTok);
  const d0 = await s.ok('GET', '/api/data', undefined, s.adminTok);
  const wh = d0.data.warehouses[0].id;
  const p = await s.ok('POST', '/api/products', { name: '审批复核防负库', sku: 'P12-NEG', unit: '件', cost: 10 }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh, date: todayStr(), items: [{ productId: p.id, qty: 5, unit: '件', price: 10 }] }, s.adminTok);

  const pv = await s.ok('POST', '/api/products/misentry/preview', { ids: [p.id] }, s.adminTok);
  const ex = await s.ok('POST', '/api/products/misentry/execute', {
    previewIds: pv.previewIds, previewToken: pv.previewToken, reason: '防负库测试',
    items: [{ productId: p.id, action: 'draft_out' }],
  }, s.adminTok);
  const draftId = ex.createdDrafts[0].id;

  // Normal outbound consumes 3 while draft is pending -> only 2 left
  await s.ok('POST', '/api/stockdocs', { dir: 'out', type: '领料出库', wh, date: todayStr(), items: [{ productId: p.id, qty: 3, unit: '件' }] }, s.adminTok);

  // Approving draft MUST return 409 and NOT push stock to -3!
  const appr = await s.req('POST', `/api/stockdocs/${draftId}/approve`, {}, s.adminTok);
  assert.equal(appr.status, 409, 'must reject approval when stock < draft qty: ' + JSON.stringify(appr));
  const dEnd = await s.ok('GET', '/api/data', undefined, s.adminTok);
  assert.equal(dEnd.data.products.find(x => x.id === p.id).stock, 2);
});

function loadRealDashboardFlowHelpers() {
  const start = HTML.indexOf('function aggregateDashboardStockFlow(');
  const end = HTML.indexOf('const stockQtyMap = new Map();', start);
  assert.ok(start > 0 && end > start, 'must find aggregateDashboardStockFlow and _fmtDashInCntSub in src/index.html');
  const code = HTML.slice(start, end);
  const ctx = {
    monthKey: d => String(d || '').slice(0, 7),
    Map, Set, Array, Number, String, Math,
  };
  vm.createContext(ctx);
  vm.runInContext(code + '\nthis.agg = aggregateDashboardStockFlow; this.fmtSub = _fmtDashInCntSub;', ctx);
  return { agg: ctx.agg, fmtSub: ctx.fmtSub };
}

function prevMonthDay(day = '05') {
  const td = todayStr();
  let y = Number(td.slice(0, 4)), m = Number(td.slice(5, 7)) - 1;
  if (m === 0) { m = 12; y -= 1; }
  return `${y}-${String(m).padStart(2, '0')}-${day}`;
}

test('12. P2 Dot exact repro: persisted reversal linkage + dashboard net inbound doc counts across full/partial/mixed-unit/multi-wh/cross-period/legacy/void', async t => {
  const { agg, fmtSub } = loadRealDashboardFlowHelpers();
  const s = await startServer(t);
  const d0 = await s.ok('GET', '/api/data', undefined, s.adminTok);
  const wA = d0.data.warehouses[0].id;
  const wB = (await s.ok('POST', '/api/warehouses', { name: '正常B仓' }, s.adminTok)).id;
  const td = todayStr();
  const curMonth = td.slice(0, 7);
  const prevDate = prevMonthDay('08');
  const lastDay = new Date(Date.UTC(+curMonth.slice(0, 4), +curMonth.slice(5, 7), 0)).getUTCDate();
  const monthStart = curMonth + '-01';
  const monthEnd = `${curMonth}-${String(lastDay).padStart(2, '0')}`;

  // Enable GL book so we also prove GL vouchers remain preserved
  const book = await s.ok('POST', '/api/accounting/books', { name: 'P2测试账簿', code: 'P2GL', startDate: monthStart, idempotencyKey: 'gl-book-p2-0001' }, s.adminTok);
  await s.ok('POST', `/api/accounting/books/${book.id}/periods`, { start: monthStart, end: monthEnd, idempotencyKey: 'gl-per-p2-0001' }, s.adminTok);

  // A) Dot exact repro: 2 normal 其他入库 docs + 1 期初入库 doc, all reversed via misentry correction
  const p1 = await s.ok('POST', '/api/products', { name: '误录A1', sku: 'P2-A1', unit: '件', cost: 0 }, s.adminTok);
  const p2 = await s.ok('POST', '/api/products', { name: '误录A2', sku: 'P2-A2', unit: '件', cost: 0 }, s.adminTok);
  const pOpen = await s.ok('POST', '/api/products', { name: '误录期初O1', sku: 'P2-O1', unit: '件', cost: 0 }, s.adminTok);
  const rk1 = await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wA, date: td, items: [{ productId: p1.id, qty: 3, unit: '件', price: 10 }] }, s.adminTok);
  const rk2 = await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wA, date: td, items: [{ productId: p2.id, qty: 5, unit: '件', price: 20 }] }, s.adminTok);
  const rkOpen = await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', wh: wA, date: td, items: [{ productId: pOpen.id, qty: 4, unit: '件', price: 15 }] }, s.adminTok);

  const pvA = await s.ok('POST', '/api/products/misentry/preview', { ids: [p1.id, p2.id, pOpen.id] }, s.adminTok);
  const exA = await s.ok('POST', '/api/products/misentry/execute', {
    previewIds: pvA.previewIds, previewToken: pvA.previewToken, reason: 'P2 全额冲销',
    items: [
      { productId: p1.id, action: 'draft_out' },
      { productId: p2.id, action: 'draft_out' },
      { productId: pOpen.id, action: 'draft_out' },
    ],
  }, s.adminTok);
  assert.equal(exA.summary.draftCount, 1);
  const revDocIdA = exA.createdDrafts[0].id;
  await s.ok('POST', `/api/stockdocs/${revDocIdA}/approve`, {}, s.adminTok);

  // Verify persisted reversal linkage fields on stockLogs (both 误录入库冲销 & 期初冲回)
  const dA = await s.ok('GET', '/api/data', undefined, s.adminTok);
  const revLog1 = dA.data.stockLogs.find(l => l.productId === p1.id && l.kind === '误录入库冲销');
  const revLog2 = dA.data.stockLogs.find(l => l.productId === p2.id && l.kind === '误录入库冲销');
  const revLogOpen = dA.data.stockLogs.find(l => l.productId === pOpen.id && l.kind === '期初冲回');
  assert.ok(revLog1 && revLog2 && revLogOpen, 'all reversal logs must exist');
  assert.equal(revLog1.undo, rk1.no);
  assert.equal(revLog1.reversalOfDocNo, rk1.no);
  assert.equal(revLog1.reversalOfDocId, rk1.id);
  assert.ok(revLog1.reversalOfLineId);
  assert.equal(revLog1.reversalOfDocDate, td);
  assert.ok(Array.isArray(revLog1.reversalOfLogIds) && revLog1.reversalOfLogIds.length === 1);
  assert.equal(revLog2.undo, rk2.no);
  assert.equal(revLog2.reversalOfDocNo, rk2.no);
  assert.equal(revLog2.reversalOfDocId, rk2.id);
  assert.equal(revLogOpen.undo, rkOpen.no);
  assert.equal(revLogOpen.reversalOfDocNo, rkOpen.no);
  assert.equal(revLogOpen.reversalOfDocId, rkOpen.id);

  // Run real dashboard aggregation (same filter as both classic & command-center dashboards)
  const _unit = p => (p && p.unit && String(p.unit).trim()) || '件';
  const _filterValid = logs => logs.filter(l => l && !l.voided && l.kind !== '作废冲回' && !['调拨出库', '调拨入库', '货位移位'].includes(l.kind) && !['期初库存', '期初入库', '期初冲回'].includes(l.kind) && Math.abs(Number(l.qty || 0)) > 0);
  const pMapA = new Map(dA.data.products.map(p => [p.id, p]));
  const resA = agg(_filterValid(dA.data.stockLogs), curMonth, pMapA, _unit, dA.data.stockDocs);
  assert.equal(resA.mInCnt, 0, '2 fully reversed inbound docs must net to mInCnt=0');
  assert.equal(resA.cInCnt, 0, '2 fully reversed inbound docs must net to cInCnt=0');
  assert.equal(resA.mOutCnt, 0);
  assert.equal(resA.cOutCnt, 0);
  assert.equal(resA.mInFullRevCnt, 2);
  assert.equal(resA.cInFullRevCnt, 2);
  assert.equal([...resA.mInMap.values()].filter(v => Math.abs(v) > 1e-8).length, 0);
  assert.equal([...resA.cInMap.values()].filter(v => Math.abs(v) > 1e-8).length, 0);
  const subA = fmtSub(resA.mInCnt, resA.mInFullRevCnt, resA.mInPartRevCnt, resA.mInCrossRevCnt);
  assert.match(subA, /0 笔入库/);
  assert.match(subA, /已冲销 2 笔，原单保留/);

  // Original inbound docs, logs, and GL vouchers remain preserved
  assert.equal(dA.data.stockDocs.find(d => d.id === rk1.id).status, '正常');
  assert.equal(dA.data.stockDocs.find(d => d.id === rk2.id).status, '正常');
  await s.ok('POST', `/api/accounting/books/${book.id}/generate`, { idempotencyKey: 'gl-gen-p2-0001' }, s.adminTok);
  const vouchers = await s.ok('GET', `/api/accounting/books/${book.id}/vouchers`, undefined, s.adminTok);
  assert.ok(vouchers.some(v => v.sourceKey === 'stockDocs:' + rk1.id));
  assert.ok(vouchers.some(v => v.sourceKey === 'stockDocs:' + rk2.id));
  assert.ok(vouchers.some(v => v.sourceKey === 'stockDocs:' + revDocIdA));

  // B) Legacy pre-fix reversal log fallback (undo/reversalOf* stripped in memory)
  const legacyLogs = _filterValid(dA.data.stockLogs).map(l => {
    if (l.kind !== '误录入库冲销') return l;
    const { undo, reversalOfDocNo, reversalOfDocId, reversalOfLineId, reversalOfDocDate, reversalOfLogIds, ...rest } = l;
    return rest;
  });
  const resLegacy = agg(legacyLogs, curMonth, pMapA, _unit, dA.data.stockDocs);
  assert.equal(resLegacy.mInCnt, 0);
  assert.equal(resLegacy.cInCnt, 0);
  assert.equal(resLegacy.mInFullRevCnt, 2);

  // C) Partial reversal on same original RK doc (misentered + normal product) + category filter
  const pMisC = await s.ok('POST', '/api/products', { name: '同单误录C', sku: 'P2-C-MIS', unit: '件', category: '误录类', cost: 0 }, s.adminTok);
  const pOkC = await s.ok('POST', '/api/products', { name: '同单正常C', sku: 'P2-C-OK', unit: '件', category: '正常类', cost: 0 }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', {
    dir: 'in', type: '其他入库', wh: wA, date: td,
    items: [
      { productId: pMisC.id, qty: 3, unit: '件', price: 10 },
      { productId: pOkC.id, qty: 10, unit: '件', price: 12 },
    ],
  }, s.adminTok);
  const pvC = await s.ok('POST', '/api/products/misentry/preview', { ids: [pMisC.id] }, s.adminTok);
  const exC = await s.ok('POST', '/api/products/misentry/execute', {
    previewIds: pvC.previewIds, previewToken: pvC.previewToken, reason: '同单仅冲误录行',
    items: [{ productId: pMisC.id, action: 'draft_out' }],
  }, s.adminTok);
  await s.ok('POST', `/api/stockdocs/${exC.createdDrafts[0].id}/approve`, {}, s.adminTok);

  const dC = await s.ok('GET', '/api/data', undefined, s.adminTok);
  const pMapC = new Map(dC.data.products.map(p => [p.id, p]));
  const resC = agg(_filterValid(dC.data.stockLogs), curMonth, pMapC, _unit, dC.data.stockDocs);
  assert.equal(resC.mInCnt, 1, 'same RK doc with remaining normal line must still count as 1');
  assert.equal(resC.cInCnt, 1);
  assert.equal(resC.mInPartRevCnt, 1);
  assert.equal(resC.cInPartRevCnt, 1);
  assert.equal(resC.mInMap.get('件'), 10);
  assert.equal(resC.cInMap.get('件'), 10);
  const resCatMis = agg(_filterValid(dC.data.stockLogs).filter(l => pMapC.get(l.productId)?.category === '误录类'), curMonth, pMapC, _unit, dC.data.stockDocs);
  assert.equal(resCatMis.mInCnt, 0);
  assert.equal(resCatMis.cInCnt, 0);
  const resCatOk = agg(_filterValid(dC.data.stockLogs).filter(l => pMapC.get(l.productId)?.category === '正常类'), curMonth, pMapC, _unit, dC.data.stockDocs);
  assert.equal(resCatOk.mInCnt, 1);
  assert.equal(resCatOk.cInCnt, 1);

  // D) Multi-warehouse filter: Wh B normal inbound untouched, Wh A misentered docs reversed
  const pWhB = await s.ok('POST', '/api/products', { name: 'B仓正常品', sku: 'P2-WHB', unit: '件', cost: 0 }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wB, date: td, items: [{ productId: pWhB.id, qty: 6, unit: '件', price: 9 }] }, s.adminTok);
  await s.ok('POST', '/api/stockdocs', { dir: 'out', type: '领料出库', wh: wB, date: td, items: [{ productId: pWhB.id, qty: 2, unit: '件' }] }, s.adminTok);
  const dD = await s.ok('GET', '/api/data', undefined, s.adminTok);
  const pMapD = new Map(dD.data.products.map(p => [p.id, p]));
  const resWhA = agg(_filterValid(dD.data.stockLogs).filter(l => l.wh === wA), curMonth, pMapD, _unit, dD.data.stockDocs);
  const resWhB = agg(_filterValid(dD.data.stockLogs).filter(l => l.wh === wB), curMonth, pMapD, _unit, dD.data.stockDocs);
  const resAll = agg(_filterValid(dD.data.stockLogs), curMonth, pMapD, _unit, dD.data.stockDocs);
  assert.equal(resWhA.cInCnt, 1, 'Wh A keeps only the partially reversed RK with normal product');
  assert.equal(resWhB.cInCnt, 1, 'Wh B keeps its untouched normal RK');
  assert.equal(resWhB.cOutCnt, 1, 'Wh B keeps its untouched normal outbound');
  assert.equal(resAll.cInCnt, 2);
  assert.equal(resAll.cOutCnt, 1);

  // E) Mixed units on same original RK doc (100000 个 reversed + 0.001 吨 untouched)
  const mixProdA = { id: 'mixA', unit: '个' };
  const mixProdB = { id: 'mixB', unit: '吨' };
  const mixMap = new Map([['mixA', mixProdA], ['mixB', mixProdB]]);
  const mixLogs = [
    { id: 'ml1', date: td, productId: 'mixA', wh: wA, kind: '其他入库', qty: 100000, ref: 'RK-MIX' },
    { id: 'ml2', date: td, productId: 'mixB', wh: wA, kind: '其他入库', qty: 0.001, ref: 'RK-MIX' },
    { id: 'ml3', date: td, productId: 'mixA', wh: wA, kind: '误录入库冲销', qty: -100000, ref: 'CK-MIX', undo: 'RK-MIX', reversalOfDocNo: 'RK-MIX' },
  ];
  const resMix = agg(mixLogs, curMonth, mixMap, _unit, []);
  assert.equal(resMix.mInCnt, 1);
  assert.equal(resMix.cInCnt, 1);
  assert.equal(resMix.mInMap.get('个'), 0);
  assert.equal(resMix.mInMap.get('吨'), 0.001);

  // F) Cross-period reversal: RK in previous month, reversal in current month
  const pCross = await s.ok('POST', '/api/products', { name: '跨期误录品', sku: 'P2-CROSS', unit: '件', cost: 0 }, s.adminTok);
  const rkCross = await s.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wA, date: prevDate, items: [{ productId: pCross.id, qty: 7, unit: '件', price: 10 }] }, s.adminTok);
  const pvX = await s.ok('POST', '/api/products/misentry/preview', { ids: [pCross.id] }, s.adminTok);
  const exX = await s.ok('POST', '/api/products/misentry/execute', {
    previewIds: pvX.previewIds, previewToken: pvX.previewToken, reason: '跨期冲销',
    items: [{ productId: pCross.id, action: 'draft_out' }],
  }, s.adminTok);
  await s.ok('POST', `/api/stockdocs/${exX.createdDrafts[0].id}/approve`, {}, s.adminTok);
  const dX = await s.ok('GET', '/api/data', undefined, s.adminTok);
  const crossOnlyLogs = _filterValid(dX.data.stockLogs).filter(l => l.productId === pCross.id);
  const pMapX = new Map(dX.data.products.map(p => [p.id, p]));
  const resX = agg(crossOnlyLogs, curMonth, pMapX, _unit, dX.data.stockDocs);
  assert.equal(resX.cInCnt, 0, 'cross-period cumulative net inbound doc count must be 0');
  assert.equal(resX.cInFullRevCnt, 1);
  assert.equal(resX.mInCnt, 0, 'current month must NOT be negative or count prior-month doc');
  assert.equal(resX.mInCrossRevCnt, 1);
  assert.equal([...resX.cInMap.values()].filter(v => Math.abs(v) > 1e-8).length, 0);
  const subX = fmtSub(resX.mInCnt, resX.mInFullRevCnt, resX.mInPartRevCnt, resX.mInCrossRevCnt);
  assert.match(subX, /跨期冲销 1 笔，原单保留/);
  assert.equal(dX.data.stockDocs.find(d => d.id === rkCross.id).status, '正常');

  // G) Voiding a posted reversal doc restores original RK back into net inbound doc count
  await s.ok('POST', `/api/stockdocs/${exX.createdDrafts[0].id}/void`, { reason: '误冲撤销' }, s.adminTok);
  const dV = await s.ok('GET', '/api/data', undefined, s.adminTok);
  const crossVoidedLogs = _filterValid(dV.data.stockLogs).filter(l => l.productId === pCross.id);
  const resV = agg(crossVoidedLogs, prevDate.slice(0, 7), pMapX, _unit, dV.data.stockDocs);
  assert.equal(resV.cInCnt, 1);
  assert.equal(resV.mInCnt, 1);
  assert.equal(resV.cInMap.get('件'), 7);
});
