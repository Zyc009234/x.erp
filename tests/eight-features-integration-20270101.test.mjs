import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER_JS = path.join(ROOT, 'src', 'server.js');
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitHealth(base, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    try {
      const r = await fetch(`${base}/api/ping`);
      if (r.ok) return;
    } catch {}
    await sleep(100);
  }
  throw new Error(`server not ready at ${base}`);
}

async function reqJson(base, token, method, url, body) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(`${base}${url}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const txt = await res.text();
  let data = null;
  try { data = JSON.parse(txt); } catch { data = txt; }
  return { status: res.status, data, headers: res.headers };
}

async function ok(base, token, method, url, body) {
  const r = await reqJson(base, token, method, url, body);
  assert.equal(r.status, 200, `${method} ${url} -> ${r.status} ${JSON.stringify(r.data)}`);
  return r.data;
}

async function startServer(envExtra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-int8-'));
  const port = 19400 + Math.floor(Math.random() * 500);
  const proc = spawn(process.execPath, [SERVER_JS, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    cwd: ROOT,
    env: { ...process.env, TZ: 'Asia/Shanghai', XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '', ...envExtra },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errLog = '';
  proc.stderr.on('data', d => { errLog += d.toString(); });
  const base = `http://127.0.0.1:${port}`;
  const stop = async () => {
    if (proc.exitCode === null) {
      await new Promise(resolve => {
        proc.once('exit', resolve);
        try { proc.kill('SIGTERM'); } catch { resolve(); }
        setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 3000);
      });
    }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  };
  let login;
  try {
    await waitHealth(base);
    login = await ok(base, '', 'POST', '/api/login', { username: 'admin', password: 'admin123' });
    await ok(base, login.token, 'PUT', '/api/settings', {
      modules: ['dashboard', 'inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'],
    });
  } catch (e) {
    await stop();
    throw new Error(`${e.message}\n${errLog}`);
  }
  return { base, dir, token: login.token, stop };
}

test('I1: Formal ledger defaults OFF, exposes demoLedger + categoryLimits + all vendor assets', async () => {
  const s = await startServer();
  try {
    const head = await ok(s.base, s.token, 'GET', '/api/data');
    assert.equal(head.meta.demoLedger.isDemo, false);
    assert.ok(head.meta.categoryLimits && head.meta.categoryLimits.maxTotal >= 10000, 'categoryLimits >= 10000 must be exposed');
    assert.equal(!!head.settings.inboundParcelConfig?.enabled, false, 'inboundParcelConfig.enabled must default OFF');
    assert.equal(!!head.settings.inboundParcelConfig?.supplierShipmentEnabled, false, 'supplierShipmentEnabled must default OFF');
    assert.equal(!!head.settings.categorySkuRules?.enabled, false, 'categorySkuRules must default OFF');

    for (const asset of ['/vendor/contract-vars.js', '/vendor/pdf.min.js', '/vendor/pdf.worker.min.js']) {
      const res = await fetch(`${s.base}${asset}`);
      assert.equal(res.status, 200, `vendor asset ${asset} must return 200`);
    }
    const cmapDir = path.join(ROOT, 'src', 'vendor', 'pdf-cmaps');
    const cmaps = fs.readdirSync(cmapDir).filter(f => f.endsWith('.bcmap'));
    assert.ok(cmaps.length > 0, 'pdf-cmaps must contain .bcmap files');
    const cmRes = await fetch(`${s.base}/vendor/pdf-cmaps/${encodeURIComponent(cmaps[0])}`);
    assert.equal(cmRes.status, 200, `pdf-cmap ${cmaps[0]} must return 200`);
  } finally {
    await s.stop();
  }
});

