import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.js');

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-p34-'));
  const port = 40700 + Math.floor(Math.random() * 400);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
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
  await req('PUT', '/api/settings', { modules: ['inventory', 'products', 'purchase', 'sales', 'parties', 'finance', 'hr', 'reports'] }, adminToken);
  return { req, login, adminToken };
}

test('#124: 全年12个月盘点表随时查导（无锁账、12月无入库累计1-11月、跨年自动滚存期初）', async t => {
  const { req, adminToken } = await startServer(t);
  const p = (await req('POST', '/api/products', { sku: 'Y12-1', name: '润滑油', unit: '桶', cost: 10, price: 20, stock: 0 }, adminToken)).data;

  // 2026-11 入库 100 桶，2026-12 无入库仅出库 30 桶
  assert.equal((await req('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', date: '2026-11-10', items: [{ productId: p.id, qty: 100, unit: '桶', price: 10 }] }, adminToken)).status, 200);
  assert.equal((await req('POST', '/api/stockdocs', { dir: 'out', type: '领料出库', date: '2026-12-05', useDept: '一车间', items: [{ productId: p.id, qty: 30, unit: '桶' }] }, adminToken)).status, 200);

  const y26 = (await req('GET', '/api/reports/material-summary-year?year=2026', undefined, adminToken)).data;
  assert.equal(y26.months.length, 12);
  const m11 = y26.months[10].rows.find(r => r.productId === p.id);
  const m12 = y26.months[11].rows.find(r => r.productId === p.id);
  assert.equal(m11.inQ, 100);
  assert.equal(m11.endQ, 100);
  assert.equal(m12.inQ, 0);        // 12 月本期收入 0
  assert.equal(m12.cumInQ, 100);   // 累计收入 1-11 月 = 100
  assert.equal(m12.outQ, 30);      // 12 月本期支出 30
  assert.equal(m12.cumOutQ, 30);   // 累计支出 1-12 月 = 30
  assert.equal(m12.endQ, 70);      // 期末 = 0 + 100 - 30 = 70
  assert.equal(m12.endA, 700);
  assert.equal(m12.ageSubTotal, 700);

  // 跨年结转：查 2027 年 1 月，年初/期初自动等于 2026-12 期末 70
  const y27 = (await req('GET', '/api/reports/material-summary-year?year=2027', undefined, adminToken)).data;
  const m2701 = y27.months[0].rows.find(r => r.productId === p.id);
  assert.equal(m2701.yearBeginQ, 70);
  assert.equal(m2701.beginQ, 70);
  assert.equal(m2701.inQ, 0);
  assert.equal(m2701.outQ, 0);
  assert.equal(m2701.endQ, 70);
});

