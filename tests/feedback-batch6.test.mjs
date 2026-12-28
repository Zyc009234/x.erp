import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-fb6-'));
const PORT = 18916;
let srv, token = '', whToken = '';

async function req(method, p, body, tk = token) {
  const res = await fetch(`http://127.0.0.1:${PORT}${p}`, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(tk ? { Authorization: 'Bearer ' + tk } : {})
    },
    body: body !== undefined ? JSON.stringify(body) : undefined
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: res.status, json, text };
}

before(async () => {
  srv = spawn(process.execPath, [path.join(ROOT, 'src/server.js'), '--port', String(PORT), '--data', DATA], {
    env: { ...process.env, XERP_ADMIN_PASSWORD: 'admin123', TZ: 'Asia/Shanghai' }
  });
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/api/ping`); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 150));
  }
  const login = await req('POST', '/api/login', { username: 'admin', password: 'admin123' }, '');
  assert.equal(login.status, 200);
  token = login.json.token;
  await req('PUT', '/api/settings', {
    modules: ['products', 'inventory', 'sales', 'purchase', 'finance', 'reports', 'production', 'bom', 'contracts', 'accounting']
  });
  // 创建仓库角色账号用于测试 #215 隐藏价格
  const u = await req('POST', '/api/users', { username: 'wh_test', password: 'password123', name: '仓管测试', roleId: 'r_wh_mgr' });
  assert.equal(u.status, 200, JSON.stringify(u.json));
  const wl = await req('POST', '/api/login', { username: 'wh_test', password: 'password123' }, '');
  assert.equal(wl.status, 200);
  whToken = wl.json.token;
});

after(() => {
  try { srv?.kill(); } catch {}
  try { fs.rmSync(DATA, { recursive: true, force: true }); } catch {}
});

test('#211 销售订单支持客户订单号/外部单号保存与读取', async () => {
  const data = (await req('GET', '/api/data')).json.data;
  const cust = data.customers[0], prod = data.products[0];
  const so = await req('POST', '/api/orders/sales', {
    partyId: cust.id, date: '2026-12-06', customerOrderNo: 'CUST-PO-9988',
    items: [{ productId: prod.id, qty: 2, price: 100 }]
  });
  assert.equal(so.status, 200, JSON.stringify(so.json));
  assert.equal(so.json.customerOrderNo, 'CUST-PO-9988');
});

test('#215 开启出入库单隐藏价格后，非管理员看不到入库/出库单价格', async () => {
  const prod = (await req('GET', '/api/data')).json.data.products[0];
  const doc = await req('POST', '/api/stockdocs', {
    dir: 'out', type: '销售出库', date: '2026-12-06',
    items: [{ productId: prod.id, qty: 1, sale: 188 }]
  });
  assert.equal(doc.status, 200, JSON.stringify(doc.json));

  // 开启全局隐藏价格开关
  const s = await req('PUT', '/api/settings', { hideStockDocPrice: true });
  assert.equal(s.status, 200);

  const whData = await req('GET', '/api/data', undefined, whToken);
  const masked = whData.json.data.stockDocs.find(d => d.id === doc.json.id);
  assert.ok(masked);
  assert.equal(masked.items[0].sale, undefined);
  assert.equal(masked.items[0].price, undefined);

  // 关闭开关恢复
  await req('PUT', '/api/settings', { hideStockDocPrice: false });
});

test('#209 销售订单审核流程：开启后新建为待审核，未审禁止发货，审核通过后可发货', async () => {
  await req('PUT', '/api/settings', { salesApproval: true });
  const data = (await req('GET', '/api/data')).json.data;
  const cust = data.customers[0], prod = data.products[0];

  const so = await req('POST', '/api/orders/sales', {
    partyId: cust.id, date: '2026-12-06',
    items: [{ productId: prod.id, qty: 1, price: 120 }]
  });
  assert.equal(so.status, 200);
  assert.equal(so.json.status, '待审核');

  // 未审核直接发货应被拒绝
  const badShip = await req('POST', `/api/orders/sales/${so.json.id}/ship`, {});
  assert.equal(badShip.status, 400);

  // 审核通过 → 状态变为待发货
  const app = await req('POST', `/api/orders/sales/${so.json.id}/approve`, {});
  assert.equal(app.status, 200, JSON.stringify(app.json));
  assert.equal(app.json.status, '待发货');

  // 合同预览支持 itemsTable 表格变量
  const prev = await req('POST', `/api/orders/sales/${so.json.id}/contract-preview`, {});
  assert.equal(prev.status, 200);

  await req('PUT', '/api/settings', { salesApproval: false });
});

test('#209 财务三大报表接口（利润表 / 资产负债表 / 现金流量表）平衡校验', async () => {
  const book = await req('POST', '/api/accounting/books', { code: 'FB6', name: '三大报表测试账簿', startDate: '2026-12-01', segregation: false, idempotencyKey: 'fb6-book-001' });
  assert.equal(book.status, 200, JSON.stringify(book.json));
  const bid = book.json.id;
  const per = await req('POST', `/api/accounting/books/${bid}/periods`, { start: '2026-12-01', end: '2026-12-31', idempotencyKey: 'fb6-per-1' });
  assert.equal(per.status, 200, JSON.stringify(per.json));
  // 录入一笔销售收入收款凭证（借 1002 银行存款 1000，贷 6001 主营业务收入 1000）
  const v = await req('POST', `/api/accounting/books/${bid}/vouchers`, {
    date: '2026-12-06', kind: 'manual', summary: '收到销售款', idempotencyKey: 'fb6-voucher-001',
    lines: [
      { subjectCode: '1002', debitCents: 100000, creditCents: 0 },
      { subjectCode: '6001', debitCents: 0, creditCents: 100000 }
    ]
  });
  assert.equal(v.status, 200, JSON.stringify(v.json));
  const aud = await req('POST', '/api/users', { username: 'gl_aud', password: 'password123', name: '财务审核', roleId: 'admin' });
  assert.equal(aud.status, 200, JSON.stringify(aud.json));
  const audTk = (await req('POST', '/api/login', { username: 'gl_aud', password: 'password123' }, '')).json.token;
  const app = await req('POST', `/api/accounting/vouchers/${v.json.id}/actions/approve`, { version: v.json.version, idempotencyKey: 'fb6-vapprove-001' }, audTk);
  assert.equal(app.status, 200, JSON.stringify(app.json));
  const post = await req('POST', `/api/accounting/vouchers/${v.json.id}/actions/post`, { version: app.json.version, idempotencyKey: 'fb6-vpost-001' }, audTk);
  assert.equal(post.status, 200, JSON.stringify(post.json));

  const st = await req('GET', `/api/accounting/books/${bid}/statements?from=2026-12-01&to=2026-12-31`);
  assert.equal(st.status, 200, JSON.stringify(st.json));
  assert.equal(st.json.income.revenueCents, 100000);
  assert.equal(st.json.income.netProfitCents, 100000);
  assert.equal(st.json.balance.totalAssetsCents, 100000);
  assert.equal(st.json.balance.balanced, true);
  assert.equal(st.json.cashflow.opInCents, 100000);
  assert.equal(st.json.cashflow.endingCashCents, 100000);
});

test('#219 外协加工管理：新建 → 发料出库 → 收货入库 → 加工费结算，以及未发料单安全删除', async () => {
  const data = (await req('GET', '/api/data')).json.data;
  const sup = data.suppliers[0];
  const matRes = await req('POST', '/api/products', { name: '外协原料A', unit: '个', cost: 10, price: 20, stock: 50 });
  const finRes = await req('POST', '/api/products', { name: '外协成品B', unit: '个', cost: 1, price: 80, stock: 0 });
  assert.equal(matRes.status, 200, JSON.stringify(matRes.json));
  assert.equal(finRes.status, 200, JSON.stringify(finRes.json));
  const mat = matRes.json, fin = finRes.json;
  await req('PUT', `/api/products/${fin.id}/bom`, { lines: [{ productId: mat.id, qty: 2 }] });

  // 新建外协单（10件成品，需20个原料，加工单价 15 元 = 150 元）
  const os = await req('POST', '/api/outsource-orders', {
    supplierId: sup.id, productId: fin.id, qty: 10, unitFee: 15, date: '2026-12-06'
  });
  assert.equal(os.status, 200, JSON.stringify(os.json));
  assert.equal(os.json.totalFee, 150);
  assert.equal(os.json.materials[0].qty, 20);

  // 发料出库
  assert.equal((await req('POST', '/api/outsource-orders/'+os.json.id+'/receive', {})).status,400);
  const iss = await req('POST', `/api/outsource-orders/${os.json.id}/issue`, {});
  assert.equal(iss.status, 200, JSON.stringify(iss.json));
  assert.equal(iss.json.status, '加工中');
  assert.equal(iss.json.issueCost, 200);

  // 收货入库（单位成本 = (200 + 150) / 10 = 35）
  const rcv = await req('POST', `/api/outsource-orders/${os.json.id}/receive`, {});
  assert.equal(rcv.status, 200, JSON.stringify(rcv.json));
  assert.equal(rcv.json.status, '已收货');
  assert.equal(rcv.json.unitCost, 35);

  // 加工费结算
  const pay = await req('POST', `/api/outsource-orders/${os.json.id}/pay`, { amount: 150, date: '2026-12-06' });
  assert.equal(pay.status, 200, JSON.stringify(pay.json));
  assert.equal(pay.json.status, '已结算');

  // 确认 GET /api/data 下发 outsourceOrders 且成品库存为 10、原料库存为 30
  const afterData = (await req('GET', '/api/data')).json.data;
  assert.ok(afterData.outsourceOrders.some(x => x.id === os.json.id));
  assert.equal(afterData.products.find(p => p.id === fin.id).stock, 10);
  assert.equal(afterData.products.find(p => p.id === mat.id).stock, 30);

  // 未发料单据可安全删除
  assert.equal(afterData.products.find(p=>p.id===fin.id).cost,35);
  assert.equal(afterData.stockDocs.find(d=>d.id===rcv.json.receiptDocId).srcOrderId,os.json.id);
  const os2 = await req('POST', '/api/outsource-orders', { supplierId: sup.id, productId: fin.id, qty: 2, unitFee: 10 });
  const delRes = await req('DELETE', `/api/outsource-orders/${os2.json.id}`);
  assert.equal(delRes.status, 200);
});

test('#208 日报表与 #216 条码生成/扫码查单前端钩子存在', () => {
  const html = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');
  assert.ok(html.includes('function pageDailyReport()'));
  assert.ok(html.includes('function code128Svg('));
  assert.ok(html.includes('function printDocBarcode('));
  assert.ok(html.includes('function openDocByScan('));
});

test('纯仓管员无报表/客户/销售权限也能关联待发货销售单出库且不泄露价格与客户隐私', async () => {
  const u = await req('POST', '/api/users', { username: 'wh_clerk', password: 'password123', name: '纯仓管', roleId: 'r_wh' });
  assert.equal(u.status, 200, JSON.stringify(u.json));
  const clerkTk = (await req('POST', '/api/login', { username: 'wh_clerk', password: 'password123' }, '')).json.token;

  const data = (await req('GET', '/api/data')).json.data;
  const cust = data.customers[0], prod = data.products[0];
  const so = await req('POST', '/api/orders/sales', {
    partyId: cust.id, date: '2026-12-06',
    items: [{ productId: prod.id, qty: 2, price: 299 }]
  });
  assert.equal(so.status, 200, JSON.stringify(so.json));
  assert.equal(so.json.status, '待发货');

  const clerkData = (await req('GET', '/api/data', undefined, clerkTk)).json.data;
  const hit = clerkData.sales.find(o => o.id === so.json.id);
  assert.ok(hit, '纯仓管员应能看到待发货销售单以便出库关联');
  assert.equal(hit.items[0].price, undefined, '不应暴露销售单价');
  assert.equal(hit.items[0].cost, undefined, '不应暴露成本价');
  const cHit = clerkData.customers.find(c => c.id === cust.id);
  assert.ok(cHit && cHit.name === cust.name, '应带出客户名称');
  assert.equal(cHit.phone, undefined, '不应暴露客户电话');
  assert.equal(cHit.openingBalance, undefined, '不应暴露客户期初余额');

  // 仓管员可直接关联该销售单开出库单
  const cnToday = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  const outDoc = await req('POST', '/api/stockdocs', {
    dir: 'out', type: '销售出库', date: cnToday, party: cust.name,
    srcOrderId: so.json.id, srcOrderKind: 'sales',
    items: [{ productId: prod.id, qty: 2 }]
  }, clerkTk);
  assert.equal(outDoc.status, 200, JSON.stringify(outDoc.json));
});

test('采购提交与审批权限拆分：普通采购员不能自审采购单，独立审核角色可审核/反审核，请购审批角色不能建单但可审批', async () => {
  const rBuyer = await req('POST', '/api/roles', { name: '普通采购员', perms: ['purchase', 'purchase.request', 'prod.view'] });
  const rApprover = await req('POST', '/api/roles', { name: '采购审批主管', perms: ['purchase.approve', 'purchase.request.approve'] });
  assert.equal(rBuyer.status, 200, JSON.stringify(rBuyer.json));
  assert.equal(rApprover.status, 200, JSON.stringify(rApprover.json));

  await req('POST', '/api/users', { username: 'po_buyer', password: 'password123', name: '采购员', roleId: rBuyer.json.id });
  await req('POST', '/api/users', { username: 'po_mgr', password: 'password123', name: '采购主管', roleId: rApprover.json.id });
  const buyerTk = (await req('POST', '/api/login', { username: 'po_buyer', password: 'password123' }, '')).json.token;
  const mgrTk = (await req('POST', '/api/login', { username: 'po_mgr', password: 'password123' }, '')).json.token;

  const data = (await req('GET', '/api/data')).json.data;
  const sup = data.suppliers[0], prod = data.products[0];
  const cnToday = new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);

  // 1) 采购单：采购员可建单，不能审核；采购主管可审核与反审核
  const po = await req('POST', '/api/orders/purchase', { partyId: sup.id, date: cnToday, items: [{ productId: prod.id, qty: 3, price: 50 }] }, buyerTk);
  assert.equal(po.status, 200, JSON.stringify(po.json));
  const selfApp = await req('POST', `/api/orders/purchase/${po.json.id}/approve`, {}, buyerTk);
  assert.equal(selfApp.status, 403);
  const mgrApp = await req('POST', `/api/orders/purchase/${po.json.id}/approve`, {}, mgrTk);
  assert.equal(mgrApp.status, 200, JSON.stringify(mgrApp.json));
  assert.equal(mgrApp.json.status, '已审核');
  const mgrUnapp = await req('POST', `/api/orders/purchase/${po.json.id}/unapprove`, {}, mgrTk);
  assert.equal(mgrUnapp.status, 200, JSON.stringify(mgrUnapp.json));
  assert.equal(mgrUnapp.json.status, '待审核');

  // 2) 采购申请：纯请购审批主管不能新建申请(403)，但可审批采购员提交的申请
  const badPr = await req('POST', '/api/purchase-requests', { purpose: '测试越权新建', date: cnToday, idempotencyKey: 'fb6-pr-bad-001', items: [{ productId: prod.id, qty: 1 }] }, mgrTk);
  assert.equal(badPr.status, 403);
  const pr = await req('POST', '/api/purchase-requests', { purpose: '正常请购', date: cnToday, idempotencyKey: 'fb6-pr-ok-001', items: [{ productId: prod.id, qty: 2 }] }, buyerTk);
  assert.equal(pr.status, 200, JSON.stringify(pr.json));
  const sub = await req('POST', `/api/purchase-requests/${pr.json.id}/actions/submit`, { version: pr.json.version, idempotencyKey: 'fb6-pr-sub-001', steps: [{ name: '主管审批', approvers: ['po_mgr'], mode: 'all' }] }, buyerTk);
  assert.equal(sub.status, 200, JSON.stringify(sub.json));
  const prApp = await req('POST', `/api/purchase-requests/${pr.json.id}/actions/approve`, { version: sub.json.version, idempotencyKey: 'fb6-pr-app-001' }, mgrTk);
  assert.equal(prApp.status, 200, JSON.stringify(prApp.json));
  assert.equal(prApp.json.status, '批准');
});

test('商品导入支持整数与显式开启小数期初库存/安全库存，未开启小数拒绝静默写入', async () => {
  const silentReject = await req('POST', '/api/products/import', {
    rows: [{ sku: 'IMP-SILENT-REJECT', name: '未开小数大米', unit: '公斤', cost: 5.5, price: 8, stock: 100.5, safety: 10.25 }],
    update: true
  });
  assert.equal(silentReject.status, 400);

  const res = await req('POST', '/api/products/import', {
    rows: [
      { sku: 'IMP-INT-01', name: '整数商品', unit: '个', cost: 10, price: 20, stock: 100, safety: 10 },
      { sku: 'IMP-DEC-01', name: '散装大米', unit: '公斤', dec: '是', cost: 5.5, price: 8, stock: 100.5, safety: 10.25 }
    ],
    update: true
  });
  assert.equal(res.status, 200, JSON.stringify(res.json));
  assert.equal(res.json.created, 2);

  const data = (await req('GET', '/api/data')).json.data;
  const pInt = data.products.find(p => p.sku === 'IMP-INT-01');
  const pDec = data.products.find(p => p.sku === 'IMP-DEC-01');
  assert.equal(pInt.stock, 100);
  assert.equal(pInt.safety, 10);
  assert.ok(!pInt.dec);
  assert.equal(pDec.stock, 100.5);
  assert.equal(pDec.safety, 10.25);
  assert.equal(pDec.dec, true);

  // 负数期初仍应被拒绝
  const bad = await req('POST', '/api/products/import', {
    rows: [{ sku: 'IMP-BAD-01', name: '负数商品', unit: '公斤', dec: '是', stock: -1.5 }],
    update: true
  });
  assert.equal(bad.status, 400);
});
