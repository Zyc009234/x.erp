// node --test tests/ecommerce-platforms.test.mjs — 实际 HTTP、SQLite 和浏览器文件解析函数。
import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

const root = path.resolve(import.meta.dirname, '..'), dir = mkdtempSync(path.join(tmpdir(), 'xerp-platforms-'));
const names = { taobao: '淘宝', jd: '京东', pdd: '拼多多', douyin: '抖音小店', shopee: 'Shopee', lazada: 'Lazada', tiktok: 'TikTok', bigseller: 'BigSeller' };
const tables = ['ec_shops', 'ec_sku_mappings', 'ec_import_batches', 'ec_orders', 'ec_sales_links'];
const require = createRequire(import.meta.url), X = require('../src/vendor/xlsx.full.min.js');
const html = readFileSync(path.join(root, 'src/index.html'), 'utf8');
let server, base, token, sql, customer, a, b, warehouse;
async function call(method, url, body) {
  const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: r.status, data: await r.json() };
}
async function ok(method, url, body) {
  const r = await call(method, url, body); assert.equal(r.status, 200, `${method} ${url}: ${JSON.stringify(r.data)}`); return r.data;
}
const data = async () => (await ok('GET', '/api/data')).data;
const shop = (platform, externalShopId = 'SHARED-SHOP') => ok('POST', '/api/ecommerce/shops', { platform, externalShopId, name: names[platform] + '测试店', customerId: customer.id, warehouseId: warehouse.id });
const preview = (s, rows) => ok('POST', '/api/ecommerce/imports/preview', { platform: s.platform, shopId: s.id, fileName: names[s.platform] + '.xlsx', rows });
const commit = batch => ok('POST', `/api/ecommerce/imports/${batch.id}/commit`, {confirmedCurrency:batch.currency});
function row(orderId = 'SHARED-ORDER', extra = {}) {
  return { orderId, lineId: 'line-A', status: '待发货', paidAt: '2026-01-02 10:00:00', afterSale: '无售后',
    merchantSku: 'A1001', title: '商品A', spec: '蓝色', qty: 2, unit: '个', price: '50.00', lineDiscount: '10',
    discount: '5', shippingFee: '8', paidAmount: '93', receiverName: '演示收货人', receiverPhone: '13800000000',
    province: '浙江省', city: '杭州市', district: '西湖区', address: '演示地址1号', buyerRemark: '工作日送达', sellerRemark: '完整订单', ...extra };
}
async function start() {
  const listener = net.createServer(); await new Promise((resolve, reject) => { listener.once('error', reject); listener.listen(0, '127.0.0.1', resolve); });
  const port = listener.address().port; await new Promise(r => listener.close(r)); base = `http://127.0.0.1:${port}`;
  server = spawn(process.execPath, [path.join(root, 'src/server.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_DEMO: '', XERP_STATS_URL: '', XERP_ADMIN_PASSWORD: 'admin123' }, stdio: ['ignore', 'pipe', 'pipe']
  });
  let logs = ''; server.stdout.on('data', d => { logs += d; }); server.stderr.on('data', d => { logs += d; });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/api/ping')).ok) break; } catch {}
    if (i === 99 || server.exitCode != null) throw new Error(logs); await new Promise(r => setTimeout(r, 50));
  }
  token = (await ok('POST', '/api/login', { username: 'admin', password: 'admin123' })).token;
  sql = new DatabaseSync(path.join(dir, 'erp.db')); sql.exec('PRAGMA busy_timeout=5000');
}
async function stop() {
  sql?.close(); sql = null;
  if (server && server.exitCode == null) { const done = new Promise(r => server.once('exit', r)); server.kill(); await done; }
}
before(start);
beforeEach(async () => {
  await ok('POST', '/api/clear', { password: 'admin123' });
  await ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'parties', 'finance', 'reports'], docApprove: { in: false, out: false } });
  customer = await ok('POST', '/api/customers', { name: '电商测试客户' });
  a = await ok('POST', '/api/products', { sku: 'A1001', name: '商品A', spec: '蓝色', unit: '个', price: 50 });
  b = await ok('POST', '/api/products', { sku: 'A1002', name: '商品B', unit: '个', price: 20 });
  warehouse = (await data()).warehouses[0];
  await ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', items: [{ productId: a.id, qty: 10, price: 5 }, { productId: b.id, qty: 10, price: 2 }] });
});
after(async () => { await stop(); rmSync(dir, { recursive: true, force: true }); });

