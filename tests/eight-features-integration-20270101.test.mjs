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

async function startPortalDemo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-int8p-'));
  const port = 19500 + Math.floor(Math.random() * 200);
  const basePort = 19720 + Math.floor(Math.random() * 200);
  const pwdFile = path.join(dir, 'init-pass.txt');
  fs.writeFileSync(pwdFile, 'DemoPass123!');
  const proc = spawn(process.execPath, [
    path.join(ROOT, 'src', 'portal.js'),
    '--data', dir, '--port', String(port), '--base-port', String(basePort), '--host', '127.0.0.1',
    '--admin-password-file', pwdFile,
  ], {
    cwd: ROOT,
    env: { ...process.env, TZ: 'Asia/Shanghai', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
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
  let token;
  try {
    await waitHealth(base);
    const login = await ok(base, '', 'POST', '/api/portal/login', { username: 'admin', password: 'DemoPass123!' });
    token = login.token;
    await ok(base, token, 'POST', '/api/portal/switch', { company: 'demo' });
  } catch (e) {
    await stop();
    throw new Error(`${e.message}\n${errLog}`);
  }
  return { base, dir, token, stop };
}

test('I4 (Dot P1 #1): Batch import × Category capacity 1005->1006, 9999->10000, 10000->10001 reject, historical 10003 reuse OK / create reject', async () => {
  const s = await startServer();
  try {
    // 1. Seed 1005 categories
    const cats1005 = Array.from({ length: 1005 }, (_, i) => `扩容类${String(i + 1).padStart(5, '0')}`);
    await ok(s.base, s.token, 'PUT', '/api/categories', { list: cats1005 });

    // Batch import creating 1006th category across 2 distinct-cost batches
    const rows1006 = [
      { sku: 'CAP-1006', name: '容量测试件', spec: 'A', category: '扩容类01006', unit: '个', batchNo: 'B1', origInDate: '2026-12-01', bookDate: '2026-12-01', cost: 10, stock: 2, wh: 'w1' },
      { sku: 'CAP-1006', name: '容量测试件', spec: 'A', category: '扩容类01006', unit: '个', batchNo: 'B2', origInDate: '2026-12-02', bookDate: '2026-12-02', cost: 12, stock: 3, wh: 'w1' },
    ];
    const p1006 = await ok(s.base, s.token, 'POST', '/api/products/import/preview', {
      rows: rows1006, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block',
    });
    assert.equal(p1006.canConfirm, true, `1005->1006 must allow confirm, got ${JSON.stringify({ categoryLimitError: p1006.categoryLimitError, summary: p1006.summary })}`);
    assert.equal(p1006.categoryLimitError, '');
    await ok(s.base, s.token, 'POST', '/api/products/import', {
      rows: rows1006, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block',
    });

    // 2. Seed up to 9999 -> batch import 10000th succeeds
    const cats9999 = Array.from({ length: 9999 }, (_, i) => `满额类${String(i + 1).padStart(5, '0')}`);
    await ok(s.base, s.token, 'PUT', '/api/categories', { list: cats9999 });
    const rows10000 = [
      { sku: 'CAP-10000', name: '满额测试件', spec: 'A', category: '满额类10000', unit: '个', batchNo: 'B1', origInDate: '2026-12-03', bookDate: '2026-12-03', cost: 20, stock: 1, wh: 'w1' },
    ];
    const p10000 = await ok(s.base, s.token, 'POST', '/api/products/import/preview', {
      rows: rows10000, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block',
    });
    assert.equal(p10000.canConfirm, true, '9999->10000 must succeed');
    await ok(s.base, s.token, 'POST', '/api/products/import', {
      rows: rows10000, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block',
    });

    // 3. 10000 -> 10001 MUST reject on both preview & commit
    const rows10001 = [
      { sku: 'CAP-10001', name: '超限测试件', spec: 'A', category: '满额类10001', unit: '个', batchNo: 'B1', origInDate: '2026-12-04', bookDate: '2026-12-04', cost: 20, stock: 1, wh: 'w1' },
    ];
    const p10001 = await ok(s.base, s.token, 'POST', '/api/products/import/preview', {
      rows: rows10001, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block',
    });
    assert.equal(p10001.canConfirm, false, '10000->10001 preview must block');
    assert.match(p10001.categoryLimitError, /10001.*10000/);
    const c10001 = await reqJson(s.base, s.token, 'POST', '/api/products/import', {
      rows: rows10001, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block',
    });
    assert.equal(c10001.status, 400);

    // 4. Historical over-cap (10003 via backup restore): reusing existing category succeeds, creating 10004 blocked
    const bk = await ok(s.base, s.token, 'GET', '/api/backup');
    bk.settings.categories = Array.from({ length: 10003 }, (_, i) => `历史类${String(i + 1).padStart(5, '0')}`);
    await ok(s.base, s.token, 'POST', '/api/restore', bk);
    const reuseRows = [
      { sku: 'CAP-HIST-OK', name: '历史复用件', spec: 'A', category: '历史类00001', unit: '个', batchNo: 'BH1', origInDate: '2026-12-05', bookDate: '2026-12-05', cost: 15, stock: 2, wh: 'w1' },
    ];
    const pReuse = await ok(s.base, s.token, 'POST', '/api/products/import/preview', {
      rows: reuseRows, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block',
    });
    assert.equal(pReuse.canConfirm, true, 'historical 10003 reusing existing category must succeed');
    await ok(s.base, s.token, 'POST', '/api/products/import', {
      rows: reuseRows, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block',
    });
    const newOnHist = [
      { sku: 'CAP-HIST-BAD', name: '历史超限件', spec: 'A', category: '历史类10004', unit: '个', batchNo: 'BH2', origInDate: '2026-12-05', bookDate: '2026-12-05', cost: 15, stock: 1, wh: 'w1' },
    ];
    const pHistBad = await ok(s.base, s.token, 'POST', '/api/products/import/preview', {
      rows: newOnHist, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block',
    });
    assert.equal(pHistBad.canConfirm, false, 'historical 10003 creating 10004 must block');
  } finally {
    await s.stop();
  }
});

test('I5 (Dot P1 #2): Demo opening AR/AP continuation GL closed loop, zero warnings/errors, zero bogus 6001/6602, idempotent', async () => {
  const p = await startPortalDemo();
  try {
    const books = await ok(p.base, p.token, 'GET', '/api/accounting/books');
    assert.equal(books.length, 1);
    const bookId = books[0].id;
    const rep0 = await ok(p.base, p.token, 'GET', `/api/accounting/books/${bookId}/report`);
    const stmts0 = await ok(p.base, p.token, 'GET', `/api/accounting/books/${bookId}/statements`);
    const invOv0 = await ok(p.base, p.token, 'GET', '/api/reports/inventory-overview');
    const balOf = (rep, code) => rep.rows.find(r => r.subjectCode === code)?.balanceCents || 0;
    assert.equal(invOv0.kpis?.endingStock?.endingValue, 20719, 'inventory-overview endingValue must equal 20719');
    assert.equal(stmts0.balance.balanced, true, 'initial demo balance sheet must balance');
    assert.equal(rep0.trialBalanceCents, 0);
    assert.equal(rep0.errors, 0);
    assert.equal(balOf(rep0, '1405'), 2071900, 'GL 1405 must equal inventory-overview endingValue 20719');
    assert.equal(balOf(rep0, '1122'), 287600, 'GL 1122 must equal accrual-basis AR 2876 (grain2/rep2 cash-basis on receipt)');
    assert.equal(balOf(rep0, '1601'), 3600000, 'GL 1601 fixed asset origValue must equal 36000');
    assert.equal(balOf(rep0, '1602'), -300000, 'GL 1602 accumDep must equal -3000 (net 33000)');
    assert.equal(balOf(rep0, '2202'), -430000, 'GL 2202 must equal confirmed AP -4300');
    assert.equal(balOf(rep0, '1221'), 200000, 'GL 1221 must equal advance 2000');
    assert.equal(balOf(rep0, '1002'), 14816000);
    assert.equal(balOf(rep0, '1001'), 1235000);
    assert.equal(balOf(rep0, '2203'), 0);
    assert.equal(balOf(rep0, '1123'), 0);
    assert.equal(balOf(rep0, '2241'), 0);
    assert.equal(rep0.rows.find(r => r.subjectCode === '6001')?.creditCents || 0, 38000, 'initial 6001 = demo_rep_1 only');
    const revBefore = rep0.rows.find(r => r.subjectCode === '6001')?.creditCents || 0;
    const expBefore = rep0.rows.find(r => r.subjectCode === '6602')?.debitCents || 0;

    // Initial generate must be a clean no-op (zero drafts/errors)
    const gen0 = await ok(p.base, p.token, 'POST', `/api/accounting/books/${bookId}/generate`, { idempotencyKey: 'int8-gen-0' });
    assert.equal(gen0.created, 0);
    assert.deepEqual(gen0.errors, []);

    // Continue FULL normal operations across ALL modules:
    //   1) +10 demo_p1 @ 60 (600)
    //   2) settle demo_so_2 (1076) & demo_po_2 (700)
    //   3) grain purchase settlement demo_grain_1 (2400 -> clears 2202)
    //   4) opening AR (1800) & AP (1200) write-off continuation
    //   5) cash-basis grain sale receipt demo_grain_2 (560 -> 6001) & repair receipt demo_rep_2 (180 -> 6001)
    //   6) current-month fixed-asset depreciation (570 -> Dr 6602 / Cr 1602, duplicate rejected!)
    const dToday = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
    const curMonth = dToday.slice(0, 7);
    await ok(p.base, p.token, 'POST', '/api/stockdocs', {
      dir: 'in', type: '期初入库', date: dToday, wh: 'w1',
      items: [{ productId: 'demo_p1', qty: 10, cost: 60 }],
    });
    await ok(p.base, p.token, 'POST', '/api/party-payments', {
      partyType: 'customer', partyId: 'demo_c2', orderId: 'demo_so_2', amount: 1076,
      date: dToday, account: 'demo_acct_bank', method: '银行转账', note: '结清demo_so_2尾款',
    });
    await ok(p.base, p.token, 'POST', '/api/party-payments', {
      partyType: 'supplier', partyId: 'demo_s2', orderId: 'demo_po_2', amount: 700,
      date: dToday, account: 'demo_acct_bank', method: '银行转账', note: '结清demo_po_2尾款',
    });
    await ok(p.base, p.token, 'POST', '/api/grain-settlements/demo_gset_1/approve', {});
    await ok(p.base, p.token, 'POST', '/api/grain-settlements/demo_gset_1/pay', {
      amount: 2400, date: dToday, account: 'demo_acct_bank', idempotencyKey: 'int8-gset1-pay',
    });
    const arRes = await ok(p.base, p.token, 'POST', '/api/party-payments', {
      partyType: 'customer', partyId: 'demo_c2', targetType: 'opening', amount: 1800,
      date: dToday, account: 'demo_acct_bank', method: '银行转账', note: '结清剩余期初应收',
    });
    assert.deepEqual(arRes.glWarnings, [], 'opening AR continuation must produce zero glWarnings');
    assert.equal(arRes.openingRemaining, 0);

    const apRes = await ok(p.base, p.token, 'POST', '/api/party-payments', {
      partyType: 'supplier', partyId: 'demo_s2', targetType: 'opening', amount: 1200,
      date: dToday, account: 'demo_acct_bank', method: '银行转账', note: '结清剩余期初应付',
    });
    assert.deepEqual(apRes.glWarnings, [], 'opening AP continuation must produce zero glWarnings');
    assert.equal(apRes.openingRemaining, 0);

    await ok(p.base, p.token, 'POST', '/api/graindocs/demo_grain_2/pay', {
      amount: 560, date: dToday, account: 'demo_acct_bank',
    });
    await ok(p.base, p.token, 'POST', '/api/repairs/demo_rep_2/pay', {
      amount: 180, date: dToday, account: 'demo_acct_bank',
    });
    const depRes = await ok(p.base, p.token, 'POST', '/api/fixed-assets/depreciate', { month: curMonth });
    assert.equal(depRes.totalDep, 570, 'CNC monthly depreciation must equal 36000*(1-0.05)/60 = 570');
    const depDup = await reqJson(p.base, p.token, 'POST', '/api/fixed-assets/depreciate', { month: curMonth });
    assert.equal(depDup.status, 400, 'duplicate depreciation in same month must be rejected');

    // Run GL generate & verify zero errors, zero duplicate 6001, exact reconciled ending balances
    const gen1 = await ok(p.base, p.token, 'POST', `/api/accounting/books/${bookId}/generate`, { idempotencyKey: 'int8-gen-1' });
    assert.deepEqual(gen1.errors, [], `GL generate errors must be empty: ${JSON.stringify(gen1.errors)}`);
    assert.ok(gen1.created >= 9, `expected vouchers for all new events, got ${gen1.created}`);

    const vs1 = await ok(p.base, p.token, 'GET', `/api/accounting/books/${bookId}/vouchers`);
    const draftVs = vs1.filter(v => ['draft', 'approved'].includes(v.status));
    assert.equal(draftVs.length, gen1.created);
    for (const v of draftVs) {
      let cur = v;
      if (cur.status === 'draft') {
        cur = await ok(p.base, p.token, 'POST', `/api/accounting/vouchers/${cur.id}/actions/approve`, { version: cur.version, idempotencyKey: `int8-app-${cur.id}` });
      }
      await ok(p.base, p.token, 'POST', `/api/accounting/vouchers/${cur.id}/actions/post`, { version: cur.version, idempotencyKey: `int8-post-${cur.id}` });
    }
    const rep2 = await ok(p.base, p.token, 'GET', `/api/accounting/books/${bookId}/report`);
    const stmts2 = await ok(p.base, p.token, 'GET', `/api/accounting/books/${bookId}/statements`);
    const invOv2 = await ok(p.base, p.token, 'GET', '/api/reports/inventory-overview');
    const afterData = await ok(p.base, p.token, 'GET', '/api/data');
    const faAfter = afterData.data.fixedAssets.find(a => a.id === 'demo_fa_1');
    assert.equal(invOv2.kpis?.endingStock?.endingValue, 21319);
    assert.equal(balOf(rep2, '1405'), 2131900, 'GL 1405 must track new inbound +600');
    assert.equal(balOf(rep2, '1122'), 0, 'GL 1122 MUST clear to exact 0.00 (no residual 740!)');
    assert.equal(balOf(rep2, '2202'), 0, 'GL 2202 MUST clear to exact 0.00');
    assert.equal(balOf(rep2, '1601'), 3600000, 'GL 1601 fixed asset origValue = 36000');
    assert.equal(balOf(rep2, '1602'), -357000, 'GL 1602 accumDep = -3570 (3000 + 570)');
    assert.equal(faAfter.netValue, 32430, 'fixedAssets netValue = 36000 - 3570 = 32430 === GL 1601+1602');
    assert.equal(balOf(rep2, '1601') + balOf(rep2, '1602'), 3243000, 'GL net fixed assets = 32430');
    assert.equal(rep2.trialBalanceCents, 0);
    assert.equal(stmts2.balance.balanced, true, 'balance sheet after full ops must balance');
    assert.equal(rep2.errors, 0);
    assert.equal(balOf(rep2, '1002'), 14747600, 'bank = 148160 + 1076 - 700 - 2400 + 1800 - 1200 + 560 + 180 = 147476');
    assert.equal(balOf(rep2, '1001'), 1235000);
    assert.equal(balOf(rep2, '2203'), 0);
    assert.equal(balOf(rep2, '1123'), 0);
    assert.equal(balOf(rep2, '2241'), 0);
    assert.equal(rep2.rows.find(r => r.subjectCode === '6001')?.creditCents || 0, revBefore + 56000 + 18000, '6001 MUST recognize grain2 (560) & rep2 (180) ONCE on receipt');
    assert.equal(rep2.rows.find(r => r.subjectCode === '6602')?.debitCents || 0, expBefore + 57000, '6602 must include depreciation 570 only');

    // Idempotency check
    const gen2 = await ok(p.base, p.token, 'POST', `/api/accounting/books/${bookId}/generate`, { idempotencyKey: 'int8-gen-2' });
    assert.equal(gen2.created, 0);
    assert.deepEqual(gen2.errors, []);
  } finally {
    await p.stop();
  }
});

test('I6 (Dot P1 #3): Demo sales & purchase contract templates generate cleanly with zero residual {{...}}', async () => {
  const p = await startPortalDemo();
  try {
    const soCt = await ok(p.base, p.token, 'POST', '/api/contracts/from-documents', {
      links: [{ kind: 'sales', id: 'demo_so_1' }], kind: '销售合同', tplId: 'demo_ctpl_1', idempotencyKey: 'int8-so-ct-1',
    });
    const poCt = await ok(p.base, p.token, 'POST', '/api/contracts/from-documents', {
      links: [{ kind: 'purchase', id: 'demo_po_1' }], kind: '采购合同', tplId: 'demo_ctpl_2', idempotencyKey: 'int8-po-ct-1',
    });
    for (const [label, ct, checks] of [
      ['sales', soCt, ['91000000DEMO0001X1', '91000000DEMOSELF00', '6222000000000001', '6222000099990000', soCt.no, soCt.date, '5,600.00', '伍仟陆佰元整', '收到款项后3个工作日', '示例-高精度轴承 M10']],
      ['purchase', poCt, ['91000000DEMOSELF00', '91000000DEMOS001S1', '6222000000001001', poCt.no, poCt.date, '6,200.00', '陆仟贰佰元整', '示例-伺服驱动模块 S200']],
    ]) {
      assert.doesNotMatch(ct.content || '', /\{\{[^}]+\}\}/, `${label} content must have zero residual placeholders: ${ct.content}`);
      assert.doesNotMatch(ct.contentHtml || '', /\{\{[^}]+\}\}/, `${label} contentHtml must have zero residual placeholders`);
      for (const expected of checks) {
        assert.ok((ct.content || '').includes(expected) || (ct.contentHtml || '').includes(expected), `${label} contract missing expected value "${expected}"`);
      }
    }
  } finally {
    await p.stop();
  }
});

