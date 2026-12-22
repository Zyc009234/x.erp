import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(root, 'src', 'server.js');
const HTML = fs.readFileSync(path.join(root, 'src', 'index.html'), 'utf8');

function extractSlice(startMarker, endMarker) {
  const s = HTML.indexOf(startMarker);
  assert.ok(s >= 0, 'start marker not found: ' + startMarker);
  const e = HTML.indexOf(endMarker, s);
  assert.ok(e > s, 'end marker not found: ' + endMarker);
  return HTML.slice(s, e);
}

function buildPrintVm() {
  const code = [
    extractSlice('const PAPERS =', 'function printHtml('),
  ].join('\n');
  const ctx = {
    db: {
      settings: { company: '星辰测试有限公司', printTpl: {}, printTplList: {}, printTplActive: {}, currency: null },
      products: [
        { id: 'p1', sku: 'SKU01', name: '商品甲', spec: '标准', unit: '个', cost: 10, price: 20 },
        { id: 'p2', sku: 'SKU02', name: '商品乙', spec: '大号', unit: '箱', cost: 50, price: 80 },
      ],
      customers: [{ id: 'c1', name: '华东客户A', contact: '李总', phone: '13800138000', address: '上海市浦东新区1号' }],
      suppliers: [{ id: 's1', name: '华南供应商B', contact: '王厂长', phone: '13900139000', address: '深圳市宝安区2号' }],
      warehouses: [{ id: 'w1', name: '总仓' }, { id: 'w2', name: '分仓' }],
      finance: [],
      partyPayments: [],
      shipments: [],
    },
    META: { defaultWh: 'w1' },
    ME: { name: '管理员' },
    ORD: {
      sales: { db: 'sales', party: 'customers', partyKey: 'customerId', paidKey: 'received' },
      purchase: { db: 'purchases', party: 'suppliers', partyKey: 'supplierId', paidKey: 'paid' },
      salesReturn: { db: 'salesReturns', party: 'customers', partyKey: 'customerId', paidKey: 'paid' },
      purchaseReturn: { db: 'purchaseReturns', party: 'suppliers', partyKey: 'supplierId', paidKey: 'paid' },
    },
    PRINT_FONTS: { song: 'SimSun,serif', simhei: 'SimHei,sans-serif', hei: 'Microsoft YaHei,sans-serif', kai: 'KaiTi,serif' },
    esc: s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    sum: (arr, fn) => (arr || []).reduce((a, b) => a + (+fn(b) || 0), 0),
    byId: (arr, id) => (arr || []).find(x => x.id === id),
    prodOf: id => ({ id, sku: 'SKU01', name: '商品甲', spec: '标准', unit: '个' }),
    partyById: (col, id) => (ctx.db[col] || []).find(x => x.id === id),
    whName: id => (ctx.db.warehouses.find(w => w.id === id) || {}).name || '总仓',
    multiWh: () => true,
    hasFeat: () => true,
    isCustomPrintCol: k => /^c\d+$/.test(String(k || '')),
    customDefs: () => [],
    customText: () => '',
    currencyFor: () => 'CNY',
    currencyMoney: () => n => '¥' + Number(n || 0).toFixed(2),
    currencyUpper: n => '人民币' + Number(n || 0).toFixed(2) + '元',
    rmbUpper: n => '人民币' + Number(n || 0).toFixed(2) + '元',
    money: n => '¥' + Number(n || 0).toFixed(2),
    fmtPrice: n => Number(n || 0).toFixed(2),
    fmtTime: () => '2026-12-21 20:00',
    lineQty: i => +i.qty || 0,
    lineUnit: (i, p) => i.unit || p?.unit || '个',
    linePrice: i => +i.price || 0,
    saleItem: i => i,
    estItem: (_o, i) => i,
    batchText: () => '',
    snText: () => '',
    shipText: () => '',
    acctName: () => '银行',
    barcodeSvg: () => '<svg></svg>',
    num: n => String(n ?? 0),
    console,
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);
  return ctx;
}

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-119-'));
  const port = 39500 + Math.floor(Math.random() * 400);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  const req = async (method, p, body, token = '') => {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(base + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const txt = await r.text();
    let data = null;
    try { data = JSON.parse(txt); } catch { data = txt; }
    return { status: r.status, data };
  };
  const login = await req('POST', '/api/login', { username: 'admin', password: 'admin123' });
  assert.equal(login.status, 200);
  return { req, token: login.data.token };
}

