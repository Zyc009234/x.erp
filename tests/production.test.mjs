// Real HTTP/SQLite integration: node --test tests/production.test.mjs (Node 22+).
// Only a temporary server copy receives a test public key; production has no bypass.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import crypto from 'node:crypto';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';

const ROOT = path.resolve(import.meta.dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-production-'));
const DATA = path.join(TMP, 'data'), SERVER = path.join(TMP, 'server.js');
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const modules = ['inventory', 'products', 'bom', 'production', 'sales', 'purchase', 'finance'];
let child, redeem, port, base, admin, logs = '', db, mainOrder, mainBody;
const consumedCodes = new Set();
const key = () => crypto.randomUUID();
const date = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const sign = payload => ({ payload: JSON.stringify(payload), sig: crypto.sign(null, Buffer.from(JSON.stringify(payload)), privateKey).toString('base64') });
async function request(token, method, url, body) {
  const res = await fetch(base + url, { method, headers: {'Content-Type':'application/json', ...(token ? {Authorization:'Bearer ' + token} : {})}, body:body === undefined ? undefined : JSON.stringify(body) });
  return {status:res.status, body:await res.json()};
}
async function ok(method, url, body, token = admin) {
  const r = await request(token, method, url, body);
  assert.equal(r.status, 200, `${method} ${url}: ${JSON.stringify(r.body)}`);
  return r.body;
}
async function rejected(status, method, url, body, token = admin) {
  const r = await request(token, method, url, body);
  assert.equal(r.status, status, `${method} ${url}: ${JSON.stringify(r.body)}`);
  return r.body;
}
const data = async (token = admin) => (await ok('GET', '/api/data', undefined, token)).data;
const snapshot = () => ({docs:db.prepare('SELECT * FROM docs ORDER BY col,id').all(), layers:db.prepare('SELECT * FROM cost_layers ORDER BY id').all(), audit:db.prepare('SELECT * FROM audit ORDER BY id').all(), counters:db.prepare("SELECT value FROM meta WHERE key='counters'").get()});
async function start() {
  child = spawn(process.execPath, [SERVER, '--data', DATA, '--port', String(port), '--host', '127.0.0.1'], {
    stdio:['ignore','pipe','pipe'], env:{...process.env, XERP_STATS_URL:'', XERP_FEEDBACK_URL:'', XERP_CLOUD_URL:'', XERP_REDEEM_URL:`http://127.0.0.1:${redeem.address().port}/redeem`, XERP_DEMO:'0'}
  });
  child.stdout.on('data', d => { logs += d; }); child.stderr.on('data', d => { logs += d; });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(base + '/api/ping')).ok) return; } catch {}
    if (child.exitCode !== null) throw new Error(logs);
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('Server did not start: ' + logs);
}
async function stop() { if (child && child.exitCode === null) { child.kill(); await once(child, 'exit'); } }
async function product(extra = {}) { return ok('POST', '/api/products', {name:'生产测试 ' + key(), unit:'个', cost:0, ...extra}); }
async function bom(productId, lines) { return ok('PUT', `/api/products/${productId}/bom`, {lines}); }
async function setup({stock = 100, cost = 1.23, batch = false, dec = false, qty = 2, external = 0.1} = {}) {
  const material = await product({cost, stock, batch, dec});
  const finished = await product();
  await bom(finished.id, [{productId:material.id, qty}, ...(external === null ? [] : [{name:'包装', qty:1, price:external}])]);
  return {material, finished};
}
async function create(productId, qty = 3, extra = {}, token = admin) { return ok('POST', '/api/production-orders', {productId, qty, idempotencyKey:key(), ...extra}, token); }
async function issue(o, extra = {}, token = admin) { return ok('POST', `/api/production-orders/${o.id}/issue`, {idempotencyKey:key(), ...extra}, token); }
async function complete(o, extra = {}, token = admin) { return ok('POST', `/api/production-orders/${o.id}/complete`, {idempotencyKey:key(), ...extra}, token); }
async function user(perms) {
  const role = await ok('POST', '/api/roles', {name:key(), perms});
  const username = 'prod_' + key().slice(0, 8);
  await ok('POST', '/api/users', {username, name:username, roleId:role.id, password:'testing1234'});
  return (await ok('POST', '/api/login', {username, password:'testing1234'}, null)).token;
}
const full = ['production.view','production.create','production.issue','production.complete','bom','prod.view','inv.view','inv.out','inv.in','inv.cost'];
before(async () => {
  let source = fs.readFileSync(path.join(ROOT, 'src/server.js'), 'utf8');
  const patched = source.replace(/^const FEATURE_PUBKEY = .*;$/m, `const FEATURE_PUBKEY = ${JSON.stringify(publicKey.export({type:'spki',format:'pem'}))};`);
  assert.notEqual(source, patched);
  fs.writeFileSync(SERVER, patched);
  fs.copyFileSync(path.join(ROOT, 'src/index.html'), path.join(TMP, 'index.html'));
  redeem = http.createServer(async (req, res) => {
    let raw = ''; for await (const c of req) raw += c;
    const {code, installId} = JSON.parse(raw);
    res.setHeader('Content-Type', 'application/json');
    if (consumedCodes.has(code)) { res.writeHead(409); res.end(JSON.stringify({error:'激活码已使用'})); return; }
    const cert = sign({installId, feature:'production', issuedAt:new Date().toISOString()});
    if (code === 'XP-BADD-BADD-BADD') cert.sig = Buffer.alloc(64).toString('base64');
    else consumedCodes.add(code);
    res.end(JSON.stringify({ok:true, feature:'production', ...cert}));
  });
  await new Promise(r => redeem.listen(0, '127.0.0.1', r));
  const probe = net.createServer(); await new Promise(r => probe.listen(0, '127.0.0.1', r)); port = probe.address().port; await new Promise(r => probe.close(r));
  base = `http://127.0.0.1:${port}`;
  await start();
  admin = (await ok('POST', '/api/login', {username:'admin', password:'admin123'}, null)).token;
  await ok('PUT', '/api/settings', {modules});
  db = new DatabaseSync(path.join(DATA, 'erp.db'));
});
after(async () => { await stop(); db?.close(); if (redeem) await new Promise(r => redeem.close(r)); fs.rmSync(TMP, {recursive:true, force:true}); });

