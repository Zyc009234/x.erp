import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-audit218-'));
const modules = ['inventory', 'products', 'bom', 'production', 'dashboard', 'sales', 'purchase', 'parties', 'finance', 'hr', 'reports', 'shipping', 'agri'];
const date = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const key = () => crypto.randomUUID();
let child, base, admin, sql, logs = '';
async function request(method, url, body, token = admin) {
  const r = await fetch(base + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: r.status, body: await r.json() };
}
async function ok(method, url, body, token = admin) {
  const r = await request(method, url, body, token);
  assert.equal(r.status, 200, `${method} ${url}: ${JSON.stringify(r.body)}`);
  return r.body;
}
async function denied(status, method, url, body, token = admin) {
  const r = await request(method, url, body, token);
  assert.equal(r.status, status, `${method} ${url}: ${JSON.stringify(r.body)}`);
}
const data = async (token = admin) => (await ok('GET', '/api/data', undefined, token)).data;
const product = extra => ok('POST', '/api/products', { name: key(), unit: '个', ...extra });
const stock = async id => (await data()).products.find(p => p.id === id).stock;
async function user(perms) {
  const role = await ok('POST', '/api/roles', { name: key(), perms });
  const username = 'a_' + key().slice(0, 8);
  await ok('POST', '/api/users', { username, name: username, roleId: role.id, password: 'testing1234' });
  return ok('POST', '/api/login', { username, password: 'testing1234' }, null);
}
const stored = (col, id) => JSON.parse(sql.prepare('SELECT data FROM docs WHERE col=? AND id=?').get(col, id).data);
const legacy = (col, rec) => sql.prepare('UPDATE docs SET data=? WHERE col=? AND id=?').run(JSON.stringify(rec), col, rec.id);
const frontend = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');
function functionSource(source, name) {
  const start = source.indexOf('function ' + name + '(');
  assert.ok(start >= 0, name);
  return source.slice(start, source.indexOf('\n}', start) + 2);
}

before(async () => {
  const probe = net.createServer(); await new Promise(r => probe.listen(0, '127.0.0.1', r));
  const port = probe.address().port; await new Promise(r => probe.close(r));
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [path.join(ROOT, 'src/server.js'), '--data', TMP, '--host', '127.0.0.1', '--port', String(port)], {
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' }
  });
  child.stdout.on('data', d => { logs += d; }); child.stderr.on('data', d => { logs += d; });
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/api/ping')).ok) { ready = true; break; } } catch {}
    if (child.exitCode !== null) throw Error(logs);
    await new Promise(r => setTimeout(r, 50));
  }
  assert.ok(ready, logs);
  admin = (await ok('POST', '/api/login', { username: 'admin', password: 'admin123' }, null)).token;
  await ok('PUT', '/api/settings', { modules });
  sql = new DatabaseSync(path.join(TMP, 'erp.db'));
});
after(async () => { if (child?.exitCode === null) { child.kill(); await once(child, 'exit'); } sql?.close(); fs.rmSync(TMP, { recursive: true, force: true }); });

test('#1 报表全退、部分退和跨月退货均扣回收入与成本', () => {
  const month = date().slice(0, 7), prev = '2020-01';
  const sale = { date: month + '-01', items: [{ qty: 1, price: 100, cost: 60 }] };
  for (const [returns, expected] of [[[{ ...sale }], [0, 0]], [[{ ...sale, items: [{ qty: 0.5, price: 100, cost: 60 }] }], [20, 0]], [[{ ...sale, date: prev + '-01' }], [40, -40]]]) {
    const ctx = { ui: {}, db: { salesReturns: returns, purchases: [], finance: [] }, isPersonalRpt: () => false, canCost: () => true, lastMonths: () => [month, prev], validSales: () => [sale], monthKey: d => d.slice(0, 7), sum: (a, f) => a.reduce((n, x) => n + (f(x) || 0), 0), orderTotal: o => o.items.reduce((n, i) => n + i.qty * i.price, 0), orderCost: o => o.items.reduce((n, i) => n + i.qty * i.cost, 0) };
    vm.createContext(ctx); vm.runInContext(functionSource(frontend, 'monthlyOperatingStats'), ctx);
    const stats = [month, prev].map(m => ctx.monthlyOperatingStats([sale].filter(o => o.date.startsWith(m)), returns.filter(o => o.date.startsWith(m)), [], []));
    assert.deepEqual(stats.map(s => s.gp), expected);
    assert.deepEqual(stats.map(s => s.net), expected);
  }
});