test('#119 服务端 printTpl 持久化与校验：支持 repeatHeader / headerAlign / metaCols / compactHead 与普通模式 normalPageRows', async t => {
  const { req, token } = await startServer(t);
  const s1 = await req('PUT', '/api/settings/print', {
    kind: 'purchase',
    tpl: { title: '采购入库单', repeatHeader: true, headerAlign: 'left', metaCols: 3, compactHead: true, normalPageRows: 12, preprint: false },
  }, token);
  assert.equal(s1.status, 200);
  const s2 = await req('PUT', '/api/settings/print', {
    kind: 'out',
    tpl: { title: '非法参数测试', repeatHeader: true, headerAlign: 'evil', metaCols: 99, normalPageRows: 999, preprint: false },
  }, token);
  assert.equal(s2.status, 200);
  // 未激活套打功能时开启 preprint 应被 403 拦截
  const s3 = await req('PUT', '/api/settings/print', {
    kind: 'sales',
    tpl: { title: '套打模式测试', repeatHeader: true, pageRows: 9, normalPageRows: 12, preprint: true },
  }, token);
  assert.equal(s3.status, 403);

  const data = await req('GET', '/api/data', undefined, token);
  assert.equal(data.status, 200);
  const pt = (data.data.settings || data.data.data?.settings || {}).printTpl;
  assert.equal(pt.purchase.repeatHeader, true);
  assert.equal(pt.purchase.headerAlign, 'left');
  assert.equal(pt.purchase.metaCols, 3);
  assert.equal(pt.purchase.compactHead, true);
  assert.equal(pt.purchase.normalPageRows, 12);
  assert.equal(pt.purchase.pageRows, 0);

  // 非法值安全兜底
  assert.equal(pt.out.headerAlign, 'center');
  assert.equal(pt.out.metaCols, 0);
  assert.equal(pt.out.normalPageRows, 0);
});

