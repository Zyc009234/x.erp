import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(import.meta.dirname, '..');
const CURRENT_SERVER = path.join(ROOT, 'src', 'server.js');

function extractCommitSrc(commit, destDir) {
  const tar = spawnSync('git', ['archive', commit, 'src'], { cwd: ROOT, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(tar.status, 0, `git archive ${commit} src failed`);
  const ext = spawnSync('tar', ['-xf', '-', '-C', destDir], { input: tar.stdout });
  assert.equal(ext.status, 0, `tar extract ${commit} failed`);
  return path.join(destDir, 'src', 'server.js');
}

async function bootServer(serverPath, dataDir) {
  const port = 47100 + Math.floor(Math.random() * 800);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [serverPath, '--data', dataDir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, TZ: 'Asia/Shanghai', XERP_NO_DEMO: '1', XERP_ADMIN_PASSWORD: 'TestPassword123!', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(base + '/api/ping')).ok) { ready = true; break; } } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  if (!ready) {
    try { child.kill('SIGTERM'); } catch {}
    throw new Error(`server failed to start: ${serverPath}`);
  }
  const req = async (method, p, body, token = '') => {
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
  const adminToken = await login('admin', 'TestPassword123!');
  const close = async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(r => {
        child.once('exit', r);
        setTimeout(r, 1500);
      });
    }
  };
  return { req: (m, p, b, t = adminToken) => req(m, p, b, t), login, adminToken, close };
}