test('I2: Low-stock draft (sourceDraftId) + Supplier Shipment (supplierShipmentId) + attribution + voiding', async () => {
  const s = await startServer();
  try {
    // Enable parcel & supplier shipment settings
    await ok(s.base, s.token, 'PUT', '/api/inbound-parcels/config', {
      enabled: true,
      supplierShipmentEnabled: true,
      trackingQuery: { provider: 'manual', autoQueryEnabled: false },
    });
    const st1 = await ok(s.base, s.token, 'POST', '/api/inbound-parcels/stations', { name: '测试终点站', address: '合成仓库1号', kind: '终点' });
    const rt1 = await ok(s.base, s.token, 'POST', '/api/inbound-parcels/routes', { name: '直达路线', stationIds: [st1.id] });
    const p1 = await ok(s.base, s.token, 'POST', '/api/products', { sku: 'INT-LS-01', name: '联合测试零件', unit: '个', cost: 10, price: 20, safety: 50 });
    const sup = await ok(s.base, s.token, 'POST', '/api/suppliers', { name: '联合测试供应商' });

    const po = await ok(s.base, s.token, 'POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-20', wh: 'w1',
      items: [{ productId: p1.id, qty: 100, price: 10 }],
    });
    await ok(s.base, s.token, 'POST', `/api/orders/purchase/${po.id}/approve`, { ok: true });

    // Ship S1(40) and S2(30), both confirmed at final station
    const s1 = await ok(s.base, s.token, 'POST', '/api/supplier-shipments', {
      purchaseOrderId: po.id, shipDate: '2026-12-21',
      items: [{ poLineIndex: 0, shippedQty: 40 }],
      packages: [{ trackingNo: 'INT-S1', carrier: '测试快运', pieces: 1, routeId: rt1.id }],
    });
    const s2 = await ok(s.base, s.token, 'POST', '/api/supplier-shipments', {
      purchaseOrderId: po.id, shipDate: '2026-12-22',
      items: [{ poLineIndex: 0, shippedQty: 30 }],
      packages: [{ trackingNo: 'INT-S2', carrier: '测试快运', pieces: 1, routeId: rt1.id }],
    });
    for (const sh of [s1, s2]) {
      const pid = sh.parcelIds[0];
      await ok(s.base, s.token, 'POST', `/api/inbound-parcels/${pid}/confirm`, {
        stepIndex: 0, receiver: '收货员', pieces: 1, entryMode: 'self',
      });
    }

    // 1. Unattributed receipt 30 -> pendingReview / ambiguous
    const unattrDoc = await ok(s.base, s.token, 'POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-23', wh: 'w1',
      srcOrderId: po.id, srcOrderKind: 'purchase',
      items: [{ productId: p1.id, sourceLineId: po.items[0].lineId, qty: 30, cost: 10 }],
    });

    // 2. Create low-stock orderDraft & post inbound 40 carrying BOTH sourceDraftId + supplierShipmentId=s1.id
    const draft = await ok(s.base, s.token, 'POST', '/api/order-drafts', {
      kind: 'inv.in',
      title: '预警批量入库草稿',
      payload: {
        dir: 'in', type: '采购入库', wh: 'w1', srcOrderId: po.id, srcOrderKind: 'purchase',
        items: [{ productId: p1.id, qty: 40, cost: 10 }],
      },
    });
    const attrDoc = await ok(s.base, s.token, 'POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-24', wh: 'w1',
      srcOrderId: po.id, srcOrderKind: 'purchase',
      sourceDraftId: draft.id,
      supplierShipmentId: s1.id,
      items: [{ productId: p1.id, sourceLineId: po.items[0].lineId, qty: 40, cost: 10 }],
    });
    assert.equal(attrDoc.sourceDraftId, draft.id);
    assert.equal(attrDoc.supplierShipmentId, s1.id);

    // Verify draft was atomically removed
    const draftsAfter = await ok(s.base, s.token, 'GET', '/api/order-drafts');
    assert.equal(draftsAfter.some(d => d.id === draft.id), false, 'source draft must be deleted on stockdoc creation');

    // Verify two-pass attribution: S1=40 fully attributed, unshipped=30, pending=30 (no false split!)
    const pipe1 = await ok(s.base, s.token, 'GET', `/api/inventory/supply-pipeline?productId=${p1.id}`);
    const row1 = pipe1.byProductId[p1.id];
    assert.equal(row1.stock, 70);
    assert.equal(row1.orderedUnshippedQty, 30);
    assert.equal(row1.cumulativePendingQty, 30);

    // 3. Reconcile the ambiguous 30 receipt explicitly to S2
    await ok(s.base, s.token, 'POST', '/api/supplier-shipments/reconcile-attribution', {
      docId: unattrDoc.id,
      mode: 'shipment',
      supplierShipmentId: s2.id,
      note: '核对运单INT-S2实收30',
    });
    const pipe2 = await ok(s.base, s.token, 'GET', `/api/inventory/supply-pipeline?productId=${p1.id}`);
    const row2 = pipe2.byProductId[p1.id];
    assert.equal(row2.stock, 70);
    assert.equal(row2.orderedUnshippedQty, 30);
    assert.equal(row2.arrivedPendingStockInQty, 0);

    // 4. Void S1 receipt -> stock drops to 30 and S1 returns to arrivedPendingQty=40
    await ok(s.base, s.token, 'POST', `/api/stockdocs/${attrDoc.id}/void`, { reason: '集成测试作废回退' });
    const pipe3 = await ok(s.base, s.token, 'GET', `/api/inventory/supply-pipeline?productId=${p1.id}`);
    const row3 = pipe3.byProductId[p1.id];
    assert.equal(row3.stock, 30);
    assert.equal(row3.arrivedPendingStockInQty, 40);
    assert.equal(row3.orderedUnshippedQty, 30);
  } finally {
    await s.stop();
  }
});

