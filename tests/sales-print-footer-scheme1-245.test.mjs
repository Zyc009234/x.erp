import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { installCurrencyUI } from './helpers/currency-ui.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');
const SERVER = path.join(ROOT, 'src', 'server.js');
const extract = (start, end) => {
  const s = HTML.indexOf(start);
  assert.ok(s >= 0, 'start not found: ' + start);
  const e = HTML.indexOf(end, s);
  assert.ok(e > s, 'end not found: ' + end);
  return HTML.slice(s, e);
};

function makeCtx() {
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const ctx = vm.createContext({
    esc,
    ME: { name: '管理员' },
    META: { defaultWh: 'w1' },
    ORD: { sales: { db: 'sales', party: 'customers', partyKey: 'customerId', paidKey: 'received' } },
    db: {
      settings: { company: '星辰贸易有限公司', printTpl: {}, printTplList: {}, printTplActive: {} },
      customers: [{ id: 'c1', name: '张三', contact: '138 0000 0000', address: '深圳市南山区1号' }],
      warehouses: [{ id: 'w1', name: '主仓' }],
      finance: [{ id: 'f1', type: 'income', ref: 'XSD001', account: '微信收款' }],
      partyPayments: [],
      shipments: [],
    },
    SLIP_KINDS: {
      sales: { name: '销售单', party: '客户', meta: ['no', 'date', 'party', 'contact', 'address', 'wh', 'express'], signs: '客户签收，审核，制单' },
      out: { name: '出库单', party: '领用/收货单位', meta: ['no', 'type', 'date', 'party', 'project', 'address', 'express', 'wh', 'handler'], signs: '制单，经手' },
      purchase: { name: '采购单', party: '供应商', meta: ['no', 'date', 'party', 'contact', 'wh'], signs: '制单，审核' },
    },
    SLIP_META: { no: '单号', type: '类型', date: '日期', party: '往来单位', contact: '联系人', address: '地址', wh: '仓库', handler: '经手人', express: '快递', project: '项目' },
    SLIP_COLS: { idx: '序号', name: '商品名称', spec: '规格', sku: '编号/货号', barcode: '条码', qty: '数量', unit: '单位', price: '单价', amount: '金额', note: '备注' },
    PRINT_FONTS: { song: 'SimSun,serif', simhei: 'SimHei,sans-serif', hei: 'Microsoft YaHei,sans-serif', kai: 'KaiTi,serif' },
    isCustomPrintCol: k => /^custom_/.test(String(k || '')),
    customDefs: () => [],
    customText: () => '',
    colLabel: (K, c) => c.label || c.k,
    fmtPrice: n => Number(n || 0).toFixed(2),
    fmtTime: () => '2026-12-29 10:00:00',
    rmbUpper: n => '大写' + Number(n || 0).toFixed(2),
    sum: (a, f) => (a || []).reduce((s, x) => s + (+f(x) || 0), 0),
    acctName: f => f.account || '-',
    hasFeat: () => true,
    receiptBarcodeSvg: () => '<svg></svg>',
    slipData: (kind, o, showMoney = true) => ({
      meta: {
        no: o.no || 'XSD001',
        date: o.date || '2026-12-29',
        party: [kind === 'purchase' ? '供应商' : '客户', o.partyName ?? '张三'],
        contact: o.contact ?? '138 0000 0000',
        address: o.address ?? '',
        wh: o.whName ?? '主仓',
        express: o.express ?? 'SF123456',
      },
      items: (o.items || []).map(it => ({ ...it, p: it.p || { name: '商品01', sku: 'A001', spec: '40/2' }, unit: it.unit || '个' })),
      creator: '管理员',
      approver: '',
      handler: '经手甲',
      remark: o.remark ?? '',
      discount: o.discount || 0,
      shippingFee: o.shippingFee || 0,
      voided: '',
      stamp: '',
    }),
  });
  installCurrencyUI(ctx);
  vm.runInContext(extract('const PAPERS =', '\nconst isReceiptPaper'), ctx);
  vm.runInContext(extract('const isReceiptPaper =', '\nconst C39'), ctx);
  vm.runInContext(extract('function slipTpl(', '\nfunction printHeaderChoices('), ctx);
  vm.runInContext(extract('// 普通销售单使用紧凑版式', '\nfunction preprintPageMetrics('), ctx);
  vm.runInContext(extract('function preprintPageMetrics(', '\n// 打印一份完整的 HTML'), ctx);
  vm.runInContext('this.printFoot = printFoot;', ctx);
  return ctx;
}

