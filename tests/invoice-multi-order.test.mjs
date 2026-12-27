import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(root, 'src', 'server.js');
const HTML = fs.readFileSync(path.join(root, 'src', 'index.html'), 'utf8');

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-inv-multi-'));
  const port = 39100 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  const req = async (method, p, body, token = '') => {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(base + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const txt = await r.text();
    let data = null;
    try { data = JSON.parse(txt); } catch { data = txt; }
    return { status: r.status, data };
  };
  const login = await req('POST', '/api/login', { username: 'admin', password: 'admin123' });
  assert.equal(login.status, 200);
  await req('PUT', '/api/settings', { modules: ['dashboard', 'products', 'inventory', 'sales', 'purchase', 'parties', 'finance', 'reports'] }, login.data.token);
  return { base, token: login.data.token, req };
}

test('多笔订单共用同一张发票：直接多选关联、重复同号智能追加不重复计金额、不同单位/跨门店拦截、部分开票与作废回滚', async t => {
  const { token, req } = await startServer(t);
  const data0 = (await req('GET', '/api/data', undefined, token)).data.data;
  const wh1 = data0.warehouses[0];
  const wh2 = (await req('POST', '/api/warehouses', { name: '二号门店', code: 'S2', kind: 'store' }, token)).data;
  const prod = (await req('POST', '/api/products', { sku: 'INV-P1', name: '开票商品', unit: '个', cost: 50, price: 100, stock: 100 }, token)).data;
  const c1 = (await req('POST', '/api/customers', { name: '客户甲', contact: '甲', phone: '13800000011' }, token)).data;
  const c2 = (await req('POST', '/api/customers', { name: '客户乙', contact: '乙', phone: '13800000022' }, token)).data;

  // 创建 3 笔客户甲销售单 + 1 笔客户乙销售单 + 1 笔二号门店销售单
  const soA = (await req('POST', '/api/orders/sales', { partyId: c1.id, storeId: wh1.id, date: '2026-12-01', items: [{ productId: prod.id, qty: 1, price: 100 }] }, token)).data;
  const soB = (await req('POST', '/api/orders/sales', { partyId: c1.id, storeId: wh1.id, date: '2026-12-02', items: [{ productId: prod.id, qty: 2, price: 100 }] }, token)).data;
  const soC = (await req('POST', '/api/orders/sales', { partyId: c1.id, storeId: wh1.id, date: '2026-12-03', items: [{ productId: prod.id, qty: 2, price: 75 }] }, token)).data;
  const soOtherCust = (await req('POST', '/api/orders/sales', { partyId: c2.id, storeId: wh1.id, date: '2026-12-03', items: [{ productId: prod.id, qty: 1, price: 100 }] }, token)).data;
  const soWh2 = (await req('POST', '/api/orders/sales', { partyId: c1.id, storeId: wh2.id, date: '2026-12-04', items: [{ productId: prod.id, qty: 1, price: 100 }] }, token)).data;

  // 1) 一张发票同时关联 soA(100) + soB(200)，金额 300
  const inv1 = await req('POST', '/api/invoices', {
    dir: 'out', date: '2026-12-05', status: '已开具', invNo: 'FP-MULTI-001',
    partyId: c1.id, partyName: c1.name, amount: 300, taxRate: 13,
    orderLinks: [
      { orderKind: 'sales', orderId: soA.id },
      { orderKind: 'sales', orderId: soB.id },
    ],
  }, token);
  assert.equal(inv1.status, 200, JSON.stringify(inv1.data));
  assert.equal(inv1.data.orderLinks.length, 2);
  assert.ok(inv1.data.orderNo.includes(soA.no) && inv1.data.orderNo.includes(soB.no));

  // 检查两笔订单均已标记已开票，且待开票列表已不再包含 soA / soB
  const d1 = (await req('GET', '/api/data', undefined, token)).data.data;
  const sA1 = d1.sales.find(x => x.id === soA.id);
  const sB1 = d1.sales.find(x => x.id === soB.id);
  assert.equal(sA1.invoiceSummary.state, 'full');
  assert.deepEqual(sA1.invoiceSummary.invNos, ['FP-MULTI-001']);
  assert.equal(sA1.invoiceSummary.sharedOrders, true);
  assert.equal(sB1.invoiceSummary.state, 'full');
  assert.deepEqual(sB1.invoiceSummary.invNos, ['FP-MULTI-001']);
  const pend1 = (await req('GET', '/api/invoices/pending', undefined, token)).data.items;
  assert.ok(!pend1.some(x => x.orderId === soA.id || x.orderId === soB.id));
  assert.ok(pend1.some(x => x.orderId === soC.id));

  // 2) 同单位重复登记同号 FP-MULTI-001（未带 appendToExisting）：返回 409 引导追加，不新建第二条
  const dupWarn = await req('POST', '/api/invoices', {
    dir: 'out', date: '2026-12-06', status: '已开具', invNo: 'FP-MULTI-001',
    partyId: c1.id, partyName: c1.name, amount: 150, taxRate: 13,
    orderKind: 'sales', orderId: soC.id,
  }, token);
  assert.equal(dupWarn.status, 409);
  assert.equal(dupWarn.data.code, 'INVOICE_DUPLICATE_SAME_PARTY');
  assert.equal(dupWarn.data.existingInvoice.id, inv1.data.id);

  // 3) 不同往来单位（客户乙）即使传 appendToExisting=true 也严格拦截 409
  const dupDiffParty = await req('POST', '/api/invoices', {
    dir: 'out', date: '2026-12-06', status: '已开具', invNo: 'FP-MULTI-001',
    partyId: c2.id, partyName: c2.name, amount: 100, taxRate: 13,
    orderKind: 'sales', orderId: soOtherCust.id, appendToExisting: true,
  }, token);
  assert.equal(dupDiffParty.status, 409);

  // 4) 单次请求混选不同往来单位订单拦截 400
  const mixParty = await req('POST', '/api/invoices', {
    dir: 'out', date: '2026-12-06', status: '已开具', invNo: 'FP-MIX-BAD',
    partyId: c1.id, partyName: c1.name, amount: 200, taxRate: 13,
    orderLinks: [{ orderKind: 'sales', orderId: soA.id }, { orderKind: 'sales', orderId: soOtherCust.id }],
  }, token);
  assert.equal(mixParty.status, 400);

  // 5) 同单位 appendToExisting=true 追加 soC：仍只有 1 条发票记录（金额 300 未翻倍），三单均为部分开票（300 < 450）
  const appended = await req('POST', '/api/invoices', {
    dir: 'out', date: '2026-12-06', status: '已开具', invNo: 'FP-MULTI-001',
    partyId: c1.id, partyName: c1.name, amount: 150, taxRate: 13,
    orderKind: 'sales', orderId: soC.id, appendToExisting: true,
    appendInvoiceId: dupWarn.data.existingInvoice.id,
    appendVersion: dupWarn.data.existingInvoice.version,
  }, token);
  assert.equal(appended.status, 200, JSON.stringify(appended.data));
  assert.equal(appended.data.appended, true);
  assert.equal(appended.data.orderLinks.length, 3);
  assert.equal(appended.data.amount, 300, '追加关联不重复累加新建第二条金额');

  const d2 = (await req('GET', '/api/data', undefined, token)).data.data;
  assert.equal(d2.invoices.filter(i => i.invNo === 'FP-MULTI-001').length, 1);
  // 300 / (100+200+150=450) = 2/3 -> 三单均为 partial
  assert.equal(d2.sales.find(x => x.id === soA.id).invoiceSummary.state, 'partial');
  assert.equal(d2.sales.find(x => x.id === soB.id).invoiceSummary.state, 'partial');
  assert.equal(d2.sales.find(x => x.id === soC.id).invoiceSummary.state, 'partial');

  // 6) 跨门店隔离：限 wh1 财务账号不能把 wh2 订单挂进发票
  const roleRes = await req('POST', '/api/roles', { name: '一店财务', perms: ['finance', 'sales', 'inv.view'] }, token);
  const finUser = (await req('POST', '/api/users', { username: 'fin_wh1', name: '一店财务', password: 'finPassword1', roleId: roleRes.data.id }, token)).data;
  await req('PUT', '/api/settings/store-scopes', { roles: {}, users: { [finUser.id]: [wh1.id] } }, token);
  const finTok = (await req('POST', '/api/login', { username: 'fin_wh1', password: 'finPassword1' })).data.token;

  const crossStore = await req('POST', '/api/invoices', {
    dir: 'out', date: '2026-12-07', status: '已开具', invNo: 'FP-WH2-BLOCK',
    partyId: c1.id, partyName: c1.name, amount: 200, taxRate: 13,
    orderLinks: [{ orderKind: 'sales', orderId: soA.id }, { orderKind: 'sales', orderId: soWh2.id }],
  }, finTok);
  assert.equal(crossStore.status, 403);

  // 7) 作废并删除 FP-MULTI-001 -> A/B/C 三单全部回滚为未开票
  const voidRes = await req('PUT', `/api/invoices/${inv1.data.id}`, { ...appended.data, status: '已作废' }, token);
  assert.equal(voidRes.status, 200);
  const d3 = (await req('GET', '/api/data', undefined, token)).data.data;
  assert.equal(d3.sales.find(x => x.id === soA.id).invoiceSummary.state, 'none');
  assert.equal(d3.sales.find(x => x.id === soB.id).invoiceSummary.state, 'none');
  assert.equal(d3.sales.find(x => x.id === soC.id).invoiceSummary.state, 'none');
  const delRes = await req('DELETE', `/api/invoices/${inv1.data.id}`, undefined, token);
  assert.equal(delRes.status, 200);
});

