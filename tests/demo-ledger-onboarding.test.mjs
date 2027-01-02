import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(import.meta.dirname, '..');
const PORTAL = path.join(ROOT, 'src', 'portal.js');
const SERVER = path.join(ROOT, 'src', 'server.js');

const ALL_MODULES = [
  'dashboard', 'inventory', 'products', 'sales', 'purchase', 'parties',
  'finance', 'reports', 'bom', 'production', 'projects', 'engineering',
  'repairs', 'hr', 'medical', 'shipping', 'agri',
];

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

async function waitReady(base, proc, logs) {
  for (let i = 0; i < 160; i++) {
    try {
      const r = await fetch(base + '/api/ping');
      if (r.ok) return;
    } catch {}
    if (proc.exitCode !== null) {
      throw new Error(`Server exited early (${proc.exitCode}):\n${logs()}`);
    }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`Server failed to start:\n${logs()}`);
}

async function spawnPortal(t, dataDir, extraArgs = [], extraEnv = {}) {
  const port = await freePort();
  const basePort = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let out = '';
  const proc = spawn(process.execPath, [
    PORTAL, '--data', dataDir, '--port', String(port), '--base-port', String(basePort), ...extraArgs,
  ], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      XERP_STATS_URL: '',
      XERP_FEEDBACK_URL: '',
      XERP_CLOUD_URL: '',
      XERP_STATS_DELAY: '60000',
      ...extraEnv,
    },
  });
  proc.stdout.on('data', d => { out += d; });
  proc.stderr.on('data', d => { out += d; });
  let closed = false;
  const stop = async () => {
    if (closed) return;
    closed = true;
    try { proc.kill('SIGTERM'); } catch {}
    await new Promise(r => {
      const to = setTimeout(r, 2500);
      proc.once('exit', () => { clearTimeout(to); r(); });
    });
    await new Promise(r => setTimeout(r, 300));
  };
  if (t) t.after(stop);
  await waitReady(base, proc, () => out);
  return { proc, base, port, basePort, stop, logs: () => out };
}

async function spawnServer(t, dataDir, extraEnv = {}) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  let out = '';
  const proc = spawn(process.execPath, [SERVER, '--data', dataDir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      XERP_STATS_URL: '',
      XERP_FEEDBACK_URL: '',
      XERP_CLOUD_URL: '',
      XERP_STATS_DELAY: '60000',
      ...extraEnv,
    },
  });
  proc.stdout.on('data', d => { out += d; });
  proc.stderr.on('data', d => { out += d; });
  let closed = false;
  const stop = async () => {
    if (closed) return;
    closed = true;
    try { proc.kill('SIGTERM'); } catch {}
    await new Promise(r => {
      const to = setTimeout(r, 2500);
      proc.once('exit', () => { clearTimeout(to); r(); });
    });
    await new Promise(r => setTimeout(r, 300));
  };
  if (t) t.after(stop);
  await waitReady(base, proc, () => out);
  return { proc, base, port, stop, logs: () => out };
}

