import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.js');
const HTML = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');

function todayStr() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function addDays(dateStr, delta) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-open-wo-'));
  const port = 48100 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      TZ: 'Asia/Shanghai',
      XERP_NO_DEMO: '1',
      XERP_ADMIN_PASSWORD: 'TestPassword123!',
      XERP_STATS_URL: '',
      XERP_FEEDBACK_URL: '',
      XERP_CLOUD_URL: '',
    },
  });
  let stderr = '';
  child.stderr.on('data', d => stderr += d);
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(r => child.once('exit', r));
    }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) { ready = true; break; } } catch {}
    if (child.exitCode !== null) break;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(ready, 'server booted: ' + stderr);
  async function req(method, urlPath, body, token = '') {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = 'Bearer ' + token;
    const r = await fetch(base + urlPath, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = { raw: text }; }
    return { status: r.status, body: json, headers: r.headers, text };
  }
  async function ok(method, urlPath, body, token) {
    const r = await req(method, urlPath, body, token);
    assert.equal(r.status, 200, `${method} ${urlPath} failed (${r.status}): ${JSON.stringify(r.body)}`);
    return r.body;
  }
  const login = await ok('POST', '/api/login', { username: 'admin', password: 'TestPassword123!' });
  const token = login.token;
  await ok('PUT', '/api/settings', {
    company: '期初核销合成账套',
    modules: ['dashboard', 'inventory', 'products', 'purchase', 'sales', 'parties', 'finance', 'reports'],
    orderApprove: { sales: false, purchase: false },
  }, token);
  const data = async (tk = token) => (await ok('GET', '/api/data', undefined, tk)).data;
  const idem = () => 'ow-' + Math.random().toString(36).slice(2, 12) + '-' + Date.now().toString(36);
  const setupBook = async (openingBalances = {}, periodRanges = null, startDate = '2026-10-01') => {
    const book = await ok('POST', '/api/accounting/books', {
      code: 'B' + Math.random().toString(36).slice(2, 6).toUpperCase(),
      name: '合成核算账簿',
      standard: 'small',
      currency: 'CNY',
      startDate,
      independentReview: false,
      idempotencyKey: idem(),
    }, token);
    const periods = [];
    const ranges = periodRanges || [['2026-10-01', todayStr().slice(0, 4) > '2026' ? `${todayStr().slice(0, 4)}-12-31` : '2026-12-31']];
    for (const [start, end] of ranges) {
      periods.push(await ok('POST', `/api/accounting/books/${book.id}/periods`, { start, end, idempotencyKey: idem() }, token));
    }
    if (Object.keys(openingBalances).length) {
      const items = Object.entries(openingBalances).map(([subjectCode, v]) => ({
        subjectCode,
        debitCents: v.debitCents || 0,
        creditCents: v.creditCents || 0,
      }));
      await ok('PUT', `/api/accounting/books/${book.id}/opening-balances`, { items, idempotencyKey: idem() }, token);
    }
    return { book, periods };
  };
  const postAllGl = async (bookId) => {
    const gen = await ok('POST', `/api/accounting/books/${bookId}/generate`, { idempotencyKey: idem() }, token);
    const vs = await ok('GET', `/api/accounting/books/${bookId}/vouchers`, undefined, token);
    for (const v of vs) {
      if (v.status === 'draft') {
        const a = await ok('POST', `/api/accounting/vouchers/${v.id}/actions/approve`, { version: v.version, idempotencyKey: idem() }, token);
        await ok('POST', `/api/accounting/vouchers/${v.id}/actions/post`, { version: a.version, idempotencyKey: idem() }, token);
      } else if (v.status === 'approved') {
        await ok('POST', `/api/accounting/vouchers/${v.id}/actions/post`, { version: v.version, idempotencyKey: idem() }, token);
      }
    }
    const rep = await ok('GET', `/api/accounting/books/${bookId}/report`, undefined, token);
    return { gen, rep, vouchers: await ok('GET', `/api/accounting/books/${bookId}/vouchers`, undefined, token) };
  };
  const bal = (rep, code) => rep.rows.find(x => x.subjectCode === code)?.balanceCents || 0;
  return { base, token, dir, req, ok, data, setupBook, postAllGl, bal, idem };
}

function makeClientCalc(db) {
  const start = HTML.indexOf('const ppAllocs = p =>');
  const end = HTML.indexOf('// 粮食单据按显式关联档案');
  assert.ok(start > 0 && end > start, 'found ppAllocs block');
  const partyDueMatch = HTML.match(/const partyDue = \(kind, pid\) => \{[^\n]+\};/);
  assert.ok(partyDueMatch, 'found partyDue');
  const ctx = vm.createContext({
    db,
    ORD: {
      sales: { db: 'sales', party: 'customers', partyKey: 'customerId', paidKey: 'received' },
      purchase: { db: 'purchases', party: 'suppliers', partyKey: 'supplierId', paidKey: 'paid' },
    },
    sum: (arr, fn) => arr.reduce((s, x) => s + (Number(fn(x)) || 0), 0),
    byId: (arr, id) => (arr || []).find(x => x.id === id) || null,
    salesCurrency: () => db.settings?.currency?.sales || 'CNY',
    unpaidOf: (kind, o) => {
      const tot = o.items ? o.items.reduce((s, i) => s + (+i.qty || 0) * (+i.price || 0), 0) : (+o.total || 0);
      return +(Math.max(0, tot - (+o[kind === 'sales' ? 'received' : 'paid'] || 0))).toFixed(2);
    },
    retUnpaid: () => 0,
    grainPartyDue: () => 0,
    grainStatement: () => ({ rows: [], open: 0, close: 0 }),
    repairPartyDue: () => 0,
  });
  vm.runInContext(HTML.slice(start, end) + '\n' + partyDueMatch[0] + '\nglobalThis.__exp = { partyDue, partyOpeningApplied, partyOpeningWritableRemaining, partyOpeningNetBalance, partyOpeningCurrencyInfo, ppRemaining };', ctx);
  return {
    partyDue: (k, id) => ctx.__exp.partyDue(k, id),
    openingApplied: (k, id) => ctx.__exp.partyOpeningApplied(k, id),
    openingWritableRemaining: (k, id) => ctx.__exp.partyOpeningWritableRemaining(k, id),
    openingNetBalance: (k, id) => ctx.__exp.partyOpeningNetBalance(k, id),
    openingCurrencyInfo: (k, p) => ctx.__exp.partyOpeningCurrencyInfo(k, p),
    ppRemaining: p => ctx.__exp.ppRemaining(p),
  };
}

test('1 & 2. Customer opening AR 1000: partial 400 + 600 write-off, excess strict reject vs opt-in split, GL 1122/2203 clear', async t => {
  const h = await startServer(t);
  const { book } = await h.setupBook({
    '1122': { debitCents: 100000 },
    '4001': { creditCents: 100000 },
  });
  const cust = await h.ok('POST', '/api/customers', { name: '期初客户甲', contact: '张', phone: '13800000001', openingBalance: 1000 }, h.token);
  assert.equal(cust.openingCurrency, 'CNY');

  // Step A: partial 400 write-off to opening
  const dt = todayStr();
  const r1 = await h.ok('POST', '/api/party-payments', {
    partyType: 'customer', partyId: cust.id, targetType: 'opening', amount: 400, date: dt, note: '首批期初回款',
  }, h.token);
  assert.equal(r1.openingApplied, 400);
  assert.equal(r1.openingRemaining, 600);
  assert.equal(r1.excessAdvance, 0);
  assert.equal(r1.glWarnings.length, 0);

  let d = await h.data();
  let calc = makeClientCalc(d);
  assert.equal(calc.openingApplied('sales', cust.id), 400);
  assert.equal(calc.openingWritableRemaining('sales', cust.id), 600);
  assert.equal(calc.partyDue('sales', cust.id), 600);
  assert.equal(d.finance.length, 1, 'only 1 cashflow record');
  assert.equal(d.customers.find(x => x.id === cust.id).openingBalance, 1000, 'original openingBalance preserved');

  // Step B: excess 800 against remaining 600 -> default STRICT REJECT
  const bad = await h.req('POST', '/api/party-payments', {
    partyType: 'customer', partyId: cust.id, targetType: 'opening', amount: 800, date: dt,
  }, h.token);
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /600\.00/);
  assert.match(bad.body.error, /预收款/);

  // Step C: excess 800 with explicit allowExcessAsAdvance=true -> splits 600 opening + 200 unapplied advance
  const r2 = await h.ok('POST', '/api/party-payments', {
    partyType: 'customer', partyId: cust.id, targetType: 'opening', amount: 800, date: dt, allowExcessAsAdvance: true,
  }, h.token);
  assert.equal(r2.openingApplied, 600);
  assert.equal(r2.openingRemaining, 0);
  assert.equal(r2.excessAdvance, 200);

  d = await h.data();
  calc = makeClientCalc(d);
  assert.equal(calc.openingApplied('sales', cust.id), 1000);
  assert.equal(calc.openingWritableRemaining('sales', cust.id), 0);
  assert.equal(calc.partyDue('sales', cust.id), -200);
  assert.equal(d.finance.length, 2, 'only 2 cashflow records total (no duplicate)');

  // Verify subsequent order 500 can ONLY apply remaining 200 advance
  const prod = await h.ok('POST', '/api/products', { sku: 'OW-1', name: '测试件', unit: '件', price: 500, cost: 100 }, h.token);
  const so = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: dt, items: [{ productId: prod.id, qty: 1, price: 500 }] }, h.token);
  const overApply = await h.req('POST', `/api/party-payments/${r2.id}/apply`, { orderId: so.id, amount: 300, date: dt }, h.token);
  assert.equal(overApply.status, 400);
  await h.ok('POST', `/api/party-payments/${r2.id}/apply`, { orderId: so.id, amount: 200, date: dt }, h.token);

  // Verify GL balances: 1122 = 500(wait, not shipped) -> opening 1000 - 1000 = 0; 2203 = 200 - 200 = 0
  const { rep } = await h.postAllGl(book.id);
  assert.equal(h.bal(rep, '1122'), -20000, 'opening 1000 cleared minus 200 unshipped order receipt = -200.00');
  assert.equal(h.bal(rep, '2203'), 0, 'preReceipt completely cleared');
  assert.equal(rep.trialBalanceCents, 0, 'trial balance exact zero');
});

test('3. Supplier opening AP 1000 symmetry (400 + 600), NON_OP_EXP safe, GL 2202/1123 clear to 0', async t => {
  const h = await startServer(t);
  const { book } = await h.setupBook({
    '1002': { debitCents: 200000 },
    '2202': { creditCents: 100000 },
    '4001': { creditCents: 100000 },
  });
  const sup = await h.ok('POST', '/api/suppliers', { name: '期初供应商乙', contact: '李', phone: '13900000002', openingBalance: 1000 }, h.token);
  assert.equal(sup.openingCurrency, 'CNY');
  const dt = todayStr();
  await h.ok('POST', '/api/party-payments', { partyType: 'supplier', partyId: sup.id, targetType: 'opening', amount: 400, date: dt }, h.token);
  await h.ok('POST', '/api/party-payments', { partyType: 'supplier', partyId: sup.id, targetType: 'opening', amount: 600, date: dt }, h.token);
  const d = await h.data();
  const calc = makeClientCalc(d);
  assert.equal(calc.openingApplied('purchase', sup.id), 1000);
  assert.equal(calc.openingWritableRemaining('purchase', sup.id), 0);
  assert.equal(calc.partyDue('purchase', sup.id), 0);
  assert.ok(d.finance.every(f => f.category === '采购付款'), 'category stays 采购付款 so NON_OP_EXP excludes from operating expense');
  const { rep } = await h.postAllGl(book.id);
  assert.equal(h.bal(rep, '2202'), 0, 'AP cleared to 0');
  assert.equal(h.bal(rep, '1123'), 0, 'prepay cleared to 0');
  assert.equal(rep.trialBalanceCents, 0);
});

test('4. Historical unapplied payments stay unmigrated; manual apply conserves net due & statement balance', async t => {
  const h = await startServer(t);
  const { book } = await h.setupBook({
    '1122': { debitCents: 100000 },
    '4001': { creditCents: 100000 },
  });
  const cust = await h.ok('POST', '/api/customers', { name: '历史预收客户', contact: '王', phone: '13800000003', openingBalance: 1000 }, h.token);
  const dt = addDays(todayStr(), -5);
  const old1 = await h.ok('POST', '/api/party-payments', { partyType: 'customer', partyId: cust.id, amount: 400, date: dt }, h.token);
  const old2 = await h.ok('POST', '/api/party-payments', { partyType: 'customer', partyId: cust.id, amount: 600, date: dt }, h.token);

  // Confirm historical payments are NOT auto-migrated or reclassified
  let d = await h.data();
  assert.equal(d.partyPayments.find(p => p.id === old1.id).appliedOrders, undefined);
  assert.equal(d.finance.find(f => f.id === old1.financeId).category, '客户预收款');
  let calc = makeClientCalc(d);
  assert.equal(calc.partyDue('sales', cust.id), 0);

  // Before manual apply, GL has 1122 = +1000, 2203 = -1000 (both sides overstated!)
  let gl1 = await h.postAllGl(book.id);
  assert.equal(h.bal(gl1.rep, '1122'), 100000);
  assert.equal(h.bal(gl1.rep, '2203'), -100000);

  // Now manually apply both to opening
  await h.ok('POST', `/api/party-payments/${old1.id}/apply`, { targetType: 'opening', amount: 400, date: todayStr() }, h.token);
  await h.ok('POST', `/api/party-payments/${old2.id}/apply`, { targetType: 'opening', amount: 600, date: todayStr() }, h.token);

  d = await h.data();
  calc = makeClientCalc(d);
  assert.equal(calc.partyDue('sales', cust.id), 0, 'ZERO double-subtraction after manual apply');
  assert.equal(calc.openingWritableRemaining('sales', cust.id), 0);
  assert.equal(d.finance.length, 2, 'NO new cashflow created');

  // After manual apply, GL 1122 & 2203 both clear to 0!
  let gl2 = await h.postAllGl(book.id);
  assert.equal(h.bal(gl2.rep, '1122'), 0);
  assert.equal(h.bal(gl2.rep, '2203'), 0);
});

