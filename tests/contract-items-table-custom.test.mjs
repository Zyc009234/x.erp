import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const cr = require('../src/contract-richtext.js');
const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.js');
const HTML = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');

function todayStr() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}

function countBodyRows(html) {
  let n = 0;
  const re = /<tbody\b[^>]*>([\s\S]*?)<\/tbody>/gi;
  let m;
  while ((m = re.exec(String(html || '')))) {
    const trs = m[1].match(/<tr\b/gi);
    n += trs ? trs.length : 0;
  }
  return n;
}

function extractHeaders(html) {
  const m = /<thead><tr>([\s\S]*?)<\/tr><\/thead>/i.exec(String(html || ''));
  if (!m) return [];
  return [...m[1].matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>/gi)].map(x => x[1]);
}

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-ct-cols-'));
  const port = 47200 + Math.floor(Math.random() * 500);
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
    await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(ready, 'server booted');
  const req = async (m, p, b, tok = '') => {
    const r = await fetch(base + p, {
      method: m,
      headers: { ...(tok ? { Authorization: 'Bearer ' + tok } : {}), ...(b !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: b !== undefined ? JSON.stringify(b) : undefined,
    });
    const text = await r.text();
    let data = {};
    try { data = JSON.parse(text); } catch { data = { raw: text }; }
    return { status: r.status, data };
  };
  const ok = async (m, p, b, tok = '') => {
    const r = await req(m, p, b, tok);
    assert.equal(r.status, 200, `${m} ${p} -> ${r.status}: ${JSON.stringify(r.data)}`);
    return r.data;
  };
  const adminTok = (await ok('POST', '/api/login', { username: 'admin', password: 'TestPassword123!' })).token;
  await ok('PUT', '/api/settings', {
    company: '清风测试有限公司',
    modules: ['dashboard', 'inventory', 'products', 'purchase', 'sales', 'parties', 'finance', 'reports', 'agri'],
    orderApprove: { sales: false, purchase: false },
    currency: { enabled: true, base: 'CNY', sales: 'USD', purchase: 'CNY', rate: 0.14 },
  }, adminTok);
  return { req, ok, adminTok, dir, base };
}

test('1. Default 7 columns backward compatibility & sanitization rules', () => {
  const def = cr.getDefaultContractItemsTableConfig();
  assert.equal(def.columns.length, 18);
  const vis = def.columns.filter(c => c.visible).map(c => c.label);
  assert.deepEqual(vis, ['序号', '商品名称', '规格', '数量', '单位', '单价', '小计']);

  // Null config preserves exact legacy rendering
  const legacyHtml = cr.renderContractItemsTableHtml([{ name: '旧商品', spec: '', qty: 2, unit: '件', price: 10 }], { label: '元' });
  assert.deepEqual(extractHeaders(legacyHtml), ['序号', '商品名称', '规格', '数量', '单位', '单价(元)', '小计(元)']);
  assert.match(legacyHtml, />-<\/td>/);
  assert.doesNotMatch(legacyHtml, /<colgroup>/);

  // Legacy plain docNo format preserved
  const legacyMd = cr.renderContractItemsTableMarkdown([{ docNo: 'PO-1', name: '大豆', qty: 5, unit: '吨', price: 4000, amount: 20000 }], { label: 'CNY', legacyPlainDocNo: true });
  assert.match(legacyMd, /^\| 序号 \| 来源单号 \| 商品名称 \| 数量 \| 单位 \| 单价\(CNY\) \| 小计\(CNY\) \|/);

  // Strict reject when 0 visible columns
  assert.throws(() => cr.sanitizeContractItemsTableConfig({ columns: [{ key: 'idx', visible: false }] }, { strict: true }), /至少需要保留 1 列/);

  // Non-strict falls back to default 7 visible
  const nonStrict = cr.sanitizeContractItemsTableConfig({ columns: [{ key: 'idx', visible: false }] }, { strict: false });
  assert.equal(nonStrict.columns.filter(c => c.visible).length, 7);

  // Unknown keys dropped, duplicates deduped, pipe/newline stripped, widths clamped
  const cleaned = cr.sanitizeContractItemsTableConfig({
    columns: [
      { key: 'evil_xss', visible: true, label: '<script>x</script>' },
      { key: 'sku', visible: true, label: '料号|代码\n换行', width: 2 },
      { key: 'sku', visible: false, label: '重复忽略', width: 50 },
      { key: 'name', visible: true, label: '产品全称', width: 99 },
    ],
  }, { strict: true });
  assert.equal(cleaned.columns.length, 18);
  assert.ok(!cleaned.columns.some(c => c.key === 'evil_xss'));
  assert.equal(cleaned.columns[0].key, 'sku');
  assert.equal(cleaned.columns[0].visible, true);
  assert.equal(cleaned.columns[0].label, '料号 代码 换行');
  assert.equal(cleaned.columns[0].width, 3);
  assert.equal(cleaned.columns[1].key, 'name');
  assert.equal(cleaned.columns[1].width, 80);
});

test('2. Custom columns render matching HTML, Markdown, Word structure, XSS escaping, empty-field —, and long names wrap', () => {
  const cfg = {
    columns: [
      { key: 'idx', visible: true, label: '项次', width: 6 },
      { key: 'sku', visible: true, label: 'SKU编码', width: 12 },
      { key: 'brand', visible: true, label: '品牌', width: 10 },
      { key: 'color', visible: true, label: '颜色', width: 8 },
      { key: 'name', visible: true, label: '商品名称（含长文本）', width: 24 },
      { key: 'qty', visible: true, label: '数量', width: 8 },
      { key: 'unit', visible: true, label: '单位', width: 6 },
      { key: 'price', visible: true, label: '单价', width: 12 },
      { key: 'amount', visible: true, label: '小计', width: 14 },
      { key: 'note', visible: true, label: '行备注', width: 0 },
    ],
  };
  const items = [
    {
      sku: 'SKU-A01', brand: '品牌甲', color: '深海蓝',
      name: '超长规格工业级不锈钢无缝弯头产品名称_SuperLongProductName_EN_ES_繁體測試',
      qty: 10, unit: '件', price: 12.5, lineDiscount: 5, note: '防潮|包装\n加急',
    },
    { sku: '', brand: '', color: '', name: '缺省空列商品', qty: 1, unit: '个', price: 20, note: '' },
  ];
  const html = cr.renderContractItemsTableHtml(items, { label: 'USD', itemsTableConfig: cfg });
  assert.deepEqual(extractHeaders(html), ['项次', 'SKU编码', '品牌', '颜色', '商品名称（含长文本）', '数量', '单位', '单价(USD)', '小计(USD)', '行备注']);
  assert.match(html, /<colgroup><col style="width:/);
  assert.match(html, /table-layout:fixed/);
  assert.match(html, /word-break:break-word/);
  assert.match(html, />120\.00<\/td>/, 'amount respects lineDiscount (10*12.5 - 5 = 120.00)');
  assert.match(html, />—<\/td>/, 'empty optional fields render safely as em-dash');
  assert.doesNotMatch(html, /undefined|null/);

  const md = cr.renderContractItemsTableMarkdown(items, { label: 'USD', itemsTableConfig: cfg });
  assert.match(md, /\| 项次 \| SKU编码 \| 品牌 \| 颜色 \| 商品名称（含长文本） \| 数量 \| 单位 \| 单价\(USD\) \| 小计\(USD\) \| 行备注 \|/);
  assert.match(md, /防潮／包装 加急/, 'pipe and newline escaped in markdown');
  assert.match(md, /\| — \| — \| — \| 缺省空列商品 \|/);

  // XSS escaping in custom label & item values
  const xssCfg = { columns: [{ key: 'name', visible: true, label: '<img src=x onerror=alert(1)>' }] };
  const xssHtml = cr.renderContractItemsTableHtml([{ name: '<script>evil()</script>' }], { itemsTableConfig: xssCfg });
  assert.doesNotMatch(xssHtml, /<script>|<img/i);

  // Word document structure inspection
  const sub = cr.substituteContractHtml('<h1>购销合同</h1><p>{{itemsTable}}</p>', {}, { itemsTableHtml: html, expectedItemCount: 2 });
  const wordDoc = cr.buildContractWordDocumentHtml({
    title: '自定义列测试合同', no: 'HT-2026-0099', date: '2026-12-30',
    headerTitle: '自定义列测试合同', bodyHtml: sub.html + '<script>alert(1)</script>',
  });
  assert.ok(wordDoc.startsWith('\uFEFF<!DOCTYPE html>'), 'Word doc starts with UTF-8 BOM');
  assert.match(wordDoc, /xmlns:o="urn:schemas-microsoft-com:office:office"/);
  assert.match(wordDoc, /xmlns:w="urn:schemas-microsoft-com:office:word"/);
  assert.match(wordDoc, /<w:WordDocument><w:View>Print<\/w:View>/);
  assert.match(wordDoc, /@page \{ size: A4 portrait;/);
  assert.match(wordDoc, /thead \{ display: table-header-group; \}/);
  assert.match(wordDoc, /<colgroup>/);
  assert.match(wordDoc, /SKU编码/);
  assert.match(wordDoc, /繁體測試/);
  assert.doesNotMatch(wordDoc, /<script/i);
});

test('3. Large tables: 200-row & 300-row custom-column tables preserve ALL rows with repeating headers; >2000 cell overflow strictly blocks', () => {
  // 200 rows x 9 cols = 1800 data cells + 2*9 = 18 header cells = 1818 <= 2000
  const cfg9 = {
    columns: ['idx', 'sku', 'brand', 'name', 'qty', 'unit', 'price', 'amount', 'note'].map(key => ({ key, visible: true, label: key, width: 0 })),
  };
  const items200 = Array.from({ length: 200 }, (_, i) => ({ sku: 'S' + (i + 1), brand: 'B', name: '商品' + (i + 1), qty: 1, unit: '件', price: i + 1 }));
  const html200 = cr.renderContractItemsTableHtml(items200, { itemsTableConfig: cfg9 });
  const sub200 = cr.substituteContractHtml('<p>{{itemsTable}}</p>', {}, { itemsTableHtml: html200, expectedItemCount: 200 });
  assert.equal(countBodyRows(sub200.html), 200);
  assert.equal((sub200.html.match(/<thead>/g) || []).length, 2, '200 rows chunked into 2 tables with repeating thead');

  // 300 rows x 6 cols = 1800 data cells + 3*6 = 18 header cells = 1818 <= 2000
  const cfg6 = {
    columns: ['idx', 'sku', 'name', 'qty', 'price', 'amount'].map(key => ({ key, visible: true, label: key, width: 0 })),
  };
  const items300 = Array.from({ length: 300 }, (_, i) => ({ sku: 'L' + (i + 1), name: '大表明细' + (i + 1), qty: 1, price: 2 }));
  const html300 = cr.renderContractItemsTableHtml(items300, { itemsTableConfig: cfg6 });
  const sub300 = cr.substituteContractHtml('<p>{{itemsTable}}</p>', {}, { itemsTableHtml: html300, expectedItemCount: 300 });
  assert.equal(countBodyRows(sub300.html), 300);
  assert.equal((sub300.html.match(/<thead>/g) || []).length, 3, '300 rows chunked into 3 tables with repeating thead');

  // 201 rows x 11 cols (> 2000 cells) MUST throw instead of silently truncating
  const cfg11 = {
    columns: ['idx', 'docNo', 'sku', 'category', 'brand', 'color', 'name', 'qty', 'unit', 'price', 'amount'].map(key => ({ key, visible: true, label: key, width: 0 })),
  };
  const items201 = Array.from({ length: 201 }, (_, i) => ({ sku: 'O' + i, name: '超限' + i, qty: 1, unit: '件', price: 1 }));
  const html201 = cr.renderContractItemsTableHtml(items201, { itemsTableConfig: cfg11 });
  assert.throws(() => cr.substituteContractHtml('<p>{{itemsTable}}</p>', {}, { itemsTableHtml: html201, expectedItemCount: 201 }), /超出单份合同承载上限/);
});

test('4. Live HTTP/SQLite: template CRUD, sales/purchase/quotation/grain generation, USD/tax/discount integrity, snapshot immutability, backup/restore & legacy compatibility', async t => {
  const s = await startServer(t);
  const td = todayStr();
  const wh = (await s.ok('GET', '/api/data', undefined, s.adminTok)).data.warehouses[0].id;
  const cust = await s.ok('POST', '/api/customers', { name: '清风客户A', contact: '李四', phone: '13900001111' }, s.adminTok);
  const sup = await s.ok('POST', '/api/suppliers', { name: '清风供应商B', contact: '王五', phone: '13900002222' }, s.adminTok);
  const prod = await s.ok('POST', '/api/products', {
    name: '精密阀门', sku: 'VLV-100', category: '工业阀', brand: '清风牌', color: '银灰',
    barcode: '6901234567890', spec: 'DN50', unit: '台', cost: 80, price: 120,
  }, s.adminTok);

  // Reject invalid template with 0 visible columns (both routes)
  const bad1 = await s.req('POST', '/api/contract-layouts', {
    name: '空列模板', kind: '销售合同', bodyFormat: 'text',
    sections: [{ heading: '正文', text: '{{itemsTable}}' }],
    layout: { itemsTable: { columns: [{ key: 'idx', visible: false }] } },
    idempotencyKey: 'bad-tpl-key-0001',
  }, s.adminTok);
  assert.equal(bad1.status, 400);
  const bad2 = await s.req('POST', '/api/contract-tpls', {
    name: '空列模板2', kind: '销售合同', bodyFormat: 'text', body: '{{itemsTable}}',
    layout: { itemsTable: { columns: [{ key: 'idx', visible: false }] } },
  }, s.adminTok);
  assert.equal(bad2.status, 400);

  // Create custom-column richtext template AND text template via /api/contract-layouts
  const customCfg = {
    columns: [
      { key: 'idx', visible: true, label: '序号', width: 6 },
      { key: 'sku', visible: true, label: '物料编码', width: 12 },
      { key: 'category', visible: true, label: '类别', width: 10 },
      { key: 'brand', visible: true, label: '品牌', width: 10 },
      { key: 'color', visible: true, label: '色号', width: 8 },
      { key: 'name', visible: true, label: '品名', width: 18 },
      { key: 'qty', visible: true, label: '数量', width: 8 },
      { key: 'unit', visible: true, label: '单位', width: 6 },
      { key: 'price', visible: true, label: '单价', width: 10 },
      { key: 'amount', visible: true, label: '金额', width: 12 },
      { key: 'note', visible: true, label: '备注', width: 0 },
    ],
  };
  const richTpl = await s.ok('POST', '/api/contract-layouts', {
    name: '自定义富文本模板', kind: '通用合同', bodyFormat: 'richtext',
    bodyHtml: '<h1>合同</h1><p>甲方：{{company}} 乙方：{{party}}</p><p>{{itemsTable}}</p><p>总额：{{amount}} 优惠：{{discount}} 未税：{{netAmount}} 税额：{{taxAmount}}</p>',
    layout: { headerTitle: '自定义富文本合同', fontSize: 13, columns: 1, itemsTable: customCfg },
    idempotencyKey: 'rich-tpl-key-0001',
  }, s.adminTok);
  assert.deepEqual(richTpl.layout.itemsTable.columns.filter(c => c.visible).map(c => c.key), ['idx', 'sku', 'category', 'brand', 'color', 'name', 'qty', 'unit', 'price', 'amount', 'note']);

  const textTpl = await s.ok('POST', '/api/contract-layouts', {
    name: '自定义纯文本模板', kind: '通用合同', bodyFormat: 'text',
    sections: [{ heading: '商品清单', text: '{{itemsTable}}\n合计：{{amount}}' }],
    layout: { headerTitle: '自定义纯文本合同', fontSize: 14, columns: 1, itemsTable: customCfg },
    idempotencyKey: 'text-tpl-key-0001',
  }, s.adminTok);

  // Legacy template without itemsTable
  const legacyTpl = await s.ok('POST', '/api/contract-tpls', {
    name: '旧版七列模板', kind: '销售合同', bodyFormat: 'text', body: '{{company}}\n{{itemsTable}}\n{{amount}}',
  }, s.adminTok);
  assert.equal(legacyTpl.layout, undefined);

  // 1) Sales order with USD, lineDiscount, remark, tax -> preview & generate contract
  const so = await s.ok('POST', '/api/orders/sales', {
    partyId: cust.id, date: td, wh, currency: 'USD', discount: 10,
    items: [{ productId: prod.id, qty: 3, unit: '台', price: 100, lineDiscount: 20, note: '加急发运', taxRate: 13 }],
  }, s.adminTok);
  const pvSales = await s.ok('POST', `/api/orders/sales/${so.id}/contract-preview`, { tplId: richTpl.id }, s.adminTok);
  assert.deepEqual(extractHeaders(pvSales.contentHtml), ['序号', '物料编码', '类别', '品牌', '色号', '品名', '数量', '单位', '单价(USD)', '金额', '备注']);
  assert.match(pvSales.contentHtml, /VLV-100/);
  assert.match(pvSales.contentHtml, /工业阀/);
  assert.match(pvSales.contentHtml, /清风牌/);
  assert.match(pvSales.contentHtml, /银灰/);
  assert.match(pvSales.contentHtml, /加急发运/);
  assert.match(pvSales.contentHtml, /280\.00/, 'line subtotal preserves lineDiscount (3*100-20)');
  assert.equal(pvSales.snapshot.currency, 'USD');
  assert.equal(pvSales.snapshot.discount, 10);
  assert.equal(pvSales.layout.itemsTable.columns.filter(c => c.visible).length, 11);

  const ctSales = await s.ok('POST', `/api/orders/sales/${so.id}/contracts`, {
    tplId: richTpl.id, version: so.version || 0, newRevision: true, idempotencyKey: 'ct-sales-cust-1',
  }, s.adminTok);
  assert.equal(ctSales.layout.itemsTable.columns.filter(c => c.visible).length, 11);
  const origHtml = ctSales.contentHtml;
  const origLayoutJson = JSON.stringify(ctSales.layout);

  // Move contract to 执行中 -> verify snapshot immutability after product & template mutation!
  const signedCt = await s.ok('PUT', `/api/contracts/${ctSales.id}`, {
    ...ctSales, status: '执行中', version: ctSales.version,
  }, s.adminTok);
  await s.ok('PUT', `/api/products/${prod.id}`, { ...prod, name: '改名后阀门', sku: 'VLV-NEW', brand: '新品牌', color: '黑色' }, s.adminTok);
  await s.ok('POST', '/api/contract-layouts', {
    id: richTpl.id, version: richTpl.version, name: richTpl.name, kind: richTpl.kind,
    bodyFormat: 'richtext', bodyHtml: richTpl.bodyHtml,
    layout: { ...richTpl.layout, itemsTable: { columns: [{ key: 'idx', visible: true, label: '改后序号' }, { key: 'name', visible: true, label: '改后名称' }] } },
    idempotencyKey: 'tpl-edit-after-sign',
  }, s.adminTok);
  const dCheck = await s.ok('GET', '/api/data', undefined, s.adminTok);
  const ctAfter = dCheck.data.contracts.find(x => x.id === signedCt.id);
  assert.equal(ctAfter.contentHtml, origHtml, 'signed contract HTML must NOT change when product or template changes');
  assert.equal(JSON.stringify(ctAfter.layout), origLayoutJson, 'signed contract layout snapshot must NOT change');
  assert.equal(ctAfter.sourceSnapshot.items[0].sku, 'VLV-100');
  assert.equal(ctAfter.sourceSnapshot.items[0].brand, '清风牌');

  // 执行中 contract still rejects overwrite 409
  const badOverwrite = await s.req('PUT', `/api/contracts/${signedCt.id}`, {
    ...ctAfter, contentHtml: '<p>tamper</p>', version: ctAfter.version,
  }, s.adminTok);
  assert.equal(badOverwrite.status, 409);

  // 2) Purchase order via from-documents (text custom template)
  const po = await s.ok('POST', '/api/orders/purchase', {
    partyId: sup.id, date: td, wh,
    items: [{ productId: prod.id, qty: 4, unit: '台', price: 75, note: '采购验货' }],
  }, s.adminTok);
  const ctPo = await s.ok('POST', '/api/contracts/from-documents', {
    kind: '采购合同', tplId: textTpl.id, links: [{ kind: 'purchase', id: po.id }], idempotencyKey: 'ct-po-cust-1',
  }, s.adminTok);
  assert.match(ctPo.content, /\| 序号 \| 物料编码 \| 类别 \| 品牌 \| 色号 \| 品名 \| 数量 \| 单位 \| 单价\(CNY\) \| 金额 \| 备注 \|/);
  assert.match(ctPo.content, /VLV-NEW/);
  assert.match(ctPo.content, /采购验货/);
  assert.equal(ctPo.layout.itemsTable.columns.filter(c => c.visible).length, 11);

  // 3) Quotation via from-documents (text custom template)
  const qt = await s.ok('POST', '/api/quotations', {
    partyId: cust.id, date: td, validUntil: td, items: [{ productId: prod.id, qty: 2, unit: '台', price: 110 }],
  }, s.adminTok);
  const ctQt = await s.ok('POST', '/api/contracts/from-documents', {
    kind: '销售合同', tplId: textTpl.id, links: [{ kind: 'quotation', id: qt.id }], idempotencyKey: 'ct-qt-cust-1',
  }, s.adminTok);
  assert.match(ctQt.content, /物料编码/);
  assert.match(ctQt.content, /新品牌/);

  // 4) Grain doc via from-documents (unsupported line note safely shows —)
  const grain = await s.ok('POST', '/api/graindocs', {
    dir: 'in', wh, date: td, partyType: 'supplier', partyId: sup.id, farmerName: sup.name,
    productId: prod.id, grossWeight: 100, tareWeight: 10, unitPrice: 2,
  }, s.adminTok);
  const ctGrain = await s.ok('POST', '/api/contracts/from-documents', {
    kind: '粮食购销合同', tplId: textTpl.id, links: [{ kind: 'grain', id: grain.id }], idempotencyKey: 'ct-gr-cust-1',
  }, s.adminTok);
  assert.match(ctGrain.content, /物料编码/);
  assert.match(ctGrain.content, /\| — \|/, 'unsupported grain line note safely displays —');

  // 5) Legacy template keeps exact legacy 7-column output
  const pvLeg = await s.ok('POST', `/api/orders/sales/${so.id}/contract-preview`, { tplId: legacyTpl.id }, s.adminTok);
  assert.match(pvLeg.content, /\| 序号 \| 商品名称 \| 规格 \| 数量 \| 单位 \| 单价\(USD\) \| 小计\(USD\) \|/);

  // 6) Backup & restore round-trip preserves layout.itemsTable
  const backup = await s.ok('GET', '/api/backup', undefined, s.adminTok);
  await s.ok('POST', '/api/restore', backup, s.adminTok);
  const dRest = await s.ok('GET', '/api/data', undefined, s.adminTok);
  const restTpl = dRest.data.contractTpls.find(x => x.id === textTpl.id);
  assert.equal(restTpl.layout.itemsTable.columns.filter(c => c.visible).length, 11);
  const restCt = dRest.data.contracts.find(x => x.id === ctSales.id);
  assert.equal(restCt.layout.itemsTable.columns.filter(c => c.visible).length, 11);
});

test('5. Frontend wiring & snapshot safety: 明细表格设置, drag/up/down, restore defaults, Word export, and no template bleed into old contracts', () => {
  assert.match(HTML, /id="agColCfgToggle"[^>]*>.*明细表格设置/);
  assert.match(HTML, /id="agColCfgReset"[^>]*>恢复默认/);
  assert.match(HTML, /data-ct-col-up=/);
  assert.match(HTML, /data-ct-col-down=/);
  assert.match(HTML, /draggable="true"/);
  assert.match(HTML, /data-ct-word=/);
  assert.match(HTML, /id="ctWordBtn"/);
  assert.match(HTML, /function exportContractWord\(/);
  assert.match(HTML, /function buildContractWordHtmlClient\(/);
  // Old contracts must NOT inherit a later-edited template itemsTable or signBlock
  assert.match(HTML, /const baseTplLay = tpl\?\.layout \? \{ fontSize: tpl\.layout\.fontSize, columns: tpl\.layout\.columns, headerTitle: tpl\.layout\.headerTitle \} : \{\};/);
  // Item 2 & 3 UI wiring
  assert.match(HTML, /id="oDeliveryTerm"/);
  assert.match(HTML, /data-sb-toggle/);
  assert.match(HTML, /function mountContractSignBlockEditor\(/);
  assert.match(HTML, /function renderContractSignBlockHtmlClient\(/);
});

test('6. Item 2 & 3 unit: resolveContractDeliveryTerm, signBlock sanitizer, buyer/seller role mapping, stamp/date blankness & Word structure', () => {
  // Delivery term rules
  assert.equal(cr.resolveContractDeliveryTerm([]), '', 'no sales source returns safe empty');
  assert.equal(cr.resolveContractDeliveryTerm([{ no: 'SO1', deliveryTerm: '' }]), '（待确认交货时间，请手工填写）');
  assert.equal(cr.resolveContractDeliveryTerm([{ no: 'SO1', deliveryTerm: '2.5–3个月' }]), '2.5–3个月');
  assert.equal(cr.resolveContractDeliveryTerm([
    { no: 'SO1', deliveryTerm: '收到全款后2个工作日' },
    { no: 'SO2', deliveryTerm: '收到全款后2个工作日' },
  ]), '收到全款后2个工作日');
  const mixedTerm = cr.resolveContractDeliveryTerm([
    { no: 'SO1', deliveryTerm: '2.5–3个月' },
    { no: 'SO2', deliveryTerm: '' },
    { no: 'SO3', deliveryTerm: '2027-03-15' },
  ]);
  assert.match(mixedTerm, /SO1：2\.5–3个月/);
  assert.match(mixedTerm, /SO2：未填写/);
  assert.match(mixedTerm, /SO3：2027-03-15/);
  assert.match(mixedTerm, /多单货期不一致，请手工确认/);

  // SignBlock validation
  assert.equal(cr.sanitizeContractSignBlock(null), undefined);
  assert.throws(() => cr.sanitizeContractSignBlock({ enabled: true, rows: [] }, { strict: true }), /至少需要保留 1 行/);
  const baseSb = cr.getDefaultContractSignBlock({ enabled: true });
  assert.equal(baseSb.rows.length, 7);
  assert.deepEqual(baseSb.rows.map(r => r.label), ['盖章', '单位名称', '税号', '地址', '开户银行', '账号', '日期']);

  // Sales contract: left (需方) = customer, right (供方) = company
  const selfCo = { invoiceTitle: '我方科技公司', taxId: '91SELF001', regAddress: '我方地址1号', bankName: '我方银行', bankAccount: '62220001' };
  const custCo = { invoiceTitle: '客户实业', taxId: '91CUST002', regAddress: '客户地址2号', bankName: '客户银行', bankAccount: '62220002' };
  const supCo = { invoiceTitle: '供应商厂', taxId: '91SUP003', regAddress: '供方地址3号', bankName: '供方银行', bankAccount: '62220003' };

  const salesSb = cr.materializeContractSignBlock(baseSb, { kind: '销售合同', partyType: 'customer', company: selfCo, party: custCo });
  assert.equal(salesSb.rows.find(r => r.key === 'stamp').left, '', 'never auto-stamps');
  assert.equal(salesSb.rows.find(r => r.key === 'stamp').right, '', 'never auto-stamps');
  assert.equal(salesSb.rows.find(r => r.key === 'signDate').left, '', 'never auto-fills signing date');
  assert.equal(salesSb.rows.find(r => r.key === 'signDate').right, '', 'never auto-fills signing date');
  assert.equal(salesSb.rows.find(r => r.key === 'unitName').left, '客户实业');
  assert.equal(salesSb.rows.find(r => r.key === 'unitName').right, '我方科技公司');
  assert.equal(salesSb.rows.find(r => r.key === 'bankAccount').left, '62220002');
  assert.equal(salesSb.rows.find(r => r.key === 'bankAccount').right, '62220001');

  // Purchase contract: left (需方) = company, right (供方) = supplier
  const purSb = cr.materializeContractSignBlock(baseSb, { kind: '采购合同', partyType: 'supplier', company: selfCo, party: supCo });
  assert.equal(purSb.rows.find(r => r.key === 'unitName').left, '我方科技公司');
  assert.equal(purSb.rows.find(r => r.key === 'unitName').right, '供应商厂');
  assert.equal(purSb.rows.find(r => r.key === 'taxNo').left, '91SELF001');
  assert.equal(purSb.rows.find(r => r.key === 'taxNo').right, '91SUP003');

  // Missing optional fields remain blank (never fabricated)
  const sparseSb = cr.materializeContractSignBlock(baseSb, { kind: '销售合同', partyType: 'customer', company: { company: '仅公司名' }, party: { name: '仅客户名' } });
  assert.equal(sparseSb.rows.find(r => r.key === 'taxNo').left, '');
  assert.equal(sparseSb.rows.find(r => r.key === 'bankAccount').left, '');

  // Word structure with custom signBlock (no duplicate sign table, stamp cell height preserved)
  const wordDoc = cr.buildContractWordDocumentHtml({
    title: '三项联动测试合同', no: 'HT-2026-0888', date: '2026-12-30',
    bodyHtml: '<p>交货时间：收到全款后2个工作日</p>',
    signBlock: salesSb,
  });
  assert.ok(wordDoc.startsWith('\uFEFF<!DOCTYPE html>'));
  assert.match(wordDoc, /xmlns:w="urn:schemas-microsoft-com:office:word"/);
  assert.equal((wordDoc.match(/class="ct-sign-tbl"/g) || []).length, 1);
  assert.match(wordDoc, /height:54px/);
  assert.match(wordDoc, /需方/);
  assert.match(wordDoc, /供方/);
  assert.match(wordDoc, /客户实业/);
  assert.match(wordDoc, /我方科技公司/);
  assert.doesNotMatch(wordDoc, /<script/i);
});

test('7. Live HTTP/SQLite: Item 1 + Item 2 + Item 3 integration, multi-sales conflicting deliveryTerms, role swap, immutability, legacy safety & backup/restore', async t => {
  const s = await startServer(t);
  const td = todayStr();
  await s.ok('PUT', '/api/settings', {
    company: '星辰制造有限公司',
    invoiceTitle: '星辰制造（开票抬头）',
    taxId: '91310000SELF0001X',
    regAddress: '上海市浦东新区示例路100号',
    bankName: '招商银行上海分行',
    bankAccount: '1219000011112222',
  }, s.adminTok);
  const wh = (await s.ok('GET', '/api/data', undefined, s.adminTok)).data.warehouses[0].id;
  const cust = await s.ok('POST', '/api/customers', {
    name: '清风买家', invoiceTitle: '清风买家有限公司', taxId: '91310000CUST0002Y',
    regAddress: '杭州市西湖区示例路88号', bankName: '工商银行杭州分行', bankAccount: '1202000033334444',
  }, s.adminTok);
  const sup = await s.ok('POST', '/api/suppliers', {
    name: '上游钢厂', invoiceTitle: '上游钢厂有限公司', taxId: '91310000SUP0003Z',
    regAddress: '苏州市工业园区示例路66号', bankName: '建设银行苏州分行', bankAccount: '3225000055556666',
  }, s.adminTok);
  const prod = await s.ok('POST', '/api/products', {
    name: '定制法兰', sku: 'FLG-99', brand: '星辰牌', spec: 'DN100', unit: '件', cost: 50, price: 100,
  }, s.adminTok);

  // Sales orders with free-text delivery terms (no date parsing, zero stock/finance side effects)
  const so1 = await s.ok('POST', '/api/orders/sales', {
    partyId: cust.id, date: td, wh, deliveryTerm: '2.5–3个月',
    items: [{ productId: prod.id, qty: 2, unit: '件', price: 100 }],
  }, s.adminTok);
  const so2 = await s.ok('POST', '/api/orders/sales', {
    partyId: cust.id, date: td, wh, deliveryTerm: '收到全款后2个工作日',
    items: [{ productId: prod.id, qty: 3, unit: '件', price: 100 }],
  }, s.adminTok);
  const soEmpty = await s.ok('POST', '/api/orders/sales', {
    partyId: cust.id, date: td, wh,
    items: [{ productId: prod.id, qty: 1, unit: '件', price: 100 }],
  }, s.adminTok);
  assert.equal(so1.deliveryTerm, '2.5–3个月');
  assert.equal(so2.deliveryTerm, '收到全款后2个工作日');
  assert.equal(soEmpty.deliveryTerm, '');

  // Edit & copy preserve deliveryTerm without altering stock/status
  const so1Edit = await s.ok('PUT', `/api/orders/sales/${so1.id}`, {
    ...so1, partyId: cust.id, deliveryTerm: '2027-03-15', version: so1.version,
    items: [{ productId: prod.id, qty: 2, unit: '件', price: 100 }],
  }, s.adminTok);
  assert.equal(so1Edit.deliveryTerm, '2027-03-15');
  assert.equal(so1Edit.status, '待发货');
  const soCopy = await s.ok('GET', `/api/orders/sales/${so1Edit.id}/copy`, undefined, s.adminTok);
  assert.equal(soCopy.deliveryTerm, '2027-03-15');

  // Create unified template combining Item 1 + Item 2 + Item 3
  const tpl = await s.ok('POST', '/api/contract-layouts', {
    name: '三合一综合合同模板', kind: '通用合同', bodyFormat: 'richtext',
    bodyHtml: '<h1>购销合同</h1><p>交货时间：{{deliveryTerm}}</p><p>{{itemsTable}}</p><p>总额：{{amount}}</p>',
    layout: {
      headerTitle: '三合一购销合同', fontSize: 13, columns: 1,
      itemsTable: {
        columns: [
          { key: 'idx', visible: true, label: '序号', width: 8 },
          { key: 'sku', visible: true, label: '编码', width: 16 },
          { key: 'brand', visible: true, label: '品牌', width: 14 },
          { key: 'name', visible: true, label: '品名', width: 26 },
          { key: 'qty', visible: true, label: '数量', width: 10 },
          { key: 'price', visible: true, label: '单价', width: 12 },
          { key: 'amount', visible: true, label: '小计', width: 14 },
        ],
      },
      signBlock: {
        enabled: true, leftTitle: '需方', rightTitle: '供方',
        rows: [
          { key: 'stamp', label: '盖章', left: '', right: '', isStamp: true },
          { key: 'unitName', label: '单位名称', left: '', right: '' },
          { key: 'taxNo', label: '税号', left: '', right: '' },
          { key: 'address', label: '地址', left: '', right: '' },
          { key: 'bankName', label: '开户银行', left: '', right: '' },
          { key: 'bankAccount', label: '账号', left: '', right: '' },
          { key: 'signDate', label: '日期', left: '', right: '' },
          { key: 'contactPhone', label: '补充电话', left: '', right: '' },
        ],
      },
    },
    idempotencyKey: 'tpl-3in1-key-0001',
  }, s.adminTok);

  // A) Single sales contract (filled deliveryTerm)
  const ctS = await s.ok('POST', `/api/orders/sales/${so2.id}/contracts`, {
    tplId: tpl.id, version: so2.version || 0, newRevision: true, idempotencyKey: 'ct-3in1-sales-1',
  }, s.adminTok);
  assert.match(ctS.contentHtml, /收到全款后2个工作日/);
  assert.deepEqual(extractHeaders(ctS.contentHtml), ['序号', '编码', '品牌', '品名', '数量', '单价(USD)', '小计(USD)']);
  assert.equal(ctS.sourceSnapshot.deliveryTerm, '收到全款后2个工作日');
  assert.equal(ctS.layout.signBlock.enabled, true);
  assert.equal(ctS.layout.signBlock.rows.length, 8);
  assert.equal(ctS.layout.signBlock.rows.find(r => r.key === 'unitName').left, '清风买家有限公司');
  assert.equal(ctS.layout.signBlock.rows.find(r => r.key === 'unitName').right, '星辰制造（开票抬头）');
  assert.equal(ctS.layout.signBlock.rows.find(r => r.key === 'stamp').left, '');
  assert.equal(ctS.layout.signBlock.rows.find(r => r.key === 'signDate').left, '');

  // B) Single sales contract (empty deliveryTerm -> explicit placeholder, never fabricated)
  const pvEmpty = await s.ok('POST', `/api/orders/sales/${soEmpty.id}/contract-preview`, { tplId: tpl.id }, s.adminTok);
  assert.match(pvEmpty.contentHtml, /待确认交货时间，请手工填写/);

  // C) Multi-sales from-documents with DIFFERENT deliveryTerms -> per-order breakdown + manual confirmation notice!
  const ctMulti = await s.ok('POST', '/api/contracts/from-documents', {
    kind: '销售合同', tplId: tpl.id,
    links: [{ kind: 'sales', id: so1Edit.id }, { kind: 'sales', id: so2.id }],
    idempotencyKey: 'ct-3in1-multi-1',
  }, s.adminTok);
  assert.ok(ctMulti.contentHtml.includes(so1Edit.no + '：2027-03-15'), 'per-order delivery term for SO1');
  assert.ok(ctMulti.contentHtml.includes(so2.no + '：收到全款后2个工作日'), 'per-order delivery term for SO2');
  assert.match(ctMulti.contentHtml, /多单货期不一致，请手工确认/);

  // D) Purchase contract -> buyer/seller roles swap automatically & deliveryTerm safely blank!
  const po = await s.ok('POST', '/api/orders/purchase', {
    partyId: sup.id, date: td, wh, items: [{ productId: prod.id, qty: 5, unit: '件', price: 50 }],
  }, s.adminTok);
  const ctPo = await s.ok('POST', '/api/contracts/from-documents', {
    kind: '采购合同', tplId: tpl.id, links: [{ kind: 'purchase', id: po.id }],
    idempotencyKey: 'ct-3in1-po-1',
  }, s.adminTok);
  assert.equal(ctPo.layout.signBlock.rows.find(r => r.key === 'unitName').left, '星辰制造（开票抬头）');
  assert.equal(ctPo.layout.signBlock.rows.find(r => r.key === 'unitName').right, '上游钢厂有限公司');
  assert.equal(ctPo.layout.signBlock.rows.find(r => r.key === 'bankAccount').right, '3225000055556666');
  assert.doesNotMatch(ctPo.contentHtml, /待确认交货时间|收到全款后/, 'purchase contract deliveryTerm stays safely empty');

  // E) Snapshot immutability when signed (执行中)
  const signedCt = await s.ok('PUT', `/api/contracts/${ctS.id}`, { ...ctS, status: '执行中', version: ctS.version }, s.adminTok);
  const origSignJson = JSON.stringify(signedCt.layout.signBlock);
  const origHtml = signedCt.contentHtml;
  await s.ok('PUT', '/api/settings', { company: '改名后我方公司', bankAccount: '99999999' }, s.adminTok);
  await s.ok('PUT', `/api/customers/${cust.id}`, { ...cust, invoiceTitle: '改名后客户', bankAccount: '88888888' }, s.adminTok);
  await s.ok('PUT', `/api/orders/sales/${so2.id}`, {
    ...so2, partyId: cust.id, deliveryTerm: '改后10个月', version: so2.version,
    items: [{ productId: prod.id, qty: 3, unit: '件', price: 100 }],
  }, s.adminTok);
  const dAfter = await s.ok('GET', '/api/data', undefined, s.adminTok);
  const ctCheck = dAfter.data.contracts.find(x => x.id === signedCt.id);
  assert.equal(ctCheck.contentHtml, origHtml);
  assert.equal(JSON.stringify(ctCheck.layout.signBlock), origSignJson);
  assert.equal(ctCheck.sourceSnapshot.deliveryTerm, '收到全款后2个工作日');

  // Attempt to tamper signBlock on 执行中 contract -> 409
  const badSignTamper = await s.req('PUT', `/api/contracts/${signedCt.id}`, {
    ...ctCheck, version: ctCheck.version,
    layout: { ...ctCheck.layout, signBlock: { ...ctCheck.layout.signBlock, leftTitle: '篡改标题' } },
  }, s.adminTok);
  assert.equal(badSignTamper.status, 409);

  // F) Legacy template without signBlock produces NO signBlock on new contracts
  const legTpl = await s.ok('POST', '/api/contract-tpls', {
    name: '无签章旧模板', kind: '销售合同', bodyFormat: 'text', body: '{{company}}\n{{itemsTable}}',
  }, s.adminTok);
  const ctLeg = await s.ok('POST', `/api/orders/sales/${so2.id}/contracts`, {
    tplId: legTpl.id, version: so2.version + 1, newRevision: true, idempotencyKey: 'ct-legacy-nosb-1',
  }, s.adminTok);
  assert.equal(ctLeg.layout?.signBlock, undefined);

  // G) Backup & restore round-trip preserves deliveryTerm & signBlock
  const bk = await s.ok('GET', '/api/backup', undefined, s.adminTok);
  await s.ok('POST', '/api/restore', bk, s.adminTok);
  const dRest = await s.ok('GET', '/api/data', undefined, s.adminTok);
  assert.equal(dRest.data.sales.find(x => x.id === so1Edit.id).deliveryTerm, '2027-03-15');
  assert.equal(dRest.data.contractTpls.find(x => x.id === tpl.id).layout.signBlock.rows.length, 8);
  assert.equal(dRest.data.contracts.find(x => x.id === signedCt.id).layout.signBlock.rows.find(r => r.key === 'unitName').left, '清风买家有限公司');
});

function extractClientFn(name) {
  const re = new RegExp(`function\\s+${name}\\s*\\(`);
  const m = re.exec(HTML);
  assert.ok(m, `Missing client function ${name}`);
  let p = HTML.indexOf('(', m.index), pDepth = 0;
  for (; p < HTML.length; p++) {
    if (HTML[p] === '(') pDepth++;
    else if (HTML[p] === ')') { pDepth--; if (pDepth === 0) break; }
  }
  let i = HTML.indexOf('{', p), depth = 0, inS = false, inD = false, inT = false, inLC = false, inBC = false, esc = false;
  for (; i < HTML.length; i++) {
    const ch = HTML[i], nx = HTML[i + 1];
    if (inLC) { if (ch === '\n') inLC = false; continue; }
    if (inBC) { if (ch === '*' && nx === '/') { inBC = false; i++; } continue; }
    if (esc) { esc = false; continue; }
    if (inS || inD || inT) {
      if (ch === '\\') { esc = true; continue; }
      if (inS && ch === "'") inS = false;
      else if (inD && ch === '"') inD = false;
      else if (inT && ch === '`') inT = false;
      continue;
    }
    if (ch === '/' && nx === '/') { inLC = true; i++; continue; }
    if (ch === '/' && nx === '*') { inBC = true; i++; continue; }
    if (ch === "'") { inS = true; continue; }
    if (ch === '"') { inD = true; continue; }
    if (ch === '`') { inT = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') { depth--; if (depth === 0) return HTML.slice(m.index, i + 1); }
  }
  throw new Error(`Unclosed client function ${name}`);
}

function makeContractClientVm(extra = {}) {
  const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  const ctx = vm.createContext({
    esc,
    today: () => todayStr(),
    byId: (arr, id) => (arr || []).find(x => x.id === id) || null,
    db: { settings: {}, customers: [], suppliers: [] },
    ...extra,
  });
  const ctFieldsStart = HTML.indexOf('const CT_ITEM_FIELDS = [');
  const ctFieldsEnd = HTML.indexOf('function getDefaultContractItemsTableConfigClient', ctFieldsStart);
  assert.ok(ctFieldsStart > 0 && ctFieldsEnd > ctFieldsStart);
  const ctSignRowsStart = HTML.indexOf('const CT_SIGN_DEFAULT_ROWS = [');
  const ctSignRowsEnd = HTML.indexOf('function getDefaultContractSignBlockClient', ctSignRowsStart);
  assert.ok(ctSignRowsStart > 0 && ctSignRowsEnd > ctSignRowsStart);
  vm.runInContext([
    HTML.slice(ctFieldsStart, ctFieldsEnd),
    extractClientFn('getDefaultContractItemsTableConfigClient'),
    extractClientFn('sanitizeContractItemsTableConfigClient'),
    extractClientFn('resolveContractTableColumnsClient'),
    extractClientFn('buildContractColgroupClient'),
    extractClientFn('_ctFindPlainMdTableLinesClient'),
    extractClientFn('substituteContractPlainTextClient'),
    extractClientFn('substituteContractPlainSectionsClient'),
    extractClientFn('extractPlainMarkdownTablesClient'),
    extractClientFn('relocatePlainItemsTableIndicesClient'),
    extractClientFn('renderContractContentHtml'),
    extractClientFn('renderContractDocHtml'),
    HTML.slice(ctSignRowsStart, ctSignRowsEnd),
    extractClientFn('sanitizeContractSignBlockClient'),
    extractClientFn('resolveContractTaxNoClient'),
    extractClientFn('materializeContractSignBlockClient'),
    extractClientFn('renderContractSignBlockHtmlClient'),
    extractClientFn('buildContractWordHtmlClient'),
    extractClientFn('contractSignBankBlock'),
  ].join('\n'), ctx);
  return ctx;
}

test('Dot P1: 1-column items table renders consistently as HTML <table> in preview, print, and Word export (HTTP + client VM)', async t => {
  const s = await startServer(t);
  const td = todayStr();
  const wh = (await s.ok('GET', '/api/data', undefined, s.adminTok)).meta.defaultWh || 'w1';
  const cust = await s.ok('POST', '/api/customers', { name: '单列测试客户', contact: '甲' }, s.adminTok);
  const prod = await s.ok('POST', '/api/products', { name: '高速钢钻头', sku: 'DRILL-01', unit: '支', salePrice: 88, costPrice: 40 }, s.adminTok);
  const so = await s.ok('POST', '/api/orders/sales', {
    partyId: cust.id, date: td, wh, items: [{ productId: prod.id, qty: 2, unit: '支', price: 88 }],
  }, s.adminTok);

  const oneColCfg = { columns: [{ key: 'name', visible: true, label: '商品名称', width: 100 }] };
  const tpl = await s.ok('POST', '/api/contract-tpls', {
    name: '单列商品纯文本模板', kind: '销售合同', bodyFormat: 'text',
    body: '采购货物清单：\n{{itemsTable}}\n完毕。',
    layout: { headerTitle: '单列测试合同', fontSize: 13, columns: 1, itemsTable: oneColCfg },
  }, s.adminTok);

  const pv = await s.ok('POST', `/api/orders/sales/${so.id}/contract-preview`, { tplId: tpl.id }, s.adminTok);
  assert.match(pv.content, /\| 商品名称 \|\n\| --- \|\n\| 高速钢钻头 \|/);

  const ct = await s.ok('POST', `/api/orders/sales/${so.id}/contracts`, {
    tplId: tpl.id, version: so.version || 0, newRevision: true, idempotencyKey: 'dot-p1-1col-1',
  }, s.adminTok);
  assert.equal(ct.contentFormat || 'text', 'text');

  const client = makeContractClientVm();
  const previewHtml = client.renderContractContentHtml(ct.content, ct.layout);
  const printHtml = client.renderContractDocHtml(ct, ct.layout);
  const wordHtml = client.buildContractWordHtmlClient(ct, ct.layout);

  for (const [label, out] of [['preview', previewHtml], ['print', printHtml], ['word', wordHtml]]) {
    assert.doesNotMatch(out, /\|\s*---\s*\|/, `${label} must not leak raw Markdown separator`);
    assert.match(out, /<table class="ct-items-tbl" data-ct-table="items"/, `${label} must render explicit items table`);
    assert.match(out, /<th[^>]*>商品名称<\/th>/, `${label} header missing`);
    assert.match(out, /<td[^>]*>高速钢钻头<\/td>/, `${label} body cell missing`);
  }

  // Also verify 1-column alignment separators (:---, :---:, ---:)
  for (const [sep, expectAlign] of [[':---', 'left'], [':---:', 'center'], ['---:', 'right']]) {
    const md = `| 备注 |\n| ${sep} |\n| 质保一年 |`;
    const out = client.renderContractContentHtml(md, {});
    assert.match(out, /<table class="ct-md-tbl"/);
    assert.match(out, new RegExp(`<th[^>]*text-align:${expectAlign}`));
    assert.match(out, new RegExp(`<td[^>]*text-align:${expectAlign}`));
  }
});

test('Dot P2-1: 2-column payment schedule table is NOT styled with 2-column items table 10%/90% widths or alignments; rich-text keeps explicit items marker', () => {
  const client = makeContractClientVm();
  const twoColItemsCfg = {
    columns: [
      { key: 'idx', visible: true, label: '序号', width: 20 },
      { key: 'name', visible: true, label: '商品名称', width: 80 },
    ],
  };
  const body = [
    '付款安排：',
    '| 付款阶段 | 金额(元) |',
    '| --- | --- |',
    '| 预付款 | 3000.00 |',
    '| 尾款 | 7000.00 |',
    '',
    '商品明细：',
    '| 序号 | 商品名称 |',
    '| --- | --- |',
    '| 1 | 数控车床 |',
  ].join('\n');

  for (const [label, html] of [
    ['preview', client.renderContractContentHtml(body, { itemsTable: twoColItemsCfg })],
    ['word', client.buildContractWordHtmlClient({ title: '两表测试', content: body, contentFormat: 'text', _noSign: true }, { itemsTable: twoColItemsCfg })],
  ]) {
    const tables = html.match(/<table\b[\s\S]*?<\/table>/gi) || [];
    assert.equal(tables.length, 2, `${label} should emit exactly 2 tables`);
    const [payTbl, itemTbl] = tables;

    // Payment schedule table MUST keep its own layout and NOT inherit 10%/90% or items marker
    assert.match(payTbl, /^<table class="ct-md-tbl"/, `${label} payment table class`);
    assert.doesNotMatch(payTbl, /ct-items-tbl|data-ct-table="items"/, `${label} payment table must not be tagged as items`);
    assert.doesNotMatch(payTbl, /<colgroup|table-layout:fixed|width:20%|width:80%|width:10%|width:90%/, `${label} payment table must not inherit items widths`);
    assert.match(payTbl, /<th[^>]*text-align:left[^>]*>付款阶段<\/th>/, `${label} payment header 1 left`);
    assert.match(payTbl, /<th[^>]*text-align:right[^>]*>金额\(元\)<\/th>/, `${label} payment header 2 right`);
    assert.match(payTbl, /<td[^>]*text-align:left[^>]*>预付款<\/td>/, `${label} payment body 1 left`);
    assert.match(payTbl, /<td[^>]*text-align:right[^>]*>3000\.00<\/td>/, `${label} payment body 2 right`);

    // Items table MUST match strictly by header structure and apply configured 10%/90% & center/left alignments
    assert.match(itemTbl, /^<table class="ct-items-tbl" data-ct-table="items"/, `${label} items table marker`);
    assert.match(itemTbl, /table-layout:fixed/, `${label} items table fixed layout`);
    assert.match(itemTbl, /<colgroup><col style="width:20%"><col style="width:80%"><\/colgroup>/, `${label} items colgroup`);
    assert.match(itemTbl, /<th[^>]*text-align:center[^>]*>序号<\/th>/);
    assert.match(itemTbl, /<th[^>]*text-align:left[^>]*>商品名称<\/th>/);
  }

  // Multi-currency default price/amount headers still match configured items table
  const fxCfg = {
    columns: [
      { key: 'name', visible: true, label: '商品名称', width: 60 },
      { key: 'price', visible: true, label: '单价', width: 20 },
      { key: 'amount', visible: true, label: '小计', width: 20 },
    ],
  };
  const fxMd = '| 商品名称 | 单价(USD) | 小计(USD) |\n| --- | --- | --- |\n| 伺服电机 | 120.00 | 240.00 |';
  const fxHtml = client.renderContractContentHtml(fxMd, { itemsTable: fxCfg });
  assert.match(fxHtml, /<table class="ct-items-tbl" data-ct-table="items"/);
  assert.match(fxHtml, /width:60%/);

  // Legacy template without layout.itemsTable still renders cleanly as ct-md-tbl
  const legMd = '| 序号 | 商品名称 | 规格 | 数量 | 单位 | 单价(元) | 小计(元) |\n| --- | --- | --- | --- | --- | --- | --- |\n| 1 | 螺丝 | M6 | 10 | 个 | 1.00 | 10.00 |';
  const legHtml = client.renderContractContentHtml(legMd, {});
  assert.match(legHtml, /<table class="ct-md-tbl"/);
  assert.doesNotMatch(legHtml, /<colgroup|table-layout:fixed/);

  // Rich-text HTML items table marker survives sanitizeContractHtml while ordinary 2-col payment table stays unmarked
  const richItems = cr.renderContractItemsTableHtml([{ name: '轴承', qty: 1, unit: '件', price: 50, amount: 50 }], { itemsTableConfig: twoColItemsCfg });
  assert.match(richItems, /<table class="ct-items-tbl" data-ct-table="items"/);
  const richDoc = `<table border="1"><tbody><tr><th>付款节点</th><th>金额</th></tr><tr><td>定金</td><td>50</td></tr></tbody></table>${richItems}`;
  const cleaned = cr.sanitizeContractHtml(richDoc, { strict: true }).html;
  const rTables = cleaned.match(/<table\b[\s\S]*?<\/table>/gi) || [];
  assert.equal(rTables.length, 2);
  assert.doesNotMatch(rTables[0], /ct-items-tbl|data-ct-table="items"/);
  assert.match(rTables[1], /class="ct-items-tbl"/);
  assert.match(rTables[1], /data-ct-table="items"/);
});

test('Dot P2-2: legacy bizLicense is NEVER mapped into taxNo/taxId on sales or purchase (server + client), explicit taxId works, signed snapshots stay immutable', async t => {
  assert.equal(cr.resolveContractTaxNo({ taxId: '', bizLicense: '110105012345678' }), '');
  assert.equal(cr.resolveContractTaxNo({ bizLicense: 'ZZ-2010-001' }), '');
  assert.equal(cr.resolveContractTaxNo({ taxId: '91310000REALTAX01', bizLicense: '110105012345678' }), '91310000REALTAX01');

  const tplSb = cr.getDefaultContractSignBlock();
  tplSb.enabled = true;

  // Server: Sales (buyer=customer with only bizLicense, seller=company with only bizLicense)
  const sSales = cr.materializeContractSignBlock(tplSb, {
    kind: '销售合同', partyType: 'customer',
    company: { invoiceTitle: '我方', bizLicense: '310101000999888' },
    party: { invoiceTitle: '老客户', taxId: '', bizLicense: '110105012345678' },
  });
  assert.equal(sSales.rows.find(r => r.key === 'taxNo').left, '');
  assert.equal(sSales.rows.find(r => r.key === 'taxNo').right, '');

  // Server: Purchase (buyer=company with explicit taxId, seller=supplier with only bizLicense)
  const sPur = cr.materializeContractSignBlock(tplSb, {
    kind: '采购合同', partyType: 'supplier',
    company: { invoiceTitle: '我方', taxId: '91310000REALTAX01', bizLicense: '310101000999888' },
    party: { invoiceTitle: '老供应商', taxId: '', bizLicense: '440301109876543' },
  });
  assert.equal(sPur.rows.find(r => r.key === 'taxNo').left, '91310000REALTAX01');
  assert.equal(sPur.rows.find(r => r.key === 'taxNo').right, '');

  // Client: materializeContractSignBlockClient & legacy contractSignBankBlock
  const custLegacy = { id: 'c1', name: '老客户', taxId: '', bizLicense: '110105012345678' };
  const supLegacy = { id: 's1', name: '老供应商', taxId: '', bizLicense: '440301109876543' };
  const client = makeContractClientVm({
    db: {
      settings: { company: '我方', taxId: '', bizLicense: '310101000999888' },
      customers: [custLegacy],
      suppliers: [supLegacy],
    },
  });
  const cSales = client.materializeContractSignBlockClient(tplSb, {
    kind: '销售合同', partyType: 'customer',
    company: { invoiceTitle: '我方', bizLicense: '310101000999888' },
    party: custLegacy,
  });
  assert.equal(cSales.rows.find(r => r.key === 'taxNo').left, '');
  assert.equal(cSales.rows.find(r => r.key === 'taxNo').right, '');
  const cPur = client.materializeContractSignBlockClient(tplSb, {
    kind: '采购合同', partyType: 'supplier',
    company: { invoiceTitle: '我方', taxId: '91310000REALTAX01' },
    party: supLegacy,
  });
  assert.equal(cPur.rows.find(r => r.key === 'taxNo').left, '91310000REALTAX01');
  assert.equal(cPur.rows.find(r => r.key === 'taxNo').right, '');
  const bankSalesHtml = client.contractSignBankBlock({ kind: '销售合同', partyType: 'customer', partyId: 'c1', partyName: '老客户', date: '2026-12-30' });
  const bankPurHtml = client.contractSignBankBlock({ kind: '采购合同', partyType: 'supplier', partyId: 's1', partyName: '老供应商', date: '2026-12-30' });
  assert.doesNotMatch(bankSalesHtml, /110105012345678|310101000999888/);
  assert.doesNotMatch(bankPurHtml, /440301109876543|310101000999888/);

  // Existing signed contract snapshot remains unchanged even if customer previously had bizLicense or changes later
  const s = await startServer(t);
  const histCust = await s.ok('POST', '/api/customers', { name: '历史快照客户', bizLicense: '110105012345678', taxId: '' }, s.adminTok);
  const histCt = await s.ok('POST', '/api/contracts', {
    title: '历史已签合同', kind: '销售合同', partyType: 'customer', partyId: histCust.id, partyName: histCust.name,
    status: '执行中', content: '正文', date: todayStr(), amount: 100,
    layout: {
      signBlock: {
        enabled: true, leftTitle: '需方', rightTitle: '供方',
        rows: [{ key: 'taxNo', label: '税号', left: 'OLD-SNAP-TAX-1', right: 'OLD-SNAP-TAX-2' }],
      },
    },
  }, s.adminTok);
  await s.ok('PUT', `/api/customers/${histCust.id}`, { ...histCust, taxId: '91310000NEWTAX999', bizLicense: '999888777666555' }, s.adminTok);
  const after = (await s.ok('GET', '/api/data', undefined, s.adminTok)).data.contracts.find(x => x.id === histCt.id);
  assert.equal(after.layout.signBlock.rows[0].left, 'OLD-SNAP-TAX-1');
  assert.equal(after.layout.signBlock.rows[0].right, 'OLD-SNAP-TAX-2');
});

test('Dot P2-same-header: gift table with IDENTICAL headers ("序号|商品名称") stays unmarked while only actual {{itemsTable}} gets items marker & 20%/80% widths', async t => {
  const s = await startServer(t);
  const td = todayStr();
  const wh = (await s.ok('GET', '/api/data', undefined, s.adminTok)).meta.defaultWh || 'w1';
  const cust = await s.ok('POST', '/api/customers', { name: '同表头客户', contact: '乙' }, s.adminTok);
  const prod = await s.ok('POST', '/api/products', { name: '数控铣刀', sku: 'MILL-01', unit: '把', salePrice: 200, costPrice: 100 }, s.adminTok);
  const so = await s.ok('POST', '/api/orders/sales', {
    partyId: cust.id, date: td, wh, items: [{ productId: prod.id, qty: 3, unit: '把', price: 200 }],
  }, s.adminTok);

  const twoColCfg = {
    columns: [
      { key: 'idx', visible: true, label: '序号', width: 20 },
      { key: 'name', visible: true, label: '商品名称', width: 80 },
    ],
  };
  const giftTable = '| 序号 | 商品名称 |\n| --- | --- |\n| 1 | 赠品说明书 |';
  const tpl = await s.ok('POST', '/api/contract-tpls', {
    name: '赠品与商品同表头模板', kind: '销售合同', bodyFormat: 'text',
    body: `赠品附件：\n${giftTable}\n\n正式商品明细：\n{{itemsTable}}\n\n条款结束。`,
    layout: { headerTitle: '同表头测试合同', fontSize: 13, columns: 1, itemsTable: twoColCfg },
  }, s.adminTok);

  // 1) Sales preview & create -> layout.itemsTableIndices === [1]
  const pv = await s.ok('POST', `/api/orders/sales/${so.id}/contract-preview`, { tplId: tpl.id }, s.adminTok);
  assert.deepEqual(pv.layout.itemsTableIndices, [1]);
  const ct = await s.ok('POST', `/api/orders/sales/${so.id}/contracts`, {
    tplId: tpl.id, version: so.version || 0, newRevision: true, idempotencyKey: 'dot-samehdr-1',
  }, s.adminTok);
  assert.deepEqual(ct.layout.itemsTableIndices, [1]);

  const client = makeContractClientVm();
  for (const [label, html] of [
    ['preview', client.renderContractContentHtml(ct.content, ct.layout)],
    ['print', client.renderContractDocHtml(ct, ct.layout)],
    ['word', client.buildContractWordHtmlClient({ ...ct, _noSign: true }, ct.layout)],
  ]) {
    const tables = html.match(/<table\b[\s\S]*?<\/table>/gi) || [];
    assert.equal(tables.length, 2, `${label} must emit 2 tables`);
    const [giftHtml, itemsHtml] = tables;
    assert.match(giftHtml, /^<table class="ct-md-tbl"/, `${label} gift table must be ct-md-tbl`);
    assert.doesNotMatch(giftHtml, /data-ct-table="items"|ct-items-tbl|<colgroup|table-layout:fixed|width:20%|width:80%/, `${label} gift table must NOT inherit items marker or widths`);
    assert.match(giftHtml, /赠品说明书/);
    assert.match(itemsHtml, /^<table class="ct-items-tbl" data-ct-table="items"/, `${label} actual items table must carry explicit marker`);
    assert.match(itemsHtml, /<colgroup><col style="width:20%"><col style="width:80%"><\/colgroup>/, `${label} actual items table must apply 20%/80%`);
    assert.match(itemsHtml, /数控铣刀/);
  }

  // 2) User edits non-table prose & reopens + backup/restore -> itemsTableIndices [1] preserved
  const edited = await s.ok('PUT', `/api/contracts/${ct.id}`, {
    ...ct, content: ct.content.replace('条款结束。', '条款结束（已修订）。'), version: ct.version,
  }, s.adminTok);
  assert.deepEqual(edited.layout.itemsTableIndices, [1]);
  const bk = await s.ok('GET', '/api/backup', undefined, s.adminTok);
  await s.ok('POST', '/api/restore', bk, s.adminTok);
  const reloaded = (await s.ok('GET', '/api/data', undefined, s.adminTok)).data.contracts.find(x => x.id === ct.id);
  assert.deepEqual(reloaded.layout.itemsTableIndices, [1]);

  // 3) Repeated {{itemsTable}} insertions & zero {{itemsTable}} insertions (from-documents + sections)
  const midTable = '| 序号 | 商品名称 |\n| --- | --- |\n| 1 | 备件包 |';
  const tplRepeat = await s.ok('POST', '/api/contract-tpls', {
    name: '重复插入变量模板', kind: '销售合同', bodyFormat: 'text',
    body: `${giftTable}\n\n{{itemsTable}}\n\n${midTable}\n\n{{itemsTable}}`,
    layout: { headerTitle: '重复变量', fontSize: 13, columns: 1, itemsTable: twoColCfg },
  }, s.adminTok);
  const ctRep = await s.ok('POST', '/api/contracts/from-documents', {
    kind: '销售合同', tplId: tplRepeat.id, links: [{ kind: 'sales', id: so.id }], idempotencyKey: 'dot-samehdr-rep-1',
  }, s.adminTok);
  assert.deepEqual(ctRep.layout.itemsTableIndices, [1, 3]);
  const repHtml = client.renderContractContentHtml(ctRep.content, ctRep.layout);
  const repTbls = repHtml.match(/<table\b[\s\S]*?<\/table>/gi) || [];
  assert.equal(repTbls.length, 4);
  assert.doesNotMatch(repTbls[0], /data-ct-table="items"/);
  assert.match(repTbls[1], /data-ct-table="items"/);
  assert.doesNotMatch(repTbls[2], /data-ct-table="items"/);
  assert.match(repTbls[3], /data-ct-table="items"/);

  const tplNoVar = await s.ok('POST', '/api/contract-tpls', {
    name: '无变量赠品表模板', kind: '销售合同', bodyFormat: 'text',
    body: `纯赠品清单：\n${giftTable}`,
    layout: { headerTitle: '无变量', fontSize: 13, columns: 1, itemsTable: twoColCfg },
  }, s.adminTok);
  const ctNoVar = await s.ok('POST', `/api/orders/sales/${so.id}/contracts`, {
    tplId: tplNoVar.id, version: so.version || 0, newRevision: true, idempotencyKey: 'dot-samehdr-novar-1',
  }, s.adminTok);
  assert.deepEqual(ctNoVar.layout.itemsTableIndices, []);
  assert.doesNotMatch(client.renderContractContentHtml(ctNoVar.content, ctNoVar.layout), /data-ct-table="items"/);

  // Multi-section visual template via from-documents
  const tplSec = await s.ok('POST', '/api/contract-layouts', {
    name: '分段同表头模板', kind: '销售合同', bodyFormat: 'text',
    sections: [
      { heading: '一、赠品附件', text: giftTable, columns: 1 },
      { heading: '二、正式商品', text: '{{itemsTable}}', columns: 1 },
    ],
    layout: { headerTitle: '分段合同', fontSize: 13, columns: 1, itemsTable: twoColCfg },
    idempotencyKey: 'tpl-sec-samehdr-1',
  }, s.adminTok);
  const ctSec = await s.ok('POST', '/api/contracts/from-documents', {
    kind: '销售合同', tplId: tplSec.id, links: [{ kind: 'sales', id: so.id }], idempotencyKey: 'dot-samehdr-sec-1',
  }, s.adminTok);
  assert.deepEqual(ctSec.layout.itemsTableIndices, [1]);
  const secHtml = client.renderContractContentHtml('', ctSec.layout, ctSec.sections);
  const secTbls = secHtml.match(/<table\b[\s\S]*?<\/table>/gi) || [];
  assert.equal(secTbls.length, 2);
  assert.doesNotMatch(secTbls[0], /data-ct-table="items"|width:20%/);
  assert.match(secTbls[1], /data-ct-table="items"/);
  assert.match(secTbls[1], /width:20%/);

  // 4) Overriding content on POST /contracts without supplying updated itemsTableIndices clears stale indices
  const ctCustomBody = await s.ok('POST', `/api/orders/sales/${so.id}/contracts`, {
    tplId: tpl.id, version: so.version || 0, newRevision: true, idempotencyKey: 'dot-samehdr-custom-1',
    content: `${giftTable}\n\n${giftTable}`,
  }, s.adminTok);
  assert.equal(ctCustomBody.layout.itemsTableIndices, undefined);
  assert.doesNotMatch(client.renderContractContentHtml(ctCustomBody.content, ctCustomBody.layout), /data-ct-table="items"/);

  // 5) Legacy unmarked contract with 2 identical-header tables -> NEITHER is guessed/mislabeled!
  const ambHtml = client.renderContractContentHtml(`${giftTable}\n\n${midTable}`, { itemsTable: twoColCfg });
  const ambTbls = ambHtml.match(/<table\b[\s\S]*?<\/table>/gi) || [];
  assert.equal(ambTbls.length, 2);
  assert.doesNotMatch(ambTbls[0], /data-ct-table="items"|ct-items-tbl|width:20%/);
  assert.doesNotMatch(ambTbls[1], /data-ct-table="items"|ct-items-tbl|width:20%/);

  // 6) Legacy unmarked contract with 1 unique matching table + 1 differently-headed table -> unique match still works
  const uniqHtml = client.renderContractContentHtml(`| 付款节点 | 金额(元) |\n| --- | --- |\n| 定金 | 100.00 |\n\n${midTable}`, { itemsTable: twoColCfg });
  const uniqTbls = uniqHtml.match(/<table\b[\s\S]*?<\/table>/gi) || [];
  assert.equal(uniqTbls.length, 2);
  assert.doesNotMatch(uniqTbls[0], /data-ct-table="items"|width:20%/);
  assert.match(uniqTbls[1], /data-ct-table="items"/);
  assert.match(uniqTbls[1], /width:20%/);
});

test('Dot P2-edit-relocate: unified edit preview, Word & save relocation across insert/delete/move/repeat/ambiguous/in-place edits', async t => {
  const s = await startServer(t);
  const td = todayStr();
  const wh = (await s.ok('GET', '/api/data', undefined, s.adminTok)).meta.defaultWh || 'w1';
  const cust = await s.ok('POST', '/api/customers', { name: '编辑重定位客户', contact: '丙' }, s.adminTok);
  const prod = await s.ok('POST', '/api/products', { name: '硬质合金刀片', sku: 'BLADE-01', unit: '片', salePrice: 150, costPrice: 70 }, s.adminTok);
  const so = await s.ok('POST', '/api/orders/sales', {
    partyId: cust.id, date: td, wh, items: [{ productId: prod.id, qty: 2, unit: '片', price: 150 }],
  }, s.adminTok);

  const twoColCfg = {
    columns: [
      { key: 'idx', visible: true, label: '序号', width: 20 },
      { key: 'name', visible: true, label: '商品名称', width: 80 },
    ],
  };
  const giftA = '| 序号 | 商品名称 |\n| --- | --- |\n| 1 | 旧赠品说明书 |';
  const giftNew = '| 序号 | 商品名称 |\n| --- | --- |\n| 1 | 新赠品工具包 |';
  const giftAfter = '| 序号 | 商品名称 |\n| --- | --- |\n| 1 | 附加赠品贴纸 |';
  const tpl = await s.ok('POST', '/api/contract-tpls', {
    name: '编辑重定位模板', kind: '销售合同', bodyFormat: 'text',
    body: `附件：\n${giftA}\n\n正式商品：\n{{itemsTable}}\n\n备注结束。`,
    layout: { headerTitle: '编辑重定位合同', fontSize: 13, columns: 1, itemsTable: twoColCfg },
  }, s.adminTok);

  const ct = await s.ok('POST', `/api/orders/sales/${so.id}/contracts`, {
    tplId: tpl.id, version: so.version || 0, newRevision: true, idempotencyKey: 'dot-edit-reloc-1',
  }, s.adminTok);
  assert.deepEqual(ct.layout.itemsTableIndices, [1]);

  const client = makeContractClientVm();
  const flagsOf = html => (html.match(/<table\b[\s\S]*?<\/table>/gi) || []).map(tb => /data-ct-table="items"/.test(tb));

  // Verify backend & client relocation algorithms match identically across all cases
  const itemsBlock = client.extractPlainMarkdownTablesClient(ct.content)[1];
  const itemsMd = `| 序号 | 商品名称 |\n| --- | --- |\n${itemsBlock.rows.map(r => `| ${r.join(' | ')} |`).join('\n')}`;

  // 1) Exact Dot repro: unmodified edit preview & Word => [false, true]
  const liveUnchanged = Array.from(client.relocatePlainItemsTableIndicesClient(ct.content, ct.layout.itemsTableIndices, ct.content));
  assert.deepEqual(liveUnchanged, [1]);
  assert.deepEqual(flagsOf(client.renderContractContentHtml(ct.content, { ...ct.layout, itemsTableIndices: liveUnchanged })), [false, true]);
  assert.deepEqual(flagsOf(client.buildContractWordHtmlClient({ ...ct, _noSign: true }, { ...ct.layout, itemsTableIndices: liveUnchanged })), [false, true]);

  // 1b) Insert new same-header gift table BEFORE attachment => [false, false, true]
  const insertedBefore = `新赠品：\n${giftNew}\n\n${ct.content}`;
  const liveBefore = Array.from(client.relocatePlainItemsTableIndicesClient(ct.content, ct.layout.itemsTableIndices, insertedBefore));
  assert.deepEqual(liveBefore, [2]);
  assert.deepEqual(cr.relocatePlainItemsTableIndices(ct.content, ct.layout.itemsTableIndices, insertedBefore), [2]);
  assert.deepEqual(flagsOf(client.renderContractContentHtml(insertedBefore, { ...ct.layout, itemsTableIndices: liveBefore })), [false, false, true]);
  assert.deepEqual(flagsOf(client.buildContractWordHtmlClient({ ...ct, content: insertedBefore, _noSign: true }, { ...ct.layout, itemsTableIndices: liveBefore })), [false, false, true]);

  // Direct HTTP PUT sending STALE indices [1] MUST still relocate authoritatively to [2]
  const savedStale = await s.ok('PUT', `/api/contracts/${ct.id}`, {
    ...ct, content: insertedBefore, layout: { ...ct.layout, itemsTableIndices: [1] }, version: ct.version,
  }, s.adminTok);
  assert.deepEqual(savedStale.layout.itemsTableIndices, [2]);
  const reopened = (await s.ok('GET', '/api/data', undefined, s.adminTok)).data.contracts.find(x => x.id === ct.id);
  assert.deepEqual(reopened.layout.itemsTableIndices, [2]);
  assert.deepEqual(flagsOf(client.renderContractDocHtml(reopened, reopened.layout)), [false, false, true]);
  assert.deepEqual(flagsOf(client.buildContractWordHtmlClient({ ...reopened, _noSign: true }, reopened.layout)), [false, false, true]);

  // 2) Insert same-header table AFTER items => [false, false, true, false]
  const insertedAfter = `${reopened.content}\n\n${giftAfter}`;
  const savedAfter = await s.ok('PUT', `/api/contracts/${ct.id}`, {
    ...reopened, content: insertedAfter, version: reopened.version,
  }, s.adminTok);
  assert.deepEqual(savedAfter.layout.itemsTableIndices, [2]);
  assert.deepEqual(flagsOf(client.renderContractContentHtml(savedAfter.content, savedAfter.layout)), [false, false, true, false]);

  // 3) Delete attachment tables before items => [true, false]
  const deletedBefore = `${itemsMd}\n\n${giftAfter}`;
  assert.deepEqual(cr.relocatePlainItemsTableIndices(savedAfter.content, savedAfter.layout.itemsTableIndices, deletedBefore), [0]);
  assert.deepEqual(flagsOf(client.renderContractContentHtml(deletedBefore, { ...savedAfter.layout, itemsTableIndices: [0] })), [true, false]);

  // 4) Delete items table leaving only same-header attachment => [false] (indices [])
  const deletedItems = `仅剩附件：\n${giftA}`;
  assert.deepEqual(cr.relocatePlainItemsTableIndices(ct.content, ct.layout.itemsTableIndices, deletedItems), []);
  assert.deepEqual(flagsOf(client.renderContractContentHtml(deletedItems, { ...ct.layout, itemsTableIndices: [] })), [false]);

  // 5) Move/reorder items table before attachment => [true, false]
  const moved = `正式商品：\n${itemsMd}\n\n附件：\n${giftA}`;
  assert.deepEqual(cr.relocatePlainItemsTableIndices(ct.content, ct.layout.itemsTableIndices, moved), [0]);
  assert.deepEqual(flagsOf(client.renderContractContentHtml(moved, { ...ct.layout, itemsTableIndices: [0] })), [true, false]);

  // 6) Repeated {{itemsTable}}: [Gift, Items, Items]
  const repSrc = `${giftA}\n\n${itemsMd}\n\n${itemsMd}`;
  const repBefore = `${giftNew}\n\n${repSrc}`;
  assert.deepEqual(cr.relocatePlainItemsTableIndices(repSrc, [1, 2], repBefore), [2, 3]);
  const repDelOne = `${giftA}\n\n${itemsMd}`;
  assert.deepEqual(cr.relocatePlainItemsTableIndices(repSrc, [1, 2], repDelOne), [1]);
  assert.deepEqual(Array.from(client.relocatePlainItemsTableIndicesClient(repSrc, [1, 2], repDelOne)), [1]);
  // 6b) Duplicating [Gift, Items, Items] into 3 identical copies stays conservative []
  const repDup3 = `${giftA}\n\n${itemsMd}\n\n${itemsMd}\n\n${itemsMd}`;
  assert.deepEqual(cr.relocatePlainItemsTableIndices(repSrc, [1, 2], repDup3), []);
  assert.deepEqual(Array.from(client.relocatePlainItemsTableIndicesClient(repSrc, [1, 2], repDup3)), []);
  // 6c) Exact Dot P2-1 repro: edit product name ONLY in the FIRST identical items table
  // Attachment, second items table, table count & order unchanged => MUST preserve [1, 2]
  const editedFirstItemsMd = itemsMd.replace(itemsBlock.rows[0][1], itemsBlock.rows[0][1] + '（改名）');
  const repEditFirst = `${giftA}\n\n${editedFirstItemsMd}\n\n${itemsMd}`;
  assert.deepEqual(cr.relocatePlainItemsTableIndices(repSrc, [1, 2], repEditFirst), [1, 2]);
  assert.deepEqual(Array.from(client.relocatePlainItemsTableIndicesClient(repSrc, [1, 2], repEditFirst)), [1, 2]);
  const repEditSecond = `${giftA}\n\n${itemsMd}\n\n${editedFirstItemsMd}`;
  assert.deepEqual(cr.relocatePlainItemsTableIndices(repSrc, [1, 2], repEditSecond), [1, 2]);
  assert.deepEqual(Array.from(client.relocatePlainItemsTableIndicesClient(repSrc, [1, 2], repEditSecond)), [1, 2]);
  // Full HTTP PUT -> reopen -> edit preview -> print -> Word export for repeated {{itemsTable}}
  const tplRep = await s.ok('POST', '/api/contract-tpls', {
    name: '重复明细表模板', kind: '销售合同', bodyFormat: 'text',
    body: `附件：\n${giftA}\n\n明细一：\n{{itemsTable}}\n\n明细二：\n{{itemsTable}}\n\n完。`,
    layout: { headerTitle: '重复明细合同', fontSize: 13, columns: 1, itemsTable: twoColCfg },
  }, s.adminTok);
  const ctRep = await s.ok('POST', `/api/orders/sales/${so.id}/contracts`, {
    tplId: tplRep.id, version: so.version || 0, newRevision: true, idempotencyKey: 'dot-p2-partial-rep-1',
  }, s.adminTok);
  assert.deepEqual(ctRep.layout.itemsTableIndices, [1, 2]);
  const repContentEditedFirst = ctRep.content.replace(itemsBlock.rows[0][1], itemsBlock.rows[0][1] + '（改名）');
  const savedRepEdit = await s.ok('PUT', `/api/contracts/${ctRep.id}`, {
    ...ctRep, content: repContentEditedFirst, version: ctRep.version,
  }, s.adminTok);
  assert.deepEqual(savedRepEdit.layout.itemsTableIndices, [1, 2]);
  const reopenedRep = (await s.ok('GET', '/api/data', undefined, s.adminTok)).data.contracts.find(x => x.id === ctRep.id);
  assert.deepEqual(reopenedRep.layout.itemsTableIndices, [1, 2]);
  const liveRepIndices = Array.from(client.relocatePlainItemsTableIndicesClient(reopenedRep.content, reopenedRep.layout.itemsTableIndices, reopenedRep.content));
  assert.deepEqual(liveRepIndices, [1, 2]);
  assert.deepEqual(flagsOf(client.renderContractContentHtml(reopenedRep.content, { ...reopenedRep.layout, itemsTableIndices: liveRepIndices })), [false, true, true]);
  assert.deepEqual(flagsOf(client.renderContractDocHtml(reopenedRep, reopenedRep.layout)), [false, true, true]);
  assert.deepEqual(flagsOf(client.buildContractWordHtmlClient({ ...reopenedRep, _noSign: true }, reopenedRep.layout)), [false, true, true]);
  // Verify deleting one copy via HTTP PUT narrows cleanly to [1]
  const repContentDelOne = ctRep.content.replace(`\n\n明细二：\n${itemsMd}`, '');
  const savedRepDelOne = await s.ok('PUT', `/api/contracts/${ctRep.id}`, {
    ...savedRepEdit, content: repContentDelOne, layout: { ...savedRepEdit.layout, itemsTableIndices: [1, 2] }, version: savedRepEdit.version,
  }, s.adminTok);
  assert.deepEqual(savedRepDelOne.layout.itemsTableIndices, [1]);
  assert.deepEqual(flagsOf(client.renderContractContentHtml(savedRepDelOne.content, savedRepDelOne.layout)), [false, true]);

  // 7) Ambiguous duplicate of items table or total replacement with unrelated rows -> conservative []
  const ambDup = `${giftA}\n\n${itemsMd}\n\n${itemsMd}`;
  assert.deepEqual(cr.relocatePlainItemsTableIndices(ct.content, [1], ambDup), []);
  const ambReplace = `${giftNew}\n\n${giftA}\n\n| 序号 | 商品名称 |\n| --- | --- |\n| 1 | 完全无关新表 |`;
  assert.deepEqual(cr.relocatePlainItemsTableIndices(ct.content, [1], ambReplace), []);

  // 8) In-place cell edit inside items table (same table count, non-items untouched) => [1]
  const inPlace = ct.content.replace('硬质合金刀片', '硬质合金刀片（特供）');
  assert.deepEqual(cr.relocatePlainItemsTableIndices(ct.content, [1], inPlace), [1]);
  assert.deepEqual(flagsOf(client.renderContractContentHtml(inPlace, { ...ct.layout, itemsTableIndices: [1] })), [false, true]);

  // 9a) Single unique unconsumed same-header table with row continuity (delete attachment + edit items row) => [0]
  const delAndEdit = `| 序号 | 商品名称 |\n| --- | --- |\n| 1 | ${itemsBlock.rows[0][1]} |\n| 2 | 追加配件 |`;
  assert.deepEqual(cr.relocatePlainItemsTableIndices(ct.content, [1], delAndEdit), [0]);
  assert.deepEqual(flagsOf(client.renderContractContentHtml(delAndEdit, { ...ct.layout, itemsTableIndices: [0] })), [true]);

  // 9b) Simultaneously inserting a brand-new same-header table AND editing items row -> conservative [] (never guesses between 2 unconsumed candidates)
  const bothEdit = `新赠品：\n${giftNew}\n\n${giftA}\n\n| 序号 | 商品名称 |\n| --- | --- |\n| 1 | ${itemsBlock.rows[0][1]} |\n| 2 | 追加配件 |`;
  assert.deepEqual(cr.relocatePlainItemsTableIndices(ct.content, [1], bothEdit), []);
  assert.deepEqual(flagsOf(client.renderContractContentHtml(bothEdit, { ...ct.layout, itemsTableIndices: [] })), [false, false, false]);

  // 10) Source text with sections: editing content via PUT clears stale sections so edited body renders cleanly
  const tplSec = await s.ok('POST', '/api/contract-layouts', {
    name: '分段重定位模板', kind: '销售合同', bodyFormat: 'text',
    sections: [
      { heading: '附件', text: giftA, columns: 1 },
      { heading: '商品', text: '{{itemsTable}}', columns: 1 },
    ],
    layout: { headerTitle: '分段重定位', fontSize: 13, columns: 1, itemsTable: twoColCfg },
    idempotencyKey: 'tpl-sec-reloc-1',
  }, s.adminTok);
  const ctSec = await s.ok('POST', '/api/contracts/from-documents', {
    kind: '销售合同', tplId: tplSec.id, links: [{ kind: 'sales', id: so.id }], idempotencyKey: 'dot-sec-reloc-1',
  }, s.adminTok);
  assert.deepEqual(ctSec.layout.itemsTableIndices, [1]);
  const secEdited = await s.ok('PUT', `/api/contracts/${ctSec.id}`, {
    ...ctSec, content: insertedBefore, sections: undefined, version: ctSec.version,
  }, s.adminTok);
  assert.equal(secEdited.sections, undefined);
  assert.deepEqual(secEdited.layout.itemsTableIndices, [2]);

  // 11) Backup/restore preserves relocated indices
  const bk = await s.ok('GET', '/api/backup', undefined, s.adminTok);
  await s.ok('POST', '/api/restore', bk, s.adminTok);
  const afterBk = (await s.ok('GET', '/api/data', undefined, s.adminTok)).data.contracts.find(x => x.id === ct.id);
  assert.deepEqual(afterBk.layout.itemsTableIndices, [2]);

  // 12) Legacy unmarked contract stays undefined
  assert.equal(cr.relocatePlainItemsTableIndices(ct.content, undefined, insertedBefore), undefined);
});

const detailTable = '<table class="MsoTableGrid" style="width:95%"><tbody>' +
  '<tr><td colspan="3">Products</td></tr>' +
  '<tr data-ct-repeat="items"><td style="border:1px solid #333">{{item_idx}} {{item_<b>name</b>}}</td>' +
  '<td>{{item_spec}} {{item_qty}} {{item_unit}}</td><td>{{item_note}}</td></tr>' +
  '<tr><td colspan="3">Total {{amount}}</td></tr></tbody></table>';

test('Word and WPS row templates retain headings, totals, escaped values, blank state and pagination', () => {
  const render = items => cr.substituteContractHtml(detailTable, {amount:'42'}, {items}).html;
  const item = {name:'A&B', qty:2, unit:'kg', spec:'X', note:'<sample>'};
  assert.match(render([]), /暂无商品明细/);
  const one = render([item]);
  assert.match(one, /1 A&amp;B/);
  assert.match(one, /X 2 kg/);
  assert.match(one, /&lt;sample&gt;/);
  assert.match(one, /border:1px solid #333/);
  assert.doesNotMatch(one, /item_|data-ct-repeat/);
  const many = render(Array.from({length:205}, () => ({...item, name:'Long'.repeat(20)})));
  assert.equal((many.match(/<thead>/g)||[]).length,3);
  assert.equal((many.match(/Total 42/g)||[]).length,1);
  assert.match(many,/205 Long/);
  assert.throws(()=>render(Array(700).fill(item)), /上限/);
  assert.throws(()=>cr.substituteContractHtml(detailTable.replace('item_note','item_other'), {}, {items:[item]}), /商品变量/);
  assert.throws(()=>cr.substituteContractHtml(detailTable.replace('colspan="3"', 'rowspan="2"'), {}, {items:[item]}), /跨行/);
  const mixed = cr.substituteContractHtml(detailTable+'<p>{{itemsTable}}</p>', {}, {
    items:[item], itemsTableHtml:cr.renderContractItemsTableHtml([item]), expectedItemCount:1
  });
  assert.equal((mixed.html.match(/A&amp;B/g)||[]).length,2);
});

test('Explicit tax fields require source amounts and distinguish unknown from zero', () => {
  const config = {columns:['grossPrice','grossCents','netCents','taxCents'].map(key=>({
    key, visible:true, headerAlign:'center', align:'right'
  }))};
  const render = tax => cr.renderContractItemsTableHtml([{price:11.3125,tax}], {itemsTableConfig:config,label:'USD'});
  assert.equal((render(null).match(/未明确税务口径/g)||[]).length,4);
  const zero = render({inputMode:'inclusive', rateBps:0, grossCents:1000, netCents:1000, taxCents:0});
  assert.match(zero,/11\.3125<\/td>/);
  assert.match(zero,/>0\.00<\/td>/);
  assert.match(zero,/text-align:center[^>]+>含税总价\(USD\)/);
  assert.match(zero,/text-align:right[^>]+>10\.00/);
  assert.doesNotMatch(render({rateBps:0, grossCents:1, netCents:0, taxCents:0}), />0\.00<\/td>/);
});

test('Saved Word row template uses the same discounted order snapshot on preview and generation', async t => {
  const s = await startServer(t);
  const post = (url, data) => s.ok('POST', url, data, s.adminTok);
  const load = async () => (await s.ok('GET', '/api/data', undefined, s.adminTok)).data;
  const wh = (await load()).warehouses[0].id;
  const customer = await post('/api/customers', {name:'Sample'});
  const product = await post('/api/products', {name:'Valve', sku:'TEST-01', stock:20, unit:'件', price:100, cost:20});
  const tpl = await post('/api/contract-layouts', {
    name:'Detail', kind:'销售合同', bodyFormat:'richtext',
    bodyHtml: detailTable.replace('{{item_note}}','{{item_grossPrice}} / {{item_grossCents}} / {{item_netCents}} / {{item_taxCents}}'),
    layout:{itemsTable:{columns:[{key:'name',visible:true,align:'left',headerAlign:'right',width:40}]}},
    idempotencyKey:'detail-row-template'
  });
  const saved = (await load()).contractTpls.find(x=>x.id===tpl.id);
  assert.match(saved.bodyHtml,/data-ct-repeat="items"/);
  assert.equal(saved.layout.itemsTable.columns[0].headerAlign,'right');
  assert.equal(saved.layout.itemsTable.columns[0].align,'left');
  const order = await post('/api/orders/sales', {
    partyId:customer.id, wh, date:todayStr(), currency:'USD', discount:6,
    items:[{productId:product.id,qty:2,unit:'件',price:100,taxMode:'exclusive',taxRate:13,lineDiscount:10}]
  });
  const base = '/api/orders/sales/'+order.id;
  const preview = await post(base+'/contract-preview',{tplId:tpl.id});
  assert.match(preview.contentHtml,/113\.00 \/ 210\.00 \/ 185\.84 \/ 24\.16/);
  const contract = await post(base+'/contracts',{tplId:tpl.id, version:order.version||0, newRevision:true, idempotencyKey:'detail-generate'});
  assert.equal(contract.contentHtml,preview.contentHtml);
  const multi = await post('/api/contracts/from-documents',{kind:'销售合同',tplId:tpl.id,links:[{kind:'sales',id:order.id}],idempotencyKey:'detail-from-docs'});
  assert.match(multi.contentHtml,/113\.00 \/ 210\.00 \/ 185\.84 \/ 24\.16/);
  assert.equal(multi.sourceLinks[0].items[0].tax, undefined);
  const current = (await load()).sales.find(o=>o.id===order.id);
  assert.equal(current.currency,'USD');
  assert.deepEqual(current.items[0].tax,order.items[0].tax);
  await post(base+'/ship',{});
  const stock=(await load()).stockDocs.find(d=>d.srcOrderId===order.id);
  const shipped=await post('/api/contracts/from-documents',{kind:'销售合同',tplId:tpl.id,links:[{kind:'stock',id:stock.id}],idempotencyKey:'detail-stock-doc'});
  assert.match(shipped.contentHtml,/113\.00 \/ 210\.00 \/ 185\.84 \/ 24\.16/);
  const supplier=await post('/api/suppliers',{name:'Vendor'});
  const inboundTpl=await post('/api/contract-layouts',{
    name:'Inbound',kind:'采购合同',bodyFormat:'richtext',
    bodyHtml:tpl.bodyHtml+'<p>{{netAmount}} / {{taxAmount}}</p>',idempotencyKey:'detail-inbound'
  });
  const purchase=await post('/api/orders/purchase',{
    partyId:supplier.id,wh,date:todayStr(),items:[{productId:product.id,qty:2,unit:'件',price:100,taxMode:'exclusive',taxRate:13}]
  });
  await post('/api/orders/purchase/'+purchase.id+'/receive',{date:todayStr(),items:[{lineId:purchase.items[0].lineId,productId:product.id,qty:2}]});
  const receipt=(await load()).stockDocs.find(d=>d.srcOrderId===purchase.id);
  const inbound=await post('/api/contracts/from-documents',{kind:'采购合同',tplId:inboundTpl.id,links:[{kind:'stock',id:receipt.id}],idempotencyKey:'inbound-doc'});
  assert.match(inbound.contentHtml,/113\.00 \/ 226\.00 \/ 200\.00 \/ 26\.00/);
  assert.match(inbound.contentHtml,/<p>200\.00 \/ 26\.00<\/p>/);
});

test('Template sample line tax reconciles with header, unknown price stays unknown',()=>{
  const rows=vm.runInNewContext(HTML.split('const sampleItems=[').at(-1).split('];')[0].replace(/^/,'[')+']');
  const cv=require('../src/vendor/contract-vars.js');
  const vars=cv.buildContractSampleVariables();
  for(const [key,header] of [['grossCents','amount'],['netCents','netAmount'],['taxCents','taxAmount']]){
    const sum=rows.reduce((n,i)=>n+Number(cv.itemTaxValue(i,key)),0);
    assert.equal(sum.toFixed(2),vars[header].replaceAll(',',''));
  }
  assert.equal(cv.itemTaxValue({...rows[0],grossUnit:null},'grossPrice'),cv.TAX_UNCLEAR_TEXT);
  assert.equal(cv.itemTaxValue({tax:null},'taxCents'),cv.TAX_UNCLEAR_TEXT);
});

test('Stock contracts convert the quoted gross price to the shipment unit for both directions', async t=>{
  const s=await startServer(t);
  const post=(url,data)=>s.ok('POST',url,data,s.adminTok);
  const load=async()=>(await s.ok('GET','/api/data',undefined,s.adminTok)).data;
  const wh=(await load()).warehouses[0].id;
  const product=await post('/api/products',{name:'Valve',sku:'BOX10',unit:'件',units:[{name:'箱',rate:10}],stock:100,price:10,cost:5});
  const tpl=await post('/api/contract-layouts',{name:'Units',kind:'通用合同',bodyFormat:'richtext',
    bodyHtml:'<table><tbody><tr data-ct-repeat="items"><td>{{item_qty}} {{item_unit}} | {{item_grossPrice}} | {{item_grossCents}} | {{item_netCents}} | {{item_taxCents}}</td></tr></tbody></table>',idempotencyKey:'test-unit-template'});
  for(const sales of [true,false]){
    const party=await post(sales?'/api/customers':'/api/suppliers',{name:'Sample'});
    const path='/api/orders/'+(sales?'sales':'purchase');
    for(const box of [true,false]){
      const order=await post(path,{partyId:party.id,wh,date:todayStr(),discount:box?0:11.3,
        items:[{productId:product.id,unit:box?'箱':'件',qty:box?1:20,price:box?100:10,taxMode:'exclusive',taxRate:13}]});
      const seen=new Set();
      for(let part=0;part<2;part++){
        await post(path+'/'+order.id+(sales?'/ship':'/inbound'),{date:todayStr(),items:[{line:0,lineId:order.items[0].lineId,productId:product.id,unit:box?'件':'箱',qty:box?5:1}]});
        const stock=(await load()).stockDocs.find(d=>d.srcOrderId===order.id&&!seen.has(d.id));
        seen.add(stock.id);
        const contract=await post('/api/contracts/from-documents',{kind:sales?'销售合同':'采购合同',tplId:tpl.id,links:[{kind:'stock',id:stock.id}],idempotencyKey:'unit-'+stock.id});
        assert.ok(contract.contentHtml.includes(box?'5 件 | 11.30 | 56.50 | 50.00 | 6.50':'1 箱 | 113.00 | 107.35 | 95.00 | 12.35'),contract.contentHtml);
      }
    }
  }
});

test('Stock price prefers frozen rates, falls back to matching historic line, never infers from totals',()=>{
  const {stockContractGrossUnit:price}=require('../src/tax-money.js');
  const tax={inputPrice:'100',inputMode:'exclusive',rateBps:1300,grossCents:5085,netCents:4500,taxCents:585};
  const source={lineId:'a',productId:'p',unit:'箱',rate:10,uqty:1,qty:10,tax};
  const line={productId:'p',sourceLineId:'a',qty:5,tax};
  assert.equal(price(line,[source]),11.3);
  assert.equal(price({...line,unit:'箱',uqty:1,rate:10},[source]),113);
  assert.equal(price({...line,tax:{...tax,inputUnitRate:10}},[{...source,rate:20}]),11.3);
  assert.equal(price({...line,tax:{...tax,inputUnitRate:10,inputMode:'inclusive',inputPrice:'113'}}),11.3);
  assert.equal(price({...line,tax:{...tax,inputUnitRate:10,rateBps:0}}),10);
  assert.equal(price({...line,tax:{...tax,inputUnitRate:10,rateBps:null}}),null);
  assert.equal(price({...line,tax:{...tax,inputUnitRate:3,rateBps:0,inputPrice:'1'}}),0.333333);
  assert.equal(price(line,[]),null);
  assert.equal(price(line,[{...source,rate:undefined}]),null);
  assert.equal(price(line,[{...source,productId:'q'}]),null);
  assert.equal(price({...line,unit:'箱'},[source]),null);
  assert.equal(price({...line,tax:{...tax,inputUnitRate:null}},[source]),null);
});
