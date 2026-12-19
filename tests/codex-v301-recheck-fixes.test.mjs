import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const HTML = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');

async function startServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-v301-recheck-'));
  const port = 23100 + Math.floor(Math.random() * 800);
  const child = spawn(process.execPath, [path.join(rootDir, 'src', 'server.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    cwd: rootDir,
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_ADMIN_PASSWORD: 'TestPassword123!' },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`${base}/api/ping`); if (r.ok) { ready = true; break; } } catch {}
    await new Promise(r => setTimeout(r, 100));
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
    await new Promise(r => { const t = setTimeout(r, 1500); child.once('exit', () => { clearTimeout(t); r(); }); });
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { api, login, close };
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

test('Step 1 (B01/B02/B03 & M04): PO short-close payable cap, reject pending close, void close doc, remark edit preserves close', async () => {
  const srv = await startServer();
  try {
    const wh1 = (await srv.api('GET', '/api/data')).body.data.warehouses[0];
    const sup = (await srv.api('POST', '/api/suppliers', { name: '结案供应商' })).body;
    const p = (await srv.api('POST', '/api/products', { sku: 'SC-1', name: '结案品', unit: '件', cost: 50, price: 80 })).body;

    // B01: 10 * 50 = 500, receive 4 + short-close -> settled total = 200; paying 500 blocked, paying 200 allowed
    const po1 = (await srv.api('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-18', storeId: wh1.id,
      items: [{ productId: p.id, qty: 10, price: 50 }],
    })).body;
    await srv.api('POST', `/api/orders/purchase/${po1.id}/approve`, {});
    const r1 = await srv.api('POST', `/api/orders/purchase/${po1.id}/receive`, {
      wh: wh1.id, items: [{ lineId: po1.items[0].lineId, productId: p.id, qty: 4, diffReason: '差额结案', closeLine: true }],
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.body.order.status, '已入库');

    // M04: tracker counts.closed === 1
    const trk = (await srv.api('GET', '/api/orders/purchase/arrival-tracker')).body;
    assert.equal(trk.counts.closed, 1);

    const payOver = await srv.api('POST', `/api/orders/purchase/${po1.id}/pay`, { amount: 500, date: '2026-12-18' });
    assert.equal(payOver.status, 400, 'Paying original 500 after 4/10 short-close must be rejected');
    const payOk = await srv.api('POST', `/api/orders/purchase/${po1.id}/pay`, { amount: 200, date: '2026-12-18' });
    assert.equal(payOk.status, 200, 'Paying settled 200 must succeed');

    // B03(b): Editing ONLY remark on short-closed PO must preserve lineClosed and status=已入库
    const edRemark = await srv.api('PUT', `/api/orders/purchase/${po1.id}`, {
      partyId: sup.id, date: '2026-12-18', storeId: wh1.id, remark: '仅改备注',
      items: [{ lineId: po1.items[0].lineId, productId: p.id, qty: 10, price: 50 }],
    });
    assert.equal(edRemark.status, 200);
    assert.equal(edRemark.body.status, '已入库');
    assert.equal(edRemark.body.items[0].lineClosed, true);
    const tryMore = await srv.api('POST', `/api/orders/purchase/${po1.id}/receive`, {
      wh: wh1.id, items: [{ lineId: po1.items[0].lineId, productId: p.id, qty: 6 }],
    });
    assert.equal(tryMore.status, 409, 'Must still reject receiving after remark edit');

    // B03(a): Voiding the short-close inbound doc must clear lineClosed so PO can be received again
    const po2 = (await srv.api('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-18', storeId: wh1.id,
      items: [{ productId: p.id, qty: 10, price: 50 }],
    })).body;
    await srv.api('POST', `/api/orders/purchase/${po2.id}/approve`, {});
    const r2 = (await srv.api('POST', `/api/orders/purchase/${po2.id}/receive`, {
      wh: wh1.id, items: [{ lineId: po2.items[0].lineId, productId: p.id, qty: 4, diffReason: '差额结案', closeLine: true }],
    })).body;
    await srv.api('POST', `/api/stockdocs/${r2.doc.id}/void`, { reason: '作废结案入库单' });
    const reRecv = await srv.api('POST', `/api/orders/purchase/${po2.id}/receive`, {
      wh: wh1.id, items: [{ lineId: po2.items[0].lineId, productId: p.id, qty: 5 }],
    });
    assert.equal(reRecv.status, 200, 'After voiding short-close doc, PO must accept new receipts');

    // B02: Receive 2 (normal) -> enable docApprove.in -> receive 3 + short-close (pending) -> reject -> PO stays 已审核 & can receive again
    const po3 = (await srv.api('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-18', storeId: wh1.id,
      items: [{ productId: p.id, qty: 10, price: 50 }],
    })).body;
    await srv.api('POST', `/api/orders/purchase/${po3.id}/approve`, {});
    await srv.api('POST', `/api/orders/purchase/${po3.id}/receive`, {
      wh: wh1.id, items: [{ lineId: po3.items[0].lineId, productId: p.id, qty: 2 }],
    });
    await srv.api('PUT', '/api/settings', { docApprove: { in: true, out: false } });
    const pendClose = (await srv.api('POST', `/api/orders/purchase/${po3.id}/receive`, {
      wh: wh1.id, items: [{ lineId: po3.items[0].lineId, productId: p.id, qty: 3, diffReason: '差额结案', closeLine: true }],
    })).body;
    assert.equal(pendClose.doc.status, '待审核');
    await srv.api('POST', `/api/stockdocs/${pendClose.doc.id}/reject`, { reason: '数量不符驳回' });
    await srv.api('PUT', '/api/settings', { docApprove: { in: false, out: false } });
    const po3Now = (await srv.api('GET', '/api/data')).body.data.purchases.find(x => x.id === po3.id);
    assert.equal(po3Now.status, '已审核', 'Rejected pending close must NOT mark PO 已入库');
    assert.equal(po3Now.items[0].lineClosed, undefined, 'Rejected pending close must NOT set lineClosed');
    const recvAgain = await srv.api('POST', `/api/orders/purchase/${po3.id}/receive`, {
      wh: wh1.id, items: [{ lineId: po3.items[0].lineId, productId: p.id, qty: 4 }],
    });
    assert.equal(recvAgain.status, 200, 'Must be able to receive again after rejecting pending close');
  } finally {
    await srv.close();
  }
});

