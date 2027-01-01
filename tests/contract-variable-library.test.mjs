import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const cv = require('../src/vendor/contract-vars.js');
const cr = require('../src/contract-richtext.js');
const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.js');
const HTML = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');

function todayStr() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-ct-vars-'));
  const port = 47800 + Math.floor(Math.random() * 500);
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
  const login = await req('POST', '/api/login', { username: 'admin', password: 'TestPassword123!' });
  assert.equal(login.status, 200);
  return { base, token: login.body.token, req };
}

test('1. Variable catalog metadata integrity and zero auto-sign/stamp/signDate vars', () => {
  assert.equal(cv.CONTRACT_VARIABLE_CATEGORIES.length, 6);
  const catIds = new Set(cv.CONTRACT_VARIABLE_CATEGORIES.map(c => c.id));
  const seenKeys = new Set();
  for (const v of cv.CONTRACT_VARIABLE_CATALOG) {
    assert.ok(v.key && /^[A-Za-z0-9_]+$/.test(v.key), `invalid key: ${v.key}`);
    assert.equal(v.token, `{{${v.key}}}`);
    assert.ok(!seenKeys.has(v.key), `duplicate key: ${v.key}`);
    seenKeys.add(v.key);
    assert.ok(catIds.has(v.category), `unknown category: ${v.category}`);
    assert.ok(v.label && v.desc && v.source && v.example && v.emptyHint, `missing metadata on ${v.key}`);
    assert.ok(!/^(stamp|sign|signature|signDate|autoSign|seal)$/i.test(v.key), `forbidden auto-sign var: ${v.key}`);
  }
  assert.deepEqual(cr.CONTRACT_VARIABLE_CATALOG, cv.CONTRACT_VARIABLE_CATALOG);
  assert.deepEqual(cr.CONTRACT_VARIABLE_CATEGORIES, cv.CONTRACT_VARIABLE_CATEGORIES);
});

test('2. Exact CNY uppercase to jiao/fen and multi-currency non-RMB guard', () => {
  const rmbCases = [
    [0, '零元整'],
    [0.01, '壹分'],
    [0.1, '壹角'],
    [0.5, '伍角'],
    [0.56, '伍角陆分'],
    [10, '壹拾元整'],
    [1005, '壹仟零伍元整'],
    [4500, '肆仟伍佰元整'],
    [4500.5, '肆仟伍佰元伍角'],
    [4500.05, '肆仟伍佰元零伍分'],
    [4500.56, '肆仟伍佰元伍角陆分'],
    [10000, '壹万元整'],
    [10005, '壹万零伍元整'],
    [100000000, '壹亿元整'],
    [100000005, '壹亿零伍元整'],
    [100050000, '壹亿零伍万元整'],
    [100005000, '壹亿零伍仟元整'],
    [-4500, '负肆仟伍佰元整'],
  ];
  for (const [val, exp] of rmbCases) {
    assert.equal(cv.formatRmbUpper(val), exp, `formatRmbUpper(${val})`);
    assert.equal(cv.formatContractAmountUpper(val, 'CNY'), exp);
  }
  assert.equal(cv.formatNumberWithCommas(4500), '4,500.00');
  assert.equal(cv.formatCurrencyAmount(4500, 'CNY'), '¥4,500.00');
  assert.equal(cv.formatCurrencyAmount(4500, 'USD'), 'USD 4,500.00');
  for (const cur of ['USD', 'EUR', 'PHP', 'HKD']) {
    const out = cv.formatContractAmountUpper(4500.56, cur);
    assert.ok(out.includes(cur) && out.includes('4,500.56'), out);
    assert.ok(out.includes('非人民币'), out);
    assert.ok(!/[元角分]/.test(out), `non-CNY must not contain 元角分: ${out}`);
    assert.ok(!/人民币[^）]*$/.test(out.replace('非人民币，不适用人民币大写', '')), out);
  }
});

test('3. Buyer/seller swap, strict taxId only, conservative paymentTerms & unclear tax notice', () => {
  const company = {
    company: '合成卖方公司',
    invoiceTitle: '合成卖方科技有限公司',
    taxId: '91000000000000001A',
    regAddress: '合成市卖方路 1 号',
    bankName: '合成银行卖方支行',
    bankAccount: '6222 1111 0000 0001',
    contact: '王经理',
    regPhone: '010-10000001',
  };
  const customerWithBizOnly = {
    name: '合成客户',
    invoiceTitle: '合成客户有限公司',
    bizLicense: '110108000009999', // must NEVER be used as taxId!
    regAddress: '合成市客户路 2 号',
    bankName: '合成客户银行',
    bankAccount: '6222 2222 0000 0002',
    contact: '李采购',
    phone: '13800000002',
  };
  const salesVars = cv.buildContractVariables({
    kind: '销售合同', partyType: 'customer', company, party: customerWithBizOnly,
    orders: [{ no: 'SO-1', date: '2026-12-30', paymentDays: 30, dueDate: '2027-01-29' }],
    currency: 'CNY', amount: 4500, netAmount: null, taxAmount: null,
  });
  assert.equal(salesVars.buyerName, '合成客户有限公司');
  assert.equal(salesVars.buyerTaxNo, ''); // bizLicense NOT inferred
  assert.equal(salesVars.buyerBankName, '合成客户银行');
  assert.equal(salesVars.sellerName, '合成卖方科技有限公司');
  assert.equal(salesVars.sellerTaxNo, '91000000000000001A');
  assert.equal(salesVars.sellerBankAccount, '6222 1111 0000 0001');
  assert.equal(salesVars.amountUpper, '肆仟伍佰元整');
  assert.equal(salesVars.paymentTerms, '账期 30 天（到期日 2027-01-29）');
  assert.equal(salesVars.netAmount, '未明确税务口径');
  assert.equal(salesVars.netAmountUpper, '未明确税务口径');
  assert.equal(salesVars.taxAmount, '未明确税务口径');
  assert.equal(salesVars.taxAmountUpper, '未明确税务口径');

  const supplier = {
    name: '合成供应商',
    invoiceTitle: '合成供应商有限公司',
    taxId: '91000000000000003C',
    regAddress: '合成市供应路 3 号',
    bankName: '合成供应银行',
    bankAccount: '6222 3333 0000 0003',
    contact: '赵销售',
    phone: '13900000003',
  };
  const purVars = cv.buildContractVariables({
    kind: '采购合同', partyType: 'supplier', company, party: supplier,
    orders: [{ no: 'PO-1', date: '2026-12-30', paymentDays: 0, dueDate: '2026-12-30' }],
    currency: 'USD', amount: 4500, netAmount: 4000, taxAmount: 500,
  });
  assert.equal(purVars.buyerName, '合成卖方科技有限公司');
  assert.equal(purVars.buyerTaxNo, '91000000000000001A');
  assert.equal(purVars.sellerName, '合成供应商有限公司');
  assert.equal(purVars.sellerTaxNo, '91000000000000003C');
  assert.equal(purVars.paymentTerms, ''); // 0-day default does NOT fabricate terms
  assert.ok(purVars.amountUpper.includes('USD 4,500.00'));
  assert.ok(purVars.netAmountUpper.includes('USD 4,000.00'));
  assert.ok(!/[元角分]/.test(purVars.amountUpper));

  // Multi-order conflicting paymentTerms
  const conflict = cv.resolveContractPaymentTerms([
    { no: 'SO-1', date: '2026-12-30', paymentDays: 15, dueDate: '2027-01-14' },
    { no: 'SO-2', date: '2026-12-30', paymentDays: 30, dueDate: '2027-01-29' },
  ]);
  assert.ok(conflict.includes('SO-1') && conflict.includes('SO-2') && conflict.includes('不一致'));
});

test('4. Repeated variables, merged cells & split inline tags in Word-pasted HTML tables', () => {
  const vars = cv.buildContractSampleVariables({ kind: '销售合同', companyName: '示例供方公司' });
  const rawHtml = `<table><tr><td colspan="2">需方：<span>{{buyer</span><span>Name}}</span></td><td rowspan="2">税号：{{buyerTaxNo}}</td></tr><tr><td>金额：{{amountFormatted}}</td><td>大写：{{amountUpper}}</td></tr><tr><td colspan="3">复核大写：{{amountUpper}} · 供方开户：{{sellerBankName}} / {{sellerBankAccount}}</td></tr></table>`;
  const sub = cr.substituteContractHtml(rawHtml, vars, { strict: true });
  assert.ok(sub.html.includes('需方：<span>示例客户有限公司</span>') || sub.html.includes('需方：示例客户有限公司'), sub.html);
  assert.ok(sub.html.includes('税号：91000000000000002B'), sub.html);
  assert.ok(sub.html.includes('¥4,500.00'), sub.html);
  const upperHits = (sub.html.match(/肆仟伍佰元整/g) || []).length;
  assert.equal(upperHits, 2, 'repeated amountUpper must render both occurrences');
  assert.ok(sub.html.includes('示例银行示例支行'), sub.html);
  assert.ok(sub.html.includes('colspan="2"') && sub.html.includes('rowspan="2"'), 'merged cells preserved');
});