for (const platform of ['jd', 'pdd', 'douyin', 'shopee', 'lazada', 'tiktok', 'bigseller']) {
  test(`${names[platform]}：多商品合单，含运费、行优惠与整单优惠各计一次，导入不扣库存，出库才扣`, async () => {
    const s = await shop(platform);
    const first = row('MULTI', { paidAmount: '113' });
    const second = row('MULTI', { lineId: 'line-B', merchantSku: 'A1002', title: '商品B', qty: 1, price: '20', lineDiscount: '0', paidAmount: '113' });
    const batch = await preview(s, [first, second, first]);
    assert.deepEqual(batch.counts, { ready: 1, existing: 0, unmatched: 0, conflict: 0 });
    assert.equal(batch.platform, platform); assert.equal(batch.templateVersion, platform + '-v2');
    assert.equal(batch.orders[0].totalCents, 11300); assert.equal(batch.orders[0].lines.length, 2);
    assert.equal((await data()).sales.length, 0);
    const result = await commit(batch); assert.equal(result.created, 1);
    let d = await data(); const sale = d.sales[0];
    assert.equal(sale.status, '待发货'); assert.equal(sale.shippingFee, 8); assert.equal(sale.discount, 5);
    assert.equal(sale.items.length, 2); assert.equal(sale.items[0].lineDiscount, 10); assert.equal(sale.received, 0);
    assert.equal(sale.ecommerceSource.platform, platform); assert.match(sale.remark, new RegExp(names[platform]));
    assert.equal(sale.receiver.address, '演示地址1号'); assert.match(sale.remark, /工作日送达/);
    assert.equal(d.products.find(p => p.id === a.id).stock, 10); assert.equal(d.stockDocs.length, 1); assert.equal(d.finance.length, 0);
    await ok('POST', `/api/orders/sales/${sale.id}/ship`, { shipKey: 'SHIP-' + platform });
    d = await data(); assert.equal(d.products.find(p => p.id === a.id).stock, 8); assert.equal(d.products.find(p => p.id === b.id).stock, 9);
  });

  test(`${names[platform]}：重复文件、重复确认与并发预览只开一张销售单`, async () => {
    const s = await shop(platform), source = [row()];
    const first = await preview(s, source), simultaneous = await preview(s, source);
    const result = await commit(first); assert.equal(result.created, 1); assert.deepEqual(await commit(first), result);
    assert.equal((await commit(simultaneous)).skipped, 1);
    const repeated = await preview(s, source); assert.equal(repeated.counts.existing, 1); assert.equal((await commit(repeated)).created, 0);
    const d = await data(); assert.equal(d.sales.length, 1); assert.ok(d.sales[0].checkoutId.startsWith('ec:'));
    assert.equal(sql.prepare('SELECT COUNT(*) n FROM ec_orders').get().n, 1);
    assert.equal(sql.prepare('SELECT COUNT(*) n FROM ec_sales_links').get().n, 1);
  });

  test(`${names[platform]}：SKU 待匹配阻止开单，保存映射后可导入并记住下一单`, async () => {
    const s = await shop(platform), source = row('MAPPED', { merchantSku: 'STORE-CODE', externalSkuId: 'STORE-SKU' });
    const pending = await preview(s, [source]); assert.equal(pending.counts.unmatched, 1);
    assert.equal((await call('POST', `/api/ecommerce/imports/${pending.id}/commit`, {})).status, 400);
    await ok('PUT', '/api/ecommerce/sku-mappings', { shopId: s.id, externalSkuId: 'STORE-SKU', merchantSku: 'STORE-CODE', productId: a.id, unit: '个' });
    assert.equal((await commit(await preview(s, [source]))).created, 1);
    const next = await preview(s, [{ ...source, orderId: 'NEXT' }]); assert.equal(next.counts.ready, 1);
    assert.equal(next.orders[0].lines[0].productId, a.id); assert.equal((await commit(next)).created, 1);
    assert.equal((await ok('GET', '/api/ecommerce/sku-mappings?shopId=' + s.id)).length, 1);
  });

  test(`${names[platform]}：缺字段、未知状态、售后、批次/序列号、金额差异和身份差异均整批阻止`, async () => {
    const s = await shop(platform);
    const invalid = [
      { price: '' }, { lineId: '' }, { status: '已发货' }, { status: 'WAIT_SELLER_SEND_GOODS' },
      { afterSale: '退款中' }, { paidAmount: '94' }, { receiverPhone: '' }, { paidAt: '' }
    ];
    for (const extra of invalid) {
      const batch = await preview(s, [row('GOOD'), row('BAD', extra)]);
      assert.equal(batch.counts.conflict, 1, JSON.stringify(extra)); assert.equal(batch.canCommit, false);
      assert.equal((await call('POST', `/api/ecommerce/imports/${batch.id}/commit`, {})).status, 400);
    }
    for (const kind of ['batch', 'serial']) {
      const p = await ok('POST', '/api/products', { sku: kind, name: kind, unit: '个', [kind]: true });
      const batch = await preview(s, [row('GOOD'), row('BAD', { merchantSku: kind })]); assert.equal(batch.counts.conflict, 1);
      assert.equal((await call('PUT', '/api/ecommerce/sku-mappings', { shopId: s.id, merchantSku: kind, productId: p.id })).status, 400);
    }
    assert.equal((await data()).sales.length, 0);
    await commit(await preview(s, [row()]));
    const conflict = await preview(s, [row('NEW'), row('SHARED-ORDER', { address: '改动地址' })]);
    assert.equal(conflict.counts.conflict, 1); assert.equal((await call('POST', `/api/ecommerce/imports/${conflict.id}/commit`, {})).status, 400);
    assert.equal((await data()).sales.length, 1);
  });
}

test('八平台店铺同 ID、订单同号、SKU 同编码互不串号；店内唯一与不可改身份约束仍生效', async () => {
  const shops = [];
  for (const platform of Object.keys(names)) {
    const s = await shop(platform); shops.push(s);
    assert.equal((await call('POST', '/api/ecommerce/shops', { platform, externalShopId: 'SHARED-SHOP', name: '重复', customerId: customer.id })).status, 409);
    const source = row('SHARED-ORDER', { merchantSku: 'UNMATCHED', externalSkuId: 'SAME-SKU' });
    assert.equal((await preview(s, [source])).counts.unmatched, 1, '其他平台的映射不可复用');
    await ok('PUT', '/api/ecommerce/sku-mappings', { shopId: s.id, externalSkuId: 'SAME-SKU', productId: platform === 'pdd' ? b.id : a.id });
    const ready = await preview(s, [source]); assert.equal(ready.orders[0].lines[0].productId, platform === 'pdd' ? b.id : a.id);
    assert.equal((await commit(ready)).created, 1);
    assert.equal((await preview(s, [source])).counts.existing, 1);
  }
  const d = await data(); assert.equal(d.sales.length, Object.keys(names).length); assert.equal(new Set(d.sales.map(o => o.checkoutId)).size, Object.keys(names).length);
  assert.equal((await call('POST', '/api/ecommerce/shops', { id: shops[0].id, platform: 'jd' })).status, 400);
  assert.equal((await call('POST', '/api/ecommerce/imports/preview', { platform: 'pdd', shopId: shops[0].id, rows: [row()] })).status, 400);
  assert.throws(() => sql.prepare('INSERT INTO ec_orders SELECT ?,shop_id,platform,external_shop_id,external_order_id,source_updated_at,source_hash,raw_data,normalized_data,status,created_at FROM ec_orders LIMIT 1').run('duplicate'), /UNIQUE/);
  assert.throws(() => sql.prepare("UPDATE ec_shops SET platform='unknown' WHERE id=?").run(shops[0].id), /CHECK/);
  assert.equal((await call('POST', '/api/ecommerce/shops', { platform: 'toString', externalShopId: 'bad', name: 'bad', customerId: customer.id })).status, 400);
});

