import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

test('#44 stockdoc import auto-inherits blank doc/date/dir/party and rejects row 1 missing required fields', async t => {
  const h = await start();
  t.after(() => h.close());

  await h.ok('POST', '/api/products', { sku: 'INH-1', name: '继承商品A', unit: '个', cost: 5, price: 10 });
  await h.ok('POST', '/api/products', { sku: 'INH-2', name: '继承商品B', unit: '个', cost: 8, price: 15 });

  // Row 1 missing doc in multi-row import should fail with row number
  const bad1 = await h.admin('POST', '/api/stockdocs/import', {
    rows: [
      { _row: 2, doc: '', date: '2026-11-05', dir: '入库', sku: 'INH-1', qty: 2, price: 5 },
      { _row: 3, doc: '', date: '', dir: '', sku: 'INH-2', qty: 1, price: 8 },
    ],
  });
  assert.equal(bad1.status, 400);
  assert.match(bad1.data?.error || '', /第 2 行/);

  // Same-doc blank rows inherit doc/date/dir/party; new doc uses explicit defaults instead of inheriting previous doc (I5 #151)
  const okRes = await h.ok('POST', '/api/stockdocs/import', {
    defaultDir: '入库',
    defaultDate: '2026-11-06',
    rows: [
      { _row: 2, doc: 'RK-INH-01', date: '2026-11-05', dir: '入库', type: '采购入库', party: '甲供应商', sku: 'INH-1', qty: 3, price: 5 },
      { _row: 3, doc: '', date: '', dir: '', party: '', sku: 'INH-2', qty: 4, price: 8 },
      { _row: 4, doc: 'RK-INH-02', date: '', dir: '', party: '乙供应商', sku: 'INH-1', qty: 2, price: 6 },
    ],
  });
  assert.equal(okRes.docs, 2);
  assert.equal(okRes.rows.length, 3);
  const d = (await h.ok('GET', '/api/data')).data;
  const doc1 = d.stockDocs.find(x => x.no === okRes.numbers[0]);
  const doc2 = d.stockDocs.find(x => x.no === okRes.numbers[1]);
  assert.equal(doc1.items.length, 2);
  assert.equal(doc1.party, '甲供应商');
  assert.equal(doc2.items.length, 1);
  assert.equal(doc2.party, '乙供应商');
  assert.equal(doc2.date, '2026-11-06');
});

test('#46 product opening cost currency converts PHP to 4-decimal CNY and blocks PHP when rate unconfigured', async t => {
  const h = await start();
  t.after(() => h.close());

  // Without rate configured, PHP must be rejected
  const blocked = await h.admin('POST', '/api/products', {
    sku: 'FX-BLK', name: '无汇率商品', unit: '个', cost: 100, costCurrency: 'PHP', price: 20,
  });
  assert.equal(blocked.status, 400);
  assert.match(blocked.data?.error || '', /汇率/);

  // Configure cnyToPhp = 7.8
  await h.ok('PUT', '/api/settings', { currency: { enabled: true, purchase: 'CNY', sales: 'PHP', cnyToPhp: 7.8 } });

  // Unsupported currency rejected
  const badCur = await h.admin('POST', '/api/products', {
    sku: 'FX-USD', name: '不支持币种', unit: '个', cost: 10, costCurrency: 'USD',
  });
  assert.equal(badCur.status, 400);

  // PHP converted to 4-decimal CNY
  const p = await h.ok('POST', '/api/products', {
    sku: 'FX-PHP', name: '比索成本商品', unit: '个', cost: 10, costCurrency: 'PHP', price: 50,
  });
  assert.equal(p.cost, 1.2821);

  // CNY stays untouched
  const pCny = await h.ok('POST', '/api/products', {
    sku: 'FX-CNY', name: '人民币成本商品', unit: '个', cost: 12.345, costCurrency: 'CNY',
  });
  assert.equal(pCny.cost, 12.345);
});

test('#39 & #51 contract visual template persists layout options and frontend renders markdown tables', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'contracts'] });

  const tpl = await h.ok('POST', '/api/contract-layouts', {
    name: '双栏表格合同模板',
    kind: '销售合同',
    sections: [{ heading: '商品明细', text: '{{itemsTable}}' }],
    layout: { headerTitle: '自定义购销合同', fontSize: 16, columns: 2 },
    idempotencyKey: 'tpl-layout-b2-1',
  });
  assert.equal(tpl.layout.headerTitle, '自定义购销合同');
  assert.equal(tpl.layout.fontSize, 16);
  assert.equal(tpl.layout.columns, 2);

  assert.match(HTML, /function renderContractContentHtml\(/);
  assert.match(HTML, /ct-items-tbl/);
  assert.match(HTML, /向左旋转/);
  assert.match(HTML, /向右旋转/);
});

test('#30 #31 #35 #41 frontend UI features present and wired', () => {
  assert.match(HTML, /id="oWideBtn"/);
  assert.match(HTML, /const prodHover =/);
  assert.match(HTML, /const costWarningHtml =/);
  assert.match(HTML, /低于成本/);
  assert.match(HTML, /平价出库/);
  assert.match(HTML, /img:'商品图片'/);
  const prView = HTML.slice(HTML.indexOf('function purchaseRequestView'), HTML.indexOf('function purchaseRequestView') + 700);
  assert.match(prView, /<th>编码<\/th><th>商品<\/th><th>型号<\/th>/);
  const prConv = HTML.slice(HTML.indexOf('function purchaseRequestConvert'), HTML.indexOf('function purchaseRequestConvert') + 900);
  assert.match(prConv, /\[p\.sku,p\.name,p\.spec\]/);
});