test('5. Live HTTP/SQLite: vendor endpoint, meta API, sales/purchase CNY & USD, missing profiles, 200 rows & snapshot immutability', async t => {
  const h = await startServer(t);

  // Enable modules cleanly like a real full-feature ledger
  const setRes = await h.req('PUT', '/api/settings', {
    company: '合成星辰科技',
    invoiceTitle: '合成星辰科技有限公司',
    taxId: '91310000000000001X',
    regAddress: '合成市科技大道 100 号',
    regPhone: '021-10000001',
    bankName: '合成银行总行',
    bankAccount: '6222 8888 0000 0001',
    modules: ['dashboard', 'inventory', 'products', 'purchase', 'sales', 'parties', 'finance', 'reports', 'agri'],
    orderApprove: { sales: false, purchase: false },
  }, h.token);
  assert.equal(setRes.status, 200, JSON.stringify(setRes.body));

  // Vendor JS & meta API
  const vr = await fetch(h.base + '/vendor/contract-vars.js');
  assert.equal(vr.status, 200);
  assert.match(vr.headers.get('content-type') || '', /javascript/);
  const meta = await h.req('GET', '/api/contract-vars/meta', undefined, h.token);
  assert.equal(meta.status, 200, JSON.stringify(meta.body));
  assert.equal(meta.body.categories.length, 6);
  assert.ok(meta.body.variables.some(v => v.key === 'amountUpper'));
  assert.ok(HTML.includes('<script src="vendor/contract-vars.js"></script>'));

  const whRes = await h.req('POST', '/api/warehouses', { name: '测试主仓' }, h.token);
  const whId = whRes.body.id;
  const prodRes = await h.req('POST', '/api/products', { sku: 'CV-001', name: '标准阀体', unit: '件', price: 450, cost: 200 }, h.token);
  const custRes = await h.req('POST', '/api/customers', {
    name: '合成需方甲', invoiceTitle: '合成需方甲有限公司', taxId: '91310000000000002Y',
    regAddress: '合成市需方路 88 号', bankName: '合成商业银行需方支行', bankAccount: '6222 9999 0000 0002',
    contact: '周经理', phone: '13800001111', paymentDays: 30,
  }, h.token);
  const custNoTax = await h.req('POST', '/api/customers', {
    name: '合成空资料客户', bizLicense: '310101000009999', paymentDays: 0,
  }, h.token);
  const supRes = await h.req('POST', '/api/suppliers', {
    name: '合成外币供方乙', invoiceTitle: 'Sample Global Supplier Ltd', taxId: 'US-TAX-998877',
    regAddress: 'No.9 Export Park', bankName: 'Sample Intl Bank', bankAccount: '8888-7777-6666',
    contact: 'Lin', phone: '13900002222',
  }, h.token);

  // Create Word rich-text template using buyer/seller + uppercase + paymentTerms + deliveryTerm
  const tplRes = await h.req('POST', '/api/contract-tpls', {
    name: '通用购销富文本测试模板',
    kind: '通用合同',
    bodyFormat: 'richtext',
    bodyHtml: `<table><tr><td>需方：{{buyerName}}</td><td>税号：{{buyerTaxNo}}</td></tr><tr><td>供方：{{sellerName}}</td><td>税号：{{sellerTaxNo}}</td></tr><tr><td>供方开户行：{{sellerBankName}}</td><td>账号：{{sellerBankAccount}}</td></tr><tr><td>含税总额：{{amountFormatted}}</td><td>大写：{{amountUpper}}</td></tr><tr><td>未税：{{netAmount}} / 税额：{{taxAmount}}</td><td>未税大写：{{netAmountUpper}}</td></tr><tr><td>货期：{{deliveryTerm}}</td><td>付款条款：{{paymentTerms}}</td></tr></table>{{itemsTable}}<p>重复总额大写：{{amountUpper}}</p>`,
  }, h.token);
  assert.equal(tplRes.status, 200);
  const tplId = tplRes.body.id;

  // Sales order CNY 4500.00 (10 * 450)
  const soRes = await h.req('POST', '/api/orders/sales', {
    partyId: custRes.body.id, date: todayStr(), paymentDays: 30,
    deliveryTerm: '收到全款后3个工作日',
    currency: 'CNY',
    items: [{ productId: prodRes.body.id, qty: 10, price: 450, unit: '件' }],
  }, h.token);
  assert.equal(soRes.status, 200, JSON.stringify(soRes.body));

  // Preview + generate sales contract
  const pv = await h.req('POST', `/api/orders/sales/${soRes.body.id}/contract-preview`, { tplId }, h.token);
  assert.equal(pv.status, 200);
  assert.ok(pv.body.contentHtml.includes('合成需方甲有限公司'));
  assert.ok(pv.body.contentHtml.includes('91310000000000002Y'));
  assert.ok(pv.body.contentHtml.includes('合成星辰科技有限公司'));
  assert.ok(pv.body.contentHtml.includes('91310000000000001X'));
  assert.ok(pv.body.contentHtml.includes('合成银行总行'));
  assert.ok(pv.body.contentHtml.includes('6222 8888 0000 0001'));
  assert.ok(pv.body.contentHtml.includes('¥4,500.00'));
  assert.equal((pv.body.contentHtml.match(/肆仟伍佰元整/g) || []).length, 2);
  assert.ok(pv.body.contentHtml.includes('收到全款后3个工作日'));
  assert.ok(pv.body.contentHtml.includes('账期 30 天'));

  const gen = await h.req('POST', `/api/orders/sales/${soRes.body.id}/contracts`, {
    tplId, version: soRes.body.version || 0, idempotencyKey: 'cv-sales-gen-1',
    content: pv.body.content, contentFormat: 'richtext', contentHtml: pv.body.contentHtml,
  }, h.token);
  assert.equal(gen.status, 200);
  const ctId = gen.body.id;

  // Verify Word document HTML matches generated contentHtml
  const wordHtml = cr.buildContractWordDocumentHtml({
    title: gen.body.title, no: gen.body.no, date: gen.body.date, bodyHtml: gen.body.contentHtml,
  });
  assert.ok(wordHtml.includes('肆仟伍佰元整') && wordHtml.includes('91310000000000002Y'));

  // Missing-profile sales order (amount=0? use 1 * 0 or qty 1 price 0)
  const soEmpty = await h.req('POST', '/api/orders/sales', {
    partyId: custNoTax.body.id, date: todayStr(), paymentDays: 0,
    items: [{ productId: prodRes.body.id, qty: 1, price: 0, unit: '件' }],
  }, h.token);
  assert.equal(soEmpty.status, 200);
  const pvEmpty = await h.req('POST', `/api/orders/sales/${soEmpty.body.id}/contract-preview`, { tplId }, h.token);
  assert.equal(pvEmpty.status, 200);
  assert.ok(!pvEmpty.body.contentHtml.includes('310101000009999'), 'bizLicense must never leak as taxId');
  assert.ok(pvEmpty.body.contentHtml.includes('零元整'));
  assert.ok(pvEmpty.body.contentHtml.includes('未明确税务口径'));

  // Purchase order (CNY) via /api/contracts/from-documents -> buyer=company, seller=supplier
  const poRes = await h.req('POST', '/api/orders/purchase', {
    partyId: supRes.body.id, date: todayStr(), paymentDays: 0,
    currency: 'CNY',
    items: [{ productId: prodRes.body.id, qty: 5, price: 200, unit: '件' }],
  }, h.token);
  assert.equal(poRes.status, 200, JSON.stringify(poRes.body));
  const poCt = await h.req('POST', '/api/contracts/from-documents', {
    links: [{ kind: 'purchase', id: poRes.body.id }], kind: '采购合同', tplId, idempotencyKey: 'cv-po-gen-1',
  }, h.token);
  assert.equal(poCt.status, 200, JSON.stringify(poCt.body));
  assert.ok(poCt.body.contentHtml.includes('需方：合成星辰科技有限公司'));
  assert.ok(poCt.body.contentHtml.includes('供方：Sample Global Supplier Ltd'));
  assert.ok(poCt.body.contentHtml.includes('US-TAX-998877'));
  assert.ok(poCt.body.contentHtml.includes('壹仟元整'));

  // Snapshot immutability: mutate company & customer after contract generated & put 执行中
  const lockRes = await h.req('PUT', `/api/contracts/${ctId}`, {
    ...gen.body, status: '执行中', version: gen.body.version,
  }, h.token);
  assert.equal(lockRes.status, 200);
  await h.req('PUT', '/api/settings', { invoiceTitle: '已变更的新公司名', taxId: '91999999999999999Z' }, h.token);
  await h.req('PUT', `/api/customers/${custRes.body.id}`, { ...custRes.body, taxId: '91888888888888888W' }, h.token);
  const ctAfter = await h.req('GET', '/api/data', undefined, h.token);
  const locked = ctAfter.body.data.contracts.find(c => c.id === ctId);
  assert.ok(locked.contentHtml.includes('合成星辰科技有限公司'), 'historical contract keeps original company snapshot');
  assert.ok(locked.contentHtml.includes('91310000000000002Y'), 'historical contract keeps original customer taxId snapshot');
  assert.ok(!locked.contentHtml.includes('91999999999999999Z'));

  // 200-row long table with variables
  const longItems = Array.from({ length: 200 }, (_, i) => ({
    sku: `L-${String(i + 1).padStart(3, '0')}`, name: `长表商品${i + 1}`, spec: 'S', unit: '件', qty: 1, price: 10, amount: 10,
  }));
  const longTblHtml = cr.renderContractItemsTableHtml(longItems, { label: '元' });
  const longSub = cr.substituteContractHtml('<p>大写：{{amountUpper}}</p>{{itemsTable}}<p>再验：{{amountUpper}}</p>', cv.buildContractSampleVariables({ kind: '销售合同', companyName: '长表公司' }), { itemsTableHtml: longTblHtml, expectedItemCount: 200, strict: true });
  assert.equal((longSub.html.match(/肆仟伍佰元整/g) || []).length, 2);
  assert.equal((longSub.html.match(/<tr\b/gi) || []).length >= 202, true);
  assert.ok(whId);
});

test('6. Live HTTP/SQLite: foreign-currency (USD) sales contract never emits RMB uppercase', async t => {
  const h = await startServer(t);
  const setRes = await h.req('PUT', '/api/settings', {
    company: '合成出口科技',
    invoiceTitle: '合成出口科技有限公司',
    taxId: '91310000000000009Z',
    modules: ['dashboard', 'inventory', 'products', 'purchase', 'sales', 'parties', 'finance', 'reports', 'agri'],
    orderApprove: { sales: false, purchase: false },
    currency: { enabled: true, base: 'CNY', sales: 'USD', purchase: 'CNY', rate: 0.14 },
  }, h.token);
  assert.equal(setRes.status, 200, JSON.stringify(setRes.body));
  const prodRes = await h.req('POST', '/api/products', { sku: 'USD-001', name: 'Export Valve', unit: 'pcs', price: 200, cost: 80 }, h.token);
  const custRes = await h.req('POST', '/api/customers', { name: 'Overseas Buyer LLC', taxId: 'US-99-001', paymentDays: 15 }, h.token);
  const tplRes = await h.req('POST', '/api/contract-tpls', {
    name: '外币模板', kind: '销售合同', bodyFormat: 'richtext',
    bodyHtml: '<p>币种：{{currency}} · 总额：{{amountFormatted}} · 大写：{{amountUpper}} · 买方：{{buyerName}} · 卖方：{{sellerName}}</p>{{itemsTable}}',
  }, h.token);
  assert.equal(tplRes.status, 200);
  const soUsd = await h.req('POST', '/api/orders/sales', {
    partyId: custRes.body.id, date: todayStr(), paymentDays: 15, currency: 'USD',
    items: [{ productId: prodRes.body.id, qty: 5, price: 200, unit: 'pcs' }],
  }, h.token);
  assert.equal(soUsd.status, 200, JSON.stringify(soUsd.body));
  const pvUsd = await h.req('POST', `/api/orders/sales/${soUsd.body.id}/contract-preview`, { tplId: tplRes.body.id }, h.token);
  assert.equal(pvUsd.status, 200, JSON.stringify(pvUsd.body));
  assert.ok(pvUsd.body.contentHtml.includes('USD 1,000.00（非人民币，不适用人民币大写）'), pvUsd.body.contentHtml);
  assert.ok(!/[元角分]/.test(pvUsd.body.contentHtml), 'USD contract HTML must not contain RMB units');
  assert.ok(pvUsd.body.contentHtml.includes('Overseas Buyer LLC') && pvUsd.body.contentHtml.includes('合成出口科技有限公司'));
});