test('5. Opening + existing order mixed batch allocation & explicit split', async t => {
  const h = await startServer(t);
  const cust = await h.ok('POST', '/api/customers', { name: '混合核销客户', contact: '赵', phone: '13800000005', openingBalance: 1000 }, h.token);
  const prod = await h.ok('POST', '/api/products', { sku: 'MX-1', name: '混销商品', unit: '件', price: 800, cost: 200 }, h.token);
  const dt = todayStr();
  const so = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: dt, items: [{ productId: prod.id, qty: 1, price: 800 }] }, h.token);

  const batch = await h.ok('POST', '/api/party-payments/batch', {
    partyType: 'customer', partyId: cust.id, date: dt, amount: 1200,
    includeOpening: true, openingAmount: 1000,
    orderIds: [so.id], allocations: [{ orderId: so.id, amount: 200 }],
  }, h.token);
  assert.equal(batch.appliedOrders.length, 2);

  const d = await h.data();
  const calc = makeClientCalc(d);
  assert.equal(calc.openingWritableRemaining('sales', cust.id), 0);
  assert.equal(d.sales.find(x => x.id === so.id).received, 200);
  assert.equal(calc.partyDue('sales', cust.id), 600);
  assert.equal(d.finance.length, 1);
});

test('6 & 7. Two distinct alloc dates, cross-period closed Period 1 immutability, Period 2 non-cash adjustment & unapply', async t => {
  const h = await startServer(t);
  // Period 1: 2026-10-01 ~ 2026-10-31; Period 2: 2026-11-01 ~ 2026-12-31
  const { book, periods } = await h.setupBook(
    { '1122': { debitCents: 100000 }, '4001': { creditCents: 100000 } },
    [['2026-10-01', '2026-10-31'], ['2026-11-01', '2026-12-31']],
    '2026-10-01'
  );
  const cust = await h.ok('POST', '/api/customers', { name: '跨期核销客户', contact: '孙', phone: '13800000007', openingBalance: 1000 }, h.token);

  // Receive 1000 unapplied in Period 1 (2026-10-15)
  const p1Pay = await h.ok('POST', '/api/party-payments', { partyType: 'customer', partyId: cust.id, amount: 1000, date: '2026-10-15' }, h.token);
  await h.postAllGl(book.id);

  // Close Period 1!
  await h.ok('POST', `/api/accounting/periods/${periods[0].id}/close`, { version: periods[0].version, idempotencyKey: h.idem() }, h.token);
  const p1ReportBefore = await h.ok('GET', `/api/accounting/books/${book.id}/report?from=2026-10-01&to=2026-10-31`, undefined, h.token);
  assert.equal(h.bal(p1ReportBefore, '1122'), 100000);
  assert.equal(h.bal(p1ReportBefore, '2203'), -100000);

  // Attempting to create/apply/delete in closed Period 1 MUST fail 409
  assert.equal((await h.req('POST', '/api/party-payments', { partyType: 'customer', partyId: cust.id, targetType: 'opening', amount: 100, date: '2026-10-20' }, h.token)).status, 409);
  assert.equal((await h.req('POST', `/api/party-payments/${p1Pay.id}/apply`, { targetType: 'opening', amount: 400, date: '2026-10-20' }, h.token)).status, 409);
  assert.equal((await h.req('DELETE', `/api/party-payments/${p1Pay.id}`, undefined, h.token)).status, 409);

  // Alloc #1 in open Period 2: 400 on 2026-12-05 -> original Period 1 finance MUST stay untouched!
  const a1 = await h.ok('POST', `/api/party-payments/${p1Pay.id}/apply`, { targetType: 'opening', amount: 400, date: '2026-12-05' }, h.token);
  assert.equal(a1.originalFinancePreserved, true);
  let d = await h.data();
  const finOrig = d.finance.find(f => f.id === p1Pay.financeId);
  assert.equal(finOrig.category, '客户预收款', 'Period 1 finance category NOT mutated');
  assert.equal(finOrig.ref, '', 'Period 1 finance ref NOT mutated');
  const g1 = await h.postAllGl(book.id);
  assert.equal(h.bal(g1.rep, '1122'), 60000);
  assert.equal(h.bal(g1.rep, '2203'), -60000);
  assert.ok(g1.vouchers.some(v => v.sourceKey.startsWith(`partyPayments:${p1Pay.id}`) && v.date === '2026-12-05'), 'JV1 posted on 2026-12-05');

  // Alloc #2 in open Period 2: 600 on 2026-12-20
  const a2 = await h.ok('POST', `/api/party-payments/${p1Pay.id}/apply`, { targetType: 'opening', amount: 600, date: '2026-12-20' }, h.token);
  assert.equal(a2.originalFinancePreserved, true);
  const g2 = await h.postAllGl(book.id);
  assert.equal(h.bal(g2.rep, '1122'), 0);
  assert.equal(h.bal(g2.rep, '2203'), 0);
  assert.ok(g2.vouchers.some(v => v.sourceKey.startsWith(`partyPayments:${p1Pay.id}`) && v.date === '2026-12-20'), 'JV2 posted on 2026-12-20');

  // Verify Period 1 report is 100% UNCHANGED!
  const p1ReportAfter = await h.ok('GET', `/api/accounting/books/${book.id}/report?from=2026-10-01&to=2026-10-31`, undefined, h.token);
  assert.deepEqual(p1ReportAfter.rows, p1ReportBefore.rows, 'Period 1 historical report untouched');

  // Unapply alloc #2 (600) on 2026-12-25 (cannot unapply into closed Period 1)
  assert.equal((await h.req('POST', `/api/party-payments/${p1Pay.id}/unapply`, { index: 1, date: '2026-10-25' }, h.token)).status, 409);
  const alloc2Id = a2.appliedOrders[1].id;
  const un = await h.ok('POST', `/api/party-payments/${p1Pay.id}/unapply`, { allocId: alloc2Id, date: '2026-12-25', reason: '误核销回调' }, h.token);
  assert.equal(un.unappliedAmount, 600);
  assert.equal(un.remaining, 600);
  assert.equal(un.openingRemaining, 600);
  assert.equal(un.originalFinancePreserved, true);
  assert.equal(un.unapplyHistory.length, 1);

  d = await h.data();
  const calc = makeClientCalc(d);
  assert.equal(calc.partyDue('sales', cust.id), 0, 'net partyDue conserved across unapply');
  assert.equal(d.finance.find(f => f.id === p1Pay.financeId).amount, 1000, 'original cashflow untouched');
  const g3 = await h.postAllGl(book.id);
  assert.equal(h.bal(g3.rep, '1122'), 60000);
  assert.equal(h.bal(g3.rep, '2203'), -60000);
  assert.ok(g3.vouchers.some(v => v.sourceKey.startsWith(`partyPayments:${p1Pay.id}`) && v.date === '2026-12-25'), 'reversal JV posted on 2026-12-25');
});

test('8. Negative opening balance (-300) preserved verbatim in net due & credit exposure, not writable', async t => {
  const h = await startServer(t);
  const cust = await h.ok('POST', '/api/customers', { name: '负期初客户', contact: '周', phone: '13800000008', openingBalance: -300, creditLimit: 500 }, h.token);
  assert.equal(cust.openingBalance, -300);
  assert.equal(cust.openingCurrency, 'CNY');

  const d = await h.data();
  const calc = makeClientCalc(d);
  assert.equal(calc.openingNetBalance('sales', cust.id), -300);
  assert.equal(calc.openingWritableRemaining('sales', cust.id), 0);
  assert.equal(calc.partyDue('sales', cust.id), -300);

  // Attempting to write off negative opening fails 400
  const bad = await h.req('POST', '/api/party-payments', { partyType: 'customer', partyId: cust.id, targetType: 'opening', amount: 100, date: todayStr() }, h.token);
  assert.equal(bad.status, 400);

  // Credit exposure uses -300: order of 700 -> net exposure 400 <= 500 limit -> allowed!
  const prod = await h.ok('POST', '/api/products', { sku: 'NEG-1', name: '负期初件', unit: '件', price: 700, cost: 100 }, h.token);
  const soOk = await h.req('POST', '/api/orders/sales', { partyId: cust.id, date: todayStr(), items: [{ productId: prod.id, qty: 1, price: 700 }] }, h.token);
  assert.equal(soOk.status, 200, JSON.stringify(soOk.body));
});

test('9. Stable openingCurrency snapshot & two-currency switching (no silent reinterpretation, legacy ambiguous guard)', async t => {
  const h = await startServer(t);
  // Customer A created in CNY mode with explicit snapshot
  const cCny = await h.ok('POST', '/api/customers', { name: '人民币期初客户', contact: 'A', phone: '13800000091', openingBalance: 1000 }, h.token);
  assert.equal(cCny.openingCurrency, 'CNY');
  // Legacy customer simulating unlabeled openingBalance from older DB (remove openingCurrency via import/meta trick? create with 0 then check via PUT with explicit empty + FX switch)
  const cUsd = await h.ok('POST', '/api/customers', { name: '美元期初客户', contact: 'B', phone: '13800000092', openingBalance: 500, openingCurrency: 'USD' }, h.token);
  assert.equal(cUsd.openingCurrency, 'USD');

  // Enable USD FX (rate 1 CNY = 0.14 USD)
  await h.ok('PUT', '/api/settings', { currency: { purchase: 'CNY', sales: 'USD', rate: 0.14 } }, h.token);

  // CNY customer MUST remain CNY even after global FX switched to USD!
  const d = await h.data();
  assert.equal(d.customers.find(x => x.id === cCny.id).openingCurrency, 'CNY');
  const crossFail = await h.req('POST', '/api/party-payments', { partyType: 'customer', partyId: cCny.id, targetType: 'opening', currency: 'USD', amount: 100, date: todayStr() }, h.token);
  assert.equal(crossFail.status, 409, 'cross-currency write-off blocked');
  const cnyOk = await h.ok('POST', '/api/party-payments', { partyType: 'customer', partyId: cCny.id, targetType: 'opening', currency: 'CNY', amount: 1000, date: todayStr() }, h.token);
  assert.equal(cnyOk.openingRemaining, 0);

  // Disabling FX is blocked by unsettled USD opening 500!
  const disFail = await h.req('PUT', '/api/settings', { currency: null }, h.token);
  assert.equal(disFail.status, 409);
  assert.match(disFail.body.error, /期初应收/);
  // Writing off USD opening 500 clears fxUnsettled
  await h.ok('POST', '/api/party-payments', { partyType: 'customer', partyId: cUsd.id, targetType: 'opening', currency: 'USD', amount: 500, date: todayStr() }, h.token);
  await h.ok('PUT', '/api/settings', { currency: null }, h.token);
});

test('10 & 11. GL missing opening balance fails explicitly without auto-fabricating; openingBalance edit guard', async t => {
  const h = await startServer(t);
  const { book } = await h.setupBook({}); // ZERO GL opening balances!
  const cust = await h.ok('POST', '/api/customers', { name: '无总账期初客户', contact: 'M', phone: '13800000101', openingBalance: 1000 }, h.token);
  const r = await h.ok('POST', '/api/party-payments', { partyType: 'customer', partyId: cust.id, targetType: 'opening', amount: 400, date: todayStr() }, h.token);
  assert.ok(r.glWarnings.length >= 1, 'business API returns non-blocking glWarnings');
  assert.match(r.glWarnings[0], /尚未录入/);

  const gen = await h.ok('POST', `/api/accounting/books/${book.id}/generate`, { idempotencyKey: h.idem() }, h.token);
  assert.ok(gen.errors.some(e => /未录入应收账款/.test(e.message)), JSON.stringify(gen.errors));
  const bookAfter = (await h.ok('GET', '/api/accounting/books', undefined, h.token)).find(b => b.id === book.id);
  assert.deepEqual(bookAfter.openingBalances || {}, {}, 'GL opening balances NOT auto-populated');

  // Edit guard: cannot lower openingBalance below applied 400
  const shrinkBad = await h.req('PUT', `/api/customers/${cust.id}`, { ...cust, openingBalance: 300 }, h.token);
  assert.equal(shrinkBad.status, 409);
  const growOk = await h.ok('PUT', `/api/customers/${cust.id}`, { ...cust, openingBalance: 1200 }, h.token);
  assert.equal(growOk.openingBalance, 1200);
});

