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
const HTML_SRC = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');

function makeEd25519() {
  return crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
}
function startMockRedeem(privKeyPem, validCodes) {
  return new Promise(resolve => {
    const srv = http.createServer((req, res) => {
      if (req.method !== 'POST' || req.url !== '/redeem') { res.writeHead(404); return res.end(); }
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const b = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const code = String(b.code || '').toUpperCase();
        const iid = String(b.installId || '').toLowerCase();
        const feat = validCodes[code];
        res.writeHead(feat ? 200 : 404, { 'Content-Type': 'application/json; charset=utf-8' });
        if (!feat) return res.end(JSON.stringify({ ok: false, error: 'not found' }));
        const payload = JSON.stringify({ installId: iid, feature: feat, code, issuedAt: new Date().toISOString() });
        const sig = crypto.sign(null, Buffer.from(payload, 'utf8'), privKeyPem).toString('base64');
        res.end(JSON.stringify({ ok: true, feature: feat, payload, sig }));
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}/redeem` }));
  });
}

async function startServer(t, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-pr-fixed-'));
  const port = 45200 + Math.floor(Math.random() * 500);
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
  const ok = async (method, p, body, token) => {
    const r = await req(method, p, body, token);
    assert.equal(r.status, 200, `${method} ${p} -> ${r.status}: ${r.text}`);
    return r.data;
  };
  const login = async (username, password) => {
    const d = await ok('POST', '/api/login', { username, password });
    return d.token;
  };
  const adminToken = await login('admin', 'admin123');
  return { req, ok, login, adminToken, base, dir };
}

async function seedUsers(srv) {
  const { ok, login, adminToken } = srv;
  await ok('PUT', '/api/settings', {
    modules: ['dashboard', 'inventory', 'products', 'purchase', 'parties', 'finance', 'hr', 'reports'],
  }, adminToken);
  const p = await ok('POST', '/api/products', { name: '合成审批物资', sku: 'PR-FIX-01', unit: '个', cost: 10 }, adminToken);
  const sup = await ok('POST', '/api/suppliers', { name: '合成供应商' }, adminToken);
  const rReq = await ok('POST', '/api/roles', { name: '普通请购', perms: ['purchase.request', 'purchase.request.price', 'inv.view'] }, adminToken);
  const rAppr = await ok('POST', '/api/roles', { name: '审批员', perms: ['purchase.request', 'purchase.request.approve', 'purchase.request.price', 'inv.view'] }, adminToken);
  const rPur = await ok('POST', '/api/roles', { name: '采购兼流程管理员', perms: ['purchase', 'purchase.request', 'purchase.request.approve', 'exp.flow', 'inv.view'] }, adminToken);

  const reqA = await ok('POST', '/api/users', { username: 'req_a', name: '申请人甲', dept: '设备部', password: 'Password123!', roleId: rReq.id }, adminToken);
  const reqB = await ok('POST', '/api/users', { username: 'req_b', name: '申请人乙', dept: '设备部', password: 'Password123!', roleId: rReq.id }, adminToken);
  const appr1 = await ok('POST', '/api/users', { username: 'appr_1', name: '审批一', dept: '采购部', password: 'Password123!', roleId: rAppr.id }, adminToken);
  const appr2 = await ok('POST', '/api/users', { username: 'appr_2', name: '审批二', dept: '财务部', password: 'Password123!', roleId: rAppr.id }, adminToken);
  const appr3 = await ok('POST', '/api/users', { username: 'appr_3', name: '审批三', dept: '管理层', password: 'Password123!', roleId: rAppr.id }, adminToken);
  const bak1 = await ok('POST', '/api/users', { username: 'bak_1', name: '备用审批', dept: '管理层', password: 'Password123!', roleId: rAppr.id }, adminToken);
  const purMgr = await ok('POST', '/api/users', { username: 'pur_mgr', name: '采购员', dept: '采购部', password: 'Password123!', roleId: rPur.id }, adminToken);

  return {
    p, sup, rReq, rAppr, rPur,
    users: { reqA, reqB, appr1, appr2, appr3, bak1, purMgr },
    tokens: {
      admin: adminToken,
      reqA: await login('req_a', 'Password123!'),
      reqB: await login('req_b', 'Password123!'),
      appr1: await login('appr_1', 'Password123!'),
      appr2: await login('appr_2', 'Password123!'),
      appr3: await login('appr_3', 'Password123!'),
      bak1: await login('bak_1', 'Password123!'),
      purMgr: await login('pur_mgr', 'Password123!'),
    },
  };
}

const makeDraft = async (ok, pId, token, purpose = '固定审批测试') =>
  ok('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(),
    purpose,
    items: [{ productId: pId, qty: 10, estimatedPrice: 12 }],
  }, token);

test('PR fixed approval: permissions, validation, audit log, multi-level 会签+或签, tamper block & same-dept multi-user', async t => {
  const srv = await startServer(t);
  const { p, sup, users, tokens } = await seedUsers(srv);

  // Non-admin (even with purchase, purchase.request.approve, exp.flow) cannot modify config
  for (const tok of [tokens.reqA, tokens.appr1, tokens.purMgr]) {
    const deny = await srv.req('PUT', '/api/purchase-request-flow', {
      fixedMode: true,
      steps: [{ name: '一级', mode: 'all', approvers: ['appr_1'] }],
    }, tok);
    assert.equal(deny.status, 403, `Expected 403 for non-admin: ${deny.text}`);
  }

  // Admin validation: empty steps rejected in fixedMode; user without approve perm rejected
  const badEmpty = await srv.req('PUT', '/api/purchase-request-flow', { fixedMode: true, steps: [] }, tokens.admin);
  assert.equal(badEmpty.status, 400);
  const badNoPerm = await srv.req('PUT', '/api/purchase-request-flow', {
    fixedMode: true,
    steps: [{ name: '一级', mode: 'all', approvers: ['req_a'] }],
  }, tokens.admin);
  assert.equal(badNoPerm.status, 400);
  const badBakNoPerm = await srv.req('PUT', '/api/purchase-request-flow', {
    fixedMode: true,
    steps: [{ name: '一级', mode: 'all', approvers: ['appr_1'], backups: ['req_b'] }],
  }, tokens.admin);
  assert.equal(badBakNoPerm.status, 400);

  // Configure 2-level fixed workflow: L1 会签 [appr_1, appr_2] with backup bak_1; L2 或签 [appr_3, bak_1]
  const saved = await srv.ok('PUT', '/api/purchase-request-flow', {
    fixedMode: true,
    steps: [
      { name: '部门会签', mode: 'all', approvers: ['appr_1', 'appr_2'], backups: ['bak_1'] },
      { name: '管理或签', mode: 'any', approvers: ['appr_3', 'bak_1'] },
    ],
    fallbackSteps: [],
  }, tokens.admin);
  assert.equal(saved.ok, true);
  assert.equal(saved.config.fixedMode, true);
  assert.equal(saved.status.healthy, true);

  // Audit log recorded
  const logs = await srv.ok('GET', '/api/audit', undefined, tokens.admin);
  assert.ok(logs.some(l => String(l.action || '').includes('修改采购申请审批流程')));

  // publicSettings exposes purchaseRequestFlowConfig to ordinary applicant too
  const dataA = await srv.ok('GET', '/api/data', undefined, tokens.reqA);
  assert.equal(dataA.settings.purchaseRequestFlowConfig.fixedMode, true);

  // Same-department multi-user: both req_a and req_b auto-receive exact fixed steps
  const prA = await makeDraft(srv.ok, p.id, tokens.reqA, '设备部甲申请');
  const prB = await makeDraft(srv.ok, p.id, tokens.reqB, '设备部乙申请');

  // Client trying to pass manual steps in fixedMode is strictly rejected (400)
  const tamper = await srv.req('POST', `/api/purchase-requests/${prA.id}/actions/submit`, {
    idempotencyKey: crypto.randomUUID(),
    version: prA.version,
    steps: [{ name: '篡改', mode: 'any', approvers: ['appr_3'] }],
  }, tokens.reqA);
  assert.equal(tamper.status, 400);

  const subA = await srv.ok('POST', `/api/purchase-requests/${prA.id}/actions/submit`, {
    idempotencyKey: crypto.randomUUID(),
    version: prA.version,
  }, tokens.reqA);
  const subB = await srv.ok('POST', `/api/purchase-requests/${prB.id}/actions/submit`, {
    idempotencyKey: crypto.randomUUID(),
    version: prB.version,
  }, tokens.reqB);
  assert.equal(subA.approvalMode, 'fixed');
  assert.equal(subA.steps.length, 2);
  assert.deepEqual(subA.steps[0].approvers, ['appr_1', 'appr_2']);
  assert.deepEqual(subA.steps[1].approvers, ['appr_3', 'bak_1']);
  assert.deepEqual(subB.steps[0].approvers, ['appr_1', 'appr_2']);

  // Self-approval & unauthorized user strictly rejected (403)
  assert.equal((await srv.req('POST', `/api/purchase-requests/${prA.id}/actions/approve`, { idempotencyKey: crypto.randomUUID(), version: subA.version }, tokens.reqA)).status, 403);
  assert.equal((await srv.req('POST', `/api/purchase-requests/${prA.id}/actions/approve`, { idempotencyKey: crypto.randomUUID(), version: subA.version }, tokens.appr3)).status, 403);

  // L1 会签 requires BOTH appr_1 and appr_2
  const a1 = await srv.ok('POST', `/api/purchase-requests/${prA.id}/actions/approve`, { idempotencyKey: crypto.randomUUID(), version: subA.version }, tokens.appr1);
  assert.equal(a1.status, '待审');
  assert.equal(a1.current, 0);
  const a2 = await srv.ok('POST', `/api/purchase-requests/${prA.id}/actions/approve`, { idempotencyKey: crypto.randomUUID(), version: a1.version }, tokens.appr2);
  assert.equal(a2.status, '待审');
  assert.equal(a2.current, 1);

  // L2 或签 finishes with just 1 approval (appr_3)
  const a3 = await srv.ok('POST', `/api/purchase-requests/${prA.id}/actions/approve`, { idempotencyKey: crypto.randomUUID(), version: a2.version }, tokens.appr3);
  assert.equal(a3.status, '批准');

  // Verify approved PR can be batch-converted into 2 POs (4 + 6)
  const po1 = await srv.ok('POST', '/api/purchase-requests/convert', {
    idempotencyKey: crypto.randomUUID(),
    supplierId: sup.id,
    sources: [{ requestId: prA.id, lineId: prA.items[0].lineId, version: a3.version, qty: 4 }],
  }, tokens.admin);
  assert.ok(po1.id);
  const mid = await srv.ok('GET', `/api/purchase-requests/${prA.id}`, undefined, tokens.reqA);
  assert.equal(mid.execution, '部分转');
  assert.equal(mid.items[0].remainingQty, 6);
  const po2 = await srv.ok('POST', '/api/purchase-requests/convert', {
    idempotencyKey: crypto.randomUUID(),
    supplierId: sup.id,
    sources: [{ requestId: prA.id, lineId: prA.items[0].lineId, version: mid.version, qty: 6 }],
  }, tokens.admin);
  assert.ok(po2.id);
  const done = await srv.ok('GET', `/api/purchase-requests/${prA.id}`, undefined, tokens.reqA);
  assert.equal(done.execution, '全部转');
  assert.equal(done.items[0].remainingQty, 0);

  // Ensure appr_1 is valid and unused var lint is clean
  assert.ok(users.appr1.id);
});

test('PR fixed approval: self-applicant rules (或签 exclude, 会签 backup substitute, fallback flow, hard block when no backup) & disabled user diagnostics', async t => {
  const srv = await startServer(t);
  const { p, rAppr, users, tokens } = await seedUsers(srv);

  // Case 1: 或签 [appr_1, appr_2] — appr_1 submits -> auto-excludes appr_1, routes to appr_2
  await srv.ok('PUT', '/api/purchase-request-flow', {
    fixedMode: true,
    steps: [{ name: '或签自避', mode: 'any', approvers: ['appr_1', 'appr_2'] }],
    fallbackSteps: [],
  }, tokens.admin);
  const prAny = await makeDraft(srv.ok, p.id, tokens.appr1, '或签审批人本人申请');
  const subAny = await srv.ok('POST', `/api/purchase-requests/${prAny.id}/actions/submit`, { idempotencyKey: crypto.randomUUID(), version: prAny.version }, tokens.appr1);
  assert.deepEqual(subAny.steps[0].approvers, ['appr_2']);
  assert.ok(subAny.approvalSnapshot.substitutions.length >= 1);

  // Case 2: 会签 [appr_1, appr_2] with backup bak_1 — appr_1 submits -> bak_1 substitutes appr_1, seat count preserved!
  await srv.ok('PUT', '/api/purchase-request-flow', {
    fixedMode: true,
    steps: [{ name: '会签替补', mode: 'all', approvers: ['appr_1', 'appr_2'], backups: ['bak_1'] }],
    fallbackSteps: [],
  }, tokens.admin);
  const prAllBak = await makeDraft(srv.ok, p.id, tokens.appr1, '会签审批人有备用');
  const subAllBak = await srv.ok('POST', `/api/purchase-requests/${prAllBak.id}/actions/submit`, { idempotencyKey: crypto.randomUUID(), version: prAllBak.version }, tokens.appr1);
  assert.deepEqual(subAllBak.steps[0].approvers, ['bak_1', 'appr_2']);
  assert.ok(!subAllBak.steps[0].approvers.includes('appr_1'));

  // Case 3: No per-step backup, WITH fallbackSteps — appr_1 submits -> switches to fallbackSteps cleanly
  await srv.ok('PUT', '/api/purchase-request-flow', {
    fixedMode: true,
    steps: [{ name: '单人主审', mode: 'all', approvers: ['appr_1'], backups: [] }],
    fallbackSteps: [{ name: '管理备用流', mode: 'any', approvers: ['appr_3'] }],
  }, tokens.admin);
  const prFb = await makeDraft(srv.ok, p.id, tokens.appr1, '触发备用流程');
  const subFb = await srv.ok('POST', `/api/purchase-requests/${prFb.id}/actions/submit`, { idempotencyKey: crypto.randomUUID(), version: prFb.version }, tokens.appr1);
  assert.equal(subFb.approvalSnapshot.usedFallbackFlow, true);
  assert.deepEqual(subFb.steps[0].approvers, ['appr_3']);

  // Case 4: No per-step backup AND NO fallbackSteps — appr_1 submits -> HARD BLOCK 400 (no skip, no auto-approve)
  const noBakSave = await srv.ok('PUT', '/api/purchase-request-flow', {
    fixedMode: true,
    steps: [{ name: '唯一主审', mode: 'all', approvers: ['appr_1'], backups: [] }],
    fallbackSteps: [],
  }, tokens.admin);
  assert.equal(noBakSave.status.healthy, false, 'Admin health check must warn when approver cannot self-submit');
  assert.ok(noBakSave.status.warnings.some(w => w.includes('appr_1')));

  const prBlk = await makeDraft(srv.ok, p.id, tokens.appr1, '无备用必阻断');
  const blkRes = await srv.req('POST', `/api/purchase-requests/${prBlk.id}/actions/submit`, { idempotencyKey: crypto.randomUUID(), version: prBlk.version }, tokens.appr1);
  assert.equal(blkRes.status, 400);
  assert.match(blkRes.text, /不允许自审|无可用备用审批人/);

  // Verify GET forApplicant reflects blocked state cleanly
  const flowAppr1 = await srv.ok('GET', '/api/purchase-request-flow', undefined, tokens.appr1);
  assert.equal(flowAppr1.forApplicant.ok, false);

  // Case 5: Disable appr_1 (no backup) -> health check warns '账号已停用' + submit is blocked with exact disabled reason
  await srv.ok('PUT', `/api/users/${users.appr1.id}`, { name: '审批一', roleId: rAppr.id, disabled: true }, tokens.admin);
  const diagAfterDisable = await srv.ok('GET', '/api/purchase-request-flow', undefined, tokens.admin);
  assert.equal(diagAfterDisable.status.healthy, false);
  assert.ok(diagAfterDisable.status.warnings.some(w => w.includes('账号已停用')), JSON.stringify(diagAfterDisable.status.warnings));

  const prDis = await makeDraft(srv.ok, p.id, tokens.reqA, '审批人已停用无备用');
  const disBlk = await srv.req('POST', `/api/purchase-requests/${prDis.id}/actions/submit`, { idempotencyKey: crypto.randomUUID(), version: prDis.version }, tokens.reqA);
  assert.equal(disBlk.status, 400);
  assert.match(disBlk.text, /账号已停用/);

  // Case 6: Configure appr_2 with backup bak_1, then disable appr_2 -> backup substitutes seamlessly
  await srv.ok('PUT', '/api/purchase-request-flow', {
    fixedMode: true,
    steps: [{ name: '带备用主审', mode: 'all', approvers: ['appr_2'], backups: ['bak_1'] }],
    fallbackSteps: [],
  }, tokens.admin);
  await srv.ok('PUT', `/api/users/${users.appr2.id}`, { name: '审批二', roleId: rAppr.id, disabled: true }, tokens.admin);
  const subDisBak = await srv.ok('POST', `/api/purchase-requests/${prDis.id}/actions/submit`, { idempotencyKey: crypto.randomUUID(), version: prDis.version }, tokens.reqA);
  assert.deepEqual(subDisBak.steps[0].approvers, ['bak_1']);
  assert.ok(subDisBak.approvalSnapshot.substitutions.some(s => s.reason.includes('账号已停用')));
});

test('PR fixed approval: historical snapshot immutability, reject/withdraw resubmit, legacy mode & backup/restore multi-company isolation', async t => {
  const srvA = await startServer(t);
  const srvB = await startServer(t);
  const a = await seedUsers(srvA);
  const b = await seedUsers(srvB);

  // Company A enables fixed V1 (appr_1)
  await srvA.ok('PUT', '/api/purchase-request-flow', {
    fixedMode: true,
    steps: [{ name: 'V1审批', mode: 'all', approvers: ['appr_1'] }],
    fallbackSteps: [],
  }, a.tokens.admin);

  // Company B stays on non-fixed default mode (legacy compatibility)
  const dataB = await srvB.ok('GET', '/api/data', undefined, b.tokens.reqA);
  assert.equal(dataB.settings.purchaseRequestFlowConfig.fixedMode, false);
  const prB = await makeDraft(srvB.ok, b.p.id, b.tokens.reqA, 'B公司旧流程');
  const subB = await srvB.ok('POST', `/api/purchase-requests/${prB.id}/actions/submit`, {
    idempotencyKey: crypto.randomUUID(),
    version: prB.version,
    steps: [{ name: '自由选择', mode: 'any', approvers: ['appr_2'] }],
  }, b.tokens.reqA);
  assert.equal(subB.approvalMode, 'default');
  assert.deepEqual(subB.steps[0].approvers, ['appr_2']);

  // Company A: PR #1 submitted under V1; PR #2 rejected; PR #3 withdrawn
  const pr1 = await makeDraft(srvA.ok, a.p.id, a.tokens.reqA, 'V1历史快照单');
  const sub1 = await srvA.ok('POST', `/api/purchase-requests/${pr1.id}/actions/submit`, { idempotencyKey: crypto.randomUUID(), version: pr1.version }, a.tokens.reqA);

  const pr2 = await makeDraft(srvA.ok, a.p.id, a.tokens.reqA, '驳回后重提单');
  const sub2 = await srvA.ok('POST', `/api/purchase-requests/${pr2.id}/actions/submit`, { idempotencyKey: crypto.randomUUID(), version: pr2.version }, a.tokens.reqA);
  const rej2 = await srvA.ok('POST', `/api/purchase-requests/${pr2.id}/actions/reject`, { idempotencyKey: crypto.randomUUID(), version: sub2.version, reason: '补充用途' }, a.tokens.appr1);
  assert.equal(rej2.status, '驳回');

  const pr3 = await makeDraft(srvA.ok, a.p.id, a.tokens.reqA, '撤回后重提单');
  const sub3 = await srvA.ok('POST', `/api/purchase-requests/${pr3.id}/actions/submit`, { idempotencyKey: crypto.randomUUID(), version: pr3.version }, a.tokens.reqA);
  const wd3 = await srvA.ok('POST', `/api/purchase-requests/${pr3.id}/actions/withdraw`, { idempotencyKey: crypto.randomUUID(), version: sub3.version }, a.tokens.reqA);
  assert.equal(wd3.status, '撤回');

  // Admin switches Company A to V2 (appr_2)
  await srvA.ok('PUT', '/api/purchase-request-flow', {
    fixedMode: true,
    steps: [{ name: 'V2审批', mode: 'all', approvers: ['appr_2'] }],
    fallbackSteps: [],
  }, a.tokens.admin);

  // PR #1 retains V1 snapshot (appr_1 approves it cleanly, appr_2 cannot!)
  assert.equal((await srvA.req('POST', `/api/purchase-requests/${pr1.id}/actions/approve`, { idempotencyKey: crypto.randomUUID(), version: sub1.version }, a.tokens.appr2)).status, 403);
  const app1 = await srvA.ok('POST', `/api/purchase-requests/${pr1.id}/actions/approve`, { idempotencyKey: crypto.randomUUID(), version: sub1.version }, a.tokens.appr1);
  assert.equal(app1.status, '批准');
  assert.deepEqual(app1.steps[0].approvers, ['appr_1']);

  // PR #2 and PR #3 explicitly resubmitted -> get fresh V2 snapshot (appr_2) and keep history!
  const re2 = await srvA.ok('POST', `/api/purchase-requests/${pr2.id}/actions/submit`, { idempotencyKey: crypto.randomUUID(), version: rej2.version }, a.tokens.reqA);
  assert.deepEqual(re2.steps[0].approvers, ['appr_2']);
  assert.equal(re2.current, 0);
  assert.ok(re2.history.some(h => h.action === 'reject'));
  const re3 = await srvA.ok('POST', `/api/purchase-requests/${pr3.id}/actions/submit`, { idempotencyKey: crypto.randomUUID(), version: wd3.version }, a.tokens.reqA);
  assert.deepEqual(re3.steps[0].approvers, ['appr_2']);
  assert.ok(re3.history.some(h => h.action === 'withdraw'));

  // Backup/restore retains purchaseRequestFlowConfig cleanly
  const backup = await srvA.ok('GET', '/api/backup', undefined, a.tokens.admin);
  assert.equal(backup.settings.purchaseRequestFlowConfig.fixedMode, true);
  assert.deepEqual(backup.settings.purchaseRequestFlowConfig.steps[0].approvers, ['appr_2']);
  const srvC = await startServer(t);
  await srvC.ok('POST', '/api/restore', backup, srvC.adminToken);
  const cFlow = await srvC.ok('GET', '/api/purchase-request-flow', undefined, srvC.adminToken);
  assert.equal(cFlow.config.fixedMode, true);
  assert.equal(cFlow.config.steps[0].name, 'V2审批');
});

test('PR fixed approval in compact inventory workspace (inventory_lite): allows PR flow settings while strictly blocking expense/finance/sales/prod APIs', async t => {
  const keys = makeEd25519();
  const CODE_TEST = 'XP-TEST-LITE-0001';
  const mockRedeem = await startMockRedeem(keys.privateKey, { [CODE_TEST]: 'mod_inventory_lite' });
  t.after(() => mockRedeem.srv.close());
  const srv = await startServer(t, { XERP_FEATURE_PUBKEY: keys.publicKey, XERP_REDEEM_URL: mockRedeem.url });
  const { p, tokens } = await seedUsers(srv);
  const red = await srv.ok('POST', '/api/settings/redeem', { code: CODE_TEST }, tokens.admin);
  assert.equal(red.workspaceProfile.id, 'inventory_lite');
  const dLite = await srv.ok('GET', '/api/data', undefined, tokens.admin);
  assert.ok(dLite.settings.workspaceProfile.active.settingsTabs.includes('approval'));

  // Purchase request fixed flow GET/PUT/submit/approve all work
  await srv.ok('PUT', '/api/purchase-request-flow', {
    fixedMode: true,
    steps: [{ name: '精简工作区审批', mode: 'all', approvers: ['appr_1'] }],
    fallbackSteps: [],
  }, tokens.admin);
  const pr = await makeDraft(srv.ok, p.id, tokens.reqA, '精简工作区请购');
  const sub = await srv.ok('POST', `/api/purchase-requests/${pr.id}/actions/submit`, { idempotencyKey: crypto.randomUUID(), version: pr.version }, tokens.reqA);
  const app = await srv.ok('POST', `/api/purchase-requests/${pr.id}/actions/approve`, { idempotencyKey: crypto.randomUUID(), version: sub.version }, tokens.appr1);
  assert.equal(app.status, '批准');

  // Expense flow & all hidden modules remain strictly 403 blocked
  for (const [m, url, body] of [
    ['PUT', '/api/settings/expense-flow', { finance: ['appr_1'] }],
    ['POST', '/api/expenses', {}],
    ['POST', '/api/finance', {}],
    ['GET', '/api/accounts/balances'],
    ['GET', '/api/production-orders'],
  ]) {
    const r = await srv.req(m, url, body, tokens.admin);
    assert.equal(r.status, 403, `Expected ${m} ${url} blocked in inventory_lite, got ${r.status}`);
  }
});

test('purchaseRequestSubmit VM: fixedMode shows read-only flow preview or blocked error without approver checkboxes', async () => {
  const s = HTML_SRC.lastIndexOf('<script>');
  const e = HTML_SRC.lastIndexOf('</script>');
  const main = HTML_SRC.slice(s + 8, e);
  const loadStart = main.indexOf('let PEOPLE = null, PEOPLE_ERR =');
  const loadEnd = main.indexOf('const peopleMap =');
  const subStart = main.indexOf('async function purchaseRequestSubmit(o)');
  const subEnd = main.indexOf('const prDefaultSup=');

  const runVm = async (forApplicant, isAdminVal = false) => {
    const okBtn = { disabled: false };
    const formEl = { html: '', insertAdjacentHTML(_pos, h) { this.html += h; } };
    const ctx = {
      db: { settings: { purchaseRequestFlowConfig: { fixedMode: true, steps: [{ name: '一级', mode: 'all', approvers: ['appr_1'], backups: [] }], fallbackSteps: [] } } },
      ME: { id: 'u1', username: 'req_a', name: '申请人甲' },
      api: async () => ({ forApplicant }),
      esc: x => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
      ic: () => '',
      isAdmin: () => isAdminVal,
      safeUUID: () => crypto.randomUUID(),
      toast: () => {},
      mutate: async (m, p, b) => { ctx._mut = { m, p, b }; return { ok: true }; },
      closeModal: () => {},
      go: () => {},
      ui: { setTab: '' },
      formModal: opts => { ctx._formOpts = opts; },
      $: sel => sel === '#mform' ? formEl : sel === '#mOk' ? okBtn : null,
      $$: () => [],
    };
    vm.runInNewContext(main.slice(loadStart, loadEnd) + '\n' + main.slice(subStart, subEnd) + '\nthis.purchaseRequestSubmit=purchaseRequestSubmit;', ctx);
    await ctx.purchaseRequestSubmit({ id: 'pr1', version: 2 });
    return { ctx, okBtn, formEl };
  };

  // Allowed fixed flow: read-only preview, no checkboxes, submits without steps override
  const okCase = await runVm({ ok: true, steps: [{ name: '部门会签', mode: 'all', approvers: ['appr_1', 'appr_2'] }], substitutions: [], usedFallbackFlow: false });
  assert.equal(okCase.okBtn.disabled, false);
  assert.match(okCase.formEl.html, /部门会签/);
  assert.doesNotMatch(okCase.formEl.html, /data-pr-approver/);
  await okCase.ctx._formOpts.onSubmit();
  assert.equal(okCase.ctx._mut.p, '/api/purchase-requests/pr1/actions/submit');
  assert.equal(okCase.ctx._mut.b.steps, undefined);

  // Blocked fixed flow: red message, disabled #mOk, throws if forced
  const blkCase = await runVm({ ok: false, error: '固定审批节点「唯一主审」包含申请人本人且无可用备用审批人' }, true);
  assert.equal(blkCase.okBtn.disabled, true);
  assert.match(blkCase.formEl.html, /prFixedBlocked/);
  assert.match(blkCase.formEl.html, /去审批流程设置调整/);
  assert.throws(() => blkCase.ctx._formOpts.onSubmit());
});

test('PR fixed approval P2 fix: fallback-flow node backup approver health diagnostics, disabled/no-perm warning & editor UI', async t => {
  const srv = await startServer(t);
  const { ok, req } = srv;
  const { tokens, users, rAppr } = await seedUsers(srv);

  // Save fixed flow with fallback-flow node having primary appr_1 and backup appr_2
  const saved = await ok('PUT', '/api/purchase-request-flow', {
    fixedMode: true,
    steps: [{ name: '主审', mode: 'all', approvers: ['appr_1'], backups: [] }],
    fallbackSteps: [{ name: '备用一级', mode: 'all', approvers: ['appr_1'], backups: ['appr_2'] }],
  }, tokens.admin);
  assert.equal(saved.status.healthy, true);
  assert.deepEqual(saved.status.warnings, []);

  // Disable fallback backup approver appr_2 -> health MUST flip to false with explicit warning!
  await ok('PUT', `/api/users/${users.appr2.id}`, { name: users.appr2.name, roleId: rAppr.id, disabled: true }, tokens.admin);
  const flowDisabled = await ok('GET', '/api/purchase-request-flow', undefined, tokens.admin);
  assert.equal(flowDisabled.status.healthy, false, 'Disabled backup approver inside fallback node must mark healthy=false');
  assert.ok(flowDisabled.status.warnings.some(w => w.includes('备用流程节点「备用一级」') && w.includes('备用审批人') && w.includes('appr_2')), JSON.stringify(flowDisabled.status.warnings));

  // Saving unchanged config while fallback backup is disabled must be rejected (400)
  assert.equal((await req('PUT', '/api/purchase-request-flow', {
    fixedMode: true,
    steps: [{ name: '主审', mode: 'all', approvers: ['appr_1'], backups: [] }],
    fallbackSteps: [{ name: '备用一级', mode: 'all', approvers: ['appr_1'], backups: ['appr_2'] }],
  }, tokens.admin)).status, 400);

  // Removing disabled fallback backup & saving restores healthy=true
  const fixedAfterRm = await ok('PUT', '/api/purchase-request-flow', {
    fixedMode: true,
    steps: [{ name: '主审', mode: 'all', approvers: ['appr_1'], backups: [] }],
    fallbackSteps: [{ name: '备用一级', mode: 'all', approvers: ['appr_1'], backups: ['appr_3'] }],
  }, tokens.admin);
  assert.equal(fixedAfterRm.status.healthy, true);

  // Revoking purchase.request.approve from fallback backup appr_3 also triggers warning
  const noApprRole = await ok('POST', '/api/roles', { name: '无审批权角色', perms: ['purchase.request'] }, tokens.admin);
  await ok('PUT', `/api/users/${users.appr3.id}`, { name: users.appr3.name, roleId: noApprRole.id }, tokens.admin);
  const flowNoPerm = await ok('GET', '/api/purchase-request-flow', undefined, tokens.admin);
  assert.equal(flowNoPerm.status.healthy, false, 'Fallback backup lacking purchase.request.approve must mark healthy=false');
  assert.ok(flowNoPerm.status.warnings.some(w => w.includes('备用流程节点「备用一级」') && w.includes('备用审批人') && w.includes('appr_3')), JSON.stringify(flowNoPerm.status.warnings));

  // Verify editor VM renders fallback backup checkboxes + red removable chip for appr_3 (no perm)
  const s = HTML_SRC.lastIndexOf('<script>');
  const e = HTML_SRC.lastIndexOf('</script>');
  const main = HTML_SRC.slice(s + 8, e);
  const edStart = main.indexOf('async function renderPrFlowEditor(box)');
  const edEnd = main.indexOf('async function renderPoFlowEditor(box)');
  const card = { dataset: {} };
  const box = {
    innerHTML: '',
    closest: () => card,
    oninput: null,
    onchange: null,
    onclick: null,
  };
  const freshFlow = await ok('GET', '/api/purchase-request-flow', undefined, tokens.admin);
  const ctx = {
    _pendingApprovalDraft: { prFlow: null },
    db: { settings: {} },
    api: async () => freshFlow,
    esc: x => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    ic: () => '',
    badge: (t, c) => `<span class="badge ${c || ''}">${t}</span>`,
    fmtTime: t => String(t || ''),
    toast: () => {},
    mutate: async () => ({}),
    ui: { setTab: 'approval' },
    go: () => {},
    $$: () => [],
  };
  vm.runInNewContext(main.slice(edStart, edEnd) + '\nthis.renderPrFlowEditor=renderPrFlowEditor;', ctx);
  await ctx.renderPrFlowEditor(box);
  assert.match(box.innerHTML, /data-prf-b="fb:0"/, 'Fallback node must render backup approver checkboxes');
  assert.match(box.innerHTML, /data-prf-rmbad="fb:0:b:appr_3"/, 'Fallback node must render removable red chip for invalid backup approver');

  // Simulate clicking the red × chip to remove invalid backup approver appr_3
  await box.onclick({
    target: {
      closest: sel => sel === '[data-prf-rmbad]' ? { dataset: { prfRmbad: 'fb:0:b:appr_3' } } : null,
    },
  });
  assert.doesNotMatch(box.innerHTML, /data-prf-rmbad="fb:0:b:appr_3"/, 'Clicking × must remove invalid backup from fallback node');
  const draft = box._captureDraft();
  assert.deepEqual([...draft.fallbackSteps[0].backups], []);
});
