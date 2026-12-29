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
const SERVER_PATH = path.join(ROOT, 'src', 'server.js');
const SERVER_SRC = fs.readFileSync(SERVER_PATH, 'utf8');
const HTML_SRC = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');

async function startServer(t, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-pr-cat-'));
  const port = 44500 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER_PATH, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '', ...extraEnv },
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

function extractMainScript() {
  const s = HTML_SRC.lastIndexOf('<script>');
  const e = HTML_SRC.lastIndexOf('</script>');
  return HTML_SRC.slice(s + 8, e);
}

function createPrModalVm({ apiFn, isAdminVal = true, me = { id: 'u_admin', username: 'admin', name: '管理员' }, defaults = [] }) {
  const main = extractMainScript();
  const loadStart = main.indexOf('let PEOPLE = null, PEOPLE_ERR =');
  const loadEnd = main.indexOf('const peopleMap =');
  const subStart = main.indexOf('async function purchaseRequestSubmit(o)');
  const subEnd = main.indexOf('const prDefaultSup=');
  assert.ok(loadStart > 0 && loadEnd > loadStart, 'loadPeople slice found');
  assert.ok(subStart > 0 && subEnd > subStart, 'purchaseRequestSubmit slice found');

  const elements = new Map();
  const okBtn = { disabled: false };
  const hintEl = { textContent: '' };
  const flowEl = { innerHTML: '' };
  const formEl = {
    html: '',
    insertAdjacentHTML(_pos, h) { this.html += h; },
  };
  const refreshBtn = { onclick: null };
  const addStepBtn = { onclick: null };
  elements.set('#mform', formEl);
  elements.set('#mOk', okBtn);
  elements.set('#prSubmitHint', hintEl);
  elements.set('#prFlowSteps', flowEl);
  elements.set('#prRefreshPeople', refreshBtn);
  elements.set('#prAddStep', addStepBtn);

  const toasts = [];
  const mutations = [];
  const ctx = {
    db: { settings: { purchaseRequestFlow: defaults } },
    ME: me,
    api: apiFn,
    esc: x => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    ic: () => '',
    isAdmin: () => isAdminVal,
    safeUUID: () => crypto.randomUUID(),
    toast: (msg, type) => toasts.push({ msg, type }),
    mutate: async (m, p, b, msg) => { mutations.push({ m, p, b, msg }); return { ok: true }; },
    closeModal: () => {},
    go: () => {},
    ui: { setTab: '' },
    formModal: opts => { ctx._formOpts = opts; },
    $: sel => elements.get(sel) || null,
    $$: () => [],
  };
  vm.runInNewContext(
    main.slice(loadStart, loadEnd) + '\n' + main.slice(subStart, subEnd) + '\nthis.loadPeople=loadPeople;this.purchaseRequestSubmit=purchaseRequestSubmit;this.getPeople=()=>PEOPLE;this.getPeopleErr=()=>PEOPLE_ERR;',
    ctx
  );
  return { ctx, okBtn, hintEl, flowEl, formEl, refreshBtn, toasts, mutations };
}

test('loadPeople does NOT cache empty array on failure and retries cleanly', async () => {
  let calls = 0;
  const { ctx } = createPrModalVm({
    apiFn: async () => {
      calls++;
      if (calls === 1) throw new Error('网络超时');
      return [{ id: 'u2', username: 'approver1', name: '审批员', purchaseRequestApprover: true }];
    },
  });
  const first = await ctx.loadPeople();
  assert.equal(first.length, 0);
  assert.equal(ctx.getPeople(), null, 'Failed loadPeople must leave PEOPLE as null, not []');
  assert.match(ctx.getPeopleErr(), /网络超时/);

  const second = await ctx.loadPeople();
  assert.equal(calls, 2, 'Next loadPeople call must retry instead of serving stale empty cache');
  assert.equal(second.length, 1);
  assert.equal(ctx.getPeopleErr(), '');
});