test('付费激活：未登录 401、未激活 403；既有 BOM 仍能使用', async () => {
  await rejected(401, 'GET', '/api/production-orders', undefined, null);
  await rejected(403, 'GET', '/api/production-orders');
  await rejected(403, 'POST', '/api/production-orders', {idempotencyKey:key()});
  await setup();
  assert.deepEqual((await data()).productionOrders, []);
});

test('沿用激活接口：伪造签名拒绝；一次码成功、重复兑换拒绝', async () => {
  await rejected(400, 'POST', '/api/settings/redeem', {code:'XP-BADD-BADD-BADD'});
  const r = await ok('POST', '/api/settings/redeem', {code:'XP-AAAA-BBBB-CCCC'});
  assert.ok(r.features.includes('production'));
  assert.equal(r.featureDetails.production.permanent, true);
  await rejected(409, 'POST', '/api/settings/redeem', {code:'XP-AAAA-BBBB-CCCC'});
});

test('建单：现有 BOM 快照、项目引用；不变动库存', async () => {
  const {material, finished} = await setup();
  const project = await ok('POST', '/api/projects', {name:key()});
  const before = await data();
  mainBody = {productId:finished.id, qty:3, projectId:project.id, idempotencyKey:key()};
  mainOrder = await ok('POST', '/api/production-orders', mainBody);
  assert.equal(mainOrder.status, '待领料'); assert.match(mainOrder.no, /^MO\d+/);
  assert.equal(mainOrder.projectId, project.id); assert.equal(mainOrder.bomSnapshot[0].qty, 2); assert.equal(mainOrder.bomSnapshot[0].name, material.name);
  await rejected(400, 'PUT', `/api/products/${finished.id}`, {name:finished.name, unit:'台'});
  const after = await data();
  assert.deepEqual(after.products, before.products); assert.deepEqual(after.stockLogs, before.stockLogs);
  assert.equal(after.stockDocs.length, before.stockDocs.length);
  await bom(finished.id, [{productId:material.id, qty:99}]);
  assert.equal((await ok('GET', `/api/production-orders/${mainOrder.id}`)).bomSnapshot[0].qty, 2);
  await rejected(400, 'DELETE', `/api/products/${finished.id}`);
  await rejected(400, 'DELETE', `/api/products/${material.id}`);
  await rejected(400, 'DELETE', `/api/projects/${project.id}`);
});

