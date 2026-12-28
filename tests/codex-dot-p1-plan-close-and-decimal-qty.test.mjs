import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.js');
const INDEX = path.join(ROOT, 'src', 'index.html');

async function startServer(t, extraEnv = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-p1-dot-'));
  const port = 41200 + Math.floor(Math.random() * 600);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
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
  await req('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'purchase', 'sales', 'parties', 'finance', 'hr', 'reports'],
    needOrderApprove: false,
  }, adminToken);

  const apprRole = (await req('POST', '/api/roles', { name: '请购审批', perms: ['purchase', 'purchase.request.approve', 'inv.view', 'inv.in', 'prod.view'] }, adminToken)).data;
  await req('POST', '/api/users', { username: 'appr_dot', name: '审批员', password: 'Password123!', roleId: apprRole.id }, adminToken);
  const apprToken = await login('appr_dot', 'Password123!');

  const approvePr = async (pr) => {
    const sub = await req('POST', `/api/purchase-requests/${pr.id}/actions/submit`, {
      idempotencyKey: crypto.randomUUID(), version: pr.version,
      steps: [{ name: '审批', mode: 'all', approvers: ['appr_dot'] }],
    }, adminToken);
    assert.equal(sub.status, 200, sub.text);
    const ok = await req('POST', `/api/purchase-requests/${pr.id}/actions/approve`, {
      idempotencyKey: crypto.randomUUID(), version: sub.data.version,
    }, apprToken);
    assert.equal(ok.status, 200, ok.text);
    return ok.data;
  };

  const approvePo = async (po) => {
    if (po && po.status === '待审核') {
      const r = await req('POST', `/api/orders/purchase/${po.id}/approve`, { note: 'ok' }, adminToken);
      assert.equal(r.status, 200, r.text);
      return r.data;
    }
    return po;
  };

  return { req, login, adminToken, apprToken, approvePr, approvePo, dir };
}

