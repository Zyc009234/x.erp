import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { start, root } from './helpers/open-api.mjs';

const HTML = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

test('#181: customer default invoiceReq inherits to sales orders, allows per-order override, and excludes 不开票 from pending list', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'] });

  const badCust = await h.admin('POST', '/api/customers', { name: '错误枚举', contact: '甲', phone: '13800000000', invoiceReq: '随便填' });
  assert.equal(badCust.status, 400);

  const cNoInv = await h.ok('POST', '/api/customers', { name: '不开票小微', contact: '甲', phone: '13800000001', invoiceReq: '不开票' });
  const cPreInv = await h.ok('POST', '/api/customers', { name: '先票后款客户', contact: '乙', phone: '13800000002', invoiceReq: '先票后款' });
  const cDef = await h.ok('POST', '/api/customers', { name: '老客户留空', contact: '丙', phone: '13800000003' });
  const p = await h.ok('POST', '/api/products', { sku: 'INV-1', name: '商品A', unit: '个', price: 100, cost: 60, stock: 20 });

  // Inherits 不开票
  const s1 = await h.ok('POST', '/api/orders/sales', { partyId: cNoInv.id, date: '2026-12-20', items: [{ productId: p.id, qty: 2, price: 100 }] });
  assert.equal(s1.invoiceReq, '不开票');

  // Override 不开票 customer on a single order to 需要开票
  const s2 = await h.ok('POST', '/api/orders/sales', { partyId: cNoInv.id, date: '2026-12-20', invoiceReq: '需要开票', items: [{ productId: p.id, qty: 1, price: 100 }] });
  assert.equal(s2.invoiceReq, '需要开票');

  // Inherits 先票后款 and legacy blank defaults to 需要开票
  const s3 = await h.ok('POST', '/api/orders/sales', { partyId: cPreInv.id, date: '2026-12-20', items: [{ productId: p.id, qty: 3, price: 100 }] });
  assert.equal(s3.invoiceReq, '先票后款');
  const s4 = await h.ok('POST', '/api/orders/sales', { partyId: cDef.id, date: '2026-12-20', items: [{ productId: p.id, qty: 1, price: 100 }] });
  assert.equal(s4.invoiceReq, '需要开票');

  const pend = await h.ok('GET', '/api/invoices/pending');
  const nos = pend.items.map(x => x.orderNo);
  assert.ok(!nos.includes(s1.no), '不开票 order must be excluded from pending invoices');
  assert.ok(nos.includes(s2.no), 'overridden 需要开票 order must appear');
  assert.ok(nos.includes(s3.no), '先票后款 order must appear');
  assert.ok(nos.includes(s4.no), 'default legacy blank order must appear');
  assert.equal(pend.items.find(x => x.orderNo === s3.no).invoiceReq, '先票后款');
});

test('#182: custom docPrefixes apply to new orders/quotations, keep historical numbers, preview matches, empty restores default', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'] });

  const cust = await h.ok('POST', '/api/customers', { name: '前缀客户', contact: '甲', phone: '13811112222' });
  const sup = await h.ok('POST', '/api/suppliers', { name: '前缀供应商', contact: '乙', phone: '13811113333' });
  const p = await h.ok('POST', '/api/products', { sku: 'PFX-1', name: '商品P', unit: '个', price: 50, cost: 20, stock: 10 });

  // Historical default SO
  const oldSo = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-20', items: [{ productId: p.id, qty: 1, price: 50 }] });
  assert.match(oldSo.no, /^SO\d{8}\d{3}$/);

  // Reject invalid prefix
  const bad = await h.admin('PUT', '/api/settings', { docPrefixes: { sales: '中文前缀!' } });
  assert.equal(bad.status, 400);

  // Set custom prefixes
  await h.ok('PUT', '/api/settings', { docPrefixes: { sales: 'jw', purchase: 'cgp', quotation: 'bj' } });
  const pvSales = await h.ok('GET', '/api/doc-no/preview?kind=sales');
  assert.match(pvSales.nextNo, /^JW\d{8}\d{3}$/);

  const newSo = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-20', items: [{ productId: p.id, qty: 1, price: 50 }] });
  assert.equal(newSo.no, pvSales.nextNo);
  const newPo = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-20', items: [{ productId: p.id, qty: 2, price: 20 }] });
  assert.match(newPo.no, /^CGP\d{8}\d{3}$/);
  const newQt = await h.ok('POST', '/api/quotations', { partyId: cust.id, date: '2026-12-20', validUntil: '2026-12-30', items: [{ productId: p.id, qty: 1, price: 50 }] });
  assert.match(newQt.no, /^BJ\d{8}\d{3}$/);

  // Historical SO number untouched
  const d = await h.ok('GET', '/api/data');
  assert.ok((d.data?.sales || d.sales).some(x => x.no === oldSo.no));

  // Clear prefix restores default SO
  await h.ok('PUT', '/api/settings', { docPrefixes: { sales: '' } });
  const backSo = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-20', items: [{ productId: p.id, qty: 1, price: 50 }] });
  assert.match(backSo.no, /^SO\d{8}\d{3}$/);
});

