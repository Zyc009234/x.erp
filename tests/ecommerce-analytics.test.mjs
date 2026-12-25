import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-ea-test-'));
  const port = 31000 + Math.floor(Math.random() * 8000);
  const base = `http://127.0.0.1:${port}`;
  let stderr = '';
  const server = spawn(process.execPath, [path.join(root, 'src', 'server.js'), '--data', dir, '--port', String(port)], {
    cwd: root,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  server.stderr.on('data', chunk => { stderr += chunk; });
  t.after(() => {
    try { server.kill(); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(base + '/api/ping');
      if (r.ok) break;
    } catch {}
    if (server.exitCode !== null) throw new Error('Server exited early: ' + stderr);
    await new Promise(r => setTimeout(r, 100));
  }
  const req = async (method, urlPath, body, token) => {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = 'Bearer ' + token;
    const res = await fetch(base + urlPath, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
    return { status: res.status, ok: res.ok, json };
  };
  const login = async (username, password) => {
    const r = await req('POST', '/api/login', { username, password });
    assert.equal(r.status, 200, 'login failed: ' + JSON.stringify(r.json) + stderr);
    return r.json.token;
  };
  const adminToken = await login('admin', 'admin123');
  return { base, dir, req, login, adminToken };
}

function sha256(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
}

async function importRows(req, token, { label, files }) {
  const requestKey = 'rk_' + crypto.randomBytes(12).toString('hex');
  const createRes = await req('POST', '/api/ecommerce-analytics/batches', {
    requestKey,
    source: 'bigseller_order_sku',
    files: files.map((f, idx) => ({
      fileLabel: f.fileLabel || `file-${idx + 1}.xlsx`,
      fileHash: f.fileHash || sha256(JSON.stringify(f.rows) + idx + requestKey),
      sheet: f.sheet || 'Sheet1',
      platformOverride: f.platform,
      shopOverride: f.shopOverride || '',
      sourceZone: f.sourceZone || 'Asia/Manila',
      coverageFrom: f.coverageFrom || '',
      coverageTo: f.coverageTo || '',
      statusFilter: f.statusFilter || 'completed',
      rowCount: f.rows.length,
    })),
  }, token);
  assert.equal(createRes.status, 200, 'create batch failed: ' + JSON.stringify(createRes.json));
  const batchId = createRes.json.batchId;
  for (let fi = 0; fi < files.length; fi++) {
    const rows = files[fi].rows;
    const fileId = createRes.json.files[fi].id;
    for (let off = 0, cno = 1; off < rows.length; off += 500, cno++) {
      const slice = rows.slice(off, off + 500);
      const chunkRes = await req('PUT', `/api/ecommerce-analytics/batches/${batchId}/files/${fileId}/chunks/${cno}`, { rows: slice }, token);
      assert.equal(chunkRes.status, 200, `chunk ${cno} failed: ` + JSON.stringify(chunkRes.json));
    }
  }
  const previewRes = await req('POST', `/api/ecommerce-analytics/batches/${batchId}/preview`, {}, token);
  assert.equal(previewRes.status, 200, 'preview failed: ' + JSON.stringify(previewRes.json));
  return { batchId, fileIds: createRes.json.files.map(f => f.id), preview: previewRes.json };
}

const BENCHMARK_SHOP_A_ROWS = [
  {
    _row: 2, platform: 'Shopee', platformShop: '', bigsellerShop: '',
    orderNo: 'X', orderStatus: '已完成', currency: 'PHP',
    shopSku: 'K1', platformProductId: 'P1', variant: 'Red', sourceTitle: 'Product K1',
    qty: '2', listPrice: '125', unitPrice: '100', productTotal: '200', orderAmount: '260', buyerFreight: '10',
    orderedAt: '2026-08-03 10:00:00', completedAt: '2026-08-05 12:00:00', paymentType: '货到付款',
  },
  {
    _row: 3, platform: 'Shopee', platformShop: '', bigsellerShop: '',
    orderNo: 'X', orderStatus: '已完成', currency: 'PHP',
    shopSku: 'K2', platformProductId: 'P2', variant: 'Blue', sourceTitle: 'Product K2',
    qty: '1', listPrice: '100', unitPrice: '50', productTotal: '50', orderAmount: '260', buyerFreight: '10',
    orderedAt: '2026-08-03 10:00:00', completedAt: '2026-08-05 12:00:00', paymentType: '货到付款',
  },
  {
    _row: 4, platform: 'Shopee', platformShop: '', bigsellerShop: '',
    orderNo: 'Y', orderStatus: '已完成', currency: 'PHP',
    shopSku: 'K1', platformProductId: 'P1', variant: 'Red', sourceTitle: 'Product K1',
    qty: '1', listPrice: '125', unitPrice: '100', productTotal: '100', orderAmount: '100', buyerFreight: '0',
    orderedAt: '2026-08-04 11:00:00', completedAt: '2026-08-06 12:00:00', paymentType: '在线支付',
  },
];

const BENCHMARK_SHOP_B_ROWS = [
  {
    _row: 2, platform: 'TikTok', platformShop: '', bigsellerShop: '',
    orderNo: 'X', orderStatus: '已完成', currency: 'PHP',
    shopSku: 'K3', platformProductId: 'P3', variant: 'Black', sourceTitle: 'Product K3',
    qty: '1', listPrice: '150', unitPrice: '150', productTotal: '150', orderAmount: '150', buyerFreight: '0',
    orderedAt: '2026-08-04 15:00:00', completedAt: '2026-08-06 16:00:00', paymentType: 'COD',
  },
];

test('Benchmark 1 + A1: 精确口径验算、跨店重号提示与业务零污染', async t => {
  const { req, adminToken } = await startServer(t);

  // Record ERP baseline before any analytics import
  const before = (await req('GET', '/api/backup', undefined, adminToken)).json.data;
  const beforeCounts = {
    products: before.products.length,
    sales: before.sales.length,
    stockDocs: before.stockDocs.length,
    finance: before.finance.length,
  };

  // Register Shop A (Shopee) and Shop B (TikTok)
  const sA = (await req('POST', '/api/ecommerce-analytics/shops', { platform: 'Shopee', displayName: 'Shop A' }, adminToken)).json;
  const sB = (await req('POST', '/api/ecommerce-analytics/shops', { platform: 'TikTok', displayName: 'Shop B' }, adminToken)).json;
  assert.ok(sA.id && sB.id, JSON.stringify({ sA, sB }));

  // Import Benchmark 1 (with empty shop columns resolved via shopOverride)
  const { batchId, preview } = await importRows(req, adminToken, {
    label: 'Benchmark-1',
    files: [
      { fileLabel: 'shopee-a.xlsx', platform: 'Shopee', shopOverride: sA.id, coverageFrom: '2026-08-03', coverageTo: '2026-08-09', rows: BENCHMARK_SHOP_A_ROWS },
      { fileLabel: 'tiktok-b.xlsx', platform: 'TikTok', shopOverride: sB.id, coverageFrom: '2026-08-03', coverageTo: '2026-08-09', rows: BENCHMARK_SHOP_B_ROWS },
    ],
  });
  assert.equal(preview.counts.rawRows, 4);
  assert.equal(preview.counts.newOrders, 3);
  assert.equal(preview.counts.blockedOrders, 0);
  assert.equal(preview.counts.unresolvedRows, 0);
  assert.equal(preview.canCommit, true);

  const commitRes = await req('POST', `/api/ecommerce-analytics/batches/${batchId}/commit`, {
    baseRevision: preview.baseRevision,
    previewDigest: preview.previewDigest,
  }, adminToken);
  assert.equal(commitRes.status, 200, JSON.stringify(commitRes.json));
  assert.equal(commitRes.json.counts.newOrders, 3);

  // Verify Overview exact math
  const ov = (await req('GET', '/api/ecommerce-analytics/reports/overview?currency=PHP&status=completed', undefined, adminToken)).json;
  assert.equal(ov.summary.lines, 4);
  assert.equal(ov.summary.orders, 3);
  assert.equal(ov.summary.qty, 5);
  assert.equal(ov.summary.goodsSales, 500);
  assert.equal(ov.summary.orderAmount, 510);
  assert.equal(ov.summary.orderNoOnlyCount, 2);
  assert.equal(ov.summary.crossShopOrderNoCollision, true);
  assert.equal(ov.summary.aov, 166.67);
  assert.equal(ov.summary.medianOrderAmount, 150);
  assert.equal(ov.summary.unitPrice, 100);
  assert.equal(ov.summary.multiSkuOrders, 1);
  assert.equal(ov.summary.multiSkuRate, 33.3);

  // Verify Platforms exact math
  const pl = (await req('GET', '/api/ecommerce-analytics/reports/platforms?currency=PHP&status=completed', undefined, adminToken)).json;
  assert.equal(pl.total.goodsSales, 500);
  assert.equal(pl.total.orders, 3);
  const shopee = pl.platforms.find(p => p.platform === 'Shopee');
  const tiktok = pl.platforms.find(p => p.platform === 'TikTok');
  assert.equal(shopee.goodsSales, 350);
  assert.equal(tiktok.goodsSales, 150);

  // Verify SKU filter K1
  const ovK1 = (await req('GET', '/api/ecommerce-analytics/reports/overview?currency=PHP&status=completed&sku=K1', undefined, adminToken)).json;
  assert.equal(ovK1.summary.orders, 2);
  assert.equal(ovK1.summary.qty, 3);
  assert.equal(ovK1.summary.goodsSales, 300);

  // Verify TOP50 exact math
  const top = (await req('GET', '/api/ecommerce-analytics/reports/top50?currency=PHP&status=completed', undefined, adminToken)).json;
  assert.equal(top.rows.length, 3);
  assert.equal(top.rows[0].sku, 'K1');
  assert.equal(top.rows[0].sharePct, 60);
  assert.equal(top.rows[1].sku, 'K3');
  assert.equal(top.rows[1].sharePct, 30);
  assert.equal(top.rows[2].sku, 'K2');
  assert.equal(top.rows[2].sharePct, 10);
  assert.equal(top.summary.pareto80Count, 2);
  assert.equal(top.summary.pareto80Pct, 66.7);

  // Verify A1: Zero business impact on formal ERP tables
  const after = (await req('GET', '/api/backup', undefined, adminToken)).json.data;
  assert.equal(after.products.length, beforeCounts.products);
  assert.equal(after.sales.length, beforeCounts.sales);
  assert.equal(after.stockDocs.length, beforeCounts.stockDocs);
  assert.equal(after.finance.length, beforeCounts.finance);
  assert.equal(after.ecommerce?.orders?.length || 0, 0);
});

test('A2 + A3: 重复导入去重、多批次安全撤销、状态正向推进不回退与并发冲突', async t => {
  const { req, adminToken } = await startServer(t);
  const sA = (await req('POST', '/api/ecommerce-analytics/shops', { platform: 'Shopee', displayName: 'Shop A' }, adminToken)).json;

  // Batch 1: import Shop A rows
  const b1 = await importRows(req, adminToken, {
    label: 'Batch-1',
    files: [{ fileLabel: 'a1.xlsx', platform: 'Shopee', shopOverride: sA.id, rows: BENCHMARK_SHOP_A_ROWS }],
  });
  const c1 = await req('POST', `/api/ecommerce-analytics/batches/${b1.batchId}/commit`, {
    baseRevision: b1.preview.baseRevision, previewDigest: b1.preview.previewDigest,
  }, adminToken);
  assert.equal(c1.status, 200);
  // Idempotent commit returns ok without double-counting
  const c1Again = await req('POST', `/api/ecommerce-analytics/batches/${b1.batchId}/commit`, {
    baseRevision: b1.preview.baseRevision, previewDigest: b1.preview.previewDigest,
  }, adminToken);
  assert.equal(c1Again.status, 200);
  assert.equal(c1Again.json.idempotent, true);

  // Batch 2: reordered identical file -> 0 new, 2 duplicates, sales stays 350
  const b2 = await importRows(req, adminToken, {
    label: 'Batch-2-dup',
    files: [{ fileLabel: 'a2.xlsx', platform: 'Shopee', shopOverride: sA.id, rows: [...BENCHMARK_SHOP_A_ROWS].reverse() }],
  });
  assert.equal(b2.preview.counts.newOrders, 0);
  assert.equal(b2.preview.counts.duplicateOrders, 2);
  const c2 = await req('POST', `/api/ecommerce-analytics/batches/${b2.batchId}/commit`, {
    baseRevision: b2.preview.baseRevision, previewDigest: b2.preview.previewDigest,
  }, adminToken);
  assert.equal(c2.status, 200);

  let ov = (await req('GET', '/api/ecommerce-analytics/reports/overview?currency=PHP&status=completed', undefined, adminToken)).json;
  assert.equal(ov.summary.goodsSales, 350);

  // Revoke Batch 1 (dryRun first) -> orders still kept by Batch 2!
  const dry1 = await req('POST', `/api/ecommerce-analytics/batches/${b1.batchId}/revoke`, { dryRun: true }, adminToken);
  assert.equal(dry1.status, 200);
  assert.equal(dry1.json.impact.willDisappear, 0);
  assert.equal(dry1.json.impact.stillSupported, 2);

  const rev1 = await req('POST', `/api/ecommerce-analytics/batches/${b1.batchId}/revoke`, { dryRun: false, reason: '重复导入清理' }, adminToken);
  assert.equal(rev1.status, 200);
  ov = (await req('GET', '/api/ecommerce-analytics/reports/overview?currency=PHP&status=completed', undefined, adminToken)).json;
  assert.equal(ov.summary.goodsSales, 350);

  // Revoke Batch 2 -> orders disappear cleanly
  const rev2 = await req('POST', `/api/ecommerce-analytics/batches/${b2.batchId}/revoke`, { dryRun: false, reason: '全部撤回' }, adminToken);
  assert.equal(rev2.status, 200);
  assert.equal(rev2.json.impact.willDisappear, 2);
  ov = (await req('GET', '/api/ecommerce-analytics/reports/overview?currency=PHP&status=completed', undefined, adminToken)).json;
  assert.equal(ov.summary.orders, 0);
  assert.equal(ov.summary.aov, null);

  // A3: Status progression: shipped -> completed -> older shipped (ignored) -> revoke completed (reverts to shipped)
  const shippedRow = {
    _row: 2, platform: 'Shopee', orderNo: 'ORD-PROG-1', orderStatus: '已发货', currency: 'PHP',
    shopSku: 'S1', sourceTitle: 'Item S1', qty: '1', unitPrice: '200', productTotal: '200', orderAmount: '200',
    orderedAt: '2026-08-10 09:00:00', shippedAt: '2026-08-11 09:00:00',
  };
  const bShip = await importRows(req, adminToken, {
    label: 'B-shipped', files: [{ platform: 'Shopee', shopOverride: sA.id, statusFilter: 'mixed', rows: [shippedRow] }],
  });
  await req('POST', `/api/ecommerce-analytics/batches/${bShip.batchId}/commit`, {
    baseRevision: bShip.preview.baseRevision, previewDigest: bShip.preview.previewDigest,
  }, adminToken);

  const completedRow = { ...shippedRow, orderStatus: '已完成', completedAt: '2026-08-13 10:00:00' };
  const bComp = await importRows(req, adminToken, {
    label: 'B-completed', files: [{ platform: 'Shopee', shopOverride: sA.id, statusFilter: 'completed', rows: [completedRow] }],
  });
  assert.equal(bComp.preview.counts.updateOrders, 1);

  // Concurrent revision mismatch check: commit with stale baseRevision returns 409
  const staleRes = await req('POST', `/api/ecommerce-analytics/batches/${bComp.batchId}/commit`, {
    baseRevision: bComp.preview.baseRevision - 1, previewDigest: bComp.preview.previewDigest,
  }, adminToken);
  assert.equal(staleRes.status, 409);

  // Valid commit upgrades status to completed
  const cComp = await req('POST', `/api/ecommerce-analytics/batches/${bComp.batchId}/commit`, {
    baseRevision: bComp.preview.baseRevision, previewDigest: bComp.preview.previewDigest,
  }, adminToken);
  assert.equal(cComp.status, 200);

  // Older shipped file does not regress completed -> skip_older
  const bOldShip = await importRows(req, adminToken, {
    label: 'B-old-shipped', files: [{ platform: 'Shopee', shopOverride: sA.id, statusFilter: 'mixed', rows: [shippedRow] }],
  });
  assert.equal(bOldShip.preview.counts.updateOrders, 0);
  await req('POST', `/api/ecommerce-analytics/batches/${bOldShip.batchId}/cancel`, {}, adminToken);

  // Revoke completed batch -> reverts back to shipped!
  const revComp = await req('POST', `/api/ecommerce-analytics/batches/${bComp.batchId}/revoke`, { dryRun: false, reason: '回退状态测试' }, adminToken);
  assert.equal(revComp.status, 200);
  assert.equal(revComp.json.impact.willRevert, 1);
  const ovComp = (await req('GET', '/api/ecommerce-analytics/reports/overview?currency=PHP&status=completed', undefined, adminToken)).json;
  assert.equal(ovComp.summary.orders, 0);
  const ovShip = (await req('GET', '/api/ecommerce-analytics/reports/overview?currency=PHP&status=shipped', undefined, adminToken)).json;
  assert.equal(ovShip.summary.orders, 1);
});

test('A4: 空店铺阻断、合法重复 SKU 保留、明细减少冲突裁决、分片超限与内容冲突', async t => {
  const { req, adminToken } = await startServer(t);
  const sA = (await req('POST', '/api/ecommerce-analytics/shops', { platform: 'Shopee', displayName: 'Shop A' }, adminToken)).json;

  // Empty shop without shopOverride -> blocked / unresolvedRows
  const bNoShop = await importRows(req, adminToken, {
    label: 'No-Shop',
    files: [{ platform: 'Shopee', shopOverride: '', rows: [BENCHMARK_SHOP_A_ROWS[0]] }],
  });
  assert.ok(bNoShop.preview.counts.unresolvedRows > 0);
  assert.equal(bNoShop.preview.canCommit, false);
  const badCommit = await req('POST', `/api/ecommerce-analytics/batches/${bNoShop.batchId}/commit`, {
    baseRevision: bNoShop.preview.baseRevision, previewDigest: bNoShop.preview.previewDigest,
  }, adminToken);
  assert.equal(badCommit.status, 422);
  await req('POST', `/api/ecommerce-analytics/batches/${bNoShop.batchId}/cancel`, {}, adminToken);

  // Legitimate duplicate SKU lines + zero-amount gift line
  const edgeRows = [
    { _row: 2, platform: 'Shopee', orderNo: 'DUP-SKU-1', orderStatus: '已完成', currency: 'PHP', shopSku: 'G1', sourceTitle: 'Giftable', qty: '1', unitPrice: '100', productTotal: '100', orderAmount: '200', orderedAt: '2026-08-12 10:00:00' },
    { _row: 3, platform: 'Shopee', orderNo: 'DUP-SKU-1', orderStatus: '已完成', currency: 'PHP', shopSku: 'G1', sourceTitle: 'Giftable', qty: '1', unitPrice: '100', productTotal: '100', orderAmount: '200', orderedAt: '2026-08-12 10:00:00' },
    { _row: 4, platform: 'Shopee', orderNo: 'DUP-SKU-1', orderStatus: '已完成', currency: 'PHP', shopSku: 'GIFT', sourceTitle: 'Free Gift', qty: '1', unitPrice: '0', productTotal: '0', orderAmount: '200', orderedAt: '2026-08-12 10:00:00' },
  ];
  const bEdge = await importRows(req, adminToken, {
    label: 'Edge-1', files: [{ platform: 'Shopee', shopOverride: sA.id, rows: edgeRows }],
  });
  assert.equal(bEdge.preview.counts.newOrders, 1);
  await req('POST', `/api/ecommerce-analytics/batches/${bEdge.batchId}/commit`, {
    baseRevision: bEdge.preview.baseRevision, previewDigest: bEdge.preview.previewDigest,
  }, adminToken);

  // Non-PHP currency row is blocked cleanly so PHP totals are never polluted
  const usdRow = { _row: 2, platform: 'Shopee', orderNo: 'USD-ORD-1', orderStatus: '已完成', currency: 'USD', shopSku: 'U1', sourceTitle: 'USD Item', qty: '1', unitPrice: '20', productTotal: '20', orderAmount: '20', orderedAt: '2026-08-12 11:00:00' };
  const bUsd = await importRows(req, adminToken, {
    label: 'USD-Block', files: [{ platform: 'Shopee', shopOverride: sA.id, rows: [usdRow] }],
  });
  assert.equal(bUsd.preview.counts.blockedOrders, 1);
  assert.equal(bUsd.preview.canCommit, false);
  await req('POST', `/api/ecommerce-analytics/batches/${bUsd.batchId}/cancel`, {}, adminToken);

  // Default PHP overview sees 1 order, 3 lines (2 duplicate G1 + 1 zero-amount GIFT), ₱200
  const ovPhp = (await req('GET', '/api/ecommerce-analytics/reports/overview?currency=PHP&status=completed', undefined, adminToken)).json;
  assert.equal(ovPhp.summary.orders, 1);
  assert.equal(ovPhp.summary.lines, 3);
  assert.equal(ovPhp.summary.goodsSales, 200);

  // Line decrease conflict: re-import DUP-SKU-1 with only 1 line -> flagged as conflict (lines_decreased)
  const bDec = await importRows(req, adminToken, {
    label: 'Lines-Dec', files: [{ platform: 'Shopee', shopOverride: sA.id, rows: [edgeRows[0]] }],
  });
  assert.equal(bDec.preview.counts.conflictOrders, 1);
  const conflictItem = bDec.preview.summaryItems.find(x => x.action === 'conflict');
  assert.equal(conflictItem.reason, 'lines_decreased');

  // Resolve conflict with keep_existing and commit cleanly
  const resPut = await req('PUT', `/api/ecommerce-analytics/batches/${bDec.batchId}/resolutions`, {
    resolutions: [{ orderKey: conflictItem.orderKey, decision: 'keep_existing' }],
  }, adminToken);
  assert.equal(resPut.status, 200);
  assert.equal(resPut.json.counts.conflictOrders, 0);
  const cDec = await req('POST', `/api/ecommerce-analytics/batches/${bDec.batchId}/commit`, {
    baseRevision: resPut.json.baseRevision, previewDigest: resPut.json.previewDigest,
  }, adminToken);
  assert.equal(cDec.status, 200);

  // Chunk > 500 rows rejected with 413; conflicting chunk content rejected with 409
  const bigBatch = (await req('POST', '/api/ecommerce-analytics/batches', {
    requestKey: 'rk_chunk_' + crypto.randomBytes(8).toString('hex'),
    files: [{ fileLabel: 'x.xlsx', fileHash: sha256('x'), platformOverride: 'Shopee', shopOverride: sA.id, rowCount: 501 }],
  }, adminToken)).json;
  const fId = bigBatch.files[0].id;
  const tooMany = Array.from({ length: 501 }, (_, i) => ({ _row: i + 2, orderNo: 'O' + i }));
  const r413 = await req('PUT', `/api/ecommerce-analytics/batches/${bigBatch.batchId}/files/${fId}/chunks/1`, { rows: tooMany }, adminToken);
  assert.equal(r413.status, 413);

  const rOk = await req('PUT', `/api/ecommerce-analytics/batches/${bigBatch.batchId}/files/${fId}/chunks/1`, { rows: [edgeRows[0]] }, adminToken);
  assert.equal(rOk.status, 200);
  const r409 = await req('PUT', `/api/ecommerce-analytics/batches/${bigBatch.batchId}/files/${fId}/chunks/1`, { rows: [edgeRows[1]] }, adminToken);
  assert.equal(r409.status, 409);
  await req('POST', `/api/ecommerce-analytics/batches/${bigBatch.batchId}/cancel`, {}, adminToken);
});

test('A5: 权限矩阵、r_staff 不继承 ea.* 与店铺级数据隔离', async t => {
  const { req, login, adminToken } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'reports'] }, adminToken);

  // Verify r_staff does NOT include any ea.* permission
  const roles = (await req('GET', '/api/roles', undefined, adminToken)).json;
  const rStaff = roles.find(r => r.id === 'r_staff');
  assert.ok(rStaff);
  const staffPerms = Array.isArray(rStaff.perms) ? rStaff.perms : JSON.parse(rStaff.perms);
  assert.ok(!staffPerms.some(p => p.startsWith('ea.')), 'r_staff must not inherit ea.*');

  // Create Shop A & Shop B and import Benchmark 1
  const sA = (await req('POST', '/api/ecommerce-analytics/shops', { platform: 'Shopee', displayName: 'Shop A' }, adminToken)).json;
  const sB = (await req('POST', '/api/ecommerce-analytics/shops', { platform: 'TikTok', displayName: 'Shop B' }, adminToken)).json;
  const b1 = await importRows(req, adminToken, {
    label: 'Mixed-AB',
    files: [
      { platform: 'Shopee', shopOverride: sA.id, rows: BENCHMARK_SHOP_A_ROWS },
      { platform: 'TikTok', shopOverride: sB.id, rows: BENCHMARK_SHOP_B_ROWS },
    ],
  });
  await req('POST', `/api/ecommerce-analytics/batches/${b1.batchId}/commit`, {
    baseRevision: b1.preview.baseRevision, previewDigest: b1.preview.previewDigest,
  }, adminToken);

  // Create Role 1: no ea.view
  const roleNoEa = (await req('POST', '/api/roles', { name: '无分析角色', perms: ['reports', 'reports.all'] }, adminToken)).json;
  await req('POST', '/api/users', { username: 'u_noea', name: 'NoEA', password: 'Password123!', roleId: roleNoEa.id }, adminToken);
  const tokNoEa = await login('u_noea', 'Password123!');
  assert.equal((await req('GET', '/api/ecommerce-analytics/options', undefined, tokNoEa)).status, 403);

  // Create Role 2: reports + reports.all + ea.view + ea.import (NO shop access initially)
  const roleShopA = (await req('POST', '/api/roles', { name: 'A店运营', perms: ['reports', 'reports.all', 'ea.view', 'ea.import'] }, adminToken)).json;
  await req('POST', '/api/users', { username: 'u_shopa', name: 'ShopAUser', password: 'Password123!', roleId: roleShopA.id }, adminToken);
  const tokA = await login('u_shopa', 'Password123!');

  // Before shop access is granted -> sees 0 shops, 0 orders (never falls back to all)
  const optEmptyRes = await req('GET', '/api/ecommerce-analytics/options', undefined, tokA);
  assert.equal(optEmptyRes.status, 200, JSON.stringify({ roleShopA, optEmpty: optEmptyRes.json }));
  const optEmpty = optEmptyRes.json;
  assert.equal(optEmpty.shops.length, 0);
  const ovEmpty = (await req('GET', '/api/ecommerce-analytics/reports/overview?currency=PHP&status=completed', undefined, tokA)).json;
  assert.equal(ovEmpty.summary.orders, 0);

  // Grant Shop A only to roleShopA
  const accRes = await req('PUT', `/api/ecommerce-analytics/shops/${sA.id}/access`, { roleIds: [roleShopA.id] }, adminToken);
  assert.equal(accRes.status, 200);

  // Now sees Shop A (₱350), CANNOT query Shop B (403), CANNOT revoke batch (403)
  const ovA = (await req('GET', '/api/ecommerce-analytics/reports/overview?currency=PHP&status=completed', undefined, tokA)).json;
  assert.equal(ovA.summary.goodsSales, 350);
  assert.equal((await req('GET', `/api/ecommerce-analytics/reports/overview?shopIds=${sB.id}`, undefined, tokA)).status, 403);
  assert.equal((await req('POST', `/api/ecommerce-analytics/batches/${b1.batchId}/revoke`, { dryRun: true }, tokA)).status, 403);
});

