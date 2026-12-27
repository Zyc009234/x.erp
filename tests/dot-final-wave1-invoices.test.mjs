import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const html = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

test('Dot W1 — 1/4 B02 + N01: durable idempotency survives edits, rejects changed digest (409), and re-authorizes narrowed store scope (403)', async () => {
  const h = await start();
  const req = async (m, pth, b, tok) => { const r = await fetch(h.base + pth, { method: m, headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) }); return { status: r.status, data: await r.json().catch(() => ({})) }; };
  try {
    await h.ok('PUT', '/api/settings', { modules: ['dashboard', 'inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'] });
    const wh1 = (await h.ok('GET', '/api/data')).data.warehouses[0];
    const wh2 = await h.ok('POST', '/api/warehouses', { name: '二店仓' });
    const c1 = await h.ok('POST', '/api/customers', { name: '幂等客户A' });
    const c2 = await h.ok('POST', '/api/customers', { name: '二店客户B' });
    const prod = await h.ok('POST', '/api/products', { name: '测试货', sku: 'IDEM-1', unit: '个', cost: 10, price: 50, stock: 100 });
    const so1 = await h.ok('POST', '/api/orders/sales', { partyId: c1.id, date: '2026-12-26', storeId: wh1.id, items: [{ productId: prod.id, qty: 1, price: 50 }] });
    const so2 = await h.ok('POST', '/api/orders/sales', { partyId: c2.id, date: '2026-12-26', storeId: wh2.id, items: [{ productId: prod.id, qty: 1, price: 40 }] });

    const role = await h.ok('POST', '/api/roles', { name: '财务多店', perms: ['finance', 'sales', 'parties', 'prod.view'] });
    const u = await h.ok('POST', '/api/users', { username: 'fin_w1', name: '财务员', password: 'Password123!', roleId: role.id, storeIds: [wh1.id, wh2.id] });
    const finTok = (await h.ok('POST', '/api/login', { username: 'fin_w1', password: 'Password123!' })).token;

    // 1) Create invoice with idempotency key on wh2
    const payload1 = {
      dir: 'out', date: '2026-12-26', status: '待开具', invNo: '',
      partyId: c2.id, partyName: c2.name, amount: 40, taxRate: 13,
      orderKind: 'sales', orderId: so2.id, idempotencyKey: 'idem-dot-w1-0001',
    };
    const r1 = await req('POST', '/api/invoices', payload1, finTok);
    assert.equal(r1.status, 200);
    // Edit note on invoice (must NOT wipe initial idempotency key/digest)
    const rEdit = await req('PUT', `/api/invoices/${r1.data.id}`, { ...payload1, note: '别人改过备注', version: r1.data.version }, finTok);
    assert.equal(rEdit.status, 200);

    // 2) Same key + same original payload -> idempotent replay (NO second invoice!)
    const rReplay = await req('POST', '/api/invoices', payload1, finTok);
    assert.equal(rReplay.status, 200);
    assert.equal(rReplay.data.id, r1.data.id);
    assert.equal(rReplay.data.idempotentReplay, true);

    // 3) Same key + CHANGED content (40 -> 21) -> 409 INVOICE_IDEMPOTENCY_CONFLICT (must NOT silently report success!)
    const rDiff = await req('POST', '/api/invoices', { ...payload1, amount: 21, note: '改金额' }, finTok);
    assert.equal(rDiff.status, 409);
    assert.equal(rDiff.data.code, 'INVOICE_IDEMPOTENCY_CONFLICT');

    // 4) Narrow user's store scope to wh1 ONLY -> old key replay MUST return 403 (1/4 N01)!
    await h.ok('PUT', '/api/settings/store-scopes', { users: { [u.id]: [wh1.id] }, roles: {} });
    const finTok2 = (await h.ok('POST', '/api/login', { username: 'fin_w1', password: 'Password123!' })).token;
    const rDenied = await req('POST', '/api/invoices', payload1, finTok2);
    assert.equal(rDenied.status, 403, 'narrowed store scope must reject idempotent replay');

    // Confirm only 1 invoice exists for so2
    const allInvs = (await h.ok('GET', '/api/data')).data.invoices;
    assert.equal(allInvs.filter(x => x.orderId === so2.id).length, 1);
    assert.ok(so1.id);
  } finally {
    await h.close();
  }
});

