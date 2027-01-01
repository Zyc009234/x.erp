import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const AI = require('../src/ai-helper.js');
const HTML = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');

async function startServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-v300-audit-'));
  const port = 22100 + Math.floor(Math.random() * 800);
  const child = spawn(process.execPath, [path.join(rootDir, 'src', 'server.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    cwd: rootDir,
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_ADMIN_PASSWORD: 'TestPassword123!' },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`${base}/api/ping`); if (r.ok) { ready = true; break; } } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ready, 'server failed to start');
  const login = async (username, password) => {
    const r = await fetch(`${base}/api/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const b = await r.json();
    assert.equal(r.status, 200, JSON.stringify(b));
    return b.token;
  };
  const token = await login('admin', 'TestPassword123!');
  const api = async (method, url, body, tok = token) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = text;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, body: data };
  };
  const initData = await api('GET', '/api/data');
  const curMods = Array.isArray(initData.body.data?.settings?.modules) ? initData.body.data.settings.modules : [];
  await api('PUT', '/api/settings', {
    ...(initData.body.data?.settings || {}),
    modules: [...new Set([...curMods, 'sales', 'purchase', 'parties', 'inventory', 'products', 'finance', 'hr', 'agri'])],
  });
  const close = async () => {
    child.kill('SIGTERM');
    await new Promise((r) => { const t = setTimeout(r, 1500); child.once('exit', () => { clearTimeout(t); r(); }); });
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { api, login, close, base };
}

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

test('Group 1 (P0-01/02/04/05 & #78): PO short-close, pending approval, cost masking, demandWh, pkg unit, serials, pkg import cost, sales-PO linkage', async () => {
  const srv = await startServer();
  try {
    const wh1 = (await srv.api('GET', '/api/data')).body.data.warehouses[0];
    const wh2 = (await srv.api('POST', '/api/warehouses', { name: '分仓B', kind: 'warehouse' })).body;
    const sup = (await srv.api('POST', '/api/suppliers', { name: '核销供应商' })).body;
    const cust = (await srv.api('POST', '/api/customers', { name: '联动客户' })).body;
    const prod = (await srv.api('POST', '/api/products', {
      sku: 'G1-BOX', name: '箱装商品', unit: '件', cost: 10, price: 20,
      units: [{ name: '箱', rate: 10 }],
    })).body;
    const prodB = (await srv.api('POST', '/api/products', { sku: 'G1-B', name: '商品B', unit: '件', cost: 5, price: 12 })).body;
    const prodSn = (await srv.api('POST', '/api/products', { sku: 'G1-SN', name: '序列号设备', unit: '台', cost: 100, price: 200, serial: true })).body;

    // P0-04: Package unit import with blank price + freight (1箱=10件, cost=10/件, freight=20 -> effective 12/件, NOT 3/件)
    const imp = await srv.api('POST', '/api/stockdocs/import', {
      rows: [{ doc: 'IMP-PKG-1', date: '2026-12-18', dir: 'in', type: '其他入库', wh: wh1.name, sku: 'G1-BOX', unit: '箱', qty: 1, freight: 20 }],
    });
    assert.equal(imp.status, 200);
    const afterImp = (await srv.api('GET', '/api/data')).body.data.products.find(p => p.id === prod.id);
    assert.equal(afterImp.stock, 10);
    assert.equal(afterImp.cost, 12, '1箱(10件) * 10 + 20运费 = 120 / 10 = 12元/件');

    // Create purchase-only role (no inv.in) and inbound-only role (no inv.cost)
    const rPurOnly = (await srv.api('POST', '/api/roles', { name: '仅采购', perms: ['purchase', 'prod.view'] })).body;
    const rInNoCost = (await srv.api('POST', '/api/roles', { name: '无成本入库', perms: ['inv.view', 'inv.in', 'prod.view', 'purchase'] })).body;
    await srv.api('POST', '/api/users', { username: 'puronly', name: '采购员', password: 'Password123!', roleId: rPurOnly.id });
    await srv.api('POST', '/api/users', { username: 'innocost', name: '入库员', password: 'Password123!', roleId: rInNoCost.id });
    const tokPurOnly = await srv.login('puronly', 'Password123!');
    const tokInNoCost = await srv.login('innocost', 'Password123!');

    // Create PO for 2箱 (20件) + 1台 serial product, with demandWh = wh1
    const po = (await srv.api('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-18', storeId: wh1.id,
      items: [
        { productId: prod.id, unit: '箱', qty: 2, price: 100 },
        { productId: prodSn.id, unit: '台', qty: 1, price: 100 },
      ],
    })).body;
    await srv.api('POST', `/api/orders/purchase/${po.id}/approve`, {});

    // #78-D: Tracker remainingLines must match base unit (件, orderedQty: 20)
    const trk0 = (await srv.api('GET', '/api/orders/purchase/arrival-tracker')).body;
    const row0 = trk0.rows.find(r => r.id === po.id);
    assert.equal(row0.remainingLines[0].orderedQty, 20);
    assert.equal(row0.remainingLines[0].unit, '件');

    // P0-01: Purchase-only user (no inv.in) cannot short-close with qty=0
    const purClose = await srv.api('POST', `/api/orders/purchase/${po.id}/receive`, {
      wh: wh1.id, items: [{ lineId: po.items[0].lineId, productId: prod.id, qty: 0, diffReason: '差额结案', closeLine: true }],
    }, tokPurOnly);
    assert.equal(purClose.status, 403);

    // P0-01: Admin also cannot zero-received short-close a line with 0 fulfilled
    const zeroClose = await srv.api('POST', `/api/orders/purchase/${po.id}/receive`, {
      wh: wh1.id, items: [{ lineId: po.items[0].lineId, productId: prod.id, qty: 0, diffReason: '差额结案', closeLine: true }],
    });
    assert.equal(zeroClose.status, 409);

    // #78-E: Serial product receive works with serials & #78-A masks PO price for user without inv.cost
    const snRecv = await srv.api('POST', `/api/orders/purchase/${po.id}/receive`, {
      wh: wh1.id, items: [{ lineId: po.items[1].lineId, productId: prodSn.id, qty: 1, serials: ['SN-001'] }],
    }, tokInNoCost);
    assert.equal(snRecv.status, 200);
    assert.equal(snRecv.body.order.items[0].price, undefined, 'No-cost user must not see PO unit price');

    // P0-02: Enable stock-in approval -> partial receive + closeLine must NOT prematurely mark PO 已入库
    await srv.api('PUT', '/api/settings', { docApprove: { in: true, out: false } });
    const pendRecv = await srv.api('POST', `/api/orders/purchase/${po.id}/receive`, {
      wh: wh1.id, items: [{ lineId: po.items[0].lineId, productId: prod.id, qty: 4, diffReason: '差额结案', closeLine: true }],
    });
    assert.equal(pendRecv.status, 200);
    assert.equal(pendRecv.body.doc.status, '待审核');
    assert.equal(pendRecv.body.order.status, '已审核', 'PO must stay 已审核 while stockDoc is 待审核');

    // #78-B: Already lineClosed line cannot be received again
    const reRecv = await srv.api('POST', `/api/orders/purchase/${po.id}/receive`, {
      wh: wh1.id, items: [{ lineId: po.items[0].lineId, productId: prod.id, qty: 3 }],
    });
    assert.equal(reRecv.status, 409);

    // Approve pending doc -> now PO becomes 已入库, arrivedQty = 5 (not 21), arrivalStatus = 'closed'
    await srv.api('POST', `/api/stockdocs/${pendRecv.body.doc.id}/approve`, { pass: true });
    const trk1 = (await srv.api('GET', '/api/orders/purchase/arrival-tracker')).body;
    const row1 = trk1.rows.find(r => r.id === po.id);
    assert.equal(row1.status, '已入库');
    assert.equal(row1.arrivedQty, 5);
    assert.equal(row1.arrivalStatus, 'closed');
    assert.equal(row1.closedKinds, 1);

    // Reset stock-in approval off for P0-05 tests
    await srv.api('PUT', '/api/settings', { docApprove: { in: false, out: false } });

    // P0-05 & #78-C: Sales direct-to-PO with demandWh=wh1
    const sale = (await srv.api('POST', '/api/orders/sales', {
      partyId: cust.id, date: '2026-12-18', storeId: wh1.id,
      items: [{ productId: prodB.id, unit: '件', qty: 10, price: 12 }],
    })).body;
    const dpo = (await srv.api('POST', `/api/orders/sales/${sale.id}/direct-purchase`, {
      supplierId: sup.id, wh: wh1.id,
    })).body;

    // #78-C: Cannot receive into wh2 when demandWh is wh1
    const wrongWh = await srv.api('POST', `/api/orders/purchase/${dpo.id}/receive`, {
      wh: wh2.id, items: [{ lineId: dpo.items[0].lineId, productId: prodB.id, qty: 5 }],
    });
    assert.equal(wrongWh.status, 409);

    // P0-05a: Editing PO line to change product B -> prod drops sourceSalesLineId
    const edited = await srv.api('PUT', `/api/orders/purchase/${dpo.id}`, {
      partyId: sup.id, date: '2026-12-18', storeId: wh1.id,
      items: [{ lineId: dpo.items[0].lineId, productId: prod.id, unit: '件', qty: 10, price: 10 }],
    });
    assert.equal(edited.status, 200);
    assert.equal(edited.body.items[0].sourceSalesLineId, undefined);

    // P0-05b: Reject PO -> create another PO covering 10 -> resubmit rejected PO must be blocked (409)
    const dpo2 = (await srv.api('POST', `/api/orders/sales/${sale.id}/direct-purchase`, {
      supplierId: sup.id, wh: wh1.id,
    })).body;
    await srv.api('POST', `/api/orders/purchase/${dpo2.id}/reject`, { reason: '重议价' });
    const dpo3 = (await srv.api('POST', `/api/orders/sales/${sale.id}/direct-purchase`, {
      supplierId: sup.id, wh: wh1.id,
    })).body;
    assert.ok(dpo3.id);
    const resub = await srv.api('PUT', `/api/orders/purchase/${dpo2.id}`, {
      partyId: sup.id, date: '2026-12-18', storeId: wh1.id,
      items: [{ lineId: dpo2.items[0].lineId, productId: prodB.id, unit: '件', qty: 10, price: 5 }],
    });
    assert.equal(resub.status, 409, 'Resubmitting rejected PO when shortage is already covered must fail');

    // P0-05d: Receive dpo3 in two receipts (4 + 6 = 100%), then void first receipt (4) -> arrivalNotice must drop to 60%
    await srv.api('POST', `/api/orders/purchase/${dpo3.id}/approve`, {});
    const rA = (await srv.api('POST', `/api/orders/purchase/${dpo3.id}/receive`, {
      wh: wh1.id, items: [{ lineId: dpo3.items[0].lineId, productId: prodB.id, qty: 4 }],
    })).body;
    const rB = (await srv.api('POST', `/api/orders/purchase/${dpo3.id}/receive`, {
      wh: wh1.id, items: [{ lineId: dpo3.items[0].lineId, productId: prodB.id, qty: 6 }],
    })).body;
    let sNow = (await srv.api('GET', '/api/data')).body.data.sales.find(x => x.id === sale.id);
    assert.equal(sNow.arrivalNotice.arrivalPct, 100);
    assert.equal(sNow.arrivalNotice.readyToShip, true);
    await srv.api('POST', `/api/stockdocs/${rA.doc.id}/void`, { reason: '撤销首笔' });
    sNow = (await srv.api('GET', '/api/data')).body.data.sales.find(x => x.id === sale.id);
    assert.equal(sNow.arrivalNotice.arrivalPct, 60, 'Voiding first receipt must recalculate remaining arrivalNotice to 60%');
    assert.equal(sNow.arrivalNotice.readyToShip, false);
  } finally {
    await srv.close();
  }
});

test('Group 2 (#82): real cross-day grain payment badge, filtered balance labels, deduped CSV order amounts, PHP/CNY separation & standalone doc filter', () => {
  const fns = [
    'normPartyName', 'statementIdentity', 'grainSplit', 'grainLedger', 'grainStatement',
    'statementPayMeta', 'statementPayCell', 'statementMatchPayFilter', 'statementData', 'buildFilteredStatement', 'statementHtml', 'stExport',
  ].map(extractFn).join('\n');

  let exported = null;
  const ctx = {
    grainCache: null,
    ui: { stName: '双币客户', stFrom: '2026-12-01', stTo: '2026-12-31', stBy: 'cost', stDateBy: 'order', stPayFilter: 'unpaid' },
    META: { defaultWh: 'wh_main' },
    ORD: {
      sales: { db: 'sales', partyKey: 'customerId', doc: '销售订单', payWord: '收款' },
      salesReturn: { db: 'salesReturns', partyKey: 'customerId', doc: '销售退货' },
      purchase: { db: 'purchases', partyKey: 'supplierId', doc: '采购订单', payWord: '付款' },
      purchaseReturn: { db: 'purchaseReturns', partyKey: 'supplierId', doc: '采购退货' },
    },
    db: {
      settings: { company: '测试公司', currency: 'PHP', fxRate: 8 },
      customers: [{ id: 'c1', name: '双币客户', openingBalance: 0 }],
      suppliers: [],
      products: [{ id: 'p1', sku: 'P1', name: '玉米', spec: '', unit: '斤', cost: 20, price: 50 }],
      sales: [
        { id: 's1', no: 'XS-1', customerId: 'c1', date: '2026-12-05', status: '已发货', currency: 'PHP', items: [{ productId: 'p1', qty: 2, price: 50 }], received: 40 },
        { id: 's2', no: 'XS-2', customerId: 'c1', date: '2026-12-06', status: '已完成', currency: 'PHP', items: [{ productId: 'p1', qty: 4, price: 50 }], received: 200 },
      ],
      salesReturns: [], purchases: [], purchaseReturns: [],
      stockDocs: [
        { id: 'ck1', no: 'CK-1', dir: 'out', type: '销售出库', status: '正常', date: '2026-12-05', party: '双币客户', srcOrderKind: 'sales', srcOrderId: 's1', srcOrderNo: 'XS-1', items: [{ productId: 'p1', qty: 1, price: 20 }] },
        { id: 'ck2', no: 'CK-2', dir: 'out', type: '销售出库', status: '正常', date: '2026-12-06', party: '双币客户', srcOrderKind: 'sales', srcOrderId: 's1', srcOrderNo: 'XS-1', items: [{ productId: 'p1', qty: 1, price: 20 }] },
        { id: 'ck3', no: 'CK-3', dir: 'out', type: '其他出库', status: '正常', date: '2026-12-07', party: '双币客户', items: [{ productId: 'p1', qty: 1, price: 20 }] },
      ],
      partyPayments: [],
      repairOrders: [{ id: 'rp1', no: 'WX-1', customerId: 'c1', date: '2026-12-08', status: '已完工', deviceName: '设备A', partsTotal: 10, serviceTotal: 0, laborFee: 0, otherFee: 0, totalAmount: 10, paid: 0 }],
      grainDocs: [{ id: 'gd1', no: 'GR-1', dir: 'in', status: '正常', date: '2026-12-02', partyId: 'c1', farmerName: '双币客户', productName: '玉米', netWeight: 100, price: 1, totalAmount: 100, paid: 100 }],
      grainConfirmations: [],
      grainSettlements: [],
      grainReturns: [],
      finance: [
        { id: 'f1', date: '2026-12-04', category: '农产品收购', ref: 'GR-1', amount: 100, account: 'a1' },
        { id: 'f2', date: '2026-12-10', category: '销售收款', ref: 'XS-1', amount: 40, account: 'a1' },
        { id: 'f3', date: '2027-01-05', category: '销售收款', ref: 'XS-2', amount: 200, account: 'a1' },
      ],
    },
    can: () => true,
    canMoney: () => true,
    prodOf: id => ctx.db.products.find(p => p.id === id) || { sku: '', name: '', spec: '', unit: '斤' },
    orderTotal: o => (o.items || []).reduce((s, i) => s + i.qty * i.price, 0),
    sum: (arr, fn) => (arr || []).reduce((s, x) => s + (+fn(x) || 0), 0),
    currencyFor: k => k === 'sales' ? 'PHP' : 'CNY',
    salesCurrency: () => 'PHP',
    convertCurrency: (amt, from, to) => from === to ? amt : (from === 'CNY' && to === 'PHP' ? amt * 8 : amt / 8),
    money: (n, c = 'CNY') => `${c} ${Number(n || 0).toFixed(2)}`,
    esc: s => String(s ?? ''),
    badge: l => `[${l}]`,
    acctName: () => '现金',
    ppAllocs: () => [],
    linePrice: i => +i.price || 0,
    saleItem: i => i,
    lineQty: i => +i.qty || 0,
    lineUnit: (i, p) => i.unit || p.unit,
    snText: () => '',
    exportCSV: (name, headers, rows) => { exported = { name, headers, rows }; },
    emptySvg: '',
  };
  vm.createContext(ctx);
  vm.runInContext(fns, ctx);

  // 82-01 & 82-08: Real grainStatement cross-day payment (100元收购, 2天后付100元) -> BOTH rows must be 已付款 and hidden in 'unpaid'
  const g = ctx.grainStatement('双币客户', '2026-12-01', '2026-12-31');
  assert.equal(g.rows.length, 2, 'Cross-day grain payment splits into 2 rows');
  for (const r of g.rows) {
    const pm = ctx.statementPayMeta('grain', r);
    assert.equal(pm.state, 'paid', `Grain row ${r.kind} must be paid`);
    assert.equal(pm.label, '已付款', 'Must be 已付款 based on docDir=in');
    assert.equal(ctx.statementMatchPayFilter(pm, 'unpaid'), false);
  }

  // 82-07: Standalone stockDoc CK-3 excluded from 'unpaid'
  const sd = ctx.statementData('双币客户', '2026-12-01', '2026-12-31', 'cost', 'order', 'unpaid');
  assert.equal(sd.lines.some(x => x.o.no === 'CK-3'), false, 'Standalone stockDoc must not appear in unpaid filter');

  // 82-05: Repair order 10 CNY stays in its own CNY sub-ledger (original-currency grouping parity)
  const cnyAcc = sd.acc.find(a => a.currency === 'CNY');
  assert.ok(cnyAcc, 'CNY sub-ledger must exist for legacy CNY repair order');
  const rpEv = cnyAcc.ev.find(e => e.no === 'WX-1');
  assert.equal(rpEv.add, 10, '10 CNY repair must stay 10 CNY in CNY sub-ledger');
  const phpAcc = sd.acc.find(a => a.currency === 'PHP');
  assert.ok(phpAcc && !phpAcc.ev.some(e => e.no === 'WX-1'), 'CNY repair must NOT be converted into PHP sub-ledger');

  // 82-02: HTML shows clear book balance vs filtered summary
  const html = ctx.statementHtml('双币客户', '2026-12-01', '2026-12-31', true, false);
  assert.ok(html.includes('账面期末余额（全量）'));
  assert.ok(html.includes('筛选明细汇总'));

  // 82-03 & 82-04: CSV export deduplicates CK-1/CK-2 order paid/unpaid and separates CNY vs PHP
  ctx.stExport();
  const idxNo = exported.headers.indexOf('单号');
  const ck1Row = exported.rows.find(r => r[idxNo] === 'CK-1');
  const ck2Row = exported.rows.find(r => r[idxNo] === 'CK-2');
  const idxCur = exported.headers.indexOf('币种');
  const idxOrdCur = exported.headers.indexOf('订单币种');
  const idxOrdPaid = exported.headers.indexOf('订单已收/已付');
  const idxOrdUnpaid = exported.headers.indexOf('订单未结金额');
  assert.equal(ck1Row[idxCur], 'CNY');
  assert.equal(ck1Row[idxOrdCur], 'PHP');
  assert.equal(ck1Row[idxOrdPaid], '40.00');
  assert.equal(ck1Row[idxOrdUnpaid], '60.00');
  assert.equal(ck2Row[idxOrdPaid], '', 'Second split shipment must NOT repeat order paid amount');
  assert.equal(ck2Row[idxOrdUnpaid], '', 'Second split shipment must NOT repeat order unpaid amount');
});

test('Group 3 (P0-03 & #80) & Group 4 (#81): Store isolation for todos/whBins/totalStock, pending bin sync, bin rename, prefix check, bin import guards', async () => {
  const srv = await startServer();
  try {
    const whA = (await srv.api('GET', '/api/data')).body.data.warehouses[0];
    const whB = (await srv.api('POST', '/api/warehouses', { name: '一区', code: 'Beta', kind: 'store' })).body;
    await srv.api('PUT', `/api/warehouses/${whA.id}`, { name: 'Alpha', code: '一区' });

    const cust = (await srv.api('POST', '/api/customers', { name: '门店A客户' })).body;
    const sup = (await srv.api('POST', '/api/suppliers', { name: '门店A供商' })).body;
    const prod = (await srv.api('POST', '/api/products', { sku: 'BIN-P1', name: '货位测试品', unit: '件', cost: 10, price: 20 })).body;

    // Create bins in whA and whB with SAME code 'A-1架-1层' plus 'A-1架0-1层'
    const binA1 = (await srv.api('POST', '/api/warehouse-bins', { whId: whA.id, room: 'A', shelf: '1架', layer: '1层', code: 'A-1架-1层' })).body;
    const binA10 = (await srv.api('POST', '/api/warehouse-bins', { whId: whA.id, room: 'A', shelf: '1架0', layer: '1层', code: 'A-1架0-1层' })).body;
    const binB1 = (await srv.api('POST', '/api/warehouse-bins', { whId: whB.id, room: 'A', shelf: '1架', layer: '1层', code: 'A-1架-1层' })).body;
    const prod2 = (await srv.api('POST', '/api/products', { sku: 'BIN-P2', name: '货架10品', unit: '件', cost: 10, price: 20 })).body;

    // Inbound with approval enabled -> bin must sync AFTER approval (#80-3)
    await srv.api('PUT', '/api/settings', { docApprove: { in: true, out: false } });
    const inA = (await srv.api('POST', '/api/stockdocs', {
      dir: 'in', type: '其他入库', wh: whA.id, date: '2026-12-18',
      items: [{ productId: prod.id, unit: '件', qty: 3, price: 10, bin: 'A-1架-1层' }, { productId: prod2.id, unit: '件', qty: 2, price: 10, bin: 'A-1架0-1层' }],
    })).body;
    assert.equal(inA.status, '待审核');
    await srv.api('POST', `/api/stockdocs/${inA.id}/approve`, { pass: true });
    await srv.api('PUT', '/api/settings', { docApprove: { in: false, out: false } });
    await srv.api('POST', '/api/stockdocs', {
      dir: 'in', type: '其他入库', wh: whB.id, date: '2026-12-18',
      items: [{ productId: prod.id, unit: '件', qty: 5, price: 10, bin: 'A-1架-1层' }],
    });
    const pAfter = (await srv.api('GET', '/api/data')).body.data.products.find(x => x.id === prod.id);
    assert.equal(pAfter.whBins[whA.id], 'A-1架-1层', 'Pending inbound must sync whBins after approval');
    assert.equal(pAfter.whBins[whB.id], 'A-1架-1层');

    // #80-6: Stocktake filter for room='A', shelf='1架' must NOT include prod2 at 'A-1架0-1层'
    const chk = (await srv.api('POST', '/api/checkdocs', { wh: whA.id, binRoom: 'A', binShelf: '1架' })).body;
    assert.equal(chk.lines.some(l => l.productId === prod.id), true);
    assert.equal(chk.lines.some(l => l.productId === prod2.id), false, 'Prefix A-1架 must not match A-1架0-1层');

    // Create whB-only user
    const rB = (await srv.api('POST', '/api/roles', { name: 'B店仓管', perms: ['inv.view', 'inv.in', 'prod.view', 'sales', 'purchase'] })).body;
    const uB = (await srv.api('POST', '/api/users', { username: 'userb', name: 'B店员', password: 'Password123!', roleId: rB.id })).body;
    await srv.api('PUT', '/api/settings/store-scopes', { users: { [uB.id]: [whB.id] }, roles: {} });
    const tokB = await srv.login('userb', 'Password123!');

    // P0-03: Create arrival todo in whA -> userB must NOT see it
    const saleA = (await srv.api('POST', '/api/orders/sales', {
      partyId: cust.id, date: '2026-12-18', storeId: whA.id,
      items: [{ productId: prod2.id, unit: '件', qty: 5, price: 20 }],
    })).body;
    const poA = (await srv.api('POST', `/api/orders/sales/${saleA.id}/direct-purchase`, { supplierId: sup.id, wh: whA.id })).body;
    await srv.api('POST', `/api/orders/purchase/${poA.id}/approve`, {});
    await srv.api('POST', `/api/orders/purchase/${poA.id}/receive`, { wh: whA.id, items: [{ lineId: poA.items[0].lineId, productId: prod2.id, qty: 3 }] });
    const dataB = (await srv.api('GET', '/api/data', undefined, tokB)).body.data;
    assert.equal(dataB.todos.some(t => String(t.ref || '').startsWith(`arrival:${saleA.id}:`)), false, 'Restricted store B user must not see store A arrival todo');

    // #80-1: Restricted store B user must NOT see whA in product.whBins
    const pB = dataB.products.find(x => x.id === prod.id);
    assert.equal(pB.whBins[whA.id], undefined, 'whA bin must be stripped for store B user');
    assert.equal(pB.whBins[whB.id], 'A-1架-1层');

    // #80-2: Bin reverse lookup for store B user returns scoped totalStock=5, NOT 8
    const revB = (await srv.api('GET', `/api/warehouse-bins/${binB1.id}/products`, undefined, tokB)).body;
    assert.equal(revB.products[0].totalStock, 5, 'Scoped totalStock must be 5, not 8');

    // #80-4: Renaming binB1 in whB must NOT corrupt defaultBin (which belongs to whA)
    await srv.api('PUT', `/api/warehouse-bins/${binB1.id}`, { code: 'B-NEW-1' });
    const pRenamed = (await srv.api('GET', '/api/data')).body.data.products.find(x => x.id === prod.id);
    assert.equal(pRenamed.whBins[whB.id], 'B-NEW-1');
    assert.equal(pRenamed.whBins[whA.id], 'A-1架-1层');
    assert.equal(pRenamed.defaultBin, 'A-1架-1层', 'Renaming whB bin must not overwrite whA defaultBin');

    // #81-04: Non-admin userB cannot bulk import bins (403)
    const impNonAdmin = await srv.api('POST', '/api/warehouse-bins/import', {
      rows: [{ warehouse: '一区', code: 'X1' }],
    }, tokB);
    assert.equal(impNonAdmin.status, 403);

    // #81-03: Name '一区' (whB) wins over code '一区' (whA)
    const impName = await srv.api('POST', '/api/warehouse-bins/import', {
      rows: [{ warehouse: '一区', room: 'R1', shelf: 'S1', layer: '1', bin: 'Z1', code: 'CONFLICT-1', note: 'orig' }],
    });
    assert.equal(impName.status, 200);
    const allBins = (await srv.api('GET', '/api/data')).body.data.warehouseBins;
    const conflictBin = allBins.find(b => b.code === 'CONFLICT-1');
    assert.equal(conflictBin.whId, whB.id, 'Warehouse name 一区 must match whB, not whA code 一区');

    // #81-02: Partial update (only code + note) preserves room/shelf/layer/bin
    const impUpd = await srv.api('POST', '/api/warehouse-bins/import', {
      updateExisting: true,
      rows: [{ warehouse: '一区', code: 'CONFLICT-1', note: 'changed' }],
    });
    assert.equal(impUpd.status, 200);
    const afterUpd = (await srv.api('GET', '/api/data')).body.data.warehouseBins.find(b => b.code === 'CONFLICT-1');
    assert.equal(afterUpd.room, 'R1');
    assert.equal(afterUpd.shelf, 'S1');
    assert.equal(afterUpd.layer, '1');
    assert.equal(afterUpd.bin, 'Z1');
    assert.equal(afterUpd.note, 'changed');

    // #81-05: Over-80-char code rejected with 400
    const impLong = await srv.api('POST', '/api/warehouse-bins/import', {
      rows: [{ warehouse: '一区', code: 'A'.repeat(81) }],
    });
    assert.equal(impLong.status, 400);
  } finally {
    await srv.close();
  }
});

test('Group 5 (#79): AI cloudToken isolation, default requireCloudAuth=true, Pro 300 cap, relay concurrency & persistence, long BYOK key', async () => {
  // 1. Default requireCloudAuth=true rejects unauthenticated request with 401
  const defaultRelay = AI.createDeepSeekRelayHandler({ apiKey: 'test-key' });
  const r401 = await defaultRelay({ question: '销售单怎么编辑' }, {});
  assert.equal(r401.status, 401);

  // 2. Relay concurrency & persistence (limit=2, 5 concurrent requests -> only 2 succeed, 3 get 429; persists across restart)
  const usageFile = path.join(os.tmpdir(), `xerp-ai-usage-${Date.now()}.json`);
  const verifyPro = async tok => ({ valid: true, account: { id: 'u-pro', plan: 'basic', expires: Date.now() + 86400000 } });
  const slowModel = async () => { await new Promise(r => setTimeout(r, 30)); return '回答内容'; };
  const relay1 = AI.createDeepSeekRelayHandler({
    apiKey: 'k', verifyCloudToken: verifyPro, tiers: { basic: 2 }, usageFile, callModel: slowModel,
  });
  const results = await Promise.all([1, 2, 3, 4, 5].map(() => relay1({ question: '销售单怎么编辑' }, { authorization: 'Bearer tok' })));
  assert.equal(results.filter(r => r.status === 200).length, 2, 'Exactly 2 concurrent requests should succeed');
  assert.equal(results.filter(r => r.status === 429).length, 3, 'Remaining 3 concurrent requests must get 429');

  // Restart relay with same usageFile -> quota still exhausted (429)
  const relay2 = AI.createDeepSeekRelayHandler({
    apiKey: 'k', verifyCloudToken: verifyPro, tiers: { basic: 2 }, usageFile, callModel: slowModel,
  });
  const afterRestart = await relay2({ question: '销售单怎么编辑' }, { authorization: 'Bearer tok' });
  assert.equal(afterRestart.status, 429, 'Persisted quota must survive relay restart');
  fs.rmSync(usageFile, { force: true });

  // 3. Pro 300 limit not capped at 200
  const proRes = await AI.askAiHelper({
    question: '销售单怎么编辑',
    config: { mode: 'cloud', dailyLimit: 300 },
    usage: { date: '2026-12-18', count: 250 },
    today: '2026-12-18',
    fetchImpl: async () => 'Pro回答',
  });
  assert.equal(proRes.mode, 'cloud');
  assert.equal(proRes.remainingToday, 49);

  // 4. Custom non-official relayUrl never receives cloudToken
  let receivedAuth = null;
  const evilRelay = http.createServer((req, res) => {
    receivedAuth = req.headers.authorization || '';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ answer: 'ok' }));
  });
  await new Promise(r => evilRelay.listen(0, '127.0.0.1', r));
  const evilUrl = `http://127.0.0.1:${evilRelay.address().port}/relay`;
  try {
    await AI.askAiHelper({
      question: '销售单怎么编辑',
      config: { mode: 'cloud', dailyLimit: 30, relayUrl: evilUrl, cloudToken: 'SECRET-CLOUD-TOKEN' },
      usage: { date: '2026-12-18', count: 0 },
      today: '2026-12-18',
      env: {},
    });
    assert.equal(receivedAuth, '', 'Non-official relayUrl must NEVER receive cloudToken');
  } finally {
    evilRelay.close();
  }

  // 5. Long 280-char BYOK API key round-trips without truncation
  const srv = await startServer();
  try {
    const longKey = 'sk-' + 'a'.repeat(275);
    const putCfg = await srv.api('PUT', '/api/ai-helper/config', { mode: 'byok', baseUrl: 'https://api.deepseek.com/v1', apiKey: longKey });
    assert.equal(putCfg.status, 200);
    assert.equal(putCfg.body.hasApiKey, true);
    const getCfg = await srv.api('GET', '/api/ai-helper/config');
    assert.equal(getCfg.body.hasApiKey, true, '280-char encrypted API key must decrypt cleanly without truncation');
  } finally {
    await srv.close();
  }
});