test('Rem-P1 缺可靠时序证据的历史回填幂等保护（真 595b6d2 SQLite 停机升级：警告跳过 + 重跑幂等 + 有时序倒填回归）', async t => {
  const has595 = spawnSync('git', ['cat-file', '-e', '595b6d2:src/server.js'], { cwd: ROOT }).status === 0;
  assert.ok(has595, 'commit 595b6d2 must be present');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rem-p1-'));
  const oldSrcDir = path.join(tmpRoot, 'old595');
  const dataDirMissing = path.join(tmpRoot, 'data-missing-seq');
  const dataDirIntact = path.join(tmpRoot, 'data-intact-seq');
  fs.mkdirSync(oldSrcDir, { recursive: true });
  fs.mkdirSync(dataDirMissing, { recursive: true });
  fs.mkdirSync(dataDirIntact, { recursive: true });
  t.after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {} });

  const oldServer = extractCommitSrc('595b6d2', oldSrcDir);

  const setupApprover = async srv => {
    await srv.req('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'purchase', 'sales', 'parties', 'finance', 'hr', 'reports'],
      orderApprove: { purchase: false, sales: false },
      docApprove: { in: false, out: false },
    });
    const role = (await srv.req('POST', '/api/roles', { name: '审批', perms: ['purchase', 'purchase.request.approve', 'inv.view', 'inv.in', 'prod.view'] })).data;
    await srv.req('POST', '/api/users', { username: 'appr_rem', name: '审批员', password: 'Password123!', roleId: role.id });
    const apprTok = await srv.login('appr_rem', 'Password123!');
    return async pr => {
      const sub = await srv.req('POST', `/api/purchase-requests/${pr.id}/actions/submit`, {
        idempotencyKey: crypto.randomUUID(), version: pr.version, steps: [{ name: '审批', mode: 'all', approvers: ['appr_rem'] }],
      });
      assert.equal(sub.status, 200, sub.text);
      const ok = await srv.req('POST', `/api/purchase-requests/${pr.id}/actions/approve`, {
        idempotencyKey: crypto.randomUUID(), version: sub.data.version,
      }, apprTok);
      assert.equal(ok.status, 200, ok.text);
      return ok.data;
    };
  };

  // --- Case A: 缺可靠时序证据（真 595b6d2 建库 -> 停机移除最后入库单及流水时序字段 -> 升级当前候选） ---
  let oldSrvA = await bootServer(oldServer, dataDirMissing);
  let lastDocId = '';
  try {
    const approvePr = await setupApprover(oldSrvA);
    const sup = (await oldSrvA.req('POST', '/api/suppliers', { name: '供-REM1' })).data;
    const p = (await oldSrvA.req('POST', '/api/products', { sku: 'REM1-P', name: '时序钢', unit: '个', cost: 10, price: 20, stock: 0 })).data;
    const pr = await approvePr((await oldSrvA.req('POST', '/api/purchase-requests', {
      idempotencyKey: crypto.randomUUID(), purpose: 'REM1', date: '2026-08-01', planMonth: '2026-08',
      items: [{ productId: p.id, qty: 10, unit: '个', estimatedPrice: 10 }],
    })).data);
    const po = (await oldSrvA.req('POST', '/api/purchase-requests/convert', {
      idempotencyKey: crypto.randomUUID(), supplierId: sup.id,
      sources: [{ requestId: pr.id, lineId: pr.items[0].lineId, version: pr.version, qty: 6 }],
    })).data;
    // 先收 3、退 1、直接核销 6、关闭申请剩余
    assert.equal((await oldSrvA.req('POST', `/api/orders/purchase/${po.id}/receive`, { date: '2026-08-02', items: [{ lineId: po.items[0].lineId, productId: p.id, qty: 3 }] })).status, 200);
    const ret = (await oldSrvA.req('POST', '/api/orders/purchaseReturn', { partyId: sup.id, srcId: po.id, date: '2026-08-02', items: [{ productId: p.id, qty: 1, unit: '个', price: 10, srcLine: 0 }] })).data;
    assert.equal((await oldSrvA.req('POST', `/api/orders/purchaseReturn/${ret.id}/post`, { note: '退1' })).status, 200);
    assert.equal((await oldSrvA.req('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: '2026-08-03', wh: 'w1', party: sup.name, planNo: pr.no, items: [{ productId: p.id, qty: 6, unit: '个', price: 10 }] })).status, 200);
    const prV = (await oldSrvA.req('GET', `/api/purchase-requests/${pr.id}`)).data.version;
    assert.equal((await oldSrvA.req('POST', `/api/purchase-requests/${pr.id}/actions/close`, { idempotencyKey: crypto.randomUUID(), version: prV, reason: '关闭剩余' })).status, 200);
    // 关余量后补录业务日期 8/1 到货 3（595b6d2 下漏建关联）
    const lastRecv = await oldSrvA.req('POST', `/api/orders/purchase/${po.id}/receive`, { date: '2026-08-01', items: [{ lineId: po.items[0].lineId, productId: p.id, qty: 3 }] });
    assert.equal(lastRecv.status, 200, lastRecv.text);
    lastDocId = lastRecv.data.doc.id;
  } finally {
    await oldSrvA.close();
  }

  // 直接在持久化 SQLite 中模拟最后入库单及对应库存流水缺少 postingSeq 和 ISO 时间戳
  const dbPathA = path.join(dataDirMissing, 'erp.db');
  const dbA = new DatabaseSync(dbPathA);
  const lastDocRow = dbA.prepare('SELECT data FROM docs WHERE col = ? AND id = ?').get('stockDocs', lastDocId);
  const lastDocObj = JSON.parse(lastDocRow.data);
  delete lastDocObj.postingSeq;
  delete lastDocObj.approvedAt;
  lastDocObj.createdAt = '2026-08-01';
  dbA.prepare('UPDATE docs SET data = ? WHERE col = ? AND id = ?').run(JSON.stringify(lastDocObj), 'stockDocs', lastDocId);
  const allLogs = dbA.prepare('SELECT id, data FROM docs WHERE col = ?').all('stockLogs');
  for (const row of allLogs) {
    const lg = JSON.parse(row.data);
    if (lg.ref === lastDocObj.no) {
      delete lg.postingSeq;
      dbA.prepare('UPDATE docs SET data = ? WHERE col = ? AND id = ?').run(JSON.stringify(lg), 'stockLogs', row.id);
    }
  }
  const linksBeforeCount = dbA.prepare('SELECT COUNT(*) AS c FROM docs WHERE col = ?').get('planReceiptLinks').c;
  dbA.close();

  const newSrvA = await bootServer(CURRENT_SERVER, dataDirMissing);
  try {
    const dry1 = (await newSrvA.req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: true })).data;
    assert.equal(dry1.candidateCount, 0, `Uncertain order must skip new backfill candidate, got ${JSON.stringify(dry1)}`);
    assert.equal(dry1.correctionCount, 0, `Uncertain order must not auto-correct, got ${JSON.stringify(dry1)}`);
    assert.ok(dry1.warningCount >= 1 && dry1.warnings.some(w => w.type === 'uncertain_order'), `Expected uncertain_order warning, got ${JSON.stringify(dry1)}`);

    const run1 = (await newSrvA.req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: false })).data;
    assert.equal(run1.createdCount, 0, `First run must create 0 links on uncertain order, got ${JSON.stringify(run1)}`);
    assert.equal(run1.correctedCount, 0);
    const linksMid = (await newSrvA.req('GET', '/api/backup')).data.data.planReceiptLinks;
    assert.equal(linksMid.length, linksBeforeCount, 'No links should be inserted on uncertain order');

    // 第二次重复运行必须完全幂等
    const dry2 = (await newSrvA.req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: true })).data;
    const run2 = (await newSrvA.req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: false })).data;
    assert.equal(dry2.candidateCount, 0);
    assert.equal(dry2.correctionCount, 0);
    assert.equal(run2.createdCount, 0);
    assert.equal(run2.correctedCount, 0);
    assert.deepEqual(run2.warnings.length, run1.warnings.length);
  } finally {
    await newSrvA.close();
  }

  // --- Case B: 真 595b6d2 有完整时序证据的合法倒填原反例不得回退 ---
  let oldSrvB = await bootServer(oldServer, dataDirIntact);
  let recv6Id = '', direct6Id = '';
  try {
    const approvePr = await setupApprover(oldSrvB);
    const sup = (await oldSrvB.req('POST', '/api/suppliers', { name: '供-REM1B' })).data;
    const p = (await oldSrvB.req('POST', '/api/products', { sku: 'REM1B-P', name: '可靠钢', unit: '个', cost: 10, price: 20, stock: 0 })).data;
    const pr = await approvePr((await oldSrvB.req('POST', '/api/purchase-requests', {
      idempotencyKey: crypto.randomUUID(), purpose: 'REM1B', date: '2026-08-01', planMonth: '2026-08',
      items: [{ productId: p.id, qty: 10, unit: '个', estimatedPrice: 10 }],
    })).data);
    const po = (await oldSrvB.req('POST', '/api/purchase-requests/convert', {
      idempotencyKey: crypto.randomUUID(), supplierId: sup.id,
      sources: [{ requestId: pr.id, lineId: pr.items[0].lineId, version: pr.version, qty: 6 }],
    })).data;
    recv6Id = (await oldSrvB.req('POST', `/api/orders/purchase/${po.id}/receive`, { date: '2026-08-02', items: [{ lineId: po.items[0].lineId, productId: p.id, qty: 6 }] })).data.doc.id;
    const ret = (await oldSrvB.req('POST', '/api/orders/purchaseReturn', { partyId: sup.id, srcId: po.id, date: '2026-08-02', items: [{ productId: p.id, qty: 2, unit: '个', price: 10, srcLine: 0 }] })).data;
    assert.equal((await oldSrvB.req('POST', `/api/orders/purchaseReturn/${ret.id}/post`, { note: '退2' })).status, 200);
    direct6Id = (await oldSrvB.req('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: '2026-08-01', wh: 'w1', party: sup.name, planNo: pr.no, items: [{ productId: p.id, qty: 6, unit: '个', price: 10 }] })).data.id;
    const prV = (await oldSrvB.req('GET', `/api/purchase-requests/${pr.id}`)).data.version;
    assert.equal((await oldSrvB.req('POST', `/api/purchase-requests/${pr.id}/actions/close`, { idempotencyKey: crypto.randomUUID(), version: prV, reason: '关' })).status, 200);
  } finally {
    await oldSrvB.close();
  }

  const newSrvB = await bootServer(CURRENT_SERVER, dataDirIntact);
  try {
    const dryB = (await newSrvB.req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: true })).data;
    assert.equal(dryB.candidateCount, 0, JSON.stringify(dryB));
    assert.equal(dryB.correctionCount, 0, JSON.stringify(dryB));
    assert.equal(dryB.warningCount, 0, JSON.stringify(dryB));
    const linksB = (await newSrvB.req('GET', '/api/backup')).data.data.planReceiptLinks;
    assert.equal(linksB.find(l => l.stockDocId === recv6Id).qty, 6);
    assert.equal(linksB.find(l => l.qty < 0).qty, -2);
    assert.equal(linksB.find(l => l.stockDocId === direct6Id).qty, 6);
  } finally {
    await newSrvB.close();
  }
});