test('领料：按冻结 BOM 扣库存，生成领料出库并归集在制成本', async () => {
  const materialId = mainOrder.bomSnapshot[0].productId;
  const before = (await data()).products.find(p => p.id === materialId).stock;
  mainOrder = await issue(mainOrder);
  assert.equal(mainOrder.status, '生产中');
  assert.deepEqual(mainOrder.costs, {materialCents:738, externalCents:30, laborCents:0, overheadCents:0, totalCents:768, wipCents:768, finishedCents:0});
  const d = await data(), out = d.stockDocs.find(x => x.id === mainOrder.issueDocId);
  assert.equal(out.type, '领料出库'); assert.equal(out.productionOrderId, mainOrder.id); assert.equal(out.items[0].costCents, 738);
  assert.equal(d.products.find(p => p.id === materialId).stock, before - 6);
  assert.equal(d.products.find(p => p.id === mainOrder.productId).stock, 0);
});

test('完工：人工/制造费用整数分，尾差精确分摊；不重复扣料', async () => {
  const before = await data(), materialId = mainOrder.bomSnapshot[0].productId;
  mainOrder = await complete(mainOrder, {laborCents:11, overheadCents:2});
  assert.equal(mainOrder.status, '已完成'); assert.equal(mainOrder.costs.totalCents, 781);
  assert.equal(mainOrder.costs.wipCents, 0); assert.equal(mainOrder.costs.finishedCents, 781);
  const d = await data(), receipt = d.stockDocs.find(x => x.id === mainOrder.receiptDocId);
  assert.equal(receipt.type, '生产入库'); assert.equal(receipt.bom, undefined);
  assert.equal(receipt.items.length, 2); assert.equal(receipt.items.reduce((n, i) => n + i.costCents, 0), 781);
  assert.equal(Math.round(receipt.items.reduce((n, i) => n + i.qty * i.price, 0) * 100), 781);
  assert.equal(d.products.find(p => p.id === materialId).stock, before.products.find(p => p.id === materialId).stock);
  assert.equal(d.products.find(p => p.id === mainOrder.productId).stock, 3);
});

test('状态机：未领料不能完工，不能重复领料、重复完工', async () => {
  const {finished} = await setup(); const o = await create(finished.id);
  await rejected(409, 'POST', `/api/production-orders/${o.id}/complete`, {idempotencyKey:key()});
  await rejected(409, 'POST', `/api/production-orders/${mainOrder.id}/issue`, {idempotencyKey:key()});
  await rejected(409, 'POST', `/api/production-orders/${mainOrder.id}/complete`, {idempotencyKey:key()});
});

test('幂等：建单并发重试只建一张，同键不同参数/动作 409', async () => {
  const before = snapshot();
  const results = await Promise.all(Array.from({length:8}, () => ok('POST', '/api/production-orders', mainBody)));
  assert.ok(results.every(o => o.id === mainOrder.id)); assert.deepEqual(snapshot(), before);
  await rejected(409, 'POST', '/api/production-orders', {...mainBody, qty:4});
  await rejected(409, 'POST', `/api/production-orders/${mainOrder.id}/complete`, {idempotencyKey:mainBody.idempotencyKey});
  await rejected(400, 'POST', '/api/production-orders', {productId:mainOrder.productId, qty:1});
});