test('I7 (Dot P2 #4): Demo multi-page PDF attachments (contract + documentFiles), backup/restore, clear, formal immunity, mixed guard', async () => {
  const p = await startPortalDemo();
  try {
    // The contract is separate from the two documentFiles records.
    const attachments = [
      ['ct_demo_ct_1_demopdf1', '/api/contracts/demo_ct_1/files/demopdf1'],
      ['doc_demo_docf_1', '/api/document-files/sales/demo_so_1/demo_docf_1'],
      ['doc_demo_quote_1', '/api/document-files/suppliers/demo_s1/demo_quote_1'],
    ];
    async function readPdf(url) {
      const r = await fetch(`${p.base}${url}`, { headers: { Authorization: `Bearer ${p.token}` } });
      assert.equal(r.status, 200, `${url} status`);
      assert.equal(r.headers.get('content-type'), 'application/pdf');
      const buf = Buffer.from(await r.arrayBuffer());
      assert.equal(buf.subarray(0, 5).toString('ascii'), '%PDF-');
      assert.ok(buf.toString('latin1').includes('/Count 2'), `${url} must be 2-page PDF`);
      return buf;
    }
    const originals = new Map();
    for (const [id, url] of attachments) originals.set(id, await readPdf(url));
    assert.notDeepEqual(originals.get('doc_demo_quote_1'), originals.get('doc_demo_docf_1'));

    // 2. Demo status is clean (mixed === false) even with seeded PDFs in images table
    const st0 = await ok(p.base, p.token, 'GET', '/api/demo/status');
    assert.equal(st0.mixed, false, JSON.stringify(st0.mixedSummary));

    // 3. Backup & restore round-trip preserves documentFiles & PDF blobs
    const bk = await ok(p.base, p.token, 'GET', '/api/backup');
    const files = bk.data.documentFiles;
    assert.deepEqual(files.map(f => f.id).sort(), ['demo_docf_1', 'demo_quote_1']);
    const sales = files.find(f => f.id === 'demo_docf_1');
    const quote = files.find(f => f.id === 'demo_quote_1');
    assert.deepEqual([sales.col, sales.recordId], ['sales', 'demo_so_1']);
    assert.deepEqual([quote.col, quote.recordId, quote.quote.title, quote.name],
      ['suppliers', 'demo_s1', 'DEMO-Q1', 'DEMO-Q1.pdf']);
    for (const [id] of attachments) {
      const image = bk.data.images.find(x => x.id === id);
      assert.equal(image?.mime, 'application/pdf', id);
      assert.deepEqual(Buffer.from(image.data, 'base64'), originals.get(id), id);
    }
    await ok(p.base, p.token, 'POST', '/api/restore', bk);
    for (const [id, url] of attachments) assert.deepEqual(await readPdf(url), originals.get(id), id);
    const restored = await ok(p.base, p.token, 'GET', '/api/demo/status');
    assert.equal(restored.mixed, false, JSON.stringify(restored.mixedSummary));

    // 4. Formal ledger has zero demo PDFs
    await ok(p.base, p.token, 'POST', '/api/portal/switch', { company: 'default' });
    const formalBk = await ok(p.base, p.token, 'GET', '/api/backup');
    assert.equal(formalBk.data.documentFiles.length, 0);
    assert.equal(formalBk.data.images.length, 0);

    // 5. Demo clear wipes PDFs cleanly
    await ok(p.base, p.token, 'POST', '/api/portal/switch', { company: 'demo' });
    await ok(p.base, p.token, 'POST', '/api/demo/clear', { confirm: 'CLEAR_DEMO' });
    const clearedBk = await ok(p.base, p.token, 'GET', '/api/backup');
    assert.equal(clearedBk.data.documentFiles.length, 0);
    assert.equal(clearedBk.data.images.length, 0);
  } finally {
    await p.stop();
  }
});

