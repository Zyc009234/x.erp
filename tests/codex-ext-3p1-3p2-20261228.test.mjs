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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-ext-3p1-'));
  const port = 46100 + Math.floor(Math.random() * 600);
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
    username: 'appr_ext', name: '审批员', password: 'Password123!', roleId: apprRole.id,
  }, adminToken);
  const apprToken = await login('appr_ext', 'Password123!');

  const approvePr = async (pr) => {
    const sub = await req('POST', `/api/purchase-requests/${pr.id}/actions/submit`, {
      idempotencyKey: crypto.randomUUID(), version: pr.version,
      steps: [{ name: '审批', mode: 'all', approvers: ['appr_ext'] }],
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

test('Ext-P1-① 合法补录业务日期不误纠正正确历史 + 时序不确定仅警告不自动改写 + 原错归属仍可纠正', async t => {
  const { req, adminToken, approvePr } = await startServer(t);
  const sup = (await req('POST', '/api/suppliers', { name: '供-EXT1' }, adminToken)).data;
  const p = (await req('POST', '/api/products', { sku: 'EXT1-SKU', name: '钢卷', unit: '个', cost: 10, price: 20, stock: 0 }, adminToken)).data;

  // Scenario A: 合法倒填业务日期（Codex 反例）
  // 8月计划 qty=10 -> PO1 qty=6 -> 收6(业务日期 08-02) -> 退2 -> 直接入库6(合法补录业务日期 08-01) -> 关闭计划
  const pr = await approvePr((await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: 'EXT1', date: '2026-08-01', planMonth: '2026-08',
    items: [{ productId: p.id, qty: 10, unit: '个', estimatedPrice: 10 }],
  }, adminToken)).data);
  const po1 = (await req('POST', '/api/purchase-requests/convert', {
    idempotencyKey: crypto.randomUUID(), supplierId: sup.id,
    sources: [{ requestId: pr.id, lineId: pr.items[0].lineId, version: pr.version, qty: 6 }],
  }, adminToken)).data;

  const recv1 = await req('POST', `/api/orders/purchase/${po1.id}/receive`, {
    date: '2026-08-02', items: [{ lineId: po1.items[0].lineId, productId: p.id, qty: 6 }],
  }, adminToken);
  assert.equal(recv1.status, 200, recv1.text);

  const ret1 = (await req('POST', '/api/orders/purchaseReturn', {
    partyId: sup.id, srcId: po1.id, date: '2026-08-03',
    items: [{ productId: p.id, qty: 2, unit: '个', price: 10, srcLine: 0 }],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/purchaseReturn/${ret1.id}/post`, { note: '退2' }, adminToken)).status, 200);

  // 直接按计划单号入库 6，但补录业务日期早于 recv1（2026-08-01）
  const docBack = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', date: '2026-08-01', wh: 'w1', party: sup.name, planNo: pr.no,
    items: [{ productId: p.id, qty: 6, unit: '个', price: 10 }],
  }, adminToken);
  assert.equal(docBack.status, 200, docBack.text);

  const prV = (await req('GET', `/api/purchase-requests/${pr.id}`, undefined, adminToken)).data.version;
  assert.equal((await req('POST', `/api/purchase-requests/${pr.id}/actions/close`, {
    idempotencyKey: crypto.randomUUID(), version: prV, reason: '关闭',
  }, adminToken)).status, 200);

  const dryA = (await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: true }, adminToken)).data;
  assert.equal(dryA.candidateCount, 0, `Backdated valid history must have 0 candidates, got ${JSON.stringify(dryA)}`);
  assert.equal(dryA.correctionCount, 0, `Backdated valid history must have 0 corrections, got ${JSON.stringify(dryA)}`);
  assert.equal(dryA.warningCount, 0, `Backdated valid history must have 0 warnings, got ${JSON.stringify(dryA)}`);

  const runA = (await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: false }, adminToken)).data;
  assert.equal(runA.correctedCount, 0);
  assert.equal(runA.createdCount, 0);

  const bakAfterA = (await req('GET', '/api/backup', undefined, adminToken)).data;
  assert.equal(bakAfterA.data.planReceiptLinks.find(l => l.stockDocId === recv1.data.doc.id).qty, 6);
  assert.equal(bakAfterA.data.planReceiptLinks.find(l => l.stockDocId === recv1.data.doc.id).overQty, 0);
  assert.equal(bakAfterA.data.planReceiptLinks.find(l => l.qty < 0).qty, -2);
  assert.equal(bakAfterA.data.planReceiptLinks.find(l => l.qty < 0).overQty, 0);
  assert.equal(bakAfterA.data.planReceiptLinks.find(l => l.stockDocId === docBack.data.id).qty, 6);

  // Scenario B: 时序不确定（剥离 postingSeq 与 ISO 时间戳，仅剩冲突业务日期）-> 不自动改数，仅发 uncertain_order 警告
  const bakUnc = JSON.parse(JSON.stringify(bakAfterA));
  for (const l of bakUnc.data.stockLogs) delete l.postingSeq;
  for (const d of bakUnc.data.stockDocs) {
    delete d.postingSeq;
    d.createdAt = String(d.date || '2026-08-01').slice(0, 10);
    delete d.approvedAt;
  }
  for (const l of bakUnc.data.planReceiptLinks) {
    l.createdAt = String(l.stockDocDate || '2026-08-01').slice(0, 10);
  }
  assert.equal((await req('POST', '/api/restore', bakUnc, adminToken)).status, 200);

  const dryB = (await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: true }, adminToken)).data;
  assert.equal(dryB.correctionCount, 0, `Uncertain order must NOT auto-correct: ${JSON.stringify(dryB)}`);
  assert.ok(dryB.warnings.some(w => w.type === 'uncertain_order'), `Expected uncertain_order warning, got ${JSON.stringify(dryB.warnings)}`);
  const runB = (await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: false }, adminToken)).data;
  assert.equal(runB.correctedCount, 0);
  const bakAfterB = (await req('GET', '/api/backup', undefined, adminToken)).data;
  assert.equal(bakAfterB.data.planReceiptLinks.find(l => l.stockDocId === recv1.data.doc.id).qty, 6);

  // Scenario C: 恢复可靠 postingSeq 后，真正错归属/错误数量仍能被纠正
  const bakBad = JSON.parse(JSON.stringify(bakAfterA));
  const target = bakBad.data.planReceiptLinks.find(l => l.stockDocId === recv1.data.doc.id);
  target.qty = 4; target.overQty = 2;
  assert.equal((await req('POST', '/api/restore', bakBad, adminToken)).status, 200);
  const runC = (await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: false }, adminToken)).data;
  assert.ok(runC.correctedCount > 0, `Genuine wrong link with reliable postingSeq must be corrected: ${JSON.stringify(runC)}`);
  const bakAfterC = (await req('GET', '/api/backup', undefined, adminToken)).data;
  assert.equal(bakAfterC.data.planReceiptLinks.find(l => l.stockDocId === recv1.data.doc.id).qty, 6);
  assert.equal(bakAfterC.data.planReceiptLinks.find(l => l.stockDocId === recv1.data.doc.id).overQty, 0);
});

test('Ext-P1-② 历史已过账歧义退货保守阻断后续同商品退货 + 唯一可证明 sourceLineId 正常计入（销售与采购双路径）', async t => {
  const { req, adminToken } = await startServer(t);
  const cust = (await req('POST', '/api/customers', { name: '客-EXT2' }, adminToken)).data;
  const sup = (await req('POST', '/api/suppliers', { name: '供-EXT2' }, adminToken)).data;
  const p = (await req('POST', '/api/products', { sku: 'EXT2-SKU', name: '双价品', unit: '个', cost: 10, price: 10, stock: 50 }, adminToken)).data;

  // 销售与采购各建一张同商品两行原单：4@10 + 6@100 = ¥640
  const sale = (await req('POST', '/api/orders/sales', {
    partyId: cust.id, date: '2026-12-01',
    items: [{ productId: p.id, qty: 4, price: 10 }, { productId: p.id, qty: 6, price: 100 }],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/sales/${sale.id}/ship`, {}, adminToken)).status, 200);

  const po = (await req('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-01',
    items: [{ productId: p.id, qty: 4, price: 10 }, { productId: p.id, qty: 6, price: 100 }],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/purchase/${po.id}/inbound`, {}, adminToken)).status, 200);

  // 先正常退并过账第二行 6@100
  const sRet1 = (await req('POST', '/api/orders/salesReturn', {
    partyId: cust.id, srcId: sale.id, date: '2026-12-02',
    items: [{ productId: p.id, qty: 6, price: 100, srcLine: 1 }],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/salesReturn/${sRet1.id}/post`, { note: '旧退6' }, adminToken)).status, 200);

  const pRet1 = (await req('POST', '/api/orders/purchaseReturn', {
    partyId: sup.id, srcId: po.id, date: '2026-12-02',
    items: [{ productId: p.id, qty: 6, price: 100, srcLine: 1 }],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/purchaseReturn/${pRet1.id}/post`, { note: '旧退6' }, adminToken)).status, 200);

  // 模拟真 32a 已过账歧义历史退货：移除 srcLine 与 sourceLineId（关联退货出/入库单也剥离）
  const bakAmb = (await req('GET', '/api/backup', undefined, adminToken)).data;
  for (const [col, rid] of [['salesReturns', sRet1.id], ['purchaseReturns', pRet1.id]]) {
    const r = bakAmb.data[col].find(x => x.id === rid);
    delete r.items[0].srcLine;
    delete r.items[0].sourceLineId;
    const sd = bakAmb.data.stockDocs.find(d => d.srcOrderId === rid);
    if (sd) sd.items.forEach(it => delete it.sourceLineId);
  }
  assert.equal((await req('POST', '/api/restore', bakAmb, adminToken)).status, 200);

  const snapBefore = (await req('GET', '/api/backup', undefined, adminToken)).data.data;
  const stockBefore = snapBefore.products.find(x => x.id === p.id).stock;

  // 后续同商品退货（无论指定 srcLine:1 退4 或 srcLine:0 退2）必须 409 保守阻断！
  for (const [kind, partyId, srcId] of [['salesReturn', cust.id, sale.id], ['purchaseReturn', sup.id, po.id]]) {
    const rLine1 = await req('POST', `/api/orders/${kind}`, {
      partyId, srcId, date: '2026-12-03',
      items: [{ productId: p.id, qty: 4, price: 100, srcLine: 1 }],
    }, adminToken);
    assert.equal(rLine1.status, 409, `${kind} line 1 after ambiguous posted return must be 409, got ${rLine1.status}: ${rLine1.text}`);
    const rLine0 = await req('POST', `/api/orders/${kind}`, {
      partyId, srcId, date: '2026-12-03',
      items: [{ productId: p.id, qty: 2, price: 10, srcLine: 0 }],
    }, adminToken);
    assert.equal(rLine0.status, 409, `${kind} line 0 after ambiguous posted return must be 409, got ${rLine0.status}: ${rLine0.text}`);
  }

  const snapAfter = (await req('GET', '/api/backup', undefined, adminToken)).data.data;
  assert.equal(snapAfter.products.find(x => x.id === p.id).stock, stockBefore, 'Stock must not change when blocked');
  assert.equal(snapAfter.salesReturns.length, 1);
  assert.equal(snapAfter.purchaseReturns.length, 1);

  // 唯一可证明 sourceLineId 时自动计入行额度：Line 1 已满不可退，Line 0 可正常退 2
  const bakProv = JSON.parse(JSON.stringify(bakAmb));
  bakProv.data.salesReturns.find(x => x.id === sRet1.id).items[0].sourceLineId = sale.items[1].lineId;
  bakProv.data.purchaseReturns.find(x => x.id === pRet1.id).items[0].sourceLineId = po.items[1].lineId;
  assert.equal((await req('POST', '/api/restore', bakProv, adminToken)).status, 200);

  assert.equal((await req('POST', '/api/orders/salesReturn', {
    partyId: cust.id, srcId: sale.id, date: '2026-12-03',
    items: [{ productId: p.id, qty: 1, price: 100, srcLine: 1 }],
  }, adminToken)).status, 400);
  const sOk = await req('POST', '/api/orders/salesReturn', {
    partyId: cust.id, srcId: sale.id, date: '2026-12-03',
    items: [{ productId: p.id, qty: 2, price: 10, srcLine: 0 }],
  }, adminToken);
  assert.equal(sOk.status, 200, sOk.text);
  assert.equal((await req('POST', `/api/orders/salesReturn/${sOk.data.id}/post`, { note: '正常退0' }, adminToken)).status, 200);
});

test('Ext-P1-③ 导入预览/小数保护/成本保护提示全链路脱敏（隐式主仓/跨仓小数/中性成本提示）', async t => {
  const { req, login, adminToken } = await startServer(t);
  assert.equal((await req('PUT', '/api/warehouses/w1', { name: '总部机密主仓', code: 'HQ' }, adminToken)).status, 200);
  const whA = (await req('POST', '/api/warehouses', { name: 'A店机密分仓', code: 'WHA' }, adminToken)).data;
  const whB = (await req('POST', '/api/warehouses', { name: 'B店分仓', code: 'WHB' }, adminToken)).data;

  const roleB = (await req('POST', '/api/roles', {
    name: 'B店成本员', perms: ['prod.view', 'prod.edit', 'inv.view', 'inv.in', 'inv.cost'],
  }, adminToken)).data;
  await req('PUT', '/api/settings/store-scopes', { roles: { [roleB.id]: [whB.id] } }, adminToken);
  await req('POST', '/api/users', { username: 'u_b_ext3', name: 'B员', password: 'Password123!', roleId: roleB.id }, adminToken);
  const tokB = await login('u_b_ext3', 'Password123!');

  // Case A: 隐式默认仓 w1 未授权 -> 纯建档允许且不泄露真实名称/ID；填库存仍拒且不泄露真实名称/ID
  const pvPure = await req('POST', '/api/products/import/preview', {
    rows: [{ sku: 'PURE-1', name: '纯建档', unit: '个', stock: 0 }],
  }, tokB);
  assert.equal(pvPure.status, 200, pvPure.text);
  assert.equal(pvPure.data.canConfirm, true);
  assert.ok(!pvPure.text.includes('总部机密主仓'), `Leaked implicit w1 name: ${pvPure.text}`);
  assert.ok(!pvPure.text.includes('"w1"'), `Leaked implicit w1 id: ${pvPure.text}`);

  const pvStk = await req('POST', '/api/products/import/preview', {
    rows: [{ sku: 'STK-1', name: '带库存', unit: '个', stock: 1 }],
  }, tokB);
  assert.equal(pvStk.status, 200, pvStk.text);
  assert.equal(pvStk.data.summary.error, 1);
  assert.equal(pvStk.data.canConfirm, false);
  assert.ok(!pvStk.text.includes('总部机密主仓'), `Error preview leaked w1 name: ${pvStk.text}`);
  assert.ok(!pvStk.text.includes('"w1"'), `Error preview leaked w1 id: ${pvStk.text}`);

  // Case B: 小数开关跨未授权仓保护 -> 仍然 409 阻断，但不泄露不可见仓名
  const decP = (await req('POST', '/api/products', { sku: 'DEC-P', name: '跨仓小数品', unit: 'kg', dec: true, cost: 10, price: 20, stock: 0 }, adminToken)).data;
  assert.equal((await req('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', date: '2026-12-01', wh: whA.id, items: [{ productId: decP.id, qty: 0.5, unit: 'kg', price: 10 }] }, adminToken)).status, 200);
  assert.equal((await req('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', date: '2026-12-01', wh: 'w1', items: [{ productId: decP.id, qty: 0.5, unit: 'kg', price: 10 }] }, adminToken)).status, 200);

  const editB = await req('PUT', `/api/products/${decP.id}`, { dec: false }, tokB);
  assert.equal(editB.status, 409);
  assert.ok(!editB.text.includes('A店机密分仓') && !editB.text.includes('总部机密主仓'), `Edit leaked wh name: ${editB.text}`);

  const pvDec = await req('POST', '/api/products/import/preview', {
    wh: whB.id, rows: [{ sku: 'DEC-P', name: '跨仓小数品', dec: '否' }],
  }, tokB);
  assert.equal(pvDec.data.summary.error, 1);
  assert.ok(!pvDec.text.includes('A店机密分仓') && !pvDec.text.includes('总部机密主仓'), `Preview leaked wh name: ${pvDec.text}`);

  const editAdm = await req('PUT', `/api/products/${decP.id}`, { dec: false }, adminToken);
  assert.equal(editAdm.status, 409);
  assert.ok(editAdm.text.includes('A店机密分仓') || editAdm.text.includes('总部机密主仓'), `Admin should still see wh name: ${editAdm.text}`);

  // Case C: 中性成本保护提示（不可通过文案区分“他仓有库存”与“全局库存为 0”）
  (await req('POST', '/api/products', { sku: 'COST-ZERO', name: '全零品', unit: '个', cost: 10, price: 20, stock: 0 }, adminToken));
  const cOther = (await req('POST', '/api/products', { sku: 'COST-OTHER', name: '他仓有货', unit: '个', cost: 10, price: 20, stock: 0 }, adminToken)).data;
  assert.equal((await req('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', date: '2026-12-01', wh: whA.id, items: [{ productId: cOther.id, qty: 100, unit: '个', price: 10 }] }, adminToken)).status, 200);

  const pvCost = await req('POST', '/api/products/import/preview', {
    wh: whB.id,
    rows: [
      { sku: 'COST-ZERO', name: '全零品', cost: 15 },
      { sku: 'COST-OTHER', name: '他仓有货', cost: 15 },
    ],
  }, tokB);
  assert.equal(pvCost.status, 200, pvCost.text);
  assert.deepEqual(
    pvCost.data.rows[0].notes,
    pvCost.data.rows[1].notes,
    `Cost hint must be identical/neutral for scoped 0 stock: ${JSON.stringify(pvCost.data.rows)}`
  );

  // 实际提交仍保留全局成本保护：COST-OTHER 成本保持 10，COST-ZERO 更新为 15
  assert.equal((await req('POST', '/api/products/import', {
    wh: whB.id,
    rows: [
      { sku: 'COST-ZERO', name: '全零品', cost: 15 },
      { sku: 'COST-OTHER', name: '他仓有货', cost: 15 },
    ],
  }, tokB)).status, 200);
  const allProds = (await req('GET', '/api/backup', undefined, adminToken)).data.data.products;
  assert.equal(allProds.find(x => x.sku === 'COST-ZERO').cost, 15);
  assert.equal(allProds.find(x => x.sku === 'COST-OTHER').cost, 10);
});

test('Ext-P2-① 采购单已入库/早结案后退货，match-preview 与 receivePurchaseOrder 一致拦截 409', async t => {
  const { req, adminToken, approvePr } = await startServer(t);
  const sup = (await req('POST', '/api/suppliers', { name: '供-P21' }, adminToken)).data;
  const p = (await req('POST', '/api/products', { sku: 'P21X-SKU', name: '结单品', unit: '个', cost: 10, price: 20, stock: 0 }, adminToken)).data;

  const pr = await approvePr((await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: 'P21X', date: '2026-12-01', planMonth: '2026-12',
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

  // PO1 全部入库完成后退 2
  assert.equal((await req('POST', `/api/orders/purchase/${po1.id}/receive`, {
    date: '2026-12-02', items: [{ lineId: po1.items[0].lineId, productId: p.id, qty: 4 }],
  }, adminToken)).status, 200);
  const ret = (await req('POST', '/api/orders/purchaseReturn', {
    partyId: sup.id, srcId: po1.id, date: '2026-12-03',
    items: [{ productId: p.id, qty: 2, unit: '个', price: 10, srcLine: 0 }],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/purchaseReturn/${ret.id}/post`, { note: '退2' }, adminToken)).status, 200);

  // 预览与实际收货均须拦截 409
  const mp1 = (await req('POST', '/api/purchase-plans/match-preview', {
    rows: [{ productId: p.id, qty: 2, srcOrderId: po1.id, sourceLineId: po1.items[0].lineId }],
  }, adminToken)).data.results[0];
  assert.equal(mp1.status, 'blocked', `Completed PO preview must be blocked, got ${JSON.stringify(mp1)}`);
  assert.equal(mp1.blocked, true);
  assert.equal(mp1.blockStatus, 409);
  assert.equal(mp1.allocations.length, 0);

  assert.equal((await req('POST', `/api/orders/purchase/${po1.id}/receive`, {
    date: '2026-12-04', items: [{ lineId: po1.items[0].lineId, productId: p.id, qty: 2 }],
  }, adminToken)).status, 409);

  // PO2 未完成仍可正常匹配收货
  const mp2 = (await req('POST', '/api/purchase-plans/match-preview', {
    rows: [{ productId: p.id, qty: 6, srcOrderId: po2.id, sourceLineId: po2.items[0].lineId }],
  }, adminToken)).data.results[0];
  assert.equal(mp2.status, 'matched');
});