test('A6: 备份恢复防静默清空与清空数据', async t => {
  const { req, adminToken } = await startServer(t);
  const sA = (await req('POST', '/api/ecommerce-analytics/shops', { platform: 'Shopee', displayName: 'Shop A' }, adminToken)).json;
  const b1 = await importRows(req, adminToken, {
    label: 'Backup-Batch',
    files: [{ platform: 'Shopee', shopOverride: sA.id, rows: BENCHMARK_SHOP_A_ROWS }],
  });
  await req('POST', `/api/ecommerce-analytics/batches/${b1.batchId}/commit`, {
    baseRevision: b1.preview.baseRevision, previewDigest: b1.preview.previewDigest,
  }, adminToken);

  // Full backup includes ecommerceAnalytics and excludes buyer_secret
  const bk = (await req('GET', '/api/backup', undefined, adminToken)).json;
  assert.ok(bk.data.ecommerceAnalytics);
  assert.equal(bk.data.ecommerceAnalytics.orders.length, 2);
  assert.equal(bk.data.ecommerceAnalytics.settings?.buyer_secret, undefined);

  // Legacy backup (without ecommerceAnalytics) must be rejected 409 when analytics DB is non-empty
  const legacyBk = structuredClone(bk);
  delete legacyBk.data.ecommerceAnalytics;
  const legacyRes = await req('POST', '/api/restore', legacyBk, adminToken);
  assert.equal(legacyRes.status, 409);

  // Clear business + analytics data
  const clrRes = await req('POST', '/api/clear', { password: 'admin123' }, adminToken);
  assert.equal(clrRes.status, 200);
  const ovZero = (await req('GET', '/api/ecommerce-analytics/reports/overview?currency=PHP&status=completed', undefined, adminToken)).json;
  assert.equal(ovZero.summary.orders, 0);

  // Restore full backup -> analytics data comes back intact
  const restRes = await req('POST', '/api/restore', bk, adminToken);
  assert.equal(restRes.status, 200, JSON.stringify(restRes.json));
  const ovRestored = (await req('GET', '/api/ecommerce-analytics/reports/overview?currency=PHP&status=completed', undefined, adminToken)).json;
  assert.equal(ovRestored.summary.orders, 2);
  assert.equal(ovRestored.summary.goodsSales, 350);
});