test('7. P2-1 Canonical cents rounding consistency across lowercase, formatted, and uppercase', () => {
  const cases = [
    [2.675, 'CNY', '2.68', '¥2.68', '贰元陆角捌分'],
    [-1.125, 'CNY', '-1.13', '-¥1.13', '负壹元壹角叁分'],
    [1.005, 'CNY', '1.01', '¥1.01', '壹元零壹分'],
    [-1.005, 'CNY', '-1.01', '-¥1.01', '负壹元零壹分'],
    [-0.001, 'CNY', '0.00', '¥0.00', '零元整'],
    [0, 'CNY', '0.00', '¥0.00', '零元整'],
    [4500, 'CNY', '4500.00', '¥4,500.00', '肆仟伍佰元整'],
    [4500.56, 'CNY', '4500.56', '¥4,500.56', '肆仟伍佰元伍角陆分'],
    [2.675, 'USD', '2.68', 'USD 2.68', 'USD 2.68（非人民币，不适用人民币大写）'],
    [-1.125, 'USD', '-1.13', '-USD 1.13', '-USD 1.13（非人民币，不适用人民币大写）'],
  ];
  for (const [val, cur, expFixed, expFmt, expUpper] of cases) {
    assert.equal(cv.formatCurrencyAmount(val, cur), expFmt, `formatCurrencyAmount(${val}, ${cur})`);
    assert.equal(cv.formatContractAmountUpper(val, cur), expUpper, `formatContractAmountUpper(${val}, ${cur})`);
    const vars = cv.buildContractVariables({
      kind: '销售合同', currency: cur,
      amount: val, netAmount: val, taxAmount: val, shippingFee: val, discount: val, deposit: val,
    });
    assert.equal(vars.amount, expFixed, `vars.amount(${val}, ${cur})`);
    assert.equal(vars.amountFormatted, expFmt, `vars.amountFormatted(${val}, ${cur})`);
    assert.equal(vars.amountUpper, expUpper, `vars.amountUpper(${val}, ${cur})`);
    assert.equal(vars.netAmount, expFixed);
    assert.equal(vars.netAmountUpper, expUpper);
    assert.equal(vars.taxAmount, expFixed);
    assert.equal(vars.taxAmountUpper, expUpper);
    assert.equal(vars.shippingFee, expFixed);
    assert.equal(vars.shippingFeeUpper, expUpper);
    assert.equal(vars.discount, expFixed);
    assert.equal(vars.discountUpper, expUpper);
    assert.equal(vars.deposit, expFixed);
    assert.equal(vars.depositUpper, expUpper);
  }
  assert.equal(cv.toCanonicalCents(2.675), 268);
  assert.equal(cv.toCanonicalCents(-1.125), -113);
  assert.equal(cv.toCanonicalCents(-0.001), 0);
  assert.equal(cr.toCanonicalCents(2.675), 268);
});

test('8. P2-2 Legacy partyAddress/partyPhone strictly match v3.2.1 without regAddress/regPhone fallback', () => {
  const company = { company: '本方公司', invoiceTitle: '本方有限公司', taxId: '91000000000000001A' };
  const custRegOnly = {
    name: '仅注册资料客户',
    invoiceTitle: '仅注册资料客户有限公司',
    address: '',
    phone: '',
    regAddress: '注册地址88号',
    regPhone: '010-88889999',
  };
  const vRegOnly = cv.buildContractVariables({
    kind: '销售合同', partyType: 'customer', company, party: custRegOnly, orderAddress: '', amount: 100,
  });
  // Legacy template tokens stay empty (exact v3.2.1 semantics)
  assert.equal(vRegOnly.partyAddress, '');
  assert.equal(vRegOnly.partyPhone, '');
  // New direction-aware tokens read regAddress / regPhone
  assert.equal(vRegOnly.buyerAddress, '注册地址88号');
  assert.equal(vRegOnly.buyerPhone, '010-88889999');

  // Side-by-side legacy vs new substitution output
  const legacyRendered = cr.substituteContractPlainText('地址：{{partyAddress}}|电话：{{partyPhone}}', vRegOnly).content;
  const newRendered = cr.substituteContractPlainText('地址：{{buyerAddress}}|电话：{{buyerPhone}}', vRegOnly).content;
  assert.equal(legacyRendered, '地址：|电话：');
  assert.equal(newRendered, '地址：注册地址88号|电话：010-88889999');

  // Customer with ordinary address/phone still populates both legacy and new
  const custOrdinary = {
    name: '普通资料客户',
    address: '收货地址66号',
    phone: '13800006666',
    regAddress: '注册地址99号',
    regPhone: '010-99990000',
  };
  const vOrd = cv.buildContractVariables({
    kind: '销售合同', partyType: 'customer', company, party: custOrdinary, orderAddress: '订单地址11号', amount: 100,
  });
  assert.equal(vOrd.partyAddress, '订单地址11号');
  assert.equal(vOrd.partyPhone, '13800006666');
  assert.equal(vOrd.buyerAddress, '注册地址99号');
  assert.equal(vOrd.buyerPhone, '13800006666');
});

test('9. P1 Direct contract create/edit (plain & rich table) resolves variables while templates preserve placeholders and locked snapshots stay immutable', async t => {
  const h = await startServer(t);
  const setRes = await h.req('PUT', '/api/settings', {
    company: '直建卖方',
    invoiceTitle: '直建卖方科技有限公司',
    taxId: '91310000000000077A',
    regAddress: '直建卖方路 77 号',
    regPhone: '021-77770001',
    bankName: '直建示范银行',
    bankAccount: '6222 7777 0000 0001',
    modules: ['dashboard', 'inventory', 'products', 'purchase', 'sales', 'parties', 'finance', 'reports', 'agri'],
    orderApprove: { sales: false, purchase: false },
  }, h.token);
  assert.equal(setRes.status, 200);

  const prodRes = await h.req('POST', '/api/products', { sku: 'DC-001', name: '直建测试阀', unit: '件', price: 450, cost: 200 }, h.token);
  const custRes = await h.req('POST', '/api/customers', {
    name: '直建客户甲', invoiceTitle: '直建客户甲有限公司', taxId: '91310000000000088B',
    regAddress: '直建客户路 88 号', bankName: '直建客户银行', bankAccount: '6222 8888 0000 0002',
    contact: '陈工', phone: '13800008888',
  }, h.token);
  const soRes = await h.req('POST', '/api/orders/sales', {
    partyId: custRes.body.id, date: todayStr(), paymentDays: 30,
    items: [{ productId: prodRes.body.id, qty: 10, price: 450, unit: '件' }],
  }, h.token);
  assert.equal(soRes.status, 200);

  // Template MUST keep raw placeholders for reuse
  const tplRes = await h.req('POST', '/api/contract-tpls', {
    name: '直建复用模板', kind: '销售合同', bodyFormat: 'text',
    body: '供方：{{sellerName}}，金额：{{amount}}，大写：{{amountUpper}}',
  }, h.token);
  assert.equal(tplRes.status, 200);
  assert.ok(tplRes.body.body.includes('{{sellerName}}') && tplRes.body.body.includes('{{amountUpper}}'), 'template must keep placeholders');

  // Direct plain-text POST /api/contracts (no template)
  const plainCreate = await h.req('POST', '/api/contracts', {
    title: '直建纯文本合同', kind: '销售合同', partyType: 'customer', partyId: custRes.body.id,
    partyName: custRes.body.name, orderKind: 'sales', orderId: soRes.body.id,
    amount: 4500, date: todayStr(), status: '草稿', contentFormat: 'text',
    content: '编号：{{no}}\n供方：{{sellerName}}\n需方：{{buyerName}}（{{buyerTaxNo}}）\n总额：{{amount}}（{{amountFormatted}}）\n大写：{{amountUpper}}\n手工条款：质保十二个月。',
  }, h.token);
  assert.equal(plainCreate.status, 200, JSON.stringify(plainCreate.body));
  assert.ok(!/\{\{[A-Za-z0-9_\u4e00-\u9fa5]+\}\}/.test(plainCreate.body.content), 'no raw placeholders in plain save: ' + plainCreate.body.content);
  assert.ok(plainCreate.body.content.includes(plainCreate.body.no));
  assert.ok(plainCreate.body.content.includes('直建卖方科技有限公司'));
  assert.ok(plainCreate.body.content.includes('直建客户甲有限公司'));
  assert.ok(plainCreate.body.content.includes('91310000000000088B'));
  assert.ok(plainCreate.body.content.includes('4500.00'));
  assert.ok(plainCreate.body.content.includes('¥4,500.00'));
  assert.ok(plainCreate.body.content.includes('肆仟伍佰元整'));
  assert.ok(plainCreate.body.content.includes('手工条款：质保十二个月。'));

  // Direct rich-text POST /api/contracts with table cells (no template)
  const richCreate = await h.req('POST', '/api/contracts', {
    title: '直建富文本合同', kind: '销售合同', partyType: 'customer', partyId: custRes.body.id,
    partyName: custRes.body.name, orderKind: 'sales', orderId: soRes.body.id,
    amount: 4500, date: todayStr(), status: '草稿', contentFormat: 'richtext',
    contentHtml: '<table><tr><td>编号：{{no}}</td><td>供方：{{sellerName}}</td></tr><tr><td>金额：{{amount}}</td><td>大写：{{amountUpper}}</td></tr></table><p>手工约定：验收后付款。</p>',
  }, h.token);
  assert.equal(richCreate.status, 200, JSON.stringify(richCreate.body));
  assert.ok(!/\{\{[A-Za-z0-9_\u4e00-\u9fa5]+\}\}/.test(richCreate.body.contentHtml), 'no raw placeholders in rich HTML: ' + richCreate.body.contentHtml);
  assert.ok(!/\{\{[A-Za-z0-9_\u4e00-\u9fa5]+\}\}/.test(richCreate.body.content), 'no raw placeholders in rich plain text');
  assert.ok(richCreate.body.contentHtml.includes('直建卖方科技有限公司'));
  assert.ok(richCreate.body.contentHtml.includes('4500.00'));
  assert.ok(richCreate.body.contentHtml.includes('肆仟伍佰元整'));
  assert.ok(richCreate.body.contentHtml.includes('手工约定：验收后付款。'));

  // Direct PUT /api/contracts/:id editing draft contract using clean draftSource with new variable + new amount -> 200
  const upd = await h.req('PUT', `/api/contracts/${plainCreate.body.id}`, {
    ...plainCreate.body, amount: 6789.5,
    content: plainCreate.body.draftSource + '\n补充银行：{{sellerBankName}}\n新金额大写：{{amountUpper}}',
  }, h.token);
  assert.equal(upd.status, 200, JSON.stringify(upd.body));
  assert.ok(!/\{\{[A-Za-z0-9_\u4e00-\u9fa5]+\}\}/.test(upd.body.content));
  assert.ok(upd.body.content.includes('直建示范银行'));
  assert.ok(upd.body.content.includes('陆仟柒佰捌拾玖元伍角'));
  assert.ok(upd.body.content.includes('手工条款：质保十二个月。'), 'manual clause preserved');
  assert.ok(!upd.body.content.includes('肆仟伍佰元整'), 'no stale amountUpper from previous version');

  // Sending already-resolved body with stale amount + new amount/variable must be blocked (409) unless confirmStaleValues=true
  const staleBlocked = await h.req('PUT', `/api/contracts/${plainCreate.body.id}`, {
    ...upd.body, amount: 9000,
    content: upd.body.content + '\n补充银行：{{sellerBankName}}',
  }, h.token);
  assert.equal(staleBlocked.status, 409, 'stale resolved amount text in mixed body must return 409');
  assert.ok(String(staleBlocked.body?.error || '').includes('陆仟柒佰捌拾玖元伍角'));

  // Re-fetch via /api/data confirms persisted resolved values
  const dataRes = await h.req('GET', '/api/data', undefined, h.token);
  const persistedPlain = dataRes.body.data.contracts.find(x => x.id === plainCreate.body.id);
  const persistedRich = dataRes.body.data.contracts.find(x => x.id === richCreate.body.id);
  assert.ok(persistedPlain.content.includes('陆仟柒佰捌拾玖元伍角'));
  assert.ok(persistedRich.contentHtml.includes('肆仟伍佰元整'));

  // Direct plain POST with {{itemsTable}} updates itemsTableIndices properly
  const tblCreate = await h.req('POST', '/api/contracts', {
    title: '直建带明细表合同', kind: '销售合同', partyType: 'customer', partyId: custRes.body.id,
    partyName: custRes.body.name, orderKind: 'sales', orderId: soRes.body.id,
    amount: 4500, date: todayStr(), status: '草稿', contentFormat: 'text',
    layout: { columns: 1, itemsTable: { version: 1, columns: [{ key: 'seq', label: '序号', visible: true, width: 10 }, { key: 'name', label: '商品名称', visible: true, width: 90 }] } },
    content: '附件：\n| 序号 | 名称 |\n| --- | --- |\n| 1 | 赠品 |\n\n商品：\n{{itemsTable}}',
  }, h.token);
  assert.equal(tblCreate.status, 200, JSON.stringify(tblCreate.body));
  assert.ok(tblCreate.body.content.includes('直建测试阀'));
  assert.deepEqual(tblCreate.body.layout?.itemsTableIndices, [1]);
});

