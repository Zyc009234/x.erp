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
const HTML = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');

function extractFn(name) {
  const re = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(`);
  const m = re.exec(HTML);
  assert.ok(m, `Missing function ${name}`);
  let i = HTML.indexOf('{', m.index), depth = 0, inS = false, inD = false, inT = false, inLC = false, inBC = false, esc = false;
  for (; i < HTML.length; i++) {
    const ch = HTML[i], nx = HTML[i + 1];
    if (inLC) { if (ch === '\n') inLC = false; continue; }
    if (inBC) { if (ch === '*' && nx === '/') { inBC = false; i++; } continue; }
    if (esc) { esc = false; continue; }
    if (inS || inD || inT) {
      if (ch === '\\') { esc = true; continue; }
      if (inS && ch === "'") inS = false;
      else if (inD && ch === '"') inD = false;
      else if (inT && ch === '`') inT = false;
      continue;
    }
    if (ch === '/' && nx === '/') { inLC = true; i++; continue; }
    if (ch === '/' && nx === '*') { inBC = true; i++; continue; }
    if (ch === "'") { inS = true; continue; }
    if (ch === '"') { inD = true; continue; }
    if (ch === '`') { inT = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return HTML.slice(m.index, i + 1); }
  }
  throw new Error(`Unclosed function ${name}`);
}

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-4p1-2p2-'));
  const port = 43100 + Math.floor(Math.random() * 600);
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

  const apprRole = (await req('POST', '/api/roles', { name: '请购审批', perms: ['purchase', 'purchase.request.approve', 'inv.view', 'inv.in', 'prod.view'] }, adminToken)).data;
  await req('POST', '/api/users', { username: 'appr_4p1', name: '审批员', password: 'Password123!', roleId: apprRole.id }, adminToken);
  const apprToken = await login('appr_4p1', 'Password123!');

  const approvePr = async (pr) => {
    const sub = await req('POST', `/api/purchase-requests/${pr.id}/actions/submit`, {
      idempotencyKey: crypto.randomUUID(), version: pr.version,
      steps: [{ name: '审批', mode: 'all', approvers: ['appr_4p1'] }],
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

test('P1-1: 历史补建计入退货冲销 (收6退2库存4 -> 66.67%) + 无退货/全退/多次退货/幂等', async t => {
  const { req, adminToken, apprToken, approvePr } = await startServer(t);
  const sup = (await req('POST', '/api/suppliers', { name: '供应商P11' }, adminToken)).data;

  // 辅助创建：申请10 -> 转采6 -> 关余量 -> 收6 -> 依次退 returns[]
  const makeScenario = async (sku, returns) => {
    const p = (await req('POST', '/api/products', { sku, name: sku, unit: '个', cost: 10, price: 20, stock: 0 }, adminToken)).data;
    const pr = await approvePr((await req('POST', '/api/purchase-requests', {
      idempotencyKey: crypto.randomUUID(), purpose: sku, date: '2026-12-01', planMonth: '2026-12',
      items: [{ productId: p.id, qty: 10, unit: '个', estimatedPrice: 10 }],
    }, adminToken)).data);
    const po = (await req('POST', '/api/purchase-requests/convert', {
      idempotencyKey: crypto.randomUUID(), supplierId: sup.id,
      sources: [{ requestId: pr.id, lineId: pr.items[0].lineId, version: pr.version, qty: 6 }],
    }, adminToken)).data;
    await req('POST', `/api/purchase-requests/${pr.id}/actions/close`, {
      idempotencyKey: crypto.randomUUID(),
      version: (await req('GET', `/api/purchase-requests/${pr.id}`, undefined, adminToken)).data.version,
      reason: '关闭余量',
    }, adminToken);
    const recv = await req('POST', `/api/orders/purchase/${po.id}/receive`, {
      date: '2026-12-03',
      items: [{ lineId: po.items[0].lineId, productId: p.id, qty: 6 }],
    }, adminToken);
    assert.equal(recv.status, 200, recv.text);
    for (let i = 0; i < returns.length; i++) {
      const rq = returns[i];
      const ret = await req('POST', '/api/orders/purchaseReturn', {
        partyId: sup.id, srcId: po.id, date: `2026-12-0${4 + i}`,
        items: [{ productId: p.id, qty: rq, unit: '个', price: 10, srcLine: 0 }],
      }, adminToken);
      assert.equal(ret.status, 200, ret.text);
      const posted = await req('POST', `/api/orders/purchaseReturn/${ret.data.id}/post`, { note: '退货过账' }, adminToken);
      assert.equal(posted.status, 200, posted.text);
    }
    return { p, pr, po };
  };

  const s62 = await makeScenario('P11-6R2', [2]);       // 收6退2库存4 -> 4/6 = 66.67%
  const s60 = await makeScenario('P11-6R0', []);        // 收6无退库存6 -> 6/6 = 100%
  const s66 = await makeScenario('P11-6R6', [6]);       // 收6全退库存0 -> 0/6 = 0%
  const s612 = await makeScenario('P11-6R1R2', [1, 2]); // 收6退1再退2库存3 -> 3/6 = 50%

  // 模拟旧库：清空全部 planReceiptLinks
  const bak = (await req('GET', '/api/backup', undefined, adminToken)).data;
  bak.data.planReceiptLinks = [];
  assert.equal((await req('POST', '/api/restore', bak, adminToken)).status, 200);

  // 非管理员无权调用
  assert.equal((await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: true }, apprToken)).status, 403);

  // dryRun 预览必须包含入库正向与退货负向
  const dry = (await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: true }, adminToken)).data;
  assert.equal(dry.receiptCandidateCount, 4);
  assert.equal(dry.returnCandidateCount, 4);
  assert.equal(dry.createdCount, 0);

  // 正式补建 + 核对库存未变
  const run1 = (await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: false }, adminToken)).data;
  assert.equal(run1.receiptCreatedCount, 4);
  assert.equal(run1.returnCreatedCount, 4);
  assert.equal(run1.createdCount, 8);

  // 重复补建必须幂等
  const run2 = (await req('POST', '/api/purchase-plans/backfill-closed-po-links', { dryRun: false }, adminToken)).data;
  assert.equal(run2.createdCount, 0);
  assert.equal(run2.candidateCount, 0);

  const board = (await req('GET', '/api/reports/purchase-plan-board?year=2026&month=2026-12', undefined, adminToken)).data;
  const lineOf = prId => board.lines.find(l => l.requestId === prId);
  assert.equal(lineOf(s62.pr.id).arrivedQty, 4);
  assert.equal(lineOf(s62.pr.id).poArrivalRate, 0.6667);
  assert.equal(lineOf(s60.pr.id).arrivedQty, 6);
  assert.equal(lineOf(s60.pr.id).poArrivalRate, 1);
  assert.equal(lineOf(s66.pr.id).arrivedQty, 0);
  assert.equal(lineOf(s66.pr.id).poArrivalRate, 0);
  assert.equal(lineOf(s612.pr.id).arrivedQty, 3);
  assert.equal(lineOf(s612.pr.id).poArrivalRate, 0.5);

  const prods = (await req('GET', '/api/backup', undefined, adminToken)).data.data.products;
  assert.equal(prods.find(x => x.id === s62.p.id).stock, 4);
  assert.equal(prods.find(x => x.id === s60.p.id).stock, 6);
  assert.equal(prods.find(x => x.id === s66.p.id).stock, 0);
  assert.equal(prods.find(x => x.id === s612.p.id).stock, 3);
});

