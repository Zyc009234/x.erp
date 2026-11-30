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
  sql.exec(`CREATE TRIGGER audit_block_bom_return BEFORE INSERT ON docs WHEN NEW.col='products' AND NEW.id='${m.id}' BEGIN SELECT RAISE(ABORT, 'injected write failure'); END`);
  try {
    await denied(500, 'POST', `/api/stockdocs/${pair.out.id}/void`, {});
    assert.equal(stored('stockDocs', pair.in.id).status, '正常');
    assert.equal(await stock(m.id), 6); assert.equal(await stock(f.id), 2);
  } finally { sql.exec('DROP TRIGGER audit_block_bom_return'); }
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

test('#13 低单位成本生产在加权平均/FIFO、销售、冲回和再领料之间不丢分', async () => {
  for (const costMethod of ['avg', 'fifo']) {
    await ok('PUT', '/api/settings', { costMethod });
    const p = await product({});
    await ok('PUT', `/api/products/${p.id}/bom`, { lines: [{ name: '免费包装', qty: 1, price: 0 }] });
    const o = await ok('POST', '/api/production-orders', { productId: p.id, qty: 1000, idempotencyKey: key() });
    await ok('POST', `/api/production-orders/${o.id}/issue`, { idempotencyKey: key() });
    const done = await ok('POST', `/api/production-orders/${o.id}/complete`, { idempotencyKey: key(), laborCents: 1 });
    assert.equal(done.costs.finishedCents, 1);
    let pp = stored('products', p.id);
    assert.equal(Math.round(pp.stock * pp.cost * 100), 1);
    assert.ok(Math.abs(pp.cost - 0.00001) < 1e-12);
    const c = await ok('POST', '/api/customers', { name: key() });
    const s = await ok('POST', '/api/orders/sales', { partyId: c.id, date: date(), items: [{ productId: p.id, qty: 1000, price: 1 }] });
    const out = await ok('POST', `/api/orders/sales/${s.id}/ship`, {});
    assert.equal(Math.round(stored('sales', s.id).items[0].cost * 1000 * 100), 1);
    const log = (await data()).stockLogs.find(l => l.ref === out.lastStockDocId || l.ref === stored('stockDocs', out.lastStockDocId).no);
    assert.equal(Math.round(log.cost * 1000 * 100), 1);
    await ok('POST', `/api/stockdocs/${out.lastStockDocId}/void`, {});
    pp = stored('products', p.id); assert.equal(Math.round(pp.stock * pp.cost * 100), 1);
    const f = await product({});
    await ok('PUT', `/api/products/${f.id}/bom`, { lines: [{ productId: p.id, qty: 1 }] });
    const next = await ok('POST', '/api/production-orders', { productId: f.id, qty: 1000, idempotencyKey: key() });
    const issued = await ok('POST', `/api/production-orders/${next.id}/issue`, { idempotencyKey: key() });
    assert.equal(issued.costs.materialCents, 1);
  }
  await ok('PUT', '/api/settings', { costMethod: 'avg' });
});

test('#15 维修新增、追加和作废按原批次恢复有效期和数量', async () => {
  const p = await product({ batch: true, cost: 1 });
  for (const [batchNo, expDate] of [['A', '2030-01-01'], ['B', '2031-01-01']]) {
    await ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', items: [{ productId: p.id, qty: 2, price: 1, batchNo, prodDate: '2026-01-01', expDate }] });
  }
  const r = await ok('POST', '/api/repairs', { deviceName: 'batch', parts: [{ productId: p.id, qty: 1 }] });
  await ok('PUT', `/api/repairs/${r.id}`, { addParts: [{ productId: p.id, qty: 2 }] });
  assert.equal(stored('stockDocs', r.stockDocId).items.flatMap(i => i.batches).reduce((n, b) => n + b.qty, 0), 3);
  await ok('POST', `/api/repairs/${r.id}/void`, {});
  const batches = (await data()).batches.filter(b => b.productId === p.id).sort((a, b) => a.no.localeCompare(b.no));
  assert.deepEqual(batches.map(b => [b.no, b.qty, b.prodDate, b.expDate]), [['A', 2, '2026-01-01', '2030-01-01'], ['B', 2, '2026-01-01', '2031-01-01']]);
  const old = await ok('POST', '/api/repairs', { deviceName: 'legacy batch', parts: [{ productId: p.id, qty: 4 }] });
  const oldDoc = stored('stockDocs', old.stockDocId);
  oldDoc.items.forEach(i => { delete i.batches; }); old.parts.forEach(i => { delete i.batches; });
  legacy('stockDocs', oldDoc); legacy('repairOrders', old);
  await ok('POST', `/api/repairs/${old.id}/void`, {});
  const restored = (await data()).batches.filter(b => b.productId === p.id).sort((a, b) => a.no.localeCompare(b.no));
  assert.deepEqual(restored.map(b => [b.no, b.qty, b.expDate]), [['A', 2, '2030-01-01'], ['B', 2, '2031-01-01']]);
});