function browserContext(platform, failXlsx = false) {
  const downloads = [], context = vm.createContext({ Date, TextDecoder, today: () => '2026-01-02',
    $: selector => selector === '#ecPlatform' ? { value: platform } : null,
    loadXLSX: async () => { if (failXlsx) throw new Error('offline'); return X; },
    saveFile: (name, mime, bytes) => downloads.push({ name, mime, bytes }),
    exportCSV: (name, head, rows) => downloads.push({ name: name + '.csv', rows: [head, ...rows] }) });
  vm.runInContext(html.slice(html.indexOf('function parseCSV('), html.indexOf('function sheetToRows(')), context);
  vm.runInContext(html.slice(html.indexOf('function ecommerceSheetToRows('), html.indexOf('async function ecommerceImportOpen(')), context);
  return { context, downloads };
}
for (const platform of Object.keys(names)) {
  test(`${names[platform]}：下载实际 xlsx 模板、文本长号、UTF-8 CSV、CSV 回退及完整文件导入`, async () => {
    const { context, downloads } = browserContext(platform);
    await context.ecommerceTemplate(); assert.equal(downloads[0].name, names[platform] + '订单导入模板.xlsx');
    const bytes = Buffer.from(downloads[0].bytes), wb = X.read(bytes, { type: 'buffer', cellNF: true });
    const blank = wb.Sheets[names[platform] + '订单明细']; assert.ok(blank);
    assert.equal(X.utils.sheet_to_json(blank).length,0);
    const sheet = wb.Sheets['填写示例']; assert.ok(sheet);
    assert.equal(sheet.A2.t, 's'); assert.equal(sheet.A2.z, '@'); assert.equal(sheet.Q2.t, 's');
    const example = X.utils.book_new(); X.utils.book_append_sheet(example,sheet,'导入');
    const rows = await context.ecommerceReadFile({ name: 'template.xlsx', arrayBuffer: async () => X.write(example,{type:'buffer',bookType:'xlsx'}) }, platform);
    assert.equal(rows.length, 2); assert.equal(rows[0]['外部订单号'], '123456789012345678'); assert.equal(rows[0]['手机号'], '13800000000');
    const csv = '\ufeff' + X.utils.sheet_to_csv(sheet);
    const csvRows = await context.ecommerceReadFile({ name: 'template.csv', arrayBuffer: async () => Buffer.from(csv) }, platform);
    assert.equal(csvRows.length, 2); assert.equal(csvRows[0]['商品名称'], '示例商品A');
    const fallback = browserContext(platform, true); await fallback.context.ecommerceTemplate();
    assert.equal(fallback.downloads[0].name, names[platform] + '订单导入模板.csv');
    assert.deepEqual(Array.from(fallback.downloads[0].rows[0]), Array.from(context.ecommerceTemplateRows()[0]));
    const s = await shop(platform), batch = await preview(s, rows); assert.equal(batch.orders[0].totalCents, 12300);
    assert.equal((await commit(batch)).created, 1); assert.equal((await commit(await preview(s, csvRows))).skipped, 1);
  });
}

test('新平台未验证的卖家中心列名/状态不猜、不套用淘宝适配器', async () => {
  const taobao = { 主订单编号: 'TB', 子订单编号: 'L', 交易状态: '买家已付款，等待卖家发货', 商家编码: 'A1001', 宝贝单价: 50 };
  for (const platform of ['jd', 'pdd', 'douyin', 'shopee', 'lazada', 'tiktok']) {
    const s = await shop(platform), batch = await preview(s, [taobao]); assert.equal(batch.counts.conflict, 1);
    const { context } = browserContext(platform);
    assert.throws(() => context.ecommerceSheetToRows([Object.keys(taobao), Object.values(taobao)], platform), /原始导出列名尚未验证/);
    // 新平台的统一模板可以跳过文件说明行，并保留实际行号；绝不把“金额”猜成单价。
    const rows = context.ecommerceSheetToRows([['导出说明'], ['外部订单号', '金额'], ['UNKNOWN', 50]], platform);
    assert.equal(rows[0]._row, 3); assert.equal((await preview(s, rows)).counts.conflict, 1);
  }
});

test('浏览器切换平台清空文件与预览；较慢的旧平台请求不能覆盖当前平台', async () => {
  let releaseOld, enteredOld;
  const held = new Promise(r => { releaseOld = r; }), entered = new Promise(r => { enteredOld = r; });
  const rendered = [], elements = {}, shops = Object.keys(names).map(platform => ({ id: platform, platform, enabled: 1, name: names[platform] + '店' }));
  const context = vm.createContext({
    api: async (method, url) => {
      if (url === '/api/ecommerce/shops') return shops;
      if (url === '/api/ecommerce/sku-mappings?shopId=jd') { enteredOld(); return held; }
      if (url.includes('/sku-mappings')) return [];
      if (url.includes('/orders?')) return { orders: [], total: 0 };
      throw new Error('Unexpected request ' + method + ' ' + url);
    },
    db: { customers: [], products: [] }, whs: () => [], ic: () => '', esc: String, modalHead: String,
    document: { querySelectorAll: () => [] }, $: selector => elements[selector.slice(1)],
    toast: message => { throw new Error(message); },
    openModal: markup => {
      rendered.push(markup);
      for (const k of Object.keys(elements)) delete elements[k];
      for (const [, id] of markup.matchAll(/\bid="([^"]+)"/g)) elements[id] = { value: '', innerHTML: '', querySelectorAll: () => [] };
      for (const id of ['ecPlatform', 'ecShop']) {
        const select = markup.match(new RegExp('<select id="' + id + '">([\\s\\S]+?)</select>'))[1];
        elements[id].value = select.match(/<option value="([^"]*)" selected>/)?.[1] || '';
      }
    }
  });
  vm.runInContext(html.slice(html.indexOf('function ecommerceSheetToRows('), html.indexOf('function pageOrders(')), context);
  const old = context.ecommerceImportOpen({ platform: 'jd', rows: [row()], fileName: '旧平台文件.xlsx' });
  await entered;
  await context.ecommerceImportOpen({ platform: 'pdd' });
  releaseOld([]); await old;
  assert.equal(rendered.length, 1); assert.equal(elements.ecShop.value, 'pdd');
  assert.match(rendered[0], /拼多多订单文件导入/); assert.doesNotMatch(rendered[0], /旧平台文件/);
  elements.ecPlatform.value = 'douyin'; await elements.ecPlatform.onchange();
  assert.equal(elements.ecShop.value, 'douyin'); assert.equal(elements.ecPreviewResult.innerHTML, ''); assert.equal(elements.ecCommit.disabled, true);
  assert.doesNotMatch(rendered.at(-1), /旧平台文件/);
  assert.match(rendered.at(-1), /抖音小店（抖店）/);
  for(const platform of ['shopee','lazada','tiktok']){elements.ecPlatform.value=platform;await elements.ecPlatform.onchange();assert.equal(elements.ecShop.value,platform);assert.equal(elements.ecCommit.disabled,true);assert.match(rendered.at(-1),new RegExp(names[platform]+'订单文件导入'));assert.match(rendered.at(-1),platform==='shopee'?/Shopee 原生英文 PHP 明细/:/原始导出尚无经过真实样表验证的默认映射/);assert.doesNotMatch(rendered.at(-1),/旧平台文件/);}
});