test('12. Legacy ambiguous opening currency after FX history cannot be guessed until explicitly saved; backup preserves data', async t => {
  const h = await startServer(t);
  const cust = await h.ok('POST', '/api/customers', { name: '旧账无币种客户', contact: 'L', phone: '13800000121', openingBalance: 0 }, h.token);
  await h.ok('PUT', '/api/settings', { currency: { purchase: 'CNY', sales: 'USD', rate: 0.14 } }, h.token);
  await h.ok('PUT', '/api/settings', { currency: null }, h.token);
  const legacySaved = await h.ok('PUT', `/api/customers/${cust.id}`, { ...cust, openingBalance: 500, openingCurrency: '' }, h.token);
  assert.equal(legacySaved.openingCurrency, 'CNY', 'newly set non-zero openingBalance gets explicit CNY snapshot');

  // Test TRUE legacy unlabeled customer restored from an older backup while FX history exists
  const bakBefore = await h.ok('GET', '/api/backup', undefined, h.token);
  const legacyId = 'legacy-cust-001';
  bakBefore.data.customers.push({ id: legacyId, name: '真旧版无币种客户', contact: 'O', phone: '13800000122', openingBalance: 1000, createdAt: todayStr() });
  await h.ok('POST', '/api/restore', bakBefore, h.token);
  // Attempting opening write-off on unlabeled legacy customer while FX history exists MUST fail 409 (never guess!)
  const ambigRes = await h.req('POST', '/api/party-payments', { partyType: 'customer', partyId: legacyId, targetType: 'opening', amount: 400, date: todayStr() }, h.token);
  assert.equal(ambigRes.status, 409, 'ambiguous legacy openingCurrency blocked');
  assert.match(ambigRes.body.error, /期初币种/);
  // Once user explicitly confirms openingCurrency='CNY', write-off succeeds!
  const confirmed = await h.ok('PUT', `/api/customers/${legacyId}`, { name: '真旧版无币种客户', contact: 'O', phone: '13800000122', openingBalance: 1000, openingCurrency: 'CNY' }, h.token);
  assert.equal(confirmed.openingCurrency, 'CNY');
  await h.ok('POST', '/api/party-payments', { partyType: 'customer', partyId: legacyId, targetType: 'opening', amount: 400, date: todayStr() }, h.token);

  // Backup/restore preserves opening write-off & unapply history cleanly
  const r = await h.ok('POST', '/api/party-payments', { partyType: 'customer', partyId: cust.id, targetType: 'opening', amount: 200, date: todayStr() }, h.token);
  await h.ok('POST', `/api/party-payments/${r.id}/unapply`, { allocId: r.appliedOrders[0].id, date: todayStr(), reason: '备份测试' }, h.token);
  const bak = await h.ok('GET', '/api/backup', undefined, h.token);
  assert.ok(bak.data.partyPayments.find(p => p.id === r.id).unapplyHistory.length === 1);
  assert.equal(bak.data.customers.find(c => c.id === cust.id).openingCurrency, 'CNY');
});

test('13. Client statementData VM: positive opening (1000 - 400 - 600 = 0, zero double-subtraction) & negative opening (-300)', () => {
  const fnStart = HTML.indexOf('function statementData(');
  const fnEnd = HTML.indexOf('function buildFilteredStatement(');
  assert.ok(fnStart > 0 && fnEnd > fnStart, 'found statementData');
  const helperStart = HTML.indexOf('const ppAllocs = p =>');
  const helperEnd = HTML.indexOf('// 粮食单据按显式关联档案');
  const runStmt = (db, name, from, to) => {
    const ctx = vm.createContext({
      db,
      ORD: {
        sales: { db: 'sales', party: 'customers', partyKey: 'customerId', paidKey: 'received', doc: '销售单', payWord: '收款' },
        purchase: { db: 'purchases', party: 'suppliers', partyKey: 'supplierId', paidKey: 'paid', doc: '采购单', payWord: '付款' },
        salesReturn: { db: 'salesReturns', party: 'customers', partyKey: 'customerId', paidKey: 'refunded', doc: '销售退货' },
        purchaseReturn: { db: 'purchaseReturns', party: 'suppliers', partyKey: 'supplierId', paidKey: 'refunded', doc: '采购退货' },
      },
      can: () => true,
      sum: (arr, fn) => arr.reduce((s, x) => s + (Number(fn(x)) || 0), 0),
      byId: (arr, id) => (arr || []).find(x => x.id === id) || null,
      currencyFor: () => 'CNY',
      salesCurrency: () => 'CNY',
      convertCurrency: amt => amt,
      orderTotal: () => 0,
      unpaidOf: () => 0,
      acctName: () => '银行存款',
      _isRetPosted: () => true,
      _payMeta: () => null,
      _invMeta: () => null,
      _matchPay: () => true,
      statementIdentity: () => null,
      grainPartyDue: () => 0,
    grainStatement: () => ({ rows: [], open: 0, close: 0 }),
      repairPartyDue: () => 0,
      retUnpaid: () => 0,
    });
    vm.runInContext(HTML.slice(helperStart, helperEnd) + '\n' + HTML.slice(fnStart, fnEnd), ctx);
    return ctx.statementData(name, from, to, 'sale', 'order', 'all');
  };

  // Positive opening 1000 with two opening write-offs 400 + 600
  const dbPos = {
    settings: {},
    customers: [{ id: 'c1', name: '对账客户', openingBalance: 1000, openingCurrency: 'CNY' }],
    suppliers: [], sales: [], purchases: [], salesReturns: [], purchaseReturns: [],
    stockDocs: [], repairOrders: [], finance: [],
    partyPayments: [
      { id: 'p1', partyType: 'customer', partyId: 'c1', amount: 400, currency: 'CNY', date: '2026-12-05', account: 'bank', appliedOrders: [{ id: 'a1', targetType: 'opening', no: '期初应收', amount: 400, date: '2026-12-05' }] },
      { id: 'p2', partyType: 'customer', partyId: 'c1', amount: 600, currency: 'CNY', date: '2026-12-20', account: 'bank', appliedOrders: [{ id: 'a2', targetType: 'opening', no: '期初应收', amount: 600, date: '2026-12-20' }] },
    ],
  };
  const sPos = runStmt(dbPos, '对账客户', '2026-12-01', '2026-12-31');
  assert.equal(sPos.acc.length, 1);
  assert.equal(sPos.acc[0].open, 1000);
  assert.equal(sPos.acc[0].close, 0, 'closing balance must be 0 (NO double-subtraction!)');
  assert.equal(sPos.acc[0].openBal, 1000);
  assert.equal(sPos.acc[0].openApplied, 1000);
  assert.equal(sPos.acc[0].openRem, 0);
  assert.equal(sPos.acc[0].unapplied, 0);
  assert.ok(sPos.acc[0].ev.every(e => e.text.includes('期初应收核销')));

  // Negative opening -300
  const dbNeg = {
    settings: {},
    customers: [{ id: 'c2', name: '负期初对账', openingBalance: -300, openingCurrency: 'CNY' }],
    suppliers: [], sales: [], purchases: [], salesReturns: [], purchaseReturns: [],
    stockDocs: [], repairOrders: [], finance: [], partyPayments: [],
  };
  const sNeg = runStmt(dbNeg, '负期初对账', '2026-12-01', '2026-12-31');
  assert.equal(sNeg.acc[0].open, -300);
  assert.equal(sNeg.acc[0].close, -300);
  assert.equal(sNeg.acc[0].openBal, -300);
  assert.equal(sNeg.acc[0].openRem, 0);
});

test('14. P1-1 Per-event GL vouchers: batch generate after 2 months, out-of-order backfill, legacy posted non-duplication & idempotency', async t => {
  const h = await startServer(t);
  const { book, periods } = await h.setupBook(
    { '1122': { debitCents: 100000 }, '4001': { creditCents: 100000 } },
    [['2026-10-01', '2026-10-31'], ['2026-11-01', '2026-11-30'], ['2026-12-01', '2026-12-31']],
    '2026-10-01'
  );
  const cust = await h.ok('POST', '/api/customers', { name: '集中生成客户', contact: 'T', phone: '13800000141', openingBalance: 1000 }, h.token);

  // (a) Dot's exact repro: Oct 10 receive 1000, Nov 15 apply 400, Dec 15 apply 600, THEN single generate!
  const pp = await h.ok('POST', '/api/party-payments', { partyType: 'customer', partyId: cust.id, amount: 1000, date: '2026-10-10' }, h.token);
  await h.ok('POST', `/api/party-payments/${pp.id}/apply`, { targetType: 'opening', amount: 400, date: '2026-11-15' }, h.token);
  await h.ok('POST', `/api/party-payments/${pp.id}/apply`, { targetType: 'opening', amount: 600, date: '2026-12-15' }, h.token);

  const g = await h.postAllGl(book.id);
  const novVs = g.vouchers.filter(v => v.sourceKey.startsWith(`partyPayments:${pp.id}:evt:`) && v.date === '2026-11-15');
  const decVs = g.vouchers.filter(v => v.sourceKey.startsWith(`partyPayments:${pp.id}:evt:`) && v.date === '2026-12-15');
  assert.equal(novVs.length, 1, 'must generate separate Nov 15 voucher');
  assert.equal(decVs.length, 1, 'must generate separate Dec 15 voucher');

  const repNov = await h.ok('GET', `/api/accounting/books/${book.id}/report?from=2026-10-01&to=2026-11-30`, undefined, h.token);
  assert.equal(h.bal(repNov, '1122'), 60000, 'Nov 30 AR must be 600.00');
  assert.equal(h.bal(repNov, '2203'), -60000, 'Nov 30 PreReceipt must be -600.00');

  const repDec = await h.ok('GET', `/api/accounting/books/${book.id}/report?from=2026-10-01&to=2026-12-31`, undefined, h.token);
  assert.equal(h.bal(repDec, '1122'), 0, 'Dec 31 AR must be 0.00');
  assert.equal(h.bal(repDec, '2203'), 0, 'Dec 31 PreReceipt must be 0.00');

  // (b) Re-running generate must be strictly idempotent (created = 0)
  const gAgain = await h.ok('POST', `/api/accounting/books/${book.id}/generate`, { idempotencyKey: h.idem() }, h.token);
  assert.equal(gAgain.created, 0, 'idempotent rerun creates 0 vouchers');

  // (c) Staged close Nov, unapply Nov's 400 in Dec -> Nov stays 600/-600, Dec becomes 400/-400
  await h.ok('POST', `/api/accounting/periods/${periods[1].id}/close`, { version: periods[1].version, idempotencyKey: h.idem() }, h.token);
  const ppCur = (await h.data()).partyPayments.find(p => p.id === pp.id);
  const novAlloc = ppCur.appliedOrders.find(a => a.date === '2026-11-15');
  await h.ok('POST', `/api/party-payments/${pp.id}/unapply`, { allocId: novAlloc.id, date: '2026-12-20', reason: '跨月回调' }, h.token);
  await h.postAllGl(book.id);
  const repNovAfter = await h.ok('GET', `/api/accounting/books/${book.id}/report?from=2026-10-01&to=2026-11-30`, undefined, h.token);
  assert.equal(h.bal(repNovAfter, '1122'), 60000, 'closed Nov report untouched');
  const repDecAfter = await h.ok('GET', `/api/accounting/books/${book.id}/report?from=2026-10-01&to=2026-12-31`, undefined, h.token);
  assert.equal(h.bal(repDecAfter, '1122'), 40000, 'Dec reflects unapply of 400');
  assert.equal(h.bal(repDecAfter, '2203'), -40000);

  // (d) Out-of-order normal backfill on a second customer (Dec 15 first, then Nov 15 while both open)
  const h2 = await startServer(t);
  const b2 = await h2.setupBook(
    { '1122': { debitCents: 200000 }, '4001': { creditCents: 200000 } },
    [['2026-10-01', '2026-10-31'], ['2026-11-01', '2026-11-30'], ['2026-12-01', '2026-12-31']],
    '2026-10-01'
  );
  const c2 = await h2.ok('POST', '/api/customers', { name: '乱序补记客户', contact: 'T2', phone: '13800000142', openingBalance: 1000 }, h2.token);
  const pp2 = await h2.ok('POST', '/api/party-payments', { partyType: 'customer', partyId: c2.id, amount: 1000, date: '2026-10-10' }, h2.token);
  await h2.ok('POST', `/api/party-payments/${pp2.id}/apply`, { targetType: 'opening', amount: 600, date: '2026-12-15' }, h2.token);
  await h2.postAllGl(b2.book.id);
  await h2.ok('POST', `/api/party-payments/${pp2.id}/apply`, { targetType: 'opening', amount: 400, date: '2026-11-15' }, h2.token);
  await h2.postAllGl(b2.book.id);
  const r2Nov = await h2.ok('GET', `/api/accounting/books/${b2.book.id}/report?from=2026-10-01&to=2026-11-30`, undefined, h2.token);
  assert.equal(h2.bal(r2Nov, '1122'), 160000, 'backfilled Nov 15 voucher shows AR=1600 at Nov 30 (2000 - 400)');
  const r2Dec = await h2.ok('GET', `/api/accounting/books/${b2.book.id}/report?from=2026-10-01&to=2026-12-31`, undefined, h2.token);
  assert.equal(h2.bal(r2Dec, '1122'), 100000, 'Dec 31 AR=1000 (c2 cleared, c3 still open)');

  // (e) Legacy already-posted umbrella voucher (sourceKey = 'partyPayments:' + pp3.id) must NOT double-post!
  const c3 = await h2.ok('POST', '/api/customers', { name: '历史已记账客户', contact: 'T3', phone: '13800000143', openingBalance: 1000 }, h2.token);
  const pp3 = await h2.ok('POST', '/api/party-payments', { partyType: 'customer', partyId: c3.id, amount: 1000, date: '2026-10-10' }, h2.token);
  await h2.ok('POST', `/api/party-payments/${pp3.id}/apply`, { targetType: 'opening', amount: 400, date: '2026-11-15' }, h2.token);
  const bak3 = await h2.ok('GET', '/api/backup', undefined, h2.token);
  // Inject a legacy posted voucher covering the 400 Nov allocation under old umbrella sourceKey
  bak3.data.glVouchers.push({
    id: 'legacy-v-400', bookId: b2.book.id, periodId: b2.periods[1].id,
    date: '2026-11-15', originalDate: '2026-11-15', no: 'JV-LEG-400', kind: 'business',
    sourceKey: `partyPayments:${pp3.id}`, sourceEventId: 'leg-ev', ruleVersion: 1,
    currency: 'CNY', summary: 'legacy 400', status: 'posted', version: 1, creatorId: 'admin', at: '2026-11-15T00:00:00.000Z',
    lines: [
      { id: 'l1', subjectCode: '2203', subjectName: '预收账款', debitCents: 40000, creditCents: 0, summary: 'legacy', aux: { customerId: c3.id } },
      { id: 'l2', subjectCode: '1122', subjectName: '应收账款', debitCents: 0, creditCents: 40000, summary: 'legacy', aux: { customerId: c3.id } },
    ],
  });
  await h2.ok('POST', '/api/restore', bak3, h2.token);
  // Add a NEW 600 alloc on Dec 15 and run generate -> MUST NOT double-post 400!
  await h2.ok('POST', `/api/party-payments/${pp3.id}/apply`, { targetType: 'opening', amount: 600, date: '2026-12-15' }, h2.token);
  const gLeg = await h2.postAllGl(b2.book.id);
  const c3PostedTotal = gLeg.vouchers
    .filter(v => v.status === 'posted' && v.sourceKey.startsWith(`partyPayments:${pp3.id}`))
    .flatMap(v => v.lines)
    .filter(l => l.subjectCode === '2203')
    .reduce((s, l) => s + l.debitCents - l.creditCents, 0);
  assert.equal(c3PostedTotal, 100000, 'legacy 400 + new 600 = exact 1000 (NO duplicate posting)');
});