test('purchaseRequestSubmit VM: empty candidate state, load error state, self-blocked banner, auth/refresh buttons, and disabled save', async () => {
  // 1. Only admin exists (no eligible approver)
  const onlyAdmin = createPrModalVm({
    apiFn: async () => [{ id: 'u_admin', username: 'admin', name: '管理员', purchaseRequestApprover: true }],
  });
  await onlyAdmin.ctx.purchaseRequestSubmit({ id: 'pr1', version: 1 });
  assert.equal(onlyAdmin.okBtn.disabled, true, 'Save button must be disabled when zero eligible approvers');
  assert.match(onlyAdmin.flowEl.innerHTML, /data-pr-approver-area/);
  assert.match(onlyAdmin.flowEl.innerHTML, /暂无可选审批人/);
  assert.match(onlyAdmin.flowEl.innerHTML, /去角色管理授权/);
  assert.match(onlyAdmin.flowEl.innerHTML, /去用户管理/);
  assert.match(onlyAdmin.flowEl.innerHTML, /data-pr-refresh-people/);
  assert.match(onlyAdmin.hintEl.textContent, /当前无可选审批人/);

  // 2. Grant permission to u2 and click refresh inside modal (no page reload)
  let hasU2 = false;
  const grantLater = createPrModalVm({
    apiFn: async () => hasU2
      ? [
          { id: 'u_admin', username: 'admin', name: '管理员', purchaseRequestApprover: true },
          { id: 'u2', username: 'mgr', name: '经理', purchaseRequestApprover: true },
        ]
      : [{ id: 'u_admin', username: 'admin', name: '管理员', purchaseRequestApprover: true }],
  });
  await grantLater.ctx.purchaseRequestSubmit({ id: 'pr2', version: 1 });
  assert.equal(grantLater.okBtn.disabled, true);
  hasU2 = true;
  await grantLater.refreshBtn.onclick();
  assert.match(grantLater.flowEl.innerHTML, /value="mgr"/);
  assert.match(grantLater.flowEl.innerHTML, /经理（mgr）/);
  // Still disabled until checkbox actually selected
  assert.equal(grantLater.okBtn.disabled, true);
  assert.match(grantLater.hintEl.textContent, /至少选择 1 位审批人/);

  // 3. Default flow contains submitter (self-blocked会签) -> banner shown & admin stripped
  const selfBlocked = createPrModalVm({
    defaults: [{ name: '一级审批', mode: 'all', approvers: ['admin', 'mgr'] }],
    apiFn: async () => [
      { id: 'u_admin', username: 'admin', name: '管理员', purchaseRequestApprover: true },
      { id: 'u2', username: 'mgr', name: '经理', purchaseRequestApprover: true },
    ],
  });
  await selfBlocked.ctx.purchaseRequestSubmit({ id: 'pr3', version: 1 });
  assert.match(selfBlocked.formEl.html, /默认审批流程包含当前申请人/);
  assert.match(selfBlocked.flowEl.innerHTML, /value="mgr" checked/);
  assert.equal(selfBlocked.okBtn.disabled, false, 'Pre-selected remaining approver mgr enables submit');

  // 4. API failure shows error state & disables submit
  const failVm = createPrModalVm({
    apiFn: async () => { throw new Error('503 服务不可用'); },
  });
  await failVm.ctx.purchaseRequestSubmit({ id: 'pr4', version: 1 });
  assert.equal(failVm.okBtn.disabled, true);
  assert.match(failVm.flowEl.innerHTML, /审批人名单加载失败：503 服务不可用/);
  assert.match(failVm.flowEl.innerHTML, /重试加载/);
});

test('pagePurchaseRequests renders 修改 and 取消 actions directly in draft row 操作 column', async () => {
  const main = extractMainScript();
  const fnStart = main.indexOf('async function pagePurchaseRequests()');
  const fnEnd = main.indexOf('function purchaseRequestEdit(');
  assert.ok(fnStart > 0 && fnEnd > fnStart);
  let capturedCfg = null;
  const rows = [
    { id: 'pr_d', no: 'PR001', creatorId: 'u1', status: '草稿', execution: '未转采购', applicant: '甲', purpose: '草稿单', items: [] },
    { id: 'pr_p', no: 'PR002', creatorId: 'u1', status: '待审', execution: '未转采购', applicant: '甲', purpose: '待审单', items: [] },
  ];
  const ctx = {
    db: {}, ME: { id: 'u1', username: 'u1' }, ui: {}, lists: {},
    api: async () => rows,
    can: () => true, isAdmin: () => false,
    esc: x => String(x ?? ''), ic: () => '',
    pageHead: () => '', toolbar: () => '',
    mountList: (_k, cfg) => { capturedCfg = cfg; },
    $: sel => sel === '#view' ? { innerHTML: '' } : null,
    document: { getElementById: () => ({ onclick: null, contains: () => true }) },
  };
  vm.runInNewContext(main.slice(fnStart, fnEnd) + '\nthis.pagePurchaseRequests=pagePurchaseRequests;', ctx);
  await ctx.pagePurchaseRequests();
  const opsCol = capturedCfg.columns.find(c => c.t === '操作');
  assert.ok(opsCol, '操作 column present');
  const draftHtml = opsCol.r(rows[0]);
  assert.match(draftHtml, /data-pr-view="pr_d"/);
  assert.match(draftHtml, /data-pr-edit="pr_d"/);
  assert.match(draftHtml, /data-pr-cancel="pr_d"/);
  const pendingHtml = opsCol.r(rows[1]);
  assert.match(pendingHtml, /data-pr-view="pr_p"/);
  assert.doesNotMatch(pendingHtml, /data-pr-edit=/);
  assert.doesNotMatch(pendingHtml, /data-pr-cancel=/);
});