test('多平台五表备份、清空、恢复后，映射和去重仍按平台隔离且不重放库存', async () => {
  const shops = [];
  for (const platform of Object.keys(names)) {
    const s = await shop(platform); shops.push(s);
    await ok('PUT', '/api/ecommerce/sku-mappings', { shopId: s.id, merchantSku: 'STORE', productId: a.id });
    await commit(await preview(s, [row('SAME', { merchantSku: 'STORE' })]));
  }
  const backup = await ok('GET', '/api/backup');
  for (const t of tables) assert.equal(backup.data.ecommerce[t].length, Object.keys(names).length);
  await ok('POST', '/api/clear', { password: 'admin123' });
  for (const t of tables) assert.equal(sql.prepare(`SELECT COUNT(*) n FROM ${t}`).get().n, 0);
  await ok('POST', '/api/restore', backup);
  for (const s of shops) {
    assert.equal((await preview(s, [row('SAME', { merchantSku: 'STORE' })])).counts.existing, 1);
    assert.equal((await ok('GET', '/api/ecommerce/sku-mappings?shopId=' + s.id)).length, 1);
  }
  const d = await data(); assert.equal(d.sales.length, Object.keys(names).length); assert.equal(d.products.find(p => p.id === a.id).stock, 10); assert.equal(d.stockDocs.length, 1);
});

for (const [label,oldCheck] of [['v2.21.3 七平台',`platform IN ('taobao','jd','pdd','douyin','crmeb','shopee','lazada','tiktok')`],['旧淘宝',"platform = 'taobao'"],['v2.19.0 五平台',"platform IN ('taobao','jd','pdd','douyin','crmeb')"]]) test(label+' SQLite CHECK 升级保留五表、旧预览、销售、摘要与库存；重启可重复且新增平台可用', async () => {
  const s = await shop('taobao');
  await ok('PUT', '/api/ecommerce/sku-mappings', { shopId: s.id, merchantSku: 'STORE', productId: a.id });
  await commit(await preview(s, [row('OLD', { merchantSku: 'STORE' })]));
  const pending = await preview(s, [row('PENDING')]);
  // 历史预览没有 platform 响应字段，确认时也必须继续兼容。
  const oldPreview = JSON.parse(sql.prepare('SELECT preview FROM ec_import_batches WHERE id=?').get(pending.id).preview); delete oldPreview.platform;
  sql.prepare('UPDATE ec_import_batches SET preview=? WHERE id=?').run(JSON.stringify(oldPreview), pending.id);
  const snapshot = () => Object.fromEntries(tables.map(t => [t, sql.prepare(`SELECT * FROM ${t} ORDER BY id`).all()]));
  const before = snapshot(), oldData = await data();
  await stop();
  const legacy = new DatabaseSync(path.join(dir, 'erp.db'));
  // 构造与旧版本相同的已填充 CHECK schema（其余数据仍是通过真实 API 创建）。
  legacy.exec('BEGIN IMMEDIATE');
  for (const t of ['ec_shops', 'ec_orders']) {
    const schema = legacy.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(t).sql.replace(/CHECK\s*\(platform IN \([^)]+\)\)/i, 'CHECK('+oldCheck+')');
    legacy.exec(`ALTER TABLE ${t} RENAME TO ${t}_fixture; ${schema}; INSERT INTO ${t} SELECT * FROM ${t}_fixture; DROP TABLE ${t}_fixture`);
  }
  legacy.exec('CREATE INDEX idx_ec_orders_shop ON ec_orders(shop_id, created_at); COMMIT'); legacy.close();
  await start(); assert.deepEqual(snapshot(), before);
  const after = await data(); assert.deepEqual(after.sales, oldData.sales); assert.deepEqual(after.stockDocs, oldData.stockDocs); assert.deepEqual(after.products, oldData.products);
  assert.equal((await preview(s, [row('OLD', { merchantSku: 'STORE' })])).counts.existing, 1);
  assert.equal((await commit(pending)).created, 1, '升级前未确认的预览仍可提交');
  assert.ok(sql.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='idx_ec_orders_shop'").get());
  await stop(); await start(); assert.equal((await preview(s, [row('PENDING')])).counts.existing, 1);
  for (const platform of ['jd', 'pdd', 'douyin', 'shopee', 'lazada', 'tiktok', 'bigseller']) assert.equal((await commit(await preview(await shop(platform), [row('OLD')]))).created, 1);
});

for(const platform of ['shopee','lazada','tiktok']){
 test(`${names[platform]}：未知列名不自动匹配，用户显式列映射与状态转换可导入并复用`,async()=>{
  const {context}=browserContext(platform),rows=Array.from(context.ecommerceTemplateRows(),r=>Array.from(r));
  const header=rows[0].map((_,i)=>'用户自选列'+i),body=rows.slice(1).map(r=>r.map((v,i)=>i===2?'用户已核对待发货':i===23?'用户已核对无售后':v));
  const sheet=[['用户文件说明'],header,...body];
  assert.throws(()=>context.ecommerceSheetToRows(sheet,platform),/原始导出列名尚未验证/);
  const columns=Object.fromEntries(rows[0].map((field,i)=>[field,header[i]]));
  const profile={headerIndex:1,header,columns,values:{订单状态:{用户已核对待发货:'待发货'},售后状态:{用户已核对无售后:'无售后'}}};
  const mapped=Array.from(context.ecommerceSheetToRows(sheet,platform,profile),r=>({...r}));
  assert.equal(mapped[0]._row,3);assert.equal(mapped[0]['订单状态'],'待发货');assert.equal(mapped[0]['售后状态'],'无售后');
  const s=await shop(platform),batch=await preview(s,mapped);assert.equal(batch.orders[0].totalCents,12300);assert.equal((await commit(batch)).created,1);
  assert.equal((await commit(await preview(s,mapped))).skipped,1);
  const next=structuredClone(sheet);next[2][0]='用户下一笔订单';next[3][0]='用户下一笔订单';assert.equal((await preview(s,Array.from(context.ecommerceSheetToRows(next,platform,profile),r=>({...r})))).counts.ready,1);
  const changed=structuredClone(sheet);changed[1][0]='用户改过列名';assert.throws(()=>context.ecommerceSheetToRows(changed,platform,profile),/表头已变化/);
  const unknown=structuredClone(profile);unknown.values={};assert.equal((await preview(s,Array.from(context.ecommerceSheetToRows(next,platform,unknown),r=>({...r})))).counts.conflict,1);
 });
}