test('15. P1-2 Client multi-currency grouping: CNY 1000 + USD 500 never summed to 1500; mixed negative opening preserved', () => {
  const start = HTML.indexOf('const ppAllocs = p =>');
  const end = HTML.indexOf('// 粮食单据按显式关联档案');
  const db = {
    settings: { currency: { sales: 'USD', rate: 0.14 } },
    customers: [
      { id: 'c1', name: '人民币客', openingBalance: 1000, openingCurrency: 'CNY' },
      { id: 'c2', name: '美元客', openingBalance: 500, openingCurrency: 'USD' },
      { id: 'c3', name: '混合负期初客', openingBalance: -300, openingCurrency: 'CNY' },
    ],
    suppliers: [],
    sales: [{ id: 's1', customerId: 'c3', status: '待发货', currency: 'USD', items: [{ qty: 1, price: 500 }], received: 0 }],
    purchases: [], salesReturns: [], purchaseReturns: [],
    partyPayments: [{ id: 'p1', partyType: 'customer', partyId: 'c3', currency: 'CNY', amount: 100, appliedOrders: [] }],
  };
  const ctx = vm.createContext({
    db,
    ORD: {
      sales: { db: 'sales', party: 'customers', partyKey: 'customerId', paidKey: 'received' },
      purchase: { db: 'purchases', party: 'suppliers', partyKey: 'supplierId', paidKey: 'paid' },
      salesReturn: { db: 'salesReturns', party: 'customers', partyKey: 'customerId', paidKey: 'refunded' },
      purchaseReturn: { db: 'purchaseReturns', party: 'suppliers', partyKey: 'supplierId', paidKey: 'refunded' },
    },
    sum: (arr, fn) => arr.reduce((s, x) => s + (Number(fn(x)) || 0), 0),
    byId: (arr, id) => (arr || []).find(x => x.id === id) || null,
    salesCurrency: () => 'USD',
    currencyFor: (k, o) => o.currency || 'USD',
    isReturnPosted: () => true,
    unpaidOf: (k, o) => o.items.reduce((s, i) => s + i.qty * i.price, 0) - (o.received || 0),
    money: (v, cur) => (v < 0 ? '-' : '') + (cur === 'USD' ? 'US$' : '¥') + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
  });
  vm.runInContext(HTML.slice(start, end) + '\nglobalThis.__mc = { partyDueByCurrency, unappliedPartyByCurrency, formatMultiCurrencyDue };', ctx);

  const c1Due = ctx.__mc.partyDueByCurrency('sales', 'c1');
  const c2Due = ctx.__mc.partyDueByCurrency('sales', 'c2');
  const c3Due = ctx.__mc.partyDueByCurrency('sales', 'c3');
  const allDue = ctx.__mc.partyDueByCurrency('sales');
  assert.equal(ctx.__mc.formatMultiCurrencyDue(c1Due, { defaultCur: 'USD' }), '¥1,000.00');
  assert.equal(ctx.__mc.formatMultiCurrencyDue(c2Due, { defaultCur: 'USD' }), 'US$500.00');
  assert.equal(c3Due.buckets.CNY, -400, 'negative opening -300 minus unapplied advance 100 = -400 CNY');
  assert.equal(c3Due.buckets.USD, 500, 'USD order stays 500 USD');
  const allText = ctx.__mc.formatMultiCurrencyDue(allDue, { defaultCur: 'USD' });
  assert.equal(allText, 'US$1,000.00 / ¥600.00', 'exact grouped multi-currency (never raw-summed 1600)');
  assert.ok(!allText.includes('1,500') && !allText.includes('1,600'));
});

test('16. P1-2 Server multi-currency credit limit exposure converts accurately and blocks missing rate / ambiguous legacy opening', async t => {
  const h = await startServer(t);
  await h.ok('PUT', '/api/settings', {
    currency: { purchase: 'CNY', sales: 'USD', rate: 0.14 },
  }, h.token);
  const prod = await h.ok('POST', '/api/products', { sku: 'MC-1', name: '外币信用件', unit: 'pcs', price: 100, cost: 20 }, h.token);
  // Customer with creditLimit 300 USD and CNY 1000 opening (= 140 USD, NOT 1000 USD!)
  const cust = await h.ok('POST', '/api/customers', { name: '多币种信用客户', contact: 'M', phone: '13800000161', openingBalance: 1000, openingCurrency: 'CNY', creditLimit: 300 }, h.token);
  // New USD 100 order -> exposure 140 + 100 = 240 <= 300 USD -> ALLOWED!
  const okOrd = await h.req('POST', '/api/orders/sales', { partyId: cust.id, date: todayStr(), currency: 'USD', items: [{ productId: prod.id, qty: 1, price: 100 }] }, h.token);
  assert.equal(okOrd.status, 200, JSON.stringify(okOrd.body));
  // New USD 200 order -> exposure 240 + 200 = 440 > 300 USD -> BLOCKED 409!
  const overOrd = await h.req('POST', '/api/orders/sales', { partyId: cust.id, date: todayStr(), currency: 'USD', items: [{ productId: prod.id, qty: 2, price: 100 }] }, h.token);
  assert.equal(overOrd.status, 409);
  assert.match(overOrd.body.error, /USD/);

  // Ambiguous legacy opening (no openingCurrency while FX exists) blocks credit check with 409 (never guesses!)
  const bak = await h.ok('GET', '/api/backup', undefined, h.token);
  bak.data.customers.push({ id: 'ambig-credit', name: '无币种信用客', contact: 'A', phone: '13800000162', openingBalance: 100, creditLimit: 500, createdAt: todayStr() });
  await h.ok('POST', '/api/restore', bak, h.token);
  const ambigOrd = await h.req('POST', '/api/orders/sales', { partyId: 'ambig-credit', date: todayStr(), currency: 'USD', items: [{ productId: prod.id, qty: 1, price: 100 }] }, h.token);
  assert.equal(ambigOrd.status, 409);
  assert.match(ambigOrd.body.error, /期初币种/);
});

function extractHtmlFn(name) {
  const start = HTML.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `function ${name} not found`);
  let depth = 0, inStr = false, quote = '', esc = false, i = start;
  while (i < HTML.length && HTML[i] !== '{') i++;
  for (; i < HTML.length; i++) {
    const ch = HTML[i];
    if (esc) { esc = false; continue; }
    if (inStr) {
      if (ch === '\\') esc = true;
      else if (ch === quote) inStr = false;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = true; quote = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return HTML.slice(start, i + 1); }
  }
  throw new Error(`unclosed function ${name}`);
}

test('17. P1-1 Unified counterparty reconciliation card: CNY1000+USD500 never shows USD1500, single non-default uses real currency, ambiguous blocks netting', () => {
  const helperStart = HTML.indexOf('const ppAllocs =');
  const helperEnd = HTML.indexOf('// 粮食单据按显式关联档案');
  const helpers = HTML.slice(helperStart, helperEnd);
  const invStmtBlockStart = HTML.indexOf('  const matchedCust = ui.stName');
  const invStmtBlockEnd = HTML.indexOf('  const stPayBtns =', invStmtBlockStart);
  assert.ok(invStmtBlockStart > 0 && invStmtBlockEnd > invStmtBlockStart, 'unified card block found');
  const block = HTML.slice(invStmtBlockStart, invStmtBlockEnd);

  const runUnified = (dbObj, stName) => {
    const ctx = vm.createContext({
      Math, Number, String, Array, Object, Set, Map, JSON,
      db: dbObj,
      ui: { stName },
      ORD: {
        sales: { db: 'sales', party: 'customers', partyKey: 'customerId', paidKey: 'received' },
        purchase: { db: 'purchases', party: 'suppliers', partyKey: 'supplierId', paidKey: 'paid' },
        salesReturn: { db: 'salesReturns', party: 'customers', partyKey: 'customerId', paidKey: 'refunded' },
        purchaseReturn: { db: 'purchaseReturns', party: 'suppliers', partyKey: 'supplierId', paidKey: 'refunded' },
      },
      mo: true,
      can: () => true,
      sum: (arr, fn) => arr.reduce((s, x) => s + (Number(fn(x)) || 0), 0),
      byId: (arr, id) => (arr || []).find(x => x.id === id) || null,
      salesCurrency: () => 'USD',
      currencyFor: (k, o) => (o && o.currency) || (k === 'out' || k === 'sales' ? 'USD' : 'CNY'),
      isReturnPosted: () => true,
      unpaidOf: (k, o) => (o.items || []).reduce((s, i) => s + i.qty * i.price, 0) - (o[k === 'sales' ? 'received' : 'paid'] || 0),
      esc: s => String(s ?? ''),
      money: (v, cur) => (v < 0 ? '-' : '') + (cur === 'USD' ? 'US$' : '¥') + Math.abs(v).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
      partyDue: (k, pid) => {
        const C = k === 'sales' ? { db: 'sales', pk: 'customerId', p: 'customers', paid: 'received' } : { db: 'purchases', pk: 'supplierId', p: 'suppliers', paid: 'paid' };
        const p = (dbObj[C.p] || []).find(x => x.id === pid);
        return (+p?.openingBalance || 0) + (dbObj[C.db] || []).filter(o => o[C.pk] === pid).reduce((s, o) => s + (o.items || []).reduce((a, i) => a + i.qty * i.price, 0) - (o[C.paid] || 0), 0);
      },
    });
    return vm.runInContext(`${helpers}\n(() => { ${block}\nreturn unifiedCard; })()`, ctx);
  };

  // Case A: CNY 1000 + USD 500 on linked customer -> must split, never print 1,500
  const cardMulti = runUnified({
    settings: { currency: { sales: 'USD', purchase: 'CNY', rate: 0.14 } },
    customers: [{ id: 'c1', name: '合一对账客', openingBalance: 1000, openingCurrency: 'CNY', linkedSupplierId: 's1' }],
    suppliers: [{ id: 's1', name: '合一对账供', openingBalance: 0, linkedCustomerId: 'c1' }],
    sales: [{ id: 'so1', customerId: 'c1', currency: 'USD', status: '待发货', items: [{ qty: 1, price: 500 }], received: 0 }],
    purchases: [], salesReturns: [], purchaseReturns: [], partyPayments: [],
  }, '合一对账客');
  assert.ok(cardMulti.includes('US$500.00') && cardMulti.includes('¥1,000.00'), cardMulti);
  assert.ok(!cardMulti.includes('1,500') && !cardMulti.includes('1500'), `must never sum CNY1000+USD500: ${cardMulti}`);
  assert.match(cardMulti, /多币种往来已按原币分列/);

  // Case B: Single non-default currency CNY 1000 in USD ledger -> real currency ¥1,000.00
  const cardSingleNonDef = runUnified({
    settings: { currency: { sales: 'USD', purchase: 'CNY', rate: 0.14 } },
    customers: [{ id: 'c2', name: '单币客', openingBalance: 1000, openingCurrency: 'CNY', linkedSupplierId: 's2' }],
    suppliers: [{ id: 's2', name: '单币供', openingBalance: 0, linkedCustomerId: 'c2' }],
    sales: [], purchases: [], salesReturns: [], purchaseReturns: [], partyPayments: [],
  }, '单币客');
  assert.ok(cardSingleNonDef.includes('¥1,000.00'), cardSingleNonDef);
  assert.ok(!cardSingleNonDef.includes('US$1,000.00'), `must not label CNY1000 as USD: ${cardSingleNonDef}`);

  // Case C: Ambiguous opening 300 in USD ledger -> forbids netting/conversion, never prints US$300.00
  const cardAmb = runUnified({
    settings: { currency: { sales: 'USD', purchase: 'CNY', rate: 0.14 } },
    customers: [{ id: 'c3', name: '模糊客', openingBalance: 300, linkedSupplierId: 's3' }],
    suppliers: [{ id: 's3', name: '模糊供', openingBalance: 200, linkedCustomerId: 'c3' }],
    sales: [], purchases: [], salesReturns: [], purchaseReturns: [], partyPayments: [],
  }, '模糊客');
  assert.ok(cardAmb.includes('待确认币种') && cardAmb.includes('300.00'), cardAmb);
  assert.ok(!cardAmb.includes('US$300.00'), `must not label ambiguous 300 as USD: ${cardAmb}`);
  assert.match(cardAmb, /禁止折算或计算合并净额/);
});