test('#16 已完成销售出库冲回后恢复待发货，并可重新履约', async () => {
  const p = await product({ stock: 2, cost: 1 }), c = await ok('POST', '/api/customers', { name: key() });
  const s = await ok('POST', '/api/orders/sales', { partyId: c.id, date: date(), items: [{ productId: p.id, qty: 2, price: 3 }] });
  const first = await ok('POST', `/api/orders/sales/${s.id}/ship`, {});
  await ok('POST', `/api/orders/sales/${s.id}/complete`, {});
  await ok('POST', `/api/stockdocs/${first.lastStockDocId}/void`, {});
  assert.equal(stored('sales', s.id).status, '待发货'); assert.equal(stored('sales', s.id).items[0].fulfilledQty, 0);
  await ok('POST', `/api/orders/sales/${s.id}/ship`, {}); assert.equal(await stock(p.id), 0);
});

test('#17 补提折旧计入所属月份，拒绝非法或未来月份', async () => {
  await ok('POST', '/api/fixed-assets', { name: key(), buyDate: '2019-12-01', origValue: 1200, lifeMonths: 12, salvageRate: 0 });
  const before = await ok('GET', '/api/accounts/balances');
  const r = await ok('POST', '/api/fixed-assets/depreciate', { month: '2020-01' });
  assert.equal(r.totalDep, 100);
  const f = (await data()).finance.find(f => f.ref === 'ZJ-2020-01');
  assert.equal(f.date, '2020-01-31'); assert.equal(f.amount, 100); assert.equal(f.nonCash, true);
  assert.deepEqual(await ok('GET', '/api/accounts/balances'), before);
  await denied(400, 'POST', '/api/fixed-assets/depreciate', { month: '2020-13' });
  await denied(400, 'POST', '/api/fixed-assets/depreciate', { month: '2099-01' });
});

test('#18 手工流水及往来款的非有限/超安全范围金额均拒绝且不落库', async () => {
  const c = await ok('POST', '/api/customers', { name: key() });
  const count = () => sql.prepare("SELECT COUNT(*) n FROM docs WHERE col='finance'").get().n;
  const before = count();
  for (const amount of ['1e309', 'Infinity', 'NaN', '9007199254740991']) {
    await denied(400, 'POST', '/api/finance', { type: 'income', category: '其他收入', date: date(), amount });
    await denied(400, 'POST', '/api/party-payments', { partyType: 'customer', partyId: c.id, amount });
  }
  assert.equal(count(), before);
  const good = await ok('POST', '/api/finance', { type: 'income', category: '其他收入', date: date(), amount: 0.01 });
  assert.equal(good.amount, 0.01);
});

test('#19 无成本权限时，创建响应和数据下发均裁剪 BOM 嵌套成本', async () => {
  const u = await user(['bom', 'inv.in', 'inv.view', 'prod.view']);
  const m = await product({ stock: 2, cost: 7 }), f = await product({});
  await ok('PUT', `/api/products/${f.id}/bom`, { lines: [{ productId: m.id, qty: 1 }] });
  const receipt = await ok('POST', '/api/stockdocs', { dir: 'in', type: '生产入库', bom: true, items: [{ productId: f.id, qty: 1 }] }, u.token);
  const nested = receipt.items[0].mats[0]; assert.equal(nested.cost, undefined); assert.equal(nested.qty, 1);
  const listed = (await data(u.token)).stockDocs.find(d => d.id === receipt.id);
  assert.equal(listed.items[0].mats[0].cost, undefined);
  assert.equal(stored('stockDocs', receipt.id).items[0].mats[0].cost, 7);
});