test('10. Draft order switch re-renders cleanly (plain & rich) without stale customer/amount/deliveryTerm/currency; signed history immutable', async t => {
  const h = await startServer(t);
  await h.req('PUT', '/api/settings', {
    company: '切换测试公司',
    invoiceTitle: '切换测试科技有限公司',
    taxId: '91310000000000101A',
    modules: ['dashboard', 'inventory', 'products', 'purchase', 'sales', 'parties', 'finance', 'reports', 'agri'],
    orderApprove: { sales: false, purchase: false },
  }, h.token);
  const pA = (await h.req('POST', '/api/products', { sku: 'SW-A', name: '商品甲', unit: '件', price: 1000, cost: 500 }, h.token)).body;
  const pB = (await h.req('POST', '/api/products', { sku: 'SW-B', name: '商品乙', unit: '台', price: 2500, cost: 1200 }, h.token)).body;
  const cA = (await h.req('POST', '/api/customers', { name: '客户甲简称', invoiceTitle: '客户甲有限公司', taxId: '91310000000000201B' }, h.token)).body;
  const cB = (await h.req('POST', '/api/customers', { name: '客户乙简称', invoiceTitle: '客户乙贸易公司', taxId: '91310000000000202C' }, h.token)).body;
  const o1 = (await h.req('POST', '/api/orders/sales', { partyId: cA.id, date: todayStr(), deliveryTerm: '7天内', items: [{ productId: pA.id, qty: 1, price: 1000, unit: '件' }] }, h.token)).body;
  // Switch ledger to allow USD sales order creation
  await h.req('PUT', '/api/settings', { currency: { purchase: 'CNY', sales: 'USD', rate: 0.14 }, confirmLegacySalesFX: true }, h.token);
  const o2 = (await h.req('POST', '/api/orders/sales', { partyId: cB.id, date: todayStr(), currency: 'USD', deliveryTerm: '15天内', items: [{ productId: pB.id, qty: 1, price: 2500, unit: '台' }] }, h.token)).body;
  assert.equal(o2.currency, 'USD');

  // Plain-text draft created from CNY Order 1
  const draftPlain = (await h.req('POST', '/api/contracts', {
    title: '草稿切换测试', kind: '销售合同', partyType: 'customer', partyId: cA.id,
    partyName: cA.name, orderKind: 'sales', orderId: o1.id, currency: 'CNY',
    amount: 1000, date: todayStr(), status: '草稿', contentFormat: 'text',
    content: '需方：{{buyerName}}\n金额：{{amount}}（{{amountFormatted}}）\n大写：{{amountUpper}}\n货期：{{deliveryTerm}}\n{{itemsTable}}\n手工条款：违约金5%。',
  }, h.token)).body;
  assert.ok(draftPlain.content.includes('客户甲有限公司') && draftPlain.content.includes('7天内') && draftPlain.content.includes('商品甲'));
  assert.ok(draftPlain.draftSource && draftPlain.draftSource.includes('{{buyerName}}') && draftPlain.draftSource.includes('手工条款：违约金5%。'));

  // API-style order switch WITHOUT resending vars -> server MUST re-render from draftSource!
  const switchedPlain = (await h.req('PUT', `/api/contracts/${draftPlain.id}`, {
    ...draftPlain, partyId: cB.id, partyName: cB.name, orderKind: 'sales', orderId: o2.id, amount: 2500, currency: 'USD',
  }, h.token)).body;
  assert.equal(switchedPlain.currency, 'USD');
  assert.ok(switchedPlain.content.includes('客户乙贸易公司'), switchedPlain.content);
  assert.ok(switchedPlain.content.includes('2500.00') && switchedPlain.content.includes('USD 2,500.00'), switchedPlain.content);
  assert.ok(switchedPlain.content.includes('15天内') && switchedPlain.content.includes('商品乙'), switchedPlain.content);
  assert.ok(switchedPlain.content.includes('单价(USD)') && switchedPlain.content.includes('手工条款：违约金5%。'), switchedPlain.content);
  assert.ok(!switchedPlain.content.includes('客户甲') && !switchedPlain.content.includes('7天内') && !switchedPlain.content.includes('商品甲') && !switchedPlain.content.includes('1000.00'), 'no stale Order 1 data allowed: ' + switchedPlain.content);

  // Rich-text draft order switch via draftSourceHtml
  const draftRich = (await h.req('POST', '/api/contracts', {
    title: '富文本草稿切换', kind: '销售合同', partyType: 'customer', partyId: cA.id,
    partyName: cA.name, orderKind: 'sales', orderId: o1.id, currency: 'CNY',
    amount: 1000, date: todayStr(), status: '草稿', contentFormat: 'richtext',
    contentHtml: '<table><tr><td>需方：{{buyerName}}</td><td>货期：{{deliveryTerm}}</td></tr><tr><td>金额：{{amountFormatted}}</td><td>大写：{{amountUpper}}</td></tr></table><p>手工约定：包运费。</p>',
  }, h.token)).body;
  assert.ok(draftRich.draftSourceHtml && draftRich.draftSourceHtml.includes('{{buyerName}}'));
  const switchedRich = (await h.req('PUT', `/api/contracts/${draftRich.id}`, {
    ...draftRich, partyId: cB.id, partyName: cB.name, orderKind: 'sales', orderId: o2.id, amount: 2500, currency: 'USD',
  }, h.token)).body;
  assert.equal(switchedRich.currency, 'USD');
  assert.ok(switchedRich.contentHtml.includes('客户乙贸易公司') && switchedRich.contentHtml.includes('15天内') && switchedRich.contentHtml.includes('USD 2,500.00') && switchedRich.contentHtml.includes('手工约定：包运费。'));
  assert.ok(!switchedRich.contentHtml.includes('客户甲') && !switchedRich.contentHtml.includes('7天内'), 'no stale rich data allowed');

  // Switch draft to signed (执行中) and verify subsequent order/customer edits NEVER mutate historical contract
  const signed = (await h.req('PUT', `/api/contracts/${switchedPlain.id}`, {
    ...switchedPlain, status: '执行中',
  }, h.token)).body;
  assert.equal(signed.status, '执行中');
  const frozenContent = signed.content;
  const afterSign = (await h.req('PUT', `/api/contracts/${signed.id}`, {
    ...signed, partyId: cA.id, partyName: cA.name, orderId: o1.id, amount: 1000, currency: 'CNY',
  }, h.token)).body;
  assert.equal(afterSign.content, frozenContent, 'signed historical contract content must NOT be auto-rewritten from draftSource');
  assert.ok(afterSign.draftSource && afterSign.draftSource.includes('{{buyerName}}'), 'signed contract preserves draftSource lineage for template reuse');
});

test('11. Save-as-reusable-template keeps variables & manual clauses and never leaks concrete customer values', async t => {
  const h = await startServer(t);
  await h.req('PUT', '/api/settings', { company: '模板公司', modules: ['dashboard', 'inventory', 'products', 'sales', 'parties', 'finance', 'reports'] }, h.token);
  const cA = (await h.req('POST', '/api/customers', { name: '保密客户A', invoiceTitle: '保密客户A有限公司', taxId: '91310000000000901A' }, h.token)).body;
  const cC = (await h.req('POST', '/api/customers', { name: '新客户C', invoiceTitle: '新客户C有限公司', taxId: '91310000000000903C' }, h.token)).body;
  const signed = (await h.req('POST', '/api/contracts', {
    title: '已签来源合同', kind: '销售合同', partyType: 'customer', partyId: cA.id,
    partyName: cA.name, amount: 8800, date: todayStr(), status: '执行中', contentFormat: 'text',
    content: '需方：{{buyerName}}\n税号：{{buyerTaxNo}}\n金额：{{amountUpper}}\n手工条款：七天验收。',
  }, h.token)).body;
  assert.ok(signed.content.includes('保密客户A有限公司'));
  assert.ok(signed.draftSource && signed.draftSource.includes('{{buyerName}}') && !signed.draftSource.includes('保密客户A'));

  // Save reusable template from signed contract's clean draftSource lineage
  const tpl = (await h.req('POST', '/api/contract-tpls', {
    name: '干净复用模板', kind: '销售合同', bodyFormat: 'text', body: signed.draftSource,
    layout: { columns: 1 },
  }, h.token)).body;
  assert.ok(tpl.body.includes('{{buyerName}}') && tpl.body.includes('手工条款：七天验收。'));
  assert.ok(!tpl.body.includes('保密客户A') && !tpl.body.includes('8800'));

  // Applying that template to Customer C yields Customer C cleanly
  const cContract = (await h.req('POST', '/api/contracts', {
    title: '客户C新合同', kind: '销售合同', partyType: 'customer', partyId: cC.id,
    partyName: cC.name, amount: 300, date: todayStr(), status: '草稿', contentFormat: 'text',
    tplId: tpl.id, content: tpl.body,
  }, h.token)).body;
  assert.ok(cContract.content.includes('新客户C有限公司') && cContract.content.includes('叁佰元整') && cContract.content.includes('手工条款：七天验收。'));
  assert.ok(!cContract.content.includes('保密客户A'));
});