test('I8 (Dot P2 #5): Legacy Windows thin client serves /vendor/contract-vars.js & PDF assets, blocks traversal', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-client-'));
  const port = 19950 + Math.floor(Math.random() * 40);
  const proc = spawn(process.execPath, [
    path.join(ROOT, 'src', 'client.js'), '--no-browser', '--port', String(port), '--config', path.join(dir, 'client.json'),
  ], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });
  const base = `http://127.0.0.1:${port}`;
  try {
    let okReady = false;
    for (let i = 0; i < 80; i++) {
      try { const r = await fetch(`${base}/local/ping`); if (r.ok) { okReady = true; break; } } catch {}
      await sleep(100);
    }
    assert.ok(okReady, 'client.js failed to start');
    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    const cv = await fetch(`${base}/vendor/contract-vars.js`);
    assert.equal(cv.status, 200);
    assert.match(cv.headers.get('content-type') || '', /javascript/);
    const cvTxt = await cv.text();
    assert.ok(cvTxt.includes('buyerTaxNo') && cvTxt.includes('sellerTaxNo'));
    const pdfjs = await fetch(`${base}/vendor/pdf.min.js`);
    assert.equal(pdfjs.status, 200);
    const bad = await fetch(`${base}/vendor/../server.js`);
    assert.equal(bad.status, 404);
  } finally {
    if (proc.exitCode === null) {
      await new Promise(resolve => {
        proc.once('exit', resolve);
        try { proc.kill('SIGTERM'); } catch { resolve(); }
        setTimeout(() => { try { proc.kill('SIGKILL'); } catch {} resolve(); }, 3000);
      });
    }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('I9 (Round 4 P2): Demo accounting scope notes are state-independent, demo-only, translated in 4 langs, and formal ledger has zero demo leakage', async () => {
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);
  const demoSeed = require(path.join(ROOT, 'src', 'demo-seed.js'));
  const createI18n = require(path.join(ROOT, 'src', 'vendor', 'i18n.js'));
  const indexHtml = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');

  // 1. Check demo-seed remarks & fixed-asset buyDate invariant
  const todayStr = '2027-01-01';
  const monthStart = '2027-01-01';
  const ds = demoSeed.buildDemoDataset({ todayStr, adminUserId: 'u_admin', adminName: '管理员' });
  const fa1 = ds.data.fixedAssets.find(a => a.id === 'demo_fa_1');
  const rep2 = ds.data.repairOrders.find(r => r.id === 'demo_rep_2');
  const grain1 = ds.data.grainDocs.find(g => g.id === 'demo_grain_1');
  const grain2 = ds.data.grainDocs.find(g => g.id === 'demo_grain_2');
  assert.ok(fa1 && rep2 && grain1 && grain2);
  assert.equal(fa1.buyDate, monthStart, 'demo_fa_1.buyDate must stay monthStart for audit-v216 compatibility');

  const staleNums = /\b(560|180|2876|33000|3000)\b/;
  // Single canonical field per entity (no redundant unsynchronized dual note+remark)
  assert.ok(fa1.note, 'demo_fa_1 must set canonical note');
  assert.equal(Object.hasOwn(fa1, 'remark'), false, 'demo_fa_1 must not duplicate remark');
  assert.doesNotMatch(fa1.note, staleNums, 'demo_fa_1 note must not hardcode mutable amounts');
  assert.ok(rep2.remark, 'demo_rep_2 must set canonical remark');
  assert.equal(Object.hasOwn(rep2, 'note'), false, 'demo_rep_2 must not duplicate note');
  assert.doesNotMatch(rep2.remark, staleNums, 'demo_rep_2 remark must not hardcode mutable amounts');
  assert.ok(grain1.note, 'demo_grain_1 must set canonical note');
  assert.equal(Object.hasOwn(grain1, 'remark'), false, 'demo_grain_1 must not duplicate remark');
  assert.ok(grain2.note, 'demo_grain_2 must set canonical note');
  assert.equal(Object.hasOwn(grain2, 'remark'), false, 'demo_grain_2 must not duplicate remark');
  assert.doesNotMatch(grain2.note, staleNums, 'demo_grain_2 note must not hardcode mutable amounts');
  assert.match(fa1.note, /期初迁入的历史累计折旧/);
  assert.match(fa1.note, /不代表历史原始购置日期/);
  assert.match(rep2.remark, /实际收款时确认收入/);
  assert.match(rep2.remark, /1122/);
  assert.match(grain2.note, /实际收款时确认收入/);
  assert.match(grain2.note, /1122/);

  // 2. Check strict demo-only guard in index.html
  assert.match(indexHtml, /function isActiveDemoLedger\(\)/);
  assert.match(indexHtml, /if \(!isActiveDemoLedger\(\)\) return '';/);
  assert.match(indexHtml, /demoAccountingScopeNoteHtml\('assets', 'demoFaScopeNote'\)/);
  assert.match(indexHtml, /demoAccountingScopeNoteHtml\('gl', 'demoGlScopeNote'\)/);
  assert.match(indexHtml, /demoAccountingScopeNoteHtml\('biz', 'demoGrainScopeNote'\)/);
  assert.match(indexHtml, /demoAccountingScopeNoteHtml\('biz', 'demoRepairScopeNote'\)/);
  for (const bad of ['未收560', '未收180', '应收2876', '净值33000']) {
    assert.equal(indexHtml.includes(bad), false, `index.html must not hardcode ${bad}`);
  }

  // 3. Check 4-language exact translations (even when demo business remarks are registered)
  const scopeTexts = [
    '示例账套口径说明',
    '现行粮食销售与维修工单的自动入总账规则在实际收款时确认收入，经营未收款项仍真实列示于各自台账，不能与总账应收账款（1122）直接相加比较；此说明仅帮助理解当前示例账套，不构成新的通用会计政策，不改变现有核算引擎或正式账套默认行为。',
    '现行粮食销售与维修工单的自动入总账规则在实际收款时确认收入，经营未收款项仍真实列示，不能与总账应收账款（1122）直接相加比较。',
    '示例固定资产的既有累计折旧属于期初迁入的历史累计折旧，购置日期仅用于示例期初起算，不代表历史原始购置日期。',
  ];
  const catalogs = {
    'zh-TW': JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'vendor', 'i18n-zh-TW.json'), 'utf8')),
    en: JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'vendor', 'i18n-en.json'), 'utf8')),
    es: JSON.parse(fs.readFileSync(path.join(ROOT, 'src', 'vendor', 'i18n-es.json'), 'utf8')),
  };
  const i18n = createI18n({ catalogs });
  i18n.setBusinessValues([fa1.note, rep2.remark, grain2.note]);
  for (const lang of ['zh-TW', 'en', 'es']) {
    await i18n.setLanguage(lang);
    for (const src of scopeTexts) {
      const tr = i18n.text(src);
      assert.ok(tr && tr.trim(), `${lang} missing translation for: ${src}`);
      assert.notEqual(tr, src, `${lang} returned untranslated text for: ${src}`);
      if (lang === 'en' || lang === 'es') {
        assert.doesNotMatch(tr, /[\u4e00-\u9fff]/, `${lang} leaked Han characters in: ${tr}`);
      }
      if (lang === 'zh-TW') {
        assert.doesNotMatch(tr, /[账说现销维规则实际经营项总应较构会变资产旧属迁历购仅]/, `zh-TW contains simplified chars: ${tr}`);
      }
    }
  }
  await i18n.setLanguage('zh-CN');
  assert.equal(i18n.text(scopeTexts[0]), scopeTexts[0]);

  // 4. Formal ledger has isDemo===false and zero demo_* records
  const s = await startServer();
  try {
    const head = await ok(s.base, s.token, 'GET', '/api/data');
    assert.equal(head.meta.demoLedger.isDemo, false);
    assert.equal((head.data.fixedAssets || []).filter(a => String(a.id).startsWith('demo_')).length, 0);
    assert.equal((head.data.repairOrders || []).filter(r => String(r.id).startsWith('demo_')).length, 0);
    assert.equal((head.data.grainDocs || []).filter(g => String(g.id).startsWith('demo_')).length, 0);
  } finally {
    await s.stop();
  }
});