test('1B P1: 关闭余量后已关联采购单分批到货、退货、作废与防重复核销', async t => {
  const { req, adminToken, approvePr, approvePo } = await startServer(t);
  const sup = (await req('POST', '/api/suppliers', { name: '钢材供应商' }, adminToken)).data;
  const p = (await req('POST', '/api/products', { sku: 'DOT-PR-1', name: '轴承', unit: '个', cost: 10, price: 20, stock: 0 }, adminToken)).data;

  // 申请 10 -> 批准 -> 转采购 6 -> 关闭余量
  const prDraft = (await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: '车间备件', date: '2026-12-01', planMonth: '2026-12',
    items: [{ productId: p.id, qty: 10, unit: '个', estimatedPrice: 10 }],
  }, adminToken)).data;
  const pr = await approvePr(prDraft);

  const po = await approvePo((await req('POST', '/api/purchase-requests/convert', {
    idempotencyKey: crypto.randomUUID(), supplierId: sup.id,
    sources: [{ requestId: pr.id, lineId: pr.items[0].lineId, version: pr.version, qty: 6 }],
  }, adminToken)).data);
  assert.ok(po.id);

  // 关闭余量
  const closedPr = await req('POST', `/api/purchase-requests/${pr.id}/actions/close`, {
    idempotencyKey: crypto.randomUUID(), version: (await req('GET', `/api/purchase-requests/${pr.id}`, undefined, adminToken)).data.version,
    reason: '余量取消',
  }, adminToken);
  assert.equal(closedPr.status, 200, closedPr.text);
  assert.equal(closedPr.data.closed, true);

  // 关闭余量后仍阻止继续新转采购
  const badConv = await req('POST', '/api/purchase-requests/convert', {
    idempotencyKey: crypto.randomUUID(), supplierId: sup.id,
    sources: [{ requestId: pr.id, lineId: pr.items[0].lineId, version: closedPr.data.version, qty: 4 }],
  }, adminToken);
  assert.ok(badConv.status >= 400 && badConv.status < 500, `Closed PR must block new convert, got ${badConv.status}`);

  // 关闭余量后未关联自动匹配 preview 不应再匹配到已关闭申请
  const unlinkedPrev = await req('POST', '/api/purchase-plans/match-preview', {
    rows: [{ sku: 'DOT-PR-1', qty: 4 }],
  }, adminToken);
  assert.equal(unlinkedPrev.data.results[0].status, 'unplanned', 'Unlinked auto-match must still exclude closed PR');

  // 但已关联采购单的 match-preview 必须匹配到原申请行
  const poPrev = await req('POST', '/api/purchase-plans/match-preview', {
    rows: [{ sku: 'DOT-PR-1', qty: 6, srcOrderId: po.id }],
  }, adminToken);
  assert.equal(poPrev.data.results[0].status, 'matched');
  assert.equal(poPrev.data.results[0].matchMode, 'po_link');

  // 分两批收货：先收 4，再收 2（总 6）
  const r1 = await req('POST', `/api/orders/purchase/${po.id}/receive`, {
    date: '2026-12-05',
    items: [{ lineId: po.items[0].lineId, productId: p.id, qty: 4 }],
  }, adminToken);
  assert.equal(r1.status, 200, r1.text);
  let board = (await req('GET', '/api/reports/purchase-plan-board?year=2026&month=2026-12', undefined, adminToken)).data;
  assert.equal(board.kpis.totalArrivedQty, 4);
  assert.equal(board.kpis.totalPoArrivedQty, 4);
  assert.equal(board.kpis.poArrivalRate, round4(4 / 6));
  assert.equal(board.unplanned.lineCount, 0, 'Split receipt 1 must not be unplanned');

  const r2 = await req('POST', `/api/orders/purchase/${po.id}/receive`, {
    date: '2026-12-06',
    items: [{ lineId: po.items[0].lineId, productId: p.id, qty: 2 }],
  }, adminToken);
  assert.equal(r2.status, 200, r2.text);
  assert.equal(r2.data.arrival.qtyArrivalPct, 100);
  board = (await req('GET', '/api/reports/purchase-plan-board?year=2026&month=2026-12', undefined, adminToken)).data;
  assert.equal(board.kpis.totalArrivedQty, 6);
  assert.equal(board.kpis.totalPoArrivedQty, 6);
  assert.equal(board.kpis.poArrivalRate, 1);
  assert.equal(board.unplanned.lineCount, 0, 'PO receipt after PR close must not appear in unplanned');

  // 作废第 2 张入库单 -> 回退至 4
  const v2 = await req('POST', `/api/stockdocs/${r2.data.doc.id}/void`, { reason: '测试冲回' }, adminToken);
  assert.equal(v2.status, 200, v2.text);
  board = (await req('GET', '/api/reports/purchase-plan-board?year=2026&month=2026-12', undefined, adminToken)).data;
  assert.equal(board.kpis.totalArrivedQty, 4);
  assert.equal(board.kpis.totalPoArrivedQty, 4);
  assert.equal(board.kpis.poArrivalRate, round4(4 / 6));

  // 采购退货 1 件 -> 净到货回退至 3
  const ret = await req('POST', '/api/orders/purchaseReturn', {
    partyId: sup.id, srcId: po.id, date: '2026-12-07',
    items: [{ productId: p.id, qty: 1, unit: '个', price: 10, srcLine: 0 }],
  }, adminToken);
  assert.equal(ret.status, 200, ret.text);
  const retPost = await req('POST', `/api/orders/purchaseReturn/${ret.data.id}/post`, { note: '退货测试' }, adminToken);
  assert.equal(retPost.status, 200, retPost.text);
  board = (await req('GET', '/api/reports/purchase-plan-board?year=2026&month=2026-12', undefined, adminToken)).data;
  assert.equal(board.kpis.totalArrivedQty, 3);
  assert.equal(board.kpis.totalPoArrivedQty, 3);
  assert.equal(board.kpis.poArrivalRate, 0.5);
});

function round4(n) { return Math.round(n * 10000) / 10000; }