test('领料/完工并发幂等：库存、流水、成本、审计不重复', async () => {
  const {material, finished} = await setup(); let o = await create(finished.id, 1);
  for (const action of ['issue','complete']) {
    const body = {idempotencyKey:key()};
    const r = await Promise.all(Array.from({length:6}, () => ok('POST', `/api/production-orders/${o.id}/${action}`, body)));
    assert.ok(r.every(x => x.id === o.id && x.status === r[0].status)); o = r[0];
    const before = snapshot(); await ok('POST', `/api/production-orders/${o.id}/${action}`, body); assert.deepEqual(snapshot(), before);
    await rejected(409, 'POST', `/api/production-orders/${o.id}/${action}`, {...body, date:date()});
  }
  const d = await data(); assert.equal(d.products.find(p => p.id === material.id).stock, 98);
  assert.equal(d.stockDocs.filter(x => x.productionOrderId === o.id).length, 2);
});

test('缺料：多行领料整单回滚；补库存后原幂等键可以重试', async () => {
  const a = await product({stock:10, cost:2}), b = await product({stock:0, cost:3}), p = await product();
  await bom(p.id, [{productId:a.id, qty:1}, {productId:b.id, qty:1}]);
  const o = await create(p.id, 2), body = {idempotencyKey:key()}, before = snapshot();
  await rejected(400, 'POST', `/api/production-orders/${o.id}/issue`, body); assert.deepEqual(snapshot(), before);
  await ok('POST', '/api/stockdocs', {dir:'in', type:'其他入库', items:[{productId:b.id, qty:2, price:3}]});
  assert.equal((await ok('POST', `/api/production-orders/${o.id}/issue`, body)).status, '生产中');
});

test('领料中途金额溢出：原料、批次、FIFO 成本层、单号及审计全部回滚', async () => {
  await ok('PUT', '/api/settings', {costMethod:'fifo'});
  const {finished} = await setup({batch:true, external:1e14}); const o = await create(finished.id);
  const before = snapshot();
  await rejected(400, 'POST', `/api/production-orders/${o.id}/issue`, {idempotencyKey:key()});
  assert.deepEqual(snapshot(), before);
  await ok('PUT', '/api/settings', {costMethod:'avg'});
});

test('批量创建：失败全部回滚；成功整批幂等', async () => {
  const {finished} = await setup(), before = snapshot();
  const body = {idempotencyKey:key(), orders:[{productId:finished.id, qty:1}, {productId:'missing', qty:1}]};
  await rejected(404, 'POST', '/api/production-orders/batch', body); assert.deepEqual(snapshot(), before);
  body.orders[1] = {productId:finished.id, qty:2};
  const r = await ok('POST', '/api/production-orders/batch', body); assert.equal(r.length, 2);
  const after = snapshot(); assert.deepEqual(await ok('POST', '/api/production-orders/batch', body), r); assert.deepEqual(snapshot(), after);
  await rejected(400, 'POST', '/api/production-orders/batch', {idempotencyKey:key(), orders:[]});
});

test('FIFO：使用真实消耗层总成本，不能用四位单价乘回后丢分', async () => {
  await ok('PUT', '/api/settings', {costMethod:'fifo'});
  const {material, finished} = await setup({stock:0, qty:1, external:null});
  await ok('POST', '/api/stockdocs', {dir:'in', type:'采购入库', items:[{productId:material.id, qty:1, price:0.01}, {productId:material.id, qty:4999, price:0.002}]});
  let o = await create(finished.id, 5000); o = await issue(o);
  assert.equal(o.costs.materialCents, 1001); o = await complete(o);
  const d = await data(), receipt = d.stockDocs.find(x => x.id === o.receiptDocId);
  assert.equal(receipt.items.reduce((n, i) => n + i.costCents, 0), 1001);
  const layers = db.prepare('SELECT qty,unit FROM cost_layers WHERE product_id=?').all(finished.id);
  assert.equal(Math.round(layers.reduce((n, l) => n + l.qty * l.unit, 0) * 100), 1001);
  assert.equal(d.products.find(p => p.id === material.id).stock, 0);
  const out = d.stockLogs.find(l => l.ref === o.issueDocNo);
  assert.equal(out.costCents, 1001);
  const html = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');
  const source = html.slice(html.indexOf('const logAsc ='), html.indexOf('function monthRange('));
  const context = vm.createContext({db:d, META:{defaultWh:'w1'}, voidedDocNos:() => new Set(), isVoidedLog:l => !!l.voided, whQty:(p,w) => w ? p.wh[w] || 0 : p.stock});
  vm.runInContext(source, context);
  const summary = context.stockSummary(date(), date());
  assert.equal(Math.round(summary.find(r => r.p.id === material.id).outA * 100), 1001);
  assert.equal(Math.round(summary.find(r => r.p.id === finished.id).inA * 100), 1001);
  await ok('PUT', '/api/settings', {costMethod:'avg'});
});

