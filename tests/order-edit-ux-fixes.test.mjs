// 回归测试：
// 1. 缺陷一「订单行标识重复」：编辑删行再加行不按位置继承旧 lineId；真重复报错指明具体冲突行号
// 2. 缺陷二「订单已变化，请刷新」：附件/签字/收付款不触发 version 递增；GET 单据拉最新；真冲突返回变更详情并支持保留草稿重试
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-order-ux-test-'));
let server, BASE, token, log = '';

// 1x1 有效 PNG base64
const TINY_PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

async function req(method, url, body) {
  const r = await fetch(BASE + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await r.json().catch(() => ({}));
  return { status: r.status, data };
}

async function ok(method, url, body) {
  const r = await req(method, url, body);
  assert.equal(r.status, 200, `${method} ${url} -> ${r.status} ${r.data?.error || ''}`);
  return r.data;
}

before(async () => {
  const port = await freePort();
  BASE = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [
    path.join(ROOT, 'src', 'server.js'), '--data', DATA, '--port', String(port), '--host', '127.0.0.1',
  ], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, XERP_STATS_DELAY: '60000' } });
  server.stdout.on('data', d => { log += d; });
  server.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(BASE + '/api/ping');
      if (r.ok) break;
    } catch (e) {}
    if (i === 119) throw new Error('服务未启动：\n' + log);
    await new Promise(r => setTimeout(r, 100));
  }
  const login = await ok('POST', '/api/login', { username: 'admin', password: 'admin123' });
  token = login.token;
  await ok('PUT', '/api/settings', { modules: ['dashboard', 'inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'] });
});

after(async () => {
  if (server) server.kill();
  await new Promise(r => setTimeout(r, 800));
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch (e) {}
});

test('缺陷一：编辑订单删行再加行生成新 lineId 不撞号，真重复时报错指出冲突行号', async () => {
  const p1 = await ok('POST', '/api/products', { name: '螺丝A', sku: 'L-A', unit: '个', price: 10, cost: 5 });
  const p2 = await ok('POST', '/api/products', { name: '螺母B', sku: 'L-B', unit: '个', price: 20, cost: 10 });
  const p3 = await ok('POST', '/api/products', { name: '垫片C', sku: 'L-C', unit: '个', price: 30, cost: 15 });
  const cust = await ok('POST', '/api/customers', { name: '行号测试客户' });

  const created = await ok('POST', '/api/orders/sales', {
    partyId: cust.id,
    date: '2026-12-15',
    items: [
      { productId: p1.id, qty: 1, price: 10 },
      { productId: p2.id, qty: 2, price: 20 },
    ],
  });
  assert.equal(created.items.length, 2);
  const line2Id = created.items[1].lineId;
  assert.ok(line2Id);

  // 删除第 1 行（A），保留第 2 行（B，带 line2Id），在末尾新增一行（C，无 lineId）
  // 旧逻辑会按位置 index=1 给 C 继承旧 items[1].lineId (= line2Id)，导致与第 1 行 B 撞号
  const edited = await ok('PUT', `/api/orders/sales/${created.id}`, {
    version: created.version,
    partyId: cust.id,
    date: '2026-12-15',
    items: [
      { productId: p2.id, qty: 2, price: 20, lineId: line2Id },
      { productId: p3.id, qty: 3, price: 30 },
    ],
  });
  assert.equal(edited.items.length, 2);
  assert.equal(edited.items[0].lineId, line2Id);
  assert.ok(edited.items[1].lineId);
  assert.notEqual(edited.items[1].lineId, line2Id, '新行必须生成新的 lineId');

  // 故意传入第 1 行与第 3 行相同的 lineId -> 报错明确指出第 1 行与第 3 行冲突
  const dup = await req('PUT', `/api/orders/sales/${created.id}`, {
    version: edited.version,
    partyId: cust.id,
    date: '2026-12-15',
    items: [
      { productId: p1.id, qty: 1, price: 10, lineId: 'dup-id-99' },
      { productId: p2.id, qty: 2, price: 20, lineId: line2Id },
      { productId: p3.id, qty: 3, price: 30, lineId: 'dup-id-99' },
    ],
  });
  assert.equal(dup.status, 400);
  assert.match(dup.data.error, /订单行标识重复/);
  assert.match(dup.data.error, /第 1 行与第 3 行冲突/);
  assert.match(dup.data.error, /dup-id-99/);
});