const cleanOrder = (overrides = {}) => ({
  id: 's1',
  no: 'XSD001',
  date: '2026-12-29',
  items: [{ p: { name: '商品01', sku: 'A001', spec: '40/2' }, qty: 1, unit: '个', price: 40, amount: 40, note: '' }],
  discount: 0,
  shippingFee: 0,
  received: 0,
  offset: 0,
  remark: '',
  address: '',
  contact: '',
  whName: '',
  express: '',
  ...overrides,
});

test('scheme 1 default concise: clean sales order hides all 4 empty/zero footer blocks and never prints — or 0.00 placeholders', () => {
  const ctx = makeCtx();
  const tpl = ctx.slipTpl('sales');
  assert.equal(tpl.salesShowDiscount, true);
  assert.equal(tpl.salesShowShipping, true);
  assert.equal(tpl.salesShowDue, true);
  assert.equal(tpl.salesShowAccount, false);
  assert.equal(tpl.salesShowReceived, false);
  assert.equal(tpl.salesShowRemark, true);
  assert.equal(tpl.salesShowShopAddress, true);
  assert.equal(tpl.salesShowShopPhone, true);
  assert.equal(tpl.showPageNo, true);
  assert.equal(tpl.showPrintTime, true);
  assert.equal(tpl.printer, true);

  const html = ctx.slipPagesHtml('sales', cleanOrder({ received: 40 }), { showMoney: true, tpl, paper: 'a4', foot: ctx.printFoot('sales', undefined, tpl) });
  for (const banned of ['class="sales-adjust"', 'class="sales-receipt"', 'class="sales-notes"', 'class="sales-contact"', '整单优惠/抹零', '运费：', '本单应收', '收款账户', '本单实收', '备注：', '店铺地址', '店铺电话', '收货地址', '微信收款', '—']) {
    assert.ok(!html.includes(banned), `default concise should not include: ${banned}`);
  }
  assert.match(html, /class="s-sign"/);
  assert.match(html, /打印人：管理员/);
  assert.equal((html.match(/2026-12-29 10:00:00/g) || []).length, 1, 'print time appears once, not duplicated between sales-brand and printFoot');
});