test('I10 (Round 5 P2): Canonical remark/note precedence respects explicit empty string, preserves legacy fallback, survives edit/clear/backup/restore', async () => {
  const vm = await import('node:vm');
  const indexHtml = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');
  const m = indexHtml.match(/function recordNoteText\(rec,\s*primary,\s*legacy\)\s*\{[\s\S]*?\n\}/);
  assert.ok(m, 'src/index.html must define recordNoteText');
  const recordNoteText = vm.runInNewContext(`(${m[0]})`);

  // 1. Exact production helper precedence check (explicit empty wins, legacy only when canonical absent/nullish)
  assert.equal(recordNoteText({ remark: '更新备注', note: '旧note' }, 'remark', 'note'), '更新备注');
  assert.equal(recordNoteText({ remark: '', note: '旧note' }, 'remark', 'note'), '');
  assert.equal(recordNoteText({ note: '历史note' }, 'remark', 'note'), '历史note');
  assert.equal(recordNoteText({ note: '更新备注', remark: '旧remark' }, 'note', 'remark'), '更新备注');
  assert.equal(recordNoteText({ note: '', remark: '旧remark' }, 'note', 'remark'), '');
  assert.equal(recordNoteText({ remark: '历史remark' }, 'note', 'remark'), '历史remark');
  assert.equal(recordNoteText(null, 'note', 'remark'), '');

  // 2. Demo ledger live HTTP/SQLite edit -> clear -> backup/restore round-trip
  const p = await startPortalDemo();
  try {
    const d0 = await ok(p.base, p.token, 'GET', '/api/data');
    const rep0 = d0.data.repairOrders.find(r => r.id === 'demo_rep_2');
    const fa0 = d0.data.fixedAssets.find(a => a.id === 'demo_fa_1');
    const gr0 = d0.data.grainDocs.find(g => g.id === 'demo_grain_2');
    assert.ok(rep0.remark && !Object.hasOwn(rep0, 'note'));
    assert.ok(fa0.note && !Object.hasOwn(fa0, 'remark'));
    assert.ok(gr0.note && !Object.hasOwn(gr0, 'remark'));

    // Repair: edit -> clear
    await ok(p.base, p.token, 'PUT', '/api/repairs/demo_rep_2', { remark: '正常更新的维修备注' });
    let d1 = await ok(p.base, p.token, 'GET', '/api/data');
    assert.equal(recordNoteText(d1.data.repairOrders.find(r => r.id === 'demo_rep_2'), 'remark', 'note'), '正常更新的维修备注');
    await ok(p.base, p.token, 'PUT', '/api/repairs/demo_rep_2', { remark: '' });
    d1 = await ok(p.base, p.token, 'GET', '/api/data');
    assert.equal(d1.data.repairOrders.find(r => r.id === 'demo_rep_2').remark, '');
    assert.equal(recordNoteText(d1.data.repairOrders.find(r => r.id === 'demo_rep_2'), 'remark', 'note'), '');

    // Fixed Asset: edit -> clear
    const faBase = { name: fa0.name, category: fa0.category, buyDate: fa0.buyDate, origValue: fa0.origValue, salvageRate: fa0.salvageRate, lifeMonths: fa0.lifeMonths, accumDep: fa0.accumDep, dept: fa0.dept, status: fa0.status };
    await ok(p.base, p.token, 'PUT', '/api/fixed-assets/demo_fa_1', { ...faBase, note: '正常更新的资产备注' });
    d1 = await ok(p.base, p.token, 'GET', '/api/data');
    assert.equal(recordNoteText(d1.data.fixedAssets.find(a => a.id === 'demo_fa_1'), 'note', 'remark'), '正常更新的资产备注');
    await ok(p.base, p.token, 'PUT', '/api/fixed-assets/demo_fa_1', { ...faBase, note: '' });
    d1 = await ok(p.base, p.token, 'GET', '/api/data');
    assert.equal(d1.data.fixedAssets.find(a => a.id === 'demo_fa_1').note, '');
    assert.equal(recordNoteText(d1.data.fixedAssets.find(a => a.id === 'demo_fa_1'), 'note', 'remark'), '');

    // Grain doc: edit -> clear
    await ok(p.base, p.token, 'PUT', '/api/graindocs/demo_grain_2', { note: '正常更新的粮单备注' });
    d1 = await ok(p.base, p.token, 'GET', '/api/data');
    assert.equal(recordNoteText(d1.data.grainDocs.find(g => g.id === 'demo_grain_2'), 'note', 'remark'), '正常更新的粮单备注');
    await ok(p.base, p.token, 'PUT', '/api/graindocs/demo_grain_2', { note: '' });
    d1 = await ok(p.base, p.token, 'GET', '/api/data');
    assert.equal(d1.data.grainDocs.find(g => g.id === 'demo_grain_2').note, '');
    assert.equal(recordNoteText(d1.data.grainDocs.find(g => g.id === 'demo_grain_2'), 'note', 'remark'), '');

    // Backup & restore preserves cleared empty strings
    const bk = await ok(p.base, p.token, 'GET', '/api/backup');
    await ok(p.base, p.token, 'POST', '/api/restore', bk);
    const d2 = await ok(p.base, p.token, 'GET', '/api/data');
    assert.equal(recordNoteText(d2.data.repairOrders.find(r => r.id === 'demo_rep_2'), 'remark', 'note'), '');
    assert.equal(recordNoteText(d2.data.fixedAssets.find(a => a.id === 'demo_fa_1'), 'note', 'remark'), '');
    assert.equal(recordNoteText(d2.data.grainDocs.find(g => g.id === 'demo_grain_2'), 'note', 'remark'), '');
  } finally {
    await p.stop();
  }

  // 3. Formal ledger create/edit/clear + legacy-only fallback preservation
  const s = await startServer();
  try {
    await ok(s.base, s.token, 'PUT', '/api/settings', {
      modules: ['dashboard', 'inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports', 'repair', 'agri'],
    });
    const gp = await ok(s.base, s.token, 'POST', '/api/products', { sku: 'GR-TEST-01', name: '测试小麦', unit: 'kg', cost: 2, price: 3 });
    const fRep = await ok(s.base, s.token, 'POST', '/api/repairs', {
      customerName: '正式客户', deviceName: '测试设备', faultDesc: '无法开机', date: '2026-12-20', remark: '初始维修备注',
    });
    await ok(s.base, s.token, 'PUT', `/api/repairs/${fRep.id}`, { remark: '修改后维修备注' });
    await ok(s.base, s.token, 'PUT', `/api/repairs/${fRep.id}`, { remark: '' });
    const fFa = await ok(s.base, s.token, 'POST', '/api/fixed-assets', {
      name: '正式测试资产', category: '电子设备', buyDate: '2026-12-20', origValue: 1000, lifeMonths: 36, note: '初始资产备注',
    });
    await ok(s.base, s.token, 'PUT', `/api/fixed-assets/${fFa.id}`, {
      name: fFa.name, category: fFa.category, buyDate: fFa.buyDate, origValue: fFa.origValue, lifeMonths: fFa.lifeMonths, note: '修改后资产备注',
    });
    await ok(s.base, s.token, 'PUT', `/api/fixed-assets/${fFa.id}`, {
      name: fFa.name, category: fFa.category, buyDate: fFa.buyDate, origValue: fFa.origValue, lifeMonths: fFa.lifeMonths, note: '',
    });
    const fGr = await ok(s.base, s.token, 'POST', '/api/graindocs', {
      dir: 'in', date: '2026-12-20', farmerName: '测试农户', productId: gp.id, wh: 'w1',
      grossWeight: 500, tareWeight: 100, moisture: 12, impurity: 0, unitPrice: 2.5, note: '初始粮单备注',
    });
    await ok(s.base, s.token, 'PUT', `/api/graindocs/${fGr.id}`, { note: '修改后粮单备注' });
    await ok(s.base, s.token, 'PUT', `/api/graindocs/${fGr.id}`, { note: '' });

    const bk = await ok(s.base, s.token, 'GET', '/api/backup');
    // Inject legacy records carrying ONLY alternate field alongside cleared canonical records
    bk.data.repairOrders.push({ id: 'leg_rep_1', no: 'WX-LEG-1', status: '待检测', date: '2026-12-10', customerName: '旧客户', deviceName: '旧设备', note: '历史仅note维修记录' });
    bk.data.fixedAssets.push({ id: 'leg_fa_1', no: 'FA-LEG-1', name: '旧资产', category: '电子设备', buyDate: '2026-12-10', origValue: 500, lifeMonths: 36, accumDep: 0, netValue: 500, status: '使用中', remark: '历史仅remark资产记录' });
    bk.data.grainDocs.push({ id: 'leg_gr_1', no: 'GR-LEG-1', dir: 'in', status: '正常', date: '2026-12-10', farmerName: '旧农户', productId: gp.id, productName: gp.name, wh: 'w1', unit: 'kg', grossWeight: 200, tareWeight: 100, rawNet: 100, netWeight: 100, moisture: 12, impurity: 0, unitPrice: 2, totalAmount: 200, paid: 0, remark: '历史仅remark粮单记录' });
    // Also simulate a cleared record that still carries a stale alternate field
    const rr = bk.data.repairOrders.find(r => r.id === fRep.id);
    rr.note = '陈旧note';
    const rfa = bk.data.fixedAssets.find(a => a.id === fFa.id);
    rfa.remark = '陈旧remark';
    const rgr = bk.data.grainDocs.find(g => g.id === fGr.id);
    rgr.remark = '陈旧remark';
    await ok(s.base, s.token, 'POST', '/api/restore', bk);

    const after = await ok(s.base, s.token, 'GET', '/api/data');
    assert.equal(recordNoteText(after.data.repairOrders.find(r => r.id === fRep.id), 'remark', 'note'), '');
    assert.equal(recordNoteText(after.data.fixedAssets.find(a => a.id === fFa.id), 'note', 'remark'), '');
    assert.equal(recordNoteText(after.data.grainDocs.find(g => g.id === fGr.id), 'note', 'remark'), '');
    assert.equal(recordNoteText(after.data.repairOrders.find(r => r.id === 'leg_rep_1'), 'remark', 'note'), '历史仅note维修记录');
    assert.equal(recordNoteText(after.data.fixedAssets.find(a => a.id === 'leg_fa_1'), 'note', 'remark'), '历史仅remark资产记录');
    assert.equal(recordNoteText(after.data.grainDocs.find(g => g.id === 'leg_gr_1'), 'note', 'remark'), '历史仅remark粮单记录');
  } finally {
    await s.stop();
  }
});