test('移动加权：领料时取最新实际成本；不使用建单时估算成本', async () => {
  const {material, finished} = await setup({stock:2, cost:1, qty:1, external:null});
  const o = await create(finished.id, 2);
  await ok('POST', '/api/stockdocs', {dir:'in', type:'采购入库', items:[{productId:material.id, qty:2, price:3}]});
  assert.equal((await issue(o)).costs.materialCents, 400);
});

test('十进制半分按行四舍五入，浮点数 1.005 不会少一分', async () => {
  const {finished} = await setup({stock:0, external:null});
  await bom(finished.id, [{name:'外购物料', qty:1, price:1.005}]);
  let o = await create(finished.id, 1); o = await issue(o);
  assert.equal(o.costs.externalCents, 101); assert.equal(o.issueDocId, undefined);
  assert.equal((await complete(o)).costs.finishedCents, 101);
});

test('分仓 / 小数原料 / 批次：只扣领料仓，成品进入指定仓', async () => {
  const wh = await ok('POST', '/api/warehouses', {name:key(), code:key().slice(0,8)});
  const {material, finished} = await setup({stock:10, dec:true, batch:true, qty:0.25, external:null});
  let o = await create(finished.id, 2, {receiptWh:wh.id}); o = await issue(o); o = await complete(o);
  const d = await data(), p = d.products.find(p => p.id === finished.id), m = d.products.find(p => p.id === material.id);
  assert.equal(m.stock, 9.5); assert.equal(m.wh.w1, 9.5); assert.equal(p.wh[wh.id], 2); assert.equal(p.wh.w1 || 0, 0);
  assert.equal(d.batches.filter(b => b.productId === material.id).reduce((n, b) => n + b.qty, 0), 9.5);
});

test('输入校验：缺 BOM、数量、序列号、非法日期和费用均拒绝，无残留', async () => {
  const {material, finished} = await setup(); const empty = await product();
  for (const body of [{productId:empty.id, qty:1}, ...[0,-1,1.5,'2',1000001].map(qty => ({productId:finished.id, qty})), {productId:finished.id, qty:1, date:'2026-02-30'}, {productId:finished.id, qty:1, date:'2999-01-01'}, {productId:finished.id, qty:1, receiptWh:'missing'}]) {
    await rejected(400, 'POST', '/api/production-orders', {...body, idempotencyKey:key()});
  }
  const serial = await product({serial:true}); await bom(serial.id, [{productId:material.id, qty:1}]);
  await rejected(400, 'POST', '/api/production-orders', {productId:serial.id, qty:1, idempotencyKey:key()});
  const o = await issue(await create(finished.id, 1));
  const before = snapshot();
  for (const laborCents of [-1,0.5,'100',Number.MAX_SAFE_INTEGER + 1]) await rejected(400, 'POST', `/api/production-orders/${o.id}/complete`, {laborCents, idempotencyKey:key()});
  await rejected(400, 'POST', `/api/production-orders/${o.id}/complete`, {laborCents:Number.MAX_SAFE_INTEGER, overheadCents:1, idempotencyKey:key()});
  await rejected(400, 'POST', `/api/production-orders/${o.id}/complete`, {laborCents:Number.MAX_SAFE_INTEGER - (await ok('GET', `/api/production-orders/${o.id}`)).costs.totalCents, idempotencyKey:key()});
  assert.deepEqual(snapshot(), before);
});