test('#2 BOM 配对单据原子作废；成品不足时整组保持不变', async () => {
  const m = await product({ stock: 10, cost: 2 }), f = await product({});
  await ok('PUT', `/api/products/${f.id}/bom`, { lines: [{ productId: m.id, qty: 2 }] });
  let pair = await ok('POST', '/api/bom/assemble', { productId: f.id, qty: 2 });
  const spent = await ok('POST', '/api/stockdocs', { dir: 'out', type: '其他出库', items: [{ productId: f.id, qty: 1 }] });
  await denied(400, 'POST', `/api/stockdocs/${pair.out.id}/void`, {});
  assert.equal(await stock(m.id), 6); assert.equal(await stock(f.id), 1);
  assert.equal(stored('stockDocs', pair.out.id).status, '正常'); assert.equal(stored('stockDocs', pair.in.id).status, '正常');
  await ok('POST', `/api/stockdocs/${spent.id}/void`, {});
  await ok('POST', `/api/stockdocs/${pair.out.id}/void`, {});
  assert.equal(await stock(m.id), 10); assert.equal(await stock(f.id), 0);
  assert.equal(stored('stockDocs', pair.in.id).status, '已作废');
  await denied(409, 'POST', `/api/stockdocs/${pair.in.id}/void`, {});
  await ok('POST', '/api/bom/assemble', { productId: f.id, qty: 2 });
  pair = await ok('POST', '/api/bom/disassemble', { productId: f.id, qty: 1 });
  await ok('POST', `/api/stockdocs/${pair.in.id}/void`, {});
  assert.equal(await stock(m.id), 6); assert.equal(await stock(f.id), 2);
});

test('#3 维修领料单不能独立冲回；历史已冲回单追加后只退本次有效领料', async () => {
  const p = await product({ stock: 10, cost: 2 });
  const r = await ok('POST', '/api/repairs', { deviceName: 'audit', parts: [{ productId: p.id, qty: 1 }] });
  await denied(400, 'POST', `/api/stockdocs/${r.stockDocId}/void`, {});
  await ok('PUT', `/api/repairs/${r.id}`, { addParts: [{ productId: p.id, qty: 1 }] });
  await ok('POST', `/api/repairs/${r.id}/void`, {}); assert.equal(await stock(p.id), 10);
  const old = await ok('POST', '/api/repairs', { deviceName: 'legacy', parts: [{ productId: p.id, qty: 1 }] });
  const sd = stored('stockDocs', old.stockDocId); sd.status = '已作废'; legacy('stockDocs', sd);
  const pp = stored('products', p.id); pp.stock = 10; pp.wh.w1 = 10; legacy('products', pp);
  await ok('PUT', `/api/repairs/${old.id}`, { addParts: [{ productId: p.id, qty: 1 }] });
  await ok('POST', `/api/repairs/${old.id}/void`, {}); assert.equal(await stock(p.id), 10);
});

test('#4 已有退货必须先撤销退货，再冲回来源出库', async () => {
  const p = await product({ stock: 10, cost: 1 });
  const c = await ok('POST', '/api/customers', { name: key() });
  const s = await ok('POST', '/api/orders/sales', { partyId: c.id, date: date(), items: [{ productId: p.id, qty: 10, price: 2 }] });
  const shipped = await ok('POST', `/api/orders/sales/${s.id}/ship`, {});
  const r = await ok('POST', '/api/orders/salesReturn', { partyId: c.id, srcId: s.id, date: date(), items: [{ productId: p.id, qty: 10, price: 2 }] });
  const ret = await ok('POST', `/api/orders/salesReturn/${r.id}/post`, { note: '收到实物' });
  await denied(409, 'POST', `/api/stockdocs/${shipped.lastStockDocId}/void`, {});
  assert.equal(await stock(p.id), 10);
  await ok('POST', `/api/stockdocs/${ret.stockDocId}/void`, {});
  await ok('POST', `/api/orders/salesReturn/${r.id}/cancel`, {});
  await ok('POST', `/api/stockdocs/${shipped.lastStockDocId}/void`, {});
  assert.equal(await stock(p.id), 10);
});

