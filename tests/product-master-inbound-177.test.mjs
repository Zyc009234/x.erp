import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start, root } from './helpers/open-api.mjs';

const HTML = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

test('#177: productMasterOnly mode, 期初入库 type, opening balance separation & void uses 期初冲回', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'], productMasterOnly: true });

  // Product creation rejects initial stock > 0 when productMasterOnly is on
  const blockedProd = await h.admin('POST', '/api/products', { sku: 'RX-01', name: '剪刀', unit: '把', price: 12, cost: 8, stock: 100 });
  assert.equal(blockedProd.status, 400);
  assert.match(blockedProd.data.error, /入库管理|期初入库/);

  // Product import also rejects stock > 0 when productMasterOnly is on
  const blockedImp = await h.admin('POST', '/api/products/import', { rows: [{ sku: 'RX-IMP', name: '扳手', unit: '把', cost: 10, price: 20, stock: 50 }] });
  assert.equal(blockedImp.status, 400);
  assert.match(blockedImp.data.error, /期初入库/);

  // Creating product with stock=0 succeeds
  const p = await h.ok('POST', '/api/products', { sku: 'RX-01', name: '剪刀', unit: '把', price: 12, cost: 8, stock: 0 });
  assert.equal(p.stock, 0);

  // Create second warehouse
  const w2 = await h.ok('POST', '/api/warehouses', { name: '二号库房' });

  // Opening inbound cannot attach a purchase order
  const sup = await h.ok('POST', '/api/suppliers', { name: '五金供应商' });
  const po = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-20', items: [{ productId: p.id, unit: '把', qty: 20, price: 8 }] });
  const badLink = await h.admin('POST', '/api/stockdocs', {
    dir: 'in', type: '期初入库', date: '2026-12-20', wh: w2.id, srcOrderKind: 'purchase', srcOrderId: po.id,
    items: [{ productId: p.id, unit: '把', qty: 20, price: 8 }]
  });
  assert.equal(badLink.status, 400);

  // Create valid 期初入库 to w2
  const doc = await h.ok('POST', '/api/stockdocs', {
    dir: 'in', type: '期初入库', date: '2026-12-20', wh: w2.id, remark: '建账初始化',
    items: [{ productId: p.id, unit: '把', qty: 150, price: 8 }]
  });
  assert.equal(doc.type, '期初入库');
  assert.equal(doc.wh, w2.id);

  // Material summary counts 期初入库 strictly in beginQ/endQ, NOT inQ
  const sum1 = await h.ok('GET', `/api/reports/material-summary?from=2026-12-01&to=2026-12-31&wh=${w2.id}`);
  const row1 = sum1.rows.find(r => r.productId === p.id || r.sku === 'RX-01');
  assert.ok(row1);
  assert.equal(row1.beginQ, 150);
  assert.equal(row1.inQ, 0);
  assert.equal(row1.outQ, 0);
  assert.equal(row1.endQ, 150);

  // Import 期初入库 via importStockDocs
  await h.ok('POST', '/api/stockdocs/import', {
    rows: [{ doc: 'INIT-01', dir: '入库', type: '期初入库', date: '2026-12-21', wh: '二号库房', sku: 'RX-01', qty: 50, price: 8 }]
  });
  const afterImp = await h.ok('GET', '/api/data');
  const impDocs = (afterImp.data?.stockDocs || afterImp.stockDocs).filter(x => x.type === '期初入库' && x.wh === w2.id);
  assert.equal(impDocs.length, 2);

  // Void doc uses 期初冲回 so outQ stays 0
  await h.ok('POST', `/api/stockdocs/${doc.id}/void`, { reason: '录错冲回' });
  const dAfter = await h.ok('GET', '/api/data');
  const logs = (dAfter.data?.stockLogs || dAfter.stockLogs).filter(l => l.ref === doc.no);
  assert.ok(logs.some(l => l.kind === '期初冲回'));
  const sum2 = await h.ok('GET', `/api/reports/material-summary?from=2026-12-01&to=2026-12-31&wh=${w2.id}`);
  const row2 = sum2.rows.find(r => r.productId === p.id || r.sku === 'RX-01');
  assert.equal(row2.beginQ, 50);
  assert.equal(row2.inQ, 0);
  assert.equal(row2.outQ, 0);
  assert.equal(row2.endQ, 50);

  assert.match(HTML, /纯商品数据库模式/);
  assert.match(HTML, /入库管理/);
  assert.match(HTML, /新建期初入库/);

  // 177-17: default DOC_TYPES.in[0] must be 采购入库
  const dMeta = await h.ok('GET', '/api/data');
  assert.equal((dMeta.meta?.docTypes?.in || [])[0], '采购入库');

  // 177-18: multi-price opening stock-in exact valuation across all-wh, single-wh, and after void
  const p2 = await h.ok('POST', '/api/products', { sku: 'RX-MP', name: '多价期初', unit: '件', price: 30, cost: 10, stock: 0 });
  const o1 = await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', date: '2026-12-10', wh: w2.id, items: [{ productId: p2.id, qty: 10, price: 10 }] });
  await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', date: '2026-12-11', wh: w2.id, items: [{ productId: p2.id, qty: 10, price: 20 }] });
  const mpAll = (await h.ok('GET', '/api/reports/material-summary?from=2026-12-01&to=2026-12-31')).rows.find(r => r.productId === p2.id || r.sku === 'RX-MP');
  assert.equal(mpAll.beginQ, 20);
  assert.equal(mpAll.beginA, 300);
  assert.equal(mpAll.endA, 300);
  const mpWh = (await h.ok('GET', `/api/reports/material-summary?from=2026-12-01&to=2026-12-31&wh=${w2.id}`)).rows.find(r => r.productId === p2.id || r.sku === 'RX-MP');
  assert.equal(mpWh.beginA, 300);
  assert.equal(mpWh.endA, 300);
  await h.ok('POST', `/api/stockdocs/${o1.id}/void`, { reason: '作废第一笔' });
  const mpVoid = (await h.ok('GET', `/api/reports/material-summary?from=2026-12-01&to=2026-12-31&wh=${w2.id}`)).rows.find(r => r.productId === p2.id || r.sku === 'RX-MP');
  assert.equal(mpVoid.beginQ, 10);
  assert.equal(mpVoid.beginA, 200);
  assert.equal(mpVoid.endA, 200);

  // 177-19, 177-20, 177-21 UI guards
  assert.match(HTML, /期初结存，不参与采购计划核销/);
  assert.match(HTML, /!isOpeningLog\(l\)/);
  assert.match(HTML, /productMasterOnly[\s\S]{0,120}fields\.splice\(si, 1\)/);
});
