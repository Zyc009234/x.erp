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
const INDEX_HTML = path.join(ROOT, 'src', 'index.html');

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-3p1-'));
  const port = 45100 + Math.floor(Math.random() * 600);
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
  await req('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'purchase', 'sales', 'parties', 'finance', 'hr', 'reports'],
    orderApprove: { purchase: false, sales: false },
    docApprove: { in: false, out: false },
  }, adminToken);

  const apprRole = (await req('POST', '/api/roles', {
    name: '审批',
    perms: ['purchase', 'purchase.request.approve', 'inv.view', 'inv.in', 'prod.view'],
  }, adminToken)).data;
  await req('POST', '/api/users', {
    username: 'appr_3p1', name: '审批员', password: 'Password123!', roleId: apprRole.id,
  }, adminToken);
  const apprToken = await login('appr_3p1', 'Password123!');

  const approvePr = async (pr) => {
    const sub = await req('POST', `/api/purchase-requests/${pr.id}/actions/submit`, {
      idempotencyKey: crypto.randomUUID(), version: pr.version,
      steps: [{ name: '审批', mode: 'all', approvers: ['appr_3p1'] }],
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

test('P1-① 正确历史核销不被未来关联抢占误纠正 + 确需纠正必出 warning', async t => {
  const { req, adminToken, approvePr } = await startServer(t);
  const sup = (await req('POST', '/api/suppliers', { name: '供-P1-1' }, adminToken)).data;
  const p = (await req('POST', '/api/products', { sku: 'P11-SKU', name: '钢材', unit: '个', cost: 10, price: 20, stock: 0 }, adminToken)).data;

  // 8月计划 qty=10
  const pr = await approvePr((await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: '8月计划', date: '2026-08-01', planMonth: '2026-08',
    items: [{ productId: p.id, qty: 10, unit: '个', estimatedPrice: 10 }],
  }, adminToken)).data);

  // 转采 PO1 qty=6（8月）
  const po1 = (await req('POST', '/api/purchase-requests/convert', {
    idempotencyKey: crypto.randomUUID(), supplierId: sup.id,
    sources: [{ requestId: pr.id, lineId: pr.items[0].lineId, version: pr.version, qty: 6 }],
  }, adminToken)).data;

  // 8月收6、退2（PO1 净到货 4，计划剩余 6）
  const recvAug = await req('POST', `/api/orders/purchase/${po1.id}/receive`, {
    date: '2026-08-05', items: [{ lineId: po1.items[0].lineId, productId: p.id, qty: 6 }],
  }, adminToken);
  assert.equal(recvAug.status, 200, recvAug.text);

  const retAug = (await req('POST', '/api/orders/purchaseReturn', {
    partyId: sup.id, srcId: po1.id, date: '2026-08-06',
    items: [{ productId: p.id, qty: 2, unit: '个', price: 10, srcLine: 0 }],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/purchaseReturn/${retAug.id}/post`, { note: '8月退2' }, adminToken)).status, 200);

  // 12月非 PO 关联的直接采购入库（手工按计划单号核销 6 件，非 targetDocIds -> baseLinks）
  const docDec = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', date: '2026-12-05', wh: 'w1', party: sup.name, planNo: pr.no,
    items: [{ productId: p.id, qty: 6, unit: '个', price: 10 }],
  }, adminToken);
  assert.equal(docDec.status, 200, docDec.text);

  // 12月关闭申请余量（使 po1 进入 closedPoIds）
  const prV = (await req('GET', `/api/purchase-requests/${pr.id}`, undefined, adminToken)).data.version;
  assert.equal((await req('POST', `/api/purchase-requests/${pr.id}/actions/close`, {
    idempotencyKey: crypto.randomUUID(), version: prV, reason: '年末关闭',
  }, adminToken)).status, 200);

  const beforeBak = (await req('GET', '/api/backup', undefined, adminToken)).data;
  const linksBefore = beforeBak.data.planReceiptLinks;
  const augInBefore = linksBefore.find(l => l.stockDocId === recvAug.data.doc.id);
  const decInBefore = linksBefore.find(l => l.stockDocId === docDec.data.id);
  assert.equal(augInBefore.qty, 6, 'Before: Aug receipt link should be +6');
  assert.equal(augInBefore.overQty, 0, 'Before: Aug receipt overQty should be 0');
  assert.equal(decInBefore.qty, 6, 'Before: Dec receipt link should be +6');
  assert.equal(decInBefore.overQty, 0, 'Before: Dec receipt overQty should be 0');

  // 执行回填预览与提交：本来正确的历史核销不得被误纠正
  const dry = (await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: true }, adminToken)).data;
  assert.equal(dry.candidateCount, 0, `Correct history must have 0 candidates, got ${JSON.stringify(dry)}`);
  assert.equal(dry.correctionCount, 0, `Correct history must have 0 corrections, got ${JSON.stringify(dry)}`);

  const run = (await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: false }, adminToken)).data;
  assert.equal(run.createdCount, 0, `Correct history must have 0 created, got ${JSON.stringify(run)}`);
  assert.equal(run.correctedCount, 0, `Correct history must have 0 corrected, got ${JSON.stringify(run)}`);

  const afterBak = (await req('GET', '/api/backup', undefined, adminToken)).data;
  const augInAfter = afterBak.data.planReceiptLinks.find(l => l.stockDocId === recvAug.data.doc.id);
  const augRetAfter = afterBak.data.planReceiptLinks.find(l => l.qty < 0);
  const decInAfter = afterBak.data.planReceiptLinks.find(l => l.stockDocId === docDec.data.id);
  assert.equal(augInAfter.qty, 6, 'After: Aug receipt must remain +6');
  assert.equal(augInAfter.overQty, 0, 'After: Aug receipt overQty must remain 0');
  assert.equal(augRetAfter.qty, -2, 'After: Aug return must remain -2');
  assert.equal(augRetAfter.overQty, 0, 'After: Aug return overQty must remain 0');
  assert.equal(decInAfter.qty, 6, 'After: Dec receipt must remain +6');

  // 确需纠正场景：制造错归属/超额 -> dryRun 必须输出 reclassify warning
  const badBak = JSON.parse(JSON.stringify(afterBak));
  const augTarget = badBak.data.planReceiptLinks.find(l => l.stockDocId === recvAug.data.doc.id);
  augTarget.qty = 4;
  augTarget.overQty = 2;
  assert.equal((await req('POST', '/api/restore', badBak, adminToken)).status, 200);

  const dryWarn = (await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: true }, adminToken)).data;
  assert.ok(dryWarn.correctionCount > 0, `Expected correctionCount > 0, got ${JSON.stringify(dryWarn)}`);
  assert.ok(Array.isArray(dryWarn.warnings) && dryWarn.warnings.some(w => w.type === 'reclassify'),
    `Correction must emit reclassify warning, got ${JSON.stringify(dryWarn.warnings)}`);
});

test('P1-② 多行退货缺原行(省略/null/空串)新建与过账双拦截 + 真32a旧账套丢行待过账阻断（销售与采购双路径）', async t => {
  const { req, adminToken } = await startServer(t);
  const cust = (await req('POST', '/api/customers', { name: '客-P1-2' }, adminToken)).data;
  const sup = (await req('POST', '/api/suppliers', { name: '供-P1-2' }, adminToken)).data;
  const p = (await req('POST', '/api/products', { sku: 'P12-SKU', name: '双行品', unit: '个', cost: 10, price: 10, stock: 50 }, adminToken)).data;
  const pSingle = (await req('POST', '/api/products', { sku: 'P12-SGL', name: '单行品', unit: '个', cost: 10, price: 10, stock: 50 }, adminToken)).data;

  // 销售原单：两行同商品 4@10 + 6@100 = ¥640
  const sale = (await req('POST', '/api/orders/sales', {
    partyId: cust.id, date: '2026-12-01',
    items: [
      { productId: p.id, qty: 4, price: 10 },
      { productId: p.id, qty: 6, price: 100 },
    ],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/sales/${sale.id}/ship`, {}, adminToken)).status, 200);

  // 采购原单：两行同商品 4@10 + 6@100 = ¥640
  const po = (await req('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-01',
    items: [
      { productId: p.id, qty: 4, price: 10 },
      { productId: p.id, qty: 6, price: 100 },
    ],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/purchase/${po.id}/inbound`, {}, adminToken)).status, 200);

  // 新建时缺 srcLine（省略 / null / ""）双路径均须 400
  for (const kind of ['salesReturn', 'purchaseReturn']) {
    const partyId = kind === 'salesReturn' ? cust.id : sup.id;
    const srcId = kind === 'salesReturn' ? sale.id : po.id;
    for (const [label, extra] of [['omitted', {}], ['null', { srcLine: null }], ['empty', { srcLine: '' }]]) {
      const r = await req('POST', `/api/orders/${kind}`, {
        partyId, srcId, date: '2026-12-02',
        items: [{ productId: p.id, qty: 10, price: 100, ...extra }],
      }, adminToken);
      assert.equal(r.status, 400, `${kind} create with ${label} srcLine must be 400, got ${r.status}: ${r.text}`);
    }
    // 原反例数字 0 / 字符串 "0" 退 6 仍一致 400
    for (const sl of [0, '0']) {
      const r = await req('POST', `/api/orders/${kind}`, {
        partyId, srcId, date: '2026-12-02',
        items: [{ productId: p.id, qty: 6, price: 10, srcLine: sl }],
      }, adminToken);
      assert.equal(r.status, 400, `${kind} create srcLine=${JSON.stringify(sl)} qty=6 must be 400`);
    }
  }

  // 模拟真 32a 旧账套已丢行的待过账退货单（qty=6, price=100, 无 srcLine）-> 过账必须 409 阻断
  const sRetLeg = (await req('POST', '/api/orders/salesReturn', {
    partyId: cust.id, srcId: sale.id, date: '2026-12-02',
    items: [{ productId: p.id, qty: 2, price: 10, srcLine: 0 }],
  }, adminToken)).data;
  const pRetLeg = (await req('POST', '/api/orders/purchaseReturn', {
    partyId: sup.id, srcId: po.id, date: '2026-12-02',
    items: [{ productId: p.id, qty: 2, price: 10, srcLine: 0 }],
  }, adminToken)).data;

  const bak = (await req('GET', '/api/backup', undefined, adminToken)).data;
  const srObj = bak.data.salesReturns.find(x => x.id === sRetLeg.id);
  const prObj = bak.data.purchaseReturns.find(x => x.id === pRetLeg.id);
  delete srObj.items[0].srcLine; srObj.items[0].qty = 6; srObj.items[0].price = 100;
  delete prObj.items[0].srcLine; prObj.items[0].qty = 6; prObj.items[0].price = 100;
  assert.equal((await req('POST', '/api/restore', bak, adminToken)).status, 200);

  const sPostLeg = await req('POST', `/api/orders/salesReturn/${sRetLeg.id}/post`, { note: '尝试过账' }, adminToken);
  assert.equal(sPostLeg.status, 409, `Legacy dropped-line salesReturn post must be 409, got ${sPostLeg.status}: ${sPostLeg.text}`);
  const pPostLeg = await req('POST', `/api/orders/purchaseReturn/${pRetLeg.id}/post`, { note: '尝试过账' }, adminToken);
  assert.equal(pPostLeg.status, 409, `Legacy dropped-line purchaseReturn post must be 409, got ${pPostLeg.status}: ${pPostLeg.text}`);

  const afterBak = (await req('GET', '/api/backup', undefined, adminToken)).data;
  assert.equal(afterBak.data.salesReturns.find(x => x.id === sRetLeg.id).status, '待入库');
  assert.equal(afterBak.data.purchaseReturns.find(x => x.id === pRetLeg.id).status, '待出库');

  // 既有歧义待过账退货单未作废前，新建同商品退货必须保守阻断 409（Ext-P1-②）
  assert.equal((await req('POST', '/api/orders/salesReturn', {
    partyId: cust.id, srcId: sale.id, date: '2026-12-03',
    items: [{ productId: p.id, qty: 1, price: 10, srcLine: '0' }],
  }, adminToken)).status, 409);
  assert.equal((await req('POST', '/api/orders/purchaseReturn', {
    partyId: sup.id, srcId: po.id, date: '2026-12-03',
    items: [{ productId: p.id, qty: 1, price: 100, srcLine: 1 }],
  }, adminToken)).status, 409);

  // 人工作废历史歧义待过账单后，明确原行的合法退货（销售 0 退 1、采购 1 退 1）恢复 200
  assert.equal((await req('POST', `/api/orders/salesReturn/${sRetLeg.id}/cancel`, { note: '作废旧歧义单' }, adminToken)).status, 200);
  assert.equal((await req('POST', `/api/orders/purchaseReturn/${pRetLeg.id}/cancel`, { note: '作废旧歧义单' }, adminToken)).status, 200);

  const sOk = await req('POST', '/api/orders/salesReturn', {
    partyId: cust.id, srcId: sale.id, date: '2026-12-03',
    items: [{ productId: p.id, qty: 1, price: 10, srcLine: '0' }],
  }, adminToken);
  assert.equal(sOk.status, 200, sOk.text);
  assert.equal((await req('POST', `/api/orders/salesReturn/${sOk.data.id}/post`, { note: '正常' }, adminToken)).status, 200);

  const pOk = await req('POST', '/api/orders/purchaseReturn', {
    partyId: sup.id, srcId: po.id, date: '2026-12-03',
    items: [{ productId: p.id, qty: 1, price: 100, srcLine: 1 }],
  }, adminToken);
  assert.equal(pOk.status, 200, pOk.text);
  assert.equal((await req('POST', `/api/orders/purchaseReturn/${pOk.data.id}/post`, { note: '正常' }, adminToken)).status, 200);

  // 单行原单省略 srcLine 仍可正常创建并过账
  const saleSgl = (await req('POST', '/api/orders/sales', {
    partyId: cust.id, date: '2026-12-01',
    items: [{ productId: pSingle.id, qty: 3, price: 10 }],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/sales/${saleSgl.id}/ship`, {}, adminToken)).status, 200);
  const sRetSgl = await req('POST', '/api/orders/salesReturn', {
    partyId: cust.id, srcId: saleSgl.id, date: '2026-12-02',
    items: [{ productId: pSingle.id, qty: 1, price: 10 }],
  }, adminToken);
  assert.equal(sRetSgl.status, 200, sRetSgl.text);
  assert.equal((await req('POST', `/api/orders/salesReturn/${sRetSgl.data.id}/post`, { note: '单行' }, adminToken)).status, 200);
});