test('Step 2 & 3 (B04/B05/H01/H02/H03/H04/H05): demandWh in normal inbound, /api/data purchase cost mask, arrival todo/poNo isolation, wh2 defaultBin isolation, short-close reopen & edit over-purchase', async () => {
  const srv = await startServer();
  try {
    const wh1 = (await srv.api('GET', '/api/data')).body.data.warehouses[0];
    const wh2 = (await srv.api('POST', '/api/warehouses', { name: '二号门店', code: 'S2', kind: 'store' })).body;
    const cust = (await srv.api('POST', '/api/customers', { name: '需求客户' })).body;
    const sup = (await srv.api('POST', '/api/suppliers', { name: '需求供商' })).body;
    const p1 = (await srv.api('POST', '/api/products', { sku: 'S2-P1', name: '商品一', unit: '件', cost: 50, price: 80 })).body;
    const p2 = (await srv.api('POST', '/api/products', { sku: 'S2-P2', name: '商品二', unit: '件', cost: 30, price: 60 })).body;

    // H05: First inbound in wh2 with wh2-only bin must NOT pollute global defaultBin for wh1 user
    await srv.api('POST', '/api/stockdocs', {
      dir: 'in', type: '其他入库', wh: wh2.id, date: '2026-12-18',
      items: [{ productId: p2.id, unit: '件', qty: 5, price: 30, bin: 'S2-ONLY-BIN' }],
    });
    const rWh1 = (await srv.api('POST', '/api/roles', { name: '一店无成本', perms: ['inv.view', 'inv.in', 'prod.view', 'purchase'] })).body;
    const uWh1 = (await srv.api('POST', '/api/users', { username: 'uwh1', name: '一店员', password: 'Password123!', roleId: rWh1.id })).body;
    await srv.api('PUT', '/api/settings/store-scopes', { users: { [uWh1.id]: [wh1.id] }, roles: {} });
    const tokWh1 = await srv.login('uwh1', 'Password123!');
    const dWh1 = (await srv.api('GET', '/api/data', undefined, tokWh1)).body.data;
    const p2Wh1 = dWh1.products.find(x => x.id === p2.id);
    assert.equal(p2Wh1.defaultBin, '', 'wh2 first bin must not leak into wh1 defaultBin');

    // Create sales order for 10 units of p1 in wh1 -> direct purchase
    const sale = (await srv.api('POST', '/api/orders/sales', {
      partyId: cust.id, date: '2026-12-18', storeId: wh1.id,
      items: [{ productId: p1.id, qty: 10, price: 80 }],
    })).body;
    const po = (await srv.api('POST', `/api/orders/sales/${sale.id}/direct-purchase`, { supplierId: sup.id, wh: wh1.id })).body;

    // H02: Editing linked PO qty 10 -> 15 must be rejected (409)
    const overEdit = await srv.api('PUT', `/api/orders/purchase/${po.id}`, {
      partyId: sup.id, date: '2026-12-18', storeId: wh1.id,
      items: [{ lineId: po.items[0].lineId, productId: p1.id, qty: 15, price: 50 }],
    });
    assert.equal(overEdit.status, 409, 'Editing linked PO qty above sales shortage must fail');

    await srv.api('POST', `/api/orders/purchase/${po.id}/approve`, {});

    // B05: No-cost user calling /api/data must NOT see purchase price/cost
    const dWh1Po = (await srv.api('GET', '/api/data', undefined, tokWh1)).body.data.purchases.find(x => x.id === po.id);
    assert.equal(dWh1Po.items[0].price, undefined, '/api/data must mask purchase price for user without inv.cost');

    // B04: Normal POST /api/stockdocs into wh2 for demandWh=wh1 PO must be rejected (409)
    const wrongNormalIn = await srv.api('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', wh: wh2.id, date: '2026-12-18',
      srcOrderKind: 'purchase', srcOrderId: po.id,
      items: [{ sourceLineId: po.items[0].lineId, productId: p1.id, unit: '件', qty: 10, price: 50 }],
    });
    assert.equal(wrongNormalIn.status, 409, 'Normal inbound into wrong warehouse must be rejected when demandWh is set');

    // H01: Receive 4 + short-close -> remaining 6 shortage must reopen for direct-purchase!
    await srv.api('POST', `/api/orders/purchase/${po.id}/receive`, {
      wh: wh1.id, items: [{ lineId: po.items[0].lineId, productId: p1.id, qty: 4, diffReason: '差额结案', closeLine: true }],
    });
    const poRebuy = await srv.api('POST', `/api/orders/sales/${sale.id}/direct-purchase`, { supplierId: sup.id, wh: wh1.id });
    assert.equal(poRebuy.status, 200, 'Short-closed 6 units must reopen sales shortage for re-purchase');
    assert.equal(poRebuy.body.items[0].qty, 6);

    // Receive remaining 6 -> arrived_ready + arrival todo created
    await srv.api('POST', `/api/orders/purchase/${poRebuy.body.id}/approve`, {});
    await srv.api('POST', `/api/orders/purchase/${poRebuy.body.id}/receive`, {
      wh: wh1.id, items: [{ lineId: poRebuy.body.items[0].lineId, productId: p1.id, qty: 6 }],
    });

    // H04: Product-view-only user sees 0 arrival todos; sales-only user (no purchase perm) sees arrivalNotice WITHOUT poNo
    const rProdOnly = (await srv.api('POST', '/api/roles', { name: '仅看商品', perms: ['prod.view'] })).body;
    const rSalesNoPo = (await srv.api('POST', '/api/roles', { name: '纯销售', perms: ['sales', 'parties', 'parties.all', 'prod.view'] })).body;
    await srv.api('POST', '/api/users', { username: 'uprod', name: '商品员', password: 'Password123!', roleId: rProdOnly.id });
    await srv.api('POST', '/api/users', { username: 'usale', name: '销售员', password: 'Password123!', roleId: rSalesNoPo.id });
    const tokProd = await srv.login('uprod', 'Password123!');
    const tokSale = await srv.login('usale', 'Password123!');
    const dProd = (await srv.api('GET', '/api/data', undefined, tokProd)).body.data;
    assert.equal(dProd.todos.some(t => String(t.ref || '').startsWith('arrival:')), false, 'Product-only user must not see arrival todos');
    const dSale = (await srv.api('GET', '/api/data', undefined, tokSale)).body.data;
    const sVis = dSale.sales.find(x => x.id === sale.id);
    assert.equal(sVis.arrivalNotice.poNo, undefined, 'Sales user without purchase perm must not see arrivalNotice.poNo');

    // H03: Pending outbound doc reserves 5 units -> arrivalNotice.readyToShip must flip to false & arrival todo hidden
    await srv.api('PUT', '/api/settings', { docApprove: { in: false, out: true } });
    await srv.api('POST', '/api/stockdocs', {
      dir: 'out', type: '其他出库', wh: wh1.id, date: '2026-12-18',
      items: [{ productId: p1.id, unit: '件', qty: 5 }],
    });
    const dAdminNow = (await srv.api('GET', '/api/data')).body.data;
    const sAdmin = dAdminNow.sales.find(x => x.id === sale.id);
    assert.equal(sAdmin.purchaseLinkSummary.status, 'partial_arrived');
    assert.equal(sAdmin.arrivalNotice.readyToShip, false, 'Pending outbound reservation must flip arrivalNotice.readyToShip to false');
    assert.equal(dAdminNow.todos.some(t => String(t.ref || '').startsWith(`arrival:${sale.id}:`)), false, 'Stale arrival todo must be hidden when no longer readyToShip');
  } finally {
    await srv.close();
  }
});