test('1B 历史漏关联精准追溯补建接口（dryRun 预览 + 提交 + 幂等 + 权限）', async t => {
  const { req, adminToken, apprToken, approvePr, approvePo } = await startServer(t);
  const sup = (await req('POST', '/api/suppliers', { name: '补建供应商' }, adminToken)).data;
  const p = (await req('POST', '/api/products', { sku: 'BF-1', name: '法兰盘', unit: '个', cost: 10, price: 20, stock: 0 }, adminToken)).data;

  const pr = await approvePr((await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: '历史漏关联测试', date: '2026-12-01', planMonth: '2026-12',
    items: [{ productId: p.id, qty: 10, unit: '个', estimatedPrice: 10 }],
  }, adminToken)).data);
  const po = await approvePo((await req('POST', '/api/purchase-requests/convert', {
    idempotencyKey: crypto.randomUUID(), supplierId: sup.id,
    sources: [{ requestId: pr.id, lineId: pr.items[0].lineId, version: pr.version, qty: 6 }],
  }, adminToken)).data);
  await req('POST', `/api/purchase-requests/${pr.id}/actions/close`, {
    idempotencyKey: crypto.randomUUID(), version: (await req('GET', `/api/purchase-requests/${pr.id}`, undefined, adminToken)).data.version,
    reason: '关余量',
  }, adminToken);

  const recv = await req('POST', `/api/orders/purchase/${po.id}/receive`, {
    date: '2026-12-08',
    items: [{ lineId: po.items[0].lineId, productId: p.id, qty: 6 }],
  }, adminToken);
  assert.equal(recv.status, 200, recv.text);

  // 非管理员禁止调用
  const deny = await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: true }, apprToken);
  assert.equal(deny.status, 403);

  // 正常收货已建立关联，dryRun 应返回 0 待补建
  const cleanDry = await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: true }, adminToken);
  assert.equal(cleanDry.status, 200);
  assert.equal(cleanDry.data.candidateCount, 0);

  // 模拟历史漏建：通过备份删除 planReceiptLinks 后 restore，再 dryRun + 提交验证（且库存余额不变）
  const prodBefore = (await req('GET', '/api/backup', undefined, adminToken)).data.data.products.find(x => x.id === p.id).stock;
  const bak = (await req('GET', '/api/backup', undefined, adminToken)).data;
  bak.data.planReceiptLinks = [];
  const rst = await req('POST', '/api/restore', bak, adminToken);
  assert.equal(rst.status, 200, rst.text);

  let board = (await req('GET', '/api/reports/purchase-plan-board?year=2026&month=2026-12', undefined, adminToken)).data;
  assert.equal(board.kpis.totalArrivedQty, 0);
  assert.equal(board.unplanned.lineCount, 1);

  const dry = await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: true }, adminToken);
  assert.equal(dry.status, 200);
  assert.equal(dry.data.candidateCount, 1);
  assert.equal(dry.data.createdCount, 0);

  const run1 = await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: false }, adminToken);
  assert.equal(run1.status, 200);
  assert.equal(run1.data.createdCount, 1);

  const run2 = await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: false }, adminToken);
  assert.equal(run2.data.createdCount, 0, 'Backfill must be idempotent');

  board = (await req('GET', '/api/reports/purchase-plan-board?year=2026&month=2026-12', undefined, adminToken)).data;
  assert.equal(board.kpis.totalArrivedQty, 6);
  assert.equal(board.kpis.poArrivalRate, 1);
  assert.equal(board.unplanned.lineCount, 0);
  const prodAfter = (await req('GET', '/api/backup', undefined, adminToken)).data.data.products.find(x => x.id === p.id).stock;
  assert.equal(prodAfter, prodBefore, 'Backfill must NOT alter stock');
});

