import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { start, fixture, open } from './helpers/open-api.mjs';
const require = createRequire(import.meta.url);
const { createOpenApi } = require('../src/open-api.js');

for (const [label, check, platform] of [
  ['淘宝旧库', "platform = 'taobao'", 'taobao'],
  ['四平台文件导入库', "platform IN ('taobao','jd','pdd','douyin')", 'jd'],
  ['v2.19.0 五平台库', "platform IN ('taobao','jd','pdd','douyin','crmeb')", 'douyin'],
  ['开放 API 双平台库', "platform IN ('taobao','crmeb')", 'crmeb'],
]) {
  test(label + '升级保留店铺、来源订单、唯一约束和索引，八个平台可用', async () => {
    let h = await start(), sql;
    try {
      const f = await fixture(h, {}, platform);
      const source = { shopId: f.shop.id, externalOrderId: 'before-upgrade', currency: 'CNY',
        paidAt: '2026-11-30T10:00:00+08:00', receiver: { name: '买家', phone: '13800000000', address: '收货地址' },
        items: [{ lineId: 'L', merchantSku: f.product.sku, qty: 1, unitPriceCents: 1000 }], paidAmountCents: 1000 };
      const sale = await open(h, f.key, 'POST', '/api/open/v1/sales-orders', source);
      assert.equal(sale.status, 201, JSON.stringify(sale));
      const dir = h.dir;
      await h.close(false);
      sql = new DatabaseSync(path.join(dir, 'erp.db'));
      sql.exec('BEGIN IMMEDIATE');
      for (const table of ['ec_shops', 'ec_orders']) {
        const original = sql.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(table).sql;
        const schema = original.replace(/CHECK\(platform IN \([^)]+\)\)/, 'CHECK(' + check + ')');
        assert.notEqual(schema, original);
        sql.exec(`ALTER TABLE ${table} RENAME TO ${table}_fixture; ${schema};
          INSERT INTO ${table} SELECT * FROM ${table}_fixture; DROP TABLE ${table}_fixture`);
      }
      sql.exec('COMMIT'); sql.close(); sql = null;
      h = await start('server', { dir });
      assert.equal((await h.ok('GET', '/api/ecommerce/shops'))[0].id, f.shop.id);
      const replay = await open(h, f.key, 'POST', '/api/open/v1/sales-orders', source);
      assert.equal(replay.status, 200);
      assert.equal(replay.data.data.saleId, sale.data.data.saleId);
      for (const next of ['taobao', 'jd', 'pdd', 'douyin', 'crmeb', 'shopee', 'lazada', 'tiktok']) {
        await h.ok('POST', '/api/ecommerce/shops', { platform: next, name: '迁移后的店铺', externalShopId: 'new',
          customerId: f.customer.id, warehouseId: f.warehouse.id });
      }
      assert.equal((await h.admin('POST', '/api/ecommerce/shops', { platform, name: '重复',
        externalShopId: f.shop.external_shop_id, customerId: f.customer.id, warehouseId: f.warehouse.id })).status, 409);
      sql = new DatabaseSync(path.join(dir, 'erp.db'));
      assert.ok(sql.prepare("SELECT 1 FROM sqlite_master WHERE name='idx_ec_orders_shop'").get());
    } finally { sql?.close(); await h.close(); }
  });
}
test('统一预占适配接口将其他来源计入读数和出库保护，并排除本来源占用', async () => {
  const h = await start(); let sql;
  try {
    const f = await fixture(h); sql = new DatabaseSync(path.join(h.dir, 'erp.db'));
    const get = (col, id) => { const r = sql.prepare('SELECT data FROM docs WHERE col=? AND id=?').get(col, id); return r ? JSON.parse(r.data) : null; };
    const list = col => sql.prepare('SELECT data FROM docs WHERE col=?').all(col).map(r => JSON.parse(r.data));
    const service = createOpenApi({ db: sql, route() {}, get, list, dataDir: h.dir, tx: fn => { sql.exec('BEGIN IMMEDIATE'); try { const r = fn(); sql.exec('COMMIT'); return r; } catch(e) { sql.exec('ROLLBACK'); throw e; } }, whQty: (p,w) => p.wh[w] || 0 });
    service.registerReservationProvider('projects', { reserved: (p,w,owner) => p === f.product.id && w === f.warehouse.id && owner?.type !== 'project' ? 490 : 0 });
    assert.equal(service.reserved(f.product.id, f.warehouse.id), 490);
    const p = get('products', f.product.id);
    assert.throws(() => service.guardStock({}, p, f.warehouse.id, 11), /预占/);
    service.guardStock({}, p, f.warehouse.id, 10);
    service.guardStock({ reservationOwner: { type: 'project', id: 'future-project' } }, p, f.warehouse.id, 500);
    assert.throws(() => service.registerReservationProvider('projects', { reserved: () => 0 }));
  } finally { sql?.close(); await h.close(); }
});
test('恢复非法预占关联时整笔回滚；旧备份清理开放 API 状态', async () => {
  const h = await start();
  try {
    const f = await fixture(h), saved = await h.ok('GET', '/api/backup');
    const bad = structuredClone(saved);
    bad.data.openApi.open_reservations.push({ id:'bad',source_type:'sale',source_id:'missing',line_id:'L',product_id:f.product.id,warehouse_id:f.warehouse.id,qty:1,remaining:2,status:'active' });
    assert.equal((await h.admin('POST', '/api/restore', bad)).status, 422);
    assert.equal((await open(h, f.key, 'GET', '/api/open/v1/products')).status, 200);
    delete saved.data.openApi; await h.ok('POST', '/api/restore', saved);
    assert.equal((await open(h, f.key, 'GET', '/api/open/v1/products')).status, 401);
    assert.equal((await h.ok('GET', '/api/integrations/apps')).length, 0);
  } finally { await h.close(); }
});
