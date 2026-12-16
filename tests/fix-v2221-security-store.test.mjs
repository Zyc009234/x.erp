import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { start } from './helpers/open-api.mjs';

async function apiAs(base, token, method, path, body) {
  const r = await fetch(base + path, {
    method,
    headers: {
      Authorization: 'Bearer ' + token,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, text, json };
}

test('Blocker-1: publicSettings strips webdav.password, pluginTokens, and storeScopes from /api/data for both staff and admin', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'] });

  const secretPwd = 'WebDAV-Super-Secret-9988!';
  await h.ok('PUT', '/api/settings/webdav', {
    url: 'http://127.0.0.1:9999/dav',
    username: 'davuser',
    password: secretPwd,
    folder: 'xerp',
    autoDaily: true,
    keepCount: 5,
  });
  const tok = await h.ok('POST', '/api/plugin-tokens', { name: 'MyPluginTok' });
  assert.ok(tok.token);

  const role = await h.ok('POST', '/api/roles', { name: '普通员', perms: ['inv.view', 'sales', 'prod.view'] });
  const user = await h.ok('POST', '/api/users', { username: 'staff1', name: '普通员工', password: 'Password123!', roleId: role.id });
  await h.ok('PUT', '/api/settings/store-scopes', { roles: { [role.id]: ['w1'] }, users: {} });

  const login = await fetch(h.base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'staff1', password: 'Password123!' }),
  });
  assert.equal(login.status, 200);
  const staffToken = (await login.json()).token;

  // Non-admin /api/data must NOT contain webdav, pluginTokens, storeScopes, or plaintext password
  const staffData = await apiAs(h.base, staffToken, 'GET', '/api/data');
  assert.equal(staffData.status, 200);
  assert.equal(staffData.json.settings.webdav, undefined);
  assert.equal(staffData.json.settings.pluginTokens, undefined);
  assert.equal(staffData.json.settings.storeScopes, undefined);
  assert.ok(!staffData.text.includes(secretPwd), 'staff /api/data leaked plaintext webdav password');
  assert.ok(!staffData.text.includes('MyPluginTok'), 'staff /api/data leaked plugin token metadata');

  // Admin /api/data also must NOT leak raw webdav.password / pluginTokens / storeScopes
  const adminData = await apiAs(h.base, h.token, 'GET', '/api/data');
  assert.equal(adminData.status, 200);
  assert.equal(adminData.json.settings.webdav, undefined);
  assert.equal(adminData.json.settings.pluginTokens, undefined);
  assert.equal(adminData.json.settings.storeScopes, undefined);
  assert.ok(!adminData.text.includes(secretPwd), 'admin /api/data leaked plaintext webdav password');

  // Admin masked WebDAV endpoint still works; staff gets 403
  const adminDav = await apiAs(h.base, h.token, 'GET', '/api/backup/webdav');
  assert.equal(adminDav.status, 200);
  assert.equal(adminDav.json.hasPassword, true);
  assert.ok(!adminDav.json.password && !adminDav.text.includes(secretPwd));
  const staffDav = await apiAs(h.base, staffToken, 'GET', '/api/backup/webdav');
  assert.equal(staffDav.status, 403);
});

