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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-8items-'));
  const port = 44100 + Math.floor(Math.random() * 600);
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

  const apprRole = (await req('POST', '/api/roles', { name: '审批', perms: ['purchase', 'purchase.request.approve', 'inv.view', 'inv.in', 'prod.view'] }, adminToken)).data;
  await req('POST', '/api/users', { username: 'appr_8', name: '审批员', password: 'Password123!', roleId: apprRole.id }, adminToken);
  const apprToken = await login('appr_8', 'Password123!');

  const approvePr = async (pr) => {
    const sub = await req('POST', `/api/purchase-requests/${pr.id}/actions/submit`, {
      idempotencyKey: crypto.randomUUID(), version: pr.version,
      steps: [{ name: '审批', mode: 'all', approvers: ['appr_8'] }],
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

test('Item 1 (P1-1①): 历史补建差额（关前收2、关后收4、退3旧版仅-2 -> 补建后3/6=50%/¥30 + 幂等）', async t => {
  const { req, adminToken, approvePr } = await startServer(t);
  const sup = (await req('POST', '/api/suppliers', { name: '供1' }, adminToken)).data;
  const p = (await req('POST', '/api/products', { sku: 'I1-P', name: '轴承1', unit: '个', cost: 10, price: 20, stock: 0 }, adminToken)).data;

  const pr = await approvePr((await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: 'I1', date: '2026-12-01', planMonth: '2026-12',
    items: [{ productId: p.id, qty: 10, unit: '个', estimatedPrice: 10 }],
  }, adminToken)).data);
  const po = (await req('POST', '/api/purchase-requests/convert', {
    idempotencyKey: crypto.randomUUID(), supplierId: sup.id,
    sources: [{ requestId: pr.id, lineId: pr.items[0].lineId, version: pr.version, qty: 6 }],
  }, adminToken)).data;

  // 关余量前收 2
  const r1 = await req('POST', `/api/orders/purchase/${po.id}/receive`, {
    date: '2026-12-02', items: [{ lineId: po.items[0].lineId, productId: p.id, qty: 2 }],
  }, adminToken);
  assert.equal(r1.status, 200, r1.text);

  // 关闭余量
  const prVer = (await req('GET', `/api/purchase-requests/${pr.id}`, undefined, adminToken)).data.version;
  assert.equal((await req('POST', `/api/purchase-requests/${pr.id}/actions/close`, {
    idempotencyKey: crypto.randomUUID(), version: prVer, reason: '关闭余量',
  }, adminToken)).status, 200);

  // 关余量后收 4
  const r2 = await req('POST', `/api/orders/purchase/${po.id}/receive`, {
    date: '2026-12-03', items: [{ lineId: po.items[0].lineId, productId: p.id, qty: 4 }],
  }, adminToken);
  assert.equal(r2.status, 200, r2.text);

  // 实际退 3
  const ret = (await req('POST', '/api/orders/purchaseReturn', {
    partyId: sup.id, srcId: po.id, date: '2026-12-04',
    items: [{ productId: p.id, qty: 3, unit: '个', price: 10, srcLine: 0 }],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/purchaseReturn/${ret.id}/post`, { note: '退3' }, adminToken)).status, 200);

  // 模拟旧版缺陷数据：r1 有 +2 关联，r2 漏建关联，退货单仅冲了 -2（差 -1）
  const bak = (await req('GET', '/api/backup', undefined, adminToken)).data;
  bak.data.planReceiptLinks = bak.data.planReceiptLinks
    .filter(l => l.stockDocId !== r2.data.doc.id)
    .map(l => l.qty === -3 ? { ...l, qty: -2 } : l);
  assert.equal((await req('POST', '/api/restore', bak, adminToken)).status, 200);

  const dry = (await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: true }, adminToken)).data;
  assert.ok(dry.candidateCount > 0, `dryRun must detect missing +4 and return delta -1, got ${JSON.stringify(dry)}`);

  const run1 = (await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: false }, adminToken)).data;
  assert.ok(run1.createdCount > 0);

  const board = (await req('GET', '/api/reports/purchase-plan-board?year=2026&month=2026-12', undefined, adminToken)).data;
  const ln = board.lines.find(l => l.requestId === pr.id);
  assert.equal(ln.arrivedQty, 3, `Expected 3 arrived, got ${ln.arrivedQty}`);
  assert.equal(ln.poArrivalRate, 0.5, `Expected 50%, got ${ln.poArrivalRate}`);
  assert.equal(ln.actualAmount, 30, `Expected ¥30, got ${ln.actualAmount}`);

  // 再次执行必须幂等 0 候选
  const run2 = (await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: false }, adminToken)).data;
  assert.equal(run2.candidateCount, 0);
  assert.equal(run2.createdCount, 0);
});

test('Item 2 (P1-1②): 历史补建错归属纠正（同商品甲乙各转6、退乙1旧版误扣甲 -> 甲6乙5）', async t => {
  const { req, adminToken, approvePr } = await startServer(t);
  const sup = (await req('POST', '/api/suppliers', { name: '供2' }, adminToken)).data;
  const p = (await req('POST', '/api/products', { sku: 'I2-P', name: '同品', unit: '个', cost: 10, price: 20, stock: 0 }, adminToken)).data;

  const prA = await approvePr((await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: '甲', date: '2026-12-01', planMonth: '2026-12',
    items: [{ productId: p.id, qty: 10, unit: '个', estimatedPrice: 10 }],
  }, adminToken)).data);
  const prB = await approvePr((await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: '乙', date: '2026-12-02', planMonth: '2026-12',
    items: [{ productId: p.id, qty: 10, unit: '个', estimatedPrice: 10 }],
  }, adminToken)).data);

  const po = (await req('POST', '/api/purchase-requests/convert', {
    idempotencyKey: crypto.randomUUID(), supplierId: sup.id,
    sources: [
      { requestId: prA.id, lineId: prA.items[0].lineId, version: prA.version, qty: 6 },
      { requestId: prB.id, lineId: prB.items[0].lineId, version: prB.version, qty: 6 },
    ],
  }, adminToken)).data;
  assert.equal(po.items.length, 2);

  // 关闭两张申请余量
  for (const pr of [prA, prB]) {
    const v = (await req('GET', `/api/purchase-requests/${pr.id}`, undefined, adminToken)).data.version;
    assert.equal((await req('POST', `/api/purchase-requests/${pr.id}/actions/close`, {
      idempotencyKey: crypto.randomUUID(), version: v, reason: '关闭',
    }, adminToken)).status, 200);
  }

  // 两行各收 6
  const recv = await req('POST', `/api/orders/purchase/${po.id}/receive`, {
    date: '2026-12-03',
    items: [
      { lineId: po.items[0].lineId, productId: p.id, qty: 6 },
      { lineId: po.items[1].lineId, productId: p.id, qty: 6 },
    ],
  }, adminToken);
  assert.equal(recv.status, 200, recv.text);

  // 退乙（第 2 行，srcLine: 1）1 件
  const ret = (await req('POST', '/api/orders/purchaseReturn', {
    partyId: sup.id, srcId: po.id, date: '2026-12-04',
    items: [{ productId: p.id, qty: 1, unit: '个', price: 10, srcLine: 1 }],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/purchaseReturn/${ret.id}/post`, { note: '退乙1' }, adminToken)).status, 200);

  // 模拟旧版错归属：把退货负向链接改挂到甲（prA / po.items[0]）
  const bak = (await req('GET', '/api/backup', undefined, adminToken)).data;
  const wrongLink = bak.data.planReceiptLinks.find(l => l.qty === -1);
  assert.ok(wrongLink, 'Expected return link');
  Object.assign(wrongLink, { requestId: prA.id, requestNo: prA.no, requestLineId: prA.items[0].lineId, purchaseLineId: po.items[0].lineId });
  assert.equal((await req('POST', '/api/restore', bak, adminToken)).status, 200);

  const dry = (await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: true }, adminToken)).data;
  assert.ok(dry.correctionCount > 0 || dry.candidateCount > 0, `Must detect misattributed return link: ${JSON.stringify(dry)}`);

  const run1 = (await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: false }, adminToken)).data;
  assert.ok(run1.createdCount > 0 || run1.correctedCount > 0);

  const board = (await req('GET', '/api/reports/purchase-plan-board?year=2026&month=2026-12', undefined, adminToken)).data;
  assert.equal(board.lines.find(l => l.requestId === prA.id).arrivedQty, 6, '甲应为 6');
  assert.equal(board.lines.find(l => l.requestId === prB.id).arrivedQty, 5, '乙应为 5');

  // 再次运行幂等
  const run2 = (await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: false }, adminToken)).data;
  assert.equal(run2.candidateCount, 0);
  assert.equal(run2.correctionCount || 0, 0);
});

