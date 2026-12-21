import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

async function createServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-inv-badge-'));
  const port = 24100 + Math.floor(Math.random() * 800);
  const child = spawn(process.execPath, [path.join(ROOT, 'src/server.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    cwd: ROOT,
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_ADMIN_PASSWORD: 'TestPassword123!' },
    stdio: 'ignore',
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${baseUrl}/`);
      if (r.ok) break;
    } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  return {
    baseUrl,
    close: async () => {
      child.kill('SIGTERM');
      await new Promise(r => setTimeout(r, 150));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function jsonReq(baseUrl, method, urlPath, body = null, token = '') {
  const res = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers: {
      ...(body != null ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body != null ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data };
}

async function login(baseUrl, username = 'admin', password = 'TestPassword123!') {
  const r = await jsonReq(baseUrl, 'POST', '/api/login', { username, password });
  assert.equal(r.status, 200, `login failed: ${JSON.stringify(r)}`);
  return r.data;
}

function extractFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `missing function ${name}`);
  let i = src.indexOf('{', start), depth = 0, inS = false, inD = false, inT = false, esc = false;
  for (; i < src.length; i++) {
    const c = src[i];
    if (esc) { esc = false; continue; }
    if (c === '\\') { esc = true; continue; }
    if (inS) { if (c === "'") inS = false; continue; }
    if (inD) { if (c === '"') inD = false; continue; }
    if (inT) { if (c === '`') inT = false; continue; }
    if (c === "'") { inS = true; continue; }
    if (c === '"') { inD = true; continue; }
    if (c === '`') { inT = true; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return src.slice(start, i + 1); }
  }
  throw new Error(`unclosed ${name}`);
}

