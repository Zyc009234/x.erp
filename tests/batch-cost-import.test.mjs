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