test('12. 1.005 canonical cents rounding parity across preview, contract save, DB, Word, and item tables', async t => {
  const h = await startServer(t);
  await h.req('PUT', '/api/settings', { company: '舍入公司', modules: ['dashboard', 'inventory', 'products', 'sales', 'parties', 'finance', 'reports'] }, h.token);
  const cust = (await h.req('POST', '/api/customers', { name: '舍入客户' }, h.token)).body;

  // 1) Shared UMD helper
  const previewVars = cv.buildContractVariables({ kind: '销售合同', currency: 'CNY', amount: 1.005 });
  assert.equal(previewVars.amount, '1.01');
  assert.equal(previewVars.amountFormatted, '¥1.01');
  assert.equal(previewVars.amountUpper, '壹元零壹分');

  // 2) Server saveContract (plain & rich)
  const plainSaved = (await h.req('POST', '/api/contracts', {
    title: '舍入纯文本', kind: '销售合同', partyType: 'customer', partyId: cust.id,
    partyName: cust.name, amount: 1.005, date: todayStr(), status: '草稿', contentFormat: 'text',
    content: '金额：{{amount}} / {{amountFormatted}} / {{amountUpper}}',
  }, h.token)).body;
  assert.equal(plainSaved.amount, 1.01);
  assert.equal(plainSaved.content, '金额：1.01 / ¥1.01 / 壹元零壹分');

  const richSaved = (await h.req('POST', '/api/contracts', {
    title: '舍入富文本', kind: '销售合同', partyType: 'customer', partyId: cust.id,
    partyName: cust.name, amount: 1.005, date: todayStr(), status: '草稿', contentFormat: 'richtext',
    contentHtml: '<p>{{amount}} | {{amountFormatted}} | {{amountUpper}}</p>',
  }, h.token)).body;
  assert.equal(richSaved.amount, 1.01);
  assert.ok(richSaved.contentHtml.includes('1.01 | ¥1.01 | 壹元零壹分'), richSaved.contentHtml);

  // 3) Backend item table formatting
  const mdTbl = cr.renderContractItemsTableMarkdown([{ name: '测试品', qty: 1, unit: '件', price: 1.005 }], { label: '元' });
  const htmlTbl = cr.renderContractItemsTableHtml([{ name: '测试品', qty: 1, unit: '件', price: 1.005 }], { label: '元' });
  assert.ok(mdTbl.includes('1.01') && !mdTbl.includes('1.00'), mdTbl);
  assert.ok(htmlTbl.includes('1.01') && !htmlTbl.includes('1.00'), htmlTbl);

  // 4) Persisted DB check
  const persisted = (await h.req('GET', '/api/data', undefined, h.token)).body.data.contracts.find(x => x.id === plainSaved.id);
  assert.equal(persisted.amount, 1.01);
  assert.equal(persisted.content, '金额：1.01 / ¥1.01 / 壹元零壹分');
});

test('13. Foreign-currency contract labels never hardcode 元; 52 variables & legacy compatibility intact', () => {
  // Confirm variable catalog count preserved (zero dropped variables)
  assert.ok(cv.CONTRACT_VARIABLE_CATALOG.length >= 52, 'expected >= 52 vars, got ' + cv.CONTRACT_VARIABLE_CATALOG.length);

  // Sample variables for USD must NOT hardcode 元
  const usdSample = cv.buildContractSampleVariables({ kind: '销售合同', currency: 'USD' });
  assert.equal(usdSample.currency, 'USD');
  assert.ok(!usdSample.items.includes('元'), 'USD sample items must not hardcode 元: ' + usdSample.items);
  assert.ok(usdSample.items.includes('USD'), usdSample.items);
  assert.ok(!usdSample.amountUpper.includes('肆仟伍佰元整'));

  // Dynamic amount label & currency display in index.html
  assert.ok(HTML.includes('id="ctAmtLbl"'), 'contract modal must use dynamic #ctAmtLbl');
  assert.ok(HTML.includes('money(r.amount, r.currency || \'CNY\')'), 'contracts list must format with r.currency');
  assert.ok(HTML.includes('money(x.amount,x.currency||c.currency||\'CNY\')'), 'agContractDesk must format with currency');
});

test('14. P1-1 Mixed manual+placeholder draft order switch warns/blocks 409 unless confirmStaleValues=true; pure placeholder returns 200', async t => {
  const h = await startServer(t);
  await h.req('PUT', '/api/settings', { company: '核对科技', modules: ['dashboard', 'inventory', 'products', 'sales', 'parties', 'finance', 'reports'], orderApprove: { sales: false, purchase: false } }, h.token);
  const prod = (await h.req('POST', '/api/products', { sku: 'MIX-1', name: '混编设备', unit: '台', price: 1000, cost: 500 }, h.token)).body;
  const cA = (await h.req('POST', '/api/customers', { name: '客户甲', invoiceTitle: '客户甲有限公司', taxId: '91310000000000111A', address: '地址甲' }, h.token)).body;
  const cB = (await h.req('POST', '/api/customers', { name: '客户乙', invoiceTitle: '客户乙有限公司', taxId: '91310000000000222B', address: '地址乙' }, h.token)).body;
  const o1 = (await h.req('POST', '/api/orders/sales', { partyId: cA.id, date: todayStr(), deliveryTerm: '7天内交付', items: [{ productId: prod.id, qty: 1, price: 1000, unit: '台' }] }, h.token)).body;
  const o2 = (await h.req('POST', '/api/orders/sales', { partyId: cB.id, date: todayStr(), deliveryTerm: '15天内交付', items: [{ productId: prod.id, qty: 2, price: 1250, unit: '台' }] }, h.token)).body;
  assert.ok(o1.id && o2.id, JSON.stringify({ o1, o2 }));

  // Mixed draft (plain): has {{buyerName}} placeholder AND literal old customer/deliveryTerm/amount
  const mixed = (await h.req('POST', '/api/contracts', {
    title: '混编草稿', kind: '销售合同', partyType: 'customer', partyId: cA.id,
    partyName: cA.name, orderKind: 'sales', orderId: o1.id, currency: 'CNY',
    amount: 1000, date: todayStr(), status: '草稿', contentFormat: 'text',
    content: '需方：{{buyerName}}\n金额：{{amountUpper}}\n特别约定：交付给客户甲有限公司，货期7天内交付，总价1,000.00。',
  }, h.token)).body;
  assert.ok(mixed.draftSource);

  // Switch order to o2 without confirmStaleValues -> 409 naming exact stale values
  const blocked = await h.req('PUT', `/api/contracts/${mixed.id}`, {
    ...mixed, partyId: cB.id, partyName: cB.name, orderKind: 'sales', orderId: o2.id, amount: 2500, currency: 'CNY',
    content: mixed.draftSource,
  }, h.token);
  assert.equal(blocked.status, 409);
  assert.ok(blocked.body.error.includes('客户甲'), blocked.body.error);
  assert.ok(blocked.body.error.includes('7天内交付'), blocked.body.error);

  // Switch order to o2 WITH confirmStaleValues: true -> 200 with staleWarnings
  const allowed = await h.req('PUT', `/api/contracts/${mixed.id}`, {
    ...mixed, partyId: cB.id, partyName: cB.name, orderKind: 'sales', orderId: o2.id, amount: 2500, currency: 'CNY',
    content: mixed.draftSource, confirmStaleValues: true,
  }, h.token);
  assert.equal(allowed.status, 200, JSON.stringify(allowed.body));
  assert.ok(Array.isArray(allowed.body.staleWarnings) && allowed.body.staleWarnings.length >= 2);
  assert.ok(allowed.body.content.includes('客户乙有限公司') && allowed.body.content.includes('贰仟伍佰元整'));
  assert.ok(allowed.body.content.includes('特别约定：交付给客户甲有限公司'), 'manual clause untouched on confirm');

  // Mixed draft (richtext)
  const mixedRich = (await h.req('POST', '/api/contracts', {
    title: '混编富文本', kind: '销售合同', partyType: 'customer', partyId: cA.id,
    partyName: cA.name, orderKind: 'sales', orderId: o1.id, currency: 'CNY',
    amount: 1000, date: todayStr(), status: '草稿', contentFormat: 'richtext',
    contentHtml: '<p>买方：{{buyerName}}</p><p>手写备注：联系客户甲确认7天内交付</p>',
  }, h.token)).body;
  const blockedRich = await h.req('PUT', `/api/contracts/${mixedRich.id}`, {
    ...mixedRich, partyId: cB.id, partyName: cB.name, orderKind: 'sales', orderId: o2.id, amount: 2500,
    contentHtml: mixedRich.draftSourceHtml,
  }, h.token);
  assert.equal(blockedRich.status, 409);
  assert.ok(blockedRich.body.error.includes('客户甲'));

  // Pure placeholder draft switches order cleanly with 200 and zero staleWarnings
  const pure = (await h.req('POST', '/api/contracts', {
    title: '纯变量草稿', kind: '销售合同', partyType: 'customer', partyId: cA.id,
    partyName: cA.name, orderKind: 'sales', orderId: o1.id, currency: 'CNY',
    amount: 1000, date: todayStr(), status: '草稿', contentFormat: 'text',
    content: '需方：{{buyerName}}\n货期：{{deliveryTerm}}\n金额：{{amountUpper}}',
  }, h.token)).body;
  const pureOk = await h.req('PUT', `/api/contracts/${pure.id}`, {
    ...pure, partyId: cB.id, partyName: cB.name, orderKind: 'sales', orderId: o2.id, amount: 2500,
    content: pure.draftSource,
  }, h.token);
  assert.equal(pureOk.status, 200, JSON.stringify(pureOk.body));
  assert.ok(!pureOk.body.staleWarnings || pureOk.body.staleWarnings.length === 0);
  assert.ok(pureOk.body.content.includes('客户乙有限公司') && pureOk.body.content.includes('15天内交付') && !pureOk.body.content.includes('客户甲'));
});

test('15. P1-2 detectTemplateConcreteValues catches concrete values even when {{...}} placeholders exist', () => {
  const snap = cr.buildContractSourceSnap({
    partyRec: { name: '保密甲', invoiceTitle: '保密甲科技有限公司', taxId: '91310000000000999X', address: '浦东张江88号', bankAccount: '6222021234567890' },
    partyName: '保密甲',
    orderRec: { no: 'SO-2026-0099', deliveryTerm: '10天内发货' },
    orderKind: 'sales',
    amount: 4500,
    currency: 'CNY',
    contractNo: 'HT-2026-0099',
  });
  // Mixed body containing placeholders AND concrete values
  const mixedText = '需方：{{buyerName}}\n金额：{{amountUpper}}\n附件约定：开往浦东张江88号，联系保密甲科技有限公司，税号91310000000000999X，参考单号SO-2026-0099，尾款肆仟伍佰元整，货期10天内发货。';
  const hits = cr.detectTemplateConcreteValues(mixedText, snap);
  const fields = hits.map(h => h.field);
  assert.ok(fields.includes('invoiceTitle'), JSON.stringify(hits));
  assert.ok(fields.includes('taxId'), JSON.stringify(hits));
  assert.ok(fields.includes('orderNo'), JSON.stringify(hits));
  assert.ok(fields.includes('deliveryTerm'), JSON.stringify(hits));
  assert.ok(fields.includes('amountUpper'), JSON.stringify(hits));
  assert.ok(fields.includes('address'), JSON.stringify(hits));

  // Pure placeholder body yields zero concrete hits
  const cleanHits = cr.detectTemplateConcreteValues('需方：{{buyerName}}\n税号：{{buyerTaxNo}}\n单号：{{orderNo}}\n金额：{{amountUpper}}', snap);
  assert.equal(cleanHits.length, 0);

  // Also ensure client #ctSaveAsTpl no longer skips check when placeholders exist
  assert.ok(!HTML.includes('if (!curHasVars && !c?.draftSourceHtml)'), 'richtext save-as-template must not skip concrete check when vars exist');
  assert.ok(!HTML.includes('if (!curHasVars && !c?.draftSource)'), 'plain save-as-template must not skip concrete check when vars exist');
  assert.ok(HTML.includes('detectTemplateConcreteValuesClient('), 'client must invoke detectTemplateConcreteValuesClient');
});

