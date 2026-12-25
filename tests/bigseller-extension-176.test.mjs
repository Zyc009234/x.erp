import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { root } from './helpers/open-api.mjs';

const require = createRequire(import.meta.url);
const bs = require(path.join(root, 'extensions/xerp-order-importer/bigseller-parser.js'));

test('#176: BigSeller extension manifest & parser heuristic framework + CSV fallback', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'extensions/xerp-order-importer/manifest.json'), 'utf8'));
  assert.equal(manifest.version, '1.2.0');
  assert.ok(manifest.host_permissions.includes('https://*.bigseller.com/*'));

  assert.equal(bs.isBigSellerHost('www.bigseller.com'), true);
  assert.equal(bs.isBigSellerHost('example.com'), false);

  // Heuristic DOM snapshot parsing
  const hit = bs.parseBigSellerFromSnapshot({
    host: 'www.bigseller.com',
    blocks: [
      { orderId: 'BS20261224001', title: '蓝牙耳机', text: 'Order ID: BS20261224001 SKU: EAR-01 Qty: 2 ₱399.50 2026-12-24' },
      { text: '订单号：BS20261224002 商家SKU: CAB-02 × 3 ¥29.00 2026-12-24', title: '数据线' }
    ]
  });
  assert.equal(hit.platform, 'bigseller');
  assert.equal(hit.needsDomSample, false);
  assert.equal(hit.orders.length, 2);
  assert.equal(hit.orders[0].currency, 'PHP');
  assert.equal(hit.orders[0].items[0].sku, 'EAR-01');
  assert.equal(hit.orders[0].items[0].qty, 2);
  assert.equal(hit.orders[0].items[0].price, 399.5);

  // Empty DOM returns explicit needsDomSample fallback
  const miss = bs.parseBigSellerFromSnapshot({ host: 'www.bigseller.com', blocks: [] });
  assert.equal(miss.needsDomSample, true);
  assert.match(miss.fallbackHint, /Excel\/CSV/);

  // CSV/TSV paste fallback
  const csv = bs.parseBigSellerCsv('订单号,SKU,商品名称,数量,单价,日期\nBS9001,SKU-1,手机壳,4,15.5,2026-12-20\nBS9001,SKU-1,手机壳,4,15.5,2026-12-20\nBS9002,SKU-2,贴膜,1,9.9,2026-12-21');
  assert.equal(csv.orders.length, 2);
  assert.equal(csv.orders[0].externalOrderId, 'BS9001');
  assert.equal(csv.orders[0].items[0].qty, 4);
  assert.equal(csv.orders[1].items[0].price, 9.9);
});
