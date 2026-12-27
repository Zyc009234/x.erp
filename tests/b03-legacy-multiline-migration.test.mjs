import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

async function bootServer(serverPath, dataDir, extraEnv = {}) {
  const port = 24200 + Math.floor(Math.random() * 600);
  const child = spawn(process.execPath, [serverPath, '--data', dataDir, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, TZ: 'Asia/Shanghai', XERP_NO_DEMO: '1', XERP_ADMIN_PASSWORD: 'TestPassword123!', ...extraEnv },
    stdio: 'ignore',
  });
  const url = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try { if ((await fetch(`${url}/api/ping`)).ok) { ready = true; break; } } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  if (!ready) {
    child.kill('SIGTERM');
    throw new Error(`server failed to start: ${serverPath}`);
  }
  const api = async (method, p, body, tok = '') => {
    const r = await fetch(`${url}${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: `Bearer ${tok}` } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await r.json().catch(() => ({}));
    return { status: r.status, data };
  };
  const login = await api('POST', '/api/login', { username: 'admin', password: 'TestPassword123!' });
  assert.equal(login.status, 200, JSON.stringify(login.data));
  const token = login.data.token;
  const ok = async (method, p, body, tok = token) => {
    const r = await api(method, p, body, tok);
    assert.equal(r.status, 200, `${method} ${p} -> ${r.status} ${JSON.stringify(r.data)}`);
    return r.data;
  };
  const close = async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await new Promise(r => {
        child.once('exit', r);
        setTimeout(r, 1500);
      });
    }
  };
  return { url, token, api: (m, p, b, t = token) => api(m, p, b, t), ok, close };
}

test('B-03 legacy migration: true fb47dc6 v3.1.0 multi-line bundle partial return upgraded in-place blocks duplicate B1 and allows B2', async t => {
  const hasFb = spawnSync('git', ['cat-file', '-e', 'fb47dc6:src/server.js'], { cwd: rootDir }).status === 0;
  if (!hasFb) {
    t.skip('git commit fb47dc6 not present in this checkout');
    return;
  }
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-b03-mig-'));
  const oldSrcDir = path.join(tmpRoot, 'old-app');
  const dataDir = path.join(tmpRoot, 'data');
  fs.mkdirSync(oldSrcDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  // Extract true released v3.1.0 (fb47dc6) src/ using git archive
  const tar = spawnSync('git', ['archive', 'fb47dc6', 'src'], { cwd: rootDir, maxBuffer: 64 * 1024 * 1024 });
  assert.equal(tar.status, 0, 'git archive fb47dc6 src failed');
  const ext = spawnSync('tar', ['-xf', '-', '-C', oldSrcDir], { input: tar.stdout });
  assert.equal(ext.status, 0, 'tar extract failed');

  let oldSrv = null, newSrv = null;
  try {
    // 1) Boot historical v3.1.0 (fb47dc6)
    oldSrv = await bootServer(path.join(oldSrcDir, 'src/server.js'), dataDir);
    await oldSrv.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'bom'] });
    const wh = (await oldSrv.ok('GET', '/api/data')).data.warehouses[0].id;
    const comp = await oldSrv.ok('POST', '/api/products', { sku: 'C-MIG', name: '子件M', unit: '个', cost: 10, price: 20, batch: 1 });
    await oldSrv.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-27', wh,
      items: [
        { productId: comp.id, qty: 1, price: 10, batchNo: 'A1', expDate: '2028-01-01' },
        { productId: comp.id, qty: 1, price: 10, batchNo: 'A2', expDate: '2028-01-02' },
        { productId: comp.id, qty: 1, price: 12, batchNo: 'B1', expDate: '2028-01-03' },
        { productId: comp.id, qty: 1, price: 12, batchNo: 'B2', expDate: '2028-01-04' },
      ],
    });
    const bnd = await oldSrv.ok('POST', '/api/products', { sku: 'B-MIG', name: '套餐M', unit: '套', cost: 10, price: 100, isBundle: true });
    await oldSrv.ok('PUT', `/api/products/${bnd.id}/bom`, { lines: [{ productId: comp.id, qty: 1 }] });
    const cust = await oldSrv.ok('POST', '/api/customers', { name: '迁移客户', phone: '13800008888' });

    // Sales order with TWO lines of the SAME bundle (2 qty each): line 0 -> A1/A2, line 1 -> B1/B2
    const so = await oldSrv.ok('POST', '/api/orders/sales', {
      partyId: cust.id, date: '2026-12-27', wh,
      items: [
        { productId: bnd.id, qty: 2, price: 100 },
        { productId: bnd.id, qty: 2, price: 100 },
      ],
    });
    await oldSrv.ok('POST', `/api/orders/sales/${so.id}/ship`, { wh });

    // Verify line 0 shipped A1/A2 and line 1 shipped B1/B2
    const oldShipDocs = (await oldSrv.ok('GET', '/api/data')).data.stockDocs.filter(d => d.dir === 'out' && d.srcOrderId === so.id);
    assert.equal(oldShipDocs.length, 1);

    // On old v3.1.0: create ONE partial return SR1 with TWO lines (srcLine 0 -> qty 1, srcLine 1 -> qty 1)
    const sr1 = await oldSrv.ok('POST', '/api/orders/salesReturn', {
      srcId: so.id, partyId: cust.id, date: '2026-12-27', wh,
      items: [
        { productId: bnd.id, qty: 1, price: 100, srcLine: 0 },
        { productId: bnd.id, qty: 1, price: 100, srcLine: 1 },
      ],
    });
    // Record returned A1 on line 0 and B1 on line 1 (exact old v3.1.0 format: distinct sourceLineId, NO origSalesLineId/Idx)
    const sr1Post = await oldSrv.api('POST', `/api/orders/salesReturn/${sr1.id}/post`, {
      wh, note: '旧版部分退货',
    });
    if (sr1Post.status !== 200) {
      // Old v3.1.0 may require explicit batches via bundleBatchAlloc or accept default
      await oldSrv.ok('POST', `/api/orders/salesReturn/${sr1.id}/post`, {
        wh, note: '旧版部分退货',
        bundleBatchAlloc: {
          0: { [comp.id]: [{ no: 'A1', expDate: '2028-01-01', qty: 1 }] },
          1: { [comp.id]: [{ no: 'B1', expDate: '2028-01-03', qty: 1 }] },
        },
      });
    }
    // Check old v3.1.0 created SR1 stockDoc WITHOUT origSalesLineId/origSalesLineIdx and WITH distinct sourceLineIds
    const dOld = (await oldSrv.ok('GET', '/api/data')).data;
    const sr1Doc = dOld.stockDocs.find(d => d.srcOrderKind === 'salesReturn' && d.srcOrderId === sr1.id);
    assert.ok(sr1Doc, 'SR1 stockDoc missing');
    assert.equal(sr1Doc.items.length, 2);
    assert.notEqual(sr1Doc.items[0].sourceLineId, sr1Doc.items[1].sourceLineId);
    assert.equal(sr1Doc.items[0].origSalesLineId, undefined, 'old v3.1.0 must not have origSalesLineId');
    assert.equal(sr1Doc.items[1].origSalesLineIdx, undefined, 'old v3.1.0 must not have origSalesLineIdx');
    const oldRetBatch0 = sr1Doc.items[0].batches?.[0]?.no;
    const oldRetBatch1 = sr1Doc.items[1].batches?.[0]?.no;
    await oldSrv.close(); oldSrv = null;

    // 2) Upgrade in-place: boot CURRENT src/server.js on the SAME dataDir
    newSrv = await bootServer(path.join(rootDir, 'src/server.js'), dataDir);
    const sr2 = await newSrv.ok('POST', '/api/orders/salesReturn', {
      srcId: so.id, partyId: cust.id, date: '2026-12-27', wh,
      items: [{ productId: bnd.id, qty: 1, price: 100, srcLine: 1 }],
    });

    // Determine which batch line 1 shipped & already returned on v3.1.0
    const dMid = (await newSrv.ok('GET', '/api/data')).data;
    const shipDoc = dMid.stockDocs.find(d => d.dir === 'out' && d.srcOrderId === so.id);
    const line1ShipBatches = shipDoc.items.find(it => it.sourceLineId === so.items[1].lineId).batches.map(b => b.no);
    const alreadyReturnedOnLine1 = oldRetBatch1;
    const expectedRemOnLine1 = line1ShipBatches.find(n => n !== alreadyReturnedOnLine1);
    assert.ok(alreadyReturnedOnLine1 && expectedRemOnLine1, `unexpected line 1 batches: shipped=${line1ShipBatches}, ret=${oldRetBatch1}, ret0=${oldRetBatch0}`);

    // GET bundle-batch-options MUST list ONLY the remaining unreturned batch on line 1 (NOT alreadyReturnedOnLine1!)
    const optRes = await newSrv.ok('GET', `/api/orders/salesReturn/${sr2.id}/bundle-batch-options`);
    assert.equal(optRes.lines.length, 1);
    const availNos = optRes.lines[0].components[0].remBatches.map(b => b.no);
    assert.deepEqual(availNos, [expectedRemOnLine1], `expected ONLY ${expectedRemOnLine1}, got ${JSON.stringify(availNos)}`);

    // Attempting to re-return alreadyReturnedOnLine1 MUST fail 409 with zero mutation
    const badPost = await newSrv.api('POST', `/api/orders/salesReturn/${sr2.id}/post`, {
      wh, note: '尝试重复退旧版已退批次',
      bundleBatchAlloc: { 0: { [comp.id]: [{ no: alreadyReturnedOnLine1, qty: 1 }] } },
    });
    assert.equal(badPost.status, 409, JSON.stringify(badPost.data));
    let dCheck = (await newSrv.ok('GET', '/api/data')).data;
    assert.equal(dCheck.products.find(p => p.id === comp.id).stock, 2);
    assert.equal(dCheck.salesReturns.find(r => r.id === sr2.id).status, '待入库');

    // Returning expectedRemOnLine1 MUST succeed 200; re-posting already-posted return MUST reject cleanly (no double-entry)
    const okPayload = {
      idempotencyKey: 'b03-mig-sr2-ok-key',
      wh, note: '正确退回剩余批次',
      bundleBatchAlloc: { 0: { [comp.id]: [{ no: expectedRemOnLine1, qty: 1 }] } },
    };
    const posted1 = await newSrv.ok('POST', `/api/orders/salesReturn/${sr2.id}/post`, okPayload);
    assert.equal(posted1.status, '已入库');
    const replay = await newSrv.api('POST', `/api/orders/salesReturn/${sr2.id}/post`, okPayload);
    assert.equal(replay.status, 400);

    dCheck = (await newSrv.ok('GET', '/api/data')).data;
    assert.equal(dCheck.products.find(p => p.id === comp.id).stock, 3);
    const activeBatches = dCheck.batches.filter(b => b.productId === comp.id && b.qty > 0).map(b => [b.no, b.qty]).sort();
    const expectedSet = [[oldRetBatch0, 1], [alreadyReturnedOnLine1, 1], [expectedRemOnLine1, 1]].sort();
    assert.deepEqual(activeBatches, expectedSet);
  } finally {
    if (oldSrv) await oldSrv.close();
    if (newSrv) await newSrv.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('B-03 resolver parity: unique-candidate fallback resolves cleanly and multi-line ambiguity returns 409 on both GET options and POST', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-b03-amb-'));
  const dataDir = path.join(tmpRoot, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  let srv = null;
  try {
    srv = await bootServer(path.join(rootDir, 'src/server.js'), dataDir);
    await srv.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'bom'] });
    const wh = (await srv.ok('GET', '/api/data')).data.warehouses[0].id;
    const comp = await srv.ok('POST', '/api/products', { sku: 'C-AMB', name: '子件A', unit: '个', cost: 10, price: 20, batch: 1 });
    await srv.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-27', wh,
      items: [
        { productId: comp.id, qty: 1, price: 10, batchNo: 'A1', expDate: '2028-01-01' },
        { productId: comp.id, qty: 1, price: 10, batchNo: 'A2', expDate: '2028-01-02' },
        { productId: comp.id, qty: 1, price: 12, batchNo: 'B1', expDate: '2028-01-03' },
        { productId: comp.id, qty: 1, price: 12, batchNo: 'B2', expDate: '2028-01-04' },
      ],
    });
    const bnd = await srv.ok('POST', '/api/products', { sku: 'B-AMB', name: '套餐A', unit: '套', cost: 10, price: 100, isBundle: true });
    await srv.ok('PUT', `/api/products/${bnd.id}/bom`, { lines: [{ productId: comp.id, qty: 1 }] });
    const cust = await srv.ok('POST', '/api/customers', { name: '歧义测试客', phone: '13800009999' });
    const so = await srv.ok('POST', '/api/orders/sales', {
      partyId: cust.id, date: '2026-12-27', wh,
      items: [
        { productId: bnd.id, qty: 2, price: 100 },
        { productId: bnd.id, qty: 2, price: 100 },
      ],
    });
    await srv.ok('POST', `/api/orders/sales/${so.id}/ship`, { wh });

    // Create SR1 returning srcLine 0 AND srcLine 1 (2 lines)
    const sr1 = await srv.ok('POST', '/api/orders/salesReturn', {
      srcId: so.id, partyId: cust.id, date: '2026-12-27', wh,
      items: [
        { productId: bnd.id, qty: 1, price: 100, srcLine: 0 },
        { productId: bnd.id, qty: 1, price: 100, srcLine: 1 },
      ],
    });
    await srv.ok('POST', `/api/orders/salesReturn/${sr1.id}/post`, {
      wh, note: '先退两行各1',
      bundleBatchAlloc: {
        0: { [comp.id]: [{ no: 'A1', expDate: '2028-01-01', qty: 1 }] },
        1: { [comp.id]: [{ no: 'B1', expDate: '2028-01-03', qty: 1 }] },
      },
    });
    const sr2 = await srv.ok('POST', '/api/orders/salesReturn', {
      srcId: so.id, partyId: cust.id, date: '2026-12-27', wh,
      items: [{ productId: bnd.id, qty: 1, price: 100, srcLine: 1 }],
    });

    // Restart with stripped origSalesLineId/Idx AND missing sourceLineId -> ambiguous multi-line prior return!
    const sr1DocId = (await srv.ok('GET', '/api/data')).data.stockDocs.find(d => d.srcOrderKind === 'salesReturn' && d.srcOrderId === sr1.id).id;
    await srv.close(); srv = null;

    const db = new DatabaseSync(path.join(dataDir, 'erp.db'));
    const row = db.prepare('SELECT data FROM docs WHERE col = ? AND id = ?').get('stockDocs', sr1DocId);
    const doc = JSON.parse(row.data);
    doc.items.forEach(it => { delete it.origSalesLineId; delete it.origSalesLineIdx; delete it.sourceLineId; });
    db.prepare('UPDATE docs SET data = ? WHERE col = ? AND id = ?').run(JSON.stringify(doc), 'stockDocs', sr1DocId);
    db.close();

    srv = await bootServer(path.join(rootDir, 'src/server.js'), dataDir);
    const ambGet = await srv.api('GET', `/api/orders/salesReturn/${sr2.id}/bundle-batch-options`);
    const ambPost = await srv.api('POST', `/api/orders/salesReturn/${sr2.id}/post`, {
      wh, note: '歧义测试',
      bundleBatchAlloc: { 0: { [comp.id]: [{ no: 'B2', expDate: '2028-01-04', qty: 1 }] } },
    });
    assert.equal(ambGet.status, 409, 'GET bundle-batch-options must reject ambiguous legacy mapping with 409');
    assert.equal(ambPost.status, 409, 'POST salesReturn post must reject ambiguous legacy mapping with 409');

    // Also verify unique-candidate fallback when prior return has ONLY ONE srcLine candidate (no exact sourceLineId)
    await srv.close(); srv = null;
    const db2 = new DatabaseSync(path.join(dataDir, 'erp.db'));
    const sr1Row = db2.prepare('SELECT data FROM docs WHERE col = ? AND id = ?').get('salesReturns', sr1.id);
    const sr1Obj = JSON.parse(sr1Row.data);
    sr1Obj.items = [sr1Obj.items[1]]; // single candidate: srcLine=1
    db2.prepare('UPDATE docs SET data = ? WHERE col = ? AND id = ?').run(JSON.stringify(sr1Obj), 'salesReturns', sr1.id);
    const dRow = db2.prepare('SELECT data FROM docs WHERE col = ? AND id = ?').get('stockDocs', sr1DocId);
    const dObj = JSON.parse(dRow.data);
    dObj.items = [dObj.items[1]]; // single item returned B1 without sourceLineId/origSalesLine*
    db2.prepare('UPDATE docs SET data = ? WHERE col = ? AND id = ?').run(JSON.stringify(dObj), 'stockDocs', sr1DocId);
    db2.close();

    srv = await bootServer(path.join(rootDir, 'src/server.js'), dataDir);
    const uniqGet = await srv.ok('GET', `/api/orders/salesReturn/${sr2.id}/bundle-batch-options`);
    assert.deepEqual(uniqGet.lines[0].components[0].remBatches.map(b => b.no), ['B2']);
  } finally {
    if (srv) await srv.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