test('Item 3 (P1-3①): 待过账退货原单行数字0与字符串"0"一致校验（销售与采购双路径）', async t => {
  const { req, adminToken } = await startServer(t);
  const cust = (await req('POST', '/api/customers', { name: '客3' }, adminToken)).data;
  const sup = (await req('POST', '/api/suppliers', { name: '供3' }, adminToken)).data;
  const p = (await req('POST', '/api/products', { sku: 'I3-P', name: '双行品', unit: '个', cost: 10, price: 10, stock: 50 }, adminToken)).data;

  // 销售两行：4件@10, 6件@100
  const sale = (await req('POST', '/api/orders/sales', {
    partyId: cust.id, date: '2026-12-01',
    items: [
      { productId: p.id, qty: 4, price: 10 },
      { productId: p.id, qty: 6, price: 100 },
    ],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/sales/${sale.id}/ship`, {}, adminToken)).status, 200);

  // 数字 0 和字符串 "0" 退 6 均须 400
  for (const sl of [0, '0', -1, 99, 'abc']) {
    const r = await req('POST', '/api/orders/salesReturn', {
      partyId: cust.id, srcId: sale.id, date: '2026-12-02',
      items: [{ productId: p.id, qty: 6, price: 10, srcLine: sl }],
    }, adminToken);
    assert.equal(r.status, 400, `salesReturn srcLine=${JSON.stringify(sl)} expected 400, got ${r.status}: ${r.text}`);
  }
  // 字符串 "0" 合法退 2 须保存 srcLine=0 且单价保留 10
  const srOk = await req('POST', '/api/orders/salesReturn', {
    partyId: cust.id, srcId: sale.id, date: '2026-12-02',
    items: [{ productId: p.id, qty: 2, price: 10, srcLine: '0' }],
  }, adminToken);
  assert.equal(srOk.status, 200, srOk.text);
  assert.equal(srOk.data.items[0].srcLine, 0);
  assert.equal(srOk.data.items[0].price, 10);
  assert.equal((await req('POST', `/api/orders/salesReturn/${srOk.data.id}/post`, { note: '过账' }, adminToken)).status, 200);

  // 采购两行：4件@10, 6件@100
  const po = (await req('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-01',
    items: [
      { productId: p.id, qty: 4, price: 10 },
      { productId: p.id, qty: 6, price: 100 },
    ],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/purchase/${po.id}/inbound`, {}, adminToken)).status, 200);

  for (const sl of [0, '0', -1, 99, 'xyz']) {
    const r = await req('POST', '/api/orders/purchaseReturn', {
      partyId: sup.id, srcId: po.id, date: '2026-12-02',
      items: [{ productId: p.id, qty: 6, price: 10, srcLine: sl }],
    }, adminToken);
    assert.equal(r.status, 400, `purchaseReturn srcLine=${JSON.stringify(sl)} expected 400, got ${r.status}: ${r.text}`);
  }
  const prOk = await req('POST', '/api/orders/purchaseReturn', {
    partyId: sup.id, srcId: po.id, date: '2026-12-02',
    items: [{ productId: p.id, qty: 2, price: 10, srcLine: '0' }],
  }, adminToken);
  assert.equal(prOk.status, 200, prOk.text);
  assert.equal(prOk.data.items[0].srcLine, 0);
  assert.equal(prOk.data.items[0].price, 10);
  assert.equal((await req('POST', `/api/orders/purchaseReturn/${prOk.data.id}/post`, { note: '过账' }, adminToken)).status, 200);
});