test('P1-③ 导入预览权限边界：不泄露全局库存 + 非授权停用仓鉴权先于名称与状态', async t => {
  const { req, login, adminToken } = await startServer(t);
  const whA = (await req('POST', '/api/warehouses', { name: 'A仓', code: 'WHA' }, adminToken)).data;
  const whB = (await req('POST', '/api/warehouses', { name: 'B仓', code: 'WHB' }, adminToken)).data;
  const whArch = (await req('POST', '/api/warehouses', { name: '机密停用内仓', code: 'ARCH_SEC' }, adminToken)).data;
  assert.equal((await req('PUT', `/api/warehouses/${whArch.id}`, { name: '机密停用内仓', code: 'ARCH_SEC', archived: true }, adminToken)).status, 200);

  // 创建商品，期初 1000 在 A 仓（B 仓为 0）
  const prod = (await req('POST', '/api/products', { sku: 'P13-STK', name: '跨仓品', unit: '个', cost: 10, price: 20, stock: 0 }, adminToken)).data;
  assert.equal((await req('POST', '/api/stockdocs', {
    dir: 'in', type: '期初入库', date: '2026-12-01', wh: whA.id,
    items: [{ productId: prod.id, qty: 1000, unit: '个', price: 10 }],
  }, adminToken)).status, 200);

  const roleB = (await req('POST', '/api/roles', {
    name: 'B店员', perms: ['prod.view', 'prod.edit', 'inv.view', 'inv.in'],
  }, adminToken)).data;
  await req('PUT', '/api/settings/store-scopes', { roles: { [roleB.id]: [whB.id] } }, adminToken);
  await req('POST', '/api/users', { username: 'u_b_p13', name: 'B店员', password: 'Password123!', roleId: roleB.id }, adminToken);
  const tokB = await login('u_b_p13', 'Password123!');

  // 1) 预览库存不得泄露全局 1000
  const prev0 = await req('POST', '/api/products/import/preview', {
    wh: whB.id, rows: [{ sku: 'P13-STK', name: '跨仓品', stock: 0 }],
  }, tokB);
  assert.equal(prev0.status, 200, prev0.text);
  assert.ok(!prev0.text.includes('1000'), `Preview leaked global stock 1000: ${prev0.text}`);

  const prev5 = await req('POST', '/api/products/import/preview', {
    wh: whB.id, rows: [{ sku: 'P13-STK', name: '跨仓品', stock: 5 }],
  }, tokB);
  assert.equal(prev5.status, 200, prev5.text);
  assert.ok(!prev5.text.includes('1000'), `Preview leaked global stock 1000: ${prev5.text}`);
  assert.ok(prev5.data.rows[0].notes.some(n => n.includes('当前 0')), `Expected scoped stock note '当前 0', got ${JSON.stringify(prev5.data.rows[0])}`);

  // 2) 非授权停用仓：鉴权先于名称/状态返回（顶层 + 行级）
  for (const whRef of [whArch.id, 'ARCH_SEC']) {
    const pvRow = await req('POST', '/api/products/import/preview', {
      wh: whB.id, rows: [{ sku: 'SEC-1', name: '测品', unit: '个', stock: 1, wh: whRef }],
    }, tokB);
    assert.equal(pvRow.status, 200);
    assert.equal(pvRow.data.summary.error, 1);
    assert.ok(!pvRow.text.includes('机密停用内仓'), `Leaked secret warehouse name: ${pvRow.text}`);
    assert.ok(!pvRow.text.includes('已停用'), `Leaked archived status: ${pvRow.text}`);

    const cmRow = await req('POST', '/api/products/import', {
      wh: whB.id, rows: [{ sku: 'SEC-1', name: '测品', unit: '个', stock: 1, wh: whRef }],
    }, tokB);
    assert.equal(cmRow.status, 403, `Expected 403 for unauthorized archived wh, got ${cmRow.status}: ${cmRow.text}`);
    assert.ok(!cmRow.text.includes('机密停用内仓'), `Commit leaked name: ${cmRow.text}`);
    assert.ok(!cmRow.text.includes('已停用'), `Commit leaked archived status: ${cmRow.text}`);

    const pvTop = await req('POST', '/api/products/import/preview', {
      wh: whRef, rows: [{ sku: 'SEC-2', name: '测品2', unit: '个', stock: 1, wh: whB.id }],
    }, tokB);
    assert.equal(pvTop.data.defaultWhStatus, 403);
    assert.ok(!pvTop.text.includes('机密停用内仓'), `Top-level preview leaked name: ${pvTop.text}`);
    assert.ok(!pvTop.text.includes('已停用'), `Top-level preview leaked archived status: ${pvTop.text}`);
  }

  // 管理员仍可看到停用仓真实报错
  const pvAdm = await req('POST', '/api/products/import/preview', {
    wh: whArch.id, rows: [{ sku: 'ADM-1', name: '测品', unit: '个', stock: 1 }],
  }, adminToken);
  assert.equal(pvAdm.data.defaultWhStatus, 400);
  assert.ok(pvAdm.data.defaultWhError.includes('已停用'));
});