test('#125: 货位级独立数量管理（开关默认关兼容老流程、开启后老库存自动对平、分货位出入库/作废、仓内移位、分货位盘盈盘亏）', async t => {
  const { req, adminToken } = await startServer(t);
  const wh0 = (await req('GET', '/api/data', undefined, adminToken)).data.data.warehouses[0];
  assert.ok(!wh0.binQtyEnabled);

  const p = (await req('POST', '/api/products', { sku: 'BIN-1', name: '电机', unit: '台', cost: 200, price: 300, stock: 10 }, adminToken)).data;

  // 开关关闭时，货位移位被拦截 409，普通老流程完全不受影响
  const blockedMove = await req('POST', '/api/warehouse-bins/move', { wh: wh0.id, productId: p.id, fromBin: '__unassigned__', toBin: 'A-01', qty: 2 }, adminToken);
  assert.equal(blockedMove.status, 409);

  // 建货位 A-01 / A-02，并开启 binQtyEnabled
  const b1 = (await req('POST', '/api/warehouse-bins', { whId: wh0.id, code: 'A-01', name: '1号架' }, adminToken)).data;
  const b2 = (await req('POST', '/api/warehouse-bins', { whId: wh0.id, code: 'A-02', name: '2号架' }, adminToken)).data;
  const updWh = await req('PUT', `/api/warehouses/${wh0.id}`, { ...wh0, binQtyEnabled: true }, adminToken);
  assert.equal(updWh.status, 200, updWh.text);
  assert.equal(updWh.data.binQtyEnabled, true);

  // 开启后老库存 10 台自动对平到未分配货位
  const st0 = (await req('GET', `/api/warehouse-bins/stock?wh=${wh0.id}`, undefined, adminToken)).data;
  assert.equal(st0.items[0].whQty, 10);
  assert.equal(st0.items[0].binSum, 10);
  assert.equal(st0.items[0].balanced, true);

  // 分货位入库：A-01 入 20 台，A-02 入 15 台 -> 总 45 台
  assert.equal((await req('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', wh: wh0.id, date: '2026-12-01', items: [{ productId: p.id, qty: 20, unit: '台', price: 200, bin: b1.code }] }, adminToken)).status, 200);
  assert.equal((await req('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', wh: wh0.id, date: '2026-12-02', items: [{ productId: p.id, qty: 15, unit: '台', price: 200, bin: b2.code }] }, adminToken)).status, 200);

  // 从 A-01 出库超量（25 > 20）应被货位库存校验拦截 400
  const overOut = await req('POST', '/api/stockdocs', { dir: 'out', type: '领料出库', wh: wh0.id, date: '2026-12-03', items: [{ productId: p.id, qty: 25, unit: '台', bin: b1.code }] }, adminToken);
  assert.equal(overOut.status, 400);
  assert.match(overOut.text, /A-01/);

  // 从 A-01 出库 5 台 -> A-01=15，随后作废 -> A-01 恢复 20
  const outDoc = (await req('POST', '/api/stockdocs', { dir: 'out', type: '领料出库', wh: wh0.id, date: '2026-12-03', items: [{ productId: p.id, qty: 5, unit: '台', bin: b1.code }] }, adminToken)).data;
  const stAfterOut = (await req('GET', `/api/warehouse-bins/stock?wh=${wh0.id}`, undefined, adminToken)).data.items[0];
  assert.equal(stAfterOut.bins.find(x => x.binCode === 'A-01').qty, 15);
  assert.equal(stAfterOut.whQty, 40);
  assert.equal((await req('POST', `/api/stockdocs/${outDoc.id}/void`, { reason: '作废恢复货位' }, adminToken)).status, 200);

  // 仓内移位：A-01 -> A-02 移 8 台 -> A-01=12, A-02=23, 未分配=10, whQty 仍为 45 且不虚增收发存出入库
  const mv = await req('POST', '/api/warehouse-bins/move', { wh: wh0.id, productId: p.id, fromBin: b1.id, toBin: b2.id, qty: 8, date: '2026-12-05' }, adminToken);
  assert.equal(mv.status, 200, mv.text);
  assert.equal(mv.data.whQty, 45);
  const stAfterMv = (await req('GET', `/api/warehouse-bins/stock?wh=${wh0.id}`, undefined, adminToken)).data.items[0];
  assert.equal(stAfterMv.bins.find(x => x.binCode === 'A-01').qty, 12);
  assert.equal(stAfterMv.bins.find(x => x.binCode === 'A-02').qty, 23);
  assert.equal(stAfterMv.balanced, true);

  // 分货位盘点：A-01 实盘 14（盘盈+2），A-02 实盘 20（盘亏-3） -> 过账后 A-01=14, A-02=20, 未分配=10, whQty=44
  const ck = (await req('POST', '/api/checkdocs', { wh: wh0.id, byBin: true }, adminToken)).data;
  assert.equal(ck.byBin, true);
  assert.ok(ck.lines.length >= 3);
  const putCk = await req('PUT', `/api/checkdocs/${ck.id}`, {
    version: ck.version,
    lines: [
      { productId: p.id, binId: b1.id, counted: 14 },
      { productId: p.id, binId: b2.id, counted: 20 },
    ],
  }, adminToken);
  assert.equal(putCk.status, 200, putCk.text);
  const postCk = await req('POST', `/api/checkdocs/${ck.id}/post`, { version: putCk.data.version }, adminToken);
  assert.equal(postCk.status, 200, postCk.text);

  const stFinal = (await req('GET', `/api/warehouse-bins/stock?wh=${wh0.id}`, undefined, adminToken)).data.items[0];
  assert.equal(stFinal.bins.find(x => x.binCode === 'A-01').qty, 14);
  assert.equal(stFinal.bins.find(x => x.binCode === 'A-02').qty, 20);
  assert.equal(stFinal.whQty, 44);
  assert.equal(stFinal.binSum, 44);
  assert.equal(stFinal.balanced, true);
});