test('Item 4 (P1-3②): 历史单位快照过账不重释（删辅助单位/改换算率，销售与采购双路径）', async t => {
  const { req, adminToken } = await startServer(t);
  const cust = (await req('POST', '/api/customers', { name: '客4' }, adminToken)).data;
  const sup = (await req('POST', '/api/suppliers', { name: '供4' }, adminToken)).data;
  const p = (await req('POST', '/api/products', {
    sku: 'I4-P', name: '箱装料', unit: 'kg', dec: true, cost: 5, price: 10, stock: 50,
    units: [{ name: '箱', rate: 2, price: 20 }],
  }, adminToken)).data;

  // 创建销售单（1箱=2kg）并发货，再创建待过账销售退货（1箱=2kg）
  const sale = (await req('POST', '/api/orders/sales', {
    partyId: cust.id, date: '2026-12-01',
    items: [{ productId: p.id, qty: 2, unit: '箱', price: 20 }],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/sales/${sale.id}/ship`, {}, adminToken)).status, 200);
  const sRet = (await req('POST', '/api/orders/salesReturn', {
    partyId: cust.id, srcId: sale.id, date: '2026-12-02',
    items: [{ productId: p.id, qty: 1, unit: '箱', price: 20, srcLine: 0 }],
  }, adminToken)).data;
  assert.equal(sRet.items[0].qty, 2);

  // 同样创建采购单（1箱=2kg）并入库，再创建待过账采购退货（1箱=2kg）
  const po = (await req('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-01',
    items: [{ productId: p.id, qty: 2, unit: '箱', price: 10 }],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/purchase/${po.id}/inbound`, {}, adminToken)).status, 200);
  const pRet = (await req('POST', '/api/orders/purchaseReturn', {
    partyId: sup.id, srcId: po.id, date: '2026-12-02',
    items: [{ productId: p.id, qty: 1, unit: '箱', price: 10, srcLine: 0 }],
  }, adminToken)).data;
  assert.equal(pRet.items[0].qty, 2);

  // 移除辅助单位「箱」
  assert.equal((await req('PUT', `/api/products/${p.id}`, { units: [] }, adminToken)).status, 200);

  // 销售与采购退货必须按历史快照成功过账，数量仍为 2kg
  const sp = await req('POST', `/api/orders/salesReturn/${sRet.id}/post`, { note: '历史单位' }, adminToken);
  assert.equal(sp.status, 200, sp.text);
  assert.equal(sp.data.items[0].qty, 2);
  const pp = await req('POST', `/api/orders/purchaseReturn/${pRet.id}/post`, { note: '历史单位' }, adminToken);
  assert.equal(pp.status, 200, pp.text);
  assert.equal(pp.data.items[0].qty, 2);

  // 修改换算率场景（箱 2->5）：已有待过账退货按保存时 1箱=2kg 过账
  assert.equal((await req('PUT', `/api/products/${p.id}`, { units: [{ name: '箱', rate: 2, price: 20 }] }, adminToken)).status, 200);
  const sRet2 = (await req('POST', '/api/orders/salesReturn', {
    partyId: cust.id, srcId: sale.id, date: '2026-12-03',
    items: [{ productId: p.id, qty: 1, unit: '箱', price: 20, srcLine: 0 }],
  }, adminToken)).data;
  assert.equal((await req('PUT', `/api/products/${p.id}`, { units: [{ name: '箱', rate: 5, price: 50 }] }, adminToken)).status, 200);
  const sp2 = await req('POST', `/api/orders/salesReturn/${sRet2.id}/post`, { note: '改换算率' }, adminToken);
  assert.equal(sp2.status, 200, sp2.text);
  assert.equal(sp2.data.items[0].qty, 2);
});

