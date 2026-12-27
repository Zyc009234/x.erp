import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { installCurrencyUI } from './helpers/currency-ui.mjs';

const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
const esc = x => String(x ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
const sum = (xs, f) => xs.reduce((n, x) => n + f(x), 0);
const byId = (xs, id) => xs.find(x => x.id === id);
function source(name) {
  const start = html.search(new RegExp('^(?:async )?function ' + name + '\\(', 'm'));
  assert.ok(start >= 0, name);
  const rest = html.slice(start), end = rest.slice(1).search(/\n(?:function |async function |const [A-Za-z]|let [A-Za-z]|\/\* =)/);
  return end < 0 ? rest : rest.slice(0, end + 1);
}
function run(names, ctx, currency = false) {
  vm.createContext(ctx); if (currency) installCurrencyUI(ctx);
  vm.runInContext(names.map(source).join('\n'), ctx); return ctx;
}

test('07 sales deposits appear as positive receipts and produce a printable receipt with the actual currency', () => {
  const f = { id: 'f', ref: 'SO1', category: '销售定金', currency: 'PHP', amount: 200, date: '2026-12-10', note: '定金' };
  const order = { id: 'o', no: 'SO1', customerId: 'c', currency: 'PHP', received: 200 };
  let printed;
  const ctx = { db: { settings: { company: '店铺' }, finance: [f], sales: [order], salesReturns: [] },
    ORD: { sales: { db: 'sales', party: 'customers', payWord: '收款', partyLabel: '客户', paidKey: 'received' }, salesReturn: { db: 'salesReturns' } },
    partyName: () => '客户甲', esc, byId, prefs: {}, acctName: () => '银行', orderTotal: () => 1000,
    fmtTime: () => '12:00', printFrame: (...args) => printed = args };
  run(['payRows', 'payPrint'], ctx, true);
  vm.runInContext(html.match(/^const PAY_CATS = .*$/m)[0], ctx);
  const rows = ctx.payRows('sales'); assert.equal(rows.length, 1); assert.equal(rows[0].sign, 1); assert.equal(rows[0].word, '定金');
  ctx.payPrint('sales', 'f'); assert.match(printed[0], /收款单/); assert.match(printed[1], /PHP ₱200.00/); assert.match(printed[1], /客户甲/);
});

test('10 merged supplier picker includes customer suppliers and keeps procurement report names intact', () => {
  let button, form, viewed;
  const start = html.indexOf("    if(current()==='finance'){") , end = html.indexOf("    if(current()==='products'", start);
  const ctx = { current: () => 'finance', ui: { finTab: 'pay' }, db: { suppliers: [{ id: 's', name: '供应商' }], customers: [{ id: 'c', name: '兼营客户' }] },
    byId, $: selector => selector.includes('page-head') ? { prepend() {} } : { append: x => button = x },
    document: { createElement: () => ({}) }, uxBankPage() {}, formModal: o => form = o, partyPaymentView: (...args) => viewed = args };
  vm.createContext(ctx); vm.runInContext(html.slice(start, end), ctx); button.onclick();
  assert.deepEqual(Array.from(form.fields[0].opts, x => x[0]), ['s', 'c']); form.onSubmit({ partyId: 'c' }); assert.deepEqual(viewed, ['suppliers', 'c']);
  const nodes = {}; let cfg;
  Object.assign(ctx, { canCost: () => true, isPersonalRpt: () => false, can: () => true, toast() {}, today: () => '2026-12-10', monthKey: s => s.slice(0, 7),
    sum, prodLabel: p => p.name, prodOf: () => ({ name: '商品' }), esc, num: x => x, money: x => x, pageHead: () => '', rptTabs: () => '',
    mountList: (key, c) => cfg = c, $: id => nodes[id] ??= {}, ui: { uxProcurementRange: { from: '2026-12-01', to: '2026-12-10', group: 'supplier' } } });
  Object.assign(ctx.db, { purchases: [{ id: 'p', date: '2026-12-10', supplierId: 'c', status: '已入库', items: [{ productId: 'x', qty: 1, price: 5 }] }], purchaseReturns: [] });
  vm.runInContext(['uxSplitCents', 'uxProcurementRows', 'uxProcurementReport'].map(source).join('\n'), ctx); ctx.uxProcurementReport();
  assert.equal(cfg.columns[0].r(cfg.rows()[0]), '兼营客户');
});

test('09 purchase form fills customer-supplier terms instead of explicitly sending a zero-day override', () => {
  const nodes = { '#oParty': { value: 'c', addEventListener: (_, fn) => nodes.change = fn }, '#ux_paymentDays': {}, '#ux_dueDate': {} };
  const ctx = { kind: 'purchase', o: null, ORD: { purchase: { party: 'suppliers' } }, db: { suppliers: [], customers: [{ id: 'c', paymentDays: 30 }] },
    byId, $: id => nodes[id] };
  vm.createContext(ctx); vm.runInContext(html.match(/^const partyById = .*$/m)[0], ctx);
  const _s = html.indexOf('    const partyChanged = () => {'), _e = html.indexOf("\n    $('#oParty').addEventListener('change', partyChanged);", _s);
  ctx.isEdit = false; ctx._lastEnhParty = ''; ctx.toast = () => {}; ctx.$$ = () => [];
  vm.runInContext(html.slice(_s, _e) + '; partyChanged();', ctx); assert.equal(nodes['#ux_paymentDays'].value, 30);
  assert.equal(nodes['#ux_dueDate'].value, '');
});

test('12 selecting an import file only previews escaped contents; explicit confirmation writes once and read errors clear pending data', async () => {
  const nodes = Object.fromEntries(['#docTpl', '#docFile', '#docConfirm', '#docImportRes'].map(id => [id, {}]));
  let modal, writes = 0, failRead = false;
  const ctx = { modalHead: () => '', openModal: h => modal = h, ic: () => '', $: id => nodes[id], downloadDocTemplate() {}, busy() {}, esc,
    readSheet: async () => { if (failRead) throw Error('文件损坏'); return [{ doc: '<img>', dir: 'in', sku: 'S1', qty: 0.5, price: 3 }]; },
    docSheetToRows: x => x, api: async () => { writes++; return { docs: 1, rows: [{}], numbers: ['RK1'] }; }, reload: async () => {}, render() {} };
  run(['docImportOpen'], ctx); await ctx.docImportOpen(); assert.match(modal, /确认导入/);
  const event = { target: { files: [{ name: '<script>.xlsx' }], value: 'file' } };
  await nodes['#docFile'].onchange(event); assert.equal(writes, 0); assert.equal(nodes['#docConfirm'].disabled, false);
  assert.match(nodes['#docImportRes'].innerHTML, /&lt;img>/); assert.doesNotMatch(nodes['#docImportRes'].innerHTML, /<script>/);
  await nodes['#docConfirm'].onclick(); await nodes['#docConfirm'].onclick(); assert.equal(writes, 1);
  await nodes['#docFile'].onchange(event); failRead = true; await nodes['#docFile'].onchange(event);
  assert.equal(nodes['#docConfirm'].disabled, true); await nodes['#docConfirm'].onclick(); assert.equal(writes, 1);
});

for (const code of ['PHP', 'CNY']) test('13 mixed payment uses order currency for due, totals and completion: ' + code, async () => {
  const nodes = {}; let rendered, message;
  const o = { id: 'o', no: 'SO1', currency: code };
  const ctx = { db: { settings: { currency: { sales: 'PHP', purchase: 'CNY', cnyToPhp: 8 } }, sales: [o] }, ORD: { sales: { db: 'sales' } },
    byId, unpaidOf: () => 400, acctDefault: () => 'bank', acctOpts: () => [['bank', '银行']], uid: () => 'id', modalHead: x => x,
    openModal: h => rendered = h, today: () => '2026-12-10', esc, $: id => nodes[id] ??= { value: id === '#uxPayDiscount' ? '0' : '2026-12-10' },
    $$: selector => selector === '#uxPayRows>div' ? [{ querySelector: q => ({ value: q === 'select' ? 'bank' : q === '[data-amount]' ? '400' : '' }) }] : [],
    uxPaymentSummary: () => ({ paid: 400, discount: 0, remaining: 0, change: 0 }), api: async () => ({ changeCents: 80 }),
    reload: async () => {}, render() {}, closeModal() {}, toast: x => message = x };
  run(['uxMixedPayment'], ctx, true); ctx.uxMixedPayment('sales', 'o');
  const symbol = code === 'PHP' ? '₱' : '¥'; assert.ok(rendered.includes(symbol + '400.00')); assert.ok(nodes['#uxPaySum'].textContent.includes(symbol + '400.00'));
  await nodes['#uxMixedSave'].onclick(); assert.ok(message.includes(symbol + '0.80'));
});

test('06 bank picker totals use converted CNY while retaining original PHP display', () => {
  const nodes = {}; const ctx = { db: { settings: { currency: { sales: 'PHP', purchase: 'CNY', cnyToPhp: 8 } } }, formModal() {},
    $: id => nodes[id] ??= { value: '' }, $$: () => [], esc };
  run(['uxBankPicker'], ctx, true);
  ctx.uxBankPicker({ version: 1 }, { externalId: 'B1', matches: ['f'], amountCents: 1250, availableFlows: [{ id: 'f', date: '2026-12-10', amount: 100, currency: 'PHP', baseAmount: 12.5 }] }, 's');
  assert.match(nodes['#uxBankRows'].innerHTML, /₱100.00/); assert.match(nodes['#uxBankRows'].innerHTML, /折合 ¥12.50/);
  assert.match(nodes['#uxBankSum'].textContent, /合计 ¥12.50/); assert.match(nodes['#uxBankSum'].textContent, /差额 ¥0.00/);
});

test('14 finance list renders paired mobile labels and responsive cards while retaining desktop columns', () => {
  const el = {}, ctx = { lists: { fin: { rows: () => [{ date: '2026-12-10', amount: 100 }], columns: [{ t: '日期', r: r => r.date }, { t: '金额', r: r => r.amount }] } },
    document: { getElementById: () => el }, getState: () => ({ page: 1, f: {} }), db: { settings: {} }, esc };
  run(['renderList'], ctx); ctx.renderList('fin'); assert.match(el.innerHTML, /ux-mobile-list/); assert.match(el.innerHTML, /data-label="金额"/); assert.match(el.innerHTML, /<th[^>]*>金额/);
  const mobile = html.slice(html.indexOf('@media(max-width:') >= 0 ? html.indexOf('@media(max-width:') : 0);
  assert.match(mobile, /\.ux-mobile-list tr\{display:grid;grid-template-columns:minmax\(0,1fr\) minmax\(0,1fr\)/);
});

test('15 address tools can wrap below their label and shrink the input without a fixed 240px minimum', () => {
  const start = html.indexOf('${kind === \'sales\' ? `<div class="field span2"><div class="order-address-head">');
  assert.ok(start > 0);
  const fragment = html.slice(start, html.indexOf('\n', start));
  assert.match(fragment, /order-address-tools/); assert.doesNotMatch(fragment, /width:240px/);
  assert.match(html, /\.order-address-head\{[^}]*flex-wrap:wrap/);
  assert.match(html, /\.order-address-head>span\{flex-shrink:0/);
  assert.match(html, /\.order-address-tools \.select\{width:0;min-width:0;flex:1/);
});

function classes() { const values = new Set(); return { add: x => values.add(x), remove: x => values.delete(x), contains: x => values.has(x), toggle: (x, yes) => yes ? values.add(x) : values.delete(x) }; }
function combo() {
  const events = {}, attrs = {}, opts = ['电子产品', '办公用品'];
  const input = { value: '', setAttribute: (k, v) => attrs[k] = v, removeAttribute: k => delete attrs[k],
    addEventListener: (k, f) => events[k] = f, dispatchEvent: e => events[e.type]?.(e), focus: () => events.focus() };
  const handlers = {}; let options = [];
  const drop = { classList: classes(), setAttribute() {}, addEventListener: (k, f) => handlers[k] = f, querySelectorAll: () => options,
    set innerHTML(v) { options = [...v.matchAll(/id="([^"]+)" class="pcombo-opt[^\"]*" data-val="([^"]+)"/g)].map(m => ({ id: m[1], dataset: { val: m[2] }, classList: classes(), setAttribute() {}, scrollIntoView() {} })); } };
  const box = { querySelector: q => q === 'input' ? input : q === '.pcombo-drop' ? drop : q === 'datalist' ? { querySelectorAll: () => opts.map(value => ({ value })) } : null };
  const ctx = { esc, clearTimeout() {}, setTimeout: () => 0, Event: class { constructor(type) { this.type = type; } } };
  run(['wireFormCombos'], ctx); ctx.wireFormCombos({ querySelectorAll: () => [box] });
  const press = key => { const e = { key, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } }; events.keydown(e); return e; };
  return { input, attrs, drop, handlers, events, press, options: () => options };
}
test('16 mouse selection prevents enclosing label activation and closes the dropdown after change', () => {
  const c = combo(); c.events.focus(); let prevented = false, stopped = false;
  c.handlers.click({ target: { closest: () => c.options()[1] }, preventDefault: () => prevented = true, stopPropagation: () => stopped = true });
  assert.equal(c.input.value, '办公用品'); assert.equal(c.drop.classList.contains('open'), false); assert.equal(c.attrs['aria-expanded'], 'false');
  assert.equal(prevented, true); assert.equal(stopped, true);
});
test('16 arrows/Enter choose, Escape/Tab close, empty matches and IME do not select unintended options', () => {
  const c = combo(); c.events.focus(); assert.equal(c.press('ArrowDown').prevented, true); c.press('ArrowDown'); c.press('Enter');
  assert.equal(c.input.value, '办公用品'); assert.equal(c.drop.classList.contains('open'), false);
  c.press('ArrowUp'); assert.equal(c.press('Escape').stopped, true); assert.equal(c.attrs['aria-expanded'], 'false');
  c.events.focus(); c.press('Tab'); assert.equal(c.drop.classList.contains('open'), false);
  c.events.focus(); c.events.keydown({ key: 'Enter', isComposing: true }); assert.equal(c.drop.classList.contains('open'), true);
  c.input.value = '不存在'; c.events.input(); assert.equal(c.attrs['aria-expanded'], 'false');
});