test('#126: 部门/站点二级库存账关联需求单位主档与盘点表 + 三视角汇总 + 权限脱敏', async t => {
  const { req, login, adminToken } = await startServer(t);
  const mainWh = (await req('GET', '/api/data', undefined, adminToken)).data.data.warehouses[0];
  const du = (await req('POST', '/api/demand-units', { code: 'DU-W1', name: '一车间', type: '车间' }, adminToken)).data;
  const deptWh = (await req('POST', '/api/warehouses', {
    name: '一车间二级库', kind: 'dept', demandUnitId: du.id, linkedDept: '一车间',
  }, adminToken)).data;
  assert.equal(deptWh.kind, 'dept');
  assert.equal(deptWh.demandUnitId, du.id);

  const p = (await req('POST', '/api/products', { sku: 'DS-1', name: '焊条', unit: '盒', cost: 30, price: 50, stock: 0 }, adminToken)).data;
  // 总仓入库 100 盒，调拨 30 盒至一车间二级库，一车间消耗出库 10 盒 -> 总仓 70，一车间库 20
  assert.equal((await req('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', wh: mainWh.id, date: '2026-12-01', items: [{ productId: p.id, qty: 100, unit: '盒', price: 30 }] }, adminToken)).status, 200);
  const tr = await req('POST', '/api/transfers', { from: mainWh.id, to: deptWh.id, date: '2026-12-02', items: [{ productId: p.id, qty: 30, unit: '盒' }] }, adminToken);
  assert.equal(tr.status, 200, tr.text);
  assert.equal((await req('POST', '/api/stockdocs', { dir: 'out', type: '领料出库', wh: deptWh.id, useDept: '一车间', date: '2026-12-05', items: [{ productId: p.id, qty: 10, unit: '盒' }] }, adminToken)).status, 200);

  // 对一车间二级库做盘点：实盘 20 盒 -> 账实一致
  const ck = (await req('POST', '/api/checkdocs', { wh: deptWh.id }, adminToken)).data;
  const putCk = await req('PUT', `/api/checkdocs/${ck.id}`, { version: ck.version, lines: [{ productId: p.id, counted: 20 }] }, adminToken);
  assert.equal((await req('POST', `/api/checkdocs/${ck.id}/post`, { version: putCk.data.version }, adminToken)).status, 200);

  // 验证 /api/reports/dept-stock
  const ds = (await req('GET', '/api/reports/dept-stock?to=2026-12-31', undefined, adminToken)).data;
  assert.equal(ds.sites.length, 1);
  assert.equal(ds.sites[0].whId, deptWh.id);
  assert.equal(ds.sites[0].demandUnitName, '一车间');
  assert.equal(ds.sites[0].siteCheckStatus, '账实一致');
  assert.equal(ds.sites[0].totalAmount, 600);
  assert.equal(ds.sites[0].items[0].endQ, 20);
  assert.equal(ds.sites[0].items[0].checkStatus, '账实一致');

  // 验证 material-summary 三视角：main=70, dept=20, all=90
  const msMain = (await req('GET', '/api/reports/material-summary?from=2026-12-01&to=2026-12-31&whKind=main', undefined, adminToken)).data.rows.find(r => r.productId === p.id);
  const msDept = (await req('GET', '/api/reports/material-summary?from=2026-12-01&to=2026-12-31&whKind=dept', undefined, adminToken)).data.rows.find(r => r.productId === p.id);
  const msAll = (await req('GET', '/api/reports/material-summary?from=2026-12-01&to=2026-12-31&whKind=all', undefined, adminToken)).data.rows.find(r => r.productId === p.id);
  assert.equal(msMain.endQ, 70);
  assert.equal(msDept.endQ, 20);
  assert.equal(msAll.endQ, 90);

  // 验证无成本权限脱敏
  const role = (await req('POST', '/api/roles', { name: '无成本库管', perms: ['inv.view'] }, adminToken)).data;
  await req('POST', '/api/users', { username: 'nocost_p34', name: '无成本员', password: 'Password123!', roleId: role.id }, adminToken);
  const tok = await login('nocost_p34', 'Password123!');
  const dsMasked = (await req('GET', '/api/reports/dept-stock?to=2026-12-31', undefined, tok)).data;
  assert.equal(dsMasked.canCost, false);
  assert.equal(dsMasked.sites[0].totalAmount, null);
  assert.equal(dsMasked.sites[0].items[0].endA, null);
  const yMasked = (await req('GET', '/api/reports/material-summary-year?year=2026', undefined, tok)).data;
  assert.equal(yMasked.canCost, false);
  assert.equal(yMasked.months[11].rows[0].endA, null);
});
