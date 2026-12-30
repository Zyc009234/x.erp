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