test('前端 orderInvoiceMeta / orderInvoiceBanner：多单共用发票与老单据兼容', () => {
  const s = HTML.lastIndexOf('<script>');
  const e = HTML.lastIndexOf('</script>');
  new vm.Script(HTML.slice(s + 8, e));

  const extractFunc = name => {
    const start = HTML.indexOf(`function ${name}(`);
    let pD = 0, i = HTML.indexOf('(', start);
    for (; i < HTML.length; i++) { if (HTML[i] === '(') pD++; else if (HTML[i] === ')') { pD--; if (pD === 0) break; } }
    let d = 0, inS = '', escC = false; i = HTML.indexOf('{', i);
    for (; i < HTML.length; i++) {
      const c = HTML[i];
      if (inS) { if (escC) { escC = false; continue; } if (c === '\\') { escC = true; continue; } if (c === inS) inS = ''; continue; }
      if (c === "'" || c === '"' || c === '`') { inS = c; continue; }
      if (c === '{') d++; else if (c === '}') { d--; if (d === 0) return HTML.slice(start, i + 1); }
    }
    throw new Error('unclosed ' + name);
  };
  const db = {
    sales: [
      { id: 's1', no: 'SO1', items: [{ qty: 1, price: 100 }] },
      { id: 's2', no: 'SO2', items: [{ qty: 2, price: 100 }] },
      { id: 's3', no: 'SO3', items: [{ qty: 1, price: 80 }] },
    ],
    invoices: [
      // 新多单发票
      { id: 'i1', status: '已开具', invNo: 'SHARED-888', date: '2026-12-10', amount: 300, orderLinks: [{ orderKind: 'sales', orderId: 's1', orderNo: 'SO1' }, { orderKind: 'sales', orderId: 's2', orderNo: 'SO2' }] },
      // 老单据仅 orderId / orderKind，无 orderLinks
      { id: 'i2', status: '已开具', invNo: 'LEGACY-666', date: '2026-12-11', amount: 80, orderKind: 'sales', orderId: 's3', orderNo: 'SO3' },
    ],
  };
  const ctx = vm.createContext({
    db,
    ORD: { sales: { db: 'sales' }, purchase: { db: 'purchases' }, salesReturn: { db: 'salesReturns' }, purchaseReturn: { db: 'purchaseReturns' } },
    sum: (a, fn) => a.reduce((s, x) => s + (+fn(x) || 0), 0),
    can: () => true, canMoney: () => true, canCost: () => true,
    orderTotal: o => o.items.reduce((s, i) => s + i.qty * i.price, 0),
    currencyFor: () => 'CNY',
    money: n => '¥' + (+n).toFixed(2),
    esc: s => String(s ?? ''),
  });
  vm.runInContext(['invoiceLinksOf', 'invoiceOrderShare', 'orderInvoiceMeta', 'orderInvoiceBanner'].map(extractFunc).join('\n'), ctx);

  const m1 = ctx.orderInvoiceMeta('sales', db.sales[0]);
  const m2 = ctx.orderInvoiceMeta('sales', db.sales[1]);
  const m3 = ctx.orderInvoiceMeta('sales', db.sales[2]);
  assert.equal(m1.state, 'full'); assert.equal(m1.invNoText, 'SHARED-888'); assert.equal(m1.sharedOrders, true);
  assert.equal(m2.state, 'full'); assert.equal(m2.invNoText, 'SHARED-888');
  assert.equal(m3.state, 'full'); assert.equal(m3.invNoText, 'LEGACY-666');
  const b1 = ctx.orderInvoiceBanner('sales', db.sales[0]);
  assert.match(b1, /发票已开具：SHARED-888/);
  assert.match(b1, /多单共用/);
});