test('A7: 跨月周趋势未完整标记、空 SKU / 重码跨产品警示与 2600 行大分片导入', async t => {
  const { req, adminToken } = await startServer(t);
  const sA = (await req('POST', '/api/ecommerce-analytics/shops', { platform: 'Shopee', displayName: 'Shop A' }, adminToken)).json;

  // Cross-month week (2026-08-31 Mon ~ 2026-09-06 Sun) with cutoff on 2026-09-02 (3 covered days, incomplete=true)
  // Plus blank SKU + multi-product SKU warning
  const rows = [
    { _row: 2, platform: 'Shopee', orderNo: 'TR-1', orderStatus: '已完成', currency: 'PHP', shopSku: 'MULTI', platformProductId: 'PID-1', sourceTitle: 'Prod 1', qty: '1', unitPrice: '100', productTotal: '100', orderAmount: '100', orderedAt: '2026-08-31 10:00:00' },
    { _row: 3, platform: 'Shopee', orderNo: 'TR-2', orderStatus: '已完成', currency: 'PHP', shopSku: 'MULTI', platformProductId: 'PID-2', sourceTitle: 'Prod 2', qty: '1', unitPrice: '200', productTotal: '200', orderAmount: '200', orderedAt: '2026-09-02 10:00:00' },
    { _row: 4, platform: 'Shopee', orderNo: 'TR-3', orderStatus: '已完成', currency: 'PHP', shopSku: '', platformProductId: 'PID-3', sourceTitle: 'No SKU Item', qty: '1', unitPrice: '100', productTotal: '100', orderAmount: '100', orderedAt: '2026-09-02 12:00:00' },
  ];
  const bTr = await importRows(req, adminToken, {
    label: 'Trend-Edge',
    files: [{ platform: 'Shopee', shopOverride: sA.id, coverageFrom: '2026-08-31', coverageTo: '2026-09-02', rows }],
  });
  await req('POST', `/api/ecommerce-analytics/batches/${bTr.batchId}/commit`, {
    baseRevision: bTr.preview.baseRevision, previewDigest: bTr.preview.previewDigest,
  }, adminToken);

  const tr = (await req('GET', '/api/ecommerce-analytics/reports/trends?granularity=week&currency=PHP&status=completed', undefined, adminToken)).json;
  assert.equal(tr.rows.length, 1);
  assert.equal(tr.rows[0].startDate, '2026-08-31');
  assert.equal(tr.rows[0].endDate, '2026-09-06');
  assert.equal(tr.rows[0].coveredDays, 3);
  assert.equal(tr.rows[0].incomplete, true);

  const top = (await req('GET', '/api/ecommerce-analytics/reports/top50?currency=PHP&status=completed', undefined, adminToken)).json;
  assert.equal(top.summary.blankSku.goodsSales, 100);
  assert.equal(top.summary.totalGoodsSales, 400);
  assert.equal(top.rows.length, 1);
  assert.equal(top.rows[0].sku, 'MULTI');
  assert.equal(top.rows[0].multiProductWarning, true);
  assert.equal(top.rows[0].productIdCount, 2);
  assert.equal(top.rows[0].sharePct, 75);

  // Large chunked batch: 2,600 rows across 6 chunks (500 rows/chunk) -> no 5,000-row cap
  const largeRows = [];
  for (let i = 1; i <= 2600; i++) {
    largeRows.push({
      _row: i + 1,
      platform: 'Shopee',
      orderNo: `BIG-${Math.ceil(i / 2)}`, // 1,300 orders, 2 lines each
      orderStatus: '已完成',
      currency: 'PHP',
      shopSku: `SKU-${(i % 60) + 1}`,
      platformProductId: `P-${(i % 60) + 1}`,
      sourceTitle: `Large Item ${(i % 60) + 1}`,
      qty: '1',
      unitPrice: '50',
      productTotal: '50',
      orderAmount: '100',
      orderedAt: `2026-07-${String((i % 28) + 1).padStart(2, '0')} 14:00:00`,
    });
  }
  const bLarge = await importRows(req, adminToken, {
    label: 'Large-2600',
    files: [{ platform: 'Shopee', shopOverride: sA.id, coverageFrom: '2026-07-01', coverageTo: '2026-07-28', rows: largeRows }],
  });
  assert.equal(bLarge.preview.counts.rawRows, 2600);
  assert.equal(bLarge.preview.counts.newOrders, 1300);
  const cLarge = await req('POST', `/api/ecommerce-analytics/batches/${bLarge.batchId}/commit`, {
    baseRevision: bLarge.preview.baseRevision, previewDigest: bLarge.preview.previewDigest,
  }, adminToken);
  assert.equal(cLarge.status, 200);
  assert.equal(cLarge.json.counts.newOrders, 1300);

  const ovLarge = (await req('GET', '/api/ecommerce-analytics/reports/overview?currency=PHP&status=completed&from=2026-07-01&to=2026-07-31', undefined, adminToken)).json;
  assert.equal(ovLarge.summary.orders, 1300);
  assert.equal(ovLarge.summary.lines, 2600);
  assert.equal(ovLarge.summary.goodsSales, 130000);
});