test('Ext-P2-② 历史 32a 幂等归一化（税价行折扣归一）不误报 409 + 同键改 storeId/handler 必须 409', async t => {
  const { req, adminToken } = await startServer(t);
  const wh2 = (await req('POST', '/api/warehouses', { name: '二店', code: 'W2' }, adminToken)).data;
  const cust = (await req('POST', '/api/customers', { name: '客-P22' }, adminToken)).data;
  const sup = (await req('POST', '/api/suppliers', { name: '供-P22' }, adminToken)).data;
  const p = (await req('POST', '/api/products', { sku: 'P22X-SKU', name: '含税品', unit: '个', cost: 10, price: 20, stock: 50 }, adminToken)).data;

  const sale = (await req('POST', '/api/orders/sales', {
    partyId: cust.id, date: '2026-12-01', storeId: 'w1', taxMode: 'inclusive',
    items: [{ productId: p.id, qty: 10, price: 20, taxRate: 13 }],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/sales/${sale.id}/ship`, {}, adminToken)).status, 200);

  const po = (await req('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-01', storeId: 'w1', taxMode: 'inclusive',
    items: [{ productId: p.id, qty: 10, price: 20, taxRate: 13 }],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/purchase/${po.id}/inbound`, {}, adminToken)).status, 200);

  const v1Hash = b => crypto.createHash('sha256').update(JSON.stringify({
    partyId: b.partyId, srcId: b.srcId, date: b.date,
    items: b.items.map(x => [x.productId, Number(x.qty), x.unit, Number(x.price), x.srcLine ?? null]),
  })).digest('hex');

  for (const [kind, col, partyId, srcId] of [
    ['salesReturn', 'salesReturns', cust.id, sale.id],
    ['purchaseReturn', 'purchaseReturns', sup.id, po.id],
  ]) {
    const key = crypto.randomUUID();
    const body = {
      partyId, srcId, date: '2026-12-02', idempotencyKey: key, storeId: 'w1', handler: '张三',
      items: [{ productId: p.id, qty: 2, unit: '个', price: 20, srcLine: 0, lineDiscount: 1 }],
    };
    const r1 = await req('POST', `/api/orders/${kind}`, body, adminToken);
    assert.equal(r1.status, 200, r1.text);
    assert.equal(r1.data.items[0].lineDiscount, 0, 'Tax return normalizes lineDiscount to 0');

    // 降级为 32a v1 指纹
    const bak = (await req('GET', '/api/backup', undefined, adminToken)).data;
    const rec = bak.data[col].find(x => x.id === r1.data.id);
    rec.idempotencyFingerprint = v1Hash(body);
    delete rec.idempotencyFingerprintVersion;
    assert.equal((await req('POST', '/api/restore', bak, adminToken)).status, 200);

    // 同键同内容（含输入 lineDiscount: 1）升级重试 -> 必须 200 返回原单
    const rSame = await req('POST', `/api/orders/${kind}`, body, adminToken);
    assert.equal(rSame.status, 200, `${kind} normalized tax retry must be 200, got ${rSame.status}: ${rSame.text}`);
    assert.equal(rSame.data.id, r1.data.id);

    // 仅改 storeId 或 handler -> 必须 409
    assert.equal((await req('POST', `/api/orders/${kind}`, { ...body, storeId: wh2.id }, adminToken)).status, 409, `${kind}: storeId change must be 409`);
    assert.equal((await req('POST', `/api/orders/${kind}`, { ...body, handler: '李四' }, adminToken)).status, 409, `${kind}: handler change must be 409`);
  }
});

