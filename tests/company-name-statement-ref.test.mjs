// 回归测试：
// 1. 公司名两套存储双向同步（portal registry.db <-> 账套 erp.db settings.company）
// 2. 往来对账单关联单号展示（收发货明细 CK->SO / 应收应付 SO->CK）与两组表格统一升序排序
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
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-co-stmt-test-'));
let server, BASE, PORTAL_PORT, BASE_PORT, log = '';

function isPortFree(port) {
  return new Promise(resolve => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}
async function freePortBlock(count = 5) {
  for (let tries = 0; tries < 80; tries++) {
    const base = 36000 + Math.floor(Math.random() * 10000);
    let okBlock = true;
    for (let i = 0; i < count; i++) {
      if (!await isPortFree(base + i)) { okBlock = false; break; }
    }
    if (okBlock) return base;
  }
  throw new Error('找不到连续可用端口段');
}
async function call(token, method, url, body) {
  const r = await fetch(BASE + url, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const out = await r.json().catch(() => ({}));
  return { ...out, http: r.status };
}
async function ok(token, method, url, body) {
  const r = await call(token, method, url, body);
  assert.equal(r.http, 200, `${method} ${url} -> ${r.http} ${r.error || ''}`);
  return r;
}
const login = async (username, password, company = 'default') =>
  (await ok(null, 'POST', '/api/portal/login', { username, password, company })).token;

before(async () => {
  const block = await freePortBlock(6);
  PORTAL_PORT = block;
  BASE_PORT = block + 1;
  BASE = `http://127.0.0.1:${PORTAL_PORT}`;
  const pwd = path.join(DATA, 'admin-password');
  fs.writeFileSync(pwd, 'welcome123');
  server = spawn(process.execPath, [
    path.join(ROOT, 'src', 'portal.js'), '--data', DATA, '--port', String(PORTAL_PORT),
    '--base-port', String(BASE_PORT), '--admin-password-file', pwd,
  ], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, XERP_STATS_DELAY: '60000' } });
  server.stdout.on('data', d => { log += d; });
  server.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 120; i++) {
    try {
      const r = await fetch(BASE + '/api/ping');
      if (r.ok) return;
    } catch (e) {}
    if (i === 119) throw new Error('网关没有启动：\n' + log);
    await new Promise(r => setTimeout(r, 100));
  }
});

after(async () => {
  if (server) server.kill();
  await new Promise(r => setTimeout(r, 1200));
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch (e) {}
});

test('公司管理改名同步写入账套 settings.company，系统设置改名同步回写 registry.db', async () => {
  const token = await login('admin', 'welcome123', 'default');

  // 1. 公司管理改名默认账套 -> erp.db settings.company 同步更新
  await ok(token, 'PUT', '/api/portal/companies/default', { name: '华东总公司' });
  const d1 = await ok(token, 'GET', '/api/data');
  assert.equal(d1.settings.company, '华东总公司');

  // 2. 系统设置修改公司名 -> registry.db companies.name 同步更新
  await ok(token, 'PUT', '/api/settings', { company: '华东贸易有限公司' });
  const cos = await ok(token, 'GET', '/api/portal/companies');
  const defCo = cos.companies.find(c => c.code === 'default');
  assert.equal(defCo.name, '华东贸易有限公司');
  const reLogin = await ok(null, 'POST', '/api/portal/login', { username: 'admin', password: 'welcome123', company: 'default' });
  assert.equal(reLogin.company.name, '华东贸易有限公司');

  // 3. 新建公司并改名 -> 新账套 settings.company 同步，且不影响默认账套
  await ok(token, 'POST', '/api/portal/companies', { name: '华南分公司', code: 'south' });
  const swToken = (await ok(token, 'POST', '/api/portal/switch', { company: 'south' })).token;
  const s1 = await ok(swToken, 'GET', '/api/data');
  assert.equal(s1.settings.company, '华南分公司');

  await ok(swToken, 'PUT', '/api/portal/companies/south', { name: '华南销售中心' });
  const s2 = await ok(swToken, 'GET', '/api/data');
  assert.equal(s2.settings.company, '华南销售中心');

  // 切回默认账套确认未被污染
  const backToken = (await ok(swToken, 'POST', '/api/portal/switch', { company: 'default' })).token;
  const d2 = await ok(backToken, 'GET', '/api/data');
  assert.equal(d2.settings.company, '华东贸易有限公司');
});