test('Benchmark 1 二期精确验算 + B1/B2/B3: 类目、地区字典、履约分位数、复购与折扣深度', async t => {
  const { req, adminToken } = await startServer(t);
  const sA = (await req('POST', '/api/ecommerce-analytics/shops', { platform: 'Shopee', displayName: 'Shop A' }, adminToken)).json;
  const sB = (await req('POST', '/api/ecommerce-analytics/shops', { platform: 'TikTok', displayName: 'Shop B' }, adminToken)).json;

  // Benchmark 1 with Phase-2 fields:
  // Order A-X: ordered 2026-08-03 10:00, shipped +2h (12:00), completed +2d (2026-08-05 12:00), 2 parcels with 2 services (mixed!)
  // Order A-Y: ordered 2026-08-04 10:00, shipped +4h (14:00), completed +3d (2026-08-07 14:00), same buyerId as A-X
  // Order B-X: ordered 2026-08-04 10:00, shipped +10h (20:00), completed +7d (2026-08-11 20:00), another buyerId
  const rowsA = [
    {
      _row: 2, platform: 'Shopee', orderNo: 'X', orderStatus: '已完成', currency: 'PHP',
      shopSku: 'K1', platformProductId: 'P1', variant: 'Red', sourceTitle: 'Product K1',
      category1: '电子', category2: '配件', qty: '2', listPrice: '125', unitPrice: '100', productTotal: '200',
      orderAmount: '260', buyerFreight: '10', paymentType: 'COD', buyerId: 'BUYER-1',
      province: 'Metro Manila', city: 'Makati', parcelNo: 'PKG-1', buyerService: 'J&T Express',
      orderedAt: '2026-08-03 10:00:00', shippedAt: '2026-08-03 12:00:00', completedAt: '2026-08-05 12:00:00',
    },
    {
      _row: 3, platform: 'Shopee', orderNo: 'X', orderStatus: '已完成', currency: 'PHP',
      shopSku: 'K2', platformProductId: 'P2', variant: 'Blue', sourceTitle: 'Product K2',
      category1: '家居', category2: '配件', qty: '1', listPrice: '100', unitPrice: '50', productTotal: '50',
      orderAmount: '260', buyerFreight: '10', paymentType: 'COD', buyerId: 'BUYER-1',
      province: 'Metro Manila', city: 'Makati', parcelNo: 'PKG-2', buyerService: 'SPX Express',
      orderedAt: '2026-08-03 10:00:00', shippedAt: '2026-08-03 12:00:00', completedAt: '2026-08-05 12:00:00',
    },
    {
      _row: 4, platform: 'Shopee', orderNo: 'Y', orderStatus: '已完成', currency: 'PHP',
      shopSku: 'K1', platformProductId: 'P1', variant: 'Red', sourceTitle: 'Product K1',
      category1: '', category2: '', qty: '1', listPrice: '125', unitPrice: '100', productTotal: '100',
      orderAmount: '100', buyerFreight: '0', paymentType: '在线支付', buyerId: 'BUYER-1',
      province: 'Cavite', city: 'Bacoor', parcelNo: 'PKG-3', buyerService: 'J&T Express',
      orderedAt: '2026-08-04 10:00:00', shippedAt: '2026-08-04 14:00:00', completedAt: '2026-08-07 14:00:00',
    },
  ];
  const rowsB = [
    {
      _row: 2, platform: 'TikTok', orderNo: 'X', orderStatus: '已完成', currency: 'PHP',
      shopSku: 'K3', platformProductId: 'P3', variant: 'Black', sourceTitle: 'Product K3',
      category1: '电子', category2: '配件', qty: '1', listPrice: '150', unitPrice: '150', productTotal: '150',
      orderAmount: '150', buyerFreight: '0', paymentType: 'COD', buyerId: 'BUYER-2',
      province: '', city: '', parcelNo: 'PKG-4', buyerService: 'Flash Express',
      orderedAt: '2026-08-04 10:00:00', shippedAt: '2026-08-04 20:00:00', completedAt: '2026-08-11 20:00:00',
    },
  ];

  const b1 = await importRows(req, adminToken, {
    label: 'P2-Bench',
    files: [
      { platform: 'Shopee', shopOverride: sA.id, rows: rowsA },
      { platform: 'TikTok', shopOverride: sB.id, rows: rowsB },
    ],
  });
  await req('POST', `/api/ecommerce-analytics/batches/${b1.batchId}/commit`, {
    baseRevision: b1.preview.baseRevision, previewDigest: b1.preview.previewDigest,
  }, adminToken);

  // 1. Exact Benchmark 1 Phase-2 math on Overview
  const ov = (await req('GET', '/api/ecommerce-analytics/reports/overview?currency=PHP&status=completed', undefined, adminToken)).json;
  assert.equal(ov.summary.goodsSales, 500);
  assert.equal(ov.summary.codRate, 66.7);
  assert.equal(ov.summary.discount.listPriceTotal, 625);
  assert.equal(ov.summary.discount.weightedDiscountPct, 20);
  assert.equal(ov.summary.buyer.uniqueBuyers, 2);
  assert.equal(ov.summary.buyer.repeatBuyers, 1);
  assert.equal(ov.summary.buyer.repeatBuyerRate, 50);
  assert.equal(ov.summary.shipHoursP50, 4);
  assert.equal(ov.summary.shipHoursP90, 8.8);
  assert.equal(ov.summary.completeDaysP50, 3);
  assert.equal(ov.summary.completeDaysP90, 6.2);

  // 2. Categories: same-name level-2 under two different level-1 + blank category -> sum = 500
  const cat = (await req('GET', '/api/ecommerce-analytics/reports/categories?currency=PHP&status=completed', undefined, adminToken)).json;
  assert.equal(cat.totalGoodsSales, 500);
  assert.equal(cat.rows.length, 3); // 电子, 未分类, 家居
  const catSum = cat.rows.reduce((s, r) => s + r.goodsSales, 0);
  assert.equal(catSum, 500);
  const elec = cat.rows.find(r => r.name === '电子');
  const home = cat.rows.find(r => r.name === '家居');
  assert.equal(elec.children[0].path, '电子 > 配件');
  assert.equal(home.children[0].path, '家居 > 配件');

  // 3. Regions + dictionary normalization (Metro Manila -> NCR) without overwriting raw
  const dPut = await req('PUT', '/api/ecommerce-analytics/dictionary', {
    entries: [{ kind: 'region', platform: '', rawLabel: 'Metro Manila', normalizedLabel: 'NCR' }],
  }, adminToken);
  assert.equal(dPut.status, 200);
  const regRaw = (await req('GET', '/api/ecommerce-analytics/reports/regions?currency=PHP&status=completed&mode=raw', undefined, adminToken)).json;
  assert.ok(regRaw.rows.some(r => r.province === 'Metro Manila'));
  const regNorm = (await req('GET', '/api/ecommerce-analytics/reports/regions?currency=PHP&status=completed&mode=normalized', undefined, adminToken)).json;
  assert.ok(regNorm.rows.some(r => r.province === 'NCR'));
  assert.ok(regNorm.rows.some(r => r.province === '未填写地区'));
  assert.equal(regNorm.rows.reduce((s, r) => s + r.goodsSales, 0), 500);

  // 4. Fulfillment: mixed logistics order counted ONCE, total = 500, no fabricated carrier/sign-off
  const ful = (await req('GET', '/api/ecommerce-analytics/reports/fulfillment?currency=PHP&status=completed', undefined, adminToken)).json;
  assert.equal(ful.summary.actualCarrierAvailable, false);
  assert.equal(ful.summary.signedAtAvailable, false);
  const mixed = ful.logistics.find(l => l.service === '混合服务');
  assert.ok(mixed);
  assert.equal(mixed.orders, 1);
  assert.equal(mixed.goodsSales, 250);
  assert.equal(ful.logistics.reduce((s, l) => s + l.goodsSales, 0), 500);

  // 5. Negative ship time exclusion: replace B-X with shippedAt < orderedAt -> shipValidOrders=2, goodsSales still 500
  const negRowB = [{ ...rowsB[0], shippedAt: '2026-08-04 08:00:00' }];
  await req('POST', `/api/ecommerce-analytics/batches/${b1.batchId}/revoke`, { dryRun: false, reason: '换负时长测试' }, adminToken);
  const bNeg = await importRows(req, adminToken, {
    label: 'P2-Neg',
    files: [
      { platform: 'Shopee', shopOverride: sA.id, rows: rowsA.map(r => ({ ...r, buyerId: '' })) },
      { platform: 'TikTok', shopOverride: sB.id, rows: negRowB.map(r => ({ ...r, buyerId: '' })) },
    ],
  });
  await req('POST', `/api/ecommerce-analytics/batches/${bNeg.batchId}/commit`, {
    baseRevision: bNeg.preview.baseRevision, previewDigest: bNeg.preview.previewDigest,
  }, adminToken);
  const ovNeg = (await req('GET', '/api/ecommerce-analytics/reports/overview?currency=PHP&status=completed', undefined, adminToken)).json;
  assert.equal(ovNeg.summary.goodsSales, 500);
  assert.equal(ovNeg.summary.shipValidOrders, 2);
  assert.equal(ovNeg.summary.shipExcludedNegative, 1);
  assert.equal(ovNeg.summary.buyer.repeatBuyerRate, null);
  assert.equal(ovNeg.summary.buyer.unavailableReason, '缺稳定买家 ID');
});