test('16. P1-3 Manual clause edit on resolved body clears stale draftSource/draftSourceHtml and is never reverted on later order switch', async t => {
  const h = await startServer(t);
  await h.req('PUT', '/api/settings', { company: '修订公司', modules: ['dashboard', 'inventory', 'products', 'sales', 'parties', 'finance', 'reports'], orderApprove: { sales: false, purchase: false } }, h.token);
  const prod = (await h.req('POST', '/api/products', { sku: 'EDIT-1', name: '修订品', unit: '件', price: 500, cost: 200 }, h.token)).body;
  const cA = (await h.req('POST', '/api/customers', { name: '客户A', invoiceTitle: '客户A有限公司' }, h.token)).body;
  const cB = (await h.req('POST', '/api/customers', { name: '客户B', invoiceTitle: '客户B有限公司' }, h.token)).body;
  const o1 = (await h.req('POST', '/api/orders/sales', { partyId: cA.id, date: todayStr(), items: [{ productId: prod.id, qty: 1, price: 500, unit: '件' }] }, h.token)).body;
  const o2 = (await h.req('POST', '/api/orders/sales', { partyId: cB.id, date: todayStr(), items: [{ productId: prod.id, qty: 2, price: 500, unit: '件' }] }, h.token)).body;
  assert.ok(o1.id && o2.id, JSON.stringify({ o1, o2 }));

  // Plain: create from template -> draftSource & draftSourceHash persisted
  const plain = (await h.req('POST', '/api/contracts', {
    title: '手工修订纯文本', kind: '销售合同', partyType: 'customer', partyId: cA.id,
    partyName: cA.name, orderKind: 'sales', orderId: o1.id, amount: 500, date: todayStr(), status: '草稿',
    contentFormat: 'text', content: '需方：{{buyerName}}\n条款：标准交付。',
  }, h.token)).body;
  assert.ok(plain.draftSource && plain.draftSourceHash);

  // User manually edits resolved body (no {{...}}) -> draftSource MUST be cleared, even if stale draftSource passed!
  const editedPlain = (await h.req('PUT', `/api/contracts/${plain.id}`, {
    ...plain,
    content: plain.content.replace('标准交付。', '手工协商：分两期验收交付。'),
    draftSource: plain.draftSource,
  }, h.token)).body;
  assert.ok(editedPlain.content.includes('手工协商：分两期验收交付。'));
  assert.equal(editedPlain.draftSource, undefined, 'stale draftSource must be cleared after manual edit');
  assert.equal(editedPlain.draftSourceHash, undefined);

  // Subsequent order switch (confirmStaleValues=true) must NOT revert manual clause!
  const afterSwitchPlain = (await h.req('PUT', `/api/contracts/${plain.id}`, {
    ...editedPlain, partyId: cB.id, partyName: cB.name, orderId: o2.id, amount: 1000, confirmStaleValues: true,
  }, h.token)).body;
  assert.ok(afterSwitchPlain.content.includes('手工协商：分两期验收交付。'), 'manual plain edit must survive later order switch');

  // Rich text: create -> manual clause edit -> draftSourceHtml cleared -> survives later order switch
  const rich = (await h.req('POST', '/api/contracts', {
    title: '手工修订富文本', kind: '销售合同', partyType: 'customer', partyId: cA.id,
    partyName: cA.name, orderKind: 'sales', orderId: o1.id, amount: 500, date: todayStr(), status: '草稿',
    contentFormat: 'richtext', contentHtml: '<p>买方：{{buyerName}}</p><p>条款：默认保修一年。</p>',
  }, h.token)).body;
  assert.ok(rich.draftSourceHtml && rich.draftSourceHtmlHash);

  const editedRich = (await h.req('PUT', `/api/contracts/${rich.id}`, {
    ...rich,
    contentHtml: rich.contentHtml.replace('默认保修一年。', '手工修订：保修三年含上门。'),
    draftSourceHtml: rich.draftSourceHtml,
  }, h.token)).body;
  assert.ok(editedRich.contentHtml.includes('手工修订：保修三年含上门。'));
  assert.equal(editedRich.draftSourceHtml, undefined, 'stale draftSourceHtml must be cleared after manual rich edit');
  assert.equal(editedRich.draftSourceHtmlHash, undefined);

  const afterSwitchRich = (await h.req('PUT', `/api/contracts/${rich.id}`, {
    ...editedRich, partyId: cB.id, partyName: cB.name, orderId: o2.id, amount: 1000, confirmStaleValues: true,
  }, h.token)).body;
  assert.ok(afterSwitchRich.contentHtml.includes('手工修订：保修三年含上门。'), 'manual rich edit must survive later order switch');
});

test('17. P1-4 SignBlock preserves manual flags & reopened draft manual address/date stay intact while auto party updates', () => {
  // Sanitizer preserves leftManual / rightManual on server
  const sanitized = cr.sanitizeContractSignBlock({
    enabled: true,
    leftTitle: '需方',
    rightTitle: '供方',
    rows: [
      { key: 'stamp', label: '盖章', left: '', right: '', isStamp: true },
      { key: 'unitName', label: '单位名称', left: '客户甲', right: '我方' },
      { key: 'address', label: '地址', left: '手工修改地址88号', right: '我方地址', leftManual: true },
      { key: 'signDate', label: '日期', left: '2026-12-25', right: '', leftManual: true },
    ],
  });
  const addrRow = sanitized.rows.find(r => r.key === 'address');
  const dateRow = sanitized.rows.find(r => r.key === 'signDate');
  const unitRow = sanitized.rows.find(r => r.key === 'unitName');
  assert.equal(addrRow.leftManual, true);
  assert.equal(dateRow.leftManual, true);
  assert.equal(unitRow.leftManual, undefined);

  // Client sanitizer & editor wiring preserve leftManual/rightManual and compute baseline from blank template (not curSignBlockCfg clone)
  assert.ok(HTML.includes('cfg.rows[i].leftManual = true'), 'editor must mark leftManual on manual edit');
  assert.ok(HTML.includes('cfg.rows[i].rightManual = true'), 'editor must mark rightManual on manual edit');
  assert.ok(HTML.includes('let lastAutoSignBlock = (c && curSignBlockCfg?.enabled) ? _computeAutoSignBlock('), 'openCt must compute baseline auto signBlock instead of cloning saved manual values');
  assert.ok(HTML.includes("if (row[side + 'Manual'] === true) return curVal;"), 'sync must preserve manually edited cells');
  assert.ok(HTML.includes('if (isManualSlot && curVal) return curVal;'), 'sync must preserve manual date/stamp entries');
});

test('18. R2: stale address/bankAccount detection, #ctSaveAsTpl ignores stale draftSource on rewritten body, signBlock *Manual non-leak', () => {
  // P1-1: detectStaleContractValues detects address and bankAccount changes (server & client parity)
  const prevSnap = cr.buildContractSourceSnap({
    partyRec: { name: '甲公司', regAddress: '旧街道88号', bankAccount: '6222000011112222' },
    amount: 1000, currency: 'CNY',
  });
  const nextSnap = cr.buildContractSourceSnap({
    partyRec: { name: '乙公司', regAddress: '新大道99号', bankAccount: '6222999988887777' },
    amount: 1000, currency: 'CNY',
  });
  const body = '甲方地址：旧街道88号，银行账号：6222000011112222。';
  const hits = cr.detectStaleContractValues(body, prevSnap, nextSnap);
  assert.ok(hits.some(h => (h.field === 'regAddress' || h.field === 'address') && h.oldValue === '旧街道88号' && h.suggestedVar === '{{buyerAddress}}/{{sellerAddress}}'), JSON.stringify(hits));
  assert.ok(hits.some(h => h.field === 'bankAccount' && h.oldValue === '6222000011112222' && h.suggestedVar === '{{buyerBankAccount}}/{{sellerBankAccount}}'), JSON.stringify(hits));

  // Client parity in index.html
  assert.ok(HTML.includes("field: 'address', label: '地址', oldValue: legacyOv"));
  assert.ok(HTML.includes("['bankAccount','银行账号','{{buyerBankAccount}}/{{sellerBankAccount}}']"));

  // P1-2: #ctSaveAsTpl checks current content matches saved content before reusing draftSource / draftSourceHtml
  assert.ok(HTML.includes('const reuseDraftSourceHtml = !curHasVars && !!c?.draftSourceHtml && curHtml.trim() === String(c?.contentHtml || \'\').trim();'));
  assert.ok(HTML.includes('const reuseDraftSource = !curHasVars && !!c?.draftSource && curText.trim() === String(c?.content || \'\').trim();'));

  // P1-3: sanitizeContractSignBlock strips *Manual on empty cells; materialize omits *Manual on auto-fill; #ctSaveAsTpl strips *Manual
  assert.ok(HTML.includes('rows: curSignBlockCfg.rows.map(({ leftManual: _lm, rightManual: _rm, ...r }) => ({ ...r, left: \'\', right: \'\' }))'));
  const cleanedEmpty = cr.sanitizeContractSignBlock({
    enabled: true,
    leftTitle: '需方',
    rightTitle: '供方',
    rows: [
      { key: 'address', label: '地址', left: '', right: '手工供方地址', leftManual: true, rightManual: true },
    ],
  });
  assert.equal(cleanedEmpty.rows[0].leftManual, undefined, 'empty left cell must NOT retain leftManual');
  assert.equal(cleanedEmpty.rows[0].rightManual, true, 'non-empty right cell keeps rightManual');

  const mat = cr.materializeContractSignBlock({
    enabled: true, leftTitle: '需方', rightTitle: '供方',
    rows: [{ key: 'address', label: '地址', left: '', right: '', leftManual: true, rightManual: true }],
  }, { kind: '销售合同', partyType: 'customer', company: { address: '我方新地址' }, party: { address: '客户A地址' } });
  assert.equal(mat.rows[0].left, '客户A地址');
  assert.equal(mat.rows[0].leftManual, undefined, 'auto-filled left cell must NOT inherit leftManual');
  assert.equal(mat.rows[0].right, '我方新地址');
  assert.equal(mat.rows[0].rightManual, undefined, 'auto-filled right cell must NOT inherit rightManual');
});