test('18. P1-2 statementData, statementHtml (screen/print) & stExport isolate unlabeled legacy opening 300 in USD ledger', () => {
  const helperStart = HTML.indexOf('const ppAllocs =');
  const helperEnd = HTML.indexOf('// 粮食单据按显式关联档案');
  const helpers = HTML.slice(helperStart, helperEnd);
  const fns = ['statementIdentity', 'statementData', 'buildFilteredStatement', 'statementHtml', 'stExport'].map(extractHtmlFn).join('\n');

  const runStmt = (dbObj, name) => {
    let exportedRows = null;
    const ctx = vm.createContext({
      Math, Number, String, Array, Object, Set, Map, JSON,
      db: dbObj,
      ui: { stName: name, stFrom: '2026-01-01', stTo: '2026-12-31', stBy: 'sale', stDateBy: 'order', stPayFilter: 'all', stRecFilter: 'all', stFullItems: false },
      ORD: {
        sales: { db: 'sales', party: 'customers', partyKey: 'customerId', paidKey: 'received', doc: '销售单', payWord: '收款' },
        purchase: { db: 'purchases', party: 'suppliers', partyKey: 'supplierId', paidKey: 'paid', doc: '采购单', payWord: '付款' },
        salesReturn: { db: 'salesReturns', party: 'customers', partyKey: 'customerId', paidKey: 'refunded', doc: '销售退货单', payWord: '退款' },
        purchaseReturn: { db: 'purchaseReturns', party: 'suppliers', partyKey: 'supplierId', paidKey: 'refunded', doc: '采购退货单', payWord: '退款' },
      },
      can: () => true,
      canMoney: () => true,
      sum: (arr, fn) => arr.reduce((s, x) => s + (Number(fn(x)) || 0), 0),
      byId: (arr, id) => (arr || []).find(x => x.id === id) || null,
      salesCurrency: () => 'USD',
      currencyFor: (k, o) => (o && o.currency) || 'USD',
      isReturnPosted: () => true,
      orderTotal: o => (o.items || []).reduce((s, i) => s + i.qty * i.price, 0),
      unpaidOf: (k, o) => (o.items || []).reduce((s, i) => s + i.qty * i.price, 0) - (o.received || 0),
      prodOf: () => ({ name: 'P', sku: 'S', spec: '' }),
      lineQty: i => i.qty,
      lineUnit: () => 'pcs',
      snText: () => '',
      acctName: () => 'Bank',
      esc: s => String(s ?? ''),
      money: (v, cur) => (v < 0 ? '-' : '') + (cur === 'USD' ? 'US$' : cur + ' ') + Math.abs(v).toFixed(2),
      statementPayMeta: () => null,
      statementMatchPayFilter: () => true,
      statementPayCell: () => '—',
      statementInvCell: () => '—',
      grainStatement: () => ({ rows: [] }),
      exportCSV: (n, h, rows) => { exportedRows = { n, h, rows }; },
      csv: (n, h, rows) => { exportedRows = { n, h, rows }; },
      downloadCSV: (n, h, rows) => { exportedRows = { n, h, rows }; },
      exportRows: (n, h, rows) => { exportedRows = { n, h, rows }; },
    });
    // Capture whichever export function stExport calls
    vm.runInContext(`${helpers}\n${fns}`, ctx);
    const data = ctx.statementData(name, '2026-01-01', '2026-12-31', 'sale', 'order', 'all');
    const htmlScreen = ctx.statementHtml(name, '2026-01-01', '2026-12-31', true, false);
    const htmlPrint = ctx.statementHtml(name, '2026-01-01', '2026-12-31', true, true);
    ctx.stExport();
    return { data, htmlScreen, htmlPrint, exp: exportedRows };
  };

  // Pure ambiguous opening 300 in USD ledger (no USD orders)
  const rPure = runStmt({
    settings: { currency: { sales: 'USD', purchase: 'CNY', rate: 0.14 } },
    customers: [{ id: 'c-amb', name: '无标历史客', openingBalance: 300 }],
    suppliers: [], sales: [], purchases: [], salesReturns: [], purchaseReturns: [],
    stockDocs: [], finance: [], partyPayments: [], repairOrders: [],
  }, '无标历史客');
  assert.equal(rPure.data.acc.length, 1);
  assert.equal(rPure.data.acc[0].currency, '待确认币种');
  assert.equal(rPure.data.acc[0].currencyUnknown, true);
  assert.equal(rPure.data.acc[0].open, 300);
  assert.equal(rPure.data.acc[0].close, 300);
  assert.ok(!rPure.data.acc.some(a => a.currency === 'USD'), 'must NOT create USD bucket for ambiguous opening 300');
  assert.ok(rPure.htmlScreen.includes('待确认币种') && rPure.htmlScreen.includes('300.00'));
  assert.ok(!rPure.htmlScreen.includes('USD') && !rPure.htmlScreen.includes('US$'));
  assert.ok(rPure.htmlPrint.includes('待确认币种') && rPure.htmlPrint.includes('300.00'));
  assert.ok(!rPure.htmlPrint.includes('USD') && !rPure.htmlPrint.includes('US$'));
  assert.ok(rPure.exp && rPure.exp.rows.length > 0, 'stExport produced rows');
  const expText = JSON.stringify(rPure.exp.rows);
  assert.ok(expText.includes('待确认币种') && expText.includes('300.00'), expText);
  assert.ok(!expText.includes('USD') && !expText.includes('US$'), `stExport must not label ambiguous 300 as USD: ${expText}`);

  // Mixed: USD order 500 + unlabeled legacy opening 300 -> two separate buckets
  const rMixed = runStmt({
    settings: { currency: { sales: 'USD', purchase: 'CNY', rate: 0.14 } },
    customers: [{ id: 'c-mix', name: '混合客', openingBalance: 300 }],
    suppliers: [],
    sales: [{ id: 's1', no: 'SO-1', date: '2026-06-01', customerId: 'c-mix', currency: 'USD', status: '待发货', items: [{ qty: 1, price: 500 }], received: 0 }],
    purchases: [], salesReturns: [], purchaseReturns: [],
    stockDocs: [], finance: [], partyPayments: [], repairOrders: [],
  }, '混合客');
  assert.equal(rMixed.data.acc.length, 2);
  const usdAcc = rMixed.data.acc.find(a => a.currency === 'USD');
  const ambAcc = rMixed.data.acc.find(a => a.currencyUnknown === true);
  assert.ok(usdAcc && ambAcc);
  assert.equal(usdAcc.open, 0);
  assert.equal(usdAcc.close, 500);
  assert.equal(ambAcc.open, 300);
  assert.equal(ambAcc.close, 300);
});

test('19. P2-1 Dual-currency customer CSV export annotates original currency and adds per-currency columns', () => {
  const helperStart = HTML.indexOf('const ppAllocs =');
  const helperEnd = HTML.indexOf('// 粮食单据按显式关联档案');
  const helpers = HTML.slice(helperStart, helperEnd);
  const pagePartiesSrc = extractHtmlFn('pageParty');

  let mountedCfg = null;
  const ctx = vm.createContext({
    Math, Number, String, Array, Object, Set, Map, JSON,
    db: {
      settings: { currency: { sales: 'USD', purchase: 'CNY', rate: 0.14 } },
      customers: [
        { id: 'c1', name: '人民币单桶客', contact: 'A', phone: '1', openingBalance: 1000, openingCurrency: 'CNY' },
        { id: 'c2', name: '美元单桶客', contact: 'B', phone: '2', openingBalance: 1000, openingCurrency: 'USD' },
        { id: 'c3', name: '待确认客', contact: 'C', phone: '3', openingBalance: 300 },
      ],
      sales: [
        { id: 's1', customerId: 'c1', date: '2026-12-01', status: '待发货', currency: 'CNY', items: [{ qty: 1, price: 200 }], received: 200 },
        { id: 's2', customerId: 'c2', date: '2026-12-01', status: '待发货', currency: 'USD', items: [{ qty: 1, price: 300 }], received: 300 },
      ],
      salesReturns: [], partyPayments: [], repairOrders: [],
    },
    ORD: {
      sales: { db: 'sales', party: 'customers', partyKey: 'customerId', paidKey: 'received', title: '销售订单' },
      salesReturn: { db: 'salesReturns', party: 'customers', partyKey: 'customerId', paidKey: 'refunded' },
    },
    ENT: { customers: { title: '客户' }, suppliers: { title: '供应商' } },
    LEVELS: ['普通', 'VIP'],
    sum: (arr, fn) => arr.reduce((s, x) => s + (Number(fn(x)) || 0), 0),
    byId: (arr, id) => (arr || []).find(x => x.id === id) || null,
    uniq: arr => [...new Set(arr.filter(Boolean))],
    daysBetween: () => 1,
    today: () => '2026-12-31',
    salesCurrency: () => 'USD',
    currencyFor: (k, o) => (o && o.currency) || 'USD',
    isReturnPosted: () => true,
    orderTotal: o => (o.items || []).reduce((s, i) => s + i.qty * i.price, 0),
    unpaidOf: (k, o) => (o.items || []).reduce((s, i) => s + i.qty * i.price, 0) - (o.received || 0),
    grainPartyEntries: () => [],
    grainInCurrency: (k, v) => v,
    grainPartyDue: () => 0,
    grainStatement: () => ({ rows: [], open: 0, close: 0 }),
    grainUnlinkedDocs: () => [],
    repairPartyDue: () => 0,
    activeWp: () => null,
    can: () => true,
    canCost: () => true,
    canManageSuppliers: () => true,
    currencyMoney: () => v => `US$${(+v || 0).toFixed(2)}`,
    pageHead: () => '',
    kpi: () => '',
    toolbar: () => '',
    ic: () => '',
    badge: s => s,
    tbtn: s => s,
    esc: s => String(s ?? ''),
    money: (v, cur) => (cur === 'USD' ? 'US$' : '¥') + (+v || 0).toFixed(2),
    $: () => ({ innerHTML: '' }),
    mountList: (k, cfg) => { mountedCfg = cfg; },
  });
  vm.runInContext(`${helpers}\n${pagePartiesSrc}`, ctx);
  ctx.pageParty('customers');
  assert.ok(mountedCfg && mountedCfg.exp && mountedCfg.exp.cols);
  const colMap = new Map(mountedCfg.exp.cols);
  const [c1, c2, c3] = ctx.db.customers;
  assert.equal(colMap.get('应收')(c1), 'CNY 1000.00');
  assert.equal(colMap.get('应收')(c2), 'USD 1000.00');
  assert.equal(colMap.get('应收')(c3), '待确认币种 300.00');
  assert.equal(colMap.get('累计金额')(c1), 'CNY 200.00');
  assert.equal(colMap.get('累计金额')(c2), 'USD 300.00');
  assert.equal(colMap.get('应收(CNY)')(c1), '1000.00');
  assert.equal(colMap.get('应收(USD)')(c1), '0.00');
  assert.equal(colMap.get('应收(USD)')(c2), '1000.00');
  assert.equal(colMap.get('待确认币种期初')(c3), '300.00');
  assert.equal(colMap.get('待确认币种期初')(c1), '');
});

