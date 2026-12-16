import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

test('#40 grainVehicles persists vehicleType and frontend has search & type filter', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'parties', 'finance', 'agri'] });

  const v = await h.ok('POST', '/api/grain-vehicles', {
    plateNo: '黑A88888', vehicleType: '半挂', driver: '王师傅', phone: '13900001111', tareWeight: 14500,
  });
  assert.equal(v.vehicleType, '半挂');

  const v2 = await h.ok('PUT', `/api/grain-vehicles/${v.id}`, { ...v, vehicleType: '高栏' });
  assert.equal(v2.vehicleType, '高栏');

  assert.match(HTML, /id="gvSearch"/);
  assert.match(HTML, /id="gvTypeFilter"/);
  assert.match(HTML, /id="gvType"/);
});

test('#50 & #42 grainTransports saves origin/destination and 公司支付 records operatingCost without writing back customer freight', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'parties', 'finance', 'agri'], agriApproval: { farm: false, grain: false } });

  const prod = await h.ok('POST', '/api/products', { sku: 'CORN-1', name: '玉米', unit: 'kg', stock: 50000, cost: 2, price: 2.5 });
  const out = await h.ok('POST', '/api/graindocs', {
    dir: 'out', date: '2026-12-10', productId: prod.id, farmerName: '测试客户A', stationName: '中心粮站',
    grossWeight: 35000, tareWeight: 15000, unitPrice: 2.5, priceUnit: '元/kg', freightPayer: '公司支付',
    plateNo: '黑B12345', autoCreateTransport: false,
  });

  const tr = await h.ok('POST', '/api/grain-transports', {
    docKind: 'out', docId: out.id, plateNo: '黑B12345', driver: '李司机',
    origin: '哈尔滨烘干塔', destination: '佳木斯粮站',
    feeMode: '按趟', unitFee: 1800, freightPayer: '公司支付',
  });
  assert.equal(tr.origin, '哈尔滨烘干塔');
  assert.equal(tr.destination, '佳木斯粮站');
  assert.equal(tr.totalFee, 1800);

  await h.ok('POST', `/api/grain-transports/${tr.id}/approve`, {});
  const d1 = (await h.ok('GET', '/api/data')).data;
  const outAfter = d1.grainDocs.find(x => x.id === out.id);
  assert.equal(outAfter.freightFee, 0, '公司支付不应回写到客户运费 freightFee');
  assert.equal(outAfter.companyFreightFee, 1800, '公司支付应记录到 companyFreightFee');

  await h.ok('POST', `/api/grain-transports/${tr.id}/pay`, { amount: 1800 });
  const d2 = (await h.ok('GET', '/api/data')).data;
  const fin = d2.finance.find(f => f.ref === tr.no);
  assert.ok(fin);
  assert.equal(fin.category, '公司运营运费');
  assert.equal(fin.operatingCost, true);
});

test('#38 batch-blend defaults to customer, supports total-mode without forced per-truck split, and coexists independently with station & customer confirmations', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'parties', 'finance', 'agri'], agriApproval: { farm: false, grain: false } });

  const prod = await h.ok('POST', '/api/products', { sku: 'CORN-2', name: '二等玉米', unit: 'kg', stock: 100000, cost: 2, price: 2.6 });
  const out1 = await h.ok('POST', '/api/graindocs', {
    dir: 'out', saleMode: 'mixed', date: '2026-12-10', productId: prod.id, farmerName: '混合客户A', stationName: '一库粮站',
    grossWeight: 35000, tareWeight: 15000, unitPrice: 2.6, priceUnit: '元/kg', freightPayer: '公司垫付',
    plateNo: '黑C11111', autoCreateTransport: false,
  });
  const out2 = await h.ok('POST', '/api/graindocs', {
    dir: 'out', saleMode: 'mixed', date: '2026-12-10', productId: prod.id, farmerName: '混合客户A', stationName: '一库粮站',
    grossWeight: 35000, tareWeight: 15000, unitPrice: 2.6, priceUnit: '元/kg', freightPayer: '公司垫付',
    plateNo: '黑C22222', autoCreateTransport: false,
  });
  const tr1 = await h.ok('POST', '/api/grain-transports', { docKind: 'out', docId: out1.id, plateNo: '黑C11111', feeMode: '按趟', unitFee: 500 });
  const tr2 = await h.ok('POST', '/api/grain-transports', { docKind: 'out', docId: out2.id, plateNo: '黑C22222', feeMode: '按趟', unitFee: 500 });
  await h.ok('POST', `/api/grain-transports/${tr1.id}/approve`, {});
  await h.ok('POST', `/api/grain-transports/${tr2.id}/approve`, {});

  // 1) Batch-blend in default total mode (defaults confirmType to customer, 1 summary doc)
  const blend = await h.ok('POST', '/api/grain-confirmations/batch-blend', {
    outDocIds: [out1.id, out2.id],
    blendTargetName: '掺混客户B',
    blendTotalQty: 5000,
  });
  assert.equal(blend.count, 1);
  assert.equal(blend.blendMode, 'total');
  assert.equal(blend.items[0].confirmType, 'customer');
  assert.equal(blend.items[0].isBatchBlend, true);
  assert.equal(blend.items[0].blendDeductWeight, 5000);

  // 2) Duplicate batch-blend on same doc is blocked
  const dupBlend = await h.admin('POST', '/api/grain-confirmations/batch-blend', {
    outDocIds: [out1.id], blendTargetName: '掺混客户B', blendTotalQty: 1000,
  });
  assert.equal(dupBlend.status, 409);

  // 3) Regular station & customer confirmations can STILL be created independently on out1!
  const stConf = await h.ok('POST', '/api/grain-confirmations', {
    confirmType: 'station', outDocId: out1.id, stationWeight: 19800, stationPrice: 2.6,
  });
  assert.equal(stConf.confirmType, 'station');
  const cuConf = await h.ok('POST', '/api/grain-confirmations', {
    confirmType: 'customer', outDocId: out1.id, stationWeight: 19800, stationPrice: 2.6,
  });
  assert.equal(cuConf.confirmType, 'customer');
});

test('#37 #38 #50 frontend quick-party, download, and origin/destination UI present', () => {
  assert.match(HTML, /id="grQuickParty"/);
  assert.match(HTML, /id="gtOrigin"/);
  assert.match(HTML, /id="gtDest"/);
  assert.match(HTML, /data-gc-dl/);
});