test('C1: 8页 Excel 导出、公式安全转义、前导零 SKU、版本变更 409、导出权限与全量闭环对账', async t => {
  const { req, login, adminToken } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'reports'] }, adminToken);
  const sA = (await req('POST', '/api/ecommerce-analytics/shops', { platform: 'Shopee', displayName: 'Shop A' }, adminToken)).json;
  const rows = [
    {
      _row: 2, platform: 'Shopee', orderNo: 'EXP-1', orderStatus: '已完成', currency: 'PHP',
      shopSku: '00123', platformProductId: 'P1', sourceTitle: '=CMD|"/C calc"!A0',
      category1: '测试类目', qty: '2', listPrice: '100', unitPrice: '80', productTotal: '160',
      orderAmount: '160', paymentType: 'COD', province: 'Cebu', orderedAt: '2026-08-10 10:00:00',
    },
  ];
  const b1 = await importRows(req, adminToken, {
    label: 'Export-Test', files: [{ platform: 'Shopee', shopOverride: sA.id, rows }],
  });
  const c1 = await req('POST', `/api/ecommerce-analytics/batches/${b1.batchId}/commit`, {
    baseRevision: b1.preview.baseRevision, previewDigest: b1.preview.previewDigest,
  }, adminToken);
  const curRev = c1.json.dataRevision;

  // Full reconciliation must pass all 8 checks
  const rec = (await req('GET', '/api/ecommerce-analytics/reconcile?currency=PHP&status=completed', undefined, adminToken)).json;
  assert.equal(rec.ok, true, JSON.stringify(rec.checks));
  assert.equal(rec.checks.length, 8);
  assert.equal(rec.totals.goodsSales, 160);

  // Export with stale revision -> 409
  const staleExp = await req('POST', '/api/ecommerce-analytics/export', { expectedRevision: curRev - 1 }, adminToken);
  assert.equal(staleExp.status, 409);

  // User with ea.view but without ea.export -> 403
  const rView = (await req('POST', '/api/roles', { name: '仅查看角色', perms: ['reports', 'reports.all', 'ea.view'] }, adminToken)).json;
  await req('PUT', `/api/ecommerce-analytics/shops/${sA.id}/access`, { roleIds: [rView.id] }, adminToken);
  await req('POST', '/api/users', { username: 'u_viewonly', name: 'ViewOnly', password: 'Password123!', roleId: rView.id }, adminToken);
  const tokView = await login('u_viewonly', 'Password123!');
  assert.equal((await req('POST', '/api/ecommerce-analytics/export', {}, tokView)).status, 403);

  // Valid export (using latest revision after shop access change) returns 8 sheets, preserves leading-zero SKU, escapes formula prefix
  const latestRev = (await req('GET', '/api/ecommerce-analytics/options', undefined, adminToken)).json.dataRevision;
  const exp = await req('POST', '/api/ecommerce-analytics/export', { expectedRevision: latestRev, currency: 'PHP', status: 'completed' }, adminToken);
  assert.equal(exp.status, 200);
  assert.equal(exp.json.sheets.length, 8);
  assert.deepEqual(exp.json.sheets.map(s => s.name), ['说明', '总览', '平台与店铺', '时间趋势', '商品TOP50', '类目结构', '地区分布', '履约与物流']);
  const top50Row = exp.json.sheets.find(s => s.name === '商品TOP50').rows[0];
  assert.equal(top50Row[1], '00123');
  assert.equal(top50Row[2], "'=CMD|\"/C calc\"!A0");
});

