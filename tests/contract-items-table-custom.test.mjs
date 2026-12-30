import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  assert.equal(def.columns.length, 14);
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
  assert.equal(cleaned.columns.length, 14);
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