test('建店同事务创建客户，重名、重复店铺回滚，切换启停须核对版本',async()=>{
  const url='/api/ecommerce/shops',payload={platform:'bigseller',name:'店A',externalShopId:'A',warehouseId:warehouse.id,newCustomer:{name:'新增店铺客户'}};
  const s=await ok('POST',url,payload);
  const d=await data();assert.equal(d.customers.find(x=>x.id===s.customer_id).name,payload.newCustomer.name);
  assert.equal((await call('POST',url,{...payload,externalShopId:'B'})).status,409);
  assert.equal((await call('POST',url,{...payload,newCustomer:{name:'回滚客户'}})).status,409);
  assert.equal((await data()).customers.length,d.customers.length);
  const before=await preview(s,[row()]);
  const disabled=await ok('POST',url,{id:s.id,version:s.version,enabled:false});
  assert.equal((await call('POST',url,{id:s.id,version:s.version,name:'过时修改'})).status,409);
  assert.equal((await call('POST','/api/ecommerce/imports/preview',{shopId:s.id,rows:[row()]})).status,400);
  await ok('POST',url,{id:s.id,version:disabled.version,enabled:true,customerId:customer.id});
  await assert.rejects(commit(before),/店铺或商品映射已变化/);
  assert.equal((await data()).sales.length,0);
});
test('仅有销售权限可绑定可见客户，不能绕过往来单位权限创建客户',async()=>{
  const role=await ok('POST','/api/roles',{name:'导入专用',perms:['sales','parties.all']});
  await ok('POST','/api/users',{name:'操作员',username:'ec_limit',roleId:role.id,password:'ec_test_12345'});
  const limited=(await ok('POST','/api/login',{username:'ec_limit',password:'ec_test_12345'})).token;
  const admin=token;
  try{
    token=limited;
    assert.equal((await call('POST','/api/ecommerce/shops',{platform:'bigseller',name:'限制店',externalShopId:'NO',newCustomer:{name:'越权客户'}})).status,403);
    assert.equal((await shop('bigseller','YES')).customer_id,customer.id);
  }finally{token=admin;}
  assert.equal((await data()).customers.length,1);
});
test('Shopee 与 BigSeller 要求明确售后与支付证据，缺币种需确认，错店、冲突和掩码不可开单',async()=>{
  for(const platform of ['bigseller','shopee']){
    const s=await shop(platform);
    for(const extra of [{afterSale:undefined},{afterSale:'  '},{paymentStatus:'UNPAID'},{receiverPhone:'***'},{address:'****'},{currency:'PHP'},{externalShopId:'wrong'},{lineId:'-'},{status:'Completed'}]){
      const p=await preview(s,[row('BLOCK',extra)]);assert.equal(p.counts.conflict,1);assert.ok(!p.canCommit);
    }
    const p=await preview(s,[row('OK')]);assert.equal(p.confirmCurrency,true);
    for(const body of [{},{confirmedCurrency:'PHP'}])assert.equal((await call('POST','/api/ecommerce/imports/'+p.id+'/commit',body)).status,400);
    assert.equal((await commit(p)).created,1);
    const known=await preview(s,[row('CNY',{currency:'CNY',externalShopId:s.external_shop_id,paymentStatus:'已付款'})]);
    assert.equal(known.confirmCurrency,false);
    assert.equal((await ok('POST','/api/ecommerce/imports/'+known.id+'/commit',{})).created,1);
  }
  const d=await data();assert.equal(d.sales.length,4);assert.equal(d.stockDocs.length,1);assert.equal(d.finance.length,0);
});
test('双键保护：商家映射优于编码猜测，外部键需确认，冲突不得开单，旧版本不可覆盖',async()=>{
  const s=await shop('shopee'),path='/api/ecommerce/sku-mappings',record={shopId:s.id,merchantSku:a.sku,productId:b.id};
  const code=await ok('PUT',path,record),line=row('KEYS',{externalSkuId:'variant'});
  const first=await preview(s,[line]);assert.equal(first.counts.unmatched,1);assert.equal(first.orders[0].lines[0].suggestedProductId,b.id);
  const ext=await ok('PUT',path,{...record,externalSkuId:'variant',productId:a.id});
  assert.equal((await preview(s,[line])).counts.conflict,1);
  await ok('PUT',path,{...record,externalSkuId:'variant',version:ext.version});
  const p=await preview(s,[line]);assert.equal(p.orders[0].lines[0].productId,b.id);
  await ok('PUT',path,{...record,version:code.version});
  await assert.rejects(commit(p),/映射已变化/);
  assert.equal((await call('PUT',path,{...record,version:code.version})).status,409);
  assert.equal((await call('PUT',path,record)).status,409);
  assert.equal((await call('PUT',path,{...record,merchantSku:'invalid',rate:99})).status,409);
  assert.equal((await commit(await preview(s,[line]))).created,1);
});
test('BigSeller 的 Shopee 格式仅预填可用列，已完成和掩码不可改状态绕过，不用产品号当明细号',async()=>{
  const head=['订单号','包裹号','平台','平台店铺','BigSeller店铺','订单状态','平台状态','买家名称','收货人名称','电话号码','收货地址','店铺SKU','产品ID','数量','单价','订单金额','运费','币种','支付时间','变种名称','平台订单号','完成时间'];
  const line=['X','PACK','Shopee','','','已完成','Completed','DEMO','***','***','***','A1001','PRODUCT',2,50,100,0,'CNY','2026-01-01','Demo','','2026-01-02'];
  for(const platform of ['shopee','bigseller']){
    const {context:c}=browserContext(platform);
    const p=c.ecommercePreset([head,line],platform);
    assert.equal(p.columns['商家SKU'],'店铺SKU');assert.equal(p.columns['收货人'],'收货人名称');
    assert.equal(p.columns['明细标识'],undefined);assert.equal(p.columns['售后状态'],undefined);
    assert.equal(p.columns['外部订单号'],'订单号');assert.equal(p.blocked.length,2);
    assert.throws(()=>c.ecommerceMappedRows([head,line],p,platform),/已完成/);
    const complete=[[...head,'明细标识','售后状态'],[...line,'X1','无售后']];
    Object.assign(complete[1],{5:'待发货',6:'',8:'测试',9:'0000',10:'测试地址',21:''});
    const preset=c.ecommercePreset(complete,platform);
    assert.throws(()=>c.ecommerceMappedRows(complete,{...preset,columns:{...preset.columns,明细标识:'产品ID'}},platform),/稳定/);
    const rows=c.ecommerceMappedRows(complete,preset,platform);
    const s=await shop(platform);assert.equal((await commit(await preview(s,rows))).created,1);
    assert.equal((await commit(await preview(s,rows))).skipped,1);
  }
});
test('统一字段映射缺必填列先拦截，空白或已取消状态不可映射为正常',()=>{
  const {context:c}=browserContext('shopee'),sheet=c.ecommerceTemplateRows(),header=sheet[0];
  const profile={headerIndex:0,header,columns:Object.fromEntries(header.map(h=>[h,h])),values:{售后状态:{'':'无售后'},订单状态:{'已取消':'待发货'}}};
  for(const k of ['付款时间','收货人','手机号','详细地址','售后状态']){
    const columns={...profile.columns};delete columns[k];assert.throws(()=>c.ecommerceMappedRows(sheet,{...profile,columns},'shopee'),new RegExp(k));
  }
  sheet[1][23]='';sheet[1][2]='已取消';const [line]=c.ecommerceMappedRows(sheet,profile,'shopee');
  assert.equal(line.售后状态,'');assert.equal(line.订单状态,'已取消');
});