test('PR approval backend: unactivated & activated workspaces,会签/或签 self-blocked fallback, spoof guard, draft cancel', async t => {
  const keys = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const CODE_OK = 'XP-PRTV-TEST-CODE';
  const mockSrv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const b = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const payload = JSON.stringify({ installId: String(b.installId || '').toLowerCase(), feature: 'mod_inventory_lite', code: CODE_OK, issuedAt: new Date().toISOString() });
      const sig = crypto.sign(null, Buffer.from(payload, 'utf8'), keys.privateKey).toString('base64');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, feature: 'mod_inventory_lite', payload, sig }));
    });
  });
  await new Promise(r => mockSrv.listen(0, '127.0.0.1', r));
  t.after(() => mockSrv.close());
  const redeemUrl = `http://127.0.0.1:${mockSrv.address().port}/redeem`;

  const { req, login, adminToken } = await startServer(t, {
    XERP_FEATURE_PUBKEY: keys.publicKey,
    XERP_REDEEM_URL: redeemUrl,
  });
  await req('PUT', '/api/settings', { modules: ['dashboard', 'inventory', 'products', 'purchase', 'reports'] }, adminToken);

  const p = (await req('POST', '/api/products', { sku: 'PR-T1', name: '测试钢板', unit: '吨', dec: true, cost: 100, stock: 0 }, adminToken)).data;

  // Before granting second approver: only admin appears in /api/people as purchaseRequestApprover
  const ppl0 = (await req('GET', '/api/people', undefined, adminToken)).data;
  assert.equal(ppl0.filter(u => u.id !== ppl0.find(x => x.username === 'admin').id && u.purchaseRequestApprover).length, 0);

  // Create second user WITH purchase.request.approve
  const r2 = (await req('POST', '/api/roles', { name: '请购审批角色', perms: ['purchase.request', 'purchase.request.approve', 'inv.view'] }, adminToken)).data;
  const u2 = (await req('POST', '/api/users', { username: 'u_appr', name: '审批人乙', password: 'Password123!', roleId: r2.id }, adminToken)).data;
  const u2Tok = await login('u_appr', 'Password123!');

  // Without refreshing whole app, /api/people reflects new approver immediately
  const ppl1 = (await req('GET', '/api/people', undefined, adminToken)).data;
  assert.equal(ppl1.find(u => u.id === u2.id)?.purchaseRequestApprover, true);

  const makeDraft = async (purpose) => {
    const r = await req('POST', '/api/purchase-requests', {
      idempotencyKey: crypto.randomUUID(), purpose, date: '2026-12-28',
      items: [{ productId: p.id, qty: 1.5, unit: '吨' }],
    }, adminToken);
    assert.equal(r.status, 200, r.text);
    return r.data;
  };

  // 1) Default flow会签 (all) includes submitter ['admin','u_appr'] -> manual submit with ['u_appr'] succeeds!
  const setAll = await req('PUT', '/api/purchase-request-flow', { steps: [{ name: '一级会签', mode: 'all', approvers: ['admin', 'u_appr'] }] }, adminToken);
  assert.equal(setAll.status, 200, setAll.text);
  const prAll = await makeDraft('会签含本人测试');
  const badSelf = await req('POST', `/api/purchase-requests/${prAll.id}/actions/submit`, { idempotencyKey: crypto.randomUUID(), version: prAll.version }, adminToken);
  assert.equal(badSelf.status, 400, 'Without manual steps, self-blocked all-flow must still reject self-approval');
  const okManual = await req('POST', `/api/purchase-requests/${prAll.id}/actions/submit`, {
    idempotencyKey: crypto.randomUUID(), version: prAll.version,
    steps: [{ name: '人工改选', mode: 'all', approvers: ['u_appr'] }],
  }, adminToken);
  assert.equal(okManual.status, 200, okManual.text);
  const appAll = await req('POST', `/api/purchase-requests/${prAll.id}/actions/approve`, { idempotencyKey: crypto.randomUUID(), version: okManual.data.version }, u2Tok);
  assert.equal(appAll.status, 200, appAll.text);
  assert.equal(appAll.data.status, '批准');

  // 2) Default flow或签 (any) includes submitter ['admin','u_appr'] -> auto-strips admin and submits cleanly
  await req('PUT', '/api/purchase-request-flow', { steps: [{ name: '一级或签', mode: 'any', approvers: ['admin', 'u_appr'] }] }, adminToken);
  const prAny = await makeDraft('或签含本人测试');
  const okAny = await req('POST', `/api/purchase-requests/${prAny.id}/actions/submit`, { idempotencyKey: crypto.randomUUID(), version: prAny.version }, adminToken);
  assert.equal(okAny.status, 200, okAny.text);
  assert.deepEqual(okAny.data.steps[0].approvers, ['u_appr']);

  // 3) Default flow NOT containing submitter ['u_appr'] -> manual override cannot bypass fixed flow
  const r3 = (await req('POST', '/api/roles', { name: '另一审批角色', perms: ['purchase.request', 'purchase.request.approve', 'inv.view'] }, adminToken)).data;
  await req('POST', '/api/users', { username: 'u_appr2', name: '审批人丙', password: 'Password123!', roleId: r3.id }, adminToken);
  await req('PUT', '/api/purchase-request-flow', { steps: [{ name: '固定审批', mode: 'all', approvers: ['u_appr'] }] }, adminToken);
  const prFixed = await makeDraft('固定流程不可绕过');
  const okFixed = await req('POST', `/api/purchase-requests/${prFixed.id}/actions/submit`, {
    idempotencyKey: crypto.randomUUID(), version: prFixed.version,
    steps: [{ name: '企图绕过', mode: 'all', approvers: ['u_appr2'] }],
  }, adminToken);
  assert.equal(okFixed.status, 200, okFixed.text);
  assert.deepEqual(okFixed.data.steps[0].approvers, ['u_appr'], 'Non-self-blocked default flow must stay enforced');

  // 4) Draft cancel works
  const prCancel = await makeDraft('待取消草稿');
  const cRes = await req('POST', `/api/purchase-requests/${prCancel.id}/actions/cancel`, { idempotencyKey: crypto.randomUUID(), version: prCancel.version }, adminToken);
  assert.equal(cRes.status, 200, cRes.text);
  assert.equal(cRes.data.status, '取消');

  // 5) Activate slim workspace (inventory_lite) -> same /api/people & PR submit/approve behavior
  const red = await req('POST', '/api/settings/redeem', { code: CODE_OK }, adminToken);
  assert.equal(red.status, 200, red.text);
  assert.equal(red.data.workspaceProfile?.enabled, true);
  assert.equal(red.data.workspaceProfile?.id, 'inventory_lite');

  const pplAct = (await req('GET', '/api/people', undefined, adminToken)).data;
  assert.equal(pplAct.find(u => u.id === u2.id)?.purchaseRequestApprover, true, 'Activated inventory_lite must keep eligible approver flag');
  const prAct = await makeDraft('激活态申请提交');
  await req('PUT', '/api/purchase-request-flow', { steps: [{ name: '一级会签', mode: 'all', approvers: ['admin', 'u_appr'] }] }, adminToken);
  const okAct = await req('POST', `/api/purchase-requests/${prAct.id}/actions/submit`, {
    idempotencyKey: crypto.randomUUID(), version: prAct.version,
    steps: [{ name: '人工改选', mode: 'all', approvers: ['u_appr'] }],
  }, adminToken);
  assert.equal(okAct.status, 200, okAct.text);
  const appAct = await req('POST', `/api/purchase-requests/${prAct.id}/actions/approve`, { idempotencyKey: crypto.randomUUID(), version: okAct.data.version }, u2Tok);
  assert.equal(appAct.status, 200, appAct.text);
  assert.equal(appAct.data.status, '批准');

  // Direct manual self-approve must ALWAYS fail 400
  const prSelfTry = await makeDraft('尝试自审');
  await req('PUT', '/api/purchase-request-flow', { steps: [{ name: '自审', mode: 'all', approvers: ['admin'] }] }, adminToken);
  const badSelf2 = await req('POST', `/api/purchase-requests/${prSelfTry.id}/actions/submit`, {
    idempotencyKey: crypto.randomUUID(), version: prSelfTry.version,
    steps: [{ name: '自审', mode: 'all', approvers: ['admin'] }],
  }, adminToken);
  assert.equal(badSelf2.status, 400);
});

