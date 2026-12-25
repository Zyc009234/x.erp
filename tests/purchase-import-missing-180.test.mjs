import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start, root } from './helpers/open-api.mjs';

const HTML = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

test('#180: stockdoc/purchase import preview 3-state, default block, auto-create rules, dedup, rollback & idempotency', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'] });

  const sup = await h.ok('POST', '/api/suppliers', { name: '新货供应商' });
  const cust = await h.ok('POST', '/api/customers', { name: '测试客户' });
  const pOld = await h.ok('POST', '/api/products', { sku: 'EX-01', name: '已有商品', spec: 'A', unit: '个', price: 20, cost: 10, stock: 5 });
  await h.ok('POST', '/api/products', { sku: 'DUP-1', name: '同名商品', spec: '红', unit: '个', price: 10, cost: 5 });
  await h.ok('POST', '/api/products', { sku: 'DUP-2', name: '同名商品', spec: '蓝', unit: '个', price: 10, cost: 5 });
  const pArch = await h.ok('POST', '/api/products', { sku: 'ARC-01', name: '停用商品', unit: '个', price: 10, cost: 5 });
  await h.ok('POST', `/api/catalog/products/${pArch.id}/archive`, { archived: true });

  // 1) Preview classifies matched / missing (deduplicated) / error accurately
  const pv = await h.ok('POST', '/api/stockdocs/import/preview', {
    rows: [
      { _row: 2, doc: 'PO-T1', date: '2026-12-20', dir: '采购', party: sup.name, sku: 'EX-01', name: '已有商品', qty: 3, price: 10 },
      { _row: 3, doc: 'PO-T1', date: '2026-12-20', dir: '采购', party: sup.name, sku: 'NEW-01', name: '新扳手', spec: '12寸', unit: '把', qty: 10, price: 18.5 },
      { _row: 4, doc: 'PO-T1', date: '2026-12-20', dir: '采购', party: sup.name, sku: 'NEW-01', name: '新扳手', spec: '12寸', unit: '把', qty: 5, price: 18.5 },
      { _row: 5, doc: 'SO-BAD', date: '2026-12-20', dir: '销售', party: cust.name, sku: 'NEW-SO', name: '不许建销售货', qty: 1, price: 99 },
      { _row: 6, doc: 'PO-BAD', date: '2026-12-20', dir: '采购', party: sup.name, sku: 'NEW-NONAME', name: '', qty: 1, price: 5 },
      { _row: 7, doc: 'PO-BAD', date: '2026-12-20', dir: '采购', party: sup.name, sku: 'EX-01', name: '错名字', qty: 1, price: 5 },
      { _row: 8, doc: 'PO-BAD', date: '2026-12-20', dir: '采购', party: sup.name, sku: '', name: '同名商品', qty: 1, price: 5 },
      { _row: 9, doc: 'PO-BAD', date: '2026-12-20', dir: '采购', party: sup.name, sku: 'ARC-01', name: '停用商品', qty: 1, price: 5 },
      { _row: 10, doc: 'OUT-BAD', date: '2026-12-20', dir: '出库', party: '车间', sku: 'NEW-OUT', name: '不许建出库货', qty: 1 }
    ]
  });
  assert.equal(pv.summary.matched, 1);
  assert.equal(pv.summary.missing, 2);
  assert.equal(pv.summary.newProductCount, 1); // deduplicated NEW-01
  assert.equal(pv.summary.error, 6);
  assert.equal(pv.canAutoCreate, true);
  assert.equal(pv.missingProducts[0].sku, 'NEW-01');
  assert.equal(pv.missingProducts[0].supplierPrice, 18.5);
  assert.equal(pv.missingProducts[0].cost, 0);
  assert.equal(pv.missingProducts[0].stock, 0);

  // 2) Default autoCreateMissing=false blocks missing product
  const validRows = [
    { _row: 2, doc: 'PO-NEW-1', date: '2026-12-20', dir: '采购', party: sup.name, sku: 'EX-01', name: '已有商品', qty: 2, price: 10 },
    { _row: 3, doc: 'PO-NEW-1', date: '2026-12-20', dir: '采购', party: sup.name, sku: 'NEW-01', name: '新扳手', spec: '12寸', unit: '把', qty: 10, price: 18.5 },
    { _row: 4, doc: 'PO-NEW-1', date: '2026-12-20', dir: '采购', party: sup.name, sku: 'NEW-01', name: '新扳手', spec: '12寸', unit: '把', qty: 5, price: 18.5 }
  ];
  const blockedDef = await h.admin('POST', '/api/stockdocs/import', { rows: validRows });
  assert.equal(blockedDef.status, 400);

  // 3) Unauthorized user (has purchase, lacks prod.edit) gets 403 on autoCreateMissing=true
  const roleRes = await h.ok('POST', '/api/roles', { name: '无建档采购员', perms: ['purchase', 'inv.in', 'prod.view', 'parties'] });
  await h.ok('POST', '/api/users', { username: 'buyer_noprodedit', password: 'Password123!', name: '采购员甲', roleId: roleRes.id });
  const buyerTok = (await h.ok('POST', '/api/login', { username: 'buyer_noprodedit', password: 'Password123!', company: 'default' }, null)).token;
  const pvBuyer = await h.ok('POST', '/api/stockdocs/import/preview', { rows: validRows }, buyerTok);
  assert.equal(pvBuyer.canAutoCreate, false);
  const blockedPerm = await h.admin('POST', '/api/stockdocs/import', { rows: validRows, autoCreateMissing: true }, buyerTok);
  assert.equal(blockedPerm.status, 403);

  // 4) Sales / Outbound never allow autoCreateMissing=true
  const soBad = await h.admin('POST', '/api/stockdocs/import', {
    rows: [{ _row: 2, doc: 'SO-X', date: '2026-12-20', dir: '销售', party: cust.name, sku: 'NO-SO', name: '销售新品', qty: 1, price: 10 }],
    autoCreateMissing: true
  });
  assert.equal(soBad.status, 400);
  const outBad = await h.admin('POST', '/api/stockdocs/import', {
    rows: [{ _row: 2, doc: 'CK-X', date: '2026-12-20', dir: '出库', party: '部门', sku: 'NO-OUT', name: '出库新品', qty: 1 }],
    autoCreateMissing: true
  });
  assert.equal(outBad.status, 400);

  // 5) Atomic transaction rollback: failure on later row creates ZERO orphan products
  const rb = await h.admin('POST', '/api/stockdocs/import', {
    rows: [
      { _row: 2, doc: 'PO-RB', date: '2026-12-20', dir: '采购', party: sup.name, sku: 'ORB-01', name: '不应残留商品', qty: 2, price: 15 },
      { _row: 3, doc: 'PO-RB', date: '2026-12-20', dir: '采购', party: '不存在供应商', sku: 'EX-01', name: '已有商品', qty: 1, price: 10 }
    ],
    autoCreateMissing: true
  });
  assert.equal(rb.status, 400);
  const dRb = await h.ok('GET', '/api/data');
  assert.ok(!(dRb.data?.products || dRb.products).some(p => p.sku === 'ORB-01'), 'rolled-back product must not exist');

  // 6) Commit with autoCreateMissing=true creates exactly 1 product (stock=0, cost=0, supplierPrice=18.5)
  const okImp = await h.ok('POST', '/api/stockdocs/import', { rows: validRows, autoCreateMissing: true });
  assert.equal(okImp.docs, 1);
  assert.equal(okImp.createdProducts.length, 1);
  const dAfter = await h.ok('GET', '/api/data');
  const newP = (dAfter.data?.products || dAfter.products).find(p => p.sku === 'NEW-01');
  assert.ok(newP);
  assert.equal(newP.stock, 0);
  assert.equal(newP.cost, 0);
  assert.equal(newP.supplierPrice, 18.5);
  assert.equal(newP.price, 0);

  // 7) Idempotent re-import reuses original PO and does NOT duplicate product
  const reImp = await h.ok('POST', '/api/stockdocs/import', { rows: validRows, autoCreateMissing: true });
  assert.deepEqual(reImp.numbers, okImp.numbers);
  assert.equal(reImp.createdProducts.length, 0);

  // 8) Inbound stockDoc auto-create works and sets supplierPrice=22, cost=0 on product master (stock increases via inbound doc)
  const inImp = await h.ok('POST', '/api/stockdocs/import', {
    rows: [{ _row: 2, doc: 'RK-NEW-1', date: '2026-12-20', dir: '入库', type: '其他入库', party: sup.name, sku: 'NEW-IN-1', name: '新入库螺丝', unit: '盒', qty: 4, price: 22 }],
    autoCreateMissing: true
  });
  assert.equal(inImp.docs, 1);
  assert.equal(inImp.createdProducts.length, 1);
  const dIn = await h.ok('GET', '/api/data');
  const newInP = (dIn.data?.products || dIn.products).find(p => p.sku === 'NEW-IN-1');
  assert.equal(newInP.supplierPrice, 22);
  assert.equal(newInP.stock, 4); // posted by inbound stockDoc itself

  // Also ensure UI labels exist
  assert.match(HTML, /自动新建这/);
  assert.match(HTML, /导出缺失商品清单/);
  assert.match(HTML, /docAutoCreate/);
  assert.match(HTML, /dmAutoCreate/);
  assert.ok(pOld.id);
});