test('P1-2: 批量导入与单据期初导入严格遵守小数开关保护（禁止静默开启/写入）', async t => {
  const { req, adminToken } = await startServer(t);

  // 未填 dec 且填小数期初 -> 必须 400 拒绝，不能静默开启 dec=true
  assert.equal((await req('POST', '/api/products/import', {
    rows: [{ sku: 'IMP-SILENT-1', name: '禁静默1', unit: 'kg', stock: 1.5 }],
  }, adminToken)).status, 400);
  assert.equal((await req('POST', '/api/products/import', {
    rows: [{ sku: 'IMP-SILENT-2', name: '禁静默2', unit: 'kg', safety: 0.25 }],
  }, adminToken)).status, 400);
  // dec 非法文本 -> 400
  assert.equal((await req('POST', '/api/products/import', {
    rows: [{ sku: 'IMP-BADDEC', name: '非法开关', unit: 'kg', dec: 'maybe', stock: 1 }],
  }, adminToken)).status, 400);
  // 整数与显式开启小数的商品混排 -> 200
  const mix = await req('POST', '/api/products/import', {
    rows: [
      { sku: 'IMP-MIX-INT', name: '整数件', unit: '个', stock: 5, safety: 1 },
      { sku: 'IMP-MIX-DEC', name: '小数钢', unit: '吨', dec: '是', stock: 1.2345, safety: 0.05 },
    ],
  }, adminToken);
  assert.equal(mix.status, 200, mix.text);
  // 显式 dec=是 但超过 4 位小数 -> 400
  assert.equal((await req('POST', '/api/products/import', {
    rows: [{ sku: 'IMP-5DEC', name: '五位小数', unit: '吨', dec: '是', stock: 1.23456 }],
  }, adminToken)).status, 400);
  // 已有带小数库存商品试图导入 dec=否 关闭 -> 409
  const closeErr = await req('POST', '/api/products/import', {
    rows: [{ sku: 'IMP-MIX-DEC', name: '小数钢', unit: '吨', dec: '否' }],
  }, adminToken);
  assert.equal(closeErr.status, 409);

  // 期初入库单据导入：自动新建未建档商品时默认未开启小数，传小数数量预览和导入均拒绝
  const docRows = [{ doc: 'QC-001', dir: '入库', type: '期初入库', date: '2026-12-10', sku: 'NEW-AUTO-DEC', name: '未建档钢材', unit: '吨', qty: 1.5, price: 100 }];
  const prev = await req('POST', '/api/stockdocs/import/preview', { rows: docRows }, adminToken);
  assert.equal(prev.status, 200, prev.text);
  assert.equal(prev.data.summary.error, 1);
  const impDoc = await req('POST', '/api/stockdocs/import', { rows: docRows, autoCreateMissing: true }, adminToken);
  assert.equal(impDoc.status, 400);
});