test('#20 配送引用阻止删客户；历史孤立记录仅原创建人可见，拒绝无效客户', async () => {
  const a = await user(['sales', 'parties']), b = await user(['sales', 'parties']);
  const c = await ok('POST', '/api/customers', { name: key() }, a.token);
  const d = await ok('POST', '/api/deliveries', { driver: 'audit', date: date(), customerId: c.id }, a.token);
  await denied(400, 'DELETE', `/api/customers/${c.id}`, undefined, a.token);
  sql.prepare("DELETE FROM docs WHERE col='customers' AND id=?").run(c.id);
  assert.ok(!(await data(b.token)).deliveries.some(o => o.id === d.id));
  await denied(403, 'PUT', `/api/deliveries/${d.id}`, { driver: 'other' }, b.token);
  await denied(403, 'DELETE', `/api/deliveries/${d.id}`, undefined, b.token);
  await denied(404, 'POST', '/api/deliveries', { driver: 'bad', customerId: 'missing' }, b.token);
  assert.ok((await data(a.token)).deliveries.some(o => o.id === d.id));
  await ok('PUT', `/api/deliveries/${d.id}`, { customerId: '' }, a.token);
});

test('#21 作废库存单据的删除仍要求本人或 inv.others 权限', async () => {
  const u = await user(['inv.view', 'inv.void']), p = await product({ stock: 1 });
  const d = await ok('POST', '/api/stockdocs', { dir: 'out', type: '其他出库', items: [{ productId: p.id, qty: 1 }] });
  await ok('POST', `/api/stockdocs/${d.id}/void`, {});
  await denied(403, 'DELETE', `/api/stockdocs/${d.id}`, undefined, u.token);
  assert.equal(stored('stockDocs', d.id).status, '已作废');
  await ok('DELETE', `/api/stockdocs/${d.id}`);
});

test('#22 自审保护同时覆盖 fallback、历史审批和批准并付款捷径', async () => {
  const a = await user(['expense', 'exp.approve', 'finance']), b = await user(['exp.approve']);
  await ok('PUT', '/api/settings/expense-flow', { deptHeads: {}, finance: [a.user.username], gm: [], gmThreshold: 0 });
  const body = { applicant: a.user.name, date: date(), reason: 'self approval', lines: [{ category: '差旅', amount: 1 }] };
  const o = await ok('POST', '/api/expenses', body, a.token); assert.equal(o.approval.fallback, true);
  await denied(403, 'POST', `/api/expenses/${o.id}/approve`, {}, a.token);
  await denied(403, 'POST', `/api/expenses/${o.id}/reject`, { reason: 'self' }, a.token);
  await denied(403, 'POST', `/api/expenses/${o.id}/pay`, {}, a.token);
  await ok('POST', `/api/expenses/${o.id}/approve`, {}, b.token);
  await ok('POST', `/api/expenses/${o.id}/pay`, {}, a.token);
  const old = await ok('POST', '/api/expenses', body, a.token); delete old.approval; legacy('expenses', old);
  await denied(403, 'POST', `/api/expenses/${old.id}/approve`, {}, a.token);
  await denied(403, 'POST', `/api/expenses/${old.id}/pay`, {}, a.token);
  const start = frontend.indexOf('const expNeedMe =');
  const ctx = { ME: a.user, can: () => true, isAdmin: () => false };
  vm.createContext(ctx); vm.runInContext(frontend.slice(start, frontend.indexOf('\nconst expCats', start)) + '\nglobalThis.needMe = expNeedMe;', ctx);
  assert.equal(ctx.needMe(old), false);
  assert.equal(ctx.needMe({ ...old, creatorId: b.user.id }), true);
});

test('#23 CSV 导出将公式变为文本，同时保留负数金额和 CSV 引号换行', () => {
  let saved;
  const ctx = { NATIVE: false, today: date, toast: () => {}, saveFile: (name, mime, content) => { saved = content; } };
  vm.createContext(ctx);
  for (const name of ['csvCell', 'exportCSV', 'parseCSV']) vm.runInContext(functionSource(frontend, name), ctx);
  const formulas = ['=1+1', '+WEBSERVICE("https://example.invalid")', '-1+CMD()', '@SUM(A1)', ' \t=1+1'];
  ctx.exportCSV('audit', ['文本'], [...formulas.map(s => [s]), ['正常,"换行\n文字'], [-12.3], ['-12.30']]);
  const rows = ctx.parseCSV(saved.slice(1));
  formulas.forEach((s, i) => assert.equal(rows[i + 1][0], "'" + s));
  assert.equal(rows[6][0], '正常,"换行\n文字'); assert.equal(rows[7][0], '-12.3'); assert.equal(rows[8][0], '-12.30');
});