test('20. partyPaymentView displays raw value for ambiguous opening balance and wraps KPI text cleanly', () => {
  const helperStart = HTML.indexOf('const ppAllocs =');
  const helperEnd = HTML.indexOf('// 粮食单据按显式关联档案');
  const helpers = HTML.slice(helperStart, helperEnd);
  const pvSrc = extractHtmlFn('partyPaymentView');
  let modalHtml = '';
  const ctx = vm.createContext({
    Math, Number, String, Array, Object, Set, Map, JSON,
    db: {
      settings: { currency: { sales: 'USD', purchase: 'CNY', rate: 0.14 } },
      customers: [{ id: 'c-amb', name: '模糊期初客', openingBalance: 300 }],
      sales: [], salesReturns: [], partyPayments: [], accounts: [], repairOrders: [],
    },
    ORD: {
      sales: { db: 'sales', party: 'customers', partyKey: 'customerId', paidKey: 'received', payWord: '收款' },
      salesReturn: { db: 'salesReturns', party: 'customers', partyKey: 'customerId', paidKey: 'refunded' },
    },
    sum: (arr, fn) => arr.reduce((s, x) => s + (Number(fn(x)) || 0), 0),
    byId: (arr, id) => (arr || []).find(x => x.id === id) || null,
    partyById: (t, id) => (ctx.db[t] || []).find(x => x.id === id) || null,
    salesCurrency: () => 'USD',
    currencyFor: () => 'USD',
    isReturnPosted: () => true,
    unpaidOf: () => 0,
    grainPartyEntries: () => [],
    grainPartyDue: () => 0,
    grainStatement: () => ({ rows: [], open: 0, close: 0 }),
    repairPartyDue: () => 0,
    globalBookMoney: (v, cur) => (cur === 'USD' ? 'US$' : '¥') + (+v || 0).toFixed(2),
    money: (v, cur) => (cur === 'USD' ? 'US$' : '¥') + (+v || 0).toFixed(2),
    acctOpts: () => [],
    today: () => '2026-12-31',
    modalHead: t => t,
    openModal: h => { modalHtml = h; },
    esc: s => String(s ?? ''),
    emptySvg: '',
    ic: () => '',
    $: () => ({ value: '', textContent: '', style: {}, onchange: null, onclick: null, checked: false }),
    document: { querySelectorAll: () => [] },
    can: () => true,
  });
  vm.runInContext(`${helpers}\n${pvSrc}`, ctx);
  ctx.partyPaymentView('customers', 'c-amb');
  assert.ok(modalHtml.includes('待确认币种') && modalHtml.includes('300.00'), modalHtml);
  assert.ok(!modalHtml.includes('US$300.00'), `must not label ambiguous opening as USD in partyPaymentView: ${modalHtml}`);
  assert.ok(modalHtml.includes('white-space:normal'), 'KPI values must wrap cleanly on narrow screens');
});

test('21. Ambiguous opening currency NEVER omits repair receivables (CNY repair only, prior-period repair, USD sales + CNY repair)', () => {
  const helperStart = HTML.indexOf('const ppAllocs =');
  const helperEnd = HTML.indexOf('// 粮食单据按显式关联档案');
  const helpers = HTML.slice(helperStart, helperEnd);
  const repairDueStart = HTML.indexOf('const repairUnpaid =');
  const repairDueEnd = HTML.indexOf('\nconst partyDue =', repairDueStart);
  const repairHelpers = HTML.slice(repairDueStart, repairDueEnd);
  const fns = [
    extractHtmlFn('statementIdentity'),
    extractHtmlFn('normPartyName'),
    extractHtmlFn('statementData'),
    extractHtmlFn('buildFilteredStatement'),
    extractHtmlFn('statementHtml'),
    extractHtmlFn('stExport'),
  ].join('\n');

  const runScenario = (dbObj, name, from = '2026-01-01', to = '2026-12-31') => {
    let exportedRows = null;
    const ctx = vm.createContext({
      Math, Number, String, Array, Object, Set, Map, JSON,
      db: dbObj,
      ui: { stName: name, stFrom: from, stTo: to, stBy: 'sale', stDateBy: 'order', stPayFilter: 'all', stRecFilter: 'all', stFullItems: false },
      ORD: {
        sales: { db: 'sales', party: 'customers', partyKey: 'customerId', paidKey: 'received', doc: '销售单', payWord: '收款' },
        purchase: { db: 'purchases', party: 'suppliers', partyKey: 'supplierId', paidKey: 'paid', doc: '采购单', payWord: '付款' },
        salesReturn: { db: 'salesReturns', party: 'customers', partyKey: 'customerId', paidKey: 'refunded', doc: '销售退货单', payWord: '退款' },
        purchaseReturn: { db: 'purchaseReturns', party: 'suppliers', partyKey: 'supplierId', paidKey: 'refunded', doc: '采购退货单', payWord: '退款' },
      },
      can: () => true,
      canMoney: () => true,
      sum: (arr, fn) => arr.reduce((s, x) => s + (Number(fn(x)) || 0), 0),
      byId: (arr, id) => (arr || []).find(x => x.id === id) || null,
      salesCurrency: () => 'USD',
      currencyFor: (k, o) => (o && o.currency) || 'USD',
      convertCurrency: (amt, f, t) => {
        if (f === t) return amt;
        if (f === 'CNY' && t === 'USD') return +(amt * 0.14).toFixed(2);
        if (f === 'USD' && t === 'CNY') return +(amt / 0.14).toFixed(2);
        throw new Error('no rate');
      },
      isReturnPosted: () => true,
      orderTotal: o => (o.items || []).reduce((s, i) => s + i.qty * i.price, 0),
      unpaidOf: (k, o) => (o.items || []).reduce((s, i) => s + i.qty * i.price, 0) - (o.received || 0),
      prodOf: () => ({ name: 'P', sku: 'S', spec: '' }),
      lineQty: i => i.qty,
      lineUnit: () => 'pcs',
      snText: () => '',
      acctName: () => 'Bank',
      esc: s => String(s ?? ''),
      badge: s => `[${s}]`,
      money: (v, cur = 'CNY') => (v < 0 ? '-' : '') + (cur === 'USD' ? 'US$' : cur === 'CNY' ? '¥' : cur + ' ') + Math.abs(v).toFixed(2),
      statementPayMeta: (k, o) => k === 'repair' ? { state: (+o.paid || 0) >= (+o.totalAmount || 0) ? 'paid' : (+o.paid || 0) > 0 ? 'partial' : 'unpaid', label: (+o.paid || 0) > 0 ? '部分收款' : '未收款', total: +o.totalAmount || 0, paid: +o.paid || 0, unpaid: Math.max(0, (+o.totalAmount || 0) - (+o.paid || 0)), paidDate: '', currency: o.currency || 'CNY' } : null,
      statementMatchPayFilter: () => true,
      statementPayCell: pm => pm ? pm.label : '—',
      statementInvCell: () => '—',
      grainStatement: () => ({ rows: [] }),
      exportCSV: (n, h, rows) => { exportedRows = { n, h, rows }; },
    });
    vm.runInContext(`${repairHelpers}\n${helpers}\n${fns}\nglobalThis.__b6 = { partyDueByCurrency, repairDueByCurrency, formatMultiCurrencyDue };`, ctx);
    const due = ctx.__b6.partyDueByCurrency('sales', dbObj.customers[0].id);
    const dueText = ctx.__b6.formatMultiCurrencyDue(due, { defaultCur: 'USD', html: false });
    const data = ctx.statementData(name, from, to, 'sale', 'order', 'all');
    const htmlScreen = ctx.statementHtml(name, from, to, true, false);
    const htmlPrint = ctx.statementHtml(name, from, to, true, true);
    ctx.stExport();
    return { due, dueText, data, htmlScreen, htmlPrint, exp: exportedRows };
  };

  // A) Ambiguous opening 300 (no openingCurrency, USD FX) + CNY repair 200 (paid 50 -> unpaid 150) + NO sales orders
  const rA = runScenario({
    settings: { currency: { sales: 'USD', purchase: 'CNY', rate: 0.14 } },
    customers: [{ id: 'c-rep', name: '仅维修模糊期初客', openingBalance: 300 }],
    suppliers: [], sales: [], purchases: [], salesReturns: [], purchaseReturns: [], stockDocs: [], partyPayments: [],
    repairOrders: [{ id: 'rp1', no: 'WX-1', customerId: 'c-rep', date: '2026-06-10', status: '已完工', deviceName: '打印机', partsTotal: 120, serviceTotal: 80, serviceItems: [{ name: '保养', amount: 80 }], laborFee: 0, otherFee: 0, totalAmount: 200, paid: 50 }],
    finance: [{ id: 'f1', date: '2026-06-12', category: '维修收款', ref: 'WX-1', amount: 50, account: 'a1' }],
  }, '仅维修模糊期初客');
  assert.deepEqual(rA.due.buckets, { CNY: 150 });
  assert.equal(rA.due.ambiguous.length, 1);
  assert.equal(rA.due.ambiguous[0].amount, 300);
  assert.ok(rA.dueText.includes('¥150.00') && rA.dueText.includes('待确认币种期初 300.00'), rA.dueText);
  assert.equal(rA.data.acc.length, 2, 'must have CNY bucket + 待确认币种 bucket');
  const cnyAccA = rA.data.acc.find(a => a.currency === 'CNY');
  const ambAccA = rA.data.acc.find(a => a.currencyUnknown === true);
  assert.ok(cnyAccA && ambAccA);
  assert.equal(cnyAccA.open, 0);
  assert.equal(cnyAccA.close, 150);
  assert.equal(cnyAccA.ev.length, 2);
  assert.equal(ambAccA.open, 300);
  assert.equal(ambAccA.close, 300);
  assert.ok(rA.htmlScreen.includes('应收账款（CNY）') && rA.htmlScreen.includes('150.00'));
  assert.ok(rA.htmlScreen.includes('待确认币种') && rA.htmlScreen.includes('300.00'));
  assert.ok(rA.htmlScreen.includes('维修应收汇总（CNY）') && rA.htmlScreen.includes('¥150.00'));
  assert.ok(!rA.htmlScreen.includes('US$300.00') && !rA.htmlScreen.includes('¥300.00'), 'must NOT guess currency for ambiguous opening 300');
  const expTextA = JSON.stringify(rA.exp.rows);
  assert.ok(expTextA.includes('应收账款（CNY）') && expTextA.includes('应收账款（待确认币种）'));
  assert.ok(expTextA.includes('维修应收汇总（CNY）') && expTextA.includes('"CNY"'));
  assert.ok(!expTextA.includes('US$300.00') && !expTextA.includes('USD 300.00'));

  // B) Prior-period repair order before `from` populates CNY open=200/close=200 even when ev is empty
  const rPrior = runScenario({
    settings: { currency: { sales: 'USD', purchase: 'CNY', rate: 0.14 } },
    customers: [{ id: 'c-prior', name: '跨期维修模糊客', openingBalance: 300 }],
    suppliers: [], sales: [], purchases: [], salesReturns: [], purchaseReturns: [], stockDocs: [], partyPayments: [], finance: [],
    repairOrders: [{ id: 'rp-old', no: 'WX-OLD', customerId: 'c-prior', date: '2025-11-20', status: '已完工', deviceName: '旧设备', partsTotal: 200, serviceTotal: 0, laborFee: 0, otherFee: 0, totalAmount: 200, paid: 0 }],
  }, '跨期维修模糊客', '2026-01-01', '2026-12-31');
  const cnyPrior = rPrior.data.acc.find(a => a.currency === 'CNY');
  const ambPrior = rPrior.data.acc.find(a => a.currencyUnknown === true);
  assert.ok(cnyPrior && ambPrior);
  assert.equal(cnyPrior.open, 200);
  assert.equal(cnyPrior.ev.length, 0);
  assert.equal(cnyPrior.close, 200);
  assert.equal(ambPrior.open, 300);
  assert.equal(ambPrior.close, 300);

  // C) Ambiguous opening 300 + USD sales order 500 + CNY repair order 200 -> 3 independent buckets
  const rMix = runScenario({
    settings: { currency: { sales: 'USD', purchase: 'CNY', rate: 0.14 } },
    customers: [{ id: 'c-mix3', name: '三桶混合客', openingBalance: 300 }],
    suppliers: [],
    sales: [{ id: 'so1', no: 'SO-1', date: '2026-06-01', customerId: 'c-mix3', currency: 'USD', status: '待发货', items: [{ qty: 1, price: 500 }], received: 0 }],
    purchases: [], salesReturns: [], purchaseReturns: [], stockDocs: [], partyPayments: [], finance: [],
    repairOrders: [{ id: 'rp-cny', no: 'WX-CNY', customerId: 'c-mix3', date: '2026-06-05', status: '已完工', deviceName: '设备', partsTotal: 200, serviceTotal: 0, laborFee: 0, otherFee: 0, totalAmount: 200, paid: 0 }],
  }, '三桶混合客');
  assert.deepEqual(rMix.due.buckets, { USD: 500, CNY: 200 });
  assert.equal(rMix.due.ambiguous[0].amount, 300);
  assert.equal(rMix.data.acc.length, 3, 'must keep USD, CNY, and 待确认币种 as 3 separate buckets');
  assert.equal(rMix.data.acc.find(a => a.currency === 'USD').close, 500);
  assert.equal(rMix.data.acc.find(a => a.currency === 'CNY').close, 200);
  assert.equal(rMix.data.acc.find(a => a.currencyUnknown === true).close, 300);
});