test('P1-3: 待过账退货补齐数量/精度/累计/幂等校验与小数关开关拦截', async t => {
  const { req, adminToken } = await startServer(t);
  const cust = (await req('POST', '/api/customers', { name: '客户P13' }, adminToken)).data;
  const pInt = (await req('POST', '/api/products', { sku: 'R-INT', name: '整件商品', unit: '个', cost: 5, price: 10, stock: 20 }, adminToken)).data;
  const pDec = (await req('POST', '/api/products', { sku: 'R-DEC', name: '小数商品', unit: 'kg', dec: true, cost: 5, price: 10, stock: 20 }, adminToken)).data;

  // 创建销售单并发货（10 个整件 + 5 kg 小数）
  const sale = (await req('POST', '/api/orders/sales', {
    partyId: cust.id, date: '2026-12-10',
    items: [
      { productId: pInt.id, qty: 10, price: 10 },
      { productId: pDec.id, qty: 5, price: 10 },
    ],
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/orders/sales/${sale.id}/ship`, {}, adminToken)).status, 200);

  // 零 / 负 / 缺商品 / 非法 srcLine / 非整数(!dec) / 5位小数(dec) -> 全部 400
  for (const badItems of [
    [{ productId: pInt.id, qty: 0, price: 10, srcLine: 0 }],
    [{ productId: pInt.id, qty: -1, price: 10, srcLine: 0 }],
    [{ productId: '', qty: 1, price: 10 }],
    [{ productId: pInt.id, qty: 1, price: 10, srcLine: 1 }], // srcLine mismatch
    [{ productId: pInt.id, qty: 1.5, price: 10, srcLine: 0 }], // non-int on !dec
    [{ productId: pDec.id, qty: 1.12345, price: 10, srcLine: 1 }], // 5 decimals
    [{ productId: pInt.id, qty: 11, price: 10, srcLine: 0 }], // single over-return
  ]) {
    const r = await req('POST', '/api/orders/salesReturn', { partyId: cust.id, srcId: sale.id, date: '2026-12-11', items: badItems }, adminToken);
    assert.equal(r.status, 400, `Expected 400 for ${JSON.stringify(badItems)}, got ${r.status}: ${r.text}`);
  }

  // 待过账退货 6 + 幂等重复提交
  const idemKey = crypto.randomUUID();
  const ret1 = await req('POST', '/api/orders/salesReturn', {
    partyId: cust.id, srcId: sale.id, date: '2026-12-11', idempotencyKey: idemKey,
    items: [{ productId: pInt.id, qty: 6, price: 10, srcLine: 0 }],
  }, adminToken);
  assert.equal(ret1.status, 200, ret1.text);
  const retDup = await req('POST', '/api/orders/salesReturn', {
    partyId: cust.id, srcId: sale.id, date: '2026-12-11', idempotencyKey: idemKey,
    items: [{ productId: pInt.id, qty: 6, price: 10, srcLine: 0 }],
  }, adminToken);
  assert.equal(retDup.status, 200);
  assert.equal(retDup.data.id, ret1.data.id, 'Duplicate idempotencyKey must return same return');
  const retDiff = await req('POST', '/api/orders/salesReturn', {
    partyId: cust.id, srcId: sale.id, date: '2026-12-11', idempotencyKey: idemKey,
    items: [{ productId: pInt.id, qty: 5, price: 10, srcLine: 0 }],
  }, adminToken);
  assert.equal(retDiff.status, 409, 'Changed payload with same idempotencyKey must return 409');

  // 多次累计超退 (已待过账6，再退5 -> 11 > 10) 拒绝 400
  const retOver = await req('POST', '/api/orders/salesReturn', {
    partyId: cust.id, srcId: sale.id, date: '2026-12-11',
    items: [{ productId: pInt.id, qty: 5, price: 10, srcLine: 0 }],
  }, adminToken);
  assert.equal(retOver.status, 400);

  // 恰好退完 (6 + 4 = 10) 允许 200
  const retExact = await req('POST', '/api/orders/salesReturn', {
    partyId: cust.id, srcId: sale.id, date: '2026-12-11',
    items: [{ productId: pInt.id, qty: 4, price: 10, srcLine: 0 }],
  }, adminToken);
  assert.equal(retExact.status, 200, retExact.text);

  // 小数待过账退货阻止关闭商品 dec 开关 (409)
  const retDecPending = await req('POST', '/api/orders/salesReturn', {
    partyId: cust.id, srcId: sale.id, date: '2026-12-11',
    items: [{ productId: pDec.id, qty: 1.5, price: 10, srcLine: 1 }],
  }, adminToken);
  assert.equal(retDecPending.status, 200, retDecPending.text);
  assert.equal((await req('PUT', `/api/products/${pDec.id}`, { dec: false }, adminToken)).status, 409);
});

test('P1-4: 共享仓批量导入流水按实际操作门店归属 + 仓库重名/歧义拒绝不猜仓', async t => {
  const { req, login, adminToken } = await startServer(t);
  const store1 = (await req('POST', '/api/warehouses', { name: '一店仓', code: 'S1', kind: 'store' }, adminToken)).data;
  const store2 = (await req('POST', '/api/warehouses', { name: '二店仓', code: 'S2', kind: 'store' }, adminToken)).data;
  const sharedWh = (await req('POST', '/api/warehouses', { name: '中心共享仓', code: 'SH01', shared: true }, adminToken)).data;
  const dupA = (await req('POST', '/api/warehouses', { name: '冲突仓甲', code: 'DUPKEY' }, adminToken)).data;
  const dupB = (await req('POST', '/api/warehouses', { name: 'DUPKEY', code: 'DUPB' }, adminToken)).data;
  assert.ok(dupA.id && dupB.id, `dupA=${JSON.stringify(dupA)} dupB=${JSON.stringify(dupB)}`);

  // 编码与另一仓名称冲突（歧义）拒绝，不猜仓；用唯一 ID 允许
  const ambRes = await req('POST', '/api/products/import', {
    wh: 'DUPKEY',
    rows: [{ sku: 'AMB-1', name: '歧义测试', unit: '个', stock: 5 }],
  }, adminToken);
  assert.equal(ambRes.status, 400);
  assert.ok(ambRes.data.error.includes('歧义') || ambRes.data.error.includes('重名'));

  // 旧库存在重名仓库时也必须拒绝不猜仓
  const bakDup = (await req('GET', '/api/backup', undefined, adminToken)).data;
  bakDup.data.warehouses.push({ id: 'legacy_dup_2', name: '一店仓', code: 'LEGACY2', kind: 'warehouse' });
  assert.equal((await req('POST', '/api/restore', bakDup, adminToken)).status, 200);
  const ambNameRes = await req('POST', '/api/products/import', {
    wh: '一店仓',
    rows: [{ sku: 'AMB-NAME', name: '重名仓测试', unit: '个', stock: 5 }],
  }, adminToken);
  assert.equal(ambNameRes.status, 400);
  assert.ok(ambNameRes.data.error.includes('歧义') || ambNameRes.data.error.includes('重名'));

  const idRes = await req('POST', '/api/products/import', {
    wh: dupB.id,
    rows: [{ sku: 'AMB-OK', name: '唯一ID仓', unit: '个', stock: 5 }],
  }, adminToken);
  assert.equal(idRes.status, 200, idRes.text);

  // 创建一店与二店单店账号
  const r1 = (await req('POST', '/api/roles', { name: '一店员', perms: ['prod.view', 'prod.edit', 'inv.view', 'inv.in'] }, adminToken)).data;
  const r2 = (await req('POST', '/api/roles', { name: '二店员', perms: ['prod.view', 'prod.edit', 'inv.view', 'inv.in'] }, adminToken)).data;
  await req('PUT', '/api/settings/store-scopes', { roles: { [r1.id]: [store1.id], [r2.id]: [store2.id] } }, adminToken);
  await req('POST', '/api/users', { username: 's1_imp', name: '一店', password: 'Password123!', roleId: r1.id }, adminToken);
  await req('POST', '/api/users', { username: 's2_imp', name: '二店', password: 'Password123!', roleId: r2.id }, adminToken);
  const t1 = await login('s1_imp', 'Password123!');
  const t2 = await login('s2_imp', 'Password123!');

  // 一店账号向共享仓导入 -> 成功，流水 wh=sharedWh.id 且 storeId=store1.id
  const shImp = await req('POST', '/api/products/import', {
    wh: sharedWh.id,
    rows: [{ sku: 'SH-S1', name: '共享仓一店品', unit: '个', cost: 10, stock: 8 }],
  }, t1);
  assert.equal(shImp.status, 200, shImp.text);
  const snap = (await req('GET', '/api/backup', undefined, adminToken)).data.data;
  const shProd = snap.products.find(p => p.sku === 'SH-S1');
  const shLog = snap.stockLogs.find(l => l.productId === shProd.id);
  assert.equal(shLog.wh, sharedWh.id);
  assert.equal(shLog.storeId, store1.id, 'Shared warehouse import log MUST attribute storeId to acting store1');

  // 数据隔离：一店可见该流水，二店不可见
  const d1 = (await req('GET', '/api/data', undefined, t1)).data;
  const d2 = (await req('GET', '/api/data', undefined, t2)).data;
  assert.ok((d1.stockLogs || d1.data?.stockLogs || []).some(l => l.productId === shProd.id));
  assert.ok(!(d2.stockLogs || d2.data?.stockLogs || []).some(l => l.productId === shProd.id));

  // 一店未选仓（DEFAULT_WH 不在一店范围）-> 403；选二店仓 -> 403
  assert.equal((await req('POST', '/api/products/import', {
    rows: [{ sku: 'NOSC-1', name: '未选仓', unit: '个', stock: 3 }],
  }, t1)).status, 403);
  assert.equal((await req('POST', '/api/products/import', {
    wh: store2.id,
    rows: [{ sku: 'CROSS-1', name: '越权二店', unit: '个', stock: 3 }],
  }, t1)).status, 403);
});

test('P2-1: importPreview 预览校验与后端 importProducts 完全一致（歧义/不存在/停用/越权/小数开关）', () => {
  let modalHtml = '';
  const ctx = {
    META: { defaultWh: 'w1' },
    db: {
      settings: { productMasterOnly: false },
      warehouses: [
        { id: 'w1', name: '主仓', code: 'M1' },
        { id: 'w2', name: '重名仓', code: 'DA' },
        { id: 'w3', name: '重名仓', code: 'DB' },
        { id: 'w4', name: '停用仓', code: 'OFF', archived: true },
        { id: 'w5', name: '二店仓', code: 'S2' },
        { id: 'w6', name: '共享仓', code: 'SH', shared: true },
      ],
      products: [
        { id: 'p_dec', sku: 'EXIST-DEC', name: '小数品', dec: true, stock: 1.5, wh: { w1: 1.5 }, cost: 10 },
      ],
    },
    whs: () => ctx.db.warehouses.filter(w => w.id !== 'w5' && !w.archived), // non-admin without w5
    isAdmin: () => false,
    canCost: () => true,
    canSalePrice: () => true,
    modalHead: t => t,
    badge: (t, c) => `[${c}:${t}]`,
    esc: s => String(s ?? ''),
    openModal: h => { modalHtml = h; },
    $: () => ({ innerHTML: '', checked: false }),
    toast: () => {},
    textToUnits: () => [],
    Array, Object, Set, Map, Number, String, Math, JSON,
  };
  vm.createContext(ctx);
  vm.runInContext(extractFn('importPreview'), ctx);

  ctx.importPreview([
    { _row: 2, sku: 'R1', name: '歧义仓', stock: 1, wh: '重名仓' },
    { _row: 3, sku: 'R2', name: '无此仓', stock: 1, wh: '幽灵仓' },
    { _row: 4, sku: 'R3', name: '停用仓', stock: 1, wh: '停用仓' },
    { _row: 5, sku: 'R4', name: '越权仓', stock: 1, wh: '二店仓' },
    { _row: 6, sku: 'R5', name: '默认禁小数', stock: 1.5, wh: 'w1' },
    { _row: 7, sku: 'R6', name: '超五位', dec: '是', stock: 1.23456, wh: 'w1' },
    { _row: 8, sku: 'EXIST-DEC', name: '关开关', dec: '否', wh: 'w1' },
    { _row: 9, sku: 'R8', name: '合法共享小数', dec: '是', stock: 1.2345, wh: '共享仓' },
  ], true, 'test.xlsx', false, 'w1');

  assert.ok(modalHtml.includes('错误 7'), `Expected 7 errors in preview, got: ${modalHtml.slice(0, 600)}`);
  assert.ok(modalHtml.includes('新增 1'), `Expected 1 valid add in preview`);
  assert.ok(modalHtml.includes('id="imGo" disabled'), 'Confirm button must be disabled when preview has errors');
});

test('P2-2: 工作台指标卡混合单位绝不硬加（1000kg + 1个 ≠ 1001件），空数据与同单位正常', () => {
  const view = { innerHTML: '' };
  const store = new Map();
  const src = `const DASH_MASK = '****';\n` + [
    'dashMoneyKey', 'dashMoneyVisible', 'toggleDashMoneyVisible', 'validSales', 'pageDashboard', 'catStats',
  ].map(extractFn).join('\n');

  const runDash = (products, stockLogs) => {
    const ctx = {
      ME: { id: 'u_wh', role: 'user', perms: ['dashboard', 'inv.view', 'inv.in', 'inv.out'] },
      LS: { get: (k, d) => store.has(k) ? store.get(k) : d, set: (k, v) => store.set(k, v) },
      db: {
        settings: { user: '仓管', dashboardCards: ['month_in', 'month_out', 'cum_in', 'cum_out', 'stock_qty'] },
        products, sales: [], purchases: [], stockLogs,
      },
      $: sel => sel === '#view' ? view : null,
      isAdmin: () => false,
      can: k => ctx.ME.perms.includes(k),
      canCost: () => false,
      currencyMoney: () => n => `¥${n}`,
      globalSalesMoneyK: n => `¥${n}`,
      globalCnyMoneyK: n => `¥${n}`,
      salesCurrency: () => 'CNY',
      lastMonths: () => ['2026-11', '2026-12'],
      monthKey: d => String(d || '').slice(0, 7),
      sum: (arr, fn) => arr.reduce((s, x) => s + Number(fn(x) || 0), 0),
      orderTotal: () => 0, orderCost: () => 0, unpaidOf: () => 0, lowStock: () => [],
      daysBetween: () => 1, today: () => '2026-12-28',
      kpi: (t, v, _ic, _c, s) => `<div class="kpi"><small>${t}</small><b>${v}</b>${s}</div>`,
      trendHtml: () => '', num: n => String(n), ic: () => '', esc: s => String(s ?? ''),
      byId: (a, id) => a.find(x => x.id === id), stockStatus: () => ['正常', 'green'],
      badge: t => t, orderDisplayStatus: (_, o) => o.status, mLabel: m => m, chart: () => {},
      yMoney: {}, PALETTE: ['#6366f1'], emptySvg: '', salesCost: n => n,
      Date, Math, Array, Object, Set, Map, Number, String, JSON,
    };
    vm.createContext(ctx);
    vm.runInContext(src, ctx);
    ctx.pageDashboard();
    return view.innerHTML;
  };

  // 1) 混合单位: 1000 kg + 1 个 -> 绝不能出现 1001
  const mixHtml = runDash(
    [
      { id: 'p_kg', name: '钢材', unit: 'kg', stock: 1000, safety: 0 },
      { id: 'p_pc', name: '主机', unit: '个', stock: 1, safety: 0 },
    ],
    [
      { id: 'l1', productId: 'p_kg', date: '2026-12-10', kind: '采购入库', ref: 'RK1', qty: 1000 },
      { id: 'l2', productId: 'p_pc', date: '2026-12-11', kind: '采购入库', ref: 'RK2', qty: 1 },
    ]
  );
  assert.ok(!mixHtml.includes('1001'), `Must never hard-add mixed units to 1001, got: ${mixHtml}`);
  assert.ok(mixHtml.includes('1000 kg / 1 个'), 'Must show separated units 1000 kg / 1 个');
  assert.ok(mixHtml.includes('多单位分计'), 'Must label mixed units clearly');

  // 2) 同单位: 正常合并显示
  const sameHtml = runDash(
    [{ id: 'p_kg', name: '钢材', unit: 'kg', stock: 50, safety: 0 }],
    [{ id: 'l1', productId: 'p_kg', date: '2026-12-10', kind: '采购入库', ref: 'RK1', qty: 30 }]
  );
  assert.ok(sameHtml.includes('<small>本月入库</small><b>30 kg</b>'));
  assert.ok(sameHtml.includes('<small>库存总量</small><b>50 kg</b>'));

  // 3) 空数据
  const emptyHtml = runDash([], []);
  assert.ok(emptyHtml.includes('<small>本月入库</small><b>0</b>'));
  assert.ok(!emptyHtml.includes('NaN'));
});
