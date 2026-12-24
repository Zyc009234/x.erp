import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const indexHtml = fs.readFileSync(path.join(rootDir, 'src/index.html'), 'utf8');

function extractFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start !== -1, `Missing function ${name}`);
  let paren = 0, bodyStart = -1;
  for (let i = src.indexOf('(', start); i < src.length; i++) {
    if (src[i] === '(') paren++;
    else if (src[i] === ')') {
      paren--;
      if (paren === 0) { bodyStart = src.indexOf('{', i); break; }
    }
  }
  assert.ok(bodyStart !== -1, `Missing body for ${name}`);
  let depth = 0, inStr = '', esc = false;
  for (let i = bodyStart; i < src.length; i++) {
    const ch = src[i];
    if (esc) { esc = false; continue; }
    if (inStr) {
      if (ch === '\\') { esc = true; continue; }
      if (ch === inStr) inStr = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function ${name}`);
}

function buildPrintSandbox() {
  const lines = indexHtml.split('\n');
  const papersLine = lines.find((l) => l.startsWith('const PAPERS ='));
  const isRcLine = lines.find((l) => l.startsWith('const isReceiptPaper ='));
  const isPinLine = lines.find((l) => l.startsWith('const isPinPaperKey ='));
  const printOnlyLine = lines.find((l) => l.startsWith('const PRINT_ONLY ='));
  const salesColsLine = lines.find((l) => l.startsWith('const SALES_PRINT_COLUMNS='));
  const salesCssStart = indexHtml.indexOf('const SALES_PRINT_CSS =');
  const salesCssEnd = indexHtml.indexOf('function salesGroupNumber(', salesCssStart);
  const salesCssDecl = indexHtml.slice(salesCssStart, salesCssEnd);

  const ctx = {
    PRINT_FONTS: {
      song: '"SimSun","Songti SC",serif',
      simhei: '"SimHei","Heiti SC",sans-serif',
      hei: '"Microsoft YaHei",sans-serif',
      kai: '"KaiTi",serif',
    },
    SLIP_KINDS: {
      sales: {
        name: '销售单',
        party: '客户',
        signs: '审核,发货,客户签收',
        cols: [
          { k: 'idx', label: '序号', on: true },
          { k: 'name', label: '商品名称', on: true },
          { k: 'spec', label: '规格', on: true },
          { k: 'sku', label: '编号/货号', on: true },
          { k: 'barcode', label: '条形码', on: true },
          { k: 'qty', label: '数量', on: true },
          { k: 'unit', label: '单位', on: true },
          { k: 'price', label: '单价', on: true },
          { k: 'amount', label: '金额', on: true },
          { k: 'note', label: '备注', on: true },
        ],
        meta: ['no', 'date', 'party', 'address', 'contact', 'wh'],
      },
    },
    db: {
      settings: { company: '顺仁工贸测试有限公司', print: {} },
      accounts: [{ id: 'a1', name: '微信收款' }],
      finance: [],
      products: [],
      customers: [],
      warehouses: [{ id: 'w1', name: '主仓' }],
    },
    ME: { name: '管理员' },
    esc: (s) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'),
    fmtTime: () => '2026-12-17 19:58',
    fmtPrice: (n) => Number(n || 0).toFixed(2),
    num: (n) => String(Number(n || 0)),
    sum: (arr, fn) => arr.reduce((s, x) => s + Number(fn(x) || 0), 0),
    currencyFor: () => 'CNY',
    currencyUpper: (n) => `人民币${Number(n || 0).toFixed(2)}元整`,
    isCustomPrintCol: () => false,
    slipData: (_kind, o) => ({
      meta: {
        no: o.no,
        date: o.date,
        party: ['客户', o.customerName || '海通格（青岛）成套产业有限公司'],
        address: o.address || '山东省济南市高新区工业南路88号',
        contact: o.contact || '张经理 13800138000',
        wh: '主仓',
      },
      items: o.items,
      creator: '管理员',
      handler: '业务员',
      approver: '财务审核',
      remark: o.remark || '请按清单核对数量与规格后签收',
      discount: o.discount || 0,
      shippingFee: o.shippingFee || 0,
      voided: '',
      stamp: '',
    }),
    slipTpl: (kind, override) => {
      const t = override || {};
      const isPinDef = ctx.isPinPaperKey(t.paper);
      return {
        title: '销售单',
        header: '',
        footer: '',
        shopAddress: '福安市秦溪洋工业区',
        shopPhone: '0593-8888888',
        signs: '审核,发货,客户签收',
        fontSize: isPinDef ? 14 : 12,
        upper: true,
        printer: true,
        paper: '',
        paperW: 0,
        marginTop: null,
        marginRight: null,
        marginBottom: null,
        marginLeft: null,
        font: isPinDef ? 'simhei' : 'song',
        boldBody: false,
        cols: ctx.SLIP_KINDS[kind].cols,
        meta: { no: true, date: true, party: true, address: true, contact: true, wh: true },
        ...t,
      };
    },
  };

  vm.createContext(ctx);
  const code = [
    papersLine,
    isRcLine,
    isPinLine,
    printOnlyLine,
    salesColsLine,
    salesCssDecl,
    extractFn(indexHtml, 'salesGroupNumber'),
    extractFn(indexHtml, 'salesPrintPage'),
    extractFn(indexHtml, 'salesPrintPages'),
    extractFn(indexHtml, 'preprintPageMetrics'),
    extractFn(indexHtml, 'printStyle'),
    'this.PAPERS = PAPERS; this.isPinPaperKey = isPinPaperKey;',
  ].join('\n');
  vm.runInContext(code, ctx);
  return ctx;
}

test('PAPERS.third spec, pin-feed defaults, and printStyle safe width/margins', () => {
  const ctx = buildPrintSandbox();
  assert.ok(ctx.PAPERS.third, 'PAPERS.third should exist');
  assert.equal(ctx.PAPERS.third[0], '三等分 241×93.1（可用215mm）');
  assert.equal(ctx.PAPERS.third[1], '215mm 93.1mm');
  assert.equal(ctx.PAPERS.third[2], 3);
  assert.equal(ctx.isPinPaperKey('third'), true);
  assert.equal(ctx.isPinPaperKey('half'), true);
  assert.equal(ctx.isPinPaperKey('full'), true);
  assert.equal(ctx.isPinPaperKey('a4'), false);

  // Default template for third uses pin-feed clarity defaults (SimHei + 14px)
  const tplThird = ctx.slipTpl('sales', { paper: 'third' });
  assert.equal(tplThird.font, 'simhei');
  assert.equal(tplThird.fontSize, 14);

  // printStyle for third: 198mm safe width, 4mm margins -> 190mm contentW, 93.1mm height, no @page size rotation trap
  const spec = ctx.printStyle('third', tplThird);
  assert.equal(spec.pageH, 93.1);
  assert.equal(spec.marginY, 4);
  assert.equal(spec.contentW, 190);
  assert.match(spec.css, /@page\{margin:4mm 4mm\}/);
  assert.doesNotMatch(spec.css, /@page\{size:/);
  assert.match(spec.css, /width:min\(190mm,100%\)!important/);
  assert.match(spec.css, /\.foot\{margin-top:6px;font-size:12px;color:#000;text-align:right\}/);
  assert.match(spec.css, /\.s-sign>span:last-child\{flex:1\.4 1 0\}/);
  assert.match(spec.css, /\.sales-print \.sales-meta\{margin:1\.5mm 0 1mm;line-height:1\.3\}/);

  // Custom paperW respected on third
  const specNarrow = ctx.printStyle('third', { ...tplThird, paperW: 190 });
  assert.equal(specNarrow.contentW, 182);

  // Template preview paperDim matches third dimensions in source
  assert.match(indexHtml, /if \(k === 'third'\) return \{ w: tpl\.paperW \|\| 198, h: 93\.1, pad \};/);
  assert.match(indexHtml, /const defMY = k === 'third' \? 4 : isP \? 6 : 8;/);
});

test('third-sheet sales slip preserves remark column, uppercase total, customer signature, and paginates long product names', () => {
  const ctx = buildPrintSandbox();
  const tpl = ctx.slipTpl('sales', { paper: 'third' });

  // 1) Short 2-item order stays on 1 page with remark column, uppercase total, and customer signature
  const shortOrder = {
    no: 'SO20261217001',
    date: '2026-12-17',
    received: 320,
    offset: 0,
    discount: 0,
    shippingFee: 0,
    remark: '三等分针式纸测试备注，确保不截断',
    items: [
      { p: { name: '不锈钢螺栓 M18*1.5-70A', spec: '304', sku: 'BL-01', barcode: '6901234567890' }, qty: 10, unit: '盒', price: 20, amount: 200, note: '加急发货' },
      { p: { name: '防雨帽 DN50', spec: '加厚', sku: 'FY-02', barcode: '6901234567891' }, qty: 6, unit: '个', price: 20, amount: 120, note: '随货带合格证' },
    ],
  };
  const singleHtml = ctx.salesPrintPages(shortOrder, { showMoney: true, tpl, paper: 'third' });
  assert.equal((singleHtml.match(/class="page"/g) || []).length, 1);
  assert.match(singleHtml, /data-col="note"[^>]*>加急发货</);
  assert.match(singleHtml, /大写：人民币320\.00元整/);
  assert.match(singleHtml, /客户签收：/);
  assert.match(singleHtml, /第1页\/共1页/);

  // 2) Long product names across 6 items paginate cleanly on 93.1mm third-sheet
  const longOrder = {
    ...shortOrder,
    no: 'SO20261217002',
    items: Array.from({ length: 6 }, (_, i) => ({
      p: {
        name: `超长规格工业级不锈钢高压防爆数显油量控制器总成第${i + 1}批次定制型号`,
        spec: 'AC220V/DN80',
        sku: `LONG-00${i + 1}`,
        barcode: `69000000000${i + 1}`,
      },
      qty: 2,
      unit: '套',
      price: 150,
      amount: 300,
      note: `第${i + 1}行备注信息`,
    })),
  };
  const multiHtml = ctx.salesPrintPages(longOrder, { showMoney: true, tpl, paper: 'third' });
  const pageCount = (multiHtml.match(/class="page"/g) || []).length;
  assert.ok(pageCount >= 2, `Expected multi-page pagination on 93.1mm third-sheet, got ${pageCount}`);
  assert.match(multiHtml, new RegExp(`第1页/共${pageCount}页`));
  assert.match(multiHtml, new RegExp(`第${pageCount}页/共${pageCount}页`));
  assert.match(multiHtml, /第6行备注信息/);
});

test('backend persists switching existing template to third (241x93.1) and back to half/a4', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-third-'));
  const port = 19900 + Math.floor(Math.random() * 400);
  const child = spawn(process.execPath, [path.join(rootDir, 'src/server.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_ADMIN_PASSWORD: 'TestPassword123!' },
    stdio: 'ignore',
  });
  const url = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 60; i++) {
      try { if ((await fetch(`${url}/api/ping`)).ok) { ready = true; break; } } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(ready, 'server failed to start');
    const login = await (await fetch(`${url}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: 'admin', password: 'TestPassword123!' }),
    })).json();
    const headers = { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/json' };

    // Save sales template switched to third
    const saveThird = await fetch(`${url}/api/settings/print`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        kind: 'sales',
        tpl: { title: '送货单', paper: 'third', paperW: 198, font: 'simhei', fontSize: 14, signs: '审核,发货,客户签收', upper: true },
      }),
    });
    assert.equal(saveThird.status, 200);
    const data1 = await (await fetch(`${url}/api/data`, { headers })).json();
    const t1 = data1.settings.printTpl.sales;
    assert.ok(t1, 'Missing saved sales template');
    assert.equal(t1.paper, 'third');
    assert.equal(t1.paperW, 198);
    assert.equal(t1.font, 'simhei');
    assert.equal(t1.fontSize, 14);

    // Switch back to half without losing other template settings
    const saveHalf = await fetch(`${url}/api/settings/print`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({
        kind: 'sales',
        tpl: { ...t1, paper: 'half' },
      }),
    });
    assert.equal(saveHalf.status, 200);
    const data2 = await (await fetch(`${url}/api/data`, { headers })).json();
    const t2 = data2.settings.printTpl.sales;
    assert.equal(t2.paper, 'half');
    assert.equal(t2.title, '送货单');
  } finally {
    child.kill('SIGTERM');
    await new Promise((r) => setTimeout(r, 150));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