test('P2-① 拆单实时核销预览不误报超额 + 真超额仍拦', async t => {
  const { req, adminToken, approvePr } = await startServer(t);
  const sup = (await req('POST', '/api/suppliers', { name: '供-P2-1' }, adminToken)).data;
  const p = (await req('POST', '/api/products', { sku: 'P21-SKU', name: '拆单品', unit: '个', cost: 10, price: 20, stock: 0 }, adminToken)).data;

  const pr = await approvePr((await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: '拆单', date: '2026-12-01', planMonth: '2026-12',
    items: [{ productId: p.id, qty: 10, unit: '个', estimatedPrice: 10 }],
  }, adminToken)).data);

  const po1 = (await req('POST', '/api/purchase-requests/convert', {
    idempotencyKey: crypto.randomUUID(), supplierId: sup.id,
    sources: [{ requestId: pr.id, lineId: pr.items[0].lineId, version: pr.version, qty: 4 }],
  }, adminToken)).data;
  const prV2 = (await req('GET', `/api/purchase-requests/${pr.id}`, undefined, adminToken)).data.version;
  const po2 = (await req('POST', '/api/purchase-requests/convert', {
    idempotencyKey: crypto.randomUUID(), supplierId: sup.id,
    sources: [{ requestId: pr.id, lineId: pr.items[0].lineId, version: prV2, qty: 6 }],
  }, adminToken)).data;

  // 合法拆单预览：PO1=4, PO2=6 均应 matched 无超额
  const mpOk = (await req('POST', '/api/purchase-plans/match-preview', {
    rows: [
      { productId: p.id, qty: 4, srcOrderId: po1.id, sourceLineId: po1.items[0].lineId },
      { productId: p.id, qty: 6, srcOrderId: po2.id, sourceLineId: po2.items[0].lineId },
    ],
  }, adminToken)).data.results;
  assert.equal(mpOk[0].status, 'matched', JSON.stringify(mpOk[0]));
  assert.equal(mpOk[0].overPoQuota, false);
  assert.equal(mpOk[0].overQty, 0);
  assert.equal(mpOk[1].status, 'matched', `Split PO2 MUST NOT false-positive over_quota: ${JSON.stringify(mpOk[1])}`);
  assert.equal(mpOk[1].overPoQuota, false);
  assert.equal(mpOk[1].overQty, 0);

  // 同 PO 真超额：PO1 仅转采 4，两行 3+3 -> 第二行超 2
  const mpSameOver = (await req('POST', '/api/purchase-plans/match-preview', {
    rows: [
      { productId: p.id, qty: 3, srcOrderId: po1.id, sourceLineId: po1.items[0].lineId },
      { productId: p.id, qty: 3, srcOrderId: po1.id, sourceLineId: po1.items[0].lineId },
    ],
  }, adminToken)).data.results;
  assert.equal(mpSameOver[0].status, 'matched');
  assert.equal(mpSameOver[1].status, 'over_quota');
  assert.equal(mpSameOver[1].overPoQuota, true);
  assert.equal(mpSameOver[1].overQty, 2);

  // 拆单超额：PO1=4, PO2=7 -> 第二行超 1
  const mpSplitOver = (await req('POST', '/api/purchase-plans/match-preview', {
    rows: [
      { productId: p.id, qty: 4, srcOrderId: po1.id, sourceLineId: po1.items[0].lineId },
      { productId: p.id, qty: 7, srcOrderId: po2.id, sourceLineId: po2.items[0].lineId },
    ],
  }, adminToken)).data.results;
  assert.equal(mpSplitOver[0].status, 'matched');
  assert.equal(mpSplitOver[1].status, 'over_quota');
  assert.equal(mpSplitOver[1].overQty, 1);
});