test('Dot W1 — 1/4 B03: strict over-invoicing guard blocks single, multi, and zero-remaining over-allocation', async () => {
  const h = await start();
  const req = async (m, pth, b, tok) => { const r = await fetch(h.base + pth, { method: m, headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) }); return { status: r.status, data: await r.json().catch(() => ({})) }; };
  try {
    await h.ok('PUT', '/api/settings', { modules: ['dashboard', 'inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'] });
    const c = await h.ok('POST', '/api/customers', { name: '超额客户' });
    const p = await h.ok('POST', '/api/products', { name: '货品', sku: 'OVR-1', unit: '个', cost: 10, price: 50, stock: 100 });
    const so1 = await h.ok('POST', '/api/orders/sales', { partyId: c.id, date: '2026-12-26', items: [{ productId: p.id, qty: 1, price: 50 }] });
    const so2 = await h.ok('POST', '/api/orders/sales', { partyId: c.id, date: '2026-12-26', items: [{ productId: p.id, qty: 1, price: 50 }] });

    // Shared 40 across so1 (50) + so2 (50) -> 20 each, 30 remaining each
    const shared = await h.ok('POST', '/api/invoices', {
      dir: 'out', date: '2026-12-26', status: '已开具', invNo: 'FP-OVR-1',
      partyId: c.id, partyName: c.name, amount: 40, taxRate: 13,
      orderLinks: [{ orderKind: 'sales', orderId: so1.id }, { orderKind: 'sales', orderId: so2.id }],
    });
    assert.equal(shared.amount, 40);

    // Attempt 50 on so2 (only 30 remaining!) -> MUST be 400
    const badSingle = await h.admin('POST', '/api/invoices', {
      dir: 'out', date: '2026-12-26', status: '已开具', invNo: 'FP-OVR-2',
      partyId: c.id, partyName: c.name, amount: 50, taxRate: 13,
      orderKind: 'sales', orderId: so2.id,
    });
    assert.equal(badSingle.status, 400, 'single order over remaining must be rejected');

    // Fill exact remaining 60 across both orders
    await h.ok('POST', '/api/invoices', {
      dir: 'out', date: '2026-12-26', status: '已开具', invNo: 'FP-OVR-3',
      partyId: c.id, partyName: c.name, amount: 60, taxRate: 13,
      orderLinks: [{ orderKind: 'sales', orderId: so1.id }, { orderKind: 'sales', orderId: so2.id }],
    });

    // Zero remaining +2 across both -> MUST be 400
    const badZero = await h.admin('POST', '/api/invoices', {
      dir: 'out', date: '2026-12-26', status: '已开具', invNo: 'FP-OVR-4',
      partyId: c.id, partyName: c.name, amount: 2, taxRate: 13,
      orderLinks: [{ orderKind: 'sales', orderId: so1.id }, { orderKind: 'sales', orderId: so2.id }],
    });
    assert.equal(badZero.status, 400, 'zero-remaining extra invoice must be rejected');
  } finally {
    await h.close();
  }
});

test('Dot W1 — 1/4 B04: strict append rejects missing params, renamed target, and voided target without creating a duplicate', async () => {
  const h = await start();
  const req = async (m, pth, b, tok) => { const r = await fetch(h.base + pth, { method: m, headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) }); return { status: r.status, data: await r.json().catch(() => ({})) }; };
  try {
    await h.ok('PUT', '/api/settings', { modules: ['dashboard', 'inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'] });
    const c = await h.ok('POST', '/api/customers', { name: '追加客户' });
    const p = await h.ok('POST', '/api/products', { name: '货品', sku: 'APP-1', unit: '个', cost: 10, price: 50, stock: 100 });
    const so1 = await h.ok('POST', '/api/orders/sales', { partyId: c.id, date: '2026-12-26', items: [{ productId: p.id, qty: 1, price: 50 }] });
    const so2 = await h.ok('POST', '/api/orders/sales', { partyId: c.id, date: '2026-12-26', items: [{ productId: p.id, qty: 1, price: 50 }] });

    const inv = await h.ok('POST', '/api/invoices', {
      dir: 'out', date: '2026-12-26', status: '已开具', invNo: 'FP-APP-OLD',
      partyId: c.id, partyName: c.name, amount: 40, taxRate: 13,
      orderKind: 'sales', orderId: so1.id,
    });

    // Missing appendInvoiceId/appendVersion -> 409
    const rMiss = await h.admin('POST', '/api/invoices', {
      dir: 'out', date: '2026-12-26', status: '已开具', invNo: 'FP-APP-OLD',
      partyId: c.id, partyName: c.name, amount: 50, taxRate: 13,
      orderKind: 'sales', orderId: so2.id, appendToExisting: true,
    });
    assert.equal(rMiss.status, 409);

    // Rename target invoice number -> stale append MUST return 409 and NOT create a second invoice!
    await h.ok('PUT', `/api/invoices/${inv.id}`, {
      dir: 'out', date: '2026-12-26', status: '已开具', invNo: 'FP-APP-NEW',
      partyId: c.id, partyName: c.name, amount: 40, taxRate: 13,
      orderKind: 'sales', orderId: so1.id, version: inv.version,
    });
    const rRenamed = await h.admin('POST', '/api/invoices', {
      dir: 'out', date: '2026-12-26', status: '已开具', invNo: 'FP-APP-OLD',
      partyId: c.id, partyName: c.name, amount: 50, taxRate: 13,
      orderKind: 'sales', orderId: so2.id, appendToExisting: true,
      appendInvoiceId: inv.id, appendVersion: inv.version,
    });
    assert.equal(rRenamed.status, 409);
    const invs = (await h.ok('GET', '/api/data')).data.invoices;
    assert.equal(invs.length, 1, 'renamed target append must NOT fall back to creating a second invoice');

    // Void target invoice -> stale append MUST return 409 and NOT create a second invoice!
    const cur = invs[0];
    await h.ok('PUT', `/api/invoices/${cur.id}`, {
      dir: 'out', date: '2026-12-26', status: '已作废', invNo: 'FP-APP-NEW',
      partyId: c.id, partyName: c.name, amount: 40, taxRate: 13,
      orderKind: 'sales', orderId: so1.id, version: cur.version,
    });
    const rVoid = await h.admin('POST', '/api/invoices', {
      dir: 'out', date: '2026-12-26', status: '已开具', invNo: 'FP-APP-NEW',
      partyId: c.id, partyName: c.name, amount: 50, taxRate: 13,
      orderKind: 'sales', orderId: so2.id, appendToExisting: true,
      appendInvoiceId: cur.id, appendVersion: cur.version + 1,
    });
    assert.equal(rVoid.status, 409);
    assert.equal((await h.ok('GET', '/api/data')).data.invoices.length, 1);
  } finally {
    await h.close();
  }
});