test('1B P2: 未转采购直入库显示「— 未转采购」+ 混合单位分单位汇总与行归一化', async t => {
  const { req, adminToken, approvePr, approvePo } = await startServer(t);
  const sup = (await req('POST', '/api/suppliers', { name: '综合供应商' }, adminToken)).data;
  const pPiece = (await req('POST', '/api/products', { sku: 'MIX-PC', name: '控制器', unit: '个', cost: 100, price: 200, stock: 0 }, adminToken)).data;
  const pKg = (await req('POST', '/api/products', { sku: 'MIX-KG', name: '钢材', unit: 'kg', dec: true, cost: 5, price: 10, stock: 0 }, adminToken)).data;

  // 场景 A：仅未转采购直接按计划入库
  const prDirect = await approvePr((await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: '直入计划', date: '2026-11-01', planMonth: '2026-11',
    items: [{ productId: pPiece.id, qty: 5, unit: '个', estimatedPrice: 100 }],
  }, adminToken)).data);
  const directIn = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', date: '2026-11-05', planNo: prDirect.no,
    items: [{ productId: pPiece.id, qty: 5, unit: '个', price: 100 }],
  }, adminToken);
  assert.equal(directIn.status, 200, directIn.text);
  const novBoard = (await req('GET', '/api/reports/purchase-plan-board?year=2026&month=2026-11', undefined, adminToken)).data;
  assert.equal(novBoard.kpis.poArrivalRate, null);
  assert.equal(novBoard.kpis.poArrivalApplicable, false);
  assert.equal(novBoard.kpis.poArrivalLabel, '未转采购');

  // 场景 B：混合单位（1个 + 1000kg），转采购后仅收 1 个
  const prMix = await approvePr((await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: '混合单位', date: '2026-12-01', planMonth: '2026-12',
    items: [
      { productId: pPiece.id, qty: 1, unit: '个', estimatedPrice: 100 },
      { productId: pKg.id, qty: 1000, unit: 'kg', estimatedPrice: 5 },
    ],
  }, adminToken)).data);
  const poMix = await approvePo((await req('POST', '/api/purchase-requests/convert', {
    idempotencyKey: crypto.randomUUID(), supplierId: sup.id,
    sources: [
      { requestId: prMix.id, lineId: prMix.items[0].lineId, version: prMix.version, qty: 1 },
      { requestId: prMix.id, lineId: prMix.items[1].lineId, version: prMix.version, qty: 1000 },
    ],
  }, adminToken)).data);
  const recvMix = await req('POST', `/api/orders/purchase/${poMix.id}/receive`, {
    date: '2026-12-02',
    items: [{ lineId: poMix.items[0].lineId, productId: pPiece.id, qty: 1 }],
  }, adminToken);
  assert.equal(recvMix.status, 200, recvMix.text);
  assert.equal(recvMix.data.arrival.mixedUnits, true);
  assert.equal(recvMix.data.arrival.qtyArrivalPct, 50, 'Mixed units PO must normalize per line (50%), not 1/1001=0%');
  assert.equal(recvMix.data.arrival.unitBreakdown.length, 2);

  const decBoard = (await req('GET', '/api/reports/purchase-plan-board?year=2026&month=2026-12', undefined, adminToken)).data;
  assert.equal(decBoard.kpis.mixedUnits, true);
  assert.equal(decBoard.kpis.poArrivalRate, 0.5, 'Mixed units board poArrivalRate must normalize per converted line (0.5)');
  const uPc = decBoard.kpis.unitBreakdown.find(u => u.unit === '个');
  const uKg = decBoard.kpis.unitBreakdown.find(u => u.unit === 'kg');
  assert.equal(uPc.poArrivalRate, 1);
  assert.equal(uKg.poArrivalRate, 0);
});