test('22. Multi-currency explicit repair orders stay isolated in repairDueByCurrency, statement, partyPaymentView & CSV export', () => {
  const helperStart = HTML.indexOf('const ppAllocs =');
  const helperEnd = HTML.indexOf('// 粮食单据按显式关联档案');
  const helpers = HTML.slice(helperStart, helperEnd);
  const repairDueStart = HTML.indexOf('const repairUnpaid =');
  const repairDueEnd = HTML.indexOf('\nconst partyDue =', repairDueStart);
  const repairHelpers = HTML.slice(repairDueStart, repairDueEnd);
  const pvSrc = extractHtmlFn('partyPaymentView');
  const pagePartiesSrc = extractHtmlFn('pageParty');
  const stFns = [
    extractHtmlFn('statementIdentity'),
    extractHtmlFn('normPartyName'),
    extractHtmlFn('statementData'),
    extractHtmlFn('buildFilteredStatement'),
    extractHtmlFn('statementHtml'),
    extractHtmlFn('stExport'),
  ].join('\n');

  let modalHtml = '', mountedCfg = null, exportedRows = null;
  const dbObj = {
    settings: { currency: { sales: 'USD', purchase: 'CNY', rate: 0.14 } },
    customers: [{ id: 'c-mc', name: '多币维修客', contact: 'A', phone: '1', openingBalance: 300 }],
    suppliers: [], sales: [], purchases: [], salesReturns: [], purchaseReturns: [],
    stockDocs: [], partyPayments: [], accounts: [],
    finance: [{ id: 'f-usd-1', date: '2026-07-03', category: '维修收款', ref: 'WX-U', amount: 10, currency: 'USD', account: 'a1' }],
    repairOrders: [
      { id: 'r-cny', no: 'WX-C', customerId: 'c-mc', date: '2026-07-01', status: '已完工', currency: 'CNY', deviceName: 'A', partsTotal: 100, serviceTotal: 0, laborFee: 0, otherFee: 0, totalAmount: 100, paid: 0 },
      { id: 'r-usd', no: 'WX-U', customerId: 'c-mc', date: '2026-07-02', status: '已完工', currency: 'USD', deviceName: 'B', partsTotal: 50, serviceTotal: 0, laborFee: 0, otherFee: 0, totalAmount: 50, paid: 10 },
    ],
  };
  const ctx = vm.createContext({
    Math, Number, String, Array, Object, Set, Map, JSON,
    db: dbObj,
    ui: { stName: '多币维修客', stFrom: '2026-01-01', stTo: '2026-12-31', stBy: 'sale', stDateBy: 'order', stPayFilter: 'all', stRecFilter: 'all' },
    ORD: {
      sales: { db: 'sales', party: 'customers', partyKey: 'customerId', paidKey: 'received', doc: '销售单', payWord: '收款' },
      salesReturn: { db: 'salesReturns', party: 'customers', partyKey: 'customerId', paidKey: 'refunded', doc: '销售退货单', payWord: '退款' },
    },
    ENT: { customers: { title: '客户' }, suppliers: { title: '供应商' } },
    LEVELS: ['普通', 'VIP'],
    sum: (arr, fn) => arr.reduce((s, x) => s + (Number(fn(x)) || 0), 0),
    byId: (arr, id) => (arr || []).find(x => x.id === id) || null,
    partyById: (t, id) => (dbObj[t] || []).find(x => x.id === id) || null,
    uniq: arr => [...new Set(arr.filter(Boolean))],
    daysBetween: () => 1,
    today: () => '2026-12-31',
    salesCurrency: () => 'USD',
    currencyFor: (k, o) => (o && o.currency) || 'USD',
    isReturnPosted: () => true,
    orderTotal: o => (o.items || []).reduce((s, i) => s + i.qty * i.price, 0),
    unpaidOf: () => 0,
    prodOf: () => ({ name: 'P', sku: 'S', spec: '' }),
    lineQty: i => i.qty,
    lineUnit: () => 'pcs',
    snText: () => '',
    acctName: () => 'Bank',
    acctOpts: () => [],
    grainPartyEntries: () => [],
    grainInCurrency: (k, v) => v,
    grainPartyDue: () => 0,
    grainStatement: () => ({ rows: [], open: 0, close: 0 }),
    grainUnlinkedDocs: () => [],
    grainStatement: () => ({ rows: [] }),
    statementPayMeta: (k, o) => k === 'repair' ? { state: (+o.paid || 0) > 0 ? 'partial' : 'unpaid', label: (+o.paid || 0) > 0 ? '部分收款' : '未收款', total: +o.totalAmount || 0, paid: +o.paid || 0, unpaid: Math.max(0, (+o.totalAmount || 0) - (+o.paid || 0)), paidDate: '', currency: o.currency || 'CNY' } : null,
    statementMatchPayFilter: () => true,
    statementPayCell: pm => pm ? pm.label : '—',
    statementInvCell: () => '—',
    activeWp: () => null,
    can: () => true, canMoney: () => true, canCost: () => true, canManageSuppliers: () => true,
    currencyMoney: () => v => `US$${(+v || 0).toFixed(2)}`,
    globalBookMoney: (v, cur) => (cur === 'USD' ? 'US$' : '¥') + (+v || 0).toFixed(2),
    money: (v, cur = 'CNY') => (cur === 'USD' ? 'US$' : cur === 'CNY' ? '¥' : cur + ' ') + (+v || 0).toFixed(2),
    badge: s => s, tbtn: s => s, esc: s => String(s ?? ''), pageHead: () => '', kpi: () => '', toolbar: () => '', ic: () => '', modalHead: t => t, emptySvg: '',
    openModal: h => { modalHtml = h; },
    $: () => ({ innerHTML: '', value: '', textContent: '', style: {}, onchange: null, onclick: null, checked: false }),
    document: { querySelectorAll: () => [] },
    mountList: (k, cfg) => { mountedCfg = cfg; },
    exportCSV: (n, h, rows) => { exportedRows = { n, h, rows }; },
  });
  vm.runInContext(`${repairHelpers}\n${helpers}\n${pvSrc}\n${pagePartiesSrc}\n${stFns}\nglobalThis.__b6 = { partyDueByCurrency, repairDueByCurrency, formatMultiCurrencyDue };`, ctx);
  const rDue = ctx.__b6.repairDueByCurrency('c-mc');
  assert.deepEqual(rDue.buckets, { CNY: 100, USD: 40 });
  assert.equal(rDue.isMultiCurrency, true);
  const pDue = ctx.__b6.partyDueByCurrency('sales', 'c-mc');
  assert.deepEqual(pDue.buckets, { USD: 40, CNY: 100 });
  assert.equal(pDue.ambiguous[0].amount, 300);

  // partyPaymentView shows 其中维修待结 with both CNY & USD
  ctx.partyPaymentView('customers', 'c-mc');
  assert.ok(modalHtml.includes('其中维修待结') && modalHtml.includes('¥100.00') && modalHtml.includes('US$40.00'), modalHtml);
  assert.ok(!modalHtml.includes('US$300.00'), 'must not guess USD for ambiguous opening balance');

  // pageParty column & CSV export
  ctx.pageParty('customers');
  const dueCol = mountedCfg.columns.find(c => c.t === '应收').r(dbObj.customers[0]);
  assert.ok(dueCol.includes('含维修 ¥100.00 / US$40.00'), dueCol);
  const colMap = new Map(mountedCfg.exp.cols);
  assert.equal(colMap.get('应收(CNY)')(dbObj.customers[0]), '100.00');
  assert.equal(colMap.get('应收(USD)')(dbObj.customers[0]), '40.00');
  assert.equal(colMap.get('待确认币种期初')(dbObj.customers[0]), '300.00');

  // statementData, statementHtml & stExport
  const st = ctx.statementData('多币维修客', '2026-01-01', '2026-12-31', 'sale', 'order', 'all');
  assert.equal(st.acc.length, 3);
  assert.equal(st.acc.find(a => a.currency === 'CNY').close, 100);
  assert.equal(st.acc.find(a => a.currency === 'USD').close, 40);
  assert.equal(st.acc.find(a => a.currencyUnknown === true).close, 300);
  const hOut = ctx.statementHtml('多币维修客', '2026-01-01', '2026-12-31', true, false);
  assert.ok(hOut.includes('维修应收汇总（CNY）') && hOut.includes('维修应收汇总（USD）'), hOut);
  ctx.stExport();
  const expText = JSON.stringify(exportedRows.rows);
  assert.ok(expText.includes('维修应收汇总（CNY）') && expText.includes('维修应收汇总（USD）'), expText);
});

test('23. HTTP/SQLite E2E: legacy ambiguous opening balance + POST /api/repairs + partial pay preserves history & isolates repair AR', async t => {
  const h = await startServer(t);
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'repairs'] }, h.token);
  // Restore a true legacy customer without openingCurrency while FX USD is enabled -> opening becomes ambiguous
  const bak = await h.ok('GET', '/api/backup', undefined, h.token);
  const custId = 'legacy-repair-cust-001';
  bak.data.customers.push({ id: custId, name: '升级维修客', contact: 'L', phone: '13800000199', openingBalance: 300, createdAt: todayStr() });
  await h.ok('POST', '/api/restore', bak, h.token);
  await h.ok('PUT', '/api/settings', { currency: { purchase: 'CNY', sales: 'USD', rate: 0.14 } }, h.token);

  const rep = await h.ok('POST', '/api/repairs', {
    customerId: custId, deviceName: '激光机', faultDesc: '无法开机',
    parts: [], serviceItems: [{ name: '检测费', amount: 120 }], laborFee: 80, otherFee: 0,
  }, h.token);
  const accts = (await h.data()).accounts;
  await h.ok('POST', `/api/repairs/${rep.id}/pay`, { amount: 50, account: accts[0].id, date: '2026-12-15' }, h.token);

  const fullRes = await h.ok('GET', '/api/data', undefined, h.token);
  const data = { ...fullRes.data, settings: fullRes.settings };
  const freshCust = data.customers.find(c => c.id === custId);
  const freshRep = data.repairOrders.find(r => r.id === rep.id);
  assert.equal(freshCust.openingBalance, 300);
  assert.ok(!freshCust.openingCurrency, 'historical openingCurrency must stay unset (not guessed)');
  assert.equal(freshRep.totalAmount, 200);
  assert.equal(freshRep.paid, 50);

  // Feed live DB snapshot into real frontend VM helpers
  const helperStart = HTML.indexOf('const ppAllocs =');
  const helperEnd = HTML.indexOf('// 粮食单据按显式关联档案');
  const repairDueStart = HTML.indexOf('const repairUnpaid =');
  const repairDueEnd = HTML.indexOf('\nconst partyDue =', repairDueStart);
  const ctx = vm.createContext({
    Math, Number, String, Array, Object, Set, Map, JSON,
    db: data,
    ORD: {
      sales: { db: 'sales', party: 'customers', partyKey: 'customerId', paidKey: 'received', doc: '销售单', payWord: '收款' },
      salesReturn: { db: 'salesReturns', party: 'customers', partyKey: 'customerId', paidKey: 'refunded', doc: '销售退货单', payWord: '退款' },
    },
    sum: (arr, fn) => arr.reduce((s, x) => s + (Number(fn(x)) || 0), 0),
    byId: (arr, id) => (arr || []).find(x => x.id === id) || null,
    salesCurrency: () => 'USD',
    currencyFor: (k, o) => (o && o.currency) || 'USD',
    isReturnPosted: () => true,
    unpaidOf: () => 0,
    grainPartyDue: () => 0,
    grainStatement: () => ({ rows: [], open: 0, close: 0 }),
    can: () => true,
    acctName: () => 'Bank',
    esc: s => String(s ?? ''),
    money: (v, cur = 'CNY') => (cur === 'USD' ? 'US$' : '¥') + (+v || 0).toFixed(2),
    statementIdentity: () => freshCust,
    normPartyName: o => o.party || '',
    prodOf: () => ({ name: '', sku: '', spec: '' }),
    lineQty: i => i.qty,
    lineUnit: () => '',
    orderTotal: () => 0,
    statementPayMeta: () => null,
    statementMatchPayFilter: () => true,
  });
  vm.runInContext(`${HTML.slice(repairDueStart, repairDueEnd)}\n${HTML.slice(helperStart, helperEnd)}\n${extractHtmlFn('statementData')}\nglobalThis.__b6 = { partyDueByCurrency, repairDueByCurrency };`, ctx);
  const due = ctx.__b6.partyDueByCurrency('sales', custId);
  assert.deepEqual(due.buckets, { CNY: 150 });
  assert.equal(due.ambiguous.length, 1);
  assert.equal(due.ambiguous[0].amount, 300);
  const st = ctx.statementData(freshCust.name, '2026-01-01', todayStr() > '2026-12-31' ? todayStr() : '2026-12-31', 'sale', 'order', 'all');
  assert.equal(st.acc.length, 2);
  assert.equal(st.acc.find(a => a.currency === 'CNY').close, 150);
  assert.equal(st.acc.find(a => a.currencyUnknown === true).close, 300);
});