test('接口权限：生产权限不能替代库存权限，建单需要 BOM 权限', async () => {
  const {finished} = await setup(); const view = await user(['production.view']);
  await rejected(403, 'POST', '/api/production-orders', {productId:finished.id, qty:1, idempotencyKey:key()}, view);
  const createOnly = await user(['production.view','production.create','prod.view']);
  await rejected(403, 'POST', '/api/production-orders', {productId:finished.id, qty:1, idempotencyKey:key()}, createOnly);
  const noOut = await user(full.filter(p => p !== 'inv.out')); let o = await create(finished.id, 1, {}, noOut);
  await rejected(403, 'POST', `/api/production-orders/${o.id}/issue`, {idempotencyKey:key()}, noOut);
  const noIn = await user(full.filter(p => p !== 'inv.in')); o = await issue(await create(finished.id, 1, {}, noIn), {}, noIn);
  await rejected(403, 'POST', `/api/production-orders/${o.id}/complete`, {idempotencyKey:key()}, noIn);
});

test('数据隔离和成本遮罩：列表、详情、建单/重试及关联库存单均不泄露', async () => {
  const token = await user(full.filter(p => p !== 'inv.cost')), other = await user(full);
  const {finished} = await setup(); let o = await create(finished.id, 1, {}, token);
  assert.equal(o.costs, undefined); assert.ok(o.bomSnapshot.every(l => l.price === undefined));
  await rejected(403, 'GET', `/api/production-orders/${o.id}`, undefined, other);
  await rejected(403, 'POST', `/api/production-orders/${o.id}/issue`, {idempotencyKey:key()}, other);
  assert.ok(!(await ok('GET', '/api/production-orders', undefined, other)).some(x => x.id === o.id));
  const body = {idempotencyKey:key()}; o = await ok('POST', `/api/production-orders/${o.id}/issue`, body, token);
  assert.equal(o.costs, undefined); assert.equal((await ok('POST', `/api/production-orders/${o.id}/issue`, body, token)).costs, undefined);
  await rejected(403, 'POST', `/api/production-orders/${o.id}/complete`, {idempotencyKey:key(), laborCents:1}, token);
  o = await complete(o, {}, token); const d = await data(token);
  const own = d.productionOrders.find(x => x.id === o.id); assert.equal(own.costs, undefined);
  assert.ok(d.stockDocs.filter(x => x.productionOrderId === o.id).every(d => d.items.every(i => i.costCents === undefined && i.price === undefined)));
  assert.deepEqual(d.productionRequests, []);
  assert.ok(d.stockLogs.every(l => l.costCents === undefined));
  assert.equal((await ok('GET', `/api/production-orders/${o.id}`, undefined, token)).costs, undefined);
});

test('模块关闭：读、写、重试和数据下发全部拒绝', async () => {
  await ok('PUT', '/api/settings', {modules:modules.filter(m => m !== 'production')});
  try {
    await rejected(403, 'GET', '/api/production-orders');
    await rejected(403, 'GET', `/api/production-orders/${mainOrder.id}`);
    await rejected(403, 'POST', '/api/production-orders', mainBody);
    await rejected(403, 'POST', `/api/production-orders/${mainOrder.id}/issue`, {idempotencyKey:key()});
    assert.deepEqual((await data()).productionOrders, []);
  } finally { await ok('PUT', '/api/settings', {modules}); }
});

test('出入库审核启用：没有审核权限不能过账，有权限记录审核人', async () => {
  const token = await user(full); const {finished} = await setup(); const o = await create(finished.id, 1, {}, token);
  await ok('PUT', '/api/settings', {docApprove:{in:true,out:true}});
  try {
    await rejected(403, 'POST', `/api/production-orders/${o.id}/issue`, {idempotencyKey:key()}, token);
    let r = await issue(o);
    await rejected(403, 'POST', `/api/production-orders/${o.id}/complete`, {idempotencyKey:key()}, token);
    r = await complete(r); const d = await data();
    for (const doc of d.stockDocs.filter(x => x.productionOrderId === r.id)) { assert.ok(doc.approver); assert.ok(doc.approvedAt); assert.equal(doc.status, '正常'); }
  } finally { await ok('PUT', '/api/settings', {docApprove:{in:false,out:false}}); }
});