test('Blocker-2 + High-1: role-level store scope via role_id works, cache updates, and all direct REST endpoints enforce store isolation', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'] });
  await h.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports', 'shipping'],
    orderApprove: { sales: false, purchase: false },
    docApprove: { in: true, out: true },
  });

  const storeA = await h.ok('POST', '/api/warehouses', { name: '东城门店', kind: 'store', code: 'SA' });
  const storeB = await h.ok('POST', '/api/warehouses', { name: '西城门店', kind: 'store', code: 'SB' });
  const prod = await h.ok('POST', '/api/products', { sku: 'ISO-P1', name: '隔离测试商品', unit: '个', cost: 10, price: 30, stock: 50, wh: storeA.id });
  // Put initial stock into Store B via approved stockDoc
  const inB = await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', date: '2026-12-10', wh: storeB.id, items: [{ productId: prod.id, unit: '个', qty: 40, price: 10 }] });
  await h.ok('POST', `/api/stockdocs/${inB.id}/approve`, {});
  // Also create a pending stockDoc in Store B
  const pendingB = await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', date: '2026-12-10', wh: storeB.id, items: [{ productId: prod.id, unit: '个', qty: 5, price: 10 }] });

  const cust = await h.ok('POST', '/api/customers', { name: '通用客户', contact: '张', phone: '13900001111' });
  const soA = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-10', storeId: storeA.id, items: [{ productId: prod.id, unit: '个', qty: 2, price: 30 }] });
  const soB = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-10', storeId: storeB.id, items: [{ productId: prod.id, unit: '个', qty: 3, price: 30 }] });
  const soB2 = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-10', storeId: storeB.id, items: [{ productId: prod.id, unit: '个', qty: 1, price: 30 }] });
  // Pay part of soB so it has a finance record
  await h.ok('POST', `/api/orders/sales/${soB.id}/pay`, { amount: 20, date: '2026-12-10' });
  const finList = (await h.ok('GET', '/api/data')).data.finance;
  const soBPayFin = finList.find(f => f.ref === soB.no);
  assert.ok(soBPayFin);

  // Voided Store B order (for testing DELETE /api/orders/sales/:id)
  const soBVoid = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-10', storeId: storeB.id, items: [{ productId: prod.id, unit: '个', qty: 1, price: 30 }] });
  await h.ok('POST', `/api/orders/sales/${soBVoid.id}/cancel`, { reason: '测试作废' });

  // Store B checkDoc & transfer & partyPayment
  const chkB = await h.ok('POST', '/api/checkdocs', { wh: storeB.id, productIds: [prod.id] });
  const trB = await h.ok('POST', '/api/transfers', { from: storeB.id, to: storeA.id, date: '2026-12-10', items: [{ productId: prod.id, unit: '个', qty: 2 }] });
  const ppB = await h.ok('POST', '/api/party-payments', { partyType: 'customer', partyId: cust.id, amount: 10, date: '2026-12-10', orderId: soB.id });
  const ppUnappliedA = await h.ok('POST', '/api/party-payments', { partyType: 'customer', partyId: cust.id, amount: 15, date: '2026-12-10', storeId: storeA.id });

  // Create custom role with broad perms, restrict ONLY by role_id (NO user-level scope!)
  const roleA = await h.ok('POST', '/api/roles', {
    name: '东城店长',
    perms: ['inv.view', 'inv.in', 'inv.out', 'inv.approve', 'inv.void', 'inv.check', 'inv.checkpost', 'inv.transfer', 'inv.others', 'prod.view', 'prod.edit', 'sales', 'purchase', 'parties', 'parties.all', 'finance', 'reports', 'ship.edit'],
  });
  const userA = await h.ok('POST', '/api/users', { username: 'mgr_role_a', name: '东城角色店长', password: 'Password123!', roleId: roleA.id });
  await h.ok('PUT', '/api/settings/store-scopes', { roles: { [roleA.id]: [storeA.id] }, users: {} });

  const login = await fetch(h.base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'mgr_role_a', password: 'Password123!' }),
  });
  assert.equal(login.status, 200);
  const tokA = (await login.json()).token;

  // Blocker-2: verify role_id scope applies in /api/data
  const d1 = await apiAs(h.base, tokA, 'GET', '/api/data');
  assert.equal(d1.status, 200);
  assert.deepEqual(d1.json.user.allowedStores, [storeA.id]);
  assert.ok(d1.json.data.sales.some(o => o.id === soA.id));
  assert.ok(!d1.json.data.sales.some(o => o.id === soB.id));

  // Verify user-level override takes precedence AND cache invalidates immediately
  await h.ok('PUT', '/api/settings/store-scopes', { roles: { [roleA.id]: [storeA.id] }, users: { [userA.id]: [storeB.id] } });
  const d2 = await apiAs(h.base, tokA, 'GET', '/api/data');
  assert.deepEqual(d2.json.user.allowedStores, [storeB.id]);
  assert.ok(d2.json.data.sales.some(o => o.id === soB.id));
  assert.ok(!d2.json.data.sales.some(o => o.id === soA.id));

  // Revert back to role-level Store A only
  await h.ok('PUT', '/api/settings/store-scopes', { roles: { [roleA.id]: [storeA.id] }, users: {} });
  const d3 = await apiAs(h.base, tokA, 'GET', '/api/data');
  assert.deepEqual(d3.json.user.allowedStores, [storeA.id]);

  // High-1: Direct REST endpoints must all enforce store isolation
  // 1) GET /api/orders/sales & GET /api/orders/sales/:id
  const listSales = await apiAs(h.base, tokA, 'GET', '/api/orders/sales');
  assert.equal(listSales.status, 200);
  assert.ok(listSales.json.some(o => o.id === soA.id));
  assert.ok(!listSales.json.some(o => o.id === soB.id));
  assert.equal((await apiAs(h.base, tokA, 'GET', `/api/orders/sales/${soB.id}`)).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'GET', `/api/orders/sales/${soA.id}`)).status, 200);

  // 2) editPay (PUT / DELETE /api/orders/sales/:id/pays/:fid)
  assert.equal((await apiAs(h.base, tokA, 'PUT', `/api/orders/sales/${soB.id}/pays/${soBPayFin.id}`, { amount: 15 })).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'DELETE', `/api/orders/sales/${soB.id}/pays/${soBPayFin.id}`)).status, 403);

  // 3) deleteOrder
  assert.equal((await apiAs(h.base, tokA, 'DELETE', `/api/orders/sales/${soBVoid.id}`)).status, 403);

  // 4) adjustStock (POST /api/stock/:id)
  assert.equal((await apiAs(h.base, tokA, 'POST', `/api/stock/${prod.id}`, { mode: 'check', qty: 99, wh: storeB.id })).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'POST', `/api/stock/${prod.id}`, { mode: 'check', qty: 52, wh: storeA.id })).status, 200);

  // 5) stockDocs: update, approve, reject, void, delete, import
  assert.equal((await apiAs(h.base, tokA, 'PUT', `/api/stockdocs/${pendingB.id}`, { type: '其他入库', date: '2026-12-10', wh: storeB.id, items: [{ productId: prod.id, unit: '个', qty: 6, price: 10 }] })).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'POST', `/api/stockdocs/${pendingB.id}/approve`, {})).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'POST', `/api/stockdocs/${pendingB.id}/reject`, { reason: '跨店驳回' })).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'POST', `/api/stockdocs/${inB.id}/void`, { reason: '跨店作废' })).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'DELETE', `/api/stockdocs/${pendingB.id}`)).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'POST', '/api/stockdocs/import', {
    rows: [{ doc: 'IMP-B1', dir: '入库', date: '2026-12-10', wh: storeB.name, sku: 'ISO-P1', qty: 1, price: 10 }],
  })).status, 403);
  const impOk = await apiAs(h.base, tokA, 'POST', '/api/stockdocs/import', {
    rows: [{ doc: 'IMP-A1', dir: '销售', date: '2026-12-10', wh: storeA.name, party: '通用客户', sku: 'ISO-P1', qty: 1, price: 30 }],
  });
  assert.equal(impOk.status, 200);
  const afterImp = await apiAs(h.base, tokA, 'GET', '/api/orders/sales');
  assert.ok(afterImp.json.some(o => o.no === impOk.json.numbers[0] && o.storeId === storeA.id));

  // 6) checkDocs: create, save, post, void
  assert.equal((await apiAs(h.base, tokA, 'POST', '/api/checkdocs', { wh: storeB.id, productIds: [prod.id] })).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'PUT', `/api/checkdocs/${chkB.id}`, { lines: [{ productId: prod.id, counted: 39 }] })).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'POST', `/api/checkdocs/${chkB.id}/post`, { lines: [{ productId: prod.id, counted: 39 }] })).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'POST', `/api/checkdocs/${chkB.id}/void`, {})).status, 403);

  // 7) transfers: create from Store B, void Store B transfer
  assert.equal((await apiAs(h.base, tokA, 'POST', '/api/transfers', { from: storeB.id, to: storeA.id, date: '2026-12-10', items: [{ productId: prod.id, unit: '个', qty: 1 }] })).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'POST', `/api/transfers/${trB.id}/void`, { reason: '跨店作废' })).status, 403);

  // 8) partyPayments: create, batch, apply, delete
  assert.equal((await apiAs(h.base, tokA, 'POST', '/api/party-payments', { partyType: 'customer', partyId: cust.id, amount: 10, date: '2026-12-10', orderId: soB.id })).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'POST', '/api/party-payments/batch', { partyType: 'customer', partyId: cust.id, amount: 20, date: '2026-12-10', orderIds: [soA.id, soB.id] })).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'POST', `/api/party-payments/${ppUnappliedA.id}/apply`, { orderId: soB.id, amount: 5 })).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'DELETE', `/api/party-payments/${ppB.id}`)).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'POST', `/api/party-payments/${ppUnappliedA.id}/apply`, { orderId: soA.id, amount: 5 })).status, 200);
});