test('外部 SKU 曾绑定商家编码，随后缺外部键不能退回同名 ERP 编码；停用商品不能维护',async()=>{
  const s=await shop('bigseller'),url='/api/ecommerce/sku-mappings';
  await ok('PUT',url,{shopId:s.id,productId:b.id,merchantSku:a.sku,externalSkuId:'ALT'});
  const first=await preview(s,[row()]);assert.equal(first.counts.unmatched,1);
  assert.equal(first.orders[0].lines[0].suggestedProductId,b.id);
  await ok('PUT','/api/products/'+b.id,{archived:true});
  assert.equal((await call('PUT',url,{shopId:s.id,merchantSku:'archived',productId:b.id})).status,400);
  assert.equal((await preview(s,[row('existing',{externalSkuId:'ALT'})])).counts.conflict,1);
});
test('同平台切店清空文件，慢读取和旧预览都不能覆盖新选择',async()=>{
  const stores=[await shop('bigseller','A'),await shop('bigseller','B')];
  let release,seen;
  const nodes={},rows=[],errors=[],c=vm.createContext({
    db:await data(),whs:()=>[warehouse],ic:()=>'',esc:String,modalHead:String,LS:{get:()=>null},money:String,salesCurrency:()=>'CNY',
    document:{querySelectorAll:()=>[]},$:s=>nodes[s.slice(1)],toast:t=>errors.push(t),
    api:async(method,path,payload)=>{
      if(path.endsWith('/preview')){seen=payload;return new Promise(r=>release=r);}
      return ok(method,path,payload);
    },
    openModal:markup=>{
      for(const k of Object.keys(nodes))delete nodes[k];
      for(const [,id] of markup.matchAll(/\bid="([^"]+)"/g))nodes[id]={style:{},value:'',innerHTML:'',querySelectorAll:()=>[]};
    }
  });
  vm.runInContext(html.slice(html.indexOf('function ecommerceSheetToRows('),html.indexOf('function pageOrders(')),c);
  c.ecommerceColumnMapping=()=>{};
  const pending=new Promise(r=>rows.push(r)),sheet=id=>[['外部订单号','明细标识'],[id,'LINE']];
  c.ecommerceReadSheet=file=>file.name==='slow.csv'?pending:sheet(file.name);
  const upload=name=>nodes.ecFile.onchange({target:{files:[{name}]}});
  await c.ecommerceImportOpen({platform:'bigseller',shopId:stores[0].id});
  const late=upload('slow.csv');await upload('new.csv');rows[0](sheet('slow.csv'));await late;
  assert.match(nodes.ecFileInfo.textContent,/new.csv/);
  const previewing=nodes.ecPreview.onclick();assert.equal(seen.rows[0]['外部订单号'],'new.csv');
  await upload('next.csv');release({canCommit:true,orders:[],counts:{}});await previewing;
  assert.equal(nodes.ecPreviewResult.innerHTML,'');assert.equal(nodes.ecCommit.disabled,true);
  nodes.ecShop.value=stores[1].id;await nodes.ecShop.onchange();
  assert.equal(nodes.ecPreviewResult.innerHTML,'');assert.equal(nodes.ecCommit.disabled,true);
  seen=null;await nodes.ecPreview.onclick();assert.equal(seen,null);assert.deepEqual(errors,[]);
});
test('预览后变更审批口径须重验，销售审批启用时落待审核且不收款',async()=>{
  const s=await shop('bigseller'),p=await preview(s,[row()]);
  await ok('PUT','/api/settings',{orderApprove:{sales:true}});
  await assert.rejects(commit(p),/重新预览/);
  const again=await preview(s,[row()]);assert.equal(again.approval,true);
  await commit(again);
  const d=await data();assert.equal(d.sales[0].status,'待审核');assert.equal(d.sales[0].received,0);
  assert.equal(d.finance.length,0);assert.equal(d.stockDocs.length,1);
});
test('预览后改变账套销售币种须重新校验',async()=>{
  const s=await shop('bigseller');
  const next=await preview(s,[row('NEW')]);
  await ok('PUT','/api/settings',{currency:{purchase:'CNY',sales:'PHP',cnyToPhp:8}});
  await assert.rejects(commit(next),/重新预览/);
});