test('Bug 2 P1: 商品期初库存/安全库存精度保护、到货核销拒5位小数、禁止带小数关闭开关', async t => {
  const { req, adminToken, approvePo } = await startServer(t);

  // dec=true: 保留合法 4 位小数，拒绝 5 位小数
  const ok1 = await req('POST', '/api/products', { sku: 'DEC-1', name: '热轧板', unit: '吨', dec: true, stock: 1.2345, safety: 0.0055, cost: 100 }, adminToken);
  assert.equal(ok1.status, 200, ok1.text);
  assert.equal(ok1.data.stock, 1.2345);
  assert.equal(ok1.data.safety, 0.0055);

  const ok2 = await req('POST', '/api/products', { sku: 'DEC-2', name: '精钢丝', unit: '吨', dec: true, stock: 0.0001, safety: 0.005, cost: 100 }, adminToken);
  assert.equal(ok2.status, 200, ok2.text);
  assert.equal(ok2.data.stock, 0.0001);
  assert.equal(ok2.data.safety, 0.005);
  const logs = (await req('GET', '/api/backup', undefined, adminToken)).data.data.stockLogs.filter(l => l.productId === ok2.data.id);
  assert.equal(logs.length, 1, '0.0001 opening stock MUST create stockLog');
  assert.equal(logs[0].qty, 0.0001);

  const bad5 = await req('POST', '/api/products', { sku: 'DEC-BAD5', name: '超精度', unit: '吨', dec: true, stock: 1.23456 }, adminToken);
  assert.equal(bad5.status, 400);
  const bad5s = await req('POST', '/api/products', { sku: 'DEC-BAD5S', name: '超精度安全', unit: '吨', dec: true, safety: 1.23456 }, adminToken);
  assert.equal(bad5s.status, 400);

  // dec=false: 拒绝 1.5 / 0.25，接受整数
  const badInt1 = await req('POST', '/api/products', { sku: 'INT-BAD1', name: '螺母', unit: '个', dec: false, stock: 1.5 }, adminToken);
  assert.equal(badInt1.status, 400);
  const badInt2 = await req('POST', '/api/products', { sku: 'INT-BAD2', name: '垫片', unit: '个', dec: false, stock: 0.25 }, adminToken);
  assert.equal(badInt2.status, 400);
  const badIntS = await req('POST', '/api/products', { sku: 'INT-BADS', name: '垫片2', unit: '个', dec: false, safety: 1.5 }, adminToken);
  assert.equal(badIntS.status, 400);
  const okInt = await req('POST', '/api/products', { sku: 'INT-OK', name: '扳手', unit: '个', dec: false, stock: 2, safety: 1 }, adminToken);
  assert.equal(okInt.status, 200, okInt.text);
  assert.equal(okInt.data.stock, 2);

  // receivePurchaseOrder: 拒绝 5 位小数 1.25001；拒绝 !dec 传 1.5；允许 dec 传 1.25
  const sup = (await req('POST', '/api/suppliers', { name: '钢厂' }, adminToken)).data;
  const poRes = await req('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-10',
    items: [
      { productId: ok1.data.id, qty: 2, unit: '吨', price: 100 },
      { productId: okInt.data.id, qty: 3, unit: '个', price: 10 },
    ],
  }, adminToken);
  assert.equal(poRes.status, 200, poRes.text);
  const po = await approvePo(poRes.data);
  const badPo5 = await req('POST', `/api/orders/purchase/${po.id}/receive`, {
    date: '2026-12-11',
    items: [{ lineId: po.items[0].lineId, productId: ok1.data.id, qty: 1.25001 }],
  }, adminToken);
  assert.equal(badPo5.status, 400, 'receivePurchaseOrder must reject 1.25001 instead of silently rounding');
  const badPoInt = await req('POST', `/api/orders/purchase/${po.id}/receive`, {
    date: '2026-12-11',
    items: [{ lineId: po.items[1].lineId, productId: okInt.data.id, qty: 1.5 }],
  }, adminToken);
  assert.equal(badPoInt.status, 400);
  const okPoDec = await req('POST', `/api/orders/purchase/${po.id}/receive`, {
    date: '2026-12-11',
    items: [{ lineId: po.items[0].lineId, productId: ok1.data.id, qty: 1.25 }],
  }, adminToken);
  assert.equal(okPoDec.status, 200, okPoDec.text);

  // 关闭 dec 开关拦截：有小数余额 -> 409
  const closeWithFrac = await req('PUT', `/api/products/${ok1.data.id}`, { dec: false }, adminToken);
  assert.equal(closeWithFrac.status, 409, 'Must block closing dec when fractional balance exists');

  // 有小数未完成单据（即使库存为 0）-> 409
  const zeroDec = (await req('POST', '/api/products', { sku: 'DEC-ZERO', name: '钢条', unit: 'kg', dec: true, stock: 0, safety: 0 }, adminToken)).data;
  const openPo = await req('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-12',
    items: [{ productId: zeroDec.id, qty: 2.5, unit: 'kg', price: 10 }],
  }, adminToken);
  assert.equal(openPo.status, 200, openPo.text);
  const closeWithOpenDoc = await req('PUT', `/api/products/${zeroDec.id}`, { dec: false }, adminToken);
  assert.equal(closeWithOpenDoc.status, 409, 'Must block closing dec when open order has fractional qty');

  // 无小数余额且无未完成单据 -> 允许关闭 dec
  const cleanDec = (await req('POST', '/api/products', { sku: 'DEC-CLEAN', name: '钢板整', unit: '吨', dec: true, stock: 3, safety: 1 }, adminToken)).data;
  const closeOk = await req('PUT', `/api/products/${cleanDec.id}`, { dec: false }, adminToken);
  assert.equal(closeOk.status, 200, closeOk.text);
  assert.equal(closeOk.data.dec, false);

  // importProducts 拒绝 5 位小数与显式 dec=否 下的小数
  const badImp5 = await req('POST', '/api/products/import', {
    rows: [{ sku: 'IMP-5D', name: '导入超精', unit: '吨', dec: '是', stock: 1.23456 }],
  }, adminToken);
  assert.equal(badImp5.status, 400);
  const badImpNoDec = await req('POST', '/api/products/import', {
    rows: [{ sku: 'IMP-NODEC', name: '导入拒小数', unit: '个', dec: '否', stock: 1.5 }],
  }, adminToken);
  assert.equal(badImpNoDec.status, 400);
});

test('1A & UX 前端源码契约: 空白明细行高亮 / 未转采购文案 / 计量单位建议开启小数 / 一键跳转', () => {
  const html = fs.readFileSync(INDEX, 'utf8');
  assert.ok(html.includes('为空白明细行') && html.includes('data-pr-err'), 'purchaseRequestEdit must highlight blank rows');
  assert.ok(html.includes("— 未转采购"), 'purchasePlanBoardModal must show — 未转采购');
  assert.ok(html.includes('已按计量单位建议开启小数数量（可手动关闭）'), 'entityModal must auto-suggest dec for measure units');
  assert.ok(html.includes('前往开启小数数量'), 'toast must offer quick jump to enable dec');
});