test('High-2: batch e-waybill skips existing active shipments, supports retry-failed-only, allows recreate after void, and blocks cross-store access', async t => {
  let kdnCalls = 0;
  let failOnSecond = true;
  const kdn = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      kdnCalls++;
      const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      const data = JSON.parse(params.get('RequestData') || '{}');
      if (failOnSecond && data.Receiver?.Name?.includes('FAIL')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Success: false, Reason: '余额不足模拟失败' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        Success: true,
        Order: { LogisticCode: 'ZTO' + String(100000 + kdnCalls) },
        PrintTemplate: `<div>LABEL-${kdnCalls}</div>`,
      }));
    });
  });
  await new Promise(r => kdn.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => kdn.close(r)));

  const h = await start('server', { env: { XERP_KDN_BASE: `http://127.0.0.1:${kdn.address().port}` } });
  t.after(() => h.close());

  await h.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'parties', 'shipping'],
    orderApprove: { sales: false, purchase: false },
  });
  await h.ok('PUT', '/api/settings/kdn', {
    ebid: 'TEST_EBID', key: 'TEST_KEY', sandbox: false,
    sender: { name: '发货人', mobile: '13800000000', province: '浙江省', city: '杭州市', area: '西湖区', address: '文三路1号' },
  });
  const carrier = await h.ok('POST', '/api/carriers', {
    name: '中通测试', code: 'ZTO', enabled: true,
    zones: [{ name: '广东区', provinces: ['广东'], firstW: 1, firstFee: 5, addW: 1, addFee: 2 }],
  });
  const storeA = await h.ok('POST', '/api/warehouses', { name: '门店A', kind: 'store', code: 'EA' });
  const storeB = await h.ok('POST', '/api/warehouses', { name: '门店B', kind: 'store', code: 'EB' });
  const prod = await h.ok('POST', '/api/products', { sku: 'EO-P1', name: '面单商品', unit: '个', cost: 10, price: 30, stock: 100, wh: storeA.id });
  const c1 = await h.ok('POST', '/api/customers', { name: '收件人OK', phone: '13911110001', address: '广东省深圳市南山区科技园10号' });
  const c2 = await h.ok('POST', '/api/customers', { name: '收件人FAIL', phone: '13911110002', address: '广东省深圳市南山区科技园20号' });

  const s1 = await h.ok('POST', '/api/orders/sales', { partyId: c1.id, date: '2026-12-10', storeId: storeA.id, address: c1.address, items: [{ productId: prod.id, unit: '个', qty: 1, price: 30 }] });
  const s2 = await h.ok('POST', '/api/orders/sales', { partyId: c2.id, date: '2026-12-10', storeId: storeA.id, address: c2.address, items: [{ productId: prod.id, unit: '个', qty: 1, price: 30 }] });
  const sB = await h.ok('POST', '/api/orders/sales', { partyId: c1.id, date: '2026-12-10', storeId: storeB.id, address: c1.address, items: [{ productId: prod.id, unit: '个', qty: 1, price: 30 }] });

  // 1) First batch: s1 succeeds, s2 fails
  const b1 = await h.ok('POST', '/api/ship/eorder/batch', { carrierId: carrier.id, srcType: 'sales', srcIds: [s1.id, s2.id], weight: 1 });
  assert.equal(b1.createdCount, 1);
  assert.equal(b1.skippedCount, 0);
  assert.equal(b1.failCount, 1);
  assert.deepEqual(b1.failedIds, [s2.id]);
  assert.equal(kdnCalls, 2);
  const firstShipId = b1.items[0].shipmentId;
  assert.ok(firstShipId);

  // 2) Re-submit same [s1, s2]: s1 MUST be skipped without calling KDN again, while still included in shipmentIds
  const b2 = await h.ok('POST', '/api/ship/eorder/batch', { carrierId: carrier.id, srcType: 'sales', srcIds: [s1.id, s2.id], weight: 1 });
  assert.equal(b2.createdCount, 0);
  assert.equal(b2.skippedCount, 1);
  assert.equal(b2.failCount, 1);
  assert.equal(b2.items[0].skipped, true);
  assert.equal(b2.items[0].shipmentId, firstShipId);
  assert.ok(b2.shipmentIds.includes(firstShipId));
  assert.equal(kdnCalls, 3, 'KDN must only be called for s2, NOT re-called for already-shipped s1');

  // 3) Retry failedIds only after issue resolved
  failOnSecond = false;
  const b3 = await h.ok('POST', '/api/ship/eorder/batch', { carrierId: carrier.id, srcType: 'sales', srcIds: b2.failedIds, weight: 1 });
  assert.equal(b3.createdCount, 1);
  assert.equal(b3.skippedCount, 0);
  assert.equal(b3.failCount, 0);
  assert.deepEqual(b3.failedIds, []);
  assert.equal(kdnCalls, 4);

  // 4) Void s1's shipment -> batch re-create MUST succeed with a fresh shipment
  await h.ok('POST', `/api/shipments/${firstShipId}/void`, { reason: '作废重打' });
  const b4 = await h.ok('POST', '/api/ship/eorder/batch', { carrierId: carrier.id, srcType: 'sales', srcIds: [s1.id], weight: 1 });
  assert.equal(b4.createdCount, 1);
  assert.equal(b4.skippedCount, 0);
  assert.notEqual(b4.items[0].shipmentId, firstShipId);
  assert.equal(kdnCalls, 5);

  // 5) Admin creates shipment for Store B; Store A user must be blocked on both batch eorder & batch labels
  const bAdminB = await h.ok('POST', '/api/ship/eorder/batch', { carrierId: carrier.id, srcType: 'sales', srcIds: [sB.id], weight: 1 });
  assert.equal(bAdminB.createdCount, 1);
  const shipBId = bAdminB.items[0].shipmentId;
  const callsBeforeCross = kdnCalls;

  const roleA = await h.ok('POST', '/api/roles', { name: '物流员A', perms: ['sales', 'parties.all', 'ship.edit', 'ship.view'] });
  await h.ok('POST', '/api/users', { username: 'ship_a', name: '物流A', password: 'Password123!', roleId: roleA.id });
  await h.ok('PUT', '/api/settings/store-scopes', { roles: { [roleA.id]: [storeA.id] }, users: {} });
  const loginA = await fetch(h.base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'ship_a', password: 'Password123!' }),
  });
  const tokA = (await loginA.json()).token;

  const crossBatch = await apiAs(h.base, tokA, 'POST', '/api/ship/eorder/batch', { carrierId: carrier.id, srcType: 'sales', srcIds: [sB.id], weight: 1 });
  assert.equal(crossBatch.status, 200);
  assert.equal(crossBatch.json.okCount, 0);
  assert.equal(crossBatch.json.failCount, 1);
  assert.match(crossBatch.json.items[0].error, /无权操作其他门店/);
  assert.equal(kdnCalls, callsBeforeCross, 'cross-store batch eorder must not invoke KDN');

  const crossLabels = await apiAs(h.base, tokA, 'POST', '/api/ship/labels/batch', { ids: [shipBId] });
  assert.equal(crossLabels.status, 403);
});

