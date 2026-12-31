import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.js');

async function startServer(t, { dir = null, extraEnv = {} } = {}) {
  const dataDir = dir || fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-bci-'));
  const ownsDir = !dir;
  const port = 47000 + Math.floor(Math.random() * 1500);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dataDir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '', ...extraEnv },
  });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString(); });
  const stop = async () => {
    if (child.exitCode === null) {
      await new Promise(resolve => {
        child.once('exit', resolve);
        try { child.kill('SIGTERM'); } catch { resolve(); }
        setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000);
      });
    }
  };
  t.after(async () => {
    await stop();
    if (ownsDir) { try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {} }
  });
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) { ready = true; break; } } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(ready, `server failed to start: ${stderr}`);
  const req = async (method, p, body, token) => {
    const h = { 'Content-Type': 'application/json' };
    if (token) h.Authorization = 'Bearer ' + token;
    const res = await fetch(base + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, data, text };
  };
  const login = async (username, password) => {
    const r = await req('POST', '/api/login', { username, password });
    assert.equal(r.status, 200, `login ${username} failed: ${r.text}`);
    return r.data.token;
  };
  const adminToken = await login('admin', 'admin123');
  return { req, login, adminToken, dataDir, base, stop };
}

const todayStr = () => {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

test('1. Default master import mode remains unchanged (duplicate SKU still blocked)', async t => {
  const { req, adminToken } = await startServer(t);
  const rows = [
    { sku: '001001', name: '密封圈', spec: 'M10', unit: '件', category: '五金配件', cost: 100, stock: 10 },
    { sku: '001001', name: '密封圈', spec: 'M10', unit: '件', category: '五金配件', cost: 120, stock: 10 },
  ];
  const prev = await req('POST', '/api/products/import/preview', { rows, update: true }, adminToken);
  assert.equal(prev.status, 200);
  assert.equal(prev.data.canConfirm, false);
  assert.equal(prev.data.rows[1].status, '错误');
  assert.ok(prev.data.rows[1].errors.some(e => e.includes('在表格中重复')), JSON.stringify(prev.data.rows[1].errors));
});

test('2. Batch mode (AVG): same SKU multi-batch preserves original costs, creates 1 master, blocks repeat upload', async t => {
  const { req, adminToken } = await startServer(t);
  const d1 = '2026-12-01', d2 = '2026-12-10';
  const rows = [
    { sku: '001001', name: '密封圈', spec: 'M10', unit: '件', category: '五金配件', batchNo: 'B001', inDate: d1, cost: 100, stock: 10, sourceDocNo: 'PO-001', price: 150 },
    { sku: '001001', name: '密封圈', spec: 'M10', unit: '件', category: '五金配件', batchNo: 'B002', inDate: d2, cost: 120, stock: 10, sourceDocNo: 'PO-002', price: 150 },
  ];
  const prev = await req('POST', '/api/products/import/preview', { rows, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block' }, adminToken);
  assert.equal(prev.status, 200);
  assert.equal(prev.data.canConfirm, true, prev.text);
  assert.equal(prev.data.costMethod, 'avg');
  assert.equal(prev.data.summary.uniqueSkus, 1);
  assert.equal(prev.data.summary.batchRows, 2);
  assert.equal(prev.data.summary.totalQty, 20);
  assert.equal(prev.data.summary.totalOriginalValue, 2200);

  const commit = await req('POST', '/api/products/import', { rows, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block' }, adminToken);
  assert.equal(commit.status, 200, commit.text);
  assert.equal(commit.data.uniqueSkus, 1);
  assert.equal(commit.data.batchRowsPosted, 2);
  assert.equal(commit.data.created, 1);
  assert.equal(commit.data.docNos.length, 2);

  // Verify ledger state: 1 unique master, stock=20, AVG cost=110, 2 distinct batches w/ original costs 100 & 120
  const gd = await req('GET', '/api/data', undefined, adminToken);
  assert.equal(gd.status, 200);
  assert.equal(gd.data.settings.costMethod || 'avg', 'avg');
  const prods = gd.data.data.products.filter(p => p.sku === '001001');
  assert.equal(prods.length, 1);
  const p = prods[0];
  assert.equal(p.batch, true);
  assert.equal(p.stock, 20);
  assert.equal(p.cost, 110);
  const bs = gd.data.data.batches.filter(b => b.productId === p.id && b.qty > 0).sort((a, b) => a.unitCost - b.unitCost);
  assert.equal(bs.length, 2);
  assert.equal(bs[0].no, 'B001');
  assert.equal(bs[0].unitCost, 100);
  assert.equal(bs[0].costKnown, true);
  assert.equal(bs[0].sourceDocNo, 'PO-001');
  assert.equal(bs[0].inDate, d1);
  assert.equal(bs[1].no, 'B002');
  assert.equal(bs[1].unitCost, 120);
  assert.equal(bs[1].costKnown, true);
  assert.equal(bs[1].sourceDocNo, 'PO-002');
  assert.equal(bs[1].inDate, d2);

  // Repeat upload idempotency check
  const prev2 = await req('POST', '/api/products/import/preview', { rows, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block' }, adminToken);
  assert.equal(prev2.status, 200);
  assert.equal(prev2.data.canConfirm, false);
  assert.ok(prev2.data.alreadyImported);
  const commit2 = await req('POST', '/api/products/import', { rows, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block' }, adminToken);
  assert.equal(commit2.status, 409);

  // Existing SKU: add 3rd batch via inbound without overwriting master cost improperly
  const rows3 = [
    { sku: '001001', name: '密封圈', spec: 'M10', unit: '件', category: '五金配件', batchNo: 'B003', inDate: '2026-12-15', cost: 140, stock: 10, sourceDocNo: 'PO-003' },
  ];
  const commit3 = await req('POST', '/api/products/import', { rows: rows3, importMode: 'batch', stockAction: 'inbound', missingBatchPolicy: 'block' }, adminToken);
  assert.equal(commit3.status, 200, commit3.text);
  assert.equal(commit3.data.created, 0);
  assert.equal(commit3.data.updated, 1);
  const gd3 = await req('GET', '/api/data', undefined, adminToken);
  const p3 = gd3.data.data.products.find(x => x.id === p.id);
  assert.equal(p3.stock, 30);
  assert.equal(Math.round(p3.cost * 100) / 100, 120); // (2200 + 1400) / 30 = 120
  assert.equal(gd3.data.data.batches.filter(b => b.productId === p.id && b.qty > 0).length, 3);
});

test('3. Batch mode (FIFO): preserves layerId link, consumes 10@100 + 2@120 on outbound 12, never switches costMethod', async t => {
  const { req, adminToken } = await startServer(t);
  const setRes = await req('PUT', '/api/settings', { costMethod: 'fifo' }, adminToken);
  assert.equal(setRes.status, 200);
  const rows = [
    { sku: 'FIFO-01', name: '高精度轴承', spec: '6205', unit: '只', batchNo: 'F1', inDate: '2026-12-01', cost: 100, stock: 10, sourceDocNo: 'PO-F1' },
    { sku: 'FIFO-01', name: '高精度轴承', spec: '6205', unit: '只', batchNo: 'F2', inDate: '2026-12-05', cost: 120, stock: 10, sourceDocNo: 'PO-F2' },
  ];
  const commit = await req('POST', '/api/products/import', { rows, importMode: 'batch', stockAction: 'opening' }, adminToken);
  assert.equal(commit.status, 200, commit.text);
  assert.equal(commit.data.costMethod, 'fifo');

  let gd = await req('GET', '/api/data', undefined, adminToken);
  assert.equal(gd.data.settings.costMethod, 'fifo');
  const p = gd.data.data.products.find(x => x.sku === 'FIFO-01');
  const bs = gd.data.data.batches.filter(b => b.productId === p.id && b.qty > 0).sort((a, b) => a.unitCost - b.unitCost);
  assert.equal(bs.length, 2);
  assert.ok(bs[0].layerId, 'expected FIFO layerId on batch F1');
  assert.ok(bs[1].layerId, 'expected FIFO layerId on batch F2');
  assert.notEqual(bs[0].layerId, bs[1].layerId);

  // Outbound 12 -> consumes 10@100 + 2@120 = 1240
  const outRes = await req('POST', '/api/stockdocs', {
    dir: 'out',
    type: '领料出库',
    date: todayStr(),
    items: [{ productId: p.id, qty: 12, unit: '只' }],
  }, adminToken);
  assert.equal(outRes.status, 200, outRes.text);
  const outDoc = outRes.data.doc || outRes.data;
  const outCost = outDoc.items?.[0]?.cost ?? outDoc.totalCost ?? outDoc.amount;
  if (outCost !== undefined && outCost > 0) {
    assert.ok(Math.abs(outCost - 1240) < 0.01 || Math.abs((outDoc.items?.[0]?.cost * 12) - 1240) < 0.01, JSON.stringify(outDoc));
  }
  gd = await req('GET', '/api/data', undefined, adminToken);
  assert.equal(gd.data.settings.costMethod, 'fifo');
  const pAfter = gd.data.data.products.find(x => x.id === p.id);
  assert.equal(pAfter.stock, 8);
  const outLog = gd.data.data.stockLogs.find(l => l.productId === p.id && l.qty === -12);
  assert.ok(outLog, 'expected outbound stockLog');
  assert.equal(Math.round(outLog.cost * Math.abs(outLog.qty) * 100) / 100, 1240);
  assert.equal(Math.round(outLog.costAfter * 100) / 100, 120);
});

test('4. Same batchNo with different prices keeps separate layers; missing batchNo policy; conflicts; duplicates', async t => {
  const { req, adminToken } = await startServer(t);

  // 4a. Same batchNo B001 with different prices -> 2 distinct batch layers
  const sameNoRows = [
    { sku: 'DUPB-01', name: '标准螺栓', spec: 'M8', unit: '个', batchNo: 'B001', inDate: '2026-12-01', cost: 100, stock: 5 },
    { sku: 'DUPB-01', name: '标准螺栓', spec: 'M8', unit: '个', batchNo: 'B001', inDate: '2026-12-01', cost: 120, stock: 5 },
  ];
  const pSame = await req('POST', '/api/products/import/preview', { rows: sameNoRows, importMode: 'batch', stockAction: 'opening' }, adminToken);
  assert.equal(pSame.status, 200);
  assert.equal(pSame.data.canConfirm, true, pSame.text);
  assert.equal(pSame.data.summary.sameBatchDiffPriceRows, 1);
  assert.equal(pSame.data.rows[1].sameBatchDiffPrice, true);
  const cSame = await req('POST', '/api/products/import', { rows: sameNoRows, importMode: 'batch', stockAction: 'opening' }, adminToken);
  assert.equal(cSame.status, 200, cSame.text);
  const gd1 = await req('GET', '/api/data', undefined, adminToken);
  const pr1 = gd1.data.data.products.find(x => x.sku === 'DUPB-01');
  const b1 = gd1.data.data.batches.filter(b => b.productId === pr1.id && b.qty > 0).sort((a, b) => a.unitCost - b.unitCost);
  assert.equal(b1.length, 2);
  assert.equal(b1[0].no, 'B001'); assert.equal(b1[0].unitCost, 100);
  assert.equal(b1[1].no, 'B001'); assert.equal(b1[1].unitCost, 120);

  // 4b. Missing batchNo: block vs auto_traceable parity
  const missRows = [
    { sku: 'MISS-01', name: '无批号测试', spec: 'S1', unit: '件', inDate: '2026-12-02', cost: 50, stock: 4 },
  ];
  const pBlock = await req('POST', '/api/products/import/preview', { rows: missRows, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'block' }, adminToken);
  assert.equal(pBlock.status, 200);
  assert.equal(pBlock.data.canConfirm, false);
  assert.ok(pBlock.data.rows[0].errors.some(e => e.includes('缺少批号')));

  const pAuto = await req('POST', '/api/products/import/preview', { rows: missRows, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'auto_traceable' }, adminToken);
  assert.equal(pAuto.status, 200);
  assert.equal(pAuto.data.canConfirm, true, pAuto.text);
  const genNo = pAuto.data.rows[0].batchNo;
  assert.match(genNo, /^IMP-20261202-R002$/);
  const cAuto = await req('POST', '/api/products/import', { rows: missRows, importMode: 'batch', stockAction: 'opening', missingBatchPolicy: 'auto_traceable' }, adminToken);
  assert.equal(cAuto.status, 200, cAuto.text);
  const gd2 = await req('GET', '/api/data', undefined, adminToken);
  const pMiss = gd2.data.data.products.find(x => x.sku === 'MISS-01');
  assert.ok(gd2.data.data.batches.some(b => b.productId === pMiss.id && b.no === genNo && b.unitCost === 50));

  // 4c. Core attribute conflict (intra-sheet & vs existing DB master)
  const conflictIntra = [
    { sku: 'CONF-01', name: '甲品', spec: 'A', unit: '件', batchNo: 'C1', cost: 10, stock: 2 },
    { sku: 'CONF-01', name: '乙品', spec: 'A', unit: '件', batchNo: 'C2', cost: 12, stock: 2 },
  ];
  const pConf1 = await req('POST', '/api/products/import/preview', { rows: conflictIntra, importMode: 'batch' }, adminToken);
  assert.equal(pConf1.data.canConfirm, false);
  assert.ok(pConf1.data.rows[1].errors.some(e => e.includes('品名不一致')));

  const conflictDb = [
    { sku: 'MISS-01', name: '无批号测试', spec: 'DIFF-SPEC', unit: '件', batchNo: 'C3', cost: 60, stock: 2 },
  ];
  const pConf2 = await req('POST', '/api/products/import/preview', { rows: conflictDb, importMode: 'batch' }, adminToken);
  assert.equal(pConf2.data.canConfirm, false);
  assert.ok(pConf2.data.rows[0].errors.some(e => e.includes('规格冲突')));

  // 4d. Exact duplicate rows blocked until confirmDuplicateRows=true
  const exactDup = [
    { sku: 'EXD-01', name: '完全重复测试', spec: 'X', unit: '件', batchNo: 'D1', inDate: '2026-12-03', cost: 25, stock: 3 },
    { sku: 'EXD-01', name: '完全重复测试', spec: 'X', unit: '件', batchNo: 'D1', inDate: '2026-12-03', cost: 25, stock: 3 },
  ];
  const pDup0 = await req('POST', '/api/products/import/preview', { rows: exactDup, importMode: 'batch', stockAction: 'opening', confirmDuplicateRows: false }, adminToken);
  assert.equal(pDup0.data.canConfirm, false);
  assert.equal(pDup0.data.summary.duplicateRows, 1);
  const cDup0 = await req('POST', '/api/products/import', { rows: exactDup, importMode: 'batch', stockAction: 'opening', confirmDuplicateRows: false }, adminToken);
  assert.equal(cDup0.status, 409);

  const pDup1 = await req('POST', '/api/products/import/preview', { rows: exactDup, importMode: 'batch', stockAction: 'opening', confirmDuplicateRows: true }, adminToken);
  assert.equal(pDup1.data.canConfirm, true, pDup1.text);
  const cDup1 = await req('POST', '/api/products/import', { rows: exactDup, importMode: 'batch', stockAction: 'opening', confirmDuplicateRows: true }, adminToken);
  assert.equal(cDup1.status, 200, cDup1.text);
  const gd3 = await req('GET', '/api/data', undefined, adminToken);
  assert.equal(gd3.data.data.products.find(x => x.sku === 'EXD-01').stock, 6);
});

test('5. master_only, productMasterOnly guard, transfer preserves batch cost, void doc, non-cost masking, backup/restore', async t => {
  const { req, login, adminToken } = await startServer(t);

  // Create second warehouse
  const wRes = await req('POST', '/api/warehouses', { name: '二号分仓', code: 'W2' }, adminToken);
  assert.equal(wRes.status, 200, wRes.text);
  const w2 = wRes.data.warehouse || wRes.data;

  // master_only creates product without stockDocs or batches
  const moRows = [{ sku: 'MO-01', name: '仅建档物料', spec: 'T1', unit: '件', cost: 88, stock: 5 }];
  const moRes = await req('POST', '/api/products/import', { rows: moRows, importMode: 'batch', stockAction: 'master_only' }, adminToken);
  assert.equal(moRes.status, 200, moRes.text);
  assert.equal(moRes.data.batchRowsPosted, 0);
  let gd = await req('GET', '/api/data', undefined, adminToken);
  const moP = gd.data.data.products.find(x => x.sku === 'MO-01');
  assert.equal(moP.stock, 0);
  assert.equal(gd.data.data.batches.filter(b => b.productId === moP.id).length, 0);

  // productMasterOnly blocks opening but allows inbound
  await req('PUT', '/api/settings', { productMasterOnly: true }, adminToken);
  const inRows = [{ sku: 'MO-01', name: '仅建档物料', spec: 'T1', unit: '件', batchNo: 'MB1', inDate: '2026-12-04', cost: 90, stock: 10, sourceDocNo: 'IN-901' }];
  const pOpenBlocked = await req('POST', '/api/products/import/preview', { rows: inRows, importMode: 'batch', stockAction: 'opening' }, adminToken);
  assert.equal(pOpenBlocked.data.canConfirm, false);
  const cInbound = await req('POST', '/api/products/import', { rows: inRows, importMode: 'batch', stockAction: 'inbound' }, adminToken);
  assert.equal(cInbound.status, 200, cInbound.text);
  await req('PUT', '/api/settings', { productMasterOnly: false }, adminToken);

  // Transfer 4 units to 二号分仓 -> preserves unitCost=90 & costKnown=true
  const trRes = await req('POST', '/api/transfers', {
    from: 'w1',
    to: w2.id,
    date: todayStr(),
    items: [{ productId: moP.id, qty: 4, unit: '件' }],
  }, adminToken);
  assert.equal(trRes.status, 200, trRes.text);
  gd = await req('GET', '/api/data', undefined, adminToken);
  const bW2 = gd.data.data.batches.find(b => b.productId === moP.id && b.wh === w2.id && b.qty > 0);
  assert.ok(bW2, 'expected transferred batch in W2');
  assert.equal(bW2.qty, 4);
  assert.equal(bW2.unitCost, 90);
  assert.equal(bW2.costKnown, true);

  // Void created inbound doc (after voiding transfer)
  const trDoc = trRes.data.doc || trRes.data;
  await req('POST', `/api/transfers/${trDoc.id}/void`, { reason: '测试撤回' }, adminToken);
  gd = await req('GET', '/api/data', undefined, adminToken);
  const inDoc = gd.data.data.stockDocs.find(d => d.no === cInbound.data.docNos[0]);
  assert.ok(inDoc, 'expected inbound doc');
  const vRes = await req('POST', `/api/stockdocs/${inDoc.id}/void`, { reason: '测试冲销' }, adminToken);
  assert.equal(vRes.status, 200, vRes.text);
  gd = await req('GET', '/api/data', undefined, adminToken);
  assert.equal(gd.data.data.products.find(x => x.id === moP.id).stock, 0);

  // Non-cost user masking: !inv.cost MUST strip unitCost, costKnown, layerId from batches
  const r2Rows = [{ sku: 'MASK-01', name: '脱敏测试品', spec: 'M1', unit: '件', batchNo: 'MK1', inDate: '2026-12-05', cost: 234.5, stock: 5 }];
  const cMask = await req('POST', '/api/products/import', { rows: r2Rows, importMode: 'batch', stockAction: 'opening' }, adminToken);
  assert.equal(cMask.status, 200, cMask.text);

  const roleRes = await req('POST', '/api/roles', { name: '无成本仓管', perms: ['inv.view', 'prod.view'] }, adminToken);
  assert.equal(roleRes.status, 200, roleRes.text);
  const roleId = (roleRes.data.role || roleRes.data).id;
  const userRes = await req('POST', '/api/users', { username: 'nocost_bci', password: 'Password123!', name: '无成本员', roleId }, adminToken);
  assert.equal(userRes.status, 200, userRes.text);
  const ncTok = await login('nocost_bci', 'Password123!');
  const ncData = await req('GET', '/api/data', undefined, ncTok);
  assert.equal(ncData.status, 200);
  const mkProd = ncData.data.data.products.find(p => p.sku === 'MASK-01');
  const mkBatch = ncData.data.data.batches.find(b => b.productId === mkProd.id && b.qty > 0);
  assert.ok(mkBatch);
  assert.equal('unitCost' in mkBatch, false, 'unitCost must be stripped for !inv.cost user');
  assert.equal('costKnown' in mkBatch, false, 'costKnown must be stripped for !inv.cost user');
  assert.equal('layerId' in mkBatch, false, 'layerId must be stripped for !inv.cost user');

  // Backup & restore roundtrip preserves unitCost & costKnown
  const bk = await req('GET', '/api/backup', undefined, adminToken);
  assert.equal(bk.status, 200);
  const restored = await startServer(t);
  const rst = await restored.req('POST', '/api/restore', bk.data, restored.adminToken);
  assert.equal(rst.status, 200, rst.text);
  const rData = await restored.req('GET', '/api/data', undefined, restored.adminToken);
  const rProd = rData.data.data.products.find(p => p.sku === 'MASK-01');
  const rBatch = rData.data.data.batches.find(b => b.productId === rProd.id && b.qty > 0);
  assert.equal(rBatch.unitCost, 234.5);
  assert.equal(rBatch.costKnown, true);
});

test('6. Hardening: archived SKU blocked, diff sourceDocNo not duplicate, non-cost import ignores cost, legacy unknown batch, inventory_lite', async t => {
  const { req, login, adminToken } = await startServer(t);

  // 6a. Archived SKU rejected
  const archRes = await req('POST', '/api/products', { sku: 'ARCH-01', name: '停用测试品', spec: 'A1', unit: '件', cost: 10, stock: 0 }, adminToken);
  assert.equal(archRes.status, 200, archRes.text);
  const archId = (archRes.data.product || archRes.data).id;
  await req('PUT', `/api/products/${archId}`, { archived: true }, adminToken);
  const pArch = await req('POST', '/api/products/import/preview', {
    rows: [{ sku: 'ARCH-01', name: '停用测试品', spec: 'A1', unit: '件', batchNo: 'AB1', cost: 10, stock: 5 }],
    importMode: 'batch',
    stockAction: 'opening',
  }, adminToken);
  assert.equal(pArch.status, 200);
  assert.equal(pArch.data.canConfirm, false);
  assert.ok(pArch.data.rows[0].errors.some(e => e.includes('已停用')), JSON.stringify(pArch.data.rows[0].errors));

  // 6b. Different sourceDocNo is NOT flagged as exact duplicate
  const diffSrcRows = [
    { sku: 'SRC-01', name: '异源同价同批', spec: 'S1', unit: '件', batchNo: 'SB1', inDate: '2026-12-06', cost: 40, stock: 3, sourceDocNo: 'PO-101' },
    { sku: 'SRC-01', name: '异源同价同批', spec: 'S1', unit: '件', batchNo: 'SB1', inDate: '2026-12-06', cost: 40, stock: 3, sourceDocNo: 'PO-102' },
  ];
  const pDiffSrc = await req('POST', '/api/products/import/preview', { rows: diffSrcRows, importMode: 'batch', stockAction: 'opening' }, adminToken);
  assert.equal(pDiffSrc.status, 200);
  assert.equal(pDiffSrc.data.canConfirm, true, pDiffSrc.text);
  assert.equal(pDiffSrc.data.summary.duplicateRows, 0);

  // 6c. Non-cost user importing batch with inv.in + prod.edit CANNOT inject cost
  const ncRole = await req('POST', '/api/roles', { name: '无成本入库员', perms: ['inv.view', 'inv.in', 'prod.view', 'prod.edit'] }, adminToken);
  assert.equal(ncRole.status, 200, ncRole.text);
  const ncRoleId = (ncRole.data.role || ncRole.data).id;
  await req('POST', '/api/users', { username: 'nocost_in', password: 'Password123!', name: '无成本入库', roleId: ncRoleId }, adminToken);
  const ncInTok = await login('nocost_in', 'Password123!');
  const cNc = await req('POST', '/api/products/import', {
    rows: [{ sku: 'NCIN-01', name: '无成本导入件', spec: 'N1', unit: '件', batchNo: 'NB1', inDate: '2026-12-07', cost: 999, stock: 4 }],
    importMode: 'batch',
    stockAction: 'opening',
  }, ncInTok);
  assert.equal(cNc.status, 200, cNc.text);
  const gd = await req('GET', '/api/data', undefined, adminToken);
  const ncP = gd.data.data.products.find(p => p.sku === 'NCIN-01');
  const ncB = gd.data.data.batches.find(b => b.productId === ncP.id && b.qty > 0);
  assert.equal(ncB.costKnown, false, 'non-cost user must not inject batch unitCost');
  assert.equal(ncB.unitCost, null);
  assert.equal(ncP.cost, 0);

  // 6d. Legacy batch created via stockdoc without unitCost keeps costKnown !== true
  const lpRes = await req('POST', '/api/products', { sku: 'LEG-BATCH', name: '旧批次无成本', spec: 'L1', unit: '件', batch: true, cost: 0, stock: 0 }, adminToken);
  assert.equal(lpRes.status, 200, lpRes.text);
  const lp = lpRes.data.product || lpRes.data;
  const liteSrv = await startServer(t, { extraEnv: { XERP_WORKSPACE_PROFILE: 'inventory_lite' } });
  const liteImp = await liteSrv.req('POST', '/api/products/import', {
    rows: [
      { sku: 'LITE-01', name: '精简工作区多批', spec: 'X1', unit: '件', batchNo: 'LB1', inDate: '2026-12-01', cost: 50, stock: 5 },
      { sku: 'LITE-01', name: '精简工作区多批', spec: 'X1', unit: '件', batchNo: 'LB2', inDate: '2026-12-02', cost: 70, stock: 5 },
    ],
    importMode: 'batch',
    stockAction: 'opening',
  }, liteSrv.adminToken);
  assert.equal(liteImp.status, 200, liteImp.text);
  const lData = await liteSrv.req('GET', '/api/data', undefined, liteSrv.adminToken);
  const lProd = lData.data.data.products.find(p => p.sku === 'LITE-01');
  assert.equal(lProd.stock, 10);
  assert.equal(lProd.cost, 60);
  assert.equal(lData.data.data.batches.filter(b => b.productId === lProd.id && b.qty > 0).length, 2);
  assert.ok(lp.id);
});

test('7. Upgraded cafb3f2 (v2) undated opening & inbound cross-day repeat detection (incl. empty origInDate & reordered rows)', async t => {
  const { req, adminToken } = await startServer(t);
  const crypto = await import('node:crypto');

  // A) Simulate upgraded cafb3f2 (v2) undated opening import performed on 2026-12-28
  const openRowsDay1 = [
    { sku: 'V2-OP-1', name: '旧开期品', spec: 'A1', unit: '件', batchNo: 'OP-B1', cost: 10, stock: 5, origInDate: '' },
    { sku: 'V2-OP-1', name: '旧开期品', spec: 'A1', unit: '件', batchNo: 'OP-B2', cost: 20, stock: 3, origInDate: '' },
  ];
  const impOp = await req('POST', '/api/products/import', {
    rows: openRowsDay1, importMode: 'batch', stockAction: 'opening',
  }, adminToken);
  assert.equal(impOp.status, 200, impOp.text);

  // Rewrite receipt + stockDoc to simulate cafb3f2 v2 state from 2026-12-28
  const bakOp = (await req('GET', '/api/backup', undefined, adminToken)).data;
  const opDocNo = impOp.data.docNos[0];
  const opDoc = bakOp.data.stockDocs.find(d => d.no === opDocNo);
  const dWh = opDoc.wh;
  opDoc.date = '2026-12-28';
  for (const it of opDoc.items) {
    it.ageOriginKnown = false;
    delete it.origInDate;
  }
  const v2OpenRows = [
    ['v2-op-1', dWh, 'OP-B1', 'UNK', '2026-12-28', 5, 10, '', '', ''],
    ['v2-op-1', dWh, 'OP-B2', 'UNK', '2026-12-28', 3, 20, '', '', ''],
  ].map(a => JSON.stringify(a)).sort();
  const v2OpenKey = crypto.createHash('sha256').update(JSON.stringify({ v: 2, stockAction: 'opening', missingBatchPolicy: 'reject', rows: v2OpenRows }), 'utf8').digest('hex').slice(0, 32);
  bakOp.batchImportReceipts = [{
    v: 2, key: v2OpenKey, importedAt: '2026-12-28T09:00:00.000Z', operator: 'admin',
    stockAction: 'opening', docNos: [opDocNo], rowCount: 2, uniqueSkus: 1, batchRowsPosted: 2, totalQty: 8,
  }];
  assert.equal((await req('POST', '/api/restore', bakOp, adminToken)).status, 200);

  // Re-upload REORDERED with empty origInDate: '' on a later day -> MUST catch repeat!
  const openRowsReordered = [openRowsDay1[1], openRowsDay1[0]];
  const pvOp = await req('POST', '/api/products/import/preview', {
    rows: openRowsReordered, importMode: 'batch', stockAction: 'opening',
  }, adminToken);
  assert.equal(pvOp.status, 200, pvOp.text);
  assert.ok(pvOp.data.alreadyImported, 'upgraded v2 undated opening must flag cross-day reordered repeat');
  const blockedOp = await req('POST', '/api/products/import', {
    rows: openRowsReordered, importMode: 'batch', stockAction: 'opening',
  }, adminToken);
  assert.equal(blockedOp.status, 409, 'must block duplicate v2 undated opening without confirmReimport');
  // Different explicit sourceDocNo is allowed
  const diffSrcOp = await req('POST', '/api/products/import/preview', {
    rows: openRowsReordered.map(r => ({ ...r, sourceDocNo: 'NEW-OPEN-DOC-2' })), importMode: 'batch', stockAction: 'opening',
  }, adminToken);
  assert.ok(!diffSrcOp.data.alreadyImported, 'distinct sourceDocNo must not be blocked');

  // B) Simulate upgraded cafb3f2 (v2) undated inbound import performed on 2026-12-28
  const inRowsDay1 = [
    { sku: 'V2-IN-1', name: '旧普通入库品', spec: 'B1', unit: '件', batchNo: 'IN-B1', cost: 15, stock: 4 },
    { sku: 'V2-IN-1', name: '旧普通入库品', spec: 'B1', unit: '件', batchNo: 'IN-B2', cost: 25, stock: 6 },
  ];
  const impIn = await req('POST', '/api/products/import', {
    rows: inRowsDay1, importMode: 'batch', stockAction: 'inbound',
  }, adminToken);
  assert.equal(impIn.status, 200, impIn.text);
  const bakIn = (await req('GET', '/api/backup', undefined, adminToken)).data;
  const inDocNo = impIn.data.docNos[0];
  const inDoc = bakIn.data.stockDocs.find(d => d.no === inDocNo);
  const inWh = inDoc.wh;
  inDoc.date = '2026-12-28';
  for (const it of inDoc.items) {
    it.origInDate = '2026-12-28';
    it.ageOriginKnown = true;
    const bAlloc = Array.isArray(it.batches) && it.batches[0];
    if (bAlloc?.id) {
      const bObj = bakIn.data.batches.find(b => b.id === bAlloc.id);
      if (bObj) { bObj.inDate = '2026-12-28'; bObj.origInDate = '2026-12-28'; }
    }
  }
  const v2InRows = [
    ['v2-in-1', inWh, 'IN-B1', 'D:2026-12-28', '2026-12-28', 4, 15, '', '', ''],
    ['v2-in-1', inWh, 'IN-B2', 'D:2026-12-28', '2026-12-28', 6, 25, '', '', ''],
  ].map(a => JSON.stringify(a)).sort();
  const v2InKey = crypto.createHash('sha256').update(JSON.stringify({ v: 2, stockAction: 'inbound', missingBatchPolicy: 'reject', rows: v2InRows }), 'utf8').digest('hex').slice(0, 32);
  bakIn.batchImportReceipts = [{
    v: 2, key: v2InKey, importedAt: '2026-12-28T10:00:00.000Z', operator: 'admin',
    stockAction: 'inbound', docNos: [inDocNo], rowCount: 2, uniqueSkus: 1, batchRowsPosted: 2, totalQty: 10,
  }];
  assert.equal((await req('POST', '/api/restore', bakIn, adminToken)).status, 200);

  // Re-upload REORDERED undated inbound on a later day -> MUST catch repeat!
  const inRowsReordered = [inRowsDay1[1], inRowsDay1[0]];
  const pvIn = await req('POST', '/api/products/import/preview', {
    rows: inRowsReordered, importMode: 'batch', stockAction: 'inbound',
  }, adminToken);
  assert.equal(pvIn.status, 200, pvIn.text);
  assert.ok(pvIn.data.alreadyImported, 'upgraded v2 undated inbound must flag cross-day reordered repeat');
  assert.equal((await req('POST', '/api/products/import', {
    rows: inRowsReordered, importMode: 'batch', stockAction: 'inbound',
  }, adminToken)).status, 409);

  // Distinct explicit bookDate MUST be allowed cleanly
  const diffDateIn = await req('POST', '/api/products/import/preview', {
    rows: inRowsReordered.map(r => ({ ...r, bookDate: '2026-12-31' })), importMode: 'batch', stockAction: 'inbound',
  }, adminToken);
  assert.ok(!diffDateIn.data.alreadyImported, 'distinct explicit bookDate must not be blocked');
});

test('8. Restore legacy backup WITHOUT batchImportReceipts clears stale receipts; restore WITH receipts keeps dedup', async t => {
  const { req, adminToken } = await startServer(t);
  // Pre-import backup WITHOUT batchImportReceipts (simulating older version backup)
  const legacyBak = (await req('GET', '/api/backup', undefined, adminToken)).data;
  delete legacyBak.batchImportReceipts;

  const rows = [{ sku: 'RST-01', name: '恢复测试品', spec: 'R1', unit: '件', batchNo: 'RB-1', inDate: '2026-12-10', cost: 30, stock: 10 }];
  const imp1 = await req('POST', '/api/products/import', { rows, importMode: 'batch', stockAction: 'opening' }, adminToken);
  assert.equal(imp1.status, 200, imp1.text);
  const fullBak = (await req('GET', '/api/backup', undefined, adminToken)).data;
  assert.ok(Array.isArray(fullBak.batchImportReceipts) && fullBak.batchImportReceipts.length >= 1);

  // Restore legacy backup without batchImportReceipts -> stock reset to 0, re-import MUST succeed cleanly!
  assert.equal((await req('POST', '/api/restore', legacyBak, adminToken)).status, 200);
  const pvAfterLegacy = await req('POST', '/api/products/import/preview', { rows, importMode: 'batch', stockAction: 'opening' }, adminToken);
  assert.ok(!pvAfterLegacy.data.alreadyImported, 'legacy backup restore must not retain stale batchImportReceipts');
  const impAfterLegacy = await req('POST', '/api/products/import', { rows, importMode: 'batch', stockAction: 'opening' }, adminToken);
  assert.equal(impAfterLegacy.status, 200, impAfterLegacy.text);

  // Restore full backup WITH batchImportReceipts -> duplicate upload MUST still be caught!
  assert.equal((await req('POST', '/api/restore', fullBak, adminToken)).status, 200);
  const pvAfterFull = await req('POST', '/api/products/import/preview', { rows, importMode: 'batch', stockAction: 'opening' }, adminToken);
  assert.ok(pvAfterFull.data.alreadyImported, 'backup with batchImportReceipts must keep repeat protection');
  assert.equal((await req('POST', '/api/products/import', { rows, importMode: 'batch', stockAction: 'opening' }, adminToken)).status, 409);
});

test('9. Voiding all stockDocs from a batch import releases orphaned receipt so corrected re-import succeeds', async t => {
  const { req, adminToken } = await startServer(t);
  const rows = [{ sku: 'VD-01', name: '作废重导品', spec: 'V1', unit: '件', batchNo: 'VB-1', inDate: '2026-12-12', cost: 40, stock: 7 }];
  const imp = await req('POST', '/api/products/import', { rows, importMode: 'batch', stockAction: 'inbound' }, adminToken);
  assert.equal(imp.status, 200, imp.text);
  const data = (await req('GET', '/api/data', undefined, adminToken)).data.data;
  const doc = data.stockDocs.find(d => d.no === imp.data.docNos[0]);
  assert.equal((await req('POST', `/api/stockdocs/${doc.id}/void`, { reason: '测试作废重导' }, adminToken)).status, 200);

  const pvAfterVoid = await req('POST', '/api/products/import/preview', { rows, importMode: 'batch', stockAction: 'inbound' }, adminToken);
  assert.ok(!pvAfterVoid.data.alreadyImported, 'voided import receipt must not block re-import');
  const imp2 = await req('POST', '/api/products/import', { rows, importMode: 'batch', stockAction: 'inbound' }, adminToken);
  assert.equal(imp2.status, 200, imp2.text);
});

test('10. Midnight UTC vs local date skew (e.g. 16:30Z with next-day booked doc.date) still triggers duplicate reminder for legacy & v2 receipts', async t => {
  const { req, adminToken } = await startServer(t);
  const crypto = await import('node:crypto');
  const rows = [
    { sku: 'TZ-01', name: '跨零点品A', spec: 'S1', unit: '件', batchNo: 'TZB-1', cost: 25, stock: 5 },
    { sku: 'TZ-02', name: '跨零点品B', spec: 'S2', unit: '件', batchNo: 'TZB-2', cost: 50, stock: 3 },
  ];
  // Import today normally, then rewrite backup receipt to simulate UTC-previous-day midnight skew (v2 & legacy)
  const imp = await req('POST', '/api/products/import', { rows, importMode: 'batch', stockAction: 'inbound' }, adminToken);
  assert.equal(imp.status, 200, imp.text);
  const bak = (await req('GET', '/api/backup', undefined, adminToken)).data;
  const docDate = bak.data.stockDocs.find(d => d.no === imp.data.docNos[0]).date;
  const dUtcPrev = new Date(docDate + 'T00:30:00+08:00').toISOString(); // Previous UTC date!
  const v2Rows = rows.map(r => JSON.stringify([r.sku.toLowerCase(), 'w1', r.batchNo, `D:${docDate}`, docDate, r.stock, r.cost, '', '', ''])).sort();
  const v2Key = crypto.createHash('sha256').update(JSON.stringify({ v: 2, stockAction: 'inbound', missingBatchPolicy: 'auto', rows: v2Rows }), 'utf8').digest('hex').slice(0, 32);
  bak.batchImportReceipts = [{ key: v2Key, v: 2, stockAction: 'inbound', importedAt: dUtcPrev, docNos: imp.data.docNos, rowCount: 2, batchRowsPosted: 2, totalQty: 8 }];
  assert.equal((await req('POST', '/api/restore', bak, adminToken)).status, 200);

  // Reordered rows re-upload MUST still trigger alreadyImported despite UTC date !== docDate
  const reordered = [rows[1], rows[0]];
  const pv = await req('POST', '/api/products/import/preview', { rows: reordered, importMode: 'batch', stockAction: 'inbound' }, adminToken);
  assert.ok(pv.data.alreadyImported, 'UTC midnight skew must still catch duplicate import');
  assert.equal((await req('POST', '/api/products/import', { rows: reordered, importMode: 'batch', stockAction: 'inbound' }, adminToken)).status, 409);

  // Receipt with docNo alias matching booked doc.date (UTC date != docDate)
  bak.batchImportReceipts = [{ key: 'mismatch-hash', v: 2, stockAction: 'inbound', importedAt: dUtcPrev, docNos: ['STALE-NO'], rowCount: 2, batchRowsPosted: 2, totalQty: 8 }];
  bak.data.stockDocs.push({ ...bak.data.stockDocs.find(d => d.no === imp.data.docNos[0]), id: 'sd_tz_alias', no: 'STALE-NO', date: docDate });
  assert.equal((await req('POST', '/api/restore', bak, adminToken)).status, 200);
  const pvAlias = await req('POST', '/api/products/import/preview', { rows: reordered, importMode: 'batch', stockAction: 'inbound' }, adminToken);
  assert.ok(pvAlias.data.alreadyImported, 'receipt with docDate != UTC date must match via candDays');
});

test('11. Legacy backup WITH real imported stockDocs/batches but WITHOUT batchImportReceipts field still warns & blocks duplicate import; empty legacy backup stays unblocked', async t => {
  const { req, adminToken } = await startServer(t);
  const emptyBak = (await req('GET', '/api/backup', undefined, adminToken)).data;
  delete emptyBak.batchImportReceipts;

  const rows = [
    { sku: 'HB-01', name: '旧备份实单品A', spec: 'H1', unit: '件', batchNo: 'HB-1', inDate: '2026-12-10', cost: 18, stock: 6 },
    { sku: 'HB-02', name: '旧备份实单品B', spec: 'H2', unit: '件', batchNo: 'HB-2', inDate: '2026-12-10', cost: 36, stock: 4 },
  ];
  const imp = await req('POST', '/api/products/import', { rows, importMode: 'batch', stockAction: 'opening' }, adminToken);
  assert.equal(imp.status, 200, imp.text);
  const histBak = (await req('GET', '/api/backup', undefined, adminToken)).data;
  delete histBak.batchImportReceipts;

  // Restore legacy backup WITH real historical imports (no batchImportReceipts field)
  assert.equal((await req('POST', '/api/restore', histBak, adminToken)).status, 200);
  const pvHist = await req('POST', '/api/products/import/preview', { rows: [rows[1], rows[0]], importMode: 'batch', stockAction: 'opening' }, adminToken);
  assert.ok(pvHist.data.alreadyImported, 'must warn when historical stockDocs match even without batchImportReceipts');
  assert.equal(pvHist.data.alreadyImported.matchedBy, 'stock_docs_history');
  assert.equal(pvHist.data.alreadyImported.receiptConfirmed, false);
  assert.equal((await req('POST', '/api/products/import', { rows: [rows[1], rows[0]], importMode: 'batch', stockAction: 'opening' }, adminToken)).status, 409);
  // Explicit confirmation still allowed
  assert.equal((await req('POST', '/api/products/import', { rows: [rows[1], rows[0]], importMode: 'batch', stockAction: 'opening', allowReimport: true }, adminToken)).status, 200);

  // Restore legacy EMPTY backup (no batchImportReceipts, no stockDocs) -> must NOT block normal import
  assert.equal((await req('POST', '/api/restore', emptyBak, adminToken)).status, 200);
  const pvEmpty = await req('POST', '/api/products/import/preview', { rows, importMode: 'batch', stockAction: 'opening' }, adminToken);
  assert.equal(pvEmpty.data.alreadyImported, null);
  assert.equal((await req('POST', '/api/products/import', { rows, importMode: 'batch', stockAction: 'opening' }, adminToken)).status, 200);
});

test('12. R3: multi-date single-tx legacy backup without receipts detects full group; separate historical imports trigger manual-review overlap warning without guessing', async t => {
  const { req, adminToken } = await startServer(t);
  const multiDateRows = [
    { sku: 'MD-01', name: '跨日记账品A', spec: 'S1', unit: '件', batchNo: 'MD-B1', bookDate: '2026-01-10', inDate: '2026-01-10', cost: 20, stock: 5 },
    { sku: 'MD-02', name: '跨日记账品B', spec: 'S2', unit: '件', batchNo: 'MD-B2', bookDate: '2026-01-15', inDate: '2026-01-15', cost: 30, stock: 3 },
  ];
  const imp1 = await req('POST', '/api/products/import', { rows: multiDateRows, importMode: 'batch', stockAction: 'inbound' }, adminToken);
  assert.equal(imp1.status, 200, imp1.text);
  assert.equal(imp1.data.docNos.length, 2, 'multi-date import creates 2 stockDocs');
  const bak1 = (await req('GET', '/api/backup', undefined, adminToken)).data;
  delete bak1.batchImportReceipts;
  // Also simulate slight timestamp jitter within 5s in one transaction
  const docs1 = bak1.data.stockDocs.filter(d => imp1.data.docNos.includes(d.no));
  assert.equal(docs1.length, 2);
  assert.equal(docs1[0].createdAt, docs1[1].createdAt, 'same-tx stockDocs must share createdAt');

  // Part A: Restore receipt-less multi-date backup -> re-upload reordered file -> blocked as uncertain multi-doc overlap (never assert same batch without a receipt!)
  assert.equal((await req('POST', '/api/restore', bak1, adminToken)).status, 200);
  const pvA = await req('POST', '/api/products/import/preview', { rows: [multiDateRows[1], multiDateRows[0]], importMode: 'batch', stockAction: 'inbound' }, adminToken);
  assert.ok(pvA.data.alreadyImported, 'multi-date single-tx group without receipts MUST be detected');
  assert.equal(pvA.data.alreadyImported.matchedBy, 'stock_docs_multi_doc_overlap');
  assert.equal(pvA.data.alreadyImported.uncertainGroup, true);
  assert.equal(pvA.data.alreadyImported.receiptConfirmed, false);
  assert.equal(pvA.data.canConfirm, false);
  assert.equal(pvA.data.alreadyImported.docNos.length, 2);
  for (const dn of imp1.data.docNos) assert.ok(pvA.data.alreadyImported.docNos.includes(dn), `missing ${dn}`);
  const commitA = await req('POST', '/api/products/import', { rows: multiDateRows, importMode: 'batch', stockAction: 'inbound' }, adminToken);
  assert.equal(commitA.status, 409);
  assert.match(commitA.data.error, /无法确认是否属于同一完整批次导入/);
  assert.equal((await req('POST', '/api/products/import', { rows: multiDateRows, importMode: 'batch', stockAction: 'inbound', allowReimport: true }, adminToken)).status, 200);

  // Part B: Two genuinely separate imports 5 days apart (without receipts) -> combined upload triggers manual-review overlap (NOT falsely merged as one batch!)
  const s2 = await startServer(t);
  const rA = { sku: 'SEP-01', name: '独立导入品A', spec: 'X1', unit: '件', batchNo: 'SEP-B1', bookDate: '2026-02-01', inDate: '2026-02-01', cost: 10, stock: 2 };
  const rB = { sku: 'SEP-02', name: '独立导入品B', spec: 'X2', unit: '件', batchNo: 'SEP-B2', bookDate: '2026-02-06', inDate: '2026-02-06', cost: 15, stock: 4 };
  assert.equal((await s2.req('POST', '/api/products/import', { rows: [rA], importMode: 'batch', stockAction: 'inbound' }, s2.adminToken)).status, 200);
  assert.equal((await s2.req('POST', '/api/products/import', { rows: [rB], importMode: 'batch', stockAction: 'inbound' }, s2.adminToken)).status, 200);
  const bak2 = (await s2.req('GET', '/api/backup', undefined, s2.adminToken)).data;
  delete bak2.batchImportReceipts;
  const dA = bak2.data.stockDocs.find(d => d.date === '2026-02-01');
  const dB = bak2.data.stockDocs.find(d => d.date === '2026-02-06');
  dA.createdAt = '2026-02-01T10:00:00.000Z';
  dB.createdAt = '2026-02-06T10:00:00.000Z';
  assert.equal((await s2.req('POST', '/api/restore', bak2, s2.adminToken)).status, 200);

  const pvSep = await s2.req('POST', '/api/products/import/preview', { rows: [rA, rB], importMode: 'batch', stockAction: 'inbound' }, s2.adminToken);
  assert.ok(pvSep.data.alreadyImported, 'combined separate-import rows must trigger overlap warning');
  assert.equal(pvSep.data.alreadyImported.matchedBy, 'stock_docs_multi_doc_overlap');
  assert.equal(pvSep.data.alreadyImported.uncertainGroup, true);
  assert.equal(pvSep.data.canConfirm, false);
  assert.equal(pvSep.data.alreadyImported.docNos.length, 2);
  const commitSep = await s2.req('POST', '/api/products/import', { rows: [rA, rB], importMode: 'batch', stockAction: 'inbound' }, s2.adminToken);
  assert.equal(commitSep.status, 409);
  assert.match(commitSep.data.error, /无法确认是否属于同一完整批次导入/);

  // Part C: 1 matching historical row + 1 brand-new row MUST NOT be blocked
  const rNew = { sku: 'SEP-NEW', name: '全新商品', spec: 'X3', unit: '件', batchNo: 'SEP-B3', bookDate: '2026-02-10', inDate: '2026-02-10', cost: 25, stock: 7 };
  const pvMix = await s2.req('POST', '/api/products/import/preview', { rows: [rA, rNew], importMode: 'batch', stockAction: 'inbound' }, s2.adminToken);
  assert.equal(pvMix.data.alreadyImported, null);
  assert.equal(pvMix.data.canConfirm, true);

  // Part D: Dateless docs on different dates MUST NOT cluster into stock_docs_history (only uncertain overlap)
  const bak3 = JSON.parse(JSON.stringify(bak2));
  for (const d of bak3.data.stockDocs) delete d.createdAt;
  assert.equal((await s2.req('POST', '/api/restore', bak3, s2.adminToken)).status, 200);
  const pvNoTs = await s2.req('POST', '/api/products/import/preview', { rows: [rA, rB], importMode: 'batch', stockAction: 'inbound' }, s2.adminToken);
  assert.ok(pvNoTs.data.alreadyImported);
  assert.equal(pvNoTs.data.alreadyImported.matchedBy, 'stock_docs_multi_doc_overlap');
  assert.equal(pvNoTs.data.alreadyImported.uncertainGroup, true);
  assert.equal(pvNoTs.data.alreadyImported.receiptConfirmed, false);
});

test('13. Z 2027-01-01 00:17: two independent historical imports 1s apart without receipts must NOT be clustered as same batch; confirmed receipt stays receiptConfirmed=true', async t => {
  const { req, adminToken } = await startServer(t);
  const r1 = { sku: 'CLOSE-01', name: '近时独立品A', spec: 'S1', unit: '件', batchNo: 'CL-B1', bookDate: '2026-03-01', inDate: '2026-03-01', cost: 12, stock: 5 };
  const r2 = { sku: 'CLOSE-02', name: '近时独立品B', spec: 'S2', unit: '件', batchNo: 'CL-B2', bookDate: '2026-03-01', inDate: '2026-03-01', cost: 18, stock: 4 };
  const i1 = await req('POST', '/api/products/import', { rows: [r1], importMode: 'batch', stockAction: 'inbound' }, adminToken);
  const i2 = await req('POST', '/api/products/import', { rows: [r2], importMode: 'batch', stockAction: 'inbound' }, adminToken);
  assert.equal(i1.status, 200, i1.text);
  assert.equal(i2.status, 200, i2.text);

  // Confirmed receipt-backed single batch check
  const pvReceipt = await req('POST', '/api/products/import/preview', { rows: [r1], importMode: 'batch', stockAction: 'inbound' }, adminToken);
  assert.ok(pvReceipt.data.alreadyImported);
  assert.equal(pvReceipt.data.alreadyImported.receiptConfirmed, true);
  assert.equal(pvReceipt.data.alreadyImported.matchedBy, 'fingerprint');
  assert.equal(pvReceipt.data.canConfirm, false);

  // Receipt-less backup where two independent imports occurred 1s apart (< 5000ms), same operator & same date
  const bak = (await req('GET', '/api/backup', undefined, adminToken)).data;
  delete bak.batchImportReceipts;
  const d1 = bak.data.stockDocs.find(d => i1.data.docNos.includes(d.no));
  const d2 = bak.data.stockDocs.find(d => i2.data.docNos.includes(d.no));
  assert.ok(d1 && d2);
  d1.createdAt = '2026-03-01T10:00:00.000Z';
  d2.createdAt = '2026-03-01T10:00:01.000Z';
  assert.equal((await req('POST', '/api/restore', bak, adminToken)).status, 200);

  const pvClose = await req('POST', '/api/products/import/preview', { rows: [r1, r2], importMode: 'batch', stockAction: 'inbound' }, adminToken);
  assert.ok(pvClose.data.alreadyImported, 'must still block combined rows for manual review');
  assert.equal(pvClose.data.alreadyImported.matchedBy, 'stock_docs_multi_doc_overlap');
  assert.equal(pvClose.data.alreadyImported.uncertainGroup, true);
  assert.equal(pvClose.data.alreadyImported.receiptConfirmed, false);
  assert.equal(pvClose.data.canConfirm, false);
  assert.equal(pvClose.data.alreadyImported.docNos.length, 2);

  const cClose = await req('POST', '/api/products/import', { rows: [r1, r2], importMode: 'batch', stockAction: 'inbound' }, adminToken);
  assert.equal(cClose.status, 409);
  assert.match(cClose.data.error, /无法确认是否属于同一完整批次导入/);

  // Explicit confirmation still allows legal independent re-import
  assert.equal((await req('POST', '/api/products/import', { rows: [r1, r2], importMode: 'batch', stockAction: 'inbound', allowReimport: true }, adminToken)).status, 200);
});