test('#180: purchase request demand import preview, default block, split dedup, permission check & atomic rollback', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'] });

  const du1 = await h.ok('POST', '/api/demand-units', { name: '一车间', code: 'WS1' });
  const du2 = await h.ok('POST', '/api/demand-units', { name: '二车间', code: 'WS2' });
  await h.ok('POST', '/api/products', { sku: 'PR-EX', name: '现有滤芯', unit: '个', price: 30, cost: 15, supplierPrice: 12 });

  const rows = [
    { _row: 2, sku: 'PR-EX', name: '现有滤芯', unit: '个', qty: 2, price: 12, demandUnitText: '一车间' },
    { _row: 3, sku: 'PR-NEW', name: '新型轴承', spec: '6205', unit: '套', qty: 5, price: 36, demandUnitText: '一车间' },
    { _row: 4, sku: 'PR-NEW', name: '新型轴承', spec: '6205', unit: '套', qty: 3, price: 36, demandUnitText: '二车间' }
  ];

  const pv = await h.ok('POST', '/api/purchase-requests/import/preview', { rows });
  assert.equal(pv.summary.matched, 1);
  assert.equal(pv.summary.missing, 2);
  assert.equal(pv.summary.newProductCount, 1);
  assert.equal(pv.summary.error, 0);
  assert.equal(pv.distinctDemandUnits.length, 2);

  // Default autoCreateMissing=false blocks
  const blocked = await h.admin('POST', '/api/purchase-requests/import', {
    purpose: '测试需求导入', idempotencyKey: 'pr-imp-block-180', rows
  });
  assert.equal(blocked.status, 400);

  // Permission check: role with purchase.request without prod.edit gets 403
  const roleRes = await h.ok('POST', '/api/roles', { name: '无建档请购员', perms: ['purchase.request', 'prod.view'] });
  await h.ok('POST', '/api/users', { username: 'req_noprodedit', password: 'Password123!', name: '请购员', roleId: roleRes.id });
  const reqTok = (await h.ok('POST', '/api/login', { username: 'req_noprodedit', password: 'Password123!', company: 'default' }, null)).token;
  const pvReq = await h.ok('POST', '/api/purchase-requests/import/preview', { rows }, reqTok);
  assert.equal(pvReq.canAutoCreate, false);
  const blockedPerm = await h.admin('POST', '/api/purchase-requests/import', {
    purpose: '测试无权', idempotencyKey: 'pr-imp-perm-180', rows, autoCreateMissing: true
  }, reqTok);
  assert.equal(blockedPerm.status, 403);

  // Rollback check: bad demand unit row prevents creating PR-RB product
  const rb = await h.admin('POST', '/api/purchase-requests/import', {
    purpose: '回滚测试', idempotencyKey: 'pr-imp-rb-180', autoCreateMissing: true,
    rows: [
      { _row: 2, sku: 'PR-RB', name: '回滚商品', unit: '个', qty: 1, price: 10, demandUnitText: '一车间' },
      { _row: 3, sku: 'PR-EX', name: '现有滤芯', unit: '个', qty: 1, price: 12, demandUnitText: '不存在车间' }
    ]
  });
  assert.equal(rb.status, 400);
  const dRb = await h.ok('GET', '/api/data');
  assert.ok(!(dRb.data?.products || dRb.products).some(p => p.sku === 'PR-RB'));

  // Split import across 2 demand units creates 2 PRs and EXACTLY 1 deduplicated product
  const okRes = await h.ok('POST', '/api/purchase-requests/import', {
    purpose: '月度需求导入', idempotencyKey: 'pr-imp-ok-180', splitByUnit: true, autoCreateMissing: true, rows
  });
  assert.equal(okRes.count, 2);
  assert.equal(okRes.createdProducts.length, 1);
  const dOk = await h.ok('GET', '/api/data');
  const pNew = (dOk.data?.products || dOk.products).find(p => p.sku === 'PR-NEW');
  assert.ok(pNew);
  assert.equal(pNew.stock, 0);
  assert.equal(pNew.cost, 0);
  assert.equal(pNew.supplierPrice, 36);
  assert.equal(pNew.price, 0);
  assert.ok(du1.id && du2.id);
});
