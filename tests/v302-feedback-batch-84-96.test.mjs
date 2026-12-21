import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

async function startServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-batch8496-'));
  const port = 26100 + Math.floor(Math.random() * 800);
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

test('#84-#96 backend full E2E: color, admin seals/vehicles, mixed pay, eng undo, dep undo/acct, UDI, custody, USD+CNY reset, bundle ship/void, supplier 6 fields, farm draft+temp worker', async () => {
  const srv = await startServer();
  try {
    const loginRes = await req(srv.baseUrl, 'POST', '/api/login', { username: 'admin', password: 'TestPassword123!' });
    assert.equal(loginRes.status, 200);
    const token = loginRes.data.token;
    const mustOk = (r, label) => { assert.equal(r.status, 200, `${label}: ${JSON.stringify(r)}`); return r.data.order || r.data.item || r.data.record || r.data.data || r.data; };
    const getData = async () => mustOk(await req(srv.baseUrl, 'GET', '/api/data', null, token), 'data');

    mustOk(await req(srv.baseUrl, 'PUT', '/api/settings', {
      modules: ['inventory', 'products', 'dashboard', 'sales', 'purchase', 'parties', 'finance', 'reports', 'hr', 'bom', 'production', 'agri', 'field']
    }, token), 'enable modules');

    // #92 Multi-currency: switch to USD (1 CNY = 0.14 USD), then one-click reset back to CNY
    mustOk(await req(srv.baseUrl, 'PUT', '/api/settings', {
      currency: { purchase: 'CNY', sales: 'USD', rate: 0.14 }
    }, token), '#92 enable USD');
    let dInit = (await req(srv.baseUrl, 'GET', '/api/data', null, token)).data;
    assert.equal(dInit.settings.currency.sales, 'USD');
    assert.equal(dInit.settings.currency.rate, 0.14);
    mustOk(await req(srv.baseUrl, 'PUT', '/api/settings', { currency: null }, token), '#92 reset CNY');
    dInit = (await req(srv.baseUrl, 'GET', '/api/data', null, token)).data;
    assert.equal(dInit.settings.currency, undefined, 'currency cleared back to default CNY');

    const d0 = await getData();
    const wh1 = d0.warehouses[0].id;
    const acctBank = d0.accounts.find(a => a.kind === '银行转账');
    const acctWx = d0.accounts.find(a => a.kind === '微信');
    const acctGcash = d0.accounts.find(a => a.kind === 'GCash') || mustOk(await req(srv.baseUrl, 'POST', '/api/accounts', { name: 'GCash', kind: 'GCash', opening: 0 }, token), 'create GCash');
    assert.ok(acctBank && acctWx && acctGcash);

    // #84 Product color + #90 udiDi + #95 Supplier 6 invoice/bank fields
    const pColor = mustOk(await req(srv.baseUrl, 'POST', '/api/products', {
      sku: 'CLR-01', name: '外贸T恤', spec: 'L码', color: '藏青色', udiDi: '06901234567892', unit: '件', price: 120, cost: 50, stock: 50
    }, token), '#84 product color');
    assert.equal(pColor.color, '藏青色');
    assert.equal(pColor.udiDi, '06901234567892');

    const sup = mustOk(await req(srv.baseUrl, 'POST', '/api/suppliers', {
      name: '顺仁原料厂', contact: '李总', phone: '13800001111',
      invoiceTitle: '顺仁原料有限公司', taxId: '91350900MA12345678',
      bankName: '中国建设银行福安支行', bankAccount: '6217000011112222',
      regAddress: '福建省福安市工业路8号', regPhone: '0593-6666888'
    }, token), '#95 supplier 6 fields');
    assert.equal(sup.invoiceTitle, '顺仁原料有限公司');
    assert.equal(sup.taxId, '91350900MA12345678');
    assert.equal(sup.bankName, '中国建设银行福安支行');
    assert.equal(sup.bankAccount, '6217000011112222');

    const cust = mustOk(await req(srv.baseUrl, 'POST', '/api/customers', { name: '寄存测试客户', contact: '王经理', phone: '13900002222' }, token), 'customer');

    // #90 Medical UDI parsing (GS1 parenthesized, GS1-128 FNC1, MA)
    const udi1 = mustOk(await req(srv.baseUrl, 'POST', '/api/udi/parse', {
      code: '(01)06901234567892(11)260115(17)280100(10)LOT2026A(21)SN99881'
    }, token), '#90 UDI GS1');
    assert.equal(udi1.parsed.scheme, 'GS1');
    assert.equal(udi1.parsed.di, '06901234567892');
    assert.equal(udi1.parsed.prodDate, '2026-01-15');
    assert.equal(udi1.parsed.expDate, '2028-01-31'); // DD=00 -> end of month
    assert.equal(udi1.parsed.batch, 'LOT2026A');
    assert.equal(udi1.parsed.serial, 'SN99881');
    assert.equal(udi1.product.id, pColor.id);

    const udi2 = mustOk(await req(srv.baseUrl, 'POST', '/api/udi/parse', {
      code: '01069012345678921727123110B2026\x1d21SER001'
    }, token), '#90 UDI GS1-128');
    assert.equal(udi2.parsed.di, '06901234567892');
    assert.equal(udi2.parsed.expDate, '2027-12-31');
    assert.equal(udi2.parsed.batch, 'B2026');
    assert.equal(udi2.parsed.serial, 'SER001');

    // #86 Mixed payment + #91 Customer custody
    const so = mustOk(await req(srv.baseUrl, 'POST', '/api/orders/sales', {
      date: '2026-12-10', partyId: cust.id, wh: wh1, storeId: wh1,
      items: [{ productId: pColor.id, qty: 10, price: 100 }]
    }, token), 'sales order for mixed pay & custody');
    mustOk(await req(srv.baseUrl, 'POST', `/api/mixed-payments/sales/${so.id}`, {
      date: '2026-12-10', idempotencyKey: 'mp-86-test-001', discount: 0,
      payments: [
        { account: acctWx.id, amount: 300, tendered: 300 },
        { account: acctGcash.id, amount: 200, tendered: 200 },
      ],
    }, token), '#86 mixed payment');
    const custResp = mustOk(await req(srv.baseUrl, 'GET', '/api/customer-custody', null, token), '#91 custody ledger');
    assert.equal(custResp.rows.length, 1);
    assert.equal(custResp.rows[0].remainingQty, 10);
    assert.equal(custResp.rows[0].paidAmount, 500);
    // Partial pickup (4 of 10) -> remaining drops to 6
    mustOk(await req(srv.baseUrl, 'POST', `/api/orders/sales/${so.id}/ship`, {
      date: '2026-12-11', wh: wh1, items: [{ line: 0, productId: pColor.id, qty: 4 }]
    }, token), '#91 partial pickup');
    const custResp2 = mustOk(await req(srv.baseUrl, 'GET', '/api/customer-custody', null, token), '#91 custody after pickup');
    assert.equal(custResp2.rows[0].shippedQty, 4);
    assert.equal(custResp2.rows[0].remainingQty, 6);

    // #94 Fixed bundle product on sales order -> auto expands components on ship, restores on void
    const compA = mustOk(await req(srv.baseUrl, 'POST', '/api/products', { sku: 'CMP-A', name: '主机', unit: '台', price: 300, cost: 200, stock: 20 }, token), 'compA');
    const compB = mustOk(await req(srv.baseUrl, 'POST', '/api/products', { sku: 'CMP-B', name: '电源线', unit: '根', price: 20, cost: 10, stock: 50 }, token), 'compB');
    const bundle = mustOk(await req(srv.baseUrl, 'POST', '/api/products', { sku: 'BND-1', name: '主机电源套餐', unit: '套', price: 310, cost: 0, stock: 0, isBundle: true }, token), '#94 bundle');
    mustOk(await req(srv.baseUrl, 'PUT', `/api/products/${bundle.id}/bom`, {
      lines: [{ productId: compA.id, qty: 1 }, { productId: compB.id, qty: 2 }]
    }, token), '#94 bundle BOM');
    const soBnd = mustOk(await req(srv.baseUrl, 'POST', '/api/orders/sales', {
      date: '2026-12-12', partyId: cust.id, wh: wh1, storeId: wh1,
      items: [{ productId: bundle.id, qty: 3, price: 310 }]
    }, token), '#94 bundle sales order');
    const shipBnd = mustOk(await req(srv.baseUrl, 'POST', `/api/orders/sales/${soBnd.id}/ship`, {
      date: '2026-12-12', wh: wh1, items: [{ line: 0, productId: bundle.id, qty: 2 }]
    }, token), '#94 partial bundle ship');
    let d = await getData();
    assert.equal(d.products.find(x => x.id === compA.id).stock, 18, 'compA deducted 2*1');
    assert.equal(d.products.find(x => x.id === compB.id).stock, 46, 'compB deducted 2*2');
    assert.equal(d.products.find(x => x.id === bundle.id).stock, 0, 'bundle SKU itself not deducted');
    assert.equal(d.sales.find(x => x.id === soBnd.id).items[0].fulfilledQty, 2, 'bundle fulfilledQty = 2');
    // Void outbound stockDoc -> component stock restored & fulfilledQty rolled back to 0
    mustOk(await req(srv.baseUrl, 'POST', `/api/stockdocs/${shipBnd.lastStockDocId}/void`, {}, token), '#94 void bundle doc');
    d = await getData();
    assert.equal(d.products.find(x => x.id === compA.id).stock, 20, 'compA restored');
    assert.equal(d.products.find(x => x.id === compB.id).stock, 50, 'compB restored');
    assert.equal(d.sales.find(x => x.id === soBnd.id).items[0].fulfilledQty, 0, 'bundle fulfilledQty rolled back');

    // #87 Engineering job: pay -> void blocked -> undo pay -> void succeeds & stock restored
    const eng = mustOk(await req(srv.baseUrl, 'POST', '/api/engjobs', {
      name: '车间线路改造', customerId: cust.id, date: '2026-12-12', wh: wh1,
      items: [{ productId: compB.id, qty: 5, price: 30 }],
      labors: [{ name: '电工', days: 1, rate: 400, amount: 400 }], miscs: []
    }, token), '#87 eng create');
    mustOk(await req(srv.baseUrl, 'POST', `/api/engjobs/${eng.id}/pay`, {
      amount: 550, discount: 0, account: acctBank.id, date: '2026-12-12'
    }, token), '#87 eng pay');
    const voidBlocked = await req(srv.baseUrl, 'POST', `/api/engjobs/${eng.id}/void`, {}, token);
    assert.equal(voidBlocked.status, 400, 'paid engJob cannot be voided directly');
    const unpayRes = mustOk(await req(srv.baseUrl, 'POST', `/api/engjobs/${eng.id}/pay/undo`, {}, token), '#87 eng pay undo');
    assert.equal(unpayRes.paid, 0);
    mustOk(await req(srv.baseUrl, 'POST', `/api/engjobs/${eng.id}/void`, {}, token), '#87 eng void after undo');
    d = await getData();
    assert.equal(d.products.find(x => x.id === compB.id).stock, 50, 'eng material stock restored after void');

    // #89 Fixed asset depreciation: depreciate -> change account -> undo depreciation
    const fa = mustOk(await req(srv.baseUrl, 'POST', '/api/fixed-assets', {
      name: '数控车床', buyDate: '2026-10-01', origValue: 36000, lifeMonths: 36, salvageRate: 0, accumDep: 0, status: '使用中'
    }, token), '#89 fixed asset');
    mustOk(await req(srv.baseUrl, 'POST', '/api/fixed-assets/depreciate', { month: '2026-11', account: acctBank.id }, token), '#89 depreciate');
    const chgAcct = mustOk(await req(srv.baseUrl, 'PUT', '/api/fixed-assets/depreciate/account', { month: '2026-11', account: acctWx.id }, token), '#89 change dep account');
    assert.equal(chgAcct.account, acctWx.id);
    const undoDep = mustOk(await req(srv.baseUrl, 'POST', '/api/fixed-assets/depreciate/undo', { month: '2026-11' }, token), '#89 undo dep');
    assert.equal(undoDep.reversed, 1);
    d = await getData();
    assert.equal(d.fixedAssets.find(x => x.id === fa.id).accumDep, 0);
    assert.ok(!d.finance.some(f => f.ref === 'ZJ-2026-11'));

    // #96 Farm log draft + edit/confirm + quick temp worker
    const tw = mustOk(await req(srv.baseUrl, 'POST', '/api/farm-logs/quick-temp-worker', { name: '老张临工', dailyWage: 180 }, token), '#96 quick temp worker');
    assert.equal(tw.status, '临工');
    assert.equal(tw.dailyWage, 180);
    const flDraft = mustOk(await req(srv.baseUrl, 'POST', '/api/farm-logs', {
      date: '2026-12-12', task: '除草草稿', laborCount: 1, laborHours: 8, laborRate: 20, laborEmpId: tw.id, draft: true
    }, token), '#96 farm draft');
    assert.equal(flDraft.status, '草稿');
    const flConfirmed = mustOk(await req(srv.baseUrl, 'PUT', `/api/farm-logs/${flDraft.id}`, {
      task: '除草正式记录', confirm: true
    }, token), '#96 farm draft confirm');
    assert.equal(flConfirmed.status, '待确认');
    assert.equal(flConfirmed.approval?.state, 'pending');
    assert.equal(flConfirmed.task, '除草正式记录');

    // #85 Admin seals & vehicles with approval workflow
    const seal = mustOk(await req(srv.baseUrl, 'POST', '/api/admin/seals', { name: '公司公章', kind: '公章', keeper: '行政小王' }, token), '#85 seal');
    const sl = mustOk(await req(srv.baseUrl, 'POST', '/api/admin/seal-logs', { sealId: seal.id, useType: '外借带出', docTitle: '银行开户资料', copies: 2 }, token), '#85 seal apply');
    assert.equal(sl.status, '待审批');
    mustOk(await req(srv.baseUrl, 'POST', `/api/admin/seal-logs/${sl.id}/action`, { action: 'approve' }, token), '#85 seal approve');
    mustOk(await req(srv.baseUrl, 'POST', `/api/admin/seal-logs/${sl.id}/action`, { action: 'lend' }, token), '#85 seal lend');
    d = await getData();
    assert.equal(d.adminSeals.find(x => x.id === seal.id).status, '外借');
    mustOk(await req(srv.baseUrl, 'POST', `/api/admin/seal-logs/${sl.id}/action`, { action: 'return', returnNote: '完好归还' }, token), '#85 seal return');
    d = await getData();
    assert.equal(d.adminSeals.find(x => x.id === seal.id).status, '在库');

    const veh = mustOk(await req(srv.baseUrl, 'POST', '/api/admin/vehicles', { plateNo: '京A88888', brandModel: '别克GL8', seats: 7, odometer: 12000 }, token), '#85 vehicle');
    const vl = mustOk(await req(srv.baseUrl, 'POST', '/api/admin/vehicle-logs', { vehicleId: veh.id, destination: '机场接客户', startKm: 12000 }, token), '#85 veh apply');
    mustOk(await req(srv.baseUrl, 'POST', `/api/admin/vehicle-logs/${vl.id}/action`, { action: 'dispatch' }, token), '#85 veh dispatch');
    const vRet = mustOk(await req(srv.baseUrl, 'POST', `/api/admin/vehicle-logs/${vl.id}/action`, { action: 'return', endKm: 12085, fuelFee: 60, tollFee: 25, otherFee: 15 }, token), '#85 veh return');
    assert.equal(vRet.mileage, 85);
    assert.equal(vRet.totalFee, 100);
    d = await getData();
    assert.equal(d.adminVehicles.find(x => x.id === veh.id).odometer, 12085);
    assert.equal(d.adminVehicles.find(x => x.id === veh.id).status, '空闲');
  } finally {
    await srv.close();
  }
});