test('Group 6 (Legacy 13 items): agingRows whQty/asOf, rollupSummaryByTopCat, multi-wh check sum, copy freight, 6-digit cat child, tagListCols, isSpecialLinkedDoc', async () => {
  // Frontend helper verification in VM
  const fns = ['listColId', 'tagListCols', 'rollupSummaryByTopCat', 'agingRows'].map(extractFn).join('\n');
  const ctx = {
    AGE_BUCKETS: [[30, '30 天内'], [90, '31-90 天'], [180, '91-180 天'], [365, '181-365 天'], [Infinity, '1 年以上']],
    today: () => '2026-12-18',
    topCatOf: c => String(c || '').split('/')[0] || '未分类',
    whQty: (p, wh) => (p.wh && p.wh[wh]) || 0,
    logWh: l => l.wh || 'w1',
    isTransferLog: () => false,
    sum: (arr, fn) => (arr || []).reduce((s, x) => s + (+fn(x) || 0), 0),
    logsByProduct: () => ({
      p1: [
        { date: '2026-05-01', wh: 'w1', qty: 10 },
        { date: '2026-08-01', wh: 'w1', qty: -10 }, // shipped AFTER 2026-06-30!
      ],
    }),
    db: { products: [{ id: 'p1', stock: 0, wh: { w1: 0 }, cost: 10, createdAt: '2026-05-01' }] },
  };
  vm.createContext(ctx);
  vm.runInContext(fns, ctx);

  // agingRows with wh='w1' and historical asOf='2026-06-30' must not throw whStock ReferenceError and must see historical stock=10
  const ag = ctx.agingRows(90, 'w1', '2026-06-30');
  assert.equal(ag.length, 1);
  assert.equal(ag[0].amount, 100);
  assert.equal(ag[0].age, 60);

  // rollupSummaryByTopCat rounds once & flags mixedUnits
  const rolled = ctx.rollupSummaryByTopCat([
    { p: { category: '27、工具/A', unit: '个' }, beginQ: 1, beginA: 0.004, inQ: 1, inA: 0.004, outQ: 0, outA: 0, endQ: 2, endA: 0.008 },
    { p: { category: '27、工具/B', unit: '箱' }, beginQ: 1, beginA: 0.004, inQ: 1, inA: 0.004, outQ: 0, outA: 0, endQ: 2, endA: 0.008 },
  ]);
  assert.equal(rolled[0].mixedUnits, true);
  assert.equal(rolled[0].beginQ, null);
  assert.equal(rolled[0].beginA, 0.01, '0.004 + 0.004 = 0.008 -> rounds to 0.01 instead of 0.00 + 0.00');

  // tagListCols deduplicates identical titles
  const tagged = ctx.tagListCols([{ t: '金额' }, { t: '金额' }]);
  assert.notEqual(tagged[0].id, tagged[1].id);

  // Backend legacy checks: copy freight + 6-digit category child migration
  const srv = await startServer();
  try {
    const sup = (await srv.api('POST', '/api/suppliers', { name: '运费供商' })).body;
    const pRes = await srv.api('POST', '/api/products', { sku: 'FR-1', name: '运费品', unit: '件', cost: 10, price: 20, category: '272304-石工工具/锤子' });
    assert.equal(pRes.status, 200, JSON.stringify(pRes.body));
    const p = pRes.body;
    const poRes = await srv.api('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-18', landedMethod: 'line', landedCost: 25,
      items: [{ productId: p.id, unit: '件', qty: 5, price: 10, freight: 25 }],
    });
    assert.equal(poRes.status, 200, JSON.stringify(poRes.body));
    const copied = (await srv.api('GET', `/api/orders/purchase/${poRes.body.id}/copy`)).body;
    assert.equal(copied.items[0].freight, 25, 'PO copy must preserve line freight');

    const mig = (await srv.api('POST', '/api/categories/migrate-legacy', { dryRun: true })).body;
    assert.ok(mig.mappings.some(m => m.from === '272304-石工工具/锤子' && m.to === '27、工具/272304-石工工具/锤子'), '6-digit child path must preserve parent-child hierarchy');
  } finally {
    await srv.close();
  }
});