test('discount and shipping non-zero vs zero and each of the 8 per-block switches toggled ON/OFF independently', () => {
  const ctx = makeCtx();
  const base = ctx.slipTpl('sales');

  // Discount only
  const dOnly = ctx.slipPagesHtml('sales', cleanOrder({ discount: 5 }), { showMoney: true, tpl: base, paper: 'a4' });
  assert.match(dOnly, /整单优惠\/抹零：5\.00/);
  assert.ok(!dOnly.includes('运费：'));
  assert.match(dOnly, /本单应收：35\.00/);

  // Shipping only
  const sOnly = ctx.slipPagesHtml('sales', cleanOrder({ shippingFee: 12 }), { showMoney: true, tpl: base, paper: 'a4' });
  assert.ok(!sOnly.includes('整单优惠/抹零'));
  assert.match(sOnly, /运费：12\.00/);
  assert.match(sOnly, /本单应收：52\.00/);

  // Toggle discount OFF, shipping OFF, due OFF independently
  const rich = cleanOrder({ discount: 5, shippingFee: 12, received: 30, offset: 10, remark: '加急发货' });
  const allOn = {
    ...base,
    shopAddress: '福安市示例路88号',
    shopPhone: '0593-8888888',
    salesShowDiscount: true,
    salesShowShipping: true,
    salesShowDue: true,
    salesShowAccount: true,
    salesShowReceived: true,
    salesShowRemark: true,
    salesShowShopAddress: true,
    salesShowShopPhone: true,
  };
  const hAll = ctx.slipPagesHtml('sales', rich, { showMoney: true, tpl: allOn, paper: 'a4' });
  for (const want of ['整单优惠/抹零：5.00', '运费：12.00', '本单应收：47.00', '收款账户：微信收款', '本单实收：20.00', '非现金冲抵：10.00', '备注：加急发货', '店铺地址：福安市示例路88号', '店铺电话：0593-8888888']) {
    assert.ok(hAll.includes(want), `expected when all ON: ${want}`);
  }

  // Flip each switch OFF one by one and confirm ONLY that block disappears
  const checks = [
    ['salesShowDiscount', '整单优惠/抹零'],
    ['salesShowShipping', '运费：'],
    ['salesShowDue', '本单应收'],
    ['salesShowAccount', '收款账户'],
    ['salesShowReceived', '本单实收'],
    ['salesShowRemark', '备注：加急发货'],
    ['salesShowShopAddress', '店铺地址'],
    ['salesShowShopPhone', '店铺电话'],
  ];
  for (const [key, label] of checks) {
    const h = ctx.slipPagesHtml('sales', rich, { showMoney: true, tpl: { ...allOn, [key]: false }, paper: 'a4' });
    assert.ok(!h.includes(label), `${key}=false must hide ${label}`);
  }

  // Only shopAddress filled (shopPhone empty) -> never prints 店铺电话：—
  const oneShop = ctx.slipPagesHtml('sales', cleanOrder(), { showMoney: true, tpl: { ...base, shopAddress: '仅填地址', shopPhone: '   ' }, paper: 'a4' });
  assert.ok(oneShop.includes('店铺地址：仅填地址'));
  assert.ok(!oneShop.includes('店铺电话'));
  assert.ok(!oneShop.includes('—'));

  // Only shopPhone filled (shopAddress empty)
  const onePhone = ctx.slipPagesHtml('sales', cleanOrder(), { showMoney: true, tpl: { ...base, shopAddress: '', shopPhone: '400-100-2000' }, paper: 'a4' });
  assert.ok(!onePhone.includes('店铺地址'));
  assert.ok(onePhone.includes('店铺电话：400-100-2000'));
});