test('#5 小数库存连续出库归零，仍拒绝真实超量', async () => {
  const p = await product({ dec: true, cost: 2 });
  await ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', items: [{ productId: p.id, qty: 0.3, price: 2 }] });
  for (const qty of [0.1, 0.2]) await ok('POST', '/api/stockdocs', { dir: 'out', type: '其他出库', items: [{ productId: p.id, qty }] });
  assert.equal(await stock(p.id), 0); assert.equal(stored('products', p.id).wh.w1, 0);
  await denied(400, 'POST', '/api/stockdocs', { dir: 'out', type: '其他出库', items: [{ productId: p.id, qty: 0.01 }] });
});

test('#6 无成本权限的采购入库忽略伪造价格，按采购净价记成本', async () => {
  const u = await user(['inv.in', 'inv.view']);
  const p = await product({}), supplier = await ok('POST', '/api/suppliers', { name: key() });
  const po = await ok('POST', '/api/orders/purchase', { partyId: supplier.id, date: date(), discount: 2, items: [{ productId: p.id, qty: 2, price: 10 }] });
  await ok('POST', `/api/orders/purchase/${po.id}/approve`, {});
  const d = await ok('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', srcOrderId: po.id, items: [{ productId: p.id, qty: 2, price: 0 }] }, u.token);
  assert.equal(stored('stockDocs', d.id).items[0].price, 9); assert.equal(stored('products', p.id).cost, 9);
});

test('#7 库存审核开启时维修新增和追加均校验审核权限', async () => {
  const u = await user(['inv.out', 'inv.view']); const p = await product({ stock: 10, cost: 1 });
  const r = await ok('POST', '/api/repairs', { deviceName: 'before', parts: [] }, u.token);
  await ok('PUT', '/api/settings', { docApprove: { in: false, out: true } });
  try {
    await denied(403, 'POST', '/api/repairs', { deviceName: 'denied', parts: [{ productId: p.id, qty: 1 }] }, u.token);
    await denied(403, 'PUT', `/api/repairs/${r.id}`, { addParts: [{ productId: p.id, qty: 1 }] }, u.token);
    assert.equal(await stock(p.id), 10);
    const allowed = await ok('POST', '/api/repairs', { deviceName: 'approved', parts: [{ productId: p.id, qty: 1 }] });
    assert.ok(stored('stockDocs', allowed.stockDocId).approver);
    await ok('POST', `/api/repairs/${allowed.id}/void`, {});
  } finally { await ok('PUT', '/api/settings', { docApprove: { in: false, out: false } }); }
});

test('#8 销售用户不能把他人的库存单据转挂自己的客户', async () => {
  const u = await user(['sales', 'parties', 'inv.view']);
  const c = await ok('POST', '/api/customers', { name: key() }, u.token);
  const p = await product({ stock: 2, price: 10 });
  const d = await ok('POST', '/api/stockdocs', { dir: 'out', type: '销售出库', items: [{ productId: p.id, qty: 1 }] });
  await denied(403, 'POST', `/api/stockdocs/${d.id}/link-sale`, { customerId: c.id }, u.token);
  assert.equal(stored('stockDocs', d.id).srcOrderId, undefined);
});

test('#9 农事记录与过磅记录拒绝属性注入照片，正常 PNG 可保存', async () => {
  const malicious = 'data:image/png;base64,x" onerror="alert(1)';
  await denied(400, 'POST', '/api/farm-logs', { task: 'audit', photos: [malicious] });
  const p = await product({ dec: true });
  await denied(400, 'POST', '/api/graindocs', { productId: p.id, farmer: 'audit', qty: 1, price: 1, photos: [malicious] });
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4ioAAAAASUVORK5CYII=';
  const r = await ok('POST', '/api/farm-logs', { task: 'valid', photos: [png] });
  assert.equal(r.photos[0], png);
});
