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
const names = { taobao: '淘宝', jd: '京东', pdd: '拼多多', douyin: '抖音小店', shopee: 'Shopee', lazada: 'Lazada', tiktok: 'TikTok' };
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
const commit = batch => ok('POST', `/api/ecommerce/imports/${batch.id}/commit`, {});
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

for (const platform of ['jd', 'pdd', 'douyin', 'shopee', 'lazada', 'tiktok']) {
  test(`${names[platform]}：多商品合单，含运费、行优惠与整单优惠各计一次，导入不扣库存，出库才扣`, async () => {
    const s = await shop(platform);
    const first = row('MULTI', { paidAmount: '113' });
    const second = row('MULTI', { lineId: 'line-B', merchantSku: 'A1002', title: '商品B', qty: 1, price: '20', lineDiscount: '0', paidAmount: '113' });
    const batch = await preview(s, [first, second, first]);
    assert.deepEqual(batch.counts, { ready: 1, existing: 0, unmatched: 0, conflict: 0 });
    assert.equal(batch.platform, platform); assert.equal(batch.templateVersion, platform + '-v1');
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

test('七平台店铺同 ID、订单同号、SKU 同编码互不串号；店内唯一与不可改身份约束仍生效', async () => {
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
    const sheet = wb.Sheets[names[platform] + '订单明细']; assert.ok(sheet);
    assert.equal(sheet.A2.t, 's'); assert.equal(sheet.A2.z, '@'); assert.equal(sheet.Q2.t, 's');
    const rows = await context.ecommerceReadFile({ name: 'template.xlsx', arrayBuffer: async () => bytes }, platform);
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
  for(const platform of ['shopee','lazada','tiktok']){elements.ecPlatform.value=platform;await elements.ecPlatform.onchange();assert.equal(elements.ecShop.value,platform);assert.equal(elements.ecCommit.disabled,true);assert.match(rendered.at(-1),new RegExp(names[platform]+'订单文件导入'));assert.match(rendered.at(-1),/原始导出尚无经过真实样表验证的默认映射/);assert.doesNotMatch(rendered.at(-1),/旧平台文件/);}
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

for (const [label,oldCheck] of [['旧淘宝',"platform = 'taobao'"],['v2.19.0 五平台',"platform IN ('taobao','jd','pdd','douyin','crmeb')"]]) test(label+' SQLite CHECK 升级保留五表、旧预览、销售、摘要与库存；重启可重复且新增平台可用', async () => {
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
  for (const platform of ['jd', 'pdd', 'douyin', 'shopee', 'lazada', 'tiktok']) assert.equal((await commit(await preview(await shop(platform), [row('OLD')]))).created, 1);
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
