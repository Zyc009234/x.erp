import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');

async function startServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-codex302-'));
  const port = 27100 + Math.floor(Math.random() * 800);
  const child = spawn(process.execPath, [path.join(ROOT, 'src/server.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    cwd: ROOT,
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_ADMIN_PASSWORD: 'TestPassword123!' },
    stdio: 'ignore',
  });
  const baseUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 40; i++) {
    try { const r = await fetch(`${baseUrl}/`); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  return {
    baseUrl,
    close: async () => {
      child.kill('SIGTERM');
      await new Promise(r => setTimeout(r, 200));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function req(baseUrl, method, urlPath, body = null, token = '') {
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

test('Codex v3.0.2 Batch ① (#92): USD receipt then reset to CNY keeps /api/accounts/balances 200 with exact historical rate', async () => {
  const srv = await startServer();
  try {
    const token = (await req(srv.baseUrl, 'POST', '/api/login', { username: 'admin', password: 'TestPassword123!' })).data.token;
    const mustOk = (r, l) => { assert.equal(r.status, 200, `${l}: ${JSON.stringify(r)}`); return r.data.data || r.data; };
    mustOk(await req(srv.baseUrl, 'PUT', '/api/settings', {
      modules: ['inventory', 'products', 'dashboard', 'sales', 'purchase', 'parties', 'finance', 'reports'],
      currency: { purchase: 'CNY', sales: 'USD', rate: 0.14 },
    }, token), 'enable USD');
    const d0 = mustOk(await req(srv.baseUrl, 'GET', '/api/data', null, token), 'data');
    const acct = d0.accounts.find(a => a.kind === '支付宝' || a.kind === '银行转账');
    assert.ok(acct);

    // Record 14 USD income on account (= 100 CNY at 0.14)
    mustOk(await req(srv.baseUrl, 'POST', '/api/finance', {
      type: 'income', category: '其他收入', currency: 'USD', amount: 14, date: '2026-12-10', account: acct.id
    }, token), 'USD finance');

    // Reset currency back to CNY
    mustOk(await req(srv.baseUrl, 'PUT', '/api/settings', { currency: null }, token), 'reset CNY');

    // Balances endpoint MUST return 200 (not 500!) and convert 14 USD / 0.14 = 100 CNY
    const bals = mustOk(await req(srv.baseUrl, 'GET', '/api/accounts/balances', null, token), 'balances after reset');
    assert.equal(bals[acct.id], 100);
  } finally {
    await srv.close();
  }
});

test('Codex v3.0.2 Batches ②-⑥: taxed bundle 2x ship + standalone out + return, eng/invoice store isolation, 0.01 threshold, temp worker privacy, farm approval, admin self-approve/state, dep order, color import, company profile, custody dedup', async () => {
  const srv = await startServer();
  try {
    const login = async (username, password = 'TestPassword123!') => {
      const r = await req(srv.baseUrl, 'POST', '/api/login', { username, password });
      assert.equal(r.status, 200, `login ${username}: ${JSON.stringify(r)}`);
      return r.data.token;
    };
    const token = await login('admin');
    const mustOk = (r, l) => { assert.equal(r.status, 200, `${l}: ${JSON.stringify(r)}`); return r.data.order || r.data.item || r.data.record || r.data.data || r.data; };
    const getData = async (tok = token) => mustOk(await req(srv.baseUrl, 'GET', '/api/data', null, tok), 'data');

    mustOk(await req(srv.baseUrl, 'PUT', '/api/settings', {
      modules: ['inventory', 'products', 'dashboard', 'sales', 'purchase', 'parties', 'finance', 'reports', 'hr', 'bom', 'production', 'agri', 'field']
    }, token), 'modules');

    const d0 = await getData();
    const wh1 = d0.warehouses[0].id;
    const wh2 = mustOk(await req(srv.baseUrl, 'POST', '/api/warehouses', { name: '二店', code: 'WH2', isStore: true }, token), 'wh2').id;
    const acctBank = d0.accounts.find(a => a.kind === '银行转账');

    // Batch ⑥ #84: color + udiDi imported via /api/products/import
    mustOk(await req(srv.baseUrl, 'POST', '/api/products/import', {
      rows: [{ sku: 'IMP-CLR-1', name: '导入颜色商品', spec: 'M', color: '酒红色', udiDi: '06999999999991', unit: '件', price: 100, cost: 40, stock: 20 }]
    }, token), '#84 import color');
    let d = await getData();
    const impP = d.products.find(x => x.sku === 'IMP-CLR-1');
    assert.equal(impP.color, '酒红色');
    assert.equal(impP.udiDi, '06999999999991');

    // Batch ⑥ #95: company profile save channel in PUT /api/settings
    mustOk(await req(srv.baseUrl, 'PUT', '/api/settings', {
      invoiceTitle: '福安顺仁工贸有限公司', taxId: '91350981MA00001', legalRep: '张总',
      bankName: '中国银行福安支行', bankAccount: '621600009999', regAddress: '福安大道1号', regPhone: '0593-8888888', email: 'biz@shunren.cn'
    }, token), '#95 company profile');
    const rawSettings = (await req(srv.baseUrl, 'GET', '/api/data', null, token)).data.settings;
    assert.equal(rawSettings.taxId, '91350981MA00001');
    assert.equal(rawSettings.bankAccount, '621600009999');

    // Batch ② #94: Taxed fixed bundle 2x partial shipments + standalone outbound + sales return
    const cA = mustOk(await req(srv.baseUrl, 'POST', '/api/products', { sku: 'TB-A', name: '套机A', unit: '台', price: 100, cost: 60, stock: 20 }, token), 'cA');
    const cB = mustOk(await req(srv.baseUrl, 'POST', '/api/products', { sku: 'TB-B', name: '配件B', unit: '个', price: 20, cost: 10, stock: 40 }, token), 'cB');
    const bnd = mustOk(await req(srv.baseUrl, 'POST', '/api/products', { sku: 'TB-KIT', name: '含税套餐', unit: '套', price: 113, cost: 0, stock: 0, isBundle: true }, token), 'bnd');
    mustOk(await req(srv.baseUrl, 'PUT', `/api/products/${bnd.id}/bom`, { lines: [{ productId: cA.id, qty: 1 }, { productId: cB.id, qty: 2 }] }, token), 'bnd bom');
    const cust = mustOk(await req(srv.baseUrl, 'POST', '/api/customers', { name: '套餐客户' }, token), 'cust');

    const soTax = mustOk(await req(srv.baseUrl, 'POST', '/api/orders/sales', {
      date: '2026-12-10', partyId: cust.id, wh: wh1, storeId: wh1,
      items: [{ productId: bnd.id, qty: 2, price: 113, taxMode: 'inclusive', taxRate: 13 }]
    }, token), 'taxed bundle sales order');
    mustOk(await req(srv.baseUrl, 'POST', `/api/orders/sales/${soTax.id}/ship`, {
      date: '2026-12-10', wh: wh1, items: [{ line: 0, productId: bnd.id, qty: 1 }]
    }, token), '#94 1st taxed bundle ship');
    mustOk(await req(srv.baseUrl, 'POST', `/api/orders/sales/${soTax.id}/ship`, {
      date: '2026-12-11', wh: wh1, items: [{ line: 0, productId: bnd.id, qty: 1 }]
    }, token), '#94 2nd taxed bundle ship (must NOT false over-delivery)');
    d = await getData();
    assert.equal(d.products.find(x => x.id === cA.id).stock, 18);
    assert.equal(d.products.find(x => x.id === cB.id).stock, 36);
    assert.equal(d.sales.find(x => x.id === soTax.id).status, '已发货');

    // Standalone outbound stockDoc with fixed bundle -> expands components
    mustOk(await req(srv.baseUrl, 'POST', '/api/stockdocs', {
      dir: 'out', type: '其他出库', date: '2026-12-12', wh: wh1, items: [{ productId: bnd.id, qty: 1 }]
    }, token), '#94 standalone bundle outbound');
    d = await getData();
    assert.equal(d.products.find(x => x.id === cA.id).stock, 17);
    assert.equal(d.products.find(x => x.id === cB.id).stock, 34);

    // Sales return of fixed bundle -> restores component stock (not bundle SKU)
    const sr = mustOk(await req(srv.baseUrl, 'POST', '/api/orders/salesReturn', {
      date: '2026-12-12', partyId: cust.id, srcId: soTax.id, wh: wh1, storeId: wh1,
      items: [{ productId: bnd.id, qty: 1, price: 113 }]
    }, token), '#94 bundle salesReturn');
    mustOk(await req(srv.baseUrl, 'POST', `/api/orders/salesReturn/${sr.id}/post`, { wh: wh1, note: '套餐退货验收' }, token), '#94 bundle salesReturn post');
    d = await getData();
    assert.equal(d.products.find(x => x.id === cA.id).stock, 18, 'cA restored by return');
    assert.equal(d.products.find(x => x.id === cB.id).stock, 36, 'cB restored by return');
    assert.equal(d.products.find(x => x.id === bnd.id).stock, 0, 'bundle SKU remains 0');

    // Batch ⑥ #91: multi-product order paidAmount not double-counted in custody summary
    const soMulti = mustOk(await req(srv.baseUrl, 'POST', '/api/orders/sales', {
      date: '2026-12-12', partyId: cust.id, wh: wh1, storeId: wh1, deposit: 500, depositAccount: acctBank.id,
      items: [{ productId: cA.id, qty: 2, price: 200 }, { productId: cB.id, qty: 5, price: 20 }]
    }, token), 'multi-product custody order');
    const custody = mustOk(await req(srv.baseUrl, 'GET', '/api/customer-custody', null, token), 'custody');
    assert.equal(custody.summary.totalPaidAmount, 500, 'multi-line order deposit must be counted once in summary');

    // Batch ③ #97: 0.01 remaining consistency + pending store isolation
    const so01 = mustOk(await req(srv.baseUrl, 'POST', '/api/orders/sales', {
      date: '2026-12-12', partyId: cust.id, wh: wh1, storeId: wh1,
      items: [{ productId: cA.id, qty: 1, price: 100 }]
    }, token), 'so 100');
    const soWh2 = mustOk(await req(srv.baseUrl, 'POST', '/api/orders/sales', {
      date: '2026-12-12', partyId: cust.id, wh: wh2, storeId: wh2,
      items: [{ productId: cA.id, qty: 1, price: 200 }]
    }, token), 'so wh2');
    mustOk(await req(srv.baseUrl, 'POST', '/api/invoices', {
      dir: 'out', status: '已开具', invNo: 'INV001', date: '2026-12-12', amount: 99.99, taxRate: 13,
      partyId: cust.id, orderKind: 'sales', orderId: so01.id
    }, token), 'inv 99.99');
    d = await getData();
    assert.equal(d.sales.find(x => x.id === so01.id).invoiceSummary.state, 'partial', '0.01 left must be partial');
    const pendAdmin = mustOk(await req(srv.baseUrl, 'GET', '/api/invoices/pending', null, token), 'pending admin');
    assert.ok(pendAdmin.items.some(x => x.orderId === so01.id && x.pendingAmount === 0.01));

    // Create wh1-scoped finance+sales user + farm-only user + HR user
    const rFinWh1 = mustOk(await req(srv.baseUrl, 'POST', '/api/roles', { name: '一店财务销售', perms: ['finance', 'sales', 'parties', 'parties.all', 'inv.out'] }, token), 'rFinWh1');
    const uFinWh1 = mustOk(await req(srv.baseUrl, 'POST', '/api/users', { username: 'fin_wh1_c', name: '一店财销', password: 'Password123!', roleId: rFinWh1.id }, token), 'uFinWh1');
    mustOk(await req(srv.baseUrl, 'PUT', '/api/settings/store-scopes', { users: { [uFinWh1.id]: [wh1] }, roles: {} }, token), 'scope wh1');
    const tokWh1 = await login('fin_wh1_c', 'Password123!');

    const pendWh1 = mustOk(await req(srv.baseUrl, 'GET', '/api/invoices/pending', null, tokWh1), 'pending wh1');
    assert.ok(!pendWh1.items.some(x => x.orderId === soWh2.id), 'wh1 finance user must NOT see wh2 pending invoice');

    // Batch ③ #87: engJobs cross-store pay/undo blocked (403)
    const engWh2 = mustOk(await req(srv.baseUrl, 'POST', '/api/engjobs', {
      name: '二店工程', customerId: cust.id, date: '2026-12-12', wh: wh2,
      items: [], labors: [{ name: '人工', days: 1, rate: 200, amount: 200 }], miscs: []
    }, token), 'eng wh2');
    mustOk(await req(srv.baseUrl, 'POST', `/api/engjobs/${engWh2.id}/pay`, { amount: 200, account: acctBank.id, date: '2026-12-12' }, token), 'eng wh2 pay');
    const crossUndo = await req(srv.baseUrl, 'POST', `/api/engjobs/${engWh2.id}/pay/undo`, {}, tokWh1);
    assert.equal(crossUndo.status, 403, 'wh1 user must be blocked from undoing wh2 engJob payment');

    // Batch ③ #96 privacy & Batch ⑤ #96 farm draft approval
    mustOk(await req(srv.baseUrl, 'POST', '/api/employees', {
      name: '张正式', position: '会计', salary: 12000, bankName: '招行', bankAccount: '622588889999', idCard: '110101199001011234', status: '在职'
    }, token), 'full-time emp');
    const rFarm = mustOk(await req(srv.baseUrl, 'POST', '/api/roles', { name: '农事员', perms: ['farm.edit', 'farm.view'] }, token), 'rFarm');
    const uFarm = mustOk(await req(srv.baseUrl, 'POST', '/api/users', { username: 'farm_u', name: '农事小李', password: 'Password123!', roleId: rFarm.id }, token), 'uFarm');
    const tokFarm = await login('farm_u', 'Password123!');

    const twRes = mustOk(await req(srv.baseUrl, 'POST', '/api/farm-logs/quick-temp-worker', { name: '张正式' }, tokFarm), '#96 quick temp worker same name');
    assert.equal(twRes.salary, undefined, 'must NOT leak full-time salary');
    assert.equal(twRes.bankAccount, undefined, 'must NOT leak full-time bankAccount');
    assert.equal(twRes.idCard, undefined, 'must NOT leak full-time idCard');
    assert.equal(twRes.status, '临工');

    // Default farm approval is ON -> confirming draft must go to '待确认' with approval.state='pending' (NOT '已确认')
    const draft = mustOk(await req(srv.baseUrl, 'POST', '/api/farm-logs', { date: '2026-12-12', task: '施肥草稿', draft: true }, tokFarm), 'farm draft');
    assert.equal(draft.status, '草稿');
    const submitted = mustOk(await req(srv.baseUrl, 'PUT', `/api/farm-logs/${draft.id}`, { task: '施肥待审', confirm: true }, tokFarm), 'submit draft');
    assert.equal(submitted.status, '待确认', 'must respect default farm approval');
    assert.equal(submitted.approval?.state, 'pending', 'must set approval.state=pending so approver can approve');

    // Batch ⑤ #85: non-admin HR cannot self-approve & seal useType state guard
    const rHr = mustOk(await req(srv.baseUrl, 'POST', '/api/roles', { name: '人事主管', perms: ['hr'] }, token), 'rHr');
    const uHr = mustOk(await req(srv.baseUrl, 'POST', '/api/users', { username: 'hr_u', name: '人事小红', password: 'Password123!', roleId: rHr.id }, token), 'uHr');
    const tokHr = await login('hr_u', 'Password123!');
    const seal = mustOk(await req(srv.baseUrl, 'POST', '/api/admin/seals', { name: '合同章', kind: '合同章' }, token), 'seal');
    const slHr = mustOk(await req(srv.baseUrl, 'POST', '/api/admin/seal-logs', { sealId: seal.id, useType: '现场盖章', docTitle: '测试合同' }, tokHr), 'hr seal apply');
    const selfAppr = await req(srv.baseUrl, 'POST', `/api/admin/seal-logs/${slHr.id}/action`, { action: 'approve' }, tokHr);
    assert.equal(selfAppr.status, 403, 'non-admin HR cannot self-approve own seal application');
    mustOk(await req(srv.baseUrl, 'POST', `/api/admin/seal-logs/${slHr.id}/action`, { action: 'approve' }, token), 'admin approves');
    const wrongLend = await req(srv.baseUrl, 'POST', `/api/admin/seal-logs/${slHr.id}/action`, { action: 'lend' }, token);
    assert.equal(wrongLend.status, 409, '现场盖章 request cannot execute lend');

    // Batch ④ #89: depreciation reverse-order guard
    const fa = mustOk(await req(srv.baseUrl, 'POST', '/api/fixed-assets', { name: '测试设备', buyDate: '2026-09-01', origValue: 36000, lifeMonths: 36, salvageRate: 0, accumDep: 0, status: '使用中' }, token), 'fa');
    mustOk(await req(srv.baseUrl, 'POST', '/api/fixed-assets/depreciate', { month: '2026-10' }, token), 'dep Oct');
    mustOk(await req(srv.baseUrl, 'POST', '/api/fixed-assets/depreciate', { month: '2026-11' }, token), 'dep Nov');
    const outOfOrder = await req(srv.baseUrl, 'POST', '/api/fixed-assets/depreciate/undo', { month: '2026-10' }, token);
    assert.equal(outOfOrder.status, 409, 'must undo latest depreciation month first');
    mustOk(await req(srv.baseUrl, 'POST', '/api/fixed-assets/depreciate/undo', { month: '2026-11' }, token), 'undo Nov');
    mustOk(await req(srv.baseUrl, 'POST', '/api/fixed-assets/depreciate/undo', { month: '2026-10' }, token), 'undo Oct');
    d = await getData();
    assert.equal(d.fixedAssets.find(x => x.id === fa.id).accumDep, 0);
  } finally {
    await srv.close();
  }
});