test('Category missing mapping NEVER guesses by first 2 digits (132902 弯头 != 13、电线电缆)', async t => {
  const { req, adminToken } = await startServer(t);
  await req('PUT', '/api/categories', {
    list: ['13、电线电缆', '十三、电线电缆', '管材管件/弯头类/132902-弯头'],
  }, adminToken);
  const pUnmapped = (await req('POST', '/api/products', { sku: 'CAT-U1', name: '未映射弯头', unit: '个', category: '132902 弯头', cost: 10, stock: 5 }, adminToken)).data;
  const pMapped = (await req('POST', '/api/products', { sku: 'CAT-M1', name: '已映射弯头', unit: '个', category: '132902-弯头', cost: 20, stock: 3 }, adminToken)).data;
  const pWire = (await req('POST', '/api/products', { sku: 'CAT-W1', name: '电缆', unit: '米', category: '13、电线电缆', cost: 30, stock: 2 }, adminToken)).data;

  const ms = (await req('GET', '/api/reports/material-summary?from=2026-12-01&to=2026-12-31', undefined, adminToken)).data;
  const rUn = ms.rows.find(r => r.productId === pUnmapped.id);
  const rMp = ms.rows.find(r => r.productId === pMapped.id);
  const rWr = ms.rows.find(r => r.productId === pWire.id);
  assert.equal(rUn.topCategory, '132902 弯头', 'Unmapped 132902 弯头 must NOT be guessed into 13、电线电缆');
  assert.equal(rMp.topCategory, '管材管件', 'Explicit leaf 132902-弯头 must resolve to 管材管件');
  assert.equal(rWr.topCategory, '13、电线电缆');

  const exp = (await req('GET', '/api/reports/material-summary-export-data?mode=grouped&from=2026-12-01&to=2026-12-31', undefined, adminToken)).data;
  const wireGroup = exp.groups.find(g => g.topCat === '13、电线电缆');
  assert.equal(wireGroup.rows.length, 1, '13、电线电缆 group must contain ONLY the real wire product, NOT 132902 弯头');
  assert.ok(exp.groups.some(g => g.topCat === '132902 弯头'));

  // Import preview must also NOT guess 132902 弯头 into 13、电线电缆
  const prev = (await req('POST', '/api/products/import/preview', {
    rows: [{ sku: 'IMP-CAT-1', name: '导入弯头', unit: '个', category: '132902 弯头' }],
  }, adminToken)).data;
  const item = (prev.rows || prev.preview || [])[0];
  assert.ok(item, 'preview row returned');
  assert.notEqual(item.matchedCategory, '13、电线电缆');
  assert.notEqual(item.matchedCategory, '十三、电线电缆');
  assert.notEqual(item.matchedCategory, '13、电线电缆/132902 弯头');

  // Frontend resolveCategory & standalone topCatOf match server behavior
  const main = extractMainScript();
  const catStart = main.indexOf('const catBase =');
  const catEnd = main.indexOf('const units =');
  const feCtx = {
    db: { settings: { categories: ['13、电线电缆', '十三、电线电缆'] }, products: [] },
    CATS: [],
  };
  vm.runInNewContext(main.slice(catStart, catEnd) + '\nthis.resolveCategory=resolveCategory;this.topCatOf=topCatOf;', feCtx);
  assert.equal(feCtx.resolveCategory('132902 弯头').topCat, '132902 弯头');
  assert.equal(feCtx.resolveCategory('132902-弯头').topCat, '132902-弯头');
  assert.equal(feCtx.topCatOf('132902 弯头', ['13、电线电缆', '十三、电线电缆']), '132902 弯头');
  assert.equal(feCtx.topCatOf('132902-弯头', ['13、电线电缆', '十三、电线电缆']), '132902-弯头');
});