test('Ext-P2-③ 税价订单合法字符串来源行 "0" 正常建单与过账（销售与采购双路径），超额与非法仍 400', async t => {
  const { req, adminToken } = await startServer(t);
  const cust = (await req('POST', '/api/customers', { name: '客-P23' }, adminToken)).data;
  const sup = (await req('POST', '/api/suppliers', { name: '供-P23' }, adminToken)).data;
  const p = (await req('POST', '/api/products', { sku: 'P23X-SKU', name: '税价双行', unit: '个', cost: 10, price: 10, stock: 50 }, adminToken)).data;

  const sale = (await req('POST', '/api/orders/sales', {
    partyId: cust.id, date: '2026-12-01', taxMode: 'inclusive',
    items: [{ productId: p.id, qty: 4, price: 10, taxRate: 13 }, { productId: p.id, qty: 6, price: 100, taxRate: 13 }],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/sales/${sale.id}/ship`, {}, adminToken)).status, 200);

  const po = (await req('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-01', taxMode: 'inclusive',
    items: [{ productId: p.id, qty: 4, price: 10, taxRate: 13 }, { productId: p.id, qty: 6, price: 100, taxRate: 13 }],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/purchase/${po.id}/inbound`, {}, adminToken)).status, 200);

  for (const [kind, partyId, srcId] of [['salesReturn', cust.id, sale.id], ['purchaseReturn', sup.id, po.id]]) {
    const ok = await req('POST', `/api/orders/${kind}`, {
      partyId, srcId, date: '2026-12-02',
      items: [{ productId: p.id, qty: 2, price: 10, srcLine: '0' }],
    }, adminToken);
    assert.equal(ok.status, 200, `${kind} tax order srcLine="0" must be 200, got ${ok.status}: ${ok.text}`);
    assert.equal(ok.data.items[0].srcLine, 0);
    assert.equal((await req('POST', `/api/orders/${kind}/${ok.data.id}/post`, { note: '税价字符串行' }, adminToken)).status, 200);

    // 超额仍 400
    assert.equal((await req('POST', `/api/orders/${kind}`, {
      partyId, srcId, date: '2026-12-02',
      items: [{ productId: p.id, qty: 5, price: 10, srcLine: '0' }],
    }, adminToken)).status, 400);

    // 非法仍 400
    for (const bad of ['abc', '-1', '99']) {
      assert.equal((await req('POST', `/api/orders/${kind}`, {
        partyId, srcId, date: '2026-12-02',
        items: [{ productId: p.id, qty: 1, price: 10, srcLine: bad }],
      }, adminToken)).status, 400);
    }
  }
});
