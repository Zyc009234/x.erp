import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

async function startServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-sp-link-'));
  const port = 20100 + Math.floor(Math.random() * 400);
  const child = spawn(process.execPath, [path.join(rootDir, 'src/server.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_ADMIN_PASSWORD: 'TestPassword123!' },
    stdio: 'ignore',
  });
  const url = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${url}/api/ping`)).ok) { ready = true; break; } } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ready, 'server failed to start');
  const loginAs = async (username, password) => {
    const r = await fetch(`${url}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const body = await r.json();
    assert.equal(r.status, 200, `login ${username} failed: ${JSON.stringify(body)}`);
    return body.token;
  };
  const token = await loginAs('admin', 'TestPassword123!');
  const api = async (method, p, body, tok = token) => {
    const r = await fetch(`${url}${p}`, {
      method,
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const initData = await api('GET', '/api/data');
  assert.equal(initData.status, 200);
  const curMods = Array.isArray(initData.body.settings?.modules) ? initData.body.settings.modules : [];
  await api('PUT', '/api/settings', {
    ...(initData.body.settings || {}),
    modules: [...new Set([...curMods, 'sales', 'purchase', 'parties', 'inv', 'finance'])],
  });
  return {
    url,
    token,
    loginAs,
    api,
    async close() {
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 150));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('sales-purchase full linkage: direct PO from net shortage, permission guard, bidirectional lookup, arrival reminder & badges', async () => {
  const srv = await startServer();
  try {
    const init = await srv.api('GET', '/api/data');
    assert.equal(init.status, 200);
    const defaultWh = init.body.warehouses?.[0]?.id || init.body.meta?.defaultWh || 'w1';

    // Create product (opening stock 3), customer, supplier
    const prodRes = await srv.api('POST', '/api/products', {
      name: '联动测试电机', sku: 'MTR-01', unit: '台', price: 200, cost: 120, stock: 3, wh: defaultWh,
    });
    assert.equal(prodRes.status, 200, JSON.stringify(prodRes.body));
    const prod = prodRes.body;

    const custRes = await srv.api('POST', '/api/customers', { name: '华东机械客户' });
    assert.equal(custRes.status, 200);
    const cust = custRes.body;

    const supRes = await srv.api('POST', '/api/suppliers', { name: '南方电机供应商' });
    assert.equal(supRes.status, 200);
    const sup = supRes.body;

    // Create sales-only role & user (has sales + parties.all, NO purchase)
    const roleRes = await srv.api('POST', '/api/roles', { name: '纯销售角色', perms: ['sales', 'prod.view', 'parties', 'parties.all'] });
    assert.equal(roleRes.status, 200, JSON.stringify(roleRes.body));
    const userRes = await srv.api('POST', '/api/users', { username: 'salesonly', name: '小王销售', password: 'SalesUser123!', roleId: roleRes.body.id });
    assert.equal(userRes.status, 200, JSON.stringify(userRes.body));
    const salesTok = await srv.loginAs('salesonly', 'SalesUser123!');

    // Create sales order for qty 10 (stock=3 -> net shortage=7)
    const soRes = await srv.api('POST', '/api/orders/sales', {
      partyId: cust.id, date: '2026-12-18', wh: defaultWh,
      items: [{ productId: prod.id, qty: 10, price: 200, unit: '台' }],
    });
    assert.equal(soRes.status, 200, JSON.stringify(soRes.body));
    const so = soRes.body;

    // 1) Permission check: sales-only user cannot call direct-purchase
    const forbid = await srv.api('POST', `/api/orders/sales/${so.id}/direct-purchase`, {
      supplierId: sup.id, wh: defaultWh,
    }, salesTok);
    assert.equal(forbid.status, 403);

    // 2) Shortage preview returns 7
    const sh1 = await srv.api('GET', `/api/orders/sales/${so.id}/shortages?wh=${defaultWh}`);
    assert.equal(sh1.status, 200);
    assert.equal(sh1.body.items.length, 1);
    assert.equal(sh1.body.items[0].qty, 7);
    const lineId = sh1.body.items[0].sourceLineId;

    // 3) Over-shortage guard: qty 8 rejected
    const over = await srv.api('POST', `/api/orders/sales/${so.id}/direct-purchase`, {
      supplierId: sup.id, wh: defaultWh,
      items: [{ sourceLineId: lineId, productId: prod.id, qty: 8, price: 118, unit: '台' }],
    });
    assert.equal(over.status, 409);

    // 4) Direct PO #1 for partial shortage qty 4
    const po1Res = await srv.api('POST', `/api/orders/sales/${so.id}/direct-purchase`, {
      supplierId: sup.id, wh: defaultWh, expectedDate: new Date(Date.now() + 2 * 86400000).toISOString().slice(0, 10),
      items: [{ sourceLineId: lineId, productId: prod.id, qty: 4, price: 118, unit: '台' }],
    });
    assert.equal(po1Res.status, 200, JSON.stringify(po1Res.body));
    const po1 = po1Res.body;
    assert.equal(po1.demandWh, defaultWh);
    assert.equal(po1.salesSource.orderId, so.id);

    // Remaining shortage is now 3 (no double-ordering!)
    const sh2 = await srv.api('GET', `/api/orders/sales/${so.id}/shortages?wh=${defaultWh}`);
    assert.equal(sh2.status, 200);
    assert.equal(sh2.body.items[0].qty, 3);

    // Direct PO #2 for remaining shortage qty 3
    const po2Res = await srv.api('POST', `/api/orders/sales/${so.id}/direct-purchase`, {
      supplierId: sup.id, wh: defaultWh,
      items: [{ sourceLineId: lineId, productId: prod.id, qty: 3, price: 115, unit: '台' }],
    });
    assert.equal(po2Res.status, 200, JSON.stringify(po2Res.body));
    const po2 = po2Res.body;

    // Subsequent direct-purchase blocked (0 remaining shortage)
    const dup = await srv.api('POST', `/api/orders/sales/${so.id}/direct-purchase`, {
      supplierId: sup.id, wh: defaultWh,
    });
    assert.equal(dup.status, 409);

    // 5) Sales list badge is 'purchasing'
    const d1 = await srv.api('GET', '/api/data');
    const soRow1 = d1.body.data.sales.find((x) => x.id === so.id);
    assert.equal(soRow1.purchaseLinkSummary.status, 'purchasing');
    assert.equal(soRow1.purchaseLinkSummary.poCount, 2);
    assert.equal(soRow1.purchaseLinkSummary.orderedQty, 7);
    assert.equal(soRow1.purchaseLinkSummary.receivedQty, 0);

    // 6) Bidirectional lookup: sales -> POs & PO -> sales
    const sLinks = await srv.api('GET', `/api/orders/sales/${so.id}/links`);
    assert.equal(sLinks.status, 200);
    assert.equal(sLinks.body.purchases.length, 2);
    assert.equal(sLinks.body.purchases[0].via, 'direct');
    assert.equal(sLinks.body.purchases[0].clickable, true);

    // Sales-only user gets non-clickable PO references (permission-safe)
    const sLinksSalesUser = await srv.api('GET', `/api/orders/sales/${so.id}/links`, undefined, salesTok);
    assert.equal(sLinksSalesUser.status, 200);
    assert.equal(sLinksSalesUser.body.purchases[0].clickable, false);

    const pLinks = await srv.api('GET', `/api/orders/purchase/${po1.id}/links`);
    assert.equal(pLinks.status, 200);
    assert.equal(pLinks.body.sales.length, 1);
    assert.equal(pLinks.body.sales[0].id, so.id);
    assert.equal(pLinks.body.sales[0].no, so.no);
    assert.equal(pLinks.body.sales[0].clickable, true);

    // 7) Inbound PO #1 (qty 4) -> partial_arrived + arrivalNotice (readyToShip: false)
    if (po1.status === '待审核') {
      const ap1 = await srv.api('POST', `/api/orders/purchase/${po1.id}/approve`, {});
      assert.equal(ap1.status, 200, JSON.stringify(ap1.body));
    }
    const in1 = await srv.api('POST', `/api/orders/purchase/${po1.id}/inbound`, { wh: defaultWh });
    assert.equal(in1.status, 200, JSON.stringify(in1.body));

    const d2 = await srv.api('GET', '/api/data');
    const soRow2 = d2.body.data.sales.find((x) => x.id === so.id);
    assert.equal(soRow2.purchaseLinkSummary.status, 'partial_arrived');
    assert.equal(soRow2.purchaseLinkSummary.receivedQty, 4);
    assert.equal(soRow2.purchaseLinkSummary.arrivalPct, 57);
    assert.equal(soRow2.arrivalNotice.readyToShip, false);

    // 8) Inbound PO #2 (qty 3) -> arrived_ready + arrivalNotice (readyToShip: true) + todo reminder
    if (po2.status === '待审核') {
      const ap2 = await srv.api('POST', `/api/orders/purchase/${po2.id}/approve`, {});
      assert.equal(ap2.status, 200, JSON.stringify(ap2.body));
    }
    const in2 = await srv.api('POST', `/api/orders/purchase/${po2.id}/inbound`, { wh: defaultWh });
    assert.equal(in2.status, 200, JSON.stringify(in2.body));

    const d3 = await srv.api('GET', '/api/data');
    const soRow3 = d3.body.data.sales.find((x) => x.id === so.id);
    assert.equal(soRow3.purchaseLinkSummary.status, 'arrived_ready');
    assert.equal(soRow3.purchaseLinkSummary.receivedQty, 7);
    assert.equal(soRow3.purchaseLinkSummary.arrivalPct, 100);
    assert.equal(soRow3.arrivalNotice.readyToShip, true);
    assert.match(soRow3.arrivalNotice.message, new RegExp(so.no));
    assert.ok(d3.body.data.todos.some((t) => t.title.includes(so.no) && !t.done), 'Expected arrival todo reminder');

    // 9) Ship the sales order -> badge clears to 'none'
    const shipRes = await srv.api('POST', `/api/orders/sales/${so.id}/ship`, { wh: defaultWh });
    assert.equal(shipRes.status, 200, JSON.stringify(shipRes.body));
    const d4 = await srv.api('GET', '/api/data');
    const soRow4 = d4.body.data.sales.find((x) => x.id === so.id);
    assert.equal(soRow4.status, '已发货');
    assert.equal(soRow4.purchaseLinkSummary.status, 'none');
  } finally {
    await srv.close();
  }
});

test('PR-to-PO linkage path also shows bidirectional links and triggers arrival reminder', async () => {
  const srv = await startServer();
  try {
    const init = await srv.api('GET', '/api/data');
    const defaultWh = init.body.warehouses?.[0]?.id || init.body.meta?.defaultWh || 'w1';
    const prod = (await srv.api('POST', '/api/products', { name: '请购联动阀门', sku: 'VLV-02', unit: '个', price: 80, cost: 40, stock: 0, wh: defaultWh })).body;
    const cust = (await srv.api('POST', '/api/customers', { name: '请购测试客户' })).body;
    const sup = (await srv.api('POST', '/api/suppliers', { name: '请购测试供应商' })).body;

    // Second approver user (PR cannot be self-approved)
    const appRole = (await srv.api('POST', '/api/roles', { name: '请购审批员', perms: ['purchase', 'purchase.request', 'purchase.request.approve'] })).body;
    const uApp = await srv.api('POST', '/api/users', { username: 'approver1', name: '李审批', password: 'Approver123!', roleId: appRole.id });
    assert.equal(uApp.status, 200, JSON.stringify(uApp.body));
    const appTok = await srv.loginAs('approver1', 'Approver123!');

    const so = (await srv.api('POST', '/api/orders/sales', {
      partyId: cust.id, date: '2026-12-18', wh: defaultWh,
      items: [{ productId: prod.id, qty: 5, price: 80, unit: '个' }],
    })).body;

    const sh = await srv.api('GET', `/api/orders/sales/${so.id}/shortages?wh=${defaultWh}`);
    const prRes = await srv.api('POST', `/api/orders/sales/${so.id}/purchase-requests`, {
      wh: defaultWh, purpose: `销售单 ${so.no} 缺货请购`, idempotencyKey: 'pr-link-save-001',
      items: [{ sourceLineId: sh.body.items[0].sourceLineId, productId: prod.id, qty: 5, unit: '个', estimatedPrice: 40 }],
    });
    assert.equal(prRes.status, 200, JSON.stringify(prRes.body));
    const pr = prRes.body;

    const sub = await srv.api('POST', `/api/purchase-requests/${pr.id}/actions/submit`, {
      version: pr.version, idempotencyKey: 'pr-link-sub-001',
      steps: [{ name: '审批', mode: 'any', approvers: ['approver1'] }],
    });
    assert.equal(sub.status, 200, JSON.stringify(sub.body));

    const appr = await srv.api('POST', `/api/purchase-requests/${pr.id}/actions/approve`, {
      version: sub.body.version, idempotencyKey: 'pr-link-app-001',
    }, appTok);
    assert.equal(appr.status, 200, JSON.stringify(appr.body));

    const conv = await srv.api('POST', '/api/purchase-requests/convert', {
      supplierId: sup.id, idempotencyKey: 'pr-link-conv-001',
      sources: [{ requestId: pr.id, lineId: appr.body.items[0].lineId, version: appr.body.version, qty: 5 }],
    });
    assert.equal(conv.status, 200, JSON.stringify(conv.body));
    const po = conv.body;

    // Bidirectional links via PR
    const sLinks = await srv.api('GET', `/api/orders/sales/${so.id}/links`);
    assert.equal(sLinks.body.requests.length, 1);
    assert.equal(sLinks.body.requests[0].id, pr.id);
    assert.equal(sLinks.body.purchases.length, 1);
    assert.equal(sLinks.body.purchases[0].id, po.id);
    assert.equal(sLinks.body.purchases[0].via, 'pr');

    const pLinks = await srv.api('GET', `/api/orders/purchase/${po.id}/links`);
    assert.equal(pLinks.body.requests.length, 1);
    assert.equal(pLinks.body.sales.length, 1);
    assert.equal(pLinks.body.sales[0].id, so.id);
    assert.equal(pLinks.body.sales[0].via, 'pr');

    // Inbound PO -> triggers arrived_ready + arrivalNotice
    if (po.status === '待审核') await srv.api('POST', `/api/orders/purchase/${po.id}/approve`, {});
    const inRes = await srv.api('POST', `/api/orders/purchase/${po.id}/inbound`, { wh: defaultWh });
    assert.equal(inRes.status, 200, JSON.stringify(inRes.body));

    const d = await srv.api('GET', '/api/data');
    const soRow = d.body.data.sales.find((x) => x.id === so.id);
    assert.equal(soRow.purchaseLinkSummary.status, 'arrived_ready');
    assert.equal(soRow.arrivalNotice.readyToShip, true);
  } finally {
    await srv.close();
  }
});