test('Rem-P2-① 同 SKU 两精确采购行预览各自使用精确行额度（4@10 + 6@20 + 无 ID 提示选行 + 首行满额）', async t => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rem-p21-'));
  t.after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {} });
  const srv = await bootServer(CURRENT_SERVER, tmpRoot);
  try {
    await srv.req('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'purchase', 'sales', 'parties', 'finance', 'hr', 'reports'],
      orderApprove: { purchase: false, sales: false },
      docApprove: { in: false, out: false },
    });
    const role = (await srv.req('POST', '/api/roles', { name: '审批', perms: ['purchase', 'purchase.request.approve', 'inv.view', 'inv.in', 'prod.view'] })).data;
    await srv.req('POST', '/api/users', { username: 'appr_p21', name: '审批员', password: 'Password123!', roleId: role.id });
    const apprTok = await srv.login('appr_p21', 'Password123!');
    const sup = (await srv.req('POST', '/api/suppliers', { name: '供-P21' })).data;
    const p = (await srv.req('POST', '/api/products', { sku: 'SAME-SKU', name: '同品双价', unit: '个', cost: 10, price: 30, stock: 0 })).data;

    const pr = (await srv.req('POST', '/api/purchase-requests', {
      idempotencyKey: crypto.randomUUID(), purpose: '同SKU双行', date: '2026-12-01', planMonth: '2026-12',
      items: [
        { productId: p.id, qty: 4, unit: '个', estimatedPrice: 10 },
        { productId: p.id, qty: 6, unit: '个', estimatedPrice: 20 },
      ],
    })).data;
    const sub = await srv.req('POST', `/api/purchase-requests/${pr.id}/actions/submit`, {
      idempotencyKey: crypto.randomUUID(), version: pr.version, steps: [{ name: '审批', mode: 'all', approvers: ['appr_p21'] }],
    });
    const prAppr = (await srv.req('POST', `/api/purchase-requests/${pr.id}/actions/approve`, {
      idempotencyKey: crypto.randomUUID(), version: sub.data.version,
    }, apprTok)).data;

    const po = (await srv.req('POST', '/api/purchase-requests/convert', {
      idempotencyKey: crypto.randomUUID(), supplierId: sup.id,
      sources: [
        { requestId: pr.id, lineId: prAppr.items[0].lineId, version: prAppr.version, qty: 4, price: 10 },
        { requestId: pr.id, lineId: prAppr.items[1].lineId, version: prAppr.version, qty: 6, price: 20 },
      ],
    })).data;
    assert.equal(po.items.length, 2);
    const l1 = po.items[0].lineId, l2 = po.items[1].lineId;

    // 未收货前：精确行 1（4）、精确行 2（6）均应 matched 0 超额；省略行 ID 应 ambiguous + needLineSelection
    const mpInit = (await srv.req('POST', '/api/purchase-plans/match-preview', {
      rows: [
        { productId: p.id, qty: 4, srcOrderId: po.id, sourceLineId: l1 },
        { productId: p.id, qty: 6, srcOrderId: po.id, sourceLineId: l2 },
        { productId: p.id, qty: 6, srcOrderId: po.id },
      ],
      independent: true,
    })).data.results;
    assert.equal(mpInit[0].status, 'matched', JSON.stringify(mpInit[0]));
    assert.equal(mpInit[0].overQty, 0);
    assert.equal(mpInit[1].status, 'matched', `Line 2 MUST use its own quota 6, got ${JSON.stringify(mpInit[1])}`);
    assert.equal(mpInit[1].overQty, 0);
    assert.equal(mpInit[1].allocations[0].qty, 6);
    assert.equal(mpInit[2].status, 'ambiguous', `Missing lineId on multi-line same-SKU PO must be ambiguous: ${JSON.stringify(mpInit[2])}`);
    assert.equal(mpInit[2].needLineSelection, true);
    assert.equal(mpInit[2].allocations.length, 0);

    // 第一行收齐 4 后：第二行预览仍须 matched 6/0 超额，第一行再预览 1 须 over_quota
    assert.equal((await srv.req('POST', `/api/orders/purchase/${po.id}/receive`, {
      date: '2026-12-02', items: [{ lineId: l1, productId: p.id, qty: 4 }],
    })).status, 200);
    const mpAfterL1 = (await srv.req('POST', '/api/purchase-plans/match-preview', {
      rows: [
        { productId: p.id, qty: 6, srcOrderId: po.id, sourceLineId: l2 },
        { productId: p.id, qty: 1, srcOrderId: po.id, sourceLineId: l1 },
      ],
    })).data.results;
    assert.equal(mpAfterL1[0].status, 'matched', `After L1 full, L2 MUST still allow 6: ${JSON.stringify(mpAfterL1[0])}`);
    assert.equal(mpAfterL1[0].overQty, 0);
    assert.equal(mpAfterL1[1].status, 'over_quota', JSON.stringify(mpAfterL1[1]));

    // 收齐第二行 6 -> 总计 10/10，金额 ¥160
    assert.equal((await srv.req('POST', `/api/orders/purchase/${po.id}/receive`, {
      date: '2026-12-03', items: [{ lineId: l2, productId: p.id, qty: 6 }],
    })).status, 200);
  } finally {
    await srv.close();
  }
});