test('Branch 6 (Z 22:02): explicit USD opening + legacy CNY repair stay original-currency across profile, statementData, statementHtml & CSV', async () => {
  const vm = await import('node:vm');
  const repairDueStart = HTML.indexOf('const repairDueByCurrency =');
  const repairDueEnd = HTML.indexOf('const partyDueByCurrency =');
  const helperStart = HTML.indexOf('const partyOpeningApplied =');
  const helperEnd = HTML.indexOf('const formatMultiCurrencyDue =');
  assert.ok(repairDueStart > 0 && repairDueEnd > repairDueStart && helperStart > 0 && helperEnd > helperStart);

  const cust = { id: 'c_usd_rep', name: 'USD期初含旧维修客户', openingBalance: 1000, openingCurrency: 'USD' };
  let exported = null;
  const ctx = vm.createContext({
    ui: { stName: cust.name, stFrom: '2026-01-01', stTo: '2026-12-31', stBy: 'sale', stDateBy: 'order', stPayFilter: 'all', stRecFilter: 'all' },
    db: {
      settings: { company: '测试公司', currency: { sales: 'USD', rate: 0.14 } },
      customers: [cust],
      suppliers: [],
      sales: [],
      salesReturns: [],
      purchases: [],
      purchaseReturns: [],
      stockDocs: [],
      partyPayments: [],
      grainDocs: [],
      grainConfirmations: [],
      grainSettlements: [],
      grainReturns: [],
      repairOrders: [{ id: 'rp_leg_1', no: 'WX-LEG-1', customerId: cust.id, date: '2026-06-10', status: '已完工', deviceName: '空压机', partsTotal: 200, serviceTotal: 0, laborFee: 0, otherFee: 0, totalAmount: 200, paid: 50 }],
      finance: [{ id: 'f_rp_1', date: '2026-06-12', category: '维修收款', ref: 'WX-LEG-1', amount: 50, account: 'a1' }],
      products: [],
    },
    ORD: {
      sales: { db: 'sales', party: 'customers', partyKey: 'customerId', paidKey: 'received', doc: '销售单', payWord: '收款' },
      salesReturn: { db: 'salesReturns', party: 'customers', partyKey: 'customerId', paidKey: 'refunded', doc: '销售退货单', payWord: '退款' },
    },
    sum: (arr, fn) => (arr || []).reduce((s, x) => s + (Number(fn(x)) || 0), 0),
    byId: (arr, id) => (arr || []).find(x => x.id === id) || null,
    salesCurrency: () => 'USD',
    currencyFor: (k, o) => (o && o.currency) || 'USD',
    convertCurrency: (amt, from, to) => from === to ? amt : (from === 'CNY' && to === 'USD' ? amt * 0.14 : amt / 0.14),
    isReturnPosted: () => true,
    unpaidOf: () => 0,
    grainPartyDue: () => 0,
    grainStatement: () => ({ rows: [], open: 0, close: 0 }),
    can: () => true,
    canMoney: () => true,
    acctName: () => '银行',
    esc: s => String(s ?? ''),
    badge: s => `[${s}]`,
    emptySvg: '',
    today: () => '2026-12-31',
    money: (v, cur = 'CNY') => `${cur} ${(+v || 0).toFixed(2)}`,
    statementIdentity: () => cust,
    normPartyName: o => o.party || '',
    prodOf: () => ({ name: '', sku: '', spec: '' }),
    lineQty: i => i.qty,
    lineUnit: () => '',
    orderTotal: () => 0,
    statementPayMeta: () => null,
    statementMatchPayFilter: () => true,
    exportCSV: (name, headers, rows) => { exported = { name, headers, rows }; },
    ppAllocs: () => [],
    ppOpeningApplied: () => 0,
    ppRemaining: () => 0,
    partyOpeningCurrencyInfo: (k, p) => ({ currency: p.openingBalanceCurrency || 'CNY', ambiguous: !p.openingBalanceCurrency && Math.abs(+p.openingBalance || 0) >= 0.005 }),
    snText: () => '',
  });
  vm.runInContext(
    `${HTML.slice(helperStart, helperEnd)}\n${extractHtmlFn('statementData')}\n${extractHtmlFn('buildFilteredStatement')}\n${extractHtmlFn('statementHtml')}\n${extractHtmlFn('stExport')}\nglobalThis.__b6 = { partyDueByCurrency, repairDueByCurrency };`,
    ctx
  );

  // 1) Profile / Dashboard bucket math
  const due = ctx.__b6.partyDueByCurrency('sales', cust.id);
  assert.deepEqual({ ...due.buckets }, { USD: 1000, CNY: 150 });
  assert.equal(due.ambiguous.length, 0);

  // 2) Statement data separates USD & CNY with ZERO FX conversion
  const st = ctx.statementData(cust.name, '2026-01-01', '2026-12-31', 'sale', 'order', 'all');
  assert.equal(st.acc.length, 2);
  const usdAcc = st.acc.find(a => a.currency === 'USD');
  const cnyAcc = st.acc.find(a => a.currency === 'CNY');
  assert.ok(usdAcc && cnyAcc, 'must have separate USD and CNY sub-ledgers');
  assert.equal(usdAcc.open, 1000);
  assert.equal(usdAcc.close, 1000);
  assert.equal(usdAcc.ev.length, 0, 'USD sub-ledger must NOT contain converted CNY repair');
  assert.equal(cnyAcc.open, 0);
  assert.equal(cnyAcc.close, 150);
  assert.equal(cnyAcc.ev.find(e => e.no === 'WX-LEG-1' && e.add > 0).add, 200);
  assert.equal(cnyAcc.ev.find(e => e.no === 'WX-LEG-1' && e.sub > 0).sub, 50);

  // 3) Statement HTML shows both USD and CNY balances cleanly, never "折算"
  const outHtml = ctx.statementHtml(cust.name, '2026-01-01', '2026-12-31', true, false);
  assert.ok(outHtml.includes('1000.00'));
  assert.ok(outHtml.includes('150.00'));
  assert.ok(!outHtml.includes('折算'), 'statement HTML must NOT show converted CNY repair');
  assert.ok(!outHtml.includes('28.00'), 'must NOT contain 200 * 0.14 = 28.00 converted value');

  // 4) CSV export separates USD and CNY sub-ledgers with exact original balances
  ctx.stExport();
  assert.ok(exported && exported.rows.length > 0);
  const flatCsv = exported.rows.map(r => r.join('|')).join('\n');
  assert.ok(flatCsv.includes('USD') && flatCsv.includes('1000.00'));
  assert.ok(flatCsv.includes('CNY') && flatCsv.includes('150.00'));
  assert.ok(!flatCsv.includes('28.00'), 'CSV must NOT contain converted 200 * 0.14 value');
  assert.ok(!flatCsv.includes('折算'), 'CSV must NOT contain converted tag');
});

test('24. R2: USD default currency + 0 opening + 0 sales + 1 CNY repair produces ONLY CNY bucket (no phantom empty USD ledger)', () => {
  const helperStart = HTML.indexOf('const ppAllocs =');
  const helperEnd = HTML.indexOf('// 粮食单据按显式关联档案');
  const helpers = HTML.slice(helperStart, helperEnd);
  const repairDueStart = HTML.indexOf('const repairUnpaid =');
  const repairDueEnd = HTML.indexOf('\nconst partyDue =', repairDueStart);
  const repairHelpers = HTML.slice(repairDueStart, repairDueEnd);
  const fns = [
    extractHtmlFn('statementIdentity'),
    extractHtmlFn('normPartyName'),
    extractHtmlFn('statementData'),
    extractHtmlFn('buildFilteredStatement'),
    extractHtmlFn('statementHtml'),
    extractHtmlFn('stExport'),
  ].join('\n');

  const runCase = (cust, repairs) => {
    let exported = null;
    const ctx = vm.createContext({
      Math, Number, String, Array, Object, Set, Map, JSON,
      db: {
        settings: { currency: { sales: 'USD', purchase: 'CNY', rate: 0.14 } },
        customers: [cust],
        suppliers: [], sales: [], purchases: [], salesReturns: [], purchaseReturns: [], stockDocs: [], partyPayments: [],
        repairOrders: repairs,
        finance: [],
      },
      ui: { stName: cust.name, stFrom: '2026-01-01', stTo: '2026-12-31', stBy: 'sale', stDateBy: 'order', stPayFilter: 'all', stRecFilter: 'all', stFullItems: false },
      ORD: {
        sales: { db: 'sales', party: 'customers', partyKey: 'customerId', paidKey: 'received', doc: '销售单', payWord: '收款' },
        purchase: { db: 'purchases', party: 'suppliers', partyKey: 'supplierId', paidKey: 'paid', doc: '采购单', payWord: '付款' },
        salesReturn: { db: 'salesReturns', party: 'customers', partyKey: 'customerId', paidKey: 'refunded', doc: '销售退货单', payWord: '退款' },
        purchaseReturn: { db: 'purchaseReturns', party: 'suppliers', partyKey: 'supplierId', paidKey: 'refunded', doc: '采购退货单', payWord: '退款' },
      },
      can: () => true,
      canMoney: () => true,
      sum: (arr, fn) => arr.reduce((s, x) => s + (Number(fn(x)) || 0), 0),
      byId: (arr, id) => (arr || []).find(x => x.id === id) || null,
      salesCurrency: () => 'USD',
      currencyFor: (k, o) => (o && o.currency) || 'USD',
      convertCurrency: (amt, f, t) => f === t ? amt : +(amt * 0.14).toFixed(2),
      isReturnPosted: () => true,
      orderTotal: o => (o.items || []).reduce((s, i) => s + i.qty * i.price, 0),
      unpaidOf: () => 0,
      prodOf: () => ({ name: 'P', sku: 'S', spec: '' }),
      lineQty: i => i.qty,
      lineUnit: () => 'pcs',
      snText: () => '',
      acctName: () => 'Bank',
      esc: s => String(s ?? ''),
      badge: s => `[${s}]`,
      money: (v, cur = 'CNY') => (v < 0 ? '-' : '') + (cur === 'USD' ? 'US$' : cur === 'CNY' ? '¥' : cur + ' ') + Math.abs(v).toFixed(2),
      statementPayMeta: (k, o) => k === 'repair' ? { state: 'unpaid', label: '未收款', total: +o.totalAmount || 0, paid: +o.paid || 0, unpaid: +o.totalAmount || 0, paidDate: '', currency: o.currency || 'CNY' } : null,
      statementMatchPayFilter: () => true,
      statementPayCell: pm => pm ? pm.label : '—',
      statementInvCell: () => '—',
      grainStatement: () => ({ rows: [] }),
      exportCSV: (n, h, rows) => { exported = { n, h, rows }; },
    });
    vm.runInContext(`${repairHelpers}\n${helpers}\n${fns}`, ctx);
    const data = ctx.statementData(cust.name, '2026-01-01', '2026-12-31', 'sale', 'order', 'all');
    const html = ctx.statementHtml(cust.name, '2026-01-01', '2026-12-31', true, false);
    ctx.stExport();
    return { data, html, exported };
  };

  // Case 1: 0 opening, 0 sales, 1 CNY repair -> ONLY CNY!
  const c1 = runCase(
    { id: 'c1', name: '仅人民币维修客', openingBalance: 0, openingCurrency: 'USD' },
    [{ id: 'r1', no: 'WX-R2-1', customerId: 'c1', date: '2026-06-15', status: '已完工', deviceName: '设备A', partsTotal: 0, serviceTotal: 200, laborFee: 0, otherFee: 0, totalAmount: 200, paid: 0, currency: 'CNY' }],
  );
  assert.deepEqual([...c1.data.acc.map(a => a.currency)], ['CNY'], 'must NOT create phantom empty USD sub-ledger');
  assert.equal(c1.data.acc[0].close, 200);
  assert.ok(!c1.html.includes('USD'), 'statement HTML must NOT show empty USD bucket');
  const csv1 = c1.exported.rows.map(r => r.join('|')).join('\n');
  assert.ok(csv1.includes('CNY') && csv1.includes('200.00'));
  assert.ok(!csv1.includes('USD'), 'CSV must NOT include phantom empty USD bucket');

  // Case 2: 0 opening, 0 sales, 0 repairs -> still keeps 1 default USD bucket
  const c2 = runCase({ id: 'c2', name: '全零客户', openingBalance: 0, openingCurrency: 'USD' }, []);
  assert.deepEqual([...c2.data.acc.map(a => a.currency)], ['USD']);
  assert.equal(c2.data.acc[0].close, 0);

  // Case 3: USD 1000 opening + 1 CNY repair -> BOTH USD and CNY buckets
  const c3 = runCase(
    { id: 'c3', name: '美元期初加人民币维修客', openingBalance: 1000, openingCurrency: 'USD' },
    [{ id: 'r3', no: 'WX-R2-3', customerId: 'c3', date: '2026-06-15', status: '已完工', deviceName: '设备C', partsTotal: 0, serviceTotal: 150, laborFee: 0, otherFee: 0, totalAmount: 150, paid: 0, currency: 'CNY' }],
  );
  assert.deepEqual([...c3.data.acc.map(a => a.currency)], ['USD', 'CNY']);
  assert.equal(c3.data.acc[0].open, 1000);
  assert.equal(c3.data.acc[1].close, 150);
});

