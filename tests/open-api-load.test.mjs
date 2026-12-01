import { test } from 'node:test';
import assert from 'node:assert/strict';
import { start, fixture, open } from './helpers/open-api.mjs';

test('本机持续 10 单/秒，接收 P95 < 1 秒，建单预占 P95 < 5 秒', async t => {
  const h = await start();
  try {
    const f = await fixture(h, {}, 'crmeb'), receipt = [], complete = [], timings = new Map();
    const started = performance.now(); let sent = false;
    const monitor = (async () => {
      while (!sent || timings.size) {
        const events = await h.ok('GET', '/api/integrations/events');
        for (const e of events) if (e.status === 'succeeded' && timings.has(e.id)) { complete.push(performance.now() - timings.get(e.id)); timings.delete(e.id); }
        if (performance.now() - started > 20000) assert.fail('负载测试未按时完成');
        await new Promise(r => setTimeout(r, 50));
      }
    })();
    for (let i = 0; i < 100; i++) {
      const delay = started + i * 100 - performance.now(); if (delay > 0) await new Promise(r => setTimeout(r, delay));
      const begin = performance.now();
      const r = await open(h, f.key, 'POST', '/api/open/v1/integrations/crmeb/events', {
        eventId: 'load-' + i, type: 'order.paid', shopId: f.shop.id, sourceVersion: 1,
        order: { externalOrderId: 'load-' + i, currency: 'CNY', paidAt: '2026-11-30T10:00:00Z', receiver: { name:'测试',phone:'13800000000',address:'测试地址' },
          items: [{ lineId:'L',merchantSku:f.product.sku,qty:1,unitPriceCents:100 }],paidAmountCents:100 }
      });
      assert.equal(r.status, 202, JSON.stringify(r)); receipt.push(performance.now() - begin); timings.set(r.data.data.id, begin);
    }
    sent = true; await monitor;
    const p95 = a => [...a].sort((x,y) => x-y)[Math.ceil(a.length * .95) - 1];
    assert.equal(complete.length, 100); assert.ok(p95(receipt) < 1000); assert.ok(p95(complete) < 5000);
    const orders = (await open(h, f.key, 'GET', '/api/open/v1/sales-orders?limit=100')).data.data.items;
    assert.equal(orders.length, 100);
    const inv = (await open(h, f.key, 'GET', `/api/open/v1/inventory?warehouseId=${f.warehouse.id}&productId=${f.product.id}`)).data.data.items[0];
    assert.equal(inv.reserved, 100); assert.equal(inv.onHand, 500);
    t.diagnostic(JSON.stringify({ orders:100, ratePerSecond:10, receiptP95Ms:+p95(receipt).toFixed(2), completionP95Ms:+p95(complete).toFixed(2) }));
  } finally { await h.close(); }
});