test('P2-② 默认目标仓歧义/不存在/无权时预览即报错并禁用确认（含前端 VM 校验）', async t => {
  const { req, login, adminToken } = await startServer(t);
  const whA = (await req('POST', '/api/warehouses', { name: 'A仓', code: 'WHA2' }, adminToken)).data;
  const whB = (await req('POST', '/api/warehouses', { name: 'B仓', code: 'CODEB' }, adminToken)).data;
  (await req('POST', '/api/warehouses', { name: 'CODEB', code: 'HID2' }, adminToken));

  const roleB = (await req('POST', '/api/roles', {
    name: 'B店员2', perms: ['prod.view', 'prod.edit', 'inv.view', 'inv.in'],
  }, adminToken)).data;
  await req('PUT', '/api/settings/store-scopes', { roles: { [roleB.id]: [whB.id] } }, adminToken);
  await req('POST', '/api/users', { username: 'u_b_p22', name: 'B2', password: 'Password123!', roleId: roleB.id }, adminToken);
  const tokB = await login('u_b_p22', 'Password123!');

  for (const [label, whVal, expStatus] of [
    ['ambiguous', 'CODEB', 400],
    ['missing', 'NO_SUCH_WH', 400],
    ['unauth', whA.id, 403],
  ]) {
    const payload = { wh: whVal, rows: [{ sku: 'OK-1', name: '正常行', unit: '个', stock: 1, wh: whB.id }] };
    const pv = await req('POST', '/api/products/import/preview', payload, tokB);
    assert.equal(pv.status, 200, pv.text);
    assert.ok(pv.data.defaultWhError, `${label}: expected defaultWhError`);
    assert.equal(pv.data.defaultWhStatus, expStatus, `${label}: expected defaultWhStatus=${expStatus}, got ${pv.data.defaultWhStatus}`);
    assert.equal(pv.data.canConfirm, false, `${label}: expected canConfirm=false, got ${JSON.stringify(pv.data)}`);
    assert.ok(pv.data.summary.error >= 1, `${label}: expected summary.error >= 1, got ${JSON.stringify(pv.data.summary)}`);

    const cm = await req('POST', '/api/products/import', payload, tokB);
    assert.equal(cm.status, expStatus, `${label}: commit expected ${expStatus}, got ${cm.status}`);
  }

  // 前端 VM 验证：即使行级错误 0，只要 defaultWhError 非空或 canConfirm===false，#imGo 必须禁用并展示 defaultWhError
  const html = fs.readFileSync(INDEX_HTML, 'utf8');
  const m = html.match(/async function importPreview\([\s\S]*?\n\}/);
  assert.ok(m, 'importPreview not found in index.html');
  let modalHtml = '';
  const sandbox = {
    api: async () => ({
      defaultWhError: '目标仓库「NO_SUCH_WH」不存在',
      defaultWhStatus: 400,
      defaultWhName: '',
      canConfirm: false,
      rows: [{ rowNo: 2, sku: 'OK-1', name: '正常行', status: '新增', whId: whB.id, whName: 'B仓', whShared: false, errors: [], notes: [] }],
      summary: { total: 1, created: 1, updated: 0, skipped: 0, rowError: 0, defaultWhError: 1, error: 1 },
    }),
    canCost: () => true,
    canSalePrice: () => true,
    modalHead: s => s,
    esc: s => String(s ?? ''),
    badge: s => `[${s}]`,
    openModal: h => { modalHtml = h; },
    toast: msg => { throw new Error('Unexpected toast: ' + msg); },
    $: () => ({ innerHTML: '', checked: false, disabled: false, onclick: null, onchange: null }),
  };
  vm.createContext(sandbox);
  vm.runInContext(m[0], sandbox);
  await sandbox.importPreview([{ _row: 2, sku: 'OK-1', name: '正常行', stock: 1, wh: whB.id }], true, 't.xlsx', false, 'NO_SUCH_WH');
  assert.ok(modalHtml.includes('id="imGo" disabled'), `Expected #imGo disabled when defaultWhError set: ${modalHtml}`);
  assert.ok(modalHtml.includes('NO_SUCH_WH'), 'Expected defaultWhError text in modal');
});