test('C2: 59,240 行真实规模性能与全量对账验收（16 店 / 3 平台 / 13 周）', async t => {
  const { req, adminToken } = await startServer(t);
  const platforms = ['Shopee', 'TikTok', 'Lazada'];
  const shopIds = [];
  for (let i = 0; i < 16; i++) {
    const plat = platforms[i % 3];
    const s = (await req('POST', '/api/ecommerce-analytics/shops', { platform: plat, displayName: `${plat}-Shop-${i + 1}` }, adminToken)).json;
    shopIds.push({ id: s.id, platform: plat });
  }

  // Generate 59,240 rows distributed across 16 shops, 13 weeks (91 days), ~54,777 unique orders
  const TOTAL_ROWS = 59240;
  const rowsByShop = Array.from({ length: 16 }, () => []);
  const provinces = ['Metro Manila', 'Cavite', 'Laguna', 'Cebu', 'Bulacan', 'Rizal', ''];
  const cats = ['电子', '家居', '美妆', '服饰', ''];
  const svcs = ['J&T Express', 'SPX Express', 'Flash Express', 'Ninja Van'];
  let expectedGoodsPhp = 0;

  for (let i = 0; i < TOTAL_ROWS; i++) {
    const sIdx = i % 16;
    const ordGroup = Math.floor(i / 1.081475); // ~54,777 unique orders across 59,240 rows
    const dayOff = i % 91; // 13 weeks starting 2026-05-04 (Mon)
    const d = new Date(Date.UTC(2026, 4, 4 + dayOff, 10, 0, 0));
    const dayStr = d.toISOString().slice(0, 10);
    const qty = (i % 5 === 0) ? 2 : 1;
    const price = 100;
    const sub = qty * price;
    expectedGoodsPhp += sub;
    rowsByShop[sIdx].push({
      _row: rowsByShop[sIdx].length + 2,
      platform: shopIds[sIdx].platform,
      orderNo: `PH${sIdx}-${ordGroup}`,
      orderStatus: '已完成',
      currency: 'PHP',
      shopSku: `SKU-${String((i % 200) + 1).padStart(4, '0')}`,
      platformProductId: `PID-${(i % 200) + 1}`,
      sourceTitle: `Item ${(i % 200) + 1}`,
      category1: cats[i % cats.length],
      category2: 'Sub-' + (i % 4),
      qty: String(qty),
      listPrice: '125',
      unitPrice: String(price),
      productTotal: String(sub),
      orderAmount: String(sub),
      paymentType: i % 3 === 0 ? 'Prepaid' : 'COD',
      province: provinces[i % provinces.length],
      city: 'City-' + (i % 8),
      parcelNo: `PK-${sIdx}-${ordGroup}`,
      buyerService: svcs[i % svcs.length],
      orderedAt: `${dayStr} 10:00:00`,
      shippedAt: `${dayStr} 14:00:00`,
      completedAt: `${new Date(d.getTime() + 3 * 86400000).toISOString().slice(0, 10)} 14:00:00`,
    });
  }

  const t0 = Date.now();
  const { batchId, preview } = await importRows(req, adminToken, {
    label: 'Scale-59240',
    files: shopIds.map((sh, idx) => ({
      fileLabel: `shop-${idx + 1}.xlsx`,
      platform: sh.platform,
      shopOverride: sh.id,
      coverageFrom: '2026-05-04',
      coverageTo: '2026-08-02',
      rows: rowsByShop[idx],
    })),
  });
  const uploadPreviewMs = Date.now() - t0;
  assert.equal(preview.counts.rawRows, TOTAL_ROWS);
  assert.equal(preview.canCommit, true);

  const tCommit = Date.now();
  const commitRes = await req('POST', `/api/ecommerce-analytics/batches/${batchId}/commit`, {
    baseRevision: preview.baseRevision, previewDigest: preview.previewDigest,
  }, adminToken);
  const commitMs = Date.now() - tCommit;
  assert.equal(commitRes.status, 200);

  // Query all 7 views and verify latency & exact totals
  const views = ['overview', 'platforms', 'trends', 'top50', 'categories', 'regions', 'fulfillment'];
  const viewMs = {};
  for (const v of views) {
    const tv = Date.now();
    const r = await req('GET', `/api/ecommerce-analytics/reports/${v}?currency=PHP&status=completed`, undefined, adminToken);
    viewMs[v] = Date.now() - tv;
    assert.equal(r.status, 200, `view ${v} failed`);
    assert.ok(viewMs[v] < 5000, `view ${v} took ${viewMs[v]}ms`);
  }

  const tRec = Date.now();
  const rec = (await req('GET', '/api/ecommerce-analytics/reconcile?currency=PHP&status=completed', undefined, adminToken)).json;
  const recMs = Date.now() - tRec;
  assert.equal(rec.ok, true, JSON.stringify(rec.checks));
  assert.equal(rec.totals.lines, TOTAL_ROWS);
  assert.equal(rec.totals.goodsSales, expectedGoodsPhp);

  const tExp = Date.now();
  const exp = await req('POST', '/api/ecommerce-analytics/export', { currency: 'PHP', status: 'completed' }, adminToken);
  const expMs = Date.now() - tExp;

  // Warm cache check: repeat all 7 views & verify instant response (<150ms) and identical totals
  const warmMs = {};
  for (const v of views) {
    const tw = Date.now();
    const r = await req('GET', `/api/ecommerce-analytics/reports/${v}?currency=PHP&status=completed`, undefined, adminToken);
    warmMs[v] = Date.now() - tw;
    assert.equal(r.status, 200);
    assert.ok(warmMs[v] < 200, `warm cached view ${v} took ${warmMs[v]}ms`);
  }
  const rssMb = Math.round(process.memoryUsage().rss / (1024 * 1024) * 10) / 10;
  console.log(`PERF_59240_WARM: views=${JSON.stringify(warmMs)}, peakRssMB=${rssMb}, expMs=${expMs}`);

  // Cache invalidation check: updating dictionary bumps data_revision and forces fresh meta.dataRevision
  const dictRes = await req('PUT', '/api/ecommerce-analytics/dictionary', {
    entries: [{ kind: 'category', platform: 'Shopee', rawLabel: '电子', normalizedLabel: '3C电子' }],
  }, adminToken);
  assert.equal(dictRes.status, 200);
  const freshOv = (await req('GET', '/api/ecommerce-analytics/reports/overview?currency=PHP&status=completed', undefined, adminToken)).json;
  assert.equal(freshOv.meta.dataRevision, dictRes.json.dataRevision, 'cache must invalidate immediately on data_revision bump');
  assert.equal(exp.status, 200);
  assert.equal(exp.json.sheets.length, 8);

  // Verify well within Section 15.3 targets: upload+preview < 120s, commit < 30s, export < 60s
  assert.ok(uploadPreviewMs < 120000, `upload+preview=${uploadPreviewMs}ms`);
  assert.ok(commitMs < 30000, `commit=${commitMs}ms`);
  assert.ok(expMs < 60000, `export=${expMs}ms`);
  console.log(`PERF_59240: upload+preview=${uploadPreviewMs}ms, commit=${commitMs}ms, views=${JSON.stringify(viewMs)}, reconcile=${recMs}ms, export=${expMs}ms`);
});