test('Item 5 (P1-1 P2): 历史补建真实时间序 + match-preview 超转采额度阻断', async t => {
  const { req, adminToken, approvePr } = await startServer(t);
  const sup = (await req('POST', '/api/suppliers', { name: '供5' }, adminToken)).data;
  const p = (await req('POST', '/api/products', { sku: 'I5-P', name: '时序品', unit: '个', cost: 10, price: 20, stock: 0 }, adminToken)).data;

  // 申请10 -> 转采6 -> 关余量 -> 12/01收2 -> 12/02退2 -> 12/03收6 -> 净到货应为 6（而非先补+2+6超6再退2变4）
  const pr = await approvePr((await req('POST', '/api/purchase-requests', {
    idempotencyKey: crypto.randomUUID(), purpose: '时序', date: '2026-12-01', planMonth: '2026-12',
    items: [{ productId: p.id, qty: 10, unit: '个', estimatedPrice: 10 }],
  }, adminToken)).data);
  const po = (await req('POST', '/api/purchase-requests/convert', {
    idempotencyKey: crypto.randomUUID(), supplierId: sup.id,
    sources: [{ requestId: pr.id, lineId: pr.items[0].lineId, version: pr.version, qty: 6 }],
  }, adminToken)).data;

  // 先检查实时 match-preview：转采额度仅 6，传入 qty=8 须标 over_quota
  const mpOver = (await req('POST', '/api/purchase-plans/match-preview', {
    rows: [{ productId: p.id, qty: 8, srcOrderId: po.id, sourceLineId: po.items[0].lineId }],
  }, adminToken)).data.results[0];
  assert.equal(mpOver.status, 'over_quota', `Expected over_quota, got ${JSON.stringify(mpOver)}`);
  assert.equal(mpOver.overPoQuota, true);
  assert.equal(mpOver.overQty, 2);

  // 关余量 + 允许超收以便通过真实 HTTP 构造「收2 -> 退2 -> 补收6」真实时序
  await req('PUT', '/api/settings', { overTolerancePct: 100 }, adminToken);
  const prV = (await req('GET', `/api/purchase-requests/${pr.id}`, undefined, adminToken)).data.version;
  await req('POST', `/api/purchase-requests/${pr.id}/actions/close`, { idempotencyKey: crypto.randomUUID(), version: prV, reason: '关' }, adminToken);
  const rRecv1 = await req('POST', `/api/orders/purchase/${po.id}/receive`, { date: '2026-12-02', items: [{ lineId: po.items[0].lineId, productId: p.id, qty: 2 }] }, adminToken);
  assert.equal(rRecv1.status, 200, rRecv1.text);
  const ret = (await req('POST', '/api/orders/purchaseReturn', { partyId: sup.id, srcId: po.id, date: '2026-12-03', items: [{ productId: p.id, qty: 2, unit: '个', price: 10, srcLine: 0 }] }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/purchaseReturn/${ret.id}/post`, { note: '退2' }, adminToken)).status, 200);
  const rRecv2 = await req('POST', `/api/orders/purchase/${po.id}/receive`, { date: '2026-12-04', items: [{ lineId: po.items[0].lineId, productId: p.id, qty: 6 }] }, adminToken);
  assert.equal(rRecv2.status, 200, rRecv2.text);

  // 清空关联后补建，按真实时间序应得出 6/6=100%
  const bak = (await req('GET', '/api/backup', undefined, adminToken)).data;
  bak.data.planReceiptLinks = [];
  assert.equal((await req('POST', '/api/restore', bak, adminToken)).status, 200);
  assert.equal((await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: false }, adminToken)).status, 200);
  const board = (await req('GET', '/api/reports/purchase-plan-board?year=2026&month=2026-12', undefined, adminToken)).data;
  assert.equal(board.lines.find(l => l.requestId === pr.id).arrivedQty, 6, 'Chronological replay: +2 -2 +6 = 6');
});

test('Item 6 (P1-3 P2): 同幂等键改退货原因/行折扣/备注须返回 409', async t => {
  const { req, adminToken } = await startServer(t);
  const cust = (await req('POST', '/api/customers', { name: '客6' }, adminToken)).data;
  const p = (await req('POST', '/api/products', { sku: 'I6-P', name: '幂等品', unit: '个', cost: 5, price: 20, stock: 20 }, adminToken)).data;
  const sale = (await req('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-01', items: [{ productId: p.id, qty: 5, price: 20 }] }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/sales/${sale.id}/ship`, {}, adminToken)).status, 200);

  const key = crypto.randomUUID();
  const base = {
    partyId: cust.id, srcId: sale.id, date: '2026-12-02', idempotencyKey: key, remark: '原备注',
    items: [{ productId: p.id, qty: 2, price: 20, srcLine: 0, lineDiscount: 1, returnReason: '质量问题' }],
  };
  const r1 = await req('POST', '/api/orders/salesReturn', base, adminToken);
  assert.equal(r1.status, 200, r1.text);
  // 同键同内容 -> 幂等返回原单
  const rSame = await req('POST', '/api/orders/salesReturn', base, adminToken);
  assert.equal(rSame.status, 200);
  assert.equal(rSame.data.id, r1.data.id);
  // 改退货原因 -> 409
  assert.equal((await req('POST', '/api/orders/salesReturn', { ...base, items: [{ ...base.items[0], returnReason: '拍错了' }] }, adminToken)).status, 409);
  // 改行折扣 -> 409
  assert.equal((await req('POST', '/api/orders/salesReturn', { ...base, items: [{ ...base.items[0], lineDiscount: 2 }] }, adminToken)).status, 409);
  // 改备注 -> 409
  assert.equal((await req('POST', '/api/orders/salesReturn', { ...base, remark: '新备注' }, adminToken)).status, 409);
});