test('#183: sheetToRows strips currency suffixes preferring CNY, import preserves supplierPrice & protects stocked cost', async t => {
  // 1) Pure VM test of sheetToRows currency stripping & CNY preference
  const startIdx = HTML.indexOf('const IMPORT_COLS =');
  const endIdx = HTML.indexOf('function loadXLSX()');
  const fnStart = HTML.indexOf('function sheetToRows(aoa)');
  const fnEnd = HTML.indexOf('async function downloadTemplate()');
  const ctx = { customDefs: () => [] };
  vm.createContext(ctx);
  vm.runInContext(HTML.slice(startIdx, endIdx) + '\n' + HTML.slice(fnStart, fnEnd), ctx);
  const parsed = ctx.sheetToRows([
    ['商品编码', '商品名称', '供应商单价(CNY)', '成本价(PHP)', '成本价(CNY)', '销售价'],
    ['S-1', '测试货', 12.5, 110, 15.8, 30]
  ]);
  assert.equal(parsed[0].supplierPrice, 12.5);
  assert.equal(parsed[0].cost, 15.8); // prefers (CNY) over (PHP)

  const parsedRmb = ctx.sheetToRows([
    ['商品编码', '商品名称', '成本价（RMB）', '供应商单价(元)'],
    ['S-2', '人民币货', 22.4, 19.9]
  ]);
  assert.equal(parsedRmb[0].cost, 22.4);
  assert.equal(parsedRmb[0].supplierPrice, 19.9);

  // 2) Server import protection + admin forceCostUpdate
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'] });
  const pZero = await h.ok('POST', '/api/products', { sku: 'C-ZERO', name: '零库存商品', unit: '个', cost: 5, supplierPrice: 4, price: 20, stock: 0 });
  const pStock = await h.ok('POST', '/api/products', { sku: 'C-STK', name: '有库存商品', unit: '个', cost: 10, supplierPrice: 8, price: 30, stock: 10 });

  await h.ok('POST', '/api/products/import', {
    update: true,
    rows: [
      { sku: 'C-ZERO', name: '零库存商品', cost: 7.5, supplierPrice: 6.2 },
      { sku: 'C-STK', name: '有库存商品', cost: 99, supplierPrice: 9.5 }
    ]
  });
  let d = await h.ok('GET', '/api/data');
  let ps = d.data?.products || d.products;
  assert.equal(ps.find(x => x.id === pZero.id).cost, 7.5);
  assert.equal(ps.find(x => x.id === pZero.id).supplierPrice, 6.2);
  assert.equal(ps.find(x => x.id === pStock.id).cost, 10); // protected!
  assert.equal(ps.find(x => x.id === pStock.id).supplierPrice, 9.5);

  // Non-admin forceCostUpdate blocked 403
  const rRes = await h.ok('POST', '/api/roles', { name: '普通商品员', perms: ['prod.view', 'prod.edit', 'inv.cost'] });
  await h.ok('POST', '/api/users', { username: 'prod_staff', password: 'Password123!', name: '员工', roleId: rRes.id });
  const sTok = (await h.ok('POST', '/api/login', { username: 'prod_staff', password: 'Password123!', company: 'default' }, null)).token;
  const blocked = await h.admin('POST', '/api/products/import', { update: true, forceCostUpdate: true, rows: [{ sku: 'C-STK', cost: 88 }] }, sTok);
  assert.equal(blocked.status, 403);

  // Admin forceCostUpdate succeeds
  const forced = await h.ok('POST', '/api/products/import', { update: true, forceCostUpdate: true, rows: [{ sku: 'C-STK', cost: 12.5 }] });
  assert.equal(forced.costOverridden, 1);
  d = await h.ok('GET', '/api/data');
  assert.equal((d.data?.products || d.products).find(x => x.id === pStock.id).cost, 12.5);
});

test('#184: repair orders default sort puts 待检测 first and 已完工/已交付/已作废 last', () => {
  assert.match(HTML, /const REPAIR_STATUS_ORDER = \{ '待检测': 0, '已报价': 1, '维修中': 2, '已完工': 3, '已交付': 4, '已作废': 5 \};/);
  assert.match(HTML, /按状态优先（新登记置顶·完工垫底）/);
  assert.match(HTML, /id="rpSort"/);
});