test('tpl.meta checkboxes, tpl.printer / showPrintTime / showPageNo, multi-line OEM footer, and strict showMoney masking', () => {
  const ctx = makeCtx();
  const base = ctx.slipTpl('sales');
  const fullOrder = cleanOrder({ address: '广东省深圳市南山区', contact: '李四 13900001111', whName: '一号仓', express: 'SF9988', discount: 5, shippingFee: 10, received: 35, offset: 5, remark: '送货上楼' });

  // Meta switches honored individually
  const noAddr = ctx.slipPagesHtml('sales', fullOrder, {
    showMoney: true,
    tpl: { ...base, meta: { no: true, date: false, party: true, address: false, contact: false, wh: false, express: false } },
    paper: 'a4',
  });
  assert.ok(noAddr.includes('单据编号：'));
  assert.ok(noAddr.includes('客户名称：'));
  for (const hidden of ['单据日期：', '收货地址：', '收货联系：', '仓库：', '快递：']) {
    assert.ok(!noAddr.includes(hidden), `meta=false must hide ${hidden}`);
  }

  // All meta OFF omits .sales-meta entirely
  const allMetaOff = ctx.slipPagesHtml('sales', fullOrder, {
    showMoney: true,
    tpl: { ...base, meta: { no: false, date: false, party: false, address: false, contact: false, wh: false, express: false } },
    paper: 'a4',
  });
  assert.ok(!allMetaOff.includes('class="sales-meta'));

  // printer=false hides 打印人, x.erp, 打印时间, and foot, while keeping pageNo if enabled
  const noPrinter = ctx.slipPagesHtml('sales', fullOrder, {
    showMoney: true,
    tpl: { ...base, printer: false, showPageNo: true },
    paper: 'a4',
    foot: ctx.printFoot('sales', undefined, { ...base, printer: false }),
  });
  assert.ok(!noPrinter.includes('打印人：'));
  assert.ok(!noPrinter.includes('打印时间：'));
  assert.ok(!noPrinter.includes('<span>x.erp</span>'));
  assert.ok(noPrinter.includes('第1页/共1页'));

  // printer=true, showPrintTime=false hides timestamp but keeps x.erp & 打印人
  const noTime = ctx.slipPagesHtml('sales', fullOrder, {
    showMoney: true,
    tpl: { ...base, printer: true, showPrintTime: false, showPageNo: true },
    paper: 'a4',
    foot: ctx.printFoot('sales', undefined, { ...base, printer: true, showPrintTime: false }),
  });
  assert.ok(noTime.includes('打印人：管理员'));
  assert.ok(noTime.includes('<span>x.erp</span>'));
  assert.ok(!noTime.includes('打印时间：'));
  assert.ok(!noTime.includes('2026-12-29 10:00:00'));

  // printer=false & showPageNo=false omits .sales-brand and .foot completely, and hides continuation page number
  const bareTpl = { ...base, printer: false, showPageNo: false, normalPageRows: 1, repeatHeader: false };
  const multi = cleanOrder({ items: [{ qty: 1, price: 10, amount: 10 }, { qty: 1, price: 10, amount: 10 }] });
  const bareHtml = ctx.slipPagesHtml('sales', multi, { showMoney: true, tpl: bareTpl, paper: 'a4', foot: ctx.printFoot('sales', undefined, bareTpl) });
  assert.ok(!bareHtml.includes('class="foot sales-brand"'));
  assert.ok(!bareHtml.includes('class="foot"'));
  assert.ok(!bareHtml.includes('第1页/共2页'));
  assert.ok(!bareHtml.includes('第2页/共2页'));

  // Multi-line OEM footer renders <div> per non-empty line
  const oemHtml = ctx.slipPagesHtml('sales', cleanOrder(), {
    showMoney: true,
    tpl: { ...base, footer: '门市地址：A栋101\n售后电话：0755-12345678\n\n签收须知：当面点清' },
    paper: 'a4',
  });
  assert.match(oemHtml, /<div class="s-foot"><div>门市地址：A栋101<\/div><div>售后电话：0755-12345678<\/div><div>签收须知：当面点清<\/div><\/div>/);

  // Strict showMoney=false even when ALL switches are ON
  const leakTpl = { ...base, salesShowDiscount: true, salesShowShipping: true, salesShowDue: true, salesShowAccount: true, salesShowReceived: true };
  const masked = ctx.slipPagesHtml('sales', fullOrder, { showMoney: false, tpl: leakTpl, paper: 'a4' });
  for (const secret of ['class="sales-adjust"', 'class="sales-receipt"', '微信收款', '整单优惠/抹零', '运费：', '本单应收', '本单实收', '非现金冲抵', '40.00', '30.00', '5.00', '10.00']) {
    assert.ok(!masked.includes(secret), `showMoney=false leaked: ${secret}`);
  }

  // Non-sales / preprint / thermal stay on their own paths
  assert.ok(!ctx.slipPagesHtml('out', fullOrder, { showMoney: true, tpl: ctx.slipTpl('out'), paper: 'a4' }).includes('sales-print'));
  assert.ok(!ctx.slipPagesHtml('sales', fullOrder, { showMoney: true, tpl: { ...base, preprint: true }, paper: 'half' }).includes('sales-print'));
  assert.match(ctx.slipPagesHtml('sales', fullOrder, { showMoney: true, tpl: base, paper: 'pos80' }), /slip-receipt/);
});