test('P2-③ 历史 32a 幂等指纹升级兼容（同键同内容 200，同键异内容 409，销售与采购双路径）', async t => {
  const { req, adminToken } = await startServer(t);
  const cust = (await req('POST', '/api/customers', { name: '客-P2-3' }, adminToken)).data;
  const sup = (await req('POST', '/api/suppliers', { name: '供-P2-3' }, adminToken)).data;
  const p = (await req('POST', '/api/products', { sku: 'P23-SKU', name: '幂等品', unit: '个', cost: 5, price: 20, stock: 50 }, adminToken)).data;

  const sale = (await req('POST', '/api/orders/sales', {
    partyId: cust.id, date: '2026-12-01', items: [{ productId: p.id, qty: 5, price: 20 }],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/sales/${sale.id}/ship`, {}, adminToken)).status, 200);

  const po = (await req('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-01', items: [{ productId: p.id, qty: 5, price: 10 }],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/purchase/${po.id}/inbound`, {}, adminToken)).status, 200);

  const v1Hash = b => crypto.createHash('sha256').update(JSON.stringify({
    partyId: b.partyId, srcId: b.srcId, date: b.date,
    items: b.items.map(x => [x.productId, Number(x.qty), x.unit, Number(x.price), x.srcLine ?? null]),
  })).digest('hex');

  for (const [kind, col, partyId, srcId, price] of [
    ['salesReturn', 'salesReturns', cust.id, sale.id, 20],
    ['purchaseReturn', 'purchaseReturns', sup.id, po.id, 10],
  ]) {
    const key = crypto.randomUUID();
    const body = {
      partyId, srcId, date: '2026-12-02', idempotencyKey: key, remark: '原备注',
      items: [{ productId: p.id, qty: 2, unit: '个', price, srcLine: 0, lineDiscount: 1, reasonId: 'rr0' }],
    };
    const r1 = await req('POST', `/api/orders/${kind}`, body, adminToken);
    assert.equal(r1.status, 200, r1.text);
    assert.equal(r1.data.idempotencyFingerprintVersion, 2, `${kind}: new order must store fingerprint version 2`);

    // 降级为真 32a 旧版 v1 指纹形态（无 version 字段）
    const bak = (await req('GET', '/api/backup', undefined, adminToken)).data;
    const rec = bak.data[col].find(x => x.id === r1.data.id);
    rec.idempotencyFingerprint = v1Hash(body);
    delete rec.idempotencyFingerprintVersion;
    assert.equal((await req('POST', '/api/restore', bak, adminToken)).status, 200);

    // 升级后同键同内容重试 -> 必须 200 返回原单
    const rRetry = await req('POST', `/api/orders/${kind}`, body, adminToken);
    assert.equal(rRetry.status, 200, `${kind}: legacy v1 same-body retry must return 200, got ${rRetry.status}: ${rRetry.text}`);
    assert.equal(rRetry.data.id, r1.data.id);

    // 同键异内容（改原因/行折扣/备注/数量） -> 必须 409
    assert.equal((await req('POST', `/api/orders/${kind}`, { ...body, items: [{ ...body.items[0], reasonId: 'rr1' }] }, adminToken)).status, 409);
    assert.equal((await req('POST', `/api/orders/${kind}`, { ...body, items: [{ ...body.items[0], lineDiscount: 2 }] }, adminToken)).status, 409);
    assert.equal((await req('POST', `/api/orders/${kind}`, { ...body, remark: '改备注' }, adminToken)).status, 409);
    assert.equal((await req('POST', `/api/orders/${kind}`, { ...body, items: [{ ...body.items[0], qty: 3 }] }, adminToken)).status, 409);
  }
});