test('#84-#96 frontend static & VM guards: SKU in logs, photo rotation, contract dual-column print, batch dept filter, USD/CNY reset UI', () => {
  // #88 No window.open image viewer leaks in orders/finance/expenses
  assert.ok(!HTML.includes("if (img && img.src) window.open(img.src, '_blank')"));
  assert.ok(HTML.includes('if (img && img.src) agInlinePhoto(img.src)'));

  // #93 Stock logs include 商品编码 column & export
  assert.match(HTML, /\{t:'商品编码', r:l => `<span class="sub-t">\$\{esc\(ps\(l\) \|\| '-'\)\}<\/span>`/);
  assert.match(HTML, /\['商品编码', ps\], \['商品', pn\]/);

  // #96 Batch attendance has department filter #abDept
  assert.ok(HTML.includes('id="abDept"'));

  // #92 Currency reset button & selectable sales currency
  assert.ok(HTML.includes('data-act="resetCurrency"'));
  assert.ok(HTML.includes('id="fxSales"'));

  // #95 contractSignBankBlock renders two-column partyA/partyB signature & bank info
  const s = HTML.indexOf('function contractSignBankBlock(');
  const e = HTML.indexOf('function pageContracts()', s);
  assert.ok(s > 0 && e > s);
  const ctx = {
    db: {
      settings: { company: '顺仁工贸', taxId: '91350000111', bankName: '工商银行', bankAccount: '622200001' },
      suppliers: [{ id: 's1', name: '原料厂', invoiceTitle: '原料有限公司', taxId: '91350000222', bankName: '建设银行', bankAccount: '621700002', contact: '李总', phone: '1380000', address: '工业路1号' }],
      customers: [],
    },
    byId: (arr, id) => (arr || []).find(x => x.id === id),
    today: () => '2026-12-19',
    esc: v => String(v ?? ''),
  };
  vm.runInNewContext(HTML.slice(s, e), ctx);
  const html = ctx.contractSignBankBlock({ kind: '采购合同', partyType: 'supplier', partyId: 's1', partyName: '原料厂', date: '2026-12-19' });
  assert.match(html, /甲方（盖章）：顺仁工贸/);
  assert.match(html, /乙方（盖章）：原料有限公司/);
  assert.match(html, /91350000222/);
  assert.match(html, /建设银行/);
  assert.match(html, /621700002/);
});