test('I11 (Round 6 P2): grainEdit & faModal prefill legacy-only remark so partial edit preserves it and explicit clear persists empty', async () => {
  const vm = await import('node:vm');
  const indexHtml = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');
  const grainEditBlock = indexHtml.slice(indexHtml.indexOf('grainEdit: id =>'), indexHtml.indexOf('grainDelPay:'));
  assert.match(grainEditBlock, /note:\s*recordNoteText\(o,\s*'note',\s*'remark'\)/);
  assert.doesNotMatch(grainEditBlock, /note:\s*o\.note\s*\|\|\s*''/);
  const faModalBlock = indexHtml.slice(indexHtml.indexOf('const faModal = a =>'), indexHtml.indexOf("$('#faAddBtn').onclick"));
  assert.match(faModalBlock, /data:\s*a\s*\?\s*\{\.\.\.a,\s*note:\s*recordNoteText\(a,\s*'note',\s*'remark'\)\}/);

  const m = indexHtml.match(/function recordNoteText\(rec,\s*primary,\s*legacy\)\s*\{[\s\S]*?\n\}/);
  assert.ok(m, 'src/index.html must define recordNoteText');
  const recordNoteText = vm.runInNewContext(`(${m[0]})`);

  const grainInit = o => ({
    version: o.version, productId: o.productId, date: o.date, farmerName: o.farmerName,
    farmerPhone: o.farmerPhone || '', plateNo: o.plateNo || '',
    grossWeight: o.grossWeight, tareWeight: o.tareWeight, moisture: o.moisture,
    stdMoisture: o.stdMoisture ?? 14, impurity: o.impurity,
    unitPrice: o.baseUnitPrice ?? o.unitPrice, freightFee: o.freightFee || 0,
    note: recordNoteText(o, 'note', 'remark'),
  });
  const faInit = a => ({ ...a, note: recordNoteText(a, 'note', 'remark') });

  const s = await startServer();
  try {
    await ok(s.base, s.token, 'PUT', '/api/settings', {
      modules: ['dashboard', 'inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports', 'repair', 'agri'],
    });
    const gp = await ok(s.base, s.token, 'POST', '/api/products', { sku: 'GR-R6-01', name: '测试玉米', unit: 'kg', cost: 2, price: 3 });

    // Seed normal note-only grain & asset, then inject legacy remark-only + dual explicit-empty records via backup/restore
    const gNorm = await ok(s.base, s.token, 'POST', '/api/graindocs', {
      dir: 'in', date: '2026-12-20', farmerName: '普通农户', farmerPhone: '13800000001',
      productId: gp.id, wh: 'w1', grossWeight: 500, tareWeight: 100, moisture: 12, impurity: 0, unitPrice: 2.5, note: '普通粮单备注',
    });
    const faNorm = await ok(s.base, s.token, 'POST', '/api/fixed-assets', {
      name: '普通资产', category: '电子设备', buyDate: '2026-12-20', origValue: 2000, lifeMonths: 36, dept: '财务部', note: '普通资产备注',
    });

    const gLegCreate = await ok(s.base, s.token, 'POST', '/api/graindocs', {
      dir: 'in', date: '2026-12-10', farmerName: '旧农户', farmerPhone: '13800001234',
      productId: gp.id, wh: 'w1', grossWeight: 400, tareWeight: 100, moisture: 12, impurity: 0, unitPrice: 2, note: '将被转旧字段',
    });
    const gEmpCreate = await ok(s.base, s.token, 'POST', '/api/graindocs', {
      dir: 'in', date: '2026-12-11', farmerName: '空备注农户', farmerPhone: '13800002222',
      productId: gp.id, wh: 'w1', grossWeight: 400, tareWeight: 100, moisture: 12, impurity: 0, unitPrice: 2, note: '',
    });

    const bk = await ok(s.base, s.token, 'GET', '/api/backup');
    const bkGrLeg = bk.data.grainDocs.find(g => g.id === gLegCreate.id);
    delete bkGrLeg.note;
    bkGrLeg.remark = '历史仅remark粮单';
    const bkGrEmp = bk.data.grainDocs.find(g => g.id === gEmpCreate.id);
    bkGrEmp.note = '';
    bkGrEmp.remark = '陈旧remark';
    bk.data.fixedAssets.push({
      id: 'r6_leg_fa', no: 'FA-R6-LEG', name: '旧资产', category: '电子设备', buyDate: '2026-12-10',
      origValue: 1500, salvageRate: 5, lifeMonths: 36, accumDep: 0, netValue: 1500, dept: '生产部', status: '使用中',
      remark: '历史仅remark资产',
    });
    bk.data.fixedAssets.push({
      id: 'r6_emp_fa', no: 'FA-R6-EMP', name: '空备注资产', category: '电子设备', buyDate: '2026-12-11',
      origValue: 1500, salvageRate: 5, lifeMonths: 36, accumDep: 0, netValue: 1500, dept: '生产部', status: '使用中',
      note: '', remark: '陈旧remark',
    });
    await ok(s.base, s.token, 'POST', '/api/restore', bk);

    // Verify initial form data for normal, legacy-only, and dual explicit-empty records
    let d = await ok(s.base, s.token, 'GET', '/api/data');
    const grLeg0 = d.data.grainDocs.find(g => g.id === gLegCreate.id);
    const grEmp0 = d.data.grainDocs.find(g => g.id === gEmpCreate.id);
    const grNorm0 = d.data.grainDocs.find(g => g.id === gNorm.id);
    assert.equal(grainInit(grNorm0).note, '普通粮单备注');
    assert.equal(grainInit(grLeg0).note, '历史仅remark粮单');
    assert.equal(grainInit(grEmp0).note, '');

    const faLeg0 = d.data.fixedAssets.find(a => a.id === 'r6_leg_fa');
    const faEmp0 = d.data.fixedAssets.find(a => a.id === 'r6_emp_fa');
    const faNorm0 = d.data.fixedAssets.find(a => a.id === faNorm.id);
    assert.equal(faInit(faNorm0).note, '普通资产备注');
    assert.equal(faInit(faLeg0).note, '历史仅remark资产');
    assert.equal(faInit(faEmp0).note, '');

    // Partial edit on legacy grainDoc (change ONLY phone) preserves original remark
    await ok(s.base, s.token, 'PUT', `/api/graindocs/${gLegCreate.id}`, { ...grainInit(grLeg0), farmerPhone: '13900001111' });
    d = await ok(s.base, s.token, 'GET', '/api/data');
    const grLeg1 = d.data.grainDocs.find(g => g.id === gLegCreate.id);
    assert.equal(grLeg1.farmerPhone, '13900001111');
    assert.equal(recordNoteText(grLeg1, 'note', 'remark'), '历史仅remark粮单');

    // Explicit clear on legacy grainDoc persists empty across reload & backup/restore
    await ok(s.base, s.token, 'PUT', `/api/graindocs/${gLegCreate.id}`, { ...grainInit(grLeg1), note: '' });
    d = await ok(s.base, s.token, 'GET', '/api/data');
    assert.equal(d.data.grainDocs.find(g => g.id === gLegCreate.id).note, '');
    assert.equal(recordNoteText(d.data.grainDocs.find(g => g.id === gLegCreate.id), 'note', 'remark'), '');

    // Partial edit on legacy fixedAsset (change ONLY dept) preserves original remark
    await ok(s.base, s.token, 'PUT', '/api/fixed-assets/r6_leg_fa', { ...faInit(faLeg0), dept: '质检部' });
    d = await ok(s.base, s.token, 'GET', '/api/data');
    const faLeg1 = d.data.fixedAssets.find(a => a.id === 'r6_leg_fa');
    assert.equal(faLeg1.dept, '质检部');
    assert.equal(recordNoteText(faLeg1, 'note', 'remark'), '历史仅remark资产');

    // Explicit clear on legacy fixedAsset persists empty across reload & backup/restore
    await ok(s.base, s.token, 'PUT', '/api/fixed-assets/r6_leg_fa', { ...faInit(faLeg1), note: '' });
    // Dual explicit-empty records stay empty on partial edit
    await ok(s.base, s.token, 'PUT', `/api/graindocs/${gEmpCreate.id}`, { ...grainInit(grEmp0), farmerPhone: '13900002222' });
    await ok(s.base, s.token, 'PUT', '/api/fixed-assets/r6_emp_fa', { ...faInit(faEmp0), dept: '审计部' });

    const bk2 = await ok(s.base, s.token, 'GET', '/api/backup');
    await ok(s.base, s.token, 'POST', '/api/restore', bk2);
    const after = await ok(s.base, s.token, 'GET', '/api/data');
    assert.equal(recordNoteText(after.data.grainDocs.find(g => g.id === gLegCreate.id), 'note', 'remark'), '');
    assert.equal(recordNoteText(after.data.fixedAssets.find(a => a.id === 'r6_leg_fa'), 'note', 'remark'), '');
    assert.equal(recordNoteText(after.data.grainDocs.find(g => g.id === gEmpCreate.id), 'note', 'remark'), '');
    assert.equal(recordNoteText(after.data.fixedAssets.find(a => a.id === 'r6_emp_fa'), 'note', 'remark'), '');
    assert.equal(recordNoteText(after.data.grainDocs.find(g => g.id === gNorm.id), 'note', 'remark'), '普通粮单备注');
    assert.equal(recordNoteText(after.data.fixedAssets.find(a => a.id === faNorm.id), 'note', 'remark'), '普通资产备注');
  } finally {
    await s.stop();
  }
});