test('缺陷二：附件/签字/收付款不触发 version 锁；GET 拉最新；真冲突提示变更详情并支持保留草稿重试', async () => {
  const p = await ok('POST', '/api/products', { name: '版本锁测试品', sku: 'V-01', unit: '个', price: 100, cost: 50 });
  const cust = await ok('POST', '/api/customers', { name: '版本锁客户' });
  const sup = await ok('POST', '/api/suppliers', { name: '版本锁供应商' });

  const so = await ok('POST', '/api/orders/sales', {
    partyId: cust.id,
    date: '2026-12-15',
    remark: '初始备注',
    items: [{ productId: p.id, qty: 2, price: 100 }],
  });
  const po = await ok('POST', '/api/orders/purchase', {
    partyId: sup.id,
    date: '2026-12-15',
    items: [{ productId: p.id, qty: 2, price: 50 }],
  });
  const vSo0 = so.version;
  const vPo0 = po.version;

  // 1. 销售单传附件、签字、收款、改收款、删收款、往来收款、删往来收款 -> 均不 bump version
  const upImg = await ok('POST', `/api/orders/sales/${so.id}/images`, { data: TINY_PNG });
  assert.equal((await ok('GET', `/api/orders/sales/${so.id}`)).version, vSo0);

  await ok('PUT', `/api/orders/sales/${so.id}/signature`, { signature: TINY_PNG });
  assert.equal((await ok('GET', `/api/orders/sales/${so.id}`)).version, vSo0);

  const payRes = await ok('POST', `/api/orders/sales/${so.id}/pay`, { amount: 50, date: '2026-12-15' });
  assert.equal(payRes.version, vSo0);
  assert.ok(payRes.lastFinanceId);

  const editPayRes = await ok('PUT', `/api/orders/sales/${so.id}/pays/${payRes.lastFinanceId}`, { amount: 60, date: '2026-12-15' });
  assert.equal(editPayRes.version, vSo0);

  const delPayRes = await ok('DELETE', `/api/orders/sales/${so.id}/pays/${payRes.lastFinanceId}`);
  assert.equal(delPayRes.version, vSo0);

  const pp = await ok('POST', '/api/party-payments', { partyType: 'customer', partyId: cust.id, orderId: so.id, amount: 40, date: '2026-12-15' });
  assert.equal((await ok('GET', `/api/orders/sales/${so.id}`)).version, vSo0);

  await ok('DELETE', `/api/party-payments/${pp.id}`);
  assert.equal((await ok('GET', `/api/orders/sales/${so.id}`)).version, vSo0);

  // 采购单传/删附件 -> 不 bump version
  const poImg = await ok('POST', `/api/orders/purchase/${po.id}/images`, { data: TINY_PNG });
  assert.equal((await ok('GET', `/api/orders/purchase/${po.id}`)).version, vPo0);
  await ok('DELETE', `/api/orders/purchase/${po.id}/images/${poImg.key}`);
  assert.equal((await ok('GET', `/api/orders/purchase/${po.id}`)).version, vPo0);

  // 用最初打开编辑时的旧 version (vSo0) 保存销售单修改 -> 成功，且并发上传的附件和签字完整保留
  const savedAfterSideEffects = await ok('PUT', `/api/orders/sales/${so.id}`, {
    version: vSo0,
    partyId: cust.id,
    date: '2026-12-15',
    remark: '同事已传附件和签字后仍可保存',
    items: [{ productId: p.id, qty: 2, price: 100, lineId: so.items[0].lineId }],
  });
  assert.equal(savedAfterSideEffects.version, vSo0 + 1);
  assert.deepEqual(savedAfterSideEffects.imgs, [upImg.key]);
  assert.ok(savedAfterSideEffects.signature);

  // 2. 真正的明细/单据修改会递增 version；另一人拿旧 version 提交触发 409 并返回具体变化内容与最新版
  const conflict = await req('PUT', `/api/orders/sales/${so.id}`, {
    version: vSo0,
    partyId: cust.id,
    date: '2026-12-15',
    remark: '用户本地草稿备注',
    items: [{ productId: p.id, qty: 5, price: 100, lineId: so.items[0].lineId }],
  });
  assert.equal(conflict.status, 409);
  assert.equal(conflict.data.code, 'ORDER_VERSION_CONFLICT');
  assert.equal(conflict.data.latestVersion, savedAfterSideEffects.version);
  assert.equal(conflict.data.latest.remark, '同事已传附件和签字后仍可保存');
  assert.match(conflict.data.error, /订单已变化/);
  assert.match(conflict.data.error, /修改销售单/);
  assert.match(conflict.data.error, /当前状态「待发货」/);

  // 3. 保留用户草稿、同步 latestVersion 后重试保存 -> 成功
  const retried = await ok('PUT', `/api/orders/sales/${so.id}`, {
    version: conflict.data.latestVersion,
    partyId: cust.id,
    date: '2026-12-15',
    remark: '用户本地草稿备注',
    items: [{ productId: p.id, qty: 5, price: 100, lineId: so.items[0].lineId }],
  });
  assert.equal(retried.remark, '用户本地草稿备注');
  assert.equal(retried.items[0].qty, 5);
  assert.equal(retried.version, savedAfterSideEffects.version + 1);
});

