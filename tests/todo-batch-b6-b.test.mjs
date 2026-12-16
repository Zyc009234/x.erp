import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { start } from './helpers/open-api.mjs';

test('#56 batch eorder with carrier credentials + thermal batch label HTML printing', async t => {
  let seq = 1000;
  const seenReqs = [];
  const kdn = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const form = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
      const data = JSON.parse(form.get('RequestData') || '{}');
      seenReqs.push(data);
      seq++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        Success: true,
        Order: { LogisticCode: 'ZTO' + seq },
        PrintTemplate: `<div class="lbl">WAYBILL ZTO${seq} ${data.Receiver?.Name || ''}</div>`,
      }));
    });
  });
  await new Promise(r => kdn.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => kdn.close(r)));

  const h = await start('server', { env: { XERP_KDN_BASE: `http://127.0.0.1:${kdn.address().port}` } });
  t.after(() => h.close());

  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'parties', 'shipping', 'finance'] });
  await h.ok('PUT', '/api/settings/kdn', {
    ebid: '123456', key: 'secret-key',
    sender: { name: '发件人', mobile: '13800000001', province: '浙江省', city: '杭州市', area: '西湖区', address: '文三路100号' },
  });

  const carrier = await h.ok('POST', '/api/carriers', {
    name: '中通月结', code: 'ZTO', enabled: true, step: 1,
    zones: [{ name: '全国', provinces: [], bands: [{ upTo: 1, fee: 8 }], extra: 0, min: 0 }],
    eo: { customerName: 'ZTO_CUST', customerPwd: 'ZTO_PWD', monthCode: 'M9988', sendSite: '杭州西湖网点', templateSize: '130' },
  });

  const prod = await h.ok('POST', '/api/products', { sku: 'EO-1', name: '面单测试商品', unit: '个', stock: 50, cost: 5, price: 20, weight: 0.5 });
  const c1 = await h.ok('POST', '/api/customers', { name: '收件甲', contact: '甲', phone: '13900001111', address: '江苏省南京市鼓楼区中山路1号' });
  const c2 = await h.ok('POST', '/api/customers', { name: '收件乙', contact: '乙', phone: '13900002222', address: '上海市浦东新区世纪大道88号' });
  const cBad = await h.ok('POST', '/api/customers', { name: '缺地址丙', contact: '丙', phone: '13900003333', address: '不完整地址' });

  const s1 = await h.ok('POST', '/api/orders/sales', { partyId: c1.id, date: '2026-12-10', address: c1.address, items: [{ productId: prod.id, unit: '个', qty: 1, price: 20 }] });
  const s2 = await h.ok('POST', '/api/orders/sales', { partyId: c2.id, date: '2026-12-10', address: c2.address, items: [{ productId: prod.id, unit: '个', qty: 2, price: 20 }] });
  const sBad = await h.ok('POST', '/api/orders/sales', { partyId: cBad.id, date: '2026-12-10', address: cBad.address, items: [{ productId: prod.id, unit: '个', qty: 1, price: 20 }] });

  const batch = await h.ok('POST', '/api/ship/eorder/batch', {
    carrierId: carrier.id, srcType: 'sales', srcIds: [s1.id, s2.id, sBad.id], weight: 1, templateSize: '180', remark: '轻拿轻放',
  });
  assert.equal(batch.okCount, 2, JSON.stringify(batch));
  assert.equal(batch.failCount, 1);
  assert.equal(batch.shipmentIds.length, 2);
  assert.equal(seenReqs[0].CustomerName, 'ZTO_CUST');
  assert.equal(seenReqs[0].MonthCode, 'M9988');
  assert.equal(seenReqs[0].SendSite, '杭州西湖网点');
  assert.equal(seenReqs[0].TemplateSize, '180');

  const printed = await h.ok('POST', '/api/ship/labels/batch', { ids: batch.shipmentIds, paper: '100x180' });
  assert.equal(printed.count, 2);
  assert.match(printed.html, /size:100mm 180mm/);
  assert.match(printed.html, /ZTO1001/);
  assert.match(printed.html, /ZTO1002/);
  assert.match(printed.html, /page-break-after:always/);
});