test('#97 backend: sales/purchase full, partial, multi, void/delete, cross-period, masking & store isolation', async () => {
  const srv = await createServer();
  try {
    const admin = await login(srv.baseUrl);
    const modRes = await jsonReq(srv.baseUrl, 'PUT', '/api/settings', {
      modules: ['inventory', 'products', 'dashboard', 'sales', 'purchase', 'parties', 'finance', 'reports']
    }, admin.token);
    assert.equal(modRes.status, 200);
    const getData = async (tok) => {
      const r = await jsonReq(srv.baseUrl, 'GET', '/api/data', null, tok);
      assert.equal(r.status, 200);
      return r.data.data || r.data;
    };
    const data0 = await getData(admin.token);
    const wh1 = data0.warehouses[0].id;

    // Create second store/warehouse for isolation check
    const wh2Res = await jsonReq(srv.baseUrl, 'POST', '/api/warehouses', { name: '二号门店', code: 'S2', isStore: true }, admin.token);
    assert.equal(wh2Res.status, 200);
    const wh2 = wh2Res.data.id;

    // Create product, customer, supplier
    const mustOk = (r, label) => { assert.equal(r.status, 200, `${label}: ${JSON.stringify(r)}`); return r.data.order || r.data.item || r.data.record || r.data.data || r.data; };
    const prod = mustOk(await jsonReq(srv.baseUrl, 'POST', '/api/products', { sku: 'INV-P1', name: '发票测试商品', unit: '台', price: 100, cost: 60 }, admin.token), 'prod');
    const cust = mustOk(await jsonReq(srv.baseUrl, 'POST', '/api/customers', { name: '开票测试客户' }, admin.token), 'cust');
    const sup = mustOk(await jsonReq(srv.baseUrl, 'POST', '/api/suppliers', { name: '收票测试供应商' }, admin.token), 'sup');

    // Create sales order (¥1000) in wh1 dated 2026-10-15, and purchase order (¥600) in wh1
    const so = mustOk(await jsonReq(srv.baseUrl, 'POST', '/api/orders/sales', {
      date: '2026-10-15', partyId: cust.id, wh: wh1, storeId: wh1,
      items: [{ productId: prod.id, qty: 10, price: 100 }]
    }, admin.token), 'so');
    const po = mustOk(await jsonReq(srv.baseUrl, 'POST', '/api/orders/purchase', {
      date: '2026-10-15', partyId: sup.id, wh: wh1, storeId: wh1,
      items: [{ productId: prod.id, qty: 10, price: 60 }]
    }, admin.token), 'po');
    // Approve PO so it is effective before registering 已收票 (per #108 H05)
    const poApp = await jsonReq(srv.baseUrl, 'POST', `/api/orders/purchase/${po.id}/approve`, {}, admin.token);
    assert.equal(poApp.status, 200, `approve po: ${JSON.stringify(poApp)}`);
    const so2 = mustOk(await jsonReq(srv.baseUrl, 'POST', '/api/orders/sales', {
      date: '2026-10-16', partyId: cust.id, wh: wh2, storeId: wh2,
      items: [{ productId: prod.id, qty: 2, price: 100 }]
    }, admin.token), 'so2');

    // 1. Draft pending invoice ('待开具') does NOT mark as invoiced
    const invDraft = (await jsonReq(srv.baseUrl, 'POST', '/api/invoices', {
      dir: 'out', status: '待开具', date: '2026-10-20', amount: 1000, taxRate: 13,
      partyId: cust.id, orderKind: 'sales', orderId: so.id
    }, admin.token)).data;
    let d = await getData(admin.token);
    let soRow = d.sales.find(x => x.id === so.id);
    assert.equal(soRow.invoiceSummary.state, 'none');
    assert.equal(soRow.invoiceSummary.label, '未开票');

    // Delete draft invoice cleanly
    const delDraft = await jsonReq(srv.baseUrl, 'DELETE', `/api/invoices/${invDraft.id}`, null, admin.token);
    assert.equal(delDraft.status, 200);

    // 2. Partial invoice (¥400 / ¥1000, cross-period date 2026-12-01)
    const inv1 = (await jsonReq(srv.baseUrl, 'POST', '/api/invoices', {
      dir: 'out', status: '已开具', invNo: '26120001', date: '2026-12-01', amount: 400, taxRate: 13,
      partyId: cust.id, orderKind: 'sales', orderId: so.id
    }, admin.token)).data;
    d = await getData(admin.token);
    soRow = d.sales.find(x => x.id === so.id);
    assert.equal(soRow.invoiceSummary.state, 'partial');
    assert.equal(soRow.invoiceSummary.label, '部分开票');
    assert.deepEqual(soRow.invoiceSummary.invNos, ['26120001']);
    assert.equal(soRow.invoiceSummary.invoicedAmount, 400);
    assert.equal(soRow.invoiceSummary.latestDate, '2026-12-01');

    // 3. Second invoice (¥600) -> upgrades to full with both invoice numbers
    const inv2 = (await jsonReq(srv.baseUrl, 'POST', '/api/invoices', {
      dir: 'out', status: '已开具', invNo: '26120002', date: '2026-12-05', amount: 600, taxRate: 13,
      partyId: cust.id, orderKind: 'sales', orderId: so.id
    }, admin.token)).data;
    d = await getData(admin.token);
    soRow = d.sales.find(x => x.id === so.id);
    assert.equal(soRow.invoiceSummary.state, 'full');
    assert.equal(soRow.invoiceSummary.label, '已开票');
    assert.equal(soRow.invoiceSummary.count, 2);
    assert.deepEqual(soRow.invoiceSummary.invNos.sort(), ['26120001', '26120002']);
    assert.equal(soRow.invoiceSummary.invoicedAmount, 1000);
    assert.equal(soRow.invoiceSummary.latestDate, '2026-12-05');

    // 4. Purchase side invoice ('已收票')
    const poInv = (await jsonReq(srv.baseUrl, 'POST', '/api/invoices', {
      dir: 'in', status: '已收票', invNo: 'IN990011', date: '2026-12-02', amount: 600, taxRate: 13,
      partyId: sup.id, orderKind: 'purchase', orderId: po.id
    }, admin.token)).data;
    d = await getData(admin.token);
    const poRow = d.purchases.find(x => x.id === po.id);
    assert.equal(poRow.invoiceSummary.state, 'full');
    assert.equal(poRow.invoiceSummary.label, '已收票');
    assert.deepEqual(poRow.invoiceSummary.invNos, ['IN990011']);

    // 5. Permission masking & store isolation:
    // 5a. Sales-only user (no finance, no inv.cost, scoped to wh1) sees sales invoiceSummary & invNos,
    //     cannot see db.invoices, and on purchase (without inv.cost) invoicedAmount/orderAmount are omitted
    const rRole = (await jsonReq(srv.baseUrl, 'POST', '/api/roles', {
      name: '门店开单员', perms: ['sales', 'purchase', 'parties', 'parties.all', 'inv.view']
    }, admin.token)).data;
    const uRes = await jsonReq(srv.baseUrl, 'POST', '/api/users', {
      username: 'sales_no_fin', name: '开单员', password: 'Password123!', roleId: rRole.id
    }, admin.token);
    assert.equal(uRes.status, 200, `create u1: ${JSON.stringify(uRes)}`);
    const uid1 = uRes.data.id;
    await jsonReq(srv.baseUrl, 'PUT', '/api/settings/store-scopes', { users: { [uid1]: [wh1] }, roles: {} }, admin.token);
    const uLogin = await login(srv.baseUrl, 'sales_no_fin', 'Password123!');
    const ud = await getData(uLogin.token);
    assert.equal(ud.invoices.length, 0, 'non-finance user does not receive raw invoices list');
    const uSo = ud.sales.find(x => x.id === so.id);
    assert.equal(uSo.invoiceSummary.state, 'full');
    assert.deepEqual(uSo.invoiceSummary.invNos.sort(), ['26120001', '26120002']);
    const uPo = ud.purchases.find(x => x.id === po.id);
    assert.equal(uPo.invoiceSummary.state, 'full');
    assert.deepEqual(uPo.invoiceSummary.invNos, ['IN990011']);
    assert.equal(uPo.invoiceSummary.invoicedAmount, undefined, 'cost-masked user must not see purchase invoicedAmount');
    assert.equal(uPo.invoiceSummary.orderAmount, undefined, 'cost-masked user must not see purchase orderAmount');

    // 5b. Store-scoped finance user in wh1 cannot register invoice on wh2 order and cannot see wh2 invoice
    const fRole = (await jsonReq(srv.baseUrl, 'POST', '/api/roles', {
      name: '门店财务', perms: ['finance', 'sales', 'parties', 'parties.all']
    }, admin.token)).data;
    const fu = (await jsonReq(srv.baseUrl, 'POST', '/api/users', {
      username: 'fin_wh1', name: '门店财务1', password: 'Password123!', roleId: fRole.id
    }, admin.token)).data;
    await jsonReq(srv.baseUrl, 'PUT', '/api/settings/store-scopes', { users: { [uid1]: [wh1], [fu.id]: [wh1] }, roles: {} }, admin.token);
    const fLogin = await login(srv.baseUrl, 'fin_wh1', 'Password123!');
    const crossInv = await jsonReq(srv.baseUrl, 'POST', '/api/invoices', {
      dir: 'out', status: '已开具', invNo: 'CROSS01', date: '2026-12-06', amount: 200, taxRate: 13,
      partyId: cust.id, orderKind: 'sales', orderId: so2.id
    }, fLogin.token);
    assert.equal(crossInv.status, 403, 'store-scoped finance user blocked from invoicing other store order');

    // 6. Void inv2 -> reverts to partial; void & delete inv1 -> reverts to none
    await jsonReq(srv.baseUrl, 'PUT', `/api/invoices/${inv2.id}`, { ...inv2, status: '已作废' }, admin.token);
    d = await getData(admin.token);
    soRow = d.sales.find(x => x.id === so.id);
    assert.equal(soRow.invoiceSummary.state, 'partial');
    assert.deepEqual(soRow.invoiceSummary.invNos, ['26120001']);

    await jsonReq(srv.baseUrl, 'PUT', `/api/invoices/${inv1.id}`, { ...inv1, status: '已作废' }, admin.token);
    await jsonReq(srv.baseUrl, 'DELETE', `/api/invoices/${inv1.id}`, null, admin.token);
    d = await getData(admin.token);
    soRow = d.sales.find(x => x.id === so.id);
    assert.equal(soRow.invoiceSummary.state, 'none');
    assert.equal(soRow.invoiceSummary.label, '未开票');
    assert.deepEqual(soRow.invoiceSummary.invNos, []);
  } finally {
    await srv.close();
  }
});