test('Item 7 (P2-1 #238): 跨权限仓库编码/名称碰撞由服务端只读预览接口统一拦截', async t => {
  const { req, login, adminToken } = await startServer(t);
  const whB = (await req('POST', '/api/warehouses', { name: 'B仓', code: 'CODEB' }, adminToken)).data;
  const whHidden = (await req('POST', '/api/warehouses', { name: 'CODEB', code: 'HIDDEN1' }, adminToken)).data;
  assert.ok(whB.id && whHidden.id);

  const roleB = (await req('POST', '/api/roles', { name: 'B仓员', perms: ['prod.view', 'prod.edit', 'inv.view', 'inv.in'] }, adminToken)).data;
  await req('PUT', '/api/settings/store-scopes', { roles: { [roleB.id]: [whB.id] } }, adminToken);
  await req('POST', '/api/users', { username: 'u_b_col', name: 'B员', password: 'Password123!', roleId: roleB.id }, adminToken);
  const tokB = await login('u_b_col', 'Password123!');

  const payload = { wh: 'CODEB', rows: [{ sku: 'COL-1', name: '碰撞品', unit: '个', stock: 1 }] };
  const prev = await req('POST', '/api/products/import/preview', payload, tokB);
  assert.equal(prev.status, 200, prev.text);
  assert.equal(prev.data.summary.error, 1, `Preview MUST catch cross-scope collision: ${JSON.stringify(prev.data)}`);
  assert.ok(!JSON.stringify(prev.data).includes('HIDDEN1'), 'Must not leak hidden warehouse code');

  const commit = await req('POST', '/api/products/import', payload, tokB);
  assert.equal(commit.status, 400);
});