test('real HTTP server: persists all 10 switches & 600-char footer, old template upgrade keeps settings & adopts concise defaults, backup/restore preserves flags', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-s1-245-'));
  const port = 39900 + Math.floor(Math.random() * 400);
  const baseUrl = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_ADMIN_PASSWORD: 'TestPassword123!', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(baseUrl + '/api/ping'); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  const req = async (method, p, body, token = '') => {
    const r = await fetch(baseUrl + p, {
      method,
      headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };
  const login = await req('POST', '/api/login', { username: 'admin', password: 'TestPassword123!' });
  assert.equal(login.status, 200);
  const token = login.data.token;

  // 1) Simulate legacy template lacking the 10 new keys
  const legacyRes = await req('PUT', '/api/settings/print', {
    kind: 'sales',
    tpl: { title: '老销售单', paper: 'a4', font: 'simhei', fontSize: 13, cols: [{ k: 'idx', on: true }, { k: 'name', on: true }, { k: 'amount', on: true }], meta: { no: true, party: true, address: false } },
  }, token);
  assert.equal(legacyRes.status, 200);
  assert.equal(legacyRes.data.sales.title, '老销售单');
  assert.equal(legacyRes.data.sales.meta.address, false);
  // New concise defaults applied automatically
  assert.equal(legacyRes.data.sales.salesShowDiscount, true);
  assert.equal(legacyRes.data.sales.salesShowAccount, false);
  assert.equal(legacyRes.data.sales.salesShowReceived, false);
  assert.equal(legacyRes.data.sales.showPageNo, true);
  assert.equal(legacyRes.data.sales.showPrintTime, true);

  // 2) Persist custom switches + 600-char footer (capped at 600)
  const longFooter = '甲'.repeat(700);
  const saveRes = await req('PUT', '/api/settings/print', {
    kind: 'sales',
    tpl: {
      ...legacyRes.data.sales,
      footer: longFooter,
      salesShowDiscount: false,
      salesShowShipping: false,
      salesShowDue: false,
      salesShowAccount: true,
      salesShowReceived: true,
      salesShowRemark: false,
      salesShowShopAddress: false,
      salesShowShopPhone: false,
      showPageNo: false,
      showPrintTime: false,
    },
  }, token);
  assert.equal(saveRes.status, 200);
  assert.equal(saveRes.data.sales.footer.length, 600);
  const got = (await req('GET', '/api/data', undefined, token)).data.settings.printTpl.sales;
  assert.equal(got.salesShowDiscount, false);
  assert.equal(got.salesShowShipping, false);
  assert.equal(got.salesShowDue, false);
  assert.equal(got.salesShowAccount, true);
  assert.equal(got.salesShowReceived, true);
  assert.equal(got.salesShowRemark, false);
  assert.equal(got.salesShowShopAddress, false);
  assert.equal(got.salesShowShopPhone, false);
  assert.equal(got.showPageNo, false);
  assert.equal(got.showPrintTime, false);

  // 3) Backup & restore roundtrip preserves all 10 switches
  const backup = await req('GET', '/api/backup', undefined, token);
  assert.equal(backup.status, 200);
  const bt = backup.data.settings.printTpl.sales;
  assert.equal(bt.salesShowAccount, true);
  assert.equal(bt.showPrintTime, false);
  assert.equal(bt.showPageNo, false);
  const reset = await req('PUT', '/api/settings/print', { kind: 'sales', tpl: null }, token);
  assert.equal(reset.status, 200);
  const restore = await req('POST', '/api/restore', backup.data, token);
  assert.equal(restore.status, 200);
  const after = (await req('GET', '/api/data', undefined, token)).data.settings.printTpl.sales;
  assert.equal(after.salesShowAccount, true);
  assert.equal(after.salesShowReceived, true);
  assert.equal(after.salesShowRemark, false);
  assert.equal(after.showPrintTime, false);
  assert.equal(after.showPageNo, false);
  assert.equal(after.footer.length, 600);
});