// 只使用合成字段值。模拟卖家另行补齐明细号并确认订单状态的文件。
function nativeLine(extra={}) {
  return {'Order ID':'SYNTH-01','Order Status':'TEST_PENDING','Return / Refund Status':'TEST_CLEAR',
    'Ship Time':'','Order Complete Time':'','Order Paid Time':'2026-01-02 10:00:00',
    'Tracking Number*':'TEST-PACK','Parent SKU Reference No.':'PARENT','SKU Reference No.':'A1001',
    'Product Name':'','Variation Name':'小号','Original Price':'50','Deal Price':'46.50',Quantity:2,
    'Returned quantity':0,'Product Subtotal':'94','Total Discount(PHP)':'6','Price Discount(from Seller)(PHP)':'6',
    'Seller Voucher(PHP)':0,'Shopee Voucher(PHP)':0,"Products' Price Paid by Buyer (PHP)":94,
    'Buyer Paid Shipping Fee':8,'Shipping Rebate Estimate':10,'Estimated Shipping Fee':18,'Grand Total':102,
    'Username (Buyer)':'TEST-ACCOUNT','Receiver Name':'测试收件','Phone Number':'0000','Delivery Address':'测试地址',
    District:'测试区',City:'测试市',Province:'测试省',明细标识:'DEMO-L1',...extra};
}
function sourceSheet(...rows){
  const head=Object.keys(rows[0]);
  return [head,...rows.map(r=>head.map(h=>r[h]??''))];
}
function mappedSource(c,sheet,overrides={},platform='shopee'){
  const p=c.ecommercePreset(sheet,platform);
  return c.ecommerceMappedRows(sheet,{...p,columns:{...p.columns,...overrides},
    values:{订单状态:{TEST_PENDING:'待发货',Completed:'待发货'},售后状态:{TEST_CLEAR:'无售后','Request Approved':'无售后','':'无售后'}}},platform);
}
test('Shopee 原生英文 PHP 表实读 XLSX，原价减行优惠，忽略成交价舍入、估算运费和买家账号',async()=>{
  const {context:c}=browserContext('shopee'),wb=X.utils.book_new();
  X.utils.book_append_sheet(wb,X.utils.aoa_to_sheet([['demo'],...sourceSheet(nativeLine())]),'Test');
  const bytes=X.write(wb,{type:'array',bookType:'xlsx'});
  const sheet=await c.ecommerceReadSheet({name:'demo.xlsx',arrayBuffer:async()=>bytes});
  for(const platform of ['shopee','bigseller']){
    assert.equal(c.ecommercePreset(sheet,platform).headerIndex,1);
    assert.throws(()=>c.ecommerceSheetToRows(sheet,platform),/Shopee 原生/);
    const [r]=mappedSource(c,sheet,{},platform);
    assert.deepEqual([r._row,r.外部订单号,r.商家SKU,r.规格,r.单价,r.行优惠,r.运费,r.订单实付金额,r.币种,r.收货人,r.区],
      [3,'SYNTH-01','A1001','小号','50','6',8,102,'PHP','测试收件','测试区']);
    assert.equal(r.整单优惠,undefined);assert.equal(r.外部SKU,undefined);
  }
});
test('Shopee 未补齐独立明细号、售后空白、同商家编码多规格均不放行',()=>{
  const {context:c}=browserContext('shopee'),line=nativeLine();delete line.明细标识;
  const sheet=sourceSheet(line);
  assert.throws(()=>mappedSource(c,sheet),/明细标识/);
  for(const h of ['Order ID','SKU Reference No.','Parent SKU Reference No.','Variation Name','Tracking Number*']){
    assert.throws(()=>mappedSource(c,sheet,{明细标识:h}),/稳定/);
  }
  assert.throws(()=>mappedSource(c,sourceSheet(nativeLine({'Return / Refund Status':''}))),/空白/);
  assert.throws(()=>mappedSource(c,sourceSheet(nativeLine(),nativeLine({明细标识:'L2','Return / Refund Status':''}))),/空白/);
  assert.throws(()=>mappedSource(c,sourceSheet(nativeLine(),nativeLine({明细标识:'L2','Variation Name':'大号'}))),/多个商品或规格/);
});
test('原始状态及时间、退货数量、退款、掩码、货到付款不能靠重映射绕过',()=>{
  const {context:c}=browserContext('shopee');
  for(const [extra,re] of [
    [{'Order Status':'Completed'},/已完成/],[{'Order Status':'Order Received, but buyer can raise return/refund until TEST'},/已完成/],
    [{'Ship Time':'2026-01-02'},/已发货/],[{'Order Complete Time':'2026-01-03'},/已完成/],
    [{'Returned quantity':1,'Grand Total':0},/退货/],[{'Return / Refund Status':'Request Approved'},/退款/],
    [{'Phone Number':'****'},/脱敏/],[{支付方式:'Cash on Delivery'},/货到付款/]
  ])assert.throws(()=>mappedSource(c,sourceSheet(nativeLine(extra))),re);
});
test('原表商品小计、实付和币种必须相符，不能把未核实的券直接作为优惠',()=>{
  const {context:c}=browserContext('shopee');
  for(const [extra,re] of [[{'Product Subtotal':'93.99'},/商品小计/],[{'Grand Total':'102.01'},/实付/],
    [{'Buyer Paid Shipping Fee':''},/金额列/],[{币种:'CNY'},/币种/],[{'Seller Voucher(USD)':1},/PHP/]])
    assert.throws(()=>mappedSource(c,sourceSheet(nativeLine(extra))),re);
  for(const mapping of [{整单优惠:'Shopee Voucher(PHP)'},{单价:'Deal Price'},{运费:'Shipping Rebate Estimate'},{行优惠:'Price Discount(from Seller)(PHP)'}])
    assert.throws(()=>mappedSource(c,sourceSheet(nativeLine()),mapping),/核对/);
  const big={订单号:'DEMO',店铺SKU:'A1001',BigSeller店铺:'',平台状态:'',明细标识:'L1',订单状态:'待发货',
    支付时间:'2026-01-02',售后状态:'无售后',单价:'2.50',数量:2,产品总价:'4.99',运费:1,订单金额:6,
    收货人名称:'测试',电话号码:'0000',收货地址:'测试地址',币种:'PHP'};
  assert.throws(()=>mappedSource(c,sourceSheet(big)),/商品小计/);
  const [r]=mappedSource(c,sourceSheet({...big,产品总价:5}));
  assert.equal(r.运费,1);assert.equal(r.订单实付金额,6);
  assert.throws(()=>mappedSource(c,sourceSheet({...big,支付方式:'COD'})),/货到付款/);
});
test('Shopee 原表经确认后多行合单，整单优惠与运费只计一次，重排重传幂等，变更冲突',async()=>{
  const {context:c}=browserContext('shopee'),s=await shop('shopee');
  const totals={"Products' Price Paid by Buyer (PHP)":109,'Grand Total':117,'Shopee Voucher(PHP)':5};
  const one=nativeLine(totals),two=nativeLine({...totals,明细标识:'DEMO-L2','SKU Reference No.':'A1002',
    'Original Price':20,'Deal Price':20,Quantity:1,'Total Discount(PHP)':0,'Price Discount(from Seller)(PHP)':0,'Product Subtotal':20});
  const raw=mappedSource(c,sourceSheet(one,two));
  assert.equal(raw[0].整单优惠,undefined);
  assert.equal((await preview(s,raw)).counts.conflict,1);
  await ok('PUT','/api/settings',{currency:{purchase:'CNY',sales:'PHP',cnyToPhp:8}});
  assert.equal((await preview(s,raw)).counts.conflict,1);
  const rows=mappedSource(c,sourceSheet({...one,整单优惠:5},{...two,整单优惠:5}));
  const first=await preview(s,[...rows,rows[0]]);
  assert.equal(first.counts.ready,1);assert.equal(first.orders[0].totalCents,11700);
  assert.equal((await commit(first)).created,1);
  assert.equal((await commit(await preview(s,[...rows].reverse()))).skipped,1);
  assert.equal((await preview(s,[rows[0],{...rows[1],明细标识:rows[0].明细标识}])).counts.conflict,1);
  assert.equal((await preview(s,[{...rows[0],规格:'不同规格'},rows[1]])).counts.conflict,1);
  const d=await data();assert.equal(d.sales.length,1);assert.equal(d.sales[0].discount,5);
  assert.equal(d.sales[0].shippingFee,8);assert.equal(d.stockDocs.length,1);assert.equal(d.finance.length,0);
});