test('#119 多页自动重复抬头（CSS table-header-group）与自定义排版样式（左对齐/2栏3栏/紧凑抬头）', () => {
  const ctx = buildPrintVm();
  const doc = {
    no: 'PO20261221001', date: '2026-12-21', supplierId: 's1', wh: 'w1',
    creator: '张三', remark: '多页测试',
    items: Array.from({ length: 12 }, (_, i) => ({ productId: 'p1', qty: i + 1, price: 10 })),
  };
  const baseTpl = ctx.slipTpl('purchase');

  // 1) 默认关闭 repeatHeader：保持原结构不包 slip-repeat-shell
  const legacyHtml = ctx.slipPagesHtml('purchase', doc, { showMoney: true, tpl: baseTpl, paper: 'a4' });
  assert.equal(legacyHtml.includes('slip-repeat-shell'), false);

  // 2) 开启 repeatHeader + headerAlign=left + metaCols=3 + compactHead=true
  const customTpl = { ...baseTpl, repeatHeader: true, headerAlign: 'left', metaCols: 3, compactHead: true };
  const repeatHtml = ctx.slipPagesHtml('purchase', doc, { showMoney: true, tpl: customTpl, paper: 'a4' });
  assert.match(repeatHtml, /class="slip-wrap s-head-left s-head-compact"/);
  assert.match(repeatHtml, /<table class="slip-repeat-shell"><thead><tr><td class="slip-repeat-hd">/);
  assert.match(repeatHtml, /<div class="s-meta s-meta-g3">/);
  assert.match(repeatHtml, /星辰测试有限公司/);
  assert.match(repeatHtml, /PO20261221001/);
  assert.match(repeatHtml, /华南供应商B/);
  assert.match(repeatHtml, /<tbody><tr><td class="slip-repeat-bd">/);

  // 3) printStyle 包含 thead { display: table-header-group } 及无边框规则
  const st = ctx.printStyle('a4', customTpl);
  assert.match(st.css, /\.slip-repeat-shell>thead\{display:table-header-group\}/);
  assert.match(st.css, /\.s-meta\.s-meta-g3\{display:grid;grid-template-columns:repeat\(3/);
  assert.match(st.css, /\.s-head-left \.s-title/);
});

test('#119 普通模式固定行数分页（pageRows=5 拆 3 页，每页重复抬头+页码+金额权限脱敏+小票/套打隔离）', () => {
  const ctx = buildPrintVm();
  const doc = {
    no: 'OUT20261221009', dir: 'out', type: '销售出库', date: '2026-12-21', party: '华东客户A', wh: 'w1',
    handler: '李四', creator: '管理员', discount: 10,
    items: Array.from({ length: 12 }, (_, i) => ({ productId: 'p1', qty: 2, price: 15, note: '行' + (i + 1) })),
  };
  const baseTpl = ctx.slipTpl('out');
  const pagedTpl = { ...baseTpl, normalPageRows: 5, repeatHeader: true, metaCols: 2 };

  // 普通模式 12 行按每页 5 行拆为 3 页
  const html = ctx.slipPagesHtml('out', doc, { showMoney: true, tpl: pagedTpl, paper: 'a4' });
  const pages = html.match(/<div class="page">/g) || [];
  assert.equal(pages.length, 3);
  assert.match(html, /页码：<\/span>1\/3/);
  assert.match(html, /页码：<\/span>2\/3/);
  assert.match(html, /页码：<\/span>3\/3/);
  // 每页均包含完整公司抬头和单号
  assert.equal((html.match(/星辰测试有限公司/g) || []).length, 3);
  assert.equal((html.match(/OUT20261221009/g) || []).length, 3);

  // 隐藏金额时每页都不泄露金额（showMoney: false）
  const maskedHtml = ctx.slipPagesHtml('out', doc, { showMoney: false, tpl: pagedTpl, paper: 'a4' });
  assert.equal((maskedHtml.match(/<div class="page">/g) || []).length, 3);
  assert.equal(maskedHtml.includes('15.00'), false);

  // 热敏小票（pos80）不受 repeatHeader / pageRows 影响
  const rcHtml = ctx.slipPagesHtml('out', doc, { showMoney: true, tpl: pagedTpl, paper: 'pos80' });
  assert.match(rcHtml, /slip-receipt/);
  assert.equal(rcHtml.includes('slip-repeat-shell'), false);

  // 套打模式（preprint: true）不包 slip-repeat-shell 且保持每页固定行分页
  const ppTpl = { ...baseTpl, preprint: true, pageRows: 5, repeatHeader: true };
  const ppHtml = ctx.slipPagesHtml('out', doc, { showMoney: true, tpl: ppTpl, paper: 'a4' });
  assert.equal((ppHtml.match(/<div class="page">/g) || []).length, 3);
  assert.equal(ppHtml.includes('slip-repeat-shell'), false);
});

test('#119 复查回归（119-01 运费不重复计、119-02 showMoney=false 不泄露税额、119-03 repeatHeader=false 续页不重复抬头、119-04 预览走 slipPagesHtml）', () => {
  const ctx = buildPrintVm();
  const baseTpl = ctx.slipTpl('purchase');
  const poDoc = {
    no: 'PO20261221088', date: '2026-12-21', supplierId: 's1', wh: 'w1',
    creator: '张三', remark: '含税含运费', shippingFee: 35, discount: 10,
    taxSummary: { grossCents: 11300, netCents: 10000, taxCents: 1300 },
    items: Array.from({ length: 7 }, (_, i) => ({
      productId: 'p1', qty: 1, price: 20,
      tax: { rateBps: 1300, netCents: 1770, taxCents: 230, grossCents: 2000 },
    })),
  };

  // 119-01: normalPageRows=3 拆 3 页时，运费 35.00 只出现在末页（共 1 次，不是 3 次）
  const pagedHtml = ctx.slipPagesHtml('purchase', poDoc, { showMoney: true, tpl: { ...baseTpl, normalPageRows: 3, repeatHeader: true }, paper: 'a4' });
  assert.equal((pagedHtml.match(/<div class="page">/g) || []).length, 3);
  assert.equal((pagedHtml.match(/35\.00/g) || []).length, 1, '运费只应在末页出现一次，不能每页重复计入');

  // 119-02: showMoney=false 时，备注和行备注均不得泄露价税合计/未税/税额
  const noMoneyHtml = ctx.slipPagesHtml('purchase', poDoc, { showMoney: false, tpl: { ...baseTpl, normalPageRows: 3, repeatHeader: true }, paper: 'a4' });
  assert.equal(noMoneyHtml.includes('价税合计'), false);
  assert.equal(noMoneyHtml.includes('未税'), false);
  assert.equal(noMoneyHtml.includes('税额'), false);
  assert.equal(noMoneyHtml.includes('35.00'), false);

  // 119-03 + 119-A: normalPageRows=3 且 repeatHeader=false 时，公司抬头只出现 1 次（第 1 页），但第 1/2/3 页均连续保留页码
  const noRepeatHtml = ctx.slipPagesHtml('purchase', poDoc, { showMoney: true, tpl: { ...baseTpl, normalPageRows: 3, repeatHeader: false }, paper: 'a4' });
  assert.equal((noRepeatHtml.match(/<div class="page">/g) || []).length, 3);
  assert.equal((noRepeatHtml.match(/星辰测试有限公司/g) || []).length, 1, '关闭 repeatHeader 时续页不应重复打印抬头');
  assert.match(noRepeatHtml, /页码：<\/span>1\/3/);
  assert.match(noRepeatHtml, /页码：<\/span>2\/3/, '119-A: 关闭重复抬头时第 2 页仍应显示页码 2/3');
  assert.match(noRepeatHtml, /页码：<\/span>3\/3/, '119-A: 关闭重复抬头时第 3 页仍应显示页码 3/3');

  // 119-B: 维修工单（parts + serviceItems + laborFee）共 12 行按每页 5 行固定分页，应正确拆成 3 页并显示 1/3、2/3、3/3
  const repairDoc = {
    no: 'WX20261222001', status: '已完成', date: '2026-12-22', customerName: '华东客户A', phone: '13800001111',
    technician: '王师傅', creator: '管理员', deviceName: '空压机', faultDesc: '异响',
    parts: Array.from({ length: 10 }, (_, i) => ({ productId: 'p1', name: `配件${i + 1}`, unit: '个', qty: 1, price: 20, amount: 20 })),
    serviceItems: [{ name: '检测费', amount: 50 }],
    laborFee: 100,
  };
  const repairTpl = { ...ctx.slipTpl('repair'), normalPageRows: 5, repeatHeader: true };
  const repairHtml = ctx.slipPagesHtml('repair', repairDoc, { showMoney: true, tpl: repairTpl, paper: 'a4' });
  assert.equal((repairHtml.match(/<div class="page">/g) || []).length, 3, '119-B: 12 行维修明细按每页 5 行应拆成 3 页');
  assert.match(repairHtml, /页码：<\/span>1\/3/);
  assert.match(repairHtml, /页码：<\/span>2\/3/);
  assert.match(repairHtml, /页码：<\/span>3\/3/);

  // 119-04: printTplPage 模板编辑器预览在普通模式下调用 slipPagesHtml
  const indexHtml = fs.readFileSync(path.join(root, 'src', 'index.html'), 'utf8');
  assert.match(indexHtml, /box\.innerHTML\s*=\s*tpl\.preprint[\s\S]{0,160}slipPagesHtml\(kind,\s*buildPrevSample\(\)/);
});