test('19. Z 2027-01-01 00:17: separate regAddress/contactAddress/orderAddress stale detection (plain & rich text HTTP + template concrete check)', async (t) => {
  // 1) Unit parity: distinct regAddress, contactAddress, orderAddress
  const prevSnap = cr.buildContractSourceSnap({
    partyRec: { name: '甲公司', regAddress: '上海市浦东新区注册路100号', address: '上海市静安区联系路200号' },
    orderRec: { no: 'SO-A1', address: '杭州市余杭区收货路88号' },
    amount: 1000, currency: 'CNY',
  });
  const nextDiffParty = cr.buildContractSourceSnap({
    partyRec: { name: '乙公司', regAddress: '深圳市南山区新注册路500号', address: '深圳市福田区新联系路600号' },
    orderRec: { no: 'SO-B1', address: '广州市天河区新收货路700号' },
    amount: 1000, currency: 'CNY',
  });
  const bodyAll3 = '需方注册地址：上海市浦东新区注册路100号；联系地址：上海市静安区联系路200号；交货地址：杭州市余杭区收货路88号。';
  const hitsAll = cr.detectStaleContractValues(bodyAll3, prevSnap, nextDiffParty);
  assert.ok(hitsAll.some(h => h.field === 'regAddress' && h.oldValue === '上海市浦东新区注册路100号'), JSON.stringify(hitsAll));
  assert.ok(hitsAll.some(h => h.field === 'contactAddress' && h.oldValue === '上海市静安区联系路200号'), JSON.stringify(hitsAll));
  assert.ok(hitsAll.some(h => h.field === 'orderAddress' && h.oldValue === '杭州市余杭区收货路88号'), JSON.stringify(hitsAll));

  // Only regAddress in body (even though orderAddress differed!) MUST still warn!
  const hitsRegOnly = cr.detectStaleContractValues('需方地址：上海市浦东新区注册路100号', prevSnap, nextDiffParty);
  assert.ok(hitsRegOnly.some(h => h.field === 'regAddress' && h.label === '注册地址' && h.oldValue === '上海市浦东新区注册路100号'), JSON.stringify(hitsRegOnly));

  // Same customer switching to Order A2 (regAddress unchanged, orderAddress changed):
  const nextSameParty = cr.buildContractSourceSnap({
    partyRec: { name: '甲公司', regAddress: '上海市浦东新区注册路100号', address: '上海市静安区联系路200号' },
    orderRec: { no: 'SO-A2', address: '杭州市滨江区新收货路99号' },
    amount: 1000, currency: 'CNY',
  });
  assert.equal(cr.detectStaleContractValues('需方地址：上海市浦东新区注册路100号', prevSnap, nextSameParty).length, 0, 'unchanged regAddress must NOT falsely warn');
  const hitsOrderChanged = cr.detectStaleContractValues('收货地址：杭州市余杭区收货路88号', prevSnap, nextSameParty);
  assert.ok(hitsOrderChanged.some(h => h.oldValue === '杭州市余杭区收货路88号'), JSON.stringify(hitsOrderChanged));

  // Template concrete value detection catches regAddress even when orderAddress differs
  const tplHits = cr.detectTemplateConcreteValues('甲方注册地：上海市浦东新区注册路100号', prevSnap);
  assert.ok(tplHits.some(h => h.field === 'regAddress' && h.value === '上海市浦东新区注册路100号'), JSON.stringify(tplHits));

  // Client parity in src/index.html
  assert.ok(HTML.includes("orderAddress: String(orderRec?.address || '').trim()"));
  assert.ok(HTML.includes("regAddress: String(partyRec?.regAddress || '').trim()"));
  assert.ok(HTML.includes("contactAddress: String(partyRec?.address || '').trim()"));
  assert.ok(HTML.includes("{ field: 'regAddress', label: '注册地址', suggestedVar: '{{buyerAddress}}/{{sellerAddress}}' }"));
  assert.ok(HTML.includes("function classifyContractAddressRoleClient("));

  // 2) Live HTTP server verification for BOTH plain-text and rich-text drafts
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', {
    company: '合成星辰科技',
    modules: ['dashboard', 'inventory', 'products', 'purchase', 'sales', 'parties', 'finance', 'reports'],
    orderApprove: { sales: false, purchase: false },
  }, token);
  const cA = (await req('POST', '/api/customers', {
    name: '甲客户公司', regAddress: '上海市浦东新区注册路100号', address: '上海市静安区联系路200号', phone: '13800001001',
  }, token)).body;
  const cB = (await req('POST', '/api/customers', {
    name: '乙客户公司', regAddress: '深圳市南山区新注册路500号', address: '深圳市福田区新联系路600号', phone: '13800001002',
  }, token)).body;
  const p = (await req('POST', '/api/products', { sku: 'ADDR-P1', name: '地址测试品', unit: '件', price: 500, cost: 200 }, token)).body;
  const soA = (await req('POST', '/api/orders/sales', {
    partyId: cA.id, date: todayStr(), address: '杭州市余杭区收货路88号', items: [{ productId: p.id, qty: 2, price: 500 }],
  }, token)).body;
  const soB = (await req('POST', '/api/orders/sales', {
    partyId: cB.id, date: todayStr(), address: '广州市天河区新收货路700号', items: [{ productId: p.id, qty: 2, price: 500 }],
  }, token)).body;

  // Pure-placeholder draft created using {{buyerAddress}} auto-refreshes cleanly on order switch
  const ctAuto = (await req('POST', '/api/contracts', {
    title: '纯占位符地址自动刷新', kind: '销售合同', orderKind: 'sales', orderId: soA.id,
    partyType: 'customer', partyId: cA.id, partyName: cA.name, amount: 1000, status: '草稿',
    contentFormat: 'text', content: '需方地址：{{buyerAddress}}',
  }, token)).body;
  assert.ok(ctAuto.content.includes('上海市浦东新区注册路100号'));
  const putAuto = await req('PUT', `/api/contracts/${ctAuto.id}`, {
    ...ctAuto, orderId: soB.id, orderNo: soB.no, partyId: cB.id, partyName: cB.name,
  }, token);
  assert.equal(putAuto.status, 200, JSON.stringify(putAuto.body));
  assert.ok(putAuto.body.content.includes('深圳市南山区新注册路500号'));

  // Plain-text manual draft containing literal regAddress (different from soA.address!) -> MUST 409 on switch!
  const ctPlainRes = await req('POST', '/api/contracts', {
    title: '纯文本地址切换测试', kind: '销售合同', orderKind: 'sales', orderId: soA.id,
    partyType: 'customer', partyId: cA.id, partyName: cA.name, amount: 1000, status: '草稿',
    contentFormat: 'text', content: '需方注册地址：上海市浦东新区注册路100号\n交货备注：保留手工条款。',
  }, token);
  assert.equal(ctPlainRes.status, 200, JSON.stringify(ctPlainRes.body));
  const ctPlain = ctPlainRes.body;

  // Switch order to soB without confirmStaleValues -> MUST 409 citing old regAddress!
  const putPlainBlock = await req('PUT', `/api/contracts/${ctPlain.id}`, {
    ...ctPlain, orderId: soB.id, orderNo: soB.no, partyId: cB.id, partyName: cB.name,
  }, token);
  assert.equal(putPlainBlock.status, 409, JSON.stringify(putPlainBlock));
  assert.match(putPlainBlock.body?.error || '', /注册地址.*上海市浦东新区注册路100号/);
  // Explicit confirmStaleValues -> 200, manual text NOT silently overwritten!
  const putPlainOk = await req('PUT', `/api/contracts/${ctPlain.id}`, {
    ...ctPlain, orderId: soB.id, orderNo: soB.no, partyId: cB.id, partyName: cB.name, confirmStaleValues: true,
  }, token);
  assert.equal(putPlainOk.status, 200, JSON.stringify(putPlainOk));
  assert.ok(putPlainOk.body.content.includes('上海市浦东新区注册路100号'), 'must not silently overwrite manual text');

  // Rich-text manual draft containing literal regAddress (different from soA.address!) -> MUST 409 on switch!
  const ctRichRes = await req('POST', '/api/contracts', {
    title: '富文本地址切换测试', kind: '销售合同', orderKind: 'sales', orderId: soA.id,
    partyType: 'customer', partyId: cA.id, partyName: cA.name, amount: 1000, status: '草稿',
    contentFormat: 'richtext', contentHtml: '<p>需方注册地址：上海市浦东新区注册路100号</p><p>保留手工条款。</p>',
  }, token);
  assert.equal(ctRichRes.status, 200, JSON.stringify(ctRichRes.body));
  const ctRich = ctRichRes.body;

  const putRichBlock = await req('PUT', `/api/contracts/${ctRich.id}`, {
    ...ctRich, orderId: soB.id, orderNo: soB.no, partyId: cB.id, partyName: cB.name,
  }, token);
  assert.equal(putRichBlock.status, 409, JSON.stringify(putRichBlock));
  assert.match(putRichBlock.body?.error || '', /注册地址.*上海市浦东新区注册路100号/);
  const putRichOk = await req('PUT', `/api/contracts/${ctRich.id}`, {
    ...ctRich, orderId: soB.id, orderNo: soB.no, partyId: cB.id, partyName: cB.name, confirmStaleValues: true,
  }, token);
  assert.equal(putRichOk.status, 200, JSON.stringify(putRichOk));
  assert.ok(putRichOk.body.contentHtml.includes('上海市浦东新区注册路100号'), 'must not silently overwrite manual rich text');
});