async function req(base, token, method, url, body) {
  const r = await fetch(base + url, {
    method,
    headers: {
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await r.text();
  let data = {};
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  return { status: r.status, data };
}

async function ok(base, token, method, url, body) {
  const r = await req(base, token, method, url, body);
  assert.equal(r.status, 200, `${method} ${url} -> ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
}

const r4 = n => Math.round((Number(n) || 0) * 10000) / 10000;
const r2 = n => Math.round((Number(n) || 0) * 100) / 100;

test('T1: Fresh portal install creates clean formal ledger + coherent reconciled demo ledger (with install password file & docker env)', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-demo-t1-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pwdFile = path.join(dir, 'admin-password');
  fs.writeFileSync(pwdFile, 'FreshDemoPass!2026\n', 'utf8');

  const p = await spawnPortal(t, dir, ['--admin-password-file', pwdFile], {
    XERP_PLAT: 'docker',
  });
  assert.equal(fs.existsSync(pwdFile), false, 'install password file should be cleaned');

  // Login enters clean formal default ledger
  const login = await ok(p.base, null, 'POST', '/api/portal/login', { username: 'admin', password: 'FreshDemoPass!2026' });
  assert.equal(login.company.code, 'default');
  assert.equal(login.company.isDemo, false);
  const demoEntry = login.companies.find(c => c.code === 'demo');
  assert.ok(demoEntry, 'demo ledger should be listed for admin');
  assert.equal(demoEntry.isDemo, true);

  const formalData = await ok(p.base, login.token, 'GET', '/api/data');
  assert.equal(formalData.meta.demoLedger.isDemo, false);
  assert.equal(formalData.data.products.length, 0);
  assert.equal(formalData.data.sales.length, 0);
  assert.equal(formalData.data.purchases.length, 0);
  assert.equal(formalData.data.finance.length, 0);
  assert.equal(!!formalData.settings.inboundParcelConfig?.enabled, false, 'formal ledger must keep inboundParcelConfig default OFF');
  assert.equal(!!formalData.settings.inboundParcelConfig?.supplierShipmentEnabled, false, 'formal ledger must keep supplierShipmentEnabled default OFF');

  // Switch to demo ledger using same session
  const sw = await ok(p.base, login.token, 'POST', '/api/portal/switch', { company: 'demo' });
  assert.equal(sw.company.code, 'demo');
  assert.equal(sw.company.isDemo, true);

  const demoData = await ok(p.base, login.token, 'GET', '/api/data');
  assert.equal(demoData.meta.demoLedger.isDemo, true);
  assert.equal(demoData.meta.demoLedger.state, 'active');
  assert.equal(demoData.meta.demoLedger.manifest, undefined, 'manifest must NOT be exposed in /api/data');

  // All 17 modules enabled & zero external side effects
  for (const mod of ALL_MODULES) {
    assert.ok(demoData.settings.modules.includes(mod), `demo ledger must enable module: ${mod}`);
  }
  assert.equal(demoData.settings.notify?.enabled, false);
  assert.equal(demoData.settings.notify?.webhook?.enabled, false);
  assert.equal(demoData.settings.notify?.mail?.enabled, false);
  assert.equal(demoData.settings.bigSellerPocEnabled, false);

  // Demo status immediately after boot must be clean (mixed: false, canClear: true)
  const st = await ok(p.base, login.token, 'GET', '/api/portal/demo/status');
  assert.equal(st.currentIsDemo, true);
  assert.equal(st.state, 'active');
  assert.equal(st.mixed, false, JSON.stringify(st.mixedSummary));
  assert.equal(st.canClear, true);

  // Strict data reconciliation directly from SQLite & API
  const dd = demoData.data;
  for (const prod of dd.products) {
    const logSum = r4(dd.stockLogs.filter(l => l.productId === prod.id).reduce((s, l) => s + Number(l.qty || 0), 0));
    assert.equal(r4(prod.stock), logSum, `stock mismatch for ${prod.id}`);
    for (const [whId, qty] of Object.entries(prod.wh || {})) {
      const whSum = r4(dd.stockLogs.filter(l => l.productId === prod.id && l.wh === whId).reduce((s, l) => s + Number(l.qty || 0), 0));
      assert.equal(r4(qty), whSum, `wh stock mismatch for ${prod.id} @ ${whId}`);
    }
  }
  const demoDb = new DatabaseSync(path.join(dir, 'companies', 'demo', 'erp.db'));
  try {
    for (const prod of dd.products) {
      const layerSum = r4(demoDb.prepare('SELECT COALESCE(SUM(qty),0) AS s FROM cost_layers WHERE product_id = ?').get(prod.id).s);
      assert.equal(layerSum, r4(prod.stock), `FIFO cost_layers mismatch for ${prod.id}`);
    }
  } finally { demoDb.close(); }

  // Purchase paid === linked finance, Sales received === linked finance
  for (const po of dd.purchases) {
    const finPaid = r2(dd.finance.filter(f => f.category === '采购付款' && f.ref === po.no).reduce((s, f) => s + f.amount, 0));
    assert.equal(r2(po.paid || 0), finPaid, `PO paid mismatch for ${po.no}`);
  }
  for (const so of dd.sales) {
    const finRecv = r2(dd.finance.filter(f => f.category === '销售收款' && f.ref === so.no).reduce((s, f) => s + f.amount, 0));
    assert.equal(r2(so.received || 0), finRecv, `SO received mismatch for ${so.no}`);
  }

  // Payroll total matches finance salary expense
  const payrollSum = r2(dd.payrolls.reduce((s, x) => s + (Number(x.total) || 0), 0));
  const salaryFin = r2(dd.finance.filter(f => f.category === '工资').reduce((s, f) => s + f.amount, 0));
  assert.equal(salaryFin, payrollSum);

  // Key module endpoints return 200 and GL trial balance balances
  const books = await ok(p.base, login.token, 'GET', '/api/accounting/books');
  assert.equal(books.length, 1);
  const vouchers = await ok(p.base, login.token, 'GET', `/api/accounting/books/${books[0].id}/vouchers`);
  assert.ok(vouchers.length >= 4);
  for (const v of vouchers) {
    const dr = v.lines.reduce((s, l) => s + BigInt(l.debitCents), 0n);
    const cr = v.lines.reduce((s, l) => s + BigInt(l.creditCents), 0n);
    assert.equal(dr, cr, `voucher ${v.no} unbalanced`);
  }
  const rep = await ok(p.base, login.token, 'GET', `/api/accounting/books/${books[0].id}/report`);
  assert.equal(rep.debitCents, rep.creditCents);
  assert.equal(rep.errors, 0);

  // Branch 5 (Z 20:49): Exact Account Balance === GL 1002/1001 Balance & Advance finance link
  const calcAcctBal = aid => {
    const a = dd.accounts.find(x => x.id === aid);
    let bal = Number(a.opening) || 0;
    for (const f of dd.finance) {
      if (f.account !== aid) continue;
      bal += (f.type === 'income' ? 1 : -1) * (Number(f.amount) || 0);
    }
    for (const tr of dd.acctTransfers) {
      if (tr.from === aid) bal -= Number(tr.amount) || 0;
      if (tr.to === aid) bal += Number(tr.amount) || 0;
    }
    return r2(bal);
  };
  const glEnding = code => {
    const ob = books[0]?.openingBalances?.[code] || {};
    let dr = BigInt(Math.round(Number(ob.debitCents) || 0));
    let cr = BigInt(Math.round(Number(ob.creditCents) || 0));
    for (const v of vouchers) {
      for (const l of v.lines) {
        if (l.subjectCode !== code) continue;
        dr += BigInt(l.debitCents || 0);
        cr += BigInt(l.creditCents || 0);
      }
    }
    return Number(dr - cr) / 100;
  };
  assert.equal(calcAcctBal('demo_acct_bank'), 148160, 'demo bank account balance must match (147760 + 1200 opening AR - 800 opening AP)');
  assert.equal(glEnding('1002'), 148160, 'GL 1002 ending balance must match bank account');
  assert.equal(calcAcctBal('demo_acct_cash'), 12350, 'demo cash account balance must match');
  assert.equal(glEnding('1001'), 12350, 'GL 1001 ending balance must match cash account');
  assert.equal(glEnding('1405'), 20719, 'GL 1405 inventory must equal exact 8-SKU ending value 20719');
  assert.equal(glEnding('1122'), 2876, 'GL 1122 AR must equal accrual-basis AR 2876 (1800 open + 1076 so2; grain2/rep2 cash-basis on receipt)');
  assert.equal(glEnding('1601'), 36000, 'GL 1601 fixed asset origValue must equal 36000');
  assert.equal(glEnding('1602'), -3000, 'GL 1602 accumDep must equal -3000 (net fixed assets 33000)');
  assert.equal(glEnding('2202'), -4300, 'GL 2202 AP must equal confirmed AP -4300 (1200 open + 700 po2 + 2400 grain1)');
  assert.equal(glEnding('1221'), 2000, 'GL 1221 advance must equal demo_adv_1');
  assert.equal(glEnding('2203'), 0, 'GL 2203 preReceipt clearing must be 0');
  assert.equal(glEnding('1123'), 0, 'GL 1123 prepay clearing must be 0');
  assert.equal(glEnding('2241'), 0, 'GL 2241 otherPayable clearing must be 0');
  assert.equal(rep.trialBalanceCents, 0, 'GL trial balance must be exact 0');
  // Opening AR / AP partial write-off verification
  const c2 = dd.customers.find(x => x.id === 'demo_c2');
  const s2 = dd.suppliers.find(x => x.id === 'demo_s2');
  assert.equal(c2.openingBalance, 3000);
  assert.equal(c2.openingCurrency, 'CNY');
  assert.equal(s2.openingBalance, 2000);
  assert.equal(s2.openingCurrency, 'CNY');
  const ppAr = dd.partyPayments.find(x => x.id === 'demo_pp_open_ar1');
  const ppAp = dd.partyPayments.find(x => x.id === 'demo_pp_open_ap1');
  assert.equal(ppAr?.appliedOrders?.[0]?.targetType, 'opening');
  assert.equal(ppAr?.appliedOrders?.[0]?.amount, 1200);
  assert.equal(ppAp?.appliedOrders?.[0]?.targetType, 'opening');
  assert.equal(ppAp?.appliedOrders?.[0]?.amount, 800);
  // Multi-batch distinct-cost demo_p6 verification
  const p6Batches = dd.batches.filter(b => b.productId === 'demo_p6');
  assert.equal(p6Batches.length, 2, 'demo_p6 must have 2 distinct-cost batches');
  assert.equal(p6Batches.reduce((a, b) => a + b.qty, 0), 13, 'demo_p6 remaining batch qty must equal stock 13');
  const statements=await ok(p.base,login.token,'GET','/api/inbound-parcels/consolidations/demo_cons_1/statements');
  assert.equal(statements[0].reference,'DEMO-FWD-01');
  const quotes=await ok(p.base,login.token,'GET','/api/document-files/suppliers/demo_s1');
  assert.equal(quotes.files.find(f=>f.quote)?.quote.title,'DEMO-Q1');
  // Supply pipeline demo (demo_po_4 -> demo_ss_1 -> demo_ip_1)
  assert.equal(demoData.settings.inboundParcelConfig?.enabled, true);
  assert.equal(demoData.settings.inboundParcelConfig?.supplierShipmentEnabled, true);
  const pipe = await ok(p.base, login.token, 'GET', '/api/inventory/supply-pipeline?productId=demo_p3');
  const sp3 = pipe.byProductId.demo_p3;
  assert.equal(sp3.stock, 6);
  assert.equal(sp3.inTransitQty, 12);
  assert.equal(sp3.orderedUnshippedQty, 8);
  assert.equal(sp3.cumulativePendingQty, 20);
  const adv1 = dd.advances.find(x => x.id === 'demo_adv_1');
  const finAdv1 = dd.finance.find(x => x.id === adv1.payFinanceId);
  assert.ok(finAdv1 && finAdv1.amount === 2000 && finAdv1.nonExpense === true && finAdv1.category === '备用金发放', 'advance MUST have matching nonExpense finance row');

  // Branch 5 (Z 20:49): Contract kinds & order links
  const ct1 = dd.contracts.find(x => x.id === 'demo_ct_1');
  const ct2 = dd.contracts.find(x => x.id === 'demo_ct_2');
  assert.equal(ct1.kind, '销售合同');
  assert.equal(ct1.partyType, 'customer');
  assert.equal(ct1.orderKind, 'sales');
  assert.equal(ct1.orderId, 'demo_so_1');
  assert.equal(ct2.kind, '采购合同');
  assert.equal(ct2.partyType, 'supplier');
  assert.equal(ct2.orderKind, 'purchase');
  assert.equal(ct2.orderId, 'demo_po_1');

  // Verify core collections populated in /api/data (and kits via SQLite docs / /api/kits)
  for (const col of [
    'products', 'warehouses', 'warehouseBins', 'customers', 'suppliers', 'employees',
    'accounts', 'carriers', 'stockDocs', 'stockLogs', 'transferDocs', 'checkDocs',
    'batches', 'serials', 'scrapRecords', 'purchaseRequests', 'purchases', 'purchaseReturns',
    'quotations', 'sales', 'salesReturns', 'shipments', 'shipBills', 'deliveries', 'finance', 'acctTransfers', 'partyPayments', 'bankStatements', 'invoices',
    'expenses', 'advances', 'fixedAssets', 'glVouchers', 'contractTpls', 'contracts',
    'projects', 'engJobs', 'repairOrders', 'productionOrders', 'outsourceOrders', 'mesWorkOrders', 'mesReports', 'payrolls',
    'leaves', 'grainDocs', 'grainVehicles', 'grainTransports', 'grainReturns', 'grainConfirmations', 'dryingSettlements', 'grainSettlements', 'fieldPlots', 'farmLogs', 'adminSeals', 'adminSealLogs', 'adminVehicles', 'adminVehicleLogs', 'todos',
  ]) {
    assert.ok(Array.isArray(dd[col]) && dd[col].length > 0, `expected non-empty demo collection: ${col}`);
  }
  // Verify MES work order & report are operable via endpoint with legal status
  const mesList = await ok(p.base, login.token, 'GET', '/api/mes/workorders');
  const mesWo = (Array.isArray(mesList) ? mesList : mesList.items || []).find(x => x.id === 'demo_mes_1');
  assert.ok(mesWo && mesWo.status === '进行中' && mesWo.orderNo && mesWo.unit === '台' && mesWo.reportCount === 1 && mesWo.processes.some(pr => pr.name === '装配' && pr.goodQty === 2));
  // Verify vehicle, delivery, seal log schemas match UI expectations
  const veh = dd.adminVehicles.find(x => x.id === 'demo_veh_1');
  assert.equal(veh.brandModel, '示例-厢式货车');
  assert.equal(veh.odometer, 12500);
  const deliv = dd.deliveries.find(x => x.id === 'demo_deliv_1');
  assert.equal(deliv.status, '已完成');
  assert.equal(deliv.amount, 60);
  const sealLog = dd.adminSealLogs.find(x => x.id === 'demo_seallog_1');
  assert.equal(sealLog.useType, '现场盖章');
  // Verify grain stock reconciled (1000kg=2000斤 in - 200kg=400斤 out = 1600斤) & partyPayment fully applied & landedCost zero delta
  assert.equal(dd.products.find(x => x.id === 'demo_p7').unit, '斤');
  assert.equal(dd.products.find(x => x.id === 'demo_p7').stock, 1600);
  assert.equal(dd.partyPayments.find(x => x.id === 'demo_pp_1').appliedOrderId, 'demo_so_1');
  const lcaList = await ok(p.base, login.token, 'GET', '/api/landed-cost-adjustments');
  assert.ok(Array.isArray(lcaList) && lcaList.some(x => x.id === 'demo_lca_1' && x.delta === 0));
  // Viewing demo shipping bill draft MUST NOT falsely mark demo ledger contaminated!
  const viewedBill = await ok(p.base, login.token, 'GET', '/api/shipbills/demo_sb_1');
  assert.equal(viewedBill.status, '草稿');
  assert.equal(viewedBill.counts.ok, 1);
  assert.equal(viewedBill.counts.missing, 0);
  const demoStAfterView = await ok(p.base, login.token, 'GET', '/api/demo/status');
  assert.equal(demoStAfterView.mixed, false, 'viewing demo ship bill draft MUST NOT trigger mixed=true');
  assert.equal(demoStAfterView.canClear, true, 'demo ledger MUST remain clearable after viewing draft bill');
  // Confirm seal log approve -> stamp lifecycle works end-to-end with legal enum (and then note it modifies demo state)
  const kitsRes = await ok(p.base, login.token, 'GET', '/api/kits');
  assert.ok(Array.isArray(kitsRes) && kitsRes.length > 0, 'expected non-empty demo kits via /api/kits');
});

test('T10 (Z 22:02): seal log approve -> stamp lifecycle works & real bill edit still protects clear', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-demo-t10-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const s = await spawnServer(t, dir, { XERP_SEED_DEMO: '1' });
  const l = await ok(s.base, null, 'POST', '/api/login', { username: 'admin', password: 'admin123' });
  // Viewing draft bill leaves mixed=false
  await ok(s.base, l.token, 'GET', '/api/shipbills/demo_sb_1');
  assert.equal((await ok(s.base, l.token, 'GET', '/api/demo/status')).mixed, false);
  // Approving & stamping demo seal log succeeds with legal useType='现场盖章'
  const appr = await ok(s.base, l.token, 'POST', '/api/admin/seal-logs/demo_seallog_1/action', { action: 'approve' });
  assert.equal(appr.status, '已批准');
  const stamped = await ok(s.base, l.token, 'POST', '/api/admin/seal-logs/demo_seallog_1/action', { action: 'stamp' });
  assert.equal(stamped.status, '已盖章');
  // After mutating real data, demo protection MUST block clear with 409!
  const stAfter = await ok(s.base, l.token, 'GET', '/api/demo/status');
  assert.equal(stAfter.mixed, true);
  assert.equal(stAfter.canClear, false);
  const blk = await req(s.base, l.token, 'POST', '/api/demo/clear', { confirm: 'CLEAR_DEMO' });
  assert.equal(blk.status, 409);
});

test('T2: Existing standalone DB upgraded to portal.js MUST NOT auto-create demo ledger or touch existing data', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-demo-t2-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const s1 = await spawnServer(t, dir, { XERP_NO_DEMO: '1' });
  const l1 = await ok(s1.base, null, 'POST', '/api/login', { username: 'admin', password: 'admin123' });
  await ok(s1.base, l1.token, 'POST', '/api/products', { sku: 'REAL-LEGACY-01', name: '存量真实商品', unit: '件', price: 99 });
  await s1.stop();

  const p = await spawnPortal(t, dir);
  const pl = await ok(p.base, null, 'POST', '/api/portal/login', { username: 'admin', password: 'admin123' });
  assert.equal(pl.companies.some(c => c.code === 'demo'), false, 'upgrade must NOT auto-create demo ledger');
  const d = await ok(p.base, pl.token, 'GET', '/api/data');
  assert.ok(d.data.products.some(x => x.sku === 'REAL-LEGACY-01'));
  assert.equal(d.meta.demoLedger.isDemo, false);
});

test('T3 & T4: Formal ledger immunity + Mixed user data guard blocks clear/delete', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-demo-t34-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const p = await spawnPortal(t, dir);
  const login = await ok(p.base, null, 'POST', '/api/portal/login', { username: 'admin', password: 'admin123' });

  // Add real product to formal default ledger
  await ok(p.base, login.token, 'POST', '/api/products', { sku: 'REAL-001', name: '正式账套商品', unit: '件', price: 188 });

  // Trying to clear/reset demo directly on formal default ledger is forbidden (403)
  assert.equal((await req(p.base, login.token, 'POST', '/api/demo/clear', { confirm: 'CLEAR_DEMO' })).status, 403);
  assert.equal((await req(p.base, login.token, 'POST', '/api/reset-demo', {})).status, 403);
  assert.equal((await req(p.base, login.token, 'POST', '/api/demo/enable', {})).status, 403);

  // Switch to demo and add a user product (mixed real data)
  await ok(p.base, login.token, 'POST', '/api/portal/switch', { company: 'demo' });
  const created = await ok(p.base, login.token, 'POST', '/api/products', { sku: 'USER-REAL-IN-DEMO', name: '误录进示例的真实商品', unit: '件', price: 66 });

  const stMixed = await ok(p.base, login.token, 'GET', '/api/portal/demo/status');
  assert.equal(stMixed.mixed, true);
  assert.equal(stMixed.canClear, false);
  assert.ok(stMixed.mixedSummary.addedCount >= 1);

  const clrBlocked = await req(p.base, login.token, 'POST', '/api/portal/demo/clear', { confirm: 'CLEAR_DEMO' });
  assert.equal(clrBlocked.status, 409);
  assert.equal(clrBlocked.data.code, 'DEMO_MIXED_USER_DATA');

  // Direct DELETE /api/portal/companies/demo must ALSO block with 409 when mixed
  await ok(p.base, login.token, 'POST', '/api/portal/switch', { company: 'default' });
  const delBlocked = await req(p.base, login.token, 'DELETE', '/api/portal/companies/demo');
  assert.equal(delBlocked.status, 409);
  assert.equal(delBlocked.data.code, 'DEMO_MIXED_USER_DATA');

  // Remove the added user product from demo -> demo becomes clean again!
  await ok(p.base, login.token, 'POST', '/api/portal/switch', { company: 'demo' });
  await ok(p.base, login.token, 'DELETE', `/api/products/${created.id}`);
  const stClean = await ok(p.base, login.token, 'GET', '/api/portal/demo/status');
  assert.equal(stClean.mixed, false, JSON.stringify(stClean.mixedSummary));
  assert.equal(stClean.canClear, true);

  // Formal ledger real record untouched throughout
  await ok(p.base, login.token, 'POST', '/api/portal/switch', { company: 'default' });
  const formalCheck = await ok(p.base, login.token, 'GET', '/api/data');
  assert.ok(formalCheck.data.products.some(x => x.sku === 'REAL-001'));
});

test('T5, T6, T7: Clean clear creates backup, switches to formal, persists across restart, supports restore & re-enable', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-demo-t567-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let p = await spawnPortal(t, dir);
  const login = await ok(p.base, null, 'POST', '/api/portal/login', { username: 'admin', password: 'admin123' });

  // Seed real product on formal ledger
  await ok(p.base, login.token, 'POST', '/api/products', { sku: 'FORMAL-KEEP', name: '正式保留商品', unit: '个', price: 320 });

  // Switch into demo and clear from inside demo
  await ok(p.base, login.token, 'POST', '/api/portal/switch', { company: 'demo' });
  const clr = await ok(p.base, login.token, 'POST', '/api/portal/demo/clear', { confirm: 'CLEAR_DEMO' });
  assert.equal(clr.ok, true);
  assert.equal(clr.switchedToDefault, true);
  assert.equal(clr.company.code, 'default');
  assert.match(clr.backupFile, /^pre-clear-demo-\d+\.db$/);
  assert.equal(clr.companies.some(c => c.code === 'demo'), false);

  // Backup file downloadable & valid SQLite
  const bkpRes = await fetch(`${p.base}/api/portal/demo/backup/${encodeURIComponent(clr.backupFile)}`, {
    headers: { Authorization: 'Bearer ' + login.token },
  });
  assert.equal(bkpRes.status, 200);
  const bkpBuf = Buffer.from(await bkpRes.arrayBuffer());
  assert.ok(bkpBuf.length > 10000);
  assert.equal(bkpBuf.subarray(0, 15).toString('utf8'), 'SQLite format 3');

  // Formal ledger real data intact
  const f1 = await ok(p.base, login.token, 'GET', '/api/data');
  assert.ok(f1.data.products.some(x => x.sku === 'FORMAL-KEEP'));

  // T6: Restart portal -> cleared demo MUST NOT regenerate!
  await p.stop();
  p = await spawnPortal(t, dir);
  const login2 = await ok(p.base, null, 'POST', '/api/portal/login', { username: 'admin', password: 'admin123' });
  assert.equal(login2.companies.some(c => c.code === 'demo'), false, 'cleared demo must NOT regenerate on restart');
  const stAfter = await ok(p.base, login2.token, 'GET', '/api/portal/demo/status');
  assert.equal(stAfter.state, 'cleared');
  assert.equal(stAfter.backupAvailable, true);
  const f2 = await ok(p.base, login2.token, 'GET', '/api/data');
  assert.ok(f2.data.products.some(x => x.sku === 'FORMAL-KEEP'));

  // T5b: Restore pre-clear backup recovers demo ledger without touching formal ledger
  const restored = await ok(p.base, login2.token, 'POST', '/api/portal/demo/restore-backup', {
    name: clr.backupFile, confirm: clr.backupFile,
  });
  assert.equal(restored.ok, true);
  assert.ok(restored.companies.some(c => c.code === 'demo'));
  await ok(p.base, login2.token, 'POST', '/api/portal/switch', { company: 'demo' });
  const rd = await ok(p.base, login2.token, 'GET', '/api/data');
  assert.ok(rd.data.products.some(x => x.sku === 'DEMO-J0001'));

  // Clear again, then T7: Re-enable demo fresh
  const clr2 = await ok(p.base, login2.token, 'POST', '/api/portal/demo/clear', { confirm: 'CLEAR_DEMO' });
  assert.equal(clr2.switchedToDefault, true);
  const re = await ok(p.base, login2.token, 'POST', '/api/portal/demo/enable', {});
  assert.equal(re.ok, true);
  assert.equal(re.company.code, 'demo');
  assert.equal(re.company.isDemo, true);
  await ok(p.base, login2.token, 'POST', '/api/portal/switch', { company: 'demo' });
  const rd2 = await ok(p.base, login2.token, 'GET', '/api/data');
  assert.equal(rd2.meta.demoLedger.state, 'active');
  assert.ok(rd2.data.products.length === 8);

  // Formal ledger still untouched
  await ok(p.base, login2.token, 'POST', '/api/portal/switch', { company: 'default' });
  const f3 = await ok(p.base, login2.token, 'GET', '/api/data');
  assert.ok(f3.data.products.some(x => x.sku === 'FORMAL-KEEP'));
  assert.equal(f3.data.products.length, 1);
});

test('T8: Standalone server.js demo clear persists across restart & exposes backup in /api/local-backups', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-demo-t8-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  let s = await spawnServer(t, dir, { XERP_INIT_DEMO_LEDGER: '1' });
  const l1 = await ok(s.base, null, 'POST', '/api/login', { username: 'admin', password: 'admin123' });
  const st1 = await ok(s.base, l1.token, 'GET', '/api/demo/status');
  assert.equal(st1.isDemo, true);
  assert.equal(st1.state, 'active');
  assert.equal(st1.mixed, false);

  const clr = await ok(s.base, l1.token, 'POST', '/api/demo/clear', { confirm: 'CLEAR_DEMO' });
  assert.match(clr.backupFile, /^pre-clear-demo-\d+\.db$/);
  const backups = await ok(s.base, l1.token, 'GET', '/api/local-backups');
  assert.ok(backups.some(b => b.name === clr.backupFile));
  await s.stop();

  // Restart standalone server -> MUST remain cleared
  s = await spawnServer(t, dir, { XERP_INIT_DEMO_LEDGER: '1' });
  const l2 = await ok(s.base, null, 'POST', '/api/login', { username: 'admin', password: 'admin123' });
  const st2 = await ok(s.base, l2.token, 'GET', '/api/demo/status');
  assert.equal(st2.isDemo, true);
  assert.equal(st2.state, 'cleared');
  const d2 = await ok(s.base, l2.token, 'GET', '/api/data');
  assert.equal(d2.data.products.length, 0);
});

test('T9: Packaging manifests include src/demo-seed.js across Docker, Windows, and fnOS', () => {
  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  const dockerignore = fs.readFileSync(path.join(ROOT, '.dockerignore'), 'utf8');
  const winPs1 = fs.readFileSync(path.join(ROOT, 'windows', 'build-windows.ps1'), 'utf8');
  const fnosPs1 = fs.readFileSync(path.join(ROOT, 'fnos', 'build-fnos.ps1'), 'utf8');
  assert.match(dockerfile, /src\/demo-seed\.js/);
  assert.match(dockerignore, /^!src\/demo-seed\.js$/m);
  assert.match(winPs1, /src\\demo-seed\.js/);
  assert.match(fnosPs1, /src\\demo-seed\.js/);
});

test('R2: Demo ledger grain stockDocs, repair finance/GL parity, landed-cost lines & end-to-end actions', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-demo-r2-'));
  const s = await spawnServer(t, dir, { XERP_INIT_DEMO_LEDGER: '1' });
  const l = await ok(s.base, null, 'POST', '/api/login', { username: 'admin', password: 'admin123' });
  const st = await ok(s.base, l.token, 'GET', '/api/demo/status');
  assert.equal(st.isDemo, true);
  assert.equal(st.mixed, false);
  assert.equal(st.canClear, true);

  const d = (await ok(s.base, l.token, 'GET', '/api/data')).data;
  // 1) Grain docs link to real stockDocs with base unit 斤 (1000kg=2000斤 in, 200kg=400斤 out -> 1600斤) & unitCost=1.2/斤
  const p7 = d.products.find(x => x.id === 'demo_p7');
  const gr1 = d.grainDocs.find(x => x.id === 'demo_grain_1');
  const gr2 = d.grainDocs.find(x => x.id === 'demo_grain_2');
  const sdGr1 = d.stockDocs.find(x => x.id === 'demo_sd_gr1');
  const sdGr2 = d.stockDocs.find(x => x.id === 'demo_sd_gr2');
  assert.ok(p7 && gr1 && gr2 && sdGr1 && sdGr2);
  assert.equal(p7.unit, '斤');
  assert.equal(p7.stock, 1600);
  assert.equal(gr1.stockDocId, 'demo_sd_gr1');
  assert.equal(gr2.stockDocId, 'demo_sd_gr2');
  assert.equal(gr1.stockQty, 2000);
  assert.equal(gr1.stockUnit, '斤');
  assert.equal(gr1.unitPrice, 2.4);
  assert.equal(gr1.totalAmount, 2400);
  assert.equal(gr1.unitCost, 1.2);
  assert.equal(gr2.stockQty, 400);
  assert.equal(gr2.stockUnit, '斤');
  assert.equal(gr2.unitPrice, 2.8);
  assert.equal(gr2.totalAmount, 560);
  assert.equal(gr2.unitCost, 1.2);
  assert.equal(sdGr1.status, '正常');
  assert.equal(sdGr1.type, '农产品收购');
  assert.equal(sdGr1.srcOrderId, 'demo_grain_1');
  assert.equal(sdGr1.srcOrderNo, gr1.no);
  assert.equal(sdGr1.srcOrderKind, 'grain');
  assert.equal(sdGr1.items[0].unit, '斤');
  assert.equal(sdGr1.items[0].qty, 2000);
  assert.equal(sdGr1.items[0].price, 1.2);
  assert.equal(sdGr2.status, '正常');
  assert.equal(sdGr2.type, '销售出库');
  assert.equal(sdGr2.srcOrderId, 'demo_grain_2');
  assert.equal(sdGr2.srcOrderNo, gr2.no);
  assert.equal(sdGr2.srcOrderKind, 'grain');
  assert.equal(sdGr2.items[0].unit, '斤');
  assert.equal(sdGr2.items[0].qty, 400);
  assert.equal(sdGr2.items[0].price, 1.2);
  assert.equal(sdGr2.items[0].sale, 1.4);

  // 2) Standard repair fields + finance + GL reconciliation (same month/date, never cross-month!)
  const rep1 = d.repairOrders.find(x => x.id === 'demo_rep_1');
  const rep2 = d.repairOrders.find(x => x.id === 'demo_rep_2');
  assert.equal(rep1.deviceName, '示例-伺服控制器 S200');
  assert.equal(rep1.faultDesc, '示例-风扇异响');
  assert.equal(rep1.totalAmount, 380);
  assert.equal(rep1.serviceTotal, 380);
  assert.equal(rep1.paid, 380);
  assert.equal(rep2.totalAmount, 180);
  assert.equal(rep2.serviceTotal, 180);
  assert.equal(rep2.paid, 0);
  const finRep1 = d.finance.find(x => x.id === 'demo_fin_rep1');
  const bk = (await ok(s.base, l.token, 'GET', '/api/backup')).data;
  const glv8 = bk.glVouchers.find(x => x.id === 'demo_glv_8');
  const glPer = bk.glPeriods[0];
  assert.ok(finRep1 && finRep1.category === '维修收款' && finRep1.amount === 380 && finRep1.ref === rep1.no);
  assert.ok(glv8 && glPer);
  assert.equal(rep1.date, finRep1.date);
  assert.equal(finRep1.date, glv8.date);
  assert.equal(glv8.date, glv8.originalDate);
  assert.ok(glv8.date >= glPer.start && glv8.date <= glPer.end, `glv8 date ${glv8.date} outside ${glPer.start}..${glPer.end}`);

  // 3) Landed cost adjustment matches demo_po_1 & demo_sd_po1 (both lines, exact SKUs, 0 freight)
  const lcaList = await ok(s.base, l.token, 'GET', '/api/landed-cost-adjustments');
  const lca1 = lcaList.find(x => x.id === 'demo_lca_1');
  assert.ok(lca1);
  assert.equal(lca1.estimatedFreight, 0);
  assert.equal(lca1.actualFreight, 0);
  assert.equal(lca1.delta, 0);
  assert.equal(lca1.lines.length, 2);
  assert.deepEqual(lca1.lines.map(x => [x.lineId, x.sku, x.receivedQty]), [
    ['demo_po1_l1', 'DEMO-J0001', 50],
    ['demo_po1_l2', 'DEMO-J0002', 4],
  ]);

  // 4) Interactive demo workflows succeed without relaxing server validation
  const appRet = await req(s.base, l.token, 'POST', '/api/grain-returns/demo_gret_1/approve', {});
  assert.equal(appRet.status, 200, JSON.stringify(appRet.data));
  const afterRet = (await ok(s.base, l.token, 'GET', '/api/data')).data;
  assert.equal(afterRet.products.find(x => x.id === 'demo_p7').stock, 1640, 'after 20kg (40斤) return wheat stock must be 1640斤');
  // Verify production guard is NOT relaxed: reversing 2000斤 acquisition when only 1640斤 remains must be blocked (400)
  const editGr1 = await req(s.base, l.token, 'PUT', '/api/graindocs/demo_grain_1', {
    ...gr1,
    remark: '虚构粮食过磅入库示例-编辑核对',
  });
  assert.equal(editGr1.status, 400, JSON.stringify(editGr1.data));
  assert.match(editGr1.data?.error || '', /库存不足.*2000.*1640/);
  assert.equal((await ok(s.base, l.token, 'GET', '/api/data')).data.products.find(x => x.id === 'demo_p7').stock, 1640);
  const payGr2 = await req(s.base, l.token, 'POST', '/api/graindocs/demo_grain_2/pay', { amount: 560, account: 'demo_acct_bank', date: gr2.date });
  assert.equal(payGr2.status, 200, JSON.stringify(payGr2.data));
});

test('Z 2027-01-01 00:17: cross-year & cross-month synthetic date matrix keeps repair/finance/GL aligned & balanced without clock changes', async () => {
  const { buildDemoDataset } = await import('../src/demo-seed.js');
  for (const todayStr of ['2026-12-31', '2027-01-01', '2027-01-15', '2027-03-15', '2028-02-29']) {
    const ds = buildDemoDataset({ todayStr, adminUserId: 'u_admin', adminName: '管理员' });
    const d = ds.data || ds.cols || ds;
    const rep1 = d.repairOrders.find(x => x.id === 'demo_rep_1');
    const rep2 = d.repairOrders.find(x => x.id === 'demo_rep_2');
    const finRep1 = d.finance.find(x => x.id === 'demo_fin_rep1');
    const glv8 = d.glVouchers.find(x => x.id === 'demo_glv_8');
    const glPer = d.glPeriods[0];
    assert.ok(rep1 && rep2 && finRep1 && glv8 && glPer, todayStr);
    assert.equal(rep1.date, finRep1.date, `${todayStr}: rep1 vs finRep1`);
    assert.equal(finRep1.date, glv8.date, `${todayStr}: finRep1 vs glv8`);
    assert.equal(glv8.date, glv8.originalDate, `${todayStr}: glv8 date vs originalDate`);
    assert.ok(glv8.date >= glPer.start && glv8.date <= glPer.end, `${todayStr}: glv8 ${glv8.date} outside ${glPer.start}..${glPer.end}`);
    assert.ok(rep1.date <= rep2.date && rep2.date <= todayStr, `${todayStr}: repair chronology ${rep1.date} <= ${rep2.date} <= ${todayStr}`);
    // Wheat unit & stock invariants hold on every date
    const p7 = d.products.find(x => x.id === 'demo_p7');
    assert.equal(p7.unit, '斤', todayStr);
    assert.equal(p7.stock, 1600, todayStr);
    // Every GL voucher balances debit === credit
    for (const v of d.glVouchers) {
      const dr = v.lines.reduce((s, l) => s + (l.debitCents || 0), 0);
      const cr = v.lines.reduce((s, l) => s + (l.creditCents || 0), 0);
      assert.equal(dr, cr, `${todayStr}: voucher ${v.id} unbalanced ${dr} != ${cr}`);
    }
    // Bank & cash finance balances equal GL 1002 & 1001 net balances
    const bankOp = d.accounts.find(a => a.id === 'demo_acct_bank').opening;
    const cashOp = d.accounts.find(a => a.id === 'demo_acct_cash').opening;
    const finBal = (acctId, opening) => {
      let b = opening;
      for (const f of d.finance) if (f.account === acctId) b += f.type === 'income' ? f.amount : -f.amount;
      for (const x of d.acctTransfers) { if (x.from === acctId) b -= x.amount; if (x.to === acctId) b += x.amount; }
      return Math.round(b * 100);
    };
    const glBal = (code) => {
      const ob = d.glBooks[0]?.openingBalances?.[code] || {};
      return (ob.debitCents || 0) - (ob.creditCents || 0) + d.glVouchers.flatMap(v => v.lines).filter(l => l.subjectCode === code).reduce((s, l) => s + (l.debitCents || 0) - (l.creditCents || 0), 0);
    };
    assert.equal(finBal('demo_acct_bank', bankOp), glBal('1002'), `${todayStr}: bank vs GL 1002`);
    assert.equal(finBal('demo_acct_cash', cashOp), glBal('1001'), `${todayStr}: cash vs GL 1001`);
    // Sub-ledger vs GL opening cutoff invariants across month-end, month-start, mid-month & leap day
    const book = d.glBooks[0];
    const layerValCents = Math.round(d.costLayers.reduce((s, cl) => s + cl.qty * cl.unit, 0) * 100);
    const prodAvgValCents = Math.round(d.products.reduce((s, p) => s + p.stock * p.cost, 0) * 100);
    assert.equal(layerValCents, 2071900, `${todayStr}: costLayers === 20719`);
    assert.equal(prodAvgValCents, 2071900, `${todayStr}: product AVG stock value === 20719`);
    assert.equal(glBal('1405'), 2071900, `${todayStr}: GL 1405 === 20719`);
    assert.equal(glBal('1122'), 287600, `${todayStr}: GL 1122 === 2876 (accrual-basis AR only)`);
    assert.equal(glBal('1601'), 3600000, `${todayStr}: GL 1601 === 36000`);
    assert.equal(glBal('1602'), -300000, `${todayStr}: GL 1602 === -3000`);
    assert.equal(glBal('2202'), -430000, `${todayStr}: GL 2202 === -4300`);
    assert.equal(d.fixedAssets[0].buyDate, book.startDate, `${todayStr}: demo_fa_1 buyDate keeps monthStart (audit-v216 compat)`);
    assert.equal(d.fixedAssets[0].netValue, 33000, `${todayStr}: demo_fa_1 netValue === 33000`);
    assert.equal(glBal('1221'), 200000, `${todayStr}: GL 1221 === 2000`);
    assert.equal(glBal('2203'), 0, `${todayStr}: GL 2203 === 0`);
    assert.equal(glBal('1123'), 0, `${todayStr}: GL 1123 === 0`);
    assert.equal(glBal('2241'), 0, `${todayStr}: GL 2241 === 0`);
    for (const v of d.glVouchers) {
      assert.ok(v.date >= glPer.start && v.date <= glPer.end, `${todayStr}: voucher ${v.id} ${v.date} inside ${glPer.start}..${glPer.end}`);
    }
    for (const sd of d.stockDocs) {
      assert.ok(sd.date < book.startDate, `${todayStr}: pre-opening stockDoc ${sd.id} (${sd.date}) must be < ${book.startDate}`);
    }
    for (const g of d.grainDocs) {
      assert.ok(g.date < book.startDate, `${todayStr}: pre-opening grainDoc ${g.id} (${g.date}) must be < ${book.startDate}`);
    }
  }
});