test('Rem-P2-② 历史 32a 供应商段运费退款模式同键不同金额意图返回 409（真 32a07fc SQLite 停机升级）', async t => {
  const has32a = spawnSync('git', ['cat-file', '-e', '32a07fc:src/server.js'], { cwd: ROOT }).status === 0;
  assert.ok(has32a, 'commit 32a07fc must be present');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-rem-p22-'));
  const oldSrcDir = path.join(tmpRoot, 'old32a');
  const dataDir = path.join(tmpRoot, 'data');
  fs.mkdirSync(oldSrcDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  t.after(() => { try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {} });

  const oldServer = extractCommitSrc('32a07fc', oldSrcDir);

  let oldSrv = await bootServer(oldServer, dataDir);
  let baseBodyNone, baseBodySup, keyNone = crypto.randomUUID(), keySup = crypto.randomUUID(), retNoneId, retSupId, supId, poId, pId;
  try {
    await oldSrv.req('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'purchase', 'sales', 'parties', 'finance', 'hr', 'reports'],
      orderApprove: { purchase: false, sales: false },
      docApprove: { in: false, out: false },
    });
    const sup = (await oldSrv.req('POST', '/api/suppliers', { name: '供-运费' })).data;
    const p = (await oldSrv.req('POST', '/api/products', { sku: 'FR-P', name: '运费品', unit: '个', cost: 10, price: 20, stock: 0 })).data;
    supId = sup.id; pId = p.id;
    const batch = (await oldSrv.req('POST', '/api/purchase-batches', { name: '批1', code: 'BF1' })).data;
    const po = (await oldSrv.req('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-01', batchId: batch.id,
      items: [{ productId: p.id, qty: 10, price: 10 }],
    })).data;
    poId = po.id;
    assert.equal((await oldSrv.req('POST', `/api/purchase-batches/${batch.id}/freight-legs`, { stage: 'domestic', currency: 'CNY', amount: 10, settlementParty: 'supplier' })).status, 200);
    assert.equal((await oldSrv.req('POST', `/api/purchase-batches/${batch.id}/freight-legs`, { stage: 'domestic', currency: 'CNY', amount: 20, settlementParty: 'carrier' })).status, 200);
    assert.equal((await oldSrv.req('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { method: 'amount', fromLegs: true })).status, 200);
    assert.equal((await oldSrv.req('POST', `/api/orders/purchase/${po.id}/inbound`, {})).status, 200);

    // 旧版建两张退货单：keyNone 不退运费(¥30/未退¥9)，keySup 退供应商段运费(¥33/未退¥6)
    baseBodyNone = { partyId: sup.id, srcId: po.id, date: '2026-12-02', idempotencyKey: keyNone, freightRefundMode: 'none', items: [{ productId: p.id, qty: 3, unit: '个', price: 13, srcLine: 0 }] };
    const rNone = await oldSrv.req('POST', '/api/orders/purchaseReturn', baseBodyNone);
    assert.equal(rNone.status, 200, rNone.text);
    retNoneId = rNone.data.id;
    assert.equal(rNone.data.items[0].price, 10);
    assert.equal(rNone.data.items[0].carrierFreightUnrefunded, 9);

    baseBodySup = { partyId: sup.id, srcId: po.id, date: '2026-12-02', idempotencyKey: keySup, freightRefundMode: 'supplier_leg', items: [{ productId: p.id, qty: 3, unit: '个', price: 13, srcLine: 0 }] };
    const rSup = await oldSrv.req('POST', '/api/orders/purchaseReturn', baseBodySup);
    assert.equal(rSup.status, 200, rSup.text);
    retSupId = rSup.data.id;
    assert.equal(rSup.data.items[0].price, 11);
    assert.equal(rSup.data.items[0].carrierFreightUnrefunded, 6);
  } finally {
    await oldSrv.close();
  }

  const newSrv = await bootServer(CURRENT_SERVER, dataDir);
  try {
    // 原键原请求 -> 200 同 ID
    const retryNone = await newSrv.req('POST', '/api/orders/purchaseReturn', baseBodyNone);
    assert.equal(retryNone.status, 200, retryNone.text);
    assert.equal(retryNone.data.id, retNoneId);

    // 原 keyNone 改为退供应商段运费 (supplier_leg / refundFreight:true) 或 all -> 必须 409！
    assert.equal((await newSrv.req('POST', '/api/orders/purchaseReturn', { ...baseBodyNone, freightRefundMode: 'supplier_leg' })).status, 409, 'none -> supplier_leg MUST be 409');
    assert.equal((await newSrv.req('POST', '/api/orders/purchaseReturn', { ...baseBodyNone, freightRefundMode: undefined, refundFreight: true })).status, 409, 'none -> refundFreight:true MUST be 409');
    assert.equal((await newSrv.req('POST', '/api/orders/purchaseReturn', { ...baseBodyNone, freightRefundMode: 'all' })).status, 409, 'none -> all MUST be 409');

    // 反向：原 keySup -> supplier_leg 200；改为 none / all -> 必须 409！
    const retrySup = await newSrv.req('POST', '/api/orders/purchaseReturn', baseBodySup);
    assert.equal(retrySup.status, 200, retrySup.text);
    assert.equal(retrySup.data.id, retSupId);
    assert.equal((await newSrv.req('POST', '/api/orders/purchaseReturn', { ...baseBodySup, freightRefundMode: 'none' })).status, 409, 'supplier_leg -> none MUST be 409');
    assert.equal((await newSrv.req('POST', '/api/orders/purchaseReturn', { ...baseBodySup, freightRefundMode: 'all' })).status, 409, 'supplier_leg -> all MUST be 409');

    // 独立新键合法创建退供应商段运费 -> 200，金额 ¥33，未退运费 ¥6
    const fresh = await newSrv.req('POST', '/api/orders/purchaseReturn', {
      partyId: supId, srcId: poId, date: '2026-12-03', idempotencyKey: crypto.randomUUID(), freightRefundMode: 'supplier_leg',
      items: [{ productId: pId, qty: 3, unit: '个', price: 13, srcLine: 0 }],
    });
    assert.equal(fresh.status, 200, fresh.text);
    assert.equal(fresh.data.items[0].price, 11);
    assert.equal(fresh.data.items[0].carrierFreightUnrefunded, 6);
  } finally {
    await newSrv.close();
  }
});