test('20. Z 2027-01-01 07:31: same-customer orderAddress === contactAddress role-aware stale detection (plain, rich, table, ambiguous, no false positive)', async (t) => {
  const vm = (await import('node:vm')).default;
  const extractFn = name => {
    const start = HTML.indexOf(`function ${name}(`);
    assert.ok(start > 0, `missing ${name}`);
    let i = HTML.indexOf('{', start), d = 0;
    for (; i < HTML.length; i++) {
      const ch = HTML[i];
      if (ch === '{') d++; else if (ch === '}') { d--; if (!d) return HTML.slice(start, i + 1); }
    }
    throw new Error('unterminated ' + name);
  };
  const clientCtx = vm.createContext({ globalThis: {} });
  vm.runInContext([
    extractFn('stripContractPlaceholdersClient'),
    extractFn('classifyContractAddressRoleClient'),
    extractFn('detectStaleContractValuesClient'),
  ].join('\n'), clientCtx);
  const detectClient = clientCtx.detectStaleContractValuesClient;

  // Same customer: contactAddress === old orderAddress ('杭州市余杭区一号仓'), regAddress distinct, new order goes to '苏州市工业园区二号仓'
  const cPrev = cr.buildContractSourceSnap({
    partyRec: { name: '同客公司', regAddress: '上海市浦东新区注册路100号', address: '杭州市余杭区一号仓' },
    orderRec: { no: 'SO-WH1', address: '杭州市余杭区一号仓' },
    amount: 1000, currency: 'CNY',
  });
  const cNext = cr.buildContractSourceSnap({
    partyRec: { name: '同客公司', regAddress: '上海市浦东新区注册路100号', address: '杭州市余杭区一号仓' },
    orderRec: { no: 'SO-WH2', address: '苏州市工业园区二号仓' },
    amount: 1000, currency: 'CNY',
  });

  const checkBoth = (label, text, assertFn) => {
    const sHits = cr.detectStaleContractValues(text, cPrev, cNext);
    const cHits = detectClient(text, cPrev, cNext);
    assertFn('server ' + label, sHits);
    assertFn('client ' + label, cHits);
  };

  // Explicit delivery address in plain text -> HIT orderAddress
  checkBoth('plain 交货地址', '交货地址：杭州市余杭区一号仓', (lbl, hits) => {
    assert.ok(hits.some(h => h.field === 'orderAddress' && h.label === '订单交货地址' && h.oldValue === '杭州市余杭区一号仓' && !h.ambiguousRole), `${lbl}: ${JSON.stringify(hits)}`);
  });
  // Rich-text table (| cell separator via extractPlainTextFromHtml AND \t from innerText) -> HIT orderAddress
  const tablePlain = cr.extractPlainTextFromHtml('<table><tr><td>交货地址</td><td>杭州市余杭区一号仓</td></tr></table>');
  checkBoth('table pipe 交货地址', tablePlain, (lbl, hits) => {
    assert.ok(hits.some(h => h.field === 'orderAddress' && h.label === '订单交货地址' && h.oldValue === '杭州市余杭区一号仓'), `${lbl}: ${JSON.stringify(hits)}`);
  });
  checkBoth('table tab 收货地点', '收货地点\t杭州市余杭区一号仓', (lbl, hits) => {
    assert.ok(hits.some(h => h.field === 'orderAddress' && h.oldValue === '杭州市余杭区一号仓'), `${lbl}: ${JSON.stringify(hits)}`);
  });
  // Generic/ambiguous '需方地址：' & bare address -> HIT with ambiguousRole=true
  checkBoth('generic 需方地址', '需方地址：杭州市余杭区一号仓', (lbl, hits) => {
    assert.ok(hits.some(h => h.field === 'orderAddress' && h.ambiguousRole === true && /人工核对/.test(h.label) && /联系地址/.test(h.label)), `${lbl}: ${JSON.stringify(hits)}`);
  });
  checkBoth('bare address', '合同履行地点见附件，杭州市余杭区一号仓。', (lbl, hits) => {
    assert.ok(hits.some(h => h.field === 'orderAddress' && h.ambiguousRole === true && h.oldValue === '杭州市余杭区一号仓'), `${lbl}: ${JSON.stringify(hits)}`);
  });
  // Both 联系地址 and 交货地址 still pointing to 一号仓 -> HIT orderAddress
  checkBoth('both contact & delivery', '联系地址：杭州市余杭区一号仓\n交货地址：杭州市余杭区一号仓', (lbl, hits) => {
    assert.ok(hits.some(h => h.field === 'orderAddress' && h.label === '订单交货地址' && !h.ambiguousRole), `${lbl}: ${JSON.stringify(hits)}`);
  });
  // Already updated delivery address while 联系地址 stays 一号仓 -> NO HIT!
  checkBoth('only contactAddress remains', '联系地址：杭州市余杭区一号仓\n交货地址：苏州市工业园区二号仓', (lbl, hits) => {
    assert.equal(hits.length, 0, `${lbl} false positive: ${JSON.stringify(hits)}`);
  });
  // Unchanged regAddress only -> NO HIT!
  checkBoth('unchanged regAddress', '注册地址：上海市浦东新区注册路100号', (lbl, hits) => {
    assert.equal(hits.length, 0, `${lbl} false positive: ${JSON.stringify(hits)}`);
  });
  // Legacy snapshot without typed fields still falls back cleanly
  const legPrev = { address: '旧综合地址88号' };
  const legNext = { address: '新综合地址99号' };
  for (const [lbl, hits] of [
    ['server legacy fallback', cr.detectStaleContractValues('地址：旧综合地址88号', legPrev, legNext)],
    ['client legacy fallback', detectClient('地址：旧综合地址88号', legPrev, legNext)],
  ]) {
    assert.ok(hits.some(h => h.field === 'address' && h.oldValue === '旧综合地址88号'), `${lbl}: ${JSON.stringify(hits)}`);
  }

  // Live HTTP/SQLite end-to-end verification (same customer, switching SO-WH1 -> SO-WH2)
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', {
    company: '合成星辰科技',
    modules: ['dashboard', 'inventory', 'products', 'purchase', 'sales', 'parties', 'finance', 'reports'],
    orderApprove: { sales: false, purchase: false },
  }, token);
  const cust = (await req('POST', '/api/customers', {
    name: '同址核对客户', regAddress: '上海市浦东新区注册路100号', address: '杭州市余杭区一号仓', phone: '13800007310',
  }, token)).body;
  const p = (await req('POST', '/api/products', { sku: 'ADDR-SAME-P1', name: '同址测试品', unit: '件', price: 500, cost: 200 }, token)).body;
  const so1 = (await req('POST', '/api/orders/sales', {
    partyId: cust.id, date: todayStr(), address: '杭州市余杭区一号仓', items: [{ productId: p.id, qty: 2, price: 500 }],
  }, token)).body;
  const so2 = (await req('POST', '/api/orders/sales', {
    partyId: cust.id, date: todayStr(), address: '苏州市工业园区二号仓', items: [{ productId: p.id, qty: 2, price: 500 }],
  }, token)).body;

  // 1) Pure placeholder {{partyAddress}} auto-refreshes cleanly with 200
  const ctAuto = (await req('POST', '/api/contracts', {
    title: '占位符交货地址刷新', kind: '销售合同', orderKind: 'sales', orderId: so1.id,
    partyType: 'customer', partyId: cust.id, partyName: cust.name, amount: 1000, status: '草稿',
    contentFormat: 'text', content: '交货地址：{{partyAddress}}',
  }, token)).body;
  assert.ok(ctAuto.content.includes('杭州市余杭区一号仓'));
  const putAuto = await req('PUT', `/api/contracts/${ctAuto.id}`, { ...ctAuto, orderId: so2.id, orderNo: so2.no }, token);
  assert.equal(putAuto.status, 200, JSON.stringify(putAuto.body));
  assert.ok(putAuto.body.content.includes('苏州市工业园区二号仓'));

  // 2) Plain-text draft with literal 交货地址：一号仓 -> 409 without confirm, 200 preserving clause with confirm
  const ctPlain = (await req('POST', '/api/contracts', {
    title: '纯文本同址交货切换', kind: '销售合同', orderKind: 'sales', orderId: so1.id,
    partyType: 'customer', partyId: cust.id, partyName: cust.name, amount: 1000, status: '草稿',
    contentFormat: 'text', content: '交货地址：杭州市余杭区一号仓\n特别约定：保留手工条款。',
  }, token)).body;
  const putPlainBlk = await req('PUT', `/api/contracts/${ctPlain.id}`, { ...ctPlain, orderId: so2.id, orderNo: so2.no }, token);
  assert.equal(putPlainBlk.status, 409, JSON.stringify(putPlainBlk));
  assert.match(putPlainBlk.body?.error || '', /订单交货地址.*杭州市余杭区一号仓/);
  const putPlainOk = await req('PUT', `/api/contracts/${ctPlain.id}`, { ...ctPlain, orderId: so2.id, orderNo: so2.no, confirmStaleValues: true }, token);
  assert.equal(putPlainOk.status, 200, JSON.stringify(putPlainOk));
  assert.ok(putPlainOk.body.content.includes('杭州市余杭区一号仓'), 'must preserve manual plain clause');

  // 3) Rich-text paragraph draft -> 409 without confirm, 200 preserving manual rich HTML with confirm
  const ctRichP = (await req('POST', '/api/contracts', {
    title: '富文本段落同址交货切换', kind: '销售合同', orderKind: 'sales', orderId: so1.id,
    partyType: 'customer', partyId: cust.id, partyName: cust.name, amount: 1000, status: '草稿',
    contentFormat: 'richtext', contentHtml: '<p>交货地址：杭州市余杭区一号仓</p><p>保留手工条款。</p>',
  }, token)).body;
  const putRichPBlk = await req('PUT', `/api/contracts/${ctRichP.id}`, { ...ctRichP, orderId: so2.id, orderNo: so2.no }, token);
  assert.equal(putRichPBlk.status, 409, JSON.stringify(putRichPBlk));
  assert.match(putRichPBlk.body?.error || '', /订单交货地址.*杭州市余杭区一号仓/);
  const putRichPOk = await req('PUT', `/api/contracts/${ctRichP.id}`, { ...ctRichP, orderId: so2.id, orderNo: so2.no, confirmStaleValues: true }, token);
  assert.equal(putRichPOk.status, 200, JSON.stringify(putRichPOk));
  assert.ok(putRichPOk.body.contentHtml.includes('杭州市余杭区一号仓'), 'must preserve manual rich paragraph');

  // 4) Rich-text table draft -> 409 without confirm, 200 with confirm
  const ctRichT = (await req('POST', '/api/contracts', {
    title: '富文本表格同址收货切换', kind: '销售合同', orderKind: 'sales', orderId: so1.id,
    partyType: 'customer', partyId: cust.id, partyName: cust.name, amount: 1000, status: '草稿',
    contentFormat: 'richtext', contentHtml: '<table><tr><td>收货地址</td><td>杭州市余杭区一号仓</td></tr></table>',
  }, token)).body;
  const putRichTBlk = await req('PUT', `/api/contracts/${ctRichT.id}`, { ...ctRichT, orderId: so2.id, orderNo: so2.no }, token);
  assert.equal(putRichTBlk.status, 409, JSON.stringify(putRichTBlk));
  assert.match(putRichTBlk.body?.error || '', /订单交货地址.*杭州市余杭区一号仓/);
  const putRichTOk = await req('PUT', `/api/contracts/${ctRichT.id}`, { ...ctRichT, orderId: so2.id, orderNo: so2.no, confirmStaleValues: true }, token);
  assert.equal(putRichTOk.status, 200, JSON.stringify(putRichTOk));
  assert.ok(putRichTOk.body.contentHtml.includes('杭州市余杭区一号仓'));

  // 5) Ambiguous plain-text 需方地址：一号仓 -> 409 prompting manual review
  const ctAmb = (await req('POST', '/api/contracts', {
    title: '泛称地址人工核对', kind: '销售合同', orderKind: 'sales', orderId: so1.id,
    partyType: 'customer', partyId: cust.id, partyName: cust.name, amount: 1000, status: '草稿',
    contentFormat: 'text', content: '需方地址：杭州市余杭区一号仓',
  }, token)).body;
  const putAmbBlk = await req('PUT', `/api/contracts/${ctAmb.id}`, { ...ctAmb, orderId: so2.id, orderNo: so2.no }, token);
  assert.equal(putAmbBlk.status, 409, JSON.stringify(putAmbBlk));
  assert.match(putAmbBlk.body?.error || '', /人工核对.*杭州市余杭区一号仓/);

  // 6) Unchanged contactAddress only (delivery already updated to 二号仓) -> 200 without false warning
  const ctClean = (await req('POST', '/api/contracts', {
    title: '仅联系地址未变更', kind: '销售合同', orderKind: 'sales', orderId: so1.id,
    partyType: 'customer', partyId: cust.id, partyName: cust.name, amount: 1000, status: '草稿',
    contentFormat: 'text', content: '联系地址：杭州市余杭区一号仓\n交货地址：苏州市工业园区二号仓',
  }, token)).body;
  const putCleanOk = await req('PUT', `/api/contracts/${ctClean.id}`, { ...ctClean, orderId: so2.id, orderNo: so2.no }, token);
  assert.equal(putCleanOk.status, 200, JSON.stringify(putCleanOk));
});