test('前端改名后立即同步内存中的 db.settings.company 与顶部账套名', () => {
  assert.match(HTML, /if \(db\.settings\) db\.settings\.company = name;/);
  assert.match(HTML, /function syncPortalCompanyName\(name\)/);
  assert.match(HTML, /saveCompany:\s*async\s*\(\)\s*=>[\s\S]*syncPortalCompanyName\(name\)/);
});

function extractFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `未找到 function ${name}`);
  let i = src.indexOf('{', start), depth = 0, inStr = null, esc = false;
  for (; i < src.length; i++) {
    const ch = src[i];
    if (inStr) {
      if (esc) { esc = false; continue; }
      if (ch === '\\') { esc = true; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error(`函数 ${name} 括号未闭合`);
}

function makeStatementHarness(db, ui = { stBy: 'sale', stDateBy: 'order', stName: '星辰客户', stFrom: '2026-12-01', stTo: '2026-12-31' }) {
  const exported = [];
  const ctx = {
    db,
    ui,
    ORD: {
      sales: { db: 'sales', partyKey: 'customerId', doc: '销售单', payWord: '收款' },
      salesReturn: { db: 'salesReturns', partyKey: 'customerId', doc: '销售退货单', payWord: '退款' },
      purchase: { db: 'purchases', partyKey: 'supplierId', doc: '采购单', payWord: '付款' },
      purchaseReturn: { db: 'purchaseReturns', partyKey: 'supplierId', doc: '采购退货单', payWord: '退款' },
    },
    statementIdentity: () => null,
    normPartyName: o => o.party || '',
    prodOf: id => db.products.find(p => p.id === id) || { id, sku: '', name: '', spec: '', unit: '个', price: 0 },
    saleItem: i => ({ ...i, price: i.sale }),
    linePrice: i => Number(i.price || 0),
    lineQty: i => Number(i.qty || 0),
    lineUnit: (i, p) => i.unit || p.unit || '个',
    salesCurrency: () => 'CNY',
    currencyFor: () => 'CNY',
    convertCurrency: a => Number(a || 0),
    sum: (arr, fn) => arr.reduce((s, x) => s + Number(fn(x) || 0), 0),
    orderTotal: o => (o.items || []).reduce((s, i) => s + Number(i.qty || 0) * Number(i.price || 0), 0),
    can: () => true,
    canMoney: () => true,
    acctName: f => f.account || '现金',
    ppAllocs: p => p.allocs || [],
    esc: s => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    money: a => Number(a || 0).toFixed(2),
    snText: () => '',
    grainStatement: () => ({ rows: [], buy: 0, sale: 0, summary: 0, paid: 0 }),
    exportCSV: (filename, headers, rows) => exported.push({ filename, headers, rows }),
  };
  const code = [
    extractFn(HTML, 'statementData'),
    extractFn(HTML, 'buildFilteredStatement'),
    extractFn(HTML, 'statementHtml'),
    extractFn(HTML, 'stExport'),
  ].join('\n');
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return { ctx, exported };
}

test('往来对账单：展示关联单号（CK<->SO / RK<->PO），两组表格同日统一升序排序', () => {
  // 模拟 server.js rowid DESC 返回顺序：同日单据倒序排列（003 -> 002 -> 001）
  const db = {
    products: [{ id: 'p1', sku: 'SKU01', name: '测试配件', spec: 'M10', unit: '个', price: 100 }],
    customers: [{ id: 'c1', name: '星辰客户', openingBalance: 0 }],
    suppliers: [{ id: 's1', name: '远大供应', openingBalance: 0 }],
    sales: [
      { id: 'so3', no: 'SO20261215003', date: '2026-12-15', customerId: 'c1', status: '已完成', items: [{ productId: 'p1', qty: 3, price: 100 }] },
      { id: 'so2', no: 'SO20261215002', date: '2026-12-15', customerId: 'c1', status: '已完成', items: [{ productId: 'p1', qty: 2, price: 100 }] },
      { id: 'so1', no: 'SO20261215001', date: '2026-12-15', customerId: 'c1', status: '已完成', items: [{ productId: 'p1', qty: 1, price: 100 }] },
      { id: 'so0', no: 'SO20261210001', date: '2026-12-10', customerId: 'c1', status: '已完成', items: [{ productId: 'p1', qty: 4, price: 100 }] },
    ],
    salesReturns: [],
    purchases: [
      { id: 'po2', no: 'PO20261215002', date: '2026-12-15', supplierId: 's1', status: '已完成', items: [{ productId: 'p1', qty: 2, price: 50 }] },
      { id: 'po1', no: 'PO20261215001', date: '2026-12-15', supplierId: 's1', status: '已完成', items: [{ productId: 'p1', qty: 1, price: 50 }] },
    ],
    purchaseReturns: [],
    stockDocs: [
      { id: 'ck3', no: 'CK20261215003', dir: 'out', type: '销售出库', date: '2026-12-15', time: '15:00:00', party: '星辰客户', status: '正常', srcOrderId: 'so3', srcOrderNo: 'SO20261215003', srcOrderKind: 'sales', items: [{ productId: 'p1', qty: 3, sale: 100, price: 60 }] },
      { id: 'ck2', no: 'CK20261215002', dir: 'out', type: '销售出库', date: '2026-12-15', time: '11:00:00', party: '星辰客户', status: '正常', srcOrderId: 'so2', srcOrderNo: 'SO20261215002', srcOrderKind: 'sales', items: [{ productId: 'p1', qty: 2, sale: 100, price: 60 }] },
      { id: 'ck1', no: 'CK20261215001', dir: 'out', type: '销售出库', date: '2026-12-15', time: '09:00:00', party: '星辰客户', status: '正常', srcOrderId: 'so1', srcOrderNo: 'SO20261215001', srcOrderKind: 'sales', items: [{ productId: 'p1', qty: 1, sale: 100, price: 60 }] },
      // 一张销售单分两次出库
      { id: 'ck0b', no: 'CK20261210002', dir: 'out', type: '销售出库', date: '2026-12-10', time: '14:00:00', party: '星辰客户', status: '正常', srcOrderId: 'so0', srcOrderNo: 'SO20261210001', srcOrderKind: 'sales', items: [{ productId: 'p1', qty: 2, sale: 100, price: 60 }] },
      { id: 'ck0a', no: 'CK20261210001', dir: 'out', type: '销售出库', date: '2026-12-10', time: '10:00:00', party: '星辰客户', status: '正常', srcOrderId: 'so0', srcOrderNo: 'SO20261210001', srcOrderKind: 'sales', items: [{ productId: 'p1', qty: 2, sale: 100, price: 60 }] },
      // 采购入库
      { id: 'rk2', no: 'RK20261215002', dir: 'in', type: '采购入库', date: '2026-12-15', time: '16:00:00', party: '远大供应', status: '正常', srcOrderId: 'po2', srcOrderNo: 'PO20261215002', srcOrderKind: 'purchase', items: [{ productId: 'p1', qty: 2, price: 50 }] },
      { id: 'rk1', no: 'RK20261215001', dir: 'in', type: '采购入库', date: '2026-12-15', time: '10:00:00', party: '远大供应', status: '正常', srcOrderId: 'po1', srcOrderNo: 'PO20261215001', srcOrderKind: 'purchase', items: [{ productId: 'p1', qty: 1, price: 50 }] },
    ],
    finance: [
      { id: 'f1', date: '2026-12-15', ref: 'SO20261215001', category: '销售收款', amount: 100, account: '对公账户' },
    ],
    partyPayments: [],
  };

  const { ctx, exported } = makeStatementHarness(db);

  const plain = x => JSON.parse(JSON.stringify(x));

  // 1. 按订单日期：收发货明细与应收账款均为升序，且互带关联单号
  const dOrder = plain(ctx.statementData('星辰客户', '2026-12-01', '2026-12-31', 'sale', 'order'));
  assert.deepEqual(
    dOrder.lines.map(x => [x.o.no, x.o.srcOrderNo]),
    [
      ['CK20261210001', 'SO20261210001'],
      ['CK20261210002', 'SO20261210001'],
      ['CK20261215001', 'SO20261215001'],
      ['CK20261215002', 'SO20261215002'],
      ['CK20261215003', 'SO20261215003'],
    ]
  );
  assert.equal(dOrder.acc.length, 1);
  assert.deepEqual(
    dOrder.acc[0].ev.map(e => [e.no, e.refNo]),
    [
      ['SO20261210001', 'CK20261210001、CK20261210002'],
      ['SO20261215001', 'CK20261215001'],
      ['SO20261215002', 'CK20261215002'],
      ['SO20261215003', 'CK20261215003'],
      ['SO20261215001', ''],
    ]
  );

  // 2. 按发货/入库日期：分批出库拆分行各自关联对应出库单号且升序
  const dStock = plain(ctx.statementData('星辰客户', '2026-12-01', '2026-12-31', 'sale', 'stock'));
  assert.deepEqual(
    dStock.acc[0].ev.filter(e => e.add > 0).map(e => [e.no, e.refNo]),
    [
      ['SO20261210001', 'CK20261210001'],
      ['SO20261210001', 'CK20261210002'],
      ['SO20261215001', 'CK20261215001'],
      ['SO20261215002', 'CK20261215002'],
      ['SO20261215003', 'CK20261215003'],
    ]
  );

  // 3. 供应商应付账款同样升序并关联 RK 单号
  const dSup = plain(ctx.statementData('远大供应', '2026-12-01', '2026-12-31', 'sale', 'order'));
  assert.deepEqual(dSup.lines.map(x => [x.o.no, x.o.srcOrderNo]), [
    ['RK20261215001', 'PO20261215001'],
    ['RK20261215002', 'PO20261215002'],
  ]);
  assert.deepEqual(dSup.acc[0].ev.map(e => [e.no, e.refNo]), [
    ['PO20261215001', 'RK20261215001'],
    ['PO20261215002', 'RK20261215002'],
  ]);

  // 4. 网页渲染与打印模板：含关联单号列、正确 colspan、打印态无链接
  const webHtml = ctx.statementHtml('星辰客户', '2026-12-01', '2026-12-31', true, false);
  assert.equal((webHtml.match(/<th>关联单号<\/th>/g) || []).length, 2);
  assert.ok(webHtml.includes('data-act="orderView" data-id="sales|so1">SO20261215001</a>'));
  assert.ok(webHtml.includes('<td>CK20261210001、CK20261210002</td>'));
  assert.ok(webHtml.includes('<td colspan="8" class="r"><b>合计</b></td>'));
  assert.ok(webHtml.includes('<td colspan="7"><b>期初余额</b></td>'));
  assert.ok(webHtml.includes('<td colspan="7"><b>期末余额</b></td>'));

  const printHtml = ctx.statementHtml('星辰客户', '2026-12-01', '2026-12-31', true, true);
  assert.equal((printHtml.match(/<th>关联单号<\/th>/g) || []).length, 2);
  assert.ok(!printHtml.includes('data-act="orderView"'));
  assert.ok(printHtml.includes('<td>SO20261215001</td>'));
  assert.ok(printHtml.includes('<td>CK20261215001</td>'));

  // 5. CSV 导出含双日期列与关联单号列
  ctx.stExport();
  assert.equal(exported.length, 1);
  assert.equal(exported[0].headers[0], '销售/订单日期');
  assert.equal(exported[0].headers[1], '出/入库日期');
  assert.equal(exported[0].headers[2], '单号');
  assert.equal(exported[0].headers[3], '关联单号');
  assert.equal(exported[0].rows[2][2], 'CK20261215001');
  assert.equal(exported[0].rows[2][3], 'SO20261215001');
});