test('#97 frontend VM: order detail red banner, statement screen/print/CSV invoice badges & masking', () => {
  const code = [
    extractFn(HTML, 'orderInvoiceMeta'),
    extractFn(HTML, 'orderInvoiceBanner'),
    extractFn(HTML, 'statementInvCell'),
  ].join('\n');

  let allowMoney = true, allowCost = true, allowFin = true;
  const ctx = {
    db: {
      invoices: [
        { id: 'i1', orderKind: 'sales', orderId: 's1', status: '已开具', invNo: '26120001', date: '2026-12-01', amount: 400 },
        { id: 'i2', orderKind: 'sales', orderId: 's1', status: '已开具', invNo: '26120002', date: '2026-12-05', amount: 600 },
        { id: 'i3', orderKind: 'sales', orderId: 's2', status: '已开具', invNo: '26120003', date: '2026-12-02', amount: 300 },
        { id: 'i4', orderKind: 'sales', orderId: 's3', status: '已作废', invNo: 'VOID001', date: '2026-12-02', amount: 500 },
        { id: 'i5', orderKind: 'purchase', orderId: 'p1', status: '已收票', invNo: 'PINV888', date: '2026-12-03', amount: 600 },
      ],
    },
    sum: (arr, fn) => arr.reduce((a, b) => a + fn(b), 0),
    esc: s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    badge: (t, c) => `<span class="badge ${c}">${t}</span>`,
    money: (v) => `¥${(+v || 0).toFixed(2)}`,
    orderTotal: o => o._total || 0,
    currencyFor: () => 'CNY',
    can: p => p === 'finance' ? allowFin : true,
    canMoney: () => allowMoney,
    canCost: () => allowCost,
  };
  vm.runInNewContext(code, ctx);

  // Full sales invoice banner (2 invoices)
  const b1 = ctx.orderInvoiceBanner('sales', { id: 's1', _total: 1000 });
  assert.match(b1, /发票已开具：26120001、26120002/);
  assert.match(b1, /#dc2626/);
  assert.match(b1, /共 2 张/);

  // Partial sales invoice banner
  const b2 = ctx.orderInvoiceBanner('sales', { id: 's2', _total: 1000 });
  assert.match(b2, /发票已部分开具：26120003/);
  assert.match(b2, /已开票 ¥300\.00 \/ 订单 ¥1000\.00/);

  // Voided-only order -> no banner
  const b3 = ctx.orderInvoiceBanner('sales', { id: 's3', _total: 500 });
  assert.equal(b3, '');

  // Purchase invoice banner
  const b4 = ctx.orderInvoiceBanner('purchase', { id: 'p1', _total: 600 });
  assert.match(b4, /发票已收到：PINV888/);

  // Non-finance user fallback to server invoiceSummary + cost masked
  allowFin = false;
  allowCost = false;
  const b5 = ctx.orderInvoiceBanner('purchase', {
    id: 'p1', _total: 600,
    invoiceSummary: { state: 'full', label: '已收票', count: 1, invNos: ['PINV888'], latestDate: '2026-12-03' }
  });
  assert.match(b5, /发票已收到：PINV888/);
  assert.ok(!b5.includes('¥'), 'masked cost user must not see amount in purchase invoice banner');

  // Statement cell screen & print
  allowFin = true; allowCost = true;
  const mFull = ctx.orderInvoiceMeta('sales', { id: 's1', _total: 1000 });
  const mNone = ctx.orderInvoiceMeta('sales', { id: 's3', _total: 500 });
  assert.match(ctx.statementInvCell(mFull, false), /已开票/);
  assert.match(ctx.statementInvCell(mFull, false), /26120001、26120002/);
  assert.equal(ctx.statementInvCell(mFull, true), '已开票（票号：26120001、26120002）');
  assert.equal(ctx.statementInvCell(mNone, true), '未开票');
  assert.equal(ctx.statementInvCell(null, false), '—');
});

test('#97 statement full pipeline: cross-period invoice, print & CSV export coexist with #82 paid badge', () => {
  const s = HTML.indexOf('function statementPayMeta(');
  const e = HTML.indexOf('/* ---------- 序列号查询 ---------- */', s);
  assert.ok(s > 0 && e > s, 'locate statement section');

  let exported = null;
  let printed = null;
  const db = {
    settings: { company: '顺仁工贸' },
    products: [{ id: 'p1', sku: 'SKU-1', name: '螺杆', spec: 'M18', unit: '个', price: 100 }],
    customers: [{ id: 'c1', name: '开票客户', openingBalance: 0 }],
    suppliers: [{ id: 's1', name: '收票供应商', openingBalance: 0 }],
    sales: [
      { id: 'so1', no: 'SO-1001', customerId: 'c1', date: '2026-10-15', status: '已发货', received: 500, items: [{ productId: 'p1', qty: 5, price: 100 }] },
      { id: 'so2', no: 'SO-1002', customerId: 'c1', date: '2026-10-20', status: '已发货', received: 0, items: [{ productId: 'p1', qty: 4, price: 100 }] },
    ],
    salesReturns: [],
    purchases: [
      { id: 'po1', no: 'PO-1001', supplierId: 's1', date: '2026-10-16', status: '已入库', paid: 300, items: [{ productId: 'p1', qty: 3, price: 100 }] },
    ],
    purchaseReturns: [],
    stockDocs: [
      { id: 'd1', no: 'CK-1001', dir: 'out', type: '销售出库', status: '正常', date: '2026-10-15', party: '开票客户', srcOrderKind: 'sales', srcOrderId: 'so1', srcOrderNo: 'SO-1001', items: [{ productId: 'p1', qty: 5, price: 60, sale: 100 }] },
      { id: 'd2', no: 'CK-1002', dir: 'out', type: '销售出库', status: '正常', date: '2026-10-20', party: '开票客户', srcOrderKind: 'sales', srcOrderId: 'so2', srcOrderNo: 'SO-1002', items: [{ productId: 'p1', qty: 4, price: 60, sale: 100 }] },
    ],
    finance: [
      { id: 'f1', date: '2026-11-02', ref: 'SO-1001', category: '销售收款', amount: 500 },
    ],
    partyPayments: [],
    repairOrders: [],
    invoices: [
      // 跨期开票：10月订单，12月才开具
      { id: 'i1', orderKind: 'sales', orderId: 'so1', status: '已开具', invNo: 'CROSS261201', date: '2026-12-01', amount: 500 },
      // so2 仅有一条已作废发票 -> 应显示未开票
      { id: 'i2', orderKind: 'sales', orderId: 'so2', status: '已作废', invNo: 'VOID999', date: '2026-10-25', amount: 400 },
      // 采购单部分收票
      { id: 'i3', orderKind: 'purchase', orderId: 'po1', status: '已收票', invNo: 'POINV001', date: '2026-11-10', amount: 150 },
    ],
  };

  const ctx = {
    db,
    ui: { stName: '开票客户', stFrom: '2026-10-01', stTo: '2026-10-31', stBy: 'sale', stDateBy: 'order', stPayFilter: 'all' },
    ME: { name: '财务小李' },
    ORD: {
      sales: { db: 'sales', partyKey: 'customerId', doc: '销售单', payWord: '收款' },
      salesReturn: { db: 'salesReturns', partyKey: 'customerId', doc: '销售退货' },
      purchase: { db: 'purchases', partyKey: 'supplierId', doc: '采购单', payWord: '付款' },
      purchaseReturn: { db: 'purchaseReturns', partyKey: 'supplierId', doc: '采购退货' },
    },
    can: () => true,
    canMoney: () => true,
    canCost: () => true,
    statementIdentity: () => null,
    normPartyName: (o) => o.party || '',
    prodOf: (id) => db.products.find(p => p.id === id) || { sku: '', name: id, spec: '', unit: '个', price: 0 },
    lineQty: (i) => +i.qty || 0,
    lineUnit: (i, p) => i.unit || p.unit || '个',
    linePrice: (i) => +i.price || 0,
    saleItem: (i) => ({ ...i, price: i.sale }),
    salesCurrency: () => 'CNY',
    currencyFor: () => 'CNY',
    convertCurrency: (v) => v,
    orderTotal: (o) => (o.items || []).reduce((n, i) => n + (+i.qty || 0) * (+i.price || 0), 0),
    sum: (arr, fn) => (arr || []).reduce((n, x) => n + (+fn(x) || 0), 0),
    acctName: () => '银行存款',
    ppAllocs: () => [],
    esc: (v) => String(v ?? ''),
    badge: (txt, cls) => `<span class="badge ${cls}">${txt}</span>`,
    money: (v) => `¥${Number(v || 0).toFixed(2)}`,
    snText: () => '',
    today: () => '2026-12-19',
    fmtTime: () => '2026-12-19 10:00',
    grainStatement: () => ({ rows: [], buy: 0, sale: 0, summary: 0, paid: 0 }),
    printFrame: (title, body) => { printed = { title, body }; },
    exportCSV: (name, headers, rows) => { exported = { name, headers, rows }; },
  };
  vm.createContext(ctx);
  vm.runInContext(HTML.slice(s, e), ctx);

  // 1. Sales statement data: cross-period invoice captured, voided invoice treated as uninvoiced
  const d = ctx.statementData('开票客户', '2026-10-01', '2026-10-31', 'sale', 'order', 'all');
  assert.equal(d.lines.length, 2);
  assert.equal(d.lines[0].invMeta.state, 'full');
  assert.equal(d.lines[0].invMeta.label, '已开票');
  assert.deepEqual([...d.lines[0].invMeta.invNos], ['CROSS261201']);
  assert.equal(d.lines[0].payMeta.label, '已收款', '#82 paid badge still intact');
  assert.equal(d.lines[1].invMeta.state, 'none');
  assert.equal(d.lines[1].invMeta.label, '未开票');

  // 2. HTML view & Print view both contain 开票状态 + 票号 + #82 收款状态
  const htmlScreen = ctx.statementHtml('开票客户', '2026-10-01', '2026-10-31', true, false);
  assert.match(htmlScreen, /开票状态/);
  assert.match(htmlScreen, /收款状态/);
  assert.match(htmlScreen, /CROSS261201/);
  assert.ok(!htmlScreen.includes('VOID999'));

  ctx.stPrint();
  assert.ok(printed && printed.body, 'printFrame called');
  assert.match(printed.body, /已开票（票号：CROSS261201）/);
  assert.match(printed.body, /未开票/);

  // 3. CSV export includes 开票状态 & 发票号码 columns
  ctx.stExport();
  assert.ok(exported, 'exportCSV called');
  assert.ok(exported.headers.includes('开票状态') && exported.headers.includes('发票号码'), 'CSV headers include invoice columns');
  const flatRows = exported.rows.map(r => r.join('|')).join('\n');
  assert.match(flatRows, /开票状态\|发票号码/);
  assert.match(flatRows, /已开票\|CROSS261201/);
  assert.match(flatRows, /未开票\|/);

  // 4. Purchase side statement: partial received invoice
  const dPo = ctx.statementData('收票供应商', '2026-10-01', '2026-10-31', 'sale', 'order', 'all');
  const poEv = dPo.acc[0].ev.find(x => x.no === 'PO-1001');
  assert.ok(poEv, 'PO-1001 present in supplier account statement');
  assert.equal(poEv.invMeta.state, 'partial');
  assert.equal(poEv.invMeta.label, '部分收票');
  assert.deepEqual([...poEv.invMeta.invNos], ['POINV001']);
});