test('Dot W1 — 1/4 N02 (金蝶口径): unapproved sales & purchase orders cannot be invoiced and are excluded from pending list', async () => {
  const h = await start();
  const req = async (m, pth, b, tok) => { const r = await fetch(h.base + pth, { method: m, headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) }, body: b === undefined ? undefined : JSON.stringify(b) }); return { status: r.status, data: await r.json().catch(() => ({})) }; };
  try {
    await h.ok('PUT', '/api/settings', { modules: ['dashboard', 'inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'] });
    await h.ok('PUT', '/api/settings', { orderApprove: { sales: true, purchase: true }, salesApproval: true });
    const c = await h.ok('POST', '/api/customers', { name: '待审客户' });
    const s = await h.ok('POST', '/api/suppliers', { name: '待审供应商' });
    const p = await h.ok('POST', '/api/products', { name: '货品', sku: 'APPV-1', unit: '个', cost: 10, price: 50, stock: 100 });
    const so = await h.ok('POST', '/api/orders/sales', { partyId: c.id, date: '2026-12-26', items: [{ productId: p.id, qty: 1, price: 50 }] });
    const po = await h.ok('POST', '/api/orders/purchase', { partyId: s.id, date: '2026-12-26', items: [{ productId: p.id, qty: 1, price: 10 }] });
    assert.equal(so.status, '待审核');
    assert.equal(po.status, '待审核');

    const pend = await h.ok('GET', '/api/invoices/pending');
    assert.ok(!pend.items.some(i => i.orderId === so.id), 'pending list must exclude unapproved sales order');
    assert.ok(!pend.items.some(i => i.orderId === po.id), 'pending list must exclude unapproved purchase order');

    const rSoIssued = await h.admin('POST', '/api/invoices', {
      dir: 'out', date: '2026-12-26', status: '已开具', invNo: 'FP-NO-APPV-1',
      partyId: c.id, partyName: c.name, amount: 50, taxRate: 13, orderKind: 'sales', orderId: so.id,
    });
    assert.equal(rSoIssued.status, 400);
    const rSoPending = await h.admin('POST', '/api/invoices', {
      dir: 'out', date: '2026-12-26', status: '待开具', invNo: '',
      partyId: c.id, partyName: c.name, amount: 50, taxRate: 13, orderKind: 'sales', orderId: so.id,
    });
    assert.equal(rSoPending.status, 400);

    // After approving sales order, invoicing succeeds
    await h.ok('POST', `/api/orders/sales/${so.id}/approve`, {});
    const rOk = await h.ok('POST', '/api/invoices', {
      dir: 'out', date: '2026-12-26', status: '已开具', invNo: 'FP-APPV-OK-1',
      partyId: c.id, partyName: c.name, amount: 50, taxRate: 13, orderKind: 'sales', orderId: so.id,
    });
    assert.equal(rOk.status, '已开具');
  } finally {
    await h.close();
  }
});

test('Dot W1 — 1/4 I03 / I02 / N03 UI guards in index.html', () => {
  assert.ok(html.includes('const skipMainSave = !!(savedMainDone && savedInvId);'), 'retry after main save must ALWAYS skip main PUT/POST');
  assert.ok(html.includes('重试上传失败附件（${failedFiles.length}）'), 'retry button must relabel clearly');
  assert.ok(html.includes("if ($('#ivTitle')) $('#ivTitle').value = '';") && html.includes("if ($('#ivNote')) $('#ivNote').value = '';"), 'dir switch must clear title/note');
  assert.ok(html.includes("if ($('#ivDate')) $('#ivDate').value = today();") && html.includes("if ($('#ivRate')) $('#ivRate').value = '13';"), 'dir switch must reset date/rate');
  assert.ok(html.includes("const useOverlay = typeof document !== 'undefined' && !!(document.getElementById?.('mask')?.classList?.contains('show') && document.getElementById?.('ivSave'));"), 'docFilesModal must use overlay dialog when invModal is open');
  assert.ok(html.includes('待审核通过后可开票') && html.includes('待审核通过后可收票'), 'orderView must block invoicing unapproved orders');
});