test('Audit High-1: secondary direct REST endpoints enforce store isolation (sales import, assemble, staged transfers, check-tasks, copy, price-history, images, signature, link-sale)', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports', 'shipping'],
    orderApprove: { sales: false, purchase: false },
    docApprove: { in: false, out: false },
  });

  const storeA = await h.ok('POST', '/api/warehouses', { name: '一分店', kind: 'store', code: 'S1' });
  const storeB = await h.ok('POST', '/api/warehouses', { name: '二分店', kind: 'store', code: 'S2' });
  const storeC = await h.ok('POST', '/api/warehouses', { name: '三分店', kind: 'store', code: 'S3' });

  const pMat = await h.ok('POST', '/api/products', { sku: 'MAT-1', name: '原料A', unit: '个', cost: 5, price: 15, stock: 50, wh: storeA.id });
  const pFin = await h.ok('POST', '/api/products', { sku: 'FIN-1', name: '成品A', unit: '个', cost: 10, price: 30, stock: 20, wh: storeA.id });
  await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', date: '2026-12-10', wh: storeB.id, items: [{ productId: pMat.id, unit: '个', qty: 50, price: 5 }, { productId: pFin.id, unit: '个', qty: 20, price: 10 }] });

  const cust = await h.ok('POST', '/api/customers', { name: '跨店客户', phone: '13900008888', address: '广东省深圳市南山区科技园8号' });
  const sup = await h.ok('POST', '/api/suppliers', { name: '跨店供应商', phone: '13900009999' });

  const soA = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-10', storeId: storeA.id, items: [{ productId: pFin.id, unit: '个', qty: 2, price: 31 }] });
  const soB = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-10', storeId: storeB.id, items: [{ productId: pFin.id, unit: '个', qty: 2, price: 99 }] });
  const poA = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-10', storeId: storeA.id, items: [{ productId: pMat.id, unit: '个', qty: 5, price: 5 }] });
  const poB = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-10', storeId: storeB.id, items: [{ productId: pMat.id, unit: '个', qty: 5, price: 5 }] });

  // 1x1 valid PNG data URL for image/signature tests
  const png1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
  const soBImg = await h.ok('POST', `/api/orders/sales/${soB.id}/images`, { data: png1x1 });
  const poBImg = await h.ok('POST', `/api/orders/purchase/${poB.id}/images`, { data: png1x1 });

  // Independent sales-out stockDocs in Store A and Store B for link-sale
  const outA = await h.ok('POST', '/api/stockdocs', { dir: 'out', type: '销售出库', date: '2026-12-10', wh: storeA.id, party: cust.name, items: [{ productId: pFin.id, unit: '个', qty: 1, sale: 30 }] });
  const outB = await h.ok('POST', '/api/stockdocs', { dir: 'out', type: '销售出库', date: '2026-12-10', wh: storeB.id, party: cust.name, items: [{ productId: pFin.id, unit: '个', qty: 1, sale: 30 }] });

  // Staged transfer from Store B -> Store C
  const stBC = await h.ok('POST', '/api/staged-transfers', { from: storeB.id, to: storeC.id, date: '2026-12-10', items: [{ productId: pMat.id, unit: '个', qty: 2 }], idempotencyKey: 'st-bc-create-01' });

  // CheckDocs in Store A & Store B (with reviewRequired)
  const chkA = await h.ok('POST', '/api/checkdocs', { wh: storeA.id, productIds: [pMat.id], reviewRequired: true });
  const chkB = await h.ok('POST', '/api/checkdocs', { wh: storeB.id, productIds: [pMat.id], reviewRequired: true });
  await h.ok('PUT', `/api/checkdocs/${chkB.id}`, { version: chkB.version, lines: [{ productId: pMat.id, counted: 49 }] });

  // Create role restricted to Store A
  const roleA = await h.ok('POST', '/api/roles', {
    name: '一分店全权',
    perms: ['inv.view', 'inv.in', 'inv.out', 'inv.approve', 'inv.void', 'inv.check', 'inv.checkpost', 'inv.transfer', 'inv.others', 'prod.view', 'sales', 'purchase', 'parties', 'parties.all', 'finance'],
  });
  await h.ok('POST', '/api/users', { username: 's1_user', name: '一分店员', password: 'Password123!', roleId: roleA.id });
  await h.ok('PUT', '/api/settings/store-scopes', { roles: { [roleA.id]: [storeA.id] }, users: {} });
  const login = await fetch(h.base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 's1_user', password: 'Password123!' }),
  });
  const tokA = (await login.json()).token;

  // 1) POST /api/orders/sales/import: cross-store 403; default omits storeId -> lands in storeA (NOT w1!)
  assert.equal((await apiAs(h.base, tokA, 'POST', '/api/orders/sales/import', {
    storeId: storeB.id,
    rows: [{ orderNo: 'SI-B1', customer: cust.name, sku: 'FIN-1', qty: 1, price: 30 }],
  })).status, 403);
  const siA = await apiAs(h.base, tokA, 'POST', '/api/orders/sales/import', {
    rows: [{ orderNo: 'SI-A1', customer: cust.name, sku: 'FIN-1', qty: 1, price: 30 }],
  });
  assert.equal(siA.status, 200);
  const importedSo = await apiAs(h.base, tokA, 'GET', `/api/orders/sales/${siA.json.orders[0].id}`);
  assert.equal(importedSo.status, 200);
  assert.equal(importedSo.json.storeId, storeA.id);
  assert.equal(importedSo.json.wh, storeA.id);

  // 2) POST /api/inventory/assemble: Store B -> 403, Store A -> 200
  assert.equal((await apiAs(h.base, tokA, 'POST', '/api/inventory/assemble', {
    mode: 'assemble', wh: storeB.id, targetProductId: pFin.id, targetQty: 1, components: [{ productId: pMat.id, qty: 2 }],
  })).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'POST', '/api/inventory/assemble', {
    mode: 'assemble', wh: storeA.id, targetProductId: pFin.id, targetQty: 1, components: [{ productId: pMat.id, qty: 2 }],
  })).status, 200);

  // 3) POST /api/staged-transfers & /:id/:action: Store B -> 403, Store A -> 200
  assert.equal((await apiAs(h.base, tokA, 'POST', '/api/staged-transfers', {
    from: storeB.id, to: storeA.id, date: '2026-12-10', items: [{ productId: pMat.id, unit: '个', qty: 1 }], idempotencyKey: 'st-ba-deny-01',
  })).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'POST', `/api/staged-transfers/${stBC.id}/dispatch`, {
    version: stBC.version, idempotencyKey: 'st-bc-disp-01',
  })).status, 403);
  const bizToday = (await h.ok('GET', '/api/data')).meta.businessDate;
  assert.equal((await apiAs(h.base, tokA, 'POST', '/api/staged-transfers', {
    from: storeA.id, to: storeB.id, date: bizToday, items: [{ productId: pMat.id, unit: '个', qty: 1 }], idempotencyKey: 'st-ab-ok-01',
  })).status, 200);

  // 4) POST /api/check-tasks/:id/import & /review: Store B -> 403, Store A import -> 200
  assert.equal((await apiAs(h.base, tokA, 'POST', `/api/check-tasks/${chkB.id}/import`, {
    rows: [{ code: 'MAT-1', counted: 48 }],
  })).status, 403);
  const chkBLatest = (await h.ok('GET', '/api/data')).data.checkDocs.find(c => c.id === chkB.id);
  assert.equal((await apiAs(h.base, tokA, 'POST', `/api/check-tasks/${chkB.id}/review`, {
    version: chkBLatest.version, lines: [{ productId: pMat.id, counted: 49, reason: '越权复盘' }],
  })).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'POST', `/api/check-tasks/${chkA.id}/import`, {
    rows: [{ code: 'MAT-1', counted: 48 }],
  })).status, 200);

  // 5) GET /api/orders/:kind/:id/copy & GET /api/order-price-history
  assert.equal((await apiAs(h.base, tokA, 'GET', `/api/orders/sales/${soB.id}/copy`)).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'GET', `/api/orders/purchase/${poB.id}/copy`)).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'GET', `/api/orders/sales/${soA.id}/copy`)).status, 200);
  const hist = await apiAs(h.base, tokA, 'GET', `/api/order-price-history?kind=sales&partyId=${cust.id}&productId=${pFin.id}`);
  assert.equal(hist.status, 200);
  assert.ok(hist.json.some(x => x.id === soA.id));
  assert.ok(!hist.json.some(x => x.id === soB.id), 'price history must not leak Store B prices');

  // 6) Order images & signature
  assert.equal((await apiAs(h.base, tokA, 'POST', `/api/orders/sales/${soB.id}/images`, { data: png1x1 })).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'GET', `/api/orders/sales/${soB.id}/images/${soBImg.key}`)).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'DELETE', `/api/orders/sales/${soB.id}/images/${soBImg.key}`)).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'PUT', `/api/orders/sales/${soB.id}/signature`, { signature: png1x1 })).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'POST', `/api/orders/purchase/${poB.id}/images`, { data: png1x1 })).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'GET', `/api/orders/purchase/${poB.id}/images/${poBImg.key}`)).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'DELETE', `/api/orders/purchase/${poB.id}/images/${poBImg.key}`)).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'POST', `/api/orders/sales/${soA.id}/images`, { data: png1x1 })).status, 200);
  assert.equal((await apiAs(h.base, tokA, 'PUT', `/api/orders/sales/${soA.id}/signature`, { signature: png1x1 })).status, 200);
  assert.equal((await apiAs(h.base, tokA, 'POST', `/api/orders/purchase/${poA.id}/images`, { data: png1x1 })).status, 200);

  // 7) POST /api/stockdocs/:id/link-sale
  assert.equal((await apiAs(h.base, tokA, 'POST', `/api/stockdocs/${outB.id}/link-sale`, { customerId: cust.id })).status, 403);
  const linkA = await apiAs(h.base, tokA, 'POST', `/api/stockdocs/${outA.id}/link-sale`, { customerId: cust.id });
  assert.equal(linkA.status, 200);
  assert.equal(linkA.json.sale.storeId, storeA.id);
});

