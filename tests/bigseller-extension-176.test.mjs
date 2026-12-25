import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { start, root } from './helpers/open-api.mjs';

const require = createRequire(import.meta.url);
const bs = require(path.join(root, 'extensions/xerp-order-importer/bigseller-parser.js'));

test('#176: BigSeller parser fixes (multi-SKU, AX123 qty, unitPrice vs orderTotal, strict errors, TSV thousands, cancelled)', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extensions/xerp-order-importer/manifest.json'), 'utf8'));
  assert.equal(manifest.version, '1.2.0');
  assert.ok(manifest.host_permissions.includes('https://*.bigseller.com/*'));

  // 176-10: multi-SKU rows grouped under same order
  const multi = bs.parseBigSellerCsv('订单号,SKU,商品名称,数量,单价,日期\nBS9001,A01,壳1,2,10,2026-12-20\nBS9001,A02,壳2,3,20,2026-12-20');
  assert.equal(multi.orders.length, 1);
  assert.equal(multi.orders[0].items.length, 2);
  assert.equal(multi.orders[0].items[0].sku, 'A01');
  assert.equal(multi.orders[0].items[1].sku, 'A02');

  // 176-14: TSV paste preserves thousands comma in price and comma in address
  const tsv = bs.parseBigSellerCsv('订单号\tSKU\t商品名称\t数量\t单价\t收货地址\t日期\nBS9002\tT1\t大件\t1\t"1,200.00"\t"上海市,浦东新区"\t2026-12-20');
  assert.equal(tsv.delimiter, 'tsv');
  assert.equal(tsv.orders[0].items[0].price, 1200);
  assert.equal(tsv.orders[0].address, '上海市,浦东新区');

  // 176-11: SKU containing X123 must NOT be misparsed as qty 123
  const snap = bs.parseBigSellerFromSnapshot({
    host: 'www.bigseller.com',
    blocks: [{ orderId: 'BS-AX-01', title: '配件', text: 'Order ID: BS-AX-01 SKU: AX123 Qty: 2 ₱399.50 2026-12-24' }],
  });
  assert.equal(snap.orders[0].items[0].qty, 2);
  assert.equal(snap.orders[0].items[0].priceNeedsReview, true);

  // 176-12: orderTotal 100 with qty 2 does NOT become unitPrice 100
  const totRow = bs.normalizeBigSellerRow({ externalOrderId: 'BS-TOT', sku: 'S1', title: '货', qty: 2, orderTotal: 100, date: '2026-12-24' });
  assert.equal(totRow.order.items[0].price, 50);
  assert.equal(totRow.order.priceNeedsReview, true);

  // 176-13: negative qty / negative price / order-no-only page flagged
  const bad = bs.normalizeBigSellerRow({ externalOrderId: 'BS-BAD', sku: 'S1', qty: -5, unitPrice: -7 });
  assert.ok(bad.error.length > 0);
  const emptyDom = bs.parseBigSellerFromSnapshot({ host: 'www.bigseller.com', blocks: [{ text: 'Order ID: BS1234567890' }] });
  assert.equal(emptyDom.needsDomSample, true);

  // 176-15: cancelled order flagged
  const can = bs.normalizeBigSellerRow({ externalOrderId: 'BS-CAN', sku: 'S1', title: '货', qty: 1, unitPrice: 10, status: '已取消', currency: 'PHP' });
  assert.equal(can.order.cancelled, true);

  // 176-16: popup clears state at start of scrape & parse
  const popup = fs.readFileSync(path.join(root, 'extensions/xerp-order-importer/popup.js'), 'utf8');
  assert.match(popup, /clearScrapedPreview\(\)/);
});

test('#176-09: backend plugin push endpoint accepts bigseller, skips cancelled, blocks currency mismatch', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'parties'] });
  const tokRes = await h.ok('POST', '/api/plugin-tokens', { name: 'BS测试令牌', perms: ['sales', 'prod.view'] });
  const pluginToken = tokRes.token || tokRes.rawToken;
  await h.ok('POST', '/api/products', { sku: 'BS-SKU-1', name: '耳机', unit: '个', price: 99, cost: 40 });

  const pushRes = await fetch(h.base + '/api/ecommerce/plugin-import', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Plugin-Token': pluginToken },
    body: JSON.stringify({
      platform: 'bigseller',
      orders: [
        { externalOrderId: 'BS-OK-1', date: '2026-12-24', currency: 'CNY', status: '待发货', buyerName: '买家1', items: [{ sku: 'BS-SKU-1', qty: 2, price: 99 }] },
        { externalOrderId: 'BS-CAN-1', date: '2026-12-24', currency: 'CNY', status: '已取消', buyerName: '买家2', items: [{ sku: 'BS-SKU-1', qty: 1, price: 99 }] },
        { externalOrderId: 'BS-CUR-1', date: '2026-12-24', currency: 'PHP', status: '待发货', buyerName: '买家3', items: [{ sku: 'BS-SKU-1', qty: 1, price: 99 }] },
      ],
    }),
  });
  const body = await pushRes.json();
  assert.equal(pushRes.status, 200, JSON.stringify(body));
  assert.equal(body.platform, 'bigseller');
  assert.equal(body.createdCount, 1);
  assert.equal(body.skippedCount, 1);
  assert.equal(body.failedCount, 1);
});