test('Item 8 (P1-2 残留): 批导关小数省略安全库存时校验合并后的旧小数安全库存', async t => {
  const { req, adminToken } = await startServer(t);
  const p = (await req('POST', '/api/products', { sku: 'I8-P', name: '零库存小数安全', unit: '吨', dec: true, stock: 0, safety: 0.0055 }, adminToken)).data;
  assert.equal(p.safety, 0.0055);

  // 批导关小数且省略安全库存 -> 409 整批拒绝
  const imp = await req('POST', '/api/products/import', {
    rows: [
      { sku: 'I8-OTHER', name: '正常品', unit: '个', stock: 1 },
      { sku: 'I8-P', name: '零库存小数安全', unit: '吨', dec: '否' },
    ],
  }, adminToken);
  assert.equal(imp.status, 409, `Expected 409, got ${imp.status}: ${imp.text}`);
  const after = (await req('GET', '/api/backup', undefined, adminToken)).data.data.products;
  assert.ok(!after.some(x => x.sku === 'I8-OTHER'), 'Batch must roll back atomically');
  assert.equal(after.find(x => x.sku === 'I8-P').dec, true);

  // 普通编辑关小数且省略安全库存 -> 409 拒绝
  assert.equal((await req('PUT', `/api/products/${p.id}`, { dec: false }, adminToken)).status, 409);
});