test('关联单据防绕过：不能单独改/删/作废生产领料或入库单', async () => {
  const before = snapshot();
  for (const id of [mainOrder.issueDocId,mainOrder.receiptDocId]) {
    await rejected(409, 'POST', `/api/stockdocs/${id}/void`, {reason:'绕过订单'});
    await rejected(409, 'PUT', `/api/stockdocs/${id}`, {});
    await rejected(409, 'DELETE', `/api/stockdocs/${id}`);
  }
  assert.deepEqual(snapshot(), before);
});

test('BOM 原生产入库/组装路径回归：仍可生产并冲回原料', async () => {
  const {material, finished} = await setup({stock:10, qty:2, external:null});
  const receipt = await ok('POST', '/api/stockdocs', {dir:'in', type:'生产入库', bom:true, items:[{productId:finished.id, qty:2, price:0}]});
  assert.equal((await data()).products.find(x => x.id === material.id).stock, 6);
  await ok('POST', `/api/stockdocs/${receipt.id}/void`, {reason:'原功能回归'});
  assert.equal((await data()).products.find(x => x.id === material.id).stock, 10);
  await ok('POST', '/api/bom/assemble', {productId:finished.id, qty:1});
  assert.equal((await data()).products.find(x => x.id === material.id).stock, 8);
});

test('备份/恢复包含订单与幂等记录，恢复后重试不会重复创建', async () => {
  const backup = await ok('GET', '/api/backup');
  assert.ok(backup.data.productionOrders.some(x => x.id === mainOrder.id)); assert.ok(backup.data.productionRequests.length);
  await ok('POST', '/api/restore', backup);
  const before = snapshot(); assert.equal((await ok('POST', '/api/production-orders', mainBody)).id, mainOrder.id); assert.deepEqual(snapshot(), before);
});

test('服务重启后离线激活、订单、幂等仍有效', async () => {
  await stop(); await start();
  assert.ok((await ok('GET', '/api/data')).settings.features.includes('production'));
  const before = snapshot(); assert.equal((await ok('POST', '/api/production-orders', mainBody)).id, mainOrder.id); assert.deepEqual(snapshot(), before);
});

test('凭证运行时验证：换机器、错误功能、过期、伪造签名均拒绝', async () => {
  const getMeta = key => JSON.parse(db.prepare('SELECT value FROM meta WHERE key=?').get(key).value);
  const features = getMeta('features'), installId = getMeta('installId');
  try {
    for (const cert of [sign({installId:'0'.repeat(32), feature:'production'}), sign({installId, feature:'preprint'}), sign({installId, feature:'production', expiresAt:'2000-01-01T00:00:00Z'}), {...features.production,sig:Buffer.alloc(64).toString('base64')}]) {
      db.prepare('UPDATE meta SET value=? WHERE key=?').run(JSON.stringify({...features,production:cert}), 'features');
      await rejected(403, 'GET', '/api/production-orders');
      await rejected(403, 'POST', '/api/production-orders', mainBody);
      assert.deepEqual((await data()).productionOrders, []);
    }
  } finally { db.prepare('UPDATE meta SET value=? WHERE key=?').run(JSON.stringify(features), 'features'); }
});

test('前端脚本可解析，真实服务提供生产订单和激活入口', async () => {
  const html = await (await fetch(base)).text();
  for (const m of html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)) new vm.Script(m[1]);
  assert.match(html, /function pageProduction\(/); assert.match(html, /function productionNew\(/); assert.match(html, /production: '生产制造'/);
  assert.doesNotMatch(logs, /服务器内部错误|\s错误\s/);
});