test('I3: Category capacity >1000 + multi-batch distinct-cost import + backup/restore round-trip', async () => {
  const s = await startServer();
  try {
    // 1. Seed 1005 categories via PUT /api/categories
    const cats = [];
    for (let i = 1; i <= 1005; i++) cats.push(`批量分类${String(i).padStart(4, '0')}`);
    const savedCats = await ok(s.base, s.token, 'PUT', '/api/categories', { list: cats });
    assert.ok((savedCats.categories || savedCats.list || []).length >= 1005, `should accept 1005 categories, got ${JSON.stringify(Object.keys(savedCats || {}))}`);

    // 2. Import same SKU across 2 distinct-cost batches in batch mode
    const batchRows = [
      { sku: 'INT-BC-01', name: '批次联合商品', spec: 'S1', category: '批量分类0001', unit: '个', batchNo: 'B-A', origInDate: '2026-12-01', bookDate: '2026-12-01', cost: 100, stock: 5, wh: 'w1' },
      { sku: 'INT-BC-01', name: '批次联合商品', spec: 'S1', category: '批量分类0001', unit: '个', batchNo: 'B-B', origInDate: '2026-12-05', bookDate: '2026-12-05', cost: 120, stock: 3, wh: 'w1' },
    ];
    const prev = await ok(s.base, s.token, 'POST', '/api/products/import/preview', {
      rows: batchRows, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block',
    });
    assert.equal(prev.canConfirm, true, `batch preview should confirm: ${JSON.stringify(prev.summary || prev)}`);
    await ok(s.base, s.token, 'POST', '/api/products/import', {
      rows: batchRows, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block',
    });
    const dAfter = await ok(s.base, s.token, 'GET', '/api/data');
    const prod = dAfter.data.products.find(p => p.sku === 'INT-BC-01');
    assert.ok(prod && prod.stock === 8);
    const prodBatches = dAfter.data.batches.filter(b => b.productId === prod.id);
    assert.equal(prodBatches.length, 2);
    assert.deepEqual(prodBatches.map(b => b.unitCost).sort((a, b) => a - b), [100, 120]);

    // 3. Multi-currency opening balance + partial write-off
    const custCny = await ok(s.base, s.token, 'POST', '/api/customers', { name: '人民币客户', openingBalance: 1000, openingCurrency: 'CNY' });
    const custUsd = await ok(s.base, s.token, 'POST', '/api/customers', { name: '美元客户', openingBalance: 500, openingCurrency: 'USD' });
    await ok(s.base, s.token, 'POST', '/api/party-payments', {
      partyType: 'customer', partyId: custCny.id, amount: 400, currency: 'CNY',
      date: '2026-12-10', method: '银行转账',
      targetType: 'opening',
    });

    // 4. Contract variable library + same-customer orderAddress === contactAddress 409 stale check
    const cAddr = await ok(s.base, s.token, 'POST', '/api/customers', {
      name: '地址核对客户', address: '相同地址100号', regAddress: '注册总部88号', taxId: '91000000ADDR001',
    });
    const so1 = await ok(s.base, s.token, 'POST', '/api/orders/sales', {
      partyId: cAddr.id, date: '2026-12-11', wh: 'w1', address: '相同地址100号',
      items: [{ productId: prod.id, qty: 1, price: 200 }],
    });
    const so2 = await ok(s.base, s.token, 'POST', '/api/orders/sales', {
      partyId: cAddr.id, date: '2026-12-12', wh: 'w1', address: '新仓交货地址200号',
      items: [{ productId: prod.id, qty: 1, price: 200 }],
    });
    const ct = await ok(s.base, s.token, 'POST', '/api/contracts', {
      title: '地址核对合同', kind: '销售合同', status: '草稿', orderKind: 'sales', orderId: so1.id, orderNo: so1.no,
      partyType: 'customer', partyId: cAddr.id, partyName: cAddr.name, amount: 200, date: '2026-12-11',
      contentFormat: 'text', content: '交货地址：相同地址100号\n含税总金额：{{amountUpper}}',
    });
    const staleRes = await reqJson(s.base, s.token, 'PUT', `/api/contracts/${ct.id}`, {
      title: ct.title, kind: ct.kind, status: '草稿', orderKind: 'sales', orderId: so2.id, orderNo: so2.no,
      partyType: 'customer', partyId: cAddr.id, partyName: cAddr.name, amount: 200, date: '2026-12-12',
      contentFormat: 'text', content: ct.content,
    });
    assert.equal(staleRes.status, 409, `expected 409 stale orderAddress warning, got ${staleRes.status} ${JSON.stringify(staleRes.data)}`);

    // 5. Full backup & restore round-trip preserving all new collections
    const bk = await ok(s.base, s.token, 'GET', '/api/backup');
    assert.ok(Array.isArray(bk.data.batches) && bk.data.batches.length >= 2);
    assert.ok(Array.isArray(bk.data.partyPayments) && bk.data.partyPayments.length >= 1);
    assert.ok(Array.isArray(bk.data.contracts) && bk.data.contracts.length >= 1);
    await ok(s.base, s.token, 'POST', '/api/restore', bk);
    const afterRestore = await ok(s.base, s.token, 'GET', '/api/data');
    assert.equal(afterRestore.data.customers.find(c => c.id === custUsd.id)?.openingCurrency, 'USD');
    assert.equal(afterRestore.data.customers.find(c => c.id === custUsd.id)?.openingBalance, 500);
    assert.equal(afterRestore.data.products.find(p => p.sku === 'INT-BC-01')?.stock, 8);

    // 6. Legacy backup (strip new optional collections) restores cleanly without crashing
    const legacyBk = structuredClone(bk);
    delete legacyBk.data.parcelStations;
    delete legacyBk.data.parcelRoutes;
    delete legacyBk.data.inboundParcels;
    delete legacyBk.data.parcelConsolidations;
    delete legacyBk.data.supplierShipments;
    delete legacyBk.settings.inboundParcelConfig;
    await ok(s.base, s.token, 'POST', '/api/restore', legacyBk);
    const afterLegacy = await ok(s.base, s.token, 'GET', '/api/data');
    assert.equal(afterLegacy.data.products.find(p => p.sku === 'INT-BC-01')?.stock, 8);
  } finally {
    await s.stop();
  }
});