test('Step 4 & 5 (H06/H07/M06/Confirm#2): grain customer confirmation direction, real per-wh aging, bin import code mode & update no-inherit', async () => {
  // H07: Real logsByProduct + agingRows with wh='w1' must NOT mix w2 logs!
  const fns = ['logsByProduct', 'agingRows'].map(extractFn).join('\n');
  const ctx = {
    META: { defaultWh: 'w1' },
    AGE_BUCKETS: [[30, '30 天内'], [90, '31-90 天'], [180, '91-180 天'], [365, '181-365 天'], [Infinity, '1 年以上']],
    logAsc: (a, b) => (a.date + (a.time || '') + a.id).localeCompare(b.date + (b.time || '') + b.id),
    logWh: l => l.wh || 'w1',
    voidedDocNos: () => new Set(),
    isVoidedLog: () => false,
    isTransferLog: () => false,
    whQty: (p, wh) => (p.wh && p.wh[wh]) || 0,
    today: () => '2026-03-15',
    sum: (arr, fn) => (arr || []).reduce((s, x) => s + (+fn(x) || 0), 0),
    db: {
      products: [{ id: 'p1', stock: 16, wh: { w1: 10, w2: 6 }, cost: 10, createdAt: '2026-01-01' }],
      stockLogs: [
        { id: 'l1', productId: 'p1', wh: 'w1', date: '2026-01-01', qty: 10 },
        { id: 'l2', productId: 'p1', wh: 'w2', date: '2026-03-01', qty: 6 },
      ],
    },
  };
  vm.createContext(ctx);
  vm.runInContext(fns, ctx);
  const agFeb = ctx.agingRows(90, 'w1', '2026-02-01');
  assert.equal(agFeb[0].amount, 100, 'w1 historical stock on 2026-02-01 must be 100 (w2 Mar 1 log must not be subtracted)');
  const agMar = ctx.agingRows(90, 'w1', '2026-03-15');
  assert.equal(agMar[0].age, 73, 'w1 age on 2026-03-15 must be 73 days (Jan 1 -> Mar 15), not diluted by w2');

  // H06: Customer-side grain purchase confirmation (group='buy' from dir='out') must be 未付款 (NOT 未收款)
  const grainFns = ['statementPayMeta'].map(extractFn).join('\n');
  const gCtx = { db: { finance: [] }, currencyFor: () => 'CNY', orderTotal: () => 0, ppAllocs: () => [] };
  vm.createContext(gCtx);
  vm.runInContext(grainFns, gCtx);
  const pmBuyConf = gCtx.statementPayMeta('grain', { no: 'QC-1', kind: '收购确认单', group: 'buy', docDir: 'in', docTotal: 500, docPaid: 0, amount: 500, paid: 0 });
  assert.equal(pmBuyConf.label, '未付款');

  // M06 & Confirm #2: Bin import warehouseMatchMode='code' + update does NOT overwrite room/shelf with inherited row-above values
  const srv = await startServer();
  try {
    const whA = (await srv.api('GET', '/api/data')).body.data.warehouses[0];
    const whB = (await srv.api('POST', '/api/warehouses', { name: '一区', code: 'Beta', kind: 'store' })).body;
    await srv.api('PUT', `/api/warehouses/${whA.id}`, { name: 'Alpha', code: '一区' });

    // warehouseMatchMode='code' -> '一区' must match whA (code='一区'), NOT whB (name='一区')
    const impCode = await srv.api('POST', '/api/warehouse-bins/import', {
      warehouseMatchMode: 'code',
      rows: [{ warehouse: '一区', room: 'R1', shelf: 'S1', code: 'CODE-WIN-1', note: 'init' }],
    });
    assert.equal(impCode.status, 200);
    const bin1 = (await srv.api('GET', '/api/data')).body.data.warehouseBins.find(b => b.code === 'CODE-WIN-1');
    assert.equal(bin1.whId, whA.id, 'warehouseMatchMode=code must prioritize warehouse code over name');

    // Confirm #2: Update existing bin on row 2 with blank room/shelf must NOT inherit row 1's room/shelf!
    await srv.api('POST', '/api/warehouse-bins', { whId: whA.id, room: 'OLD-R', shelf: 'OLD-S', code: 'EXIST-2', note: 'old' });
    const impUpd = await srv.api('POST', '/api/warehouse-bins/import', {
      updateExisting: true,
      warehouseMatchMode: 'code',
      rows: [
        { warehouse: '一区', room: 'ROW1-R', shelf: 'ROW1-S', code: 'NEW-1', note: 'new' },
        { warehouse: '', room: '', shelf: '', code: 'EXIST-2', note: 'updated-note' },
      ],
    });
    assert.equal(impUpd.status, 200);
    const ex2 = (await srv.api('GET', '/api/data')).body.data.warehouseBins.find(b => b.code === 'EXIST-2');
    assert.equal(ex2.room, 'OLD-R', 'Updating existing bin with blank room must preserve original room');
    assert.equal(ex2.shelf, 'OLD-S', 'Updating existing bin with blank shelf must preserve original shelf');
    assert.equal(ex2.note, 'updated-note');
  } finally {
    await srv.close();
  }
});