test('Audit High-2 & Medium-1: visibleData filters shipments/partyPayments, single shipment endpoints enforce store scope, and batch labels tolerate voided source orders', async t => {
  let kdnSeq = 0;
  const kdn = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      kdnSeq++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        Success: true,
        Order: { LogisticCode: 'YTO' + String(200000 + kdnSeq) },
        PrintTemplate: `<div>LBL-${kdnSeq}</div>`,
      }));
    });
  });
  await new Promise(r => kdn.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => kdn.close(r)));

  const h = await start('server', { env: { XERP_KDN_BASE: `http://127.0.0.1:${kdn.address().port}` } });
  t.after(() => h.close());

  await h.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'parties', 'finance', 'shipping'],
    orderApprove: { sales: false, purchase: false },
  });
  await h.ok('PUT', '/api/settings/kdn', {
    ebid: 'EB2', key: 'KEY2', sandbox: false,
    sender: { name: '寄件人', mobile: '13800000000', province: '浙江省', city: '杭州市', area: '西湖区', address: '文三路1号' },
  });
  const carrier = await h.ok('POST', '/api/carriers', {
    name: '圆通测试', code: 'YTO', enabled: true,
    zones: [{ name: '广东区', provinces: ['广东'], firstW: 1, firstFee: 5, addW: 1, addFee: 2 }],
  });
  const storeA = await h.ok('POST', '/api/warehouses', { name: '甲店', kind: 'store', code: 'JA' });
  const storeB = await h.ok('POST', '/api/warehouses', { name: '乙店', kind: 'store', code: 'JB' });
  const prod = await h.ok('POST', '/api/products', { sku: 'SH-P1', name: '快递商品', unit: '个', cost: 10, price: 50, stock: 100, wh: storeA.id });
  const cust = await h.ok('POST', '/api/customers', { name: '快递客户', phone: '13922223333', address: '广东省深圳市南山区科技园99号' });

  const sA1 = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-10', storeId: storeA.id, address: cust.address, items: [{ productId: prod.id, unit: '个', qty: 1, price: 50 }] });
  const sA2 = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-10', storeId: storeA.id, address: cust.address, items: [{ productId: prod.id, unit: '个', qty: 1, price: 50 }] });
  const sB = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-10', storeId: storeB.id, address: cust.address, items: [{ productId: prod.id, unit: '个', qty: 1, price: 50 }] });

  const ppA = await h.ok('POST', '/api/party-payments', { partyType: 'customer', partyId: cust.id, amount: 20, date: '2026-12-10', orderId: sA2.id });
  const ppB = await h.ok('POST', '/api/party-payments', { partyType: 'customer', partyId: cust.id, amount: 20, date: '2026-12-10', orderId: sB.id });

  const bRes = await h.ok('POST', '/api/ship/eorder/batch', { carrierId: carrier.id, srcType: 'sales', srcIds: [sA1.id, sA2.id, sB.id], weight: 1 });
  const shipA1 = bRes.items.find(x => x.srcId === sA1.id).shipmentId;
  const shipA2 = bRes.items.find(x => x.srcId === sA2.id).shipmentId;
  const shipB = bRes.items.find(x => x.srcId === sB.id).shipmentId;

  const roleA = await h.ok('POST', '/api/roles', { name: '甲店物流财务', perms: ['sales', 'parties', 'parties.all', 'finance', 'ship.view', 'ship.edit'] });
  await h.ok('POST', '/api/users', { username: 'ja_user', name: '甲店员', password: 'Password123!', roleId: roleA.id });
  await h.ok('PUT', '/api/settings/store-scopes', { roles: { [roleA.id]: [storeA.id] }, users: {} });
  const login = await fetch(h.base + '/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'ja_user', password: 'Password123!' }),
  });
  const tokA = (await login.json()).token;

  // High-2: visibleData filters out Store B shipments & partyPayments
  const dA = await apiAs(h.base, tokA, 'GET', '/api/data');
  assert.equal(dA.status, 200);
  assert.ok(dA.json.data.shipments.some(x => x.id === shipA1));
  assert.ok(!dA.json.data.shipments.some(x => x.id === shipB), 'visibleData must filter Store B shipments');
  assert.ok(dA.json.data.partyPayments.some(x => x.id === ppA.id));
  assert.ok(!dA.json.data.partyPayments.some(x => x.id === ppB.id), 'visibleData must filter Store B partyPayments');

  // High-2: single shipment endpoints block Store B, allow Store A
  assert.equal((await apiAs(h.base, tokA, 'POST', '/api/shipments', {
    carrierId: carrier.id, srcType: 'sales', srcId: sB.id, packages: [{ trackNo: 'MANB001', weight: 1 }],
  })).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'PUT', `/api/shipments/${shipB}`, { weight: 2 })).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'POST', `/api/shipments/${shipB}/void`, {})).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'POST', `/api/shipments/${shipB}/cancel-eorder`, {})).status, 403);
  assert.equal((await apiAs(h.base, tokA, 'GET', `/api/shipments/${shipB}/label`)).status, 403);

  assert.equal((await apiAs(h.base, tokA, 'GET', `/api/shipments/${shipA2}/label`)).status, 200);
  assert.equal((await apiAs(h.base, tokA, 'PUT', `/api/shipments/${shipA2}`, { weight: 1.5 })).status, 200);
  assert.equal((await apiAs(h.base, tokA, 'POST', '/api/shipments', {
    carrierId: carrier.id, srcType: 'sales', srcId: sA2.id, packages: [{ trackNo: 'MANA001', weight: 1 }],
  })).status, 200);

  // Medium-1: void sA1; batch labels for [shipA1, shipA2] MUST still succeed for Store A user (NOT throw 销售单已作废)
  await h.ok('POST', `/api/orders/sales/${sA1.id}/cancel`, { reason: '作废测试' });
  const batchLblOk = await apiAs(h.base, tokA, 'POST', '/api/ship/labels/batch', { ids: [shipA1, shipA2] });
  assert.equal(batchLblOk.status, 200);
  assert.equal(batchLblOk.json.count, 2);

  // Cross-store batch labels still blocked even after Store B order is voided
  await h.ok('DELETE', `/api/party-payments/${ppB.id}`);
  await h.ok('POST', `/api/orders/sales/${sB.id}/cancel`, { reason: '作废B' });
  assert.equal((await apiAs(h.base, tokA, 'POST', '/api/ship/labels/batch', { ids: [shipA2, shipB] })).status, 403);
});