test('同一店铺从两种导出重复读同一订单，来源内容不同报冲突，不另建销售单',async()=>{
  const {context:c}=browserContext('shopee'),s=await shop('shopee');
  await ok('PUT','/api/settings',{currency:{purchase:'CNY',sales:'PHP',cnyToPhp:8}});
  const native=mappedSource(c,sourceSheet(nativeLine()));
  assert.equal((await commit(await preview(s,native))).created,1);
  const big={订单号:'SYNTH-01',店铺SKU:'A1001',BigSeller店铺:'',平台状态:'',明细标识:'DEMO-L1',订单状态:'待发货',
    支付时间:'2026-01-02 10:00:00',售后状态:'无售后',变种名称:'小号',单价:47,数量:2,产品总价:94,运费:8,订单金额:102,
    收货人名称:'测试收件',电话号码:'0000',收货地址:'测试地址',币种:'PHP',省:'测试省',城市:'测试市',区:'测试区'};
  const again=await preview(s,mappedSource(c,sourceSheet(big)));
  assert.equal(again.counts.conflict,1);assert.equal(again.canCommit,false);
  assert.equal((await data()).sales.length,1);
});

test('图片链接列随统一模板导出，BigSeller 识别超链接，Shopee 候选须确认且可手动映射',async()=>{
  const {context:c}=browserContext('shopee'),url='https://cdn.test/product.png';
  assert.equal(c.ecommerceTemplateRows()[0].at(-1),'图片链接');
  const big=sourceSheet({订单号:'demo',店铺SKU:'TEST',BigSeller店铺:'',平台状态:'',图片链接:'查看'});
  const ws=X.utils.aoa_to_sheet(big),wb=X.utils.book_new();
  ws.E2.l={Target:url};X.utils.book_append_sheet(wb,ws,'demo');
  const sheet=await c.ecommerceReadSheet({name:'demo.xlsx',arrayBuffer:async()=>X.write(wb,{type:'array',bookType:'xlsx'})});
  assert.equal(sheet[1][4],url);
  for(const platform of ['bigseller','shopee']){
    const preset=c.ecommercePreset(sheet,platform);
    assert.equal(preset.columns.图片链接,'图片链接');
    assert.equal(c.ecommercePreset(sourceSheet(nativeLine()),platform).columns.图片链接,undefined);
    const sp=sourceSheet(nativeLine({'Image URL':url}));
    assert.equal(c.ecommercePreset(sp,platform).columns.图片链接,'Image URL');
    assert.match(c.ecommercePreset(sp,platform).warnings.join(' '),/图片列表头待核对/);
    assert.equal(mappedSource(c,sp,{},platform)[0].图片链接,url);
    const manual=sourceSheet(nativeLine({'My Photo':url}));
    assert.equal(mappedSource(c,manual,{图片链接:'My Photo'},platform)[0].图片链接,url);
  }
});
test('图片导入选项默认不覆盖，失败按行显示且链接不会作为页面资源加载',()=>{
  const {context:c}=browserContext('bigseller');
  c.can=()=>true;c.esc=v=>String(v).replaceAll('"','&quot;').replaceAll('<','&lt;');
  const batch={orders:[{lines:[{imageUrl:'https://cdn.test/item'}]}]};
  const html=c.ecommerceImageReport(batch,null);
  assert.match(html,/ecUpdateImages/);assert.doesNotMatch(html,/checked/);
  c.can=()=>false;assert.doesNotMatch(c.ecommerceImageReport(batch,null),/ecUpdateImages/);
  const report=c.ecommerceImageReport(batch,{images:[{status:'failed',row:7,sku:'DEMO',url:'"><img src=x>',reason:'HTTP 403'}]});
  assert.match(report,/第 7 行/);assert.match(report,/HTTP 403/);assert.doesNotMatch(report,/<img/);
});