test('前端：打开编辑先拉最新单据，冲突时展示详情并提供保留草稿重试按钮', () => {
  assert.match(HTML, /orderEdit:\s*async\s*v\s*=>[\s\S]*api\('GET',\s*`\/api\/orders\/\$\{k\}\/\$\{id\}`\)/);
  assert.match(HTML, /id="oConflictBox"/);
  assert.match(HTML, /ORDER_VERSION_CONFLICT/);
  assert.match(HTML, /id="oConflictRetry">保留当前修改并重试保存/);
  assert.match(HTML, /id="oConflictReload">加载最新版（放弃当前修改）/);
});

test('追加项：采购订单导出明细入口、列结构与数据格式对齐销售单', () => {
  assert.match(HTML, /kind==='purchase'[\s\S]*data-act="exportPurchaseDetail"[^>]*>\$\{ic\('download'\)\}导出明细<\/button>/);
  assert.match(HTML, /exportPurchaseDetail:\s*\(\)\s*=>\s*exportPurchaseDetailCsv\(\)/);

  const start = HTML.indexOf('function exportPurchaseDetailCsv()');
  assert.ok(start >= 0);
  let i = HTML.indexOf('{', start), depth = 0, inStr = null, esc = false;
  for (; i < HTML.length; i++) {
    const ch = HTML[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) break; }
  }
  const fnCode = HTML.slice(start, i + 1);

  const exported = [], toasts = [];
  const db = {
    products: [
      { id: 'p1', sku: 'SKU-P1', name: '镀锌钢管', spec: 'DN25', unit: '米' },
      { id: 'p2', sku: 'SKU-P2', name: '法兰盘', spec: 'PN16', unit: '个' },
    ],
    suppliers: [{ id: 's1', name: '北方五金厂' }],
    purchases: [
      {
        id: 'po1', no: 'PO20261215001', date: '2026-12-15', supplierId: 's1', handler: '王采购',
        paid: 150, status: '已入库', remark: '加急单',
        items: [
          { productId: 'p1', qty: 10, uqty: 2, unit: '捆', rate: 5, price: 12, uprice: 60, lineDiscount: 10, note: '表面防锈' },
          { productId: 'p2', qty: 4, price: 25, lineDiscount: 0, note: '' },
        ],
      },
    ],
  };
  const ctx = {
    db,
    lists: {},
    today: () => '2026-12-15',
    partyName: (k, o) => db.suppliers.find(s => s.id === o.supplierId)?.name || '',
    orderTotal: o => o.items.reduce((s, it) => s + it.qty * it.price - (it.lineDiscount || 0), 0),
    orderDisplayStatus: (k, o) => o.status,
    prodOf: id => db.products.find(p => p.id === id) || {},
    lineQty: it => it.uqty ?? it.qty,
    linePrice: it => it.uprice ?? it.price,
    lineUnit: (it, p) => it.unit || p.unit || '个',
    toast: (msg, type) => toasts.push({ msg, type }),
    exportCSV: (filename, headers, rows) => exported.push({ filename, headers, rows }),
  };
  vm.createContext(ctx);
  vm.runInContext(fnCode, ctx);

  // 1. 正常导出：每行明细独立成行，列与销售单导出明细对齐
  ctx.exportPurchaseDetailCsv();
  assert.equal(exported.length, 1);
  assert.equal(exported[0].filename, '采购订单商品明细_2026-12-15');
  assert.deepEqual(
    JSON.parse(JSON.stringify(exported[0].headers)),
    ['订单号', '日期', '供应商', '采购员', '商品编码', '商品名称', '规格', '数量', '单位', '单价', '行金额', '订单总额', '已付款', '状态', '备注']
  );
  assert.deepEqual(
    JSON.parse(JSON.stringify(exported[0].rows)),
    [
      ['PO20261215001', '2026-12-15', '北方五金厂', '王采购', 'SKU-P1', '镀锌钢管', 'DN25', 2, '捆', '60.00', '110.00', '210.00', '150.00', '已入库', '加急单；表面防锈'],
      ['PO20261215001', '2026-12-15', '北方五金厂', '王采购', 'SKU-P2', '法兰盘', 'PN16', 4, '个', '25.00', '100.00', '210.00', '150.00', '已入库', '加急单'],
    ]
  );

  // 2. 筛选为空时提示「暂无可导出的采购订单明细」且不触发下载
  ctx.lists.purchase = { last: [] };
  ctx.exportPurchaseDetailCsv();
  assert.equal(exported.length, 1);
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0].msg, '暂无可导出的采购订单明细');
});
