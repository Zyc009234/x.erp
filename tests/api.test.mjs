// x.erp 后端接口测试：在临时数据目录启动一个真实的服务端，通过 HTTP 调接口检查结果
// 运行：node --test tests/api.test.mjs（需要 Node 22+，不依赖任何第三方包）
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-test-'));
const PORT = 20000 + Math.floor(Math.random() * 20000);
const BASE = `http://127.0.0.1:${PORT}`;
let srv, admin;

async function call(token, method, url, body) {
  const r = await fetch(BASE + url, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  return { ...(Array.isArray(j) ? { list: j } : j), http: r.status };  // 单据本身也有 status 字段，HTTP 状态码另放
}
// 期望成功：失败时把服务端的错误信息带出来
async function ok(token, method, url, body) {
  const r = await call(token, method, url, body);
  assert.equal(r.http, 200, `${method} ${url} → ${r.http} ${r.error || ''}`);
  return r;
}
async function login(username, password) { return (await ok(null, 'POST', '/api/login', { username, password })).token; }
const round4 = n => Math.round(n * 1e4) / 1e4;
const data = async (token = admin) => (await ok(token, 'GET', '/api/data')).data;
const prod = async (id, token = admin) => (await data(token)).products.find(p => p.id === id);
const doc = async (id, token = admin) => (await data(token)).stockDocs.find(o => o.id === id);
const setApprove = (inOn, outOn) => ok(admin, 'PUT', '/api/settings', { docApprove: { in: inOn, out: outOn } });
async function newProduct(sku, extra = {}) { return ok(admin, 'POST', '/api/products', { sku, name: '测试商品' + sku, unit: '个', cost: 0, price: 10, ...extra }); }
const inDoc = (token, items, extra = {}) => call(token, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items, ...extra });
const outDoc = (token, items, extra = {}) => call(token, 'POST', '/api/stockdocs', { dir: 'out', type: '领料出库', items, ...extra });
async function newUser(username, roleId) {
  await ok(admin, 'POST', '/api/users', { username, name: username, roleId, password: 'test123456' });
  return login(username, 'test123456');
}

// 模拟快递鸟：校验签名，按 RequestType 返回结果，收到的请求记在 kdnReqs 里
const KDN_KEY = 'test-app-key', kdnReqs = [], statsReqs = [], fbStore = [];
let kdnMock;
const FAKE_PKG = Buffer.from('fake-update-package-2.9.3'), FAKE_SHA = crypto.createHash('sha256').update(FAKE_PKG).digest('hex');
let badPkg = false;
async function startKdnMock() {
  const http = await import('node:http'), crypto = await import('node:crypto');
  kdnMock = http.createServer((req, res) => {
    const origin = 'http://' + (req.headers.host || '127.0.0.1');
    if (req.method === 'GET' && req.url === '/updates.json') {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ schema: 1, latest: '99.0.0', publishedAt: '2026-11-14T18:00:00+08:00', notes: ['测试更新说明'],
        packages: { windows: { version: '99.0.0', url: origin + '/pkg', sha256: FAKE_SHA, size: FAKE_PKG.length, file: 'xerp-99.0.0-windows-x64-setup.exe', kind: 'exe' } } }));
      return;
    }
    if (req.method === 'GET' && req.url === '/pkg') { res.end(badPkg ? Buffer.from('bad-package') : FAKE_PKG); return; }
    let b = ''; req.on('data', c => { b += c; });
    req.on('end', () => {
      if (req.url === '/stats') { statsReqs.push(JSON.parse(b)); res.end('{"ok":true}'); return; }  // 匿名使用统计
      // 留言服务：/fb 收留言，/fb/mine 按 token 返回留言和回复（测试里直接改 fbStore 模拟作者回复）
      if (req.url === '/fb') { const x = JSON.parse(b), fid = fbStore.length + 1; fbStore.push({ ...x, fid, reply: '', replied: '', public: false }); res.end(JSON.stringify({ fid })); return; }
      if (req.url === '/fb/mine') { const t = JSON.parse(b).token; res.end(JSON.stringify(fbStore.filter(x => x.token === t).map(({ fid, text, reply, replied, public: pub }) => ({ fid, created: '', text, reply, replied, public: pub })))); return; }
      const p = new URLSearchParams(b), type = req.url.slice(1), data = JSON.parse(p.get('RequestData'));
      const sign = Buffer.from(crypto.createHash('md5').update(p.get('RequestData') + KDN_KEY, 'utf8').digest('hex')).toString('base64');
      kdnReqs.push({ type, data, ebid: p.get('EBusinessID'), signOk: sign === p.get('DataSign') });
      const out = sign !== p.get('DataSign') ? { Success: false, Reason: '数据签名不正确' }
        : type === '1007' ? (data.Receiver.Mobile === '00000000000' ? { Success: false, ResultCode: '105', Reason: '收件人手机号不正确' }
          : { Success: true, ResultCode: '100', Order: { OrderCode: data.OrderCode, ShipperCode: data.ShipperCode, LogisticCode: 'KDN' + kdnReqs.length }, PrintTemplate: '<html><body>面单 ' + data.OrderCode + '</body></html>' })
        : type === '1147' ? { Success: true, ResultCode: '100' }
        : type === '1002' ? { Success: true, State: data.LogisticCode === '0000000000' ? '0' : '3', Traces: [{ AcceptTime: '2026-10-26 09:00:00', AcceptStation: '已揽收' }, { AcceptTime: '2026-10-27 15:00:00', AcceptStation: '已签收，签收人：本人' }] }
        : { Success: false, Reason: '未知指令' };
      res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(out));
    });
  });
  await new Promise(r => kdnMock.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${kdnMock.address().port}`;
}

before(async () => {
  const kdnBase = await startKdnMock();
  srv = spawn(process.execPath, [path.join(ROOT, 'src', 'server.js'), '--data', DATA, '--port', String(PORT)], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, XERP_KDN_BASE: kdnBase, XERP_STATS_URL: kdnBase + '/stats', XERP_STATS_DELAY: '200', XERP_FEEDBACK_URL: kdnBase + '/fb', XERP_UPDATE_URL: kdnBase + '/updates.json', XERP_PLAT: 'win32', XERP_UPDATE_ALLOW_LOCAL: '1' } });
  let log = ''; srv.stdout.on('data', d => { log += d; }); srv.stderr.on('data', d => { log += d; });
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(BASE + '/api/ping')).ok) break; } catch (e) {}
    if (i === 99) throw new Error('服务端没有启动：\n' + log);
    await new Promise(r => setTimeout(r, 100));
  }
  admin = await login('admin', 'admin123');
  await ok(admin, 'POST', '/api/clear', { password: 'admin123' });  // 清掉演示数据，从空库开始
});
after(() => { srv && srv.kill(); kdnMock && kdnMock.close(); try { fs.rmSync(DATA, { recursive: true, force: true }); } catch (e) {} });

test('登录：密码错误被拒绝，未登录不能访问数据', async () => {
  assert.equal((await call(null, 'POST', '/api/login', { username: 'admin', password: 'wrong' })).http, 401);
  assert.equal((await call(null, 'GET', '/api/data')).http, 401);
  const ping = await ok(null, 'GET', '/api/ping');
  assert.equal(ping.app, 'XERP');
});

test('商品：品牌可保存，商品编码留空自动生成且不重复', async () => {
  const a = await ok(admin, 'POST', '/api/products', { name: '自动编码商品A', brand: '测试品牌', unit: '个', price: 12 });
  assert.match(a.sku, /^P\d{8}-\d{3}$/);
  assert.equal(a.brand, '测试品牌');
  const b = await ok(admin, 'POST', '/api/products', { name: '自动编码商品B', unit: '个', price: 12 });
  assert.match(b.sku, /^P\d{8}-\d{3}$/);
  assert.notEqual(a.sku, b.sku);
  assert.equal((await prod(a.id)).brand, '测试品牌');
});

test('管理员修正商品成本：库存数量不变，写审计，普通角色被拒绝', async () => {
  const p = await newProduct('COSTADJ1', { cost: 5 });
  await inDoc(admin, [{ productId:p.id, qty:10, price:5 }]);
  const r = await ok(admin, 'PUT', `/api/products/${p.id}/cost`, { cost:7.5, reason:'录入成本错误' });
  assert.equal(r.cost, 7.5);
  const q = await prod(p.id);
  assert.equal(q.stock, 10); assert.equal(q.cost, 7.5);
  const clerk = await newUser('costclerk', 'r_wh');
  assert.equal((await call(clerk, 'PUT', `/api/products/${p.id}/cost`, { cost:1, reason:'x' })).http, 403);
});

test('入库单 / 出库单：改库存，成本按移动加权平均', async () => {
  const p = await newProduct('T001');
  const r1 = await inDoc(admin, [{ productId: p.id, qty: 10, price: 5 }]);
  assert.equal(r1.http, 200); assert.equal(r1.status, '正常');
  await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: p.id, qty: 10, price: 7 }] });
  let q = await prod(p.id);
  assert.equal(q.stock, 20); assert.equal(q.cost, 6);
  const o = await outDoc(admin, [{ productId: p.id, qty: 5 }]);
  assert.equal(o.http, 200);
  q = await prod(p.id);
  assert.equal(q.stock, 15); assert.equal(q.cost, 6);
  assert.equal((await doc(o.id)).items[0].price, 6, '出库按当前成本计价');
});

test('出库数量超过库存被拒绝，库存不变', async () => {
  const p = await newProduct('T002');
  await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: p.id, qty: 3, price: 1 }] });
  const r = await outDoc(admin, [{ productId: p.id, qty: 4 }]);
  assert.equal(r.http, 400); assert.match(r.error, /库存不足/);
  assert.equal((await prod(p.id)).stock, 3);
});

test('作废入库单把货扣回，作废出库单把货退回', async () => {
  const p = await newProduct('T003');
  const a = await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: p.id, qty: 8, price: 2 }] });
  const b = await ok(admin, 'POST', '/api/stockdocs', { dir: 'out', type: '领料出库', items: [{ productId: p.id, qty: 3 }] });
  await ok(admin, 'POST', `/api/stockdocs/${b.id}/void`, { reason: '开错了' });
  assert.equal((await prod(p.id)).stock, 8);
  await ok(admin, 'POST', `/api/stockdocs/${a.id}/void`, { reason: '开错了' });
  assert.equal((await prod(p.id)).stock, 0);
  assert.equal((await call(admin, 'POST', `/api/stockdocs/${a.id}/void`, {})).http, 400, '不能重复作废');
});

test('批量导入入库单 / 出库单：按单据编号合并行，整批校验', async () => {
  const p = await newProduct('IMPDOC1');
  const rows = [
    { doc:'RK-IMP-1', date:'2026-11-05', dir:'入库', type:'采购入库', party:'导入供应商', sku:'IMPDOC1', qty:5, unit:'个', price:4 },
    { doc:'RK-IMP-1', date:'2026-11-05', dir:'入库', type:'采购入库', party:'导入供应商', sku:'IMPDOC1', qty:2, unit:'个', price:6 },
    { doc:'CK-IMP-1', date:'2026-11-05', dir:'出库', type:'领料出库', party:'生产部', sku:'IMPDOC1', qty:3, unit:'个' }
  ];
  const r = await ok(admin, 'POST', '/api/stockdocs/import', {rows});
  assert.equal(r.docs, 2); assert.equal(r.rows.length, 3);
  const q = await prod(p.id);
  assert.equal(q.stock, 4);
  assert.ok(Math.abs(q.cost - 32 / 7) < 0.0001);
  const before = q.stock;
  const bad = await call(admin, 'POST', '/api/stockdocs/import', {rows:[{doc:'BAD-IMP', date:'2026-11-05', dir:'入库', type:'其他入库', sku:'NOT-EXIST', qty:1}]});
  assert.equal(bad.http, 400);
  assert.equal((await prod(p.id)).stock, before, '出错时整批不写入');
});

test('批量导入销售单 / 采购单：按单据编号合并行并校验往来单位', async () => {
  await ok(admin, 'PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'] });
  const p = await newProduct('IMPORD1', { price: 18, cost: 8 });
  const c = await ok(admin, 'POST', '/api/customers', { name: '导入销售客户', contact: '张三', phone: '13800000001' });
  const s = await ok(admin, 'POST', '/api/suppliers', { name: '导入采购供应商', contact: '李四', phone: '13800000002' });
  const r = await ok(admin, 'POST', '/api/stockdocs/import', { rows: [
    { doc:'XS-IMP-1', date:'2026-11-05', dir:'销售', type:'销售单', party:'导入销售客户', address:'本单地址', sku:'IMPORD1', qty:2, price:18 },
    { doc:'XS-IMP-1', date:'2026-11-05', dir:'销售', type:'销售单', party:'导入销售客户', address:'本单地址', sku:'IMPORD1', qty:1, price:0 },
    { doc:'CG-IMP-1', date:'2026-11-05', dir:'采购', type:'采购单', party:'导入采购供应商', sku:'IMPORD1', qty:5, price:8 }
  ]});
  assert.equal(r.docs, 2);
  const d = await data();
  const sales = d.sales.find(o => o.no === r.numbers[0]);
  const purchase = d.purchases.find(o => o.no === r.numbers[1]);
  assert.equal(sales.items.length, 2); assert.equal(sales.address, '本单地址');
  assert.equal(purchase.items.length, 1); assert.equal(purchase.items[0].qty, 5);
  const bad = await call(admin, 'POST', '/api/stockdocs/import', { rows:[{doc:'XS-BAD', date:'2026-11-05', dir:'销售', party:'不存在客户', sku:'IMPORD1', qty:1, price:1}] });
  assert.equal(bad.http, 400);
});

test('项目档案：新建、改名同步出入库单、已引用不能删除', async () => {
  const p = await newProduct('PRJ2');
  const pr = await ok(admin, 'POST', '/api/projects', { name:'3号工地', status:'进行中', startDate:'2026-11-01', manager:'管理员' });
  const d = await ok(admin, 'POST', '/api/stockdocs', { dir:'in', type:'采购入库', project:'3号工地', items:[{productId:p.id, qty:1, price:1}] });
  const e = await ok(admin, 'PUT', `/api/projects/${pr.id}`, { name:'3号工地二期', status:'暂停', startDate:'2026-11-01' });
  assert.equal(e.name, '3号工地二期');
  assert.equal((await doc(d.id)).project, '3号工地二期');
  assert.equal((await call(admin, 'DELETE', `/api/projects/${pr.id}`)).http, 400, '已引用项目不能删除');
});

test('商品分类支持子分类：父级改名同步子级，父级不能直接删除', async () => {
  const p = await newProduct('CATSUB1', { category:'电子产品/手机' });
  await ok(admin, 'PUT', '/api/categories', { list:['电子产品','电子产品/手机'], rename:{from:'电子产品', to:'数码'} });
  const after = (await data()).products.find(x => x.id === p.id);
  assert.equal(after.category, '数码/手机');
  const bad = await call(admin, 'PUT', '/api/categories', { list:['数码','数码/手机'], remove:'数码' });
  assert.equal(bad.http, 400);
});

test('多单位：按箱录入换算成基本单位', async () => {
  const p = await newProduct('T004', { units: [{ name: '箱', rate: 12 }] });
  const r = await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: p.id, unit: '箱', qty: 2, price: 24 }] });
  const q = await prod(p.id);
  assert.equal(q.stock, 24); assert.equal(q.cost, 2);
  const it = (await doc(r.id)).items[0];
  assert.equal(it.uqty, 2); assert.equal(it.unit, '箱'); assert.equal(it.qty, 24);
});

test('多单位组：三级包装、每级条码、默认采购/销售单位，基本单位使用后锁定', async () => {
  const p = await ok(admin, 'POST', '/api/products', {
    sku: 'UNIT3-1', name: '三级包装商品', unit: '盒', barcode: '6900000777001',
    buyUnit: '外箱', saleUnit: '中包装',
    units: [{ name: '中包装', rate: 10, barcode: '6900000777002', price: 32 }, { name: '外箱', rate: 100, barcode: '6900000777003', price: 300 }],
  });
  assert.equal(p.unit, '盒'); assert.equal(p.buyUnit, '外箱'); assert.equal(p.saleUnit, '中包装');
  assert.deepEqual(p.units, [{ name: '中包装', rate: 10, barcode: '6900000777002', price: 32 }, { name: '外箱', rate: 100, barcode: '6900000777003', price: 300 }]);
  const bad = await call(admin, 'POST', '/api/products', {
    sku: 'UNIT3-BAD', name: '默认单位错误', unit: '盒', buyUnit: '箱', units: [{ name: '中包装', rate: 10 }],
  });
  assert.equal(bad.http, 400); assert.match(bad.error, /默认采购单位/);
  const r = await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: p.id, unit: '外箱', qty: 1, price: 100 }] });
  assert.equal((await prod(p.id)).stock, 100);
  assert.equal((await doc(r.id)).items[0].qty, 100);
  const locked = await call(admin, 'PUT', `/api/products/${p.id}`, { unit: '个' });
  assert.equal(locked.http, 400); assert.match(locked.error, /基本单位已经使用过/);
  const impLocked = await call(admin, 'POST', '/api/products/import', { rows: [{ sku: 'UNIT3-1', unit: '个' }] });
  assert.equal(impLocked.http, 400); assert.match(impLocked.error, /基本单位已经使用过/);
});

test('盘点单：审核后按差异盘盈盘亏', async () => {
  const p = await newProduct('T005');
  await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: p.id, qty: 10, price: 1 }] });
  const c = await ok(admin, 'POST', '/api/checkdocs', { productIds: [p.id] });
  await ok(admin, 'POST', `/api/checkdocs/${c.id}/post`, { lines: [{ productId: p.id, counted: 7 }] });
  assert.equal((await prod(p.id)).stock, 7);
});

/* ---------- 出入库审核 ---------- */
test('审核关闭时单据直接生效（默认行为不变）', async () => {
  const d = await data();
  assert.ok(!d.stockDocs.some(o => o.status === '待审核'));
});

test('开启入库审核：新入库单待审核，不改库存；审核通过后才入库', async () => {
  await setApprove(true, false);
  const p = await newProduct('A001');
  const r = await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: p.id, qty: 5, price: 4 }] });
  assert.equal(r.http, 200);
  let o = await doc(r.id);
  assert.equal(o.status, '待审核');
  assert.equal((await prod(p.id)).stock, 0, '待审核不改库存');
  assert.ok(!(await data()).stockLogs.some(l => l.ref === o.no), '待审核不写流水');
  await ok(admin, 'POST', `/api/stockdocs/${r.id}/approve`, {});
  o = await doc(r.id);
  assert.equal(o.status, '正常'); assert.equal(o.approver, '管理员');
  const q = await prod(p.id);
  assert.equal(q.stock, 5); assert.equal(q.cost, 4);
  assert.equal((await call(admin, 'POST', `/api/stockdocs/${r.id}/approve`, {})).http, 400, '不能重复审核');
  // 出库单没开审核，仍然直接生效
  const out = await ok(admin, 'POST', '/api/stockdocs', { dir: 'out', type: '领料出库', items: [{ productId: p.id, qty: 1 }] });
  assert.equal((await doc(out.id)).status, '正常');
  assert.equal((await prod(p.id)).stock, 4);
});

test('开启出库审核：审核时再查库存，不足则审核不通过', async () => {
  await setApprove(false, true);
  const p = await newProduct('A002');
  await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: p.id, qty: 10, price: 3 }] });
  const a = await ok(admin, 'POST', '/api/stockdocs', { dir: 'out', type: '领料出库', items: [{ productId: p.id, qty: 6 }] });
  const b = await ok(admin, 'POST', '/api/stockdocs', { dir: 'out', type: '领料出库', items: [{ productId: p.id, qty: 6 }] });
  assert.equal((await prod(p.id)).stock, 10, '两张待审核出库单都没扣库存');
  await ok(admin, 'POST', `/api/stockdocs/${a.id}/approve`, {});
  assert.equal((await prod(p.id)).stock, 4);
  assert.equal((await doc(a.id)).items[0].price, 3, '审核时回填出库成本');
  const r = await call(admin, 'POST', `/api/stockdocs/${b.id}/approve`, {});
  assert.equal(r.http, 400); assert.match(r.error, /库存不足/);
  assert.equal((await doc(b.id)).status, '待审核');
  assert.equal((await prod(p.id)).stock, 4);
});

test('驳回：必须填原因，库存不变，之后不能再审核', async () => {
  await setApprove(true, true);
  const p = await newProduct('A003');
  const r = await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: p.id, qty: 5, price: 1 }] });
  assert.equal((await call(admin, 'POST', `/api/stockdocs/${r.id}/reject`, {})).http, 400);
  await ok(admin, 'POST', `/api/stockdocs/${r.id}/reject`, { reason: '数量不对' });
  const o = await doc(r.id);
  assert.equal(o.status, '已驳回'); assert.equal(o.rejectReason, '数量不对');
  assert.equal((await prod(p.id)).stock, 0);
  assert.equal((await call(admin, 'POST', `/api/stockdocs/${r.id}/approve`, {})).http, 400);
});

test('批次商品：审核通过时按开单填的批号入批次', async () => {
  await setApprove(true, true);
  const p = await newProduct('A004', { batch: true });
  const r = await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: p.id, qty: 4, price: 1, batchNo: 'B-01', expDate: '2099-01-01' }] });
  assert.equal((await data()).batches.filter(b => b.productId === p.id).length, 0, '待审核不生成批次');
  await ok(admin, 'POST', `/api/stockdocs/${r.id}/approve`, {});
  const bs = (await data()).batches.filter(b => b.productId === p.id);
  assert.equal(bs.length, 1); assert.equal(bs[0].no, 'B-01'); assert.equal(bs[0].qty, 4);
  const o = await doc(r.id);
  assert.equal(o.items[0].batch, undefined); assert.equal(o.items[0].batches[0].no, 'B-01');
});

test('权限：仓管员能提交、能作废自己的待审核单，但不能审核；仓库主管能审核', async () => {
  await setApprove(true, true);
  const p = await newProduct('A005');
  const clerk = await newUser('clerk1', 'r_wh'), mgr = await newUser('mgr1', 'r_wh_mgr');
  const r = await inDoc(clerk, [{ productId: p.id, qty: 2 }]);
  assert.equal(r.http, 200);
  assert.equal((await call(clerk, 'POST', `/api/stockdocs/${r.id}/approve`, {})).http, 403);
  // 主管看得到并能审核
  assert.ok((await data(mgr)).stockDocs.some(o => o.id === r.id));
  await ok(mgr, 'POST', `/api/stockdocs/${r.id}/approve`, {});
  assert.equal((await prod(p.id)).stock, 2);
  // 已生效的单据仓管员不能作废（没有作废权限）
  assert.equal((await call(clerk, 'POST', `/api/stockdocs/${r.id}/void`, {})).http, 403);
  // 自己的待审核单可以作废，不动库存
  const r2 = await inDoc(clerk, [{ productId: p.id, qty: 9 }]);
  await ok(clerk, 'POST', `/api/stockdocs/${r2.id}/void`, {});
  assert.equal((await doc(r2.id)).status, '已作废');
  assert.equal((await prod(p.id)).stock, 2);
});

test('权限：有审核权限但不能看他人单据的账号，也能看到并审核待审核单', async () => {
  await setApprove(true, true);
  const role = await ok(admin, 'POST', '/api/roles', { name: '审核专员', perms: ['inv.view', 'inv.approve'] });
  const roleId = role.id || (await ok(admin, 'GET', '/api/roles')).list.find(x => x.name === '审核专员').id;
  const auditor = await newUser('auditor1', roleId), clerk = await newUser('clerk2', 'r_wh');
  const p = await newProduct('A006');
  const r = await inDoc(clerk, [{ productId: p.id, qty: 1 }]);
  assert.ok((await data(auditor)).stockDocs.some(o => o.id === r.id));
  await ok(auditor, 'POST', `/api/stockdocs/${r.id}/approve`, {});
  assert.ok(!(await data(auditor)).stockDocs.some(o => o.id === r.id), '审核完就不再显示他人单据');
});

test('开启审核后不能绕过单据直接手工入库 / 出库', async () => {
  await setApprove(true, true);
  const p = await newProduct('A007');
  const r = await call(admin, 'POST', '/api/stock/' + p.id, { mode: 'in', qty: 5 });
  assert.equal(r.http, 400); assert.match(r.error, /审核/);
  assert.equal((await prod(p.id)).stock, 0);
  await setApprove(false, false);
  await ok(admin, 'POST', '/api/stock/' + p.id, { mode: 'in', qty: 5 });
  assert.equal((await prod(p.id)).stock, 5);
});

test('预置角色：仓库主管带审核权限，审核设置写入系统设置', async () => {
  const roles = (await ok(admin, 'GET', '/api/roles')).list;
  assert.ok(JSON.stringify(roles.find(r => r.id === 'r_wh_mgr')).includes('inv.approve'));
  assert.ok(!JSON.stringify(roles.find(r => r.id === 'r_wh')).includes('inv.approve'));
  await setApprove(true, false);
  const s = (await ok(admin, 'GET', '/api/data')).settings;
  assert.deepEqual(s.docApprove, { in: true, out: false });
  const clerk = await login('clerk1', 'test123456');
  assert.equal((await call(clerk, 'PUT', '/api/settings', { docApprove: { in: false, out: false } })).http, 403, '只有管理员能改审核设置');
  await setApprove(false, false);
});

test('原专业版功能免费可用：新建仓库、调拨单、批次，不需要授权', async () => {
  assert.equal((await call(admin, 'POST', '/api/license/trial')).http, 404, '授权接口已移除');
  const w = await ok(admin, 'POST', '/api/warehouses', { name: '二号仓' });
  const wid = w.id || (await data()).warehouses.find(x => x.name === '二号仓').id;
  const p = await newProduct('F001', { batch: true });
  await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: p.id, qty: 6, price: 2, batchNo: 'F-01' }] });
  await ok(admin, 'POST', '/api/transfers', { from: 'w1', to: wid, items: [{ productId: p.id, qty: 4 }] });
  const q = await prod(p.id);
  assert.equal(q.stock, 6); assert.equal(q.wh[wid], 4); assert.equal(q.wh.w1, 2);
});

/* ---------- 序列号 ---------- */
const serials = async pid => (await data()).serials.filter(r => r.productId === pid);
test('序列号：入库逐件登记，数量要对得上，不能重复入库', async () => {
  const p = await newProduct('S001', { serial: true });
  let r = await inDoc(admin, [{ productId: p.id, qty: 2, price: 100, serials: ['SN-1'] }]);
  assert.equal(r.http, 400); assert.match(r.error, /需要登记 2 个序列号/);
  await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: p.id, qty: 3, price: 100, serials: ['SN-1', 'SN-2', 'SN-3'] }] });
  assert.equal((await prod(p.id)).stock, 3);
  assert.deepEqual((await serials(p.id)).map(x => x.status), ['在库', '在库', '在库']);
  r = await inDoc(admin, [{ productId: p.id, qty: 1, price: 100, serials: ['SN-2'] }]);
  assert.equal(r.http, 400); assert.match(r.error, /已在库/);
  // 不带序列号的入口一律拒绝
  r = await call(admin, 'POST', '/api/stock/' + p.id, { mode: 'in', qty: 1 });
  assert.equal(r.http, 400); assert.match(r.error, /序列号/);
});

test('序列号：出库只能出在库的号，作废出库单号回到在库', async () => {
  const p = (await data()).products.find(x => x.sku === 'S001');
  let r = await outDoc(admin, [{ productId: p.id, qty: 1, serials: ['SN-9'] }]);
  assert.equal(r.http, 400); assert.match(r.error, /不存在/);
  const o = await ok(admin, 'POST', '/api/stockdocs', { dir: 'out', type: '销售出库', party: '张三', items: [{ productId: p.id, qty: 1, serials: ['SN-2'] }] });
  let sn2 = (await serials(p.id)).find(x => x.sn === 'SN-2');
  assert.equal(sn2.status, '已出库'); assert.equal(sn2.hist.at(-1).party, '张三');
  r = await outDoc(admin, [{ productId: p.id, qty: 1, serials: ['SN-2'] }]);
  assert.equal(r.http, 400); assert.match(r.error, /已出库/);
  await ok(admin, 'POST', `/api/stockdocs/${o.id}/void`, { reason: '退回' });
  sn2 = (await serials(p.id)).find(x => x.sn === 'SN-2');
  assert.equal(sn2.status, '在库'); assert.equal(sn2.hist.length, 1);
  assert.equal((await prod(p.id)).stock, 3);
});

test('序列号：入库单里的号已出库时不能作废；调拨带着号走，作废调拨退回原仓', async () => {
  const p = await newProduct('S002', { serial: true });
  const a = await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: p.id, qty: 2, price: 5, serials: ['X1', 'X2'] }] });
  await ok(admin, 'POST', '/api/stockdocs', { dir: 'out', type: '领料出库', items: [{ productId: p.id, qty: 1, serials: ['X1'] }] });
  const r = await call(admin, 'POST', `/api/stockdocs/${a.id}/void`, { reason: 'x' });
  assert.equal(r.http, 400);
  assert.equal((await prod(p.id)).stock, 1, '作废失败不改库存');
  const wid = (await data()).warehouses.find(x => x.name === '二号仓').id;
  const t = await ok(admin, 'POST', '/api/transfers', { from: 'w1', to: wid, items: [{ productId: p.id, qty: 1, serials: ['X2'] }] });
  let x2 = (await serials(p.id)).find(x => x.sn === 'X2');
  assert.equal(x2.wh, wid); assert.equal(x2.status, '在库');
  await ok(admin, 'POST', `/api/transfers/${t.id}/void`, { reason: '调错了' });
  x2 = (await serials(p.id)).find(x => x.sn === 'X2');
  assert.equal(x2.wh, 'w1'); assert.equal(x2.status, '在库');
});

test('序列号：有库存的商品不能直接开启', async () => {
  const p = await newProduct('S003');
  await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: p.id, qty: 1, price: 1 }] });
  const r = await call(admin, 'PUT', '/api/products/' + p.id, { serial: true });
  assert.equal(r.http, 400); assert.match(r.error, /清零/);
});

test('序列号：开启审核时，待审核的入库单审核通过才登记', async () => {
  await setApprove(true, true);
  const p = await newProduct('S004', { serial: true });
  const r = await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: p.id, qty: 1, price: 1, serials: ['P1'] }] });
  assert.equal((await serials(p.id)).length, 0);
  await ok(admin, 'POST', `/api/stockdocs/${r.id}/approve`, {});
  assert.equal((await serials(p.id))[0].sn, 'P1');
  await setApprove(false, false);
});

/* ---------- Excel 导入：条码与辅助单位 ---------- */
test('导入：带品牌、条码和辅助单位，条码重复时整批不导入', async () => {
  const r = await ok(admin, 'POST', '/api/products/import', { rows: [{ sku: 'I001', name: '导入一', brand: '导入品牌', barcode: '690000000001', units: '箱=24/690000000024@288；盒=6@45', stock: 48, cost: 1 }] });
  assert.equal(r.created, 1);
  const p = (await data()).products.find(x => x.sku === 'I001');
  assert.equal(p.brand, '导入品牌'); assert.equal(p.barcode, '690000000001'); assert.equal(p.stock, 48);
  assert.deepEqual(p.units, [{ name: '箱', rate: 24, barcode: '690000000024', price: 288 }, { name: '盒', rate: 6, price: 45 }]);
  const bad = await call(admin, 'POST', '/api/products/import', { rows: [{ sku: 'I002', name: '导入二', barcode: '690000000024' }, { sku: 'I003', name: '导入三' }] });
  assert.equal(bad.http, 400); assert.match(bad.error, /已被商品 I001 使用/);
  assert.ok(!(await data()).products.some(x => x.sku === 'I003'), '出错时一行都不导入');
  const bad2 = await call(admin, 'POST', '/api/products/import', { rows: [{ sku: 'I004', name: '导入四', units: '箱十二' }] });
  assert.equal(bad2.http, 400); assert.match(bad2.error, /辅助单位格式/);
});

/* ---------- 库存提醒推送 ---------- */
test('推送：测试消息按机器人格式发出，推送地址只有管理员能看到', async () => {
  const http = await import('node:http');
  const got = [];
  const hook = http.createServer((req, res) => { let b = ''; req.on('data', c => { b += c; }); req.on('end', () => { got.push({ url: req.url, body: JSON.parse(b) }); res.end('{"errcode":0}'); }); });
  await new Promise(r => hook.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${hook.address().port}/hook`;
  try {
    const low = await newProduct('N001', { safety: 10 });
    const prev = await ok(admin, 'GET', '/api/settings/notify/preview');
    assert.match(prev.text, /库存不足/); assert.match(prev.text, /测试商品N001/);
    await ok(admin, 'POST', '/api/settings/notify/test', { url });
    assert.equal(got.length, 1); assert.match(got[0].body.text, /【测试】/);
    await ok(admin, 'PUT', '/api/settings/notify', { enabled: true, url, time: '23:59', skipEmpty: true });
    assert.equal((await ok(admin, 'GET', '/api/data')).settings.notify.url, url);
    const clerk = await login('clerk1', 'test123456');
    assert.equal((await ok(clerk, 'GET', '/api/data')).settings.notify, undefined, '普通账号看不到推送地址');
    assert.equal((await call(admin, 'PUT', '/api/settings/notify', { enabled: true, url: 'ftp://x', time: '08:00' })).http, 400);
    assert.equal((await call(admin, 'POST', '/api/settings/notify/test', { url: 'http://127.0.0.1:1/none' })).http, 400);
    await ok(admin, 'PUT', '/api/settings/notify', { enabled: false, url: '', time: '08:30' });
    assert.ok(low.id);
  } finally { hook.close(); }
});

/* ---------- 物流运费 ---------- */
const ZONES = [
  { name: '江浙沪', provinces: ['上海', '江苏', '浙江'], bands: [{ upTo: 0.5, fee: 2.8 }, { upTo: 1, fee: 3.2 }, { upTo: 2, fee: 4 }, { upTo: 3, fee: 5 }], addStep: 1, addFee: 1 },
  { name: '其余', provinces: [], first: 1, firstFee: 8, addStep: 1, addFee: 5 }
];
let shipCarrier, shipProd;
async function shipSetup() {
  if (shipCarrier) return;
  await ok(admin, 'PUT', '/api/settings', { modules: ['inventory', 'products', 'shipping', 'finance'] });
  shipCarrier = await ok(admin, 'POST', '/api/carriers', { name: '测试快递', code: 'TST', step: 0.1, volDiv: 0, pack: 0.1, tol: 0.5, zones: ZONES });
  shipProd = await newProduct('WL001', { weight: 0.6 });
  await inDoc(admin, [{ productId: shipProd.id, qty: 100, price: 1 }]);
}
const shipOut = async (qty, extra = {}) => ok(admin, 'POST', '/api/stockdocs', { dir: 'out', type: '销售出库', items: [{ productId: shipProd.id, qty }], party: '测试客户', ...extra });

test('物流：模块未启用时接口拒绝访问', async () => {
  const r = await call(admin, 'POST', '/api/ship/quote', { address: '浙江杭州' });
  assert.equal(r.http, 403); assert.match(r.error, /模块未启用/);
});

test('物流：地址识别省份（省份开头、只写城市、区县同名、路名同名）', async () => {
  await shipSetup();
  const prov = async address => (await ok(admin, 'POST', '/api/ship/quote', { address })).province;
  assert.equal(await prov('浙江省杭州市西湖区文三路 100 号'), '浙江');
  assert.equal(await prov('杭州市余杭区仓前街道'), '浙江');
  assert.equal(await prov('广西壮族自治区南宁市青秀区'), '广西');
  assert.equal(await prov('北京朝阳区建国路 1 号'), '北京');
  assert.equal(await prov('朝阳区建国路 1 号'), '', '只写区名识别不了，不能误判成辽宁朝阳');
  assert.equal(await prov('朝阳市双塔区'), '辽宁');
  assert.equal(await prov('海南藏族自治州共和县'), '青海');
  assert.equal(await prov('张三 13800000000 收货地址：广东省深圳市南山区'), '广东', '地址中间的「X省」也能识别');
  assert.equal(await prov('东莞长安镇'), '广东');
});

test('物流：按重量段 / 首重续重估算运费，称重覆盖估算，缺省份给出提示', async () => {
  await shipSetup();
  const items = [{ productId: shipProd.id, qty: 2 }];  // 1.2kg + 包材 0.1 = 1.3kg
  let q = await ok(admin, 'POST', '/api/ship/quote', { address: '上海浦东新区', items });
  assert.equal(q.weight, 1.2);
  let t = q.quotes.find(x => x.carrierId === shipCarrier.id);
  assert.equal(t.chargeWeight, 1.3); assert.equal(t.fee, 4, '江浙沪 1~2kg 段 4 元');
  q = await ok(admin, 'POST', '/api/ship/quote', { address: '广州天河区', items });
  t = q.quotes.find(x => x.carrierId === shipCarrier.id);
  assert.equal(t.fee, 13, '首重 1kg 8 元 + 续重 1kg 5 元');
  q = await ok(admin, 'POST', '/api/ship/quote', { address: '杭州', items, weight: 3.4 });
  t = q.quotes.find(x => x.carrierId === shipCarrier.id);
  assert.equal(t.chargeWeight, 3.4); assert.equal(t.fee, 6, '超出 3kg 段按续重：5 + 1');
  q = await ok(admin, 'POST', '/api/ship/quote', { address: '某某路 8 号', items });
  assert.match(q.quotes.find(x => x.carrierId === shipCarrier.id).error, /缺少收件省份/);
  const bad = await call(admin, 'POST', '/api/carriers', { name: '坏报价', zones: [{ name: 'A', provinces: ['浙江'], first: 1, firstFee: 5 }, { name: 'B', provinces: ['浙江省'], first: 1, firstFee: 6 }] });
  assert.equal(bad.http, 400); assert.match(bad.error, /同时在/);
});

test('物流：出库单登记运单，单号不能重复，作废出库单时未对账的运单一起作废', async () => {
  await shipSetup();
  const o = await shipOut(2, { address: '江苏省南京市鼓楼区' });
  const [s] = (await ok(admin, 'POST', '/api/shipments', { srcType: 'out', srcId: o.id, carrierId: shipCarrier.id, packages: [{ trackNo: 'tst 0001' }] })).list;
  assert.equal(s.trackNo, 'TST0001', '单号去空格转大写');
  assert.equal(s.province, '江苏'); assert.equal(s.estFee, 4); assert.equal(s.srcNo, o.no); assert.equal(s.status, '待对账');
  const dup = await call(admin, 'POST', '/api/shipments', { carrierId: shipCarrier.id, address: '浙江宁波', packages: [{ trackNo: 'TST0001', weight: 1 }] });
  assert.equal(dup.http, 400); assert.match(dup.error, /已经登记过/);
  const noW = await call(admin, 'POST', '/api/shipments', { carrierId: shipCarrier.id, address: '浙江宁波', packages: [{ trackNo: 'TST0002' }] });
  assert.equal(noW.http, 400); assert.match(noW.error, /包裹重量/, '没有来源单据时必须填重量');
  const ed = await ok(admin, 'PUT', '/api/shipments/' + s.id, { weight: 2.5 });
  assert.equal(ed.estFee, 5); assert.equal(ed.weighed, true);
  await ok(admin, 'POST', `/api/stockdocs/${o.id}/void`, { reason: '测试' });
  assert.equal((await data()).shipments.find(x => x.id === s.id).status, '已作废');
});

test('物流：账单对账（一致 / 称重差异 / 价格差异 / 系统无 / 重复 / 漏账），确认后生成快递费支出，可撤销', async () => {
  await shipSetup();
  const mk = async (trackNo, qty, address) => (await ok(admin, 'POST', '/api/shipments', { srcType: 'out', srcId: (await shipOut(qty, { address })).id, carrierId: shipCarrier.id, packages: [{ trackNo }], date: '2026-09-15' })).list[0];
  const a = await mk('B001', 2, '浙江杭州');   // 1.3kg ¥4
  const b = await mk('B002', 2, '浙江杭州');   // 账单称重 2.6kg → ¥5（报价对，重量多了）
  const c = await mk('B003', 2, '浙江杭州');   // 账单 1.3kg 收 ¥6（没按报价）
  const d = await mk('B004', 2, '浙江杭州');   // 账单里没有 → 漏账
  const rows = [
    { trackNo: 'B001', fee: 4, weight: 1.3, province: '浙江省', _row: 2 },
    { trackNo: 'B002', fee: 5, weight: 2.6, province: '浙江', _row: 3 },
    { trackNo: 'b003', fee: 6, weight: 1.3, province: '浙江', _row: 4 },
    { trackNo: 'X999', fee: 8, weight: 1, province: '广东', _row: 5 },
    { trackNo: 'B001', fee: 4, weight: 1.3, province: '浙江', _row: 6 }];
  const bad = await call(admin, 'POST', '/api/shipbills', { carrierId: shipCarrier.id, period: '2026-09', rows: [{ trackNo: '', fee: 1 }] });
  assert.equal(bad.http, 400); assert.match(bad.error, /快递单号为空/);
  const bill = await ok(admin, 'POST', '/api/shipbills', { carrierId: shipCarrier.id, period: '2026-09', fileName: '9月账单.xlsx', rows });
  const cat = t => bill.rows.filter(r => r.trackNo === t).map(r => r.cat);
  assert.deepEqual(cat('B001'), ['ok', 'dup']); assert.deepEqual(cat('B002'), ['diff']); assert.deepEqual(cat('B003'), ['diff']); assert.deepEqual(cat('X999'), ['extra']);
  assert.match(bill.rows[1].reason, /价格没问题，差异来自称重/);
  assert.match(bill.rows[2].reason, /应为 ¥4，账单收 ¥6/);
  assert.deepEqual(bill.missing, [d.id]);
  assert.equal(bill.total, 27);
  const listed = (await data()).shipBills.find(x => x.id === bill.id);
  assert.equal(listed.rows, undefined, '/api/data 里不带账单明细');
  // 认可 B002（按账单 5 元），B003 申诉，X999 不认
  const done = await ok(admin, 'POST', `/api/shipbills/${bill.id}/confirm`, { acts: { 1: 'ok', 2: 'dispute', 3: 'dispute' }, notes: { 2: '按合同应 4 元' }, finance: true });
  assert.equal(done.status, '已确认'); assert.equal(done.payable, 9); assert.equal(done.disputed, 3);
  let D = await data();
  const st = id => D.shipments.find(x => x.id === id);
  assert.equal(st(a.id).status, '已对账'); assert.equal(st(a.id).billFee, 4);
  assert.equal(st(b.id).status, '已对账'); assert.equal(st(b.id).billFee, 5);
  assert.equal(st(c.id).status, '申诉中'); assert.equal(st(c.id).disputeNote, '按合同应 4 元');
  assert.equal(st(d.id).status, '待对账');
  assert.equal(D.finance.find(f => f.ref === bill.no).amount, 9);
  assert.equal((await call(admin, 'PUT', '/api/shipments/' + a.id, { weight: 9 })).http, 400, '已对账的运单不能改');
  await ok(admin, 'POST', `/api/shipments/${c.id}/resolve`, { fee: 4, note: '快递已同意按 4 元' });
  D = await data();
  assert.equal(st(c.id).status, '已对账'); assert.equal(st(c.id).billFee, 4);
  assert.equal(D.finance.filter(f => f.ref === bill.no).length, 2);
  assert.equal((await call(admin, 'DELETE', '/api/shipbills/' + bill.id)).http, 400, '已确认的账单不能删');
  const again = await ok(admin, 'POST', '/api/shipbills', { carrierId: shipCarrier.id, rows: [{ trackNo: 'B001', fee: 4 }] });
  assert.equal(again.rows[0].cat, 'dup'); assert.match(again.rows[0].reason, /已经在账单/);
  await ok(admin, 'DELETE', '/api/shipbills/' + again.id);
  await ok(admin, 'POST', `/api/shipbills/${bill.id}/undo`);
  D = await data();
  assert.equal(st(a.id).status, '待对账'); assert.equal(st(a.id).billFee, undefined);
  assert.equal(D.finance.filter(f => f.ref === bill.no).length, 0, '撤销后删掉生成的支出');
  await ok(admin, 'DELETE', '/api/shipbills/' + bill.id);
});

test('物流：权限按角色生效，出库员能登记运单但不能改报价和对账', async () => {
  await shipSetup();
  const clerk = await newUser('shipper1', 'r_out');
  const o = await shipOut(1);
  const r = await call(clerk, 'POST', '/api/shipments', { srcType: 'out', srcId: o.id, carrierId: shipCarrier.id, address: '上海', packages: [{ trackNo: 'P001' }] });
  assert.equal(r.http, 200, r.error);
  assert.equal((await call(clerk, 'PUT', '/api/carriers/' + shipCarrier.id, { name: 'x', zones: ZONES })).http, 403);
  assert.equal((await call(clerk, 'POST', '/api/shipbills', { carrierId: shipCarrier.id, rows: [{ trackNo: 'P001', fee: 1 }] })).http, 403);
  assert.equal((await call(admin, 'DELETE', '/api/carriers/' + shipCarrier.id)).http, 400, '有运单的快递不能删');
});

/* ---------- 快递鸟：电子面单与物流轨迹（模拟服务） ---------- */
const SENDER = { name: '王仓管', mobile: '13900000000', province: '浙江省', city: '杭州市', area: '余杭区', address: '仓前街道 1 号仓库' };
let kdnCarrier;
async function kdnSetup() {
  await shipSetup();
  if (kdnCarrier) return;
  await ok(admin, 'PUT', '/api/settings/kdn', { ebid: 'E10001', key: KDN_KEY, sender: SENDER, autoTrack: false });
  kdnCarrier = await ok(admin, 'POST', '/api/carriers', { name: '面单快递', code: 'ZTO', zones: ZONES, eo: { customerName: 'kh001', customerPwd: 'secret-pwd', monthCode: 'yj01', payType: 3 } });
}

test('快递鸟：没配置时提示先设置；AppKey 和面单密码不下发给前端', async () => {
  await shipSetup();
  const o = await shipOut(1, { address: '浙江省杭州市西湖区文三路 100 号' });
  const r = await call(admin, 'POST', '/api/ship/eorder', { srcType: 'out', srcId: o.id, carrierId: shipCarrier.id, party: '张三', mobile: '13800000000' });
  assert.equal(r.http, 400); assert.match(r.error, /没有填快递鸟编码|商户 ID|寄件人/);
  await kdnSetup();
  const d = await ok(admin, 'GET', '/api/data');
  assert.equal(d.settings.kdn.keySet, true); assert.equal(d.settings.kdn.key, undefined); assert.equal(d.settings.kdn.eorder, true);
  assert.ok(!JSON.stringify(d).includes(KDN_KEY), 'AppKey 不出现在 /api/data 里');
  assert.ok(!JSON.stringify(d).includes('secret-pwd'), '面单密码不出现在 /api/data 里');
  assert.equal(d.data.carriers.find(c => c.id === kdnCarrier.id).eo.pwdSet, true);
  const clerk = await login('shipper1', 'test123456');
  const dc = await ok(clerk, 'GET', '/api/data');
  assert.deepEqual(Object.keys(dc.settings.kdn).sort(), ['autoTrack', 'eorder', 'ready', 'sandbox'], '普通账号只看到能不能用');
  // 留空 AppKey 保存时保留原来的
  await ok(admin, 'PUT', '/api/settings/kdn', { ebid: 'E10001', key: '', sender: SENDER });
  await ok(admin, 'POST', '/api/settings/kdn/test');
  assert.ok(kdnReqs.at(-1).signOk, '留空保存后仍用原 AppKey 签名');
});

test('快递鸟：电子面单下单——签名正确、地址拆成省市区、带面单账号，取号后登记运单并保存面单', async () => {
  await kdnSetup();
  const o = await shipOut(2, { address: '浙江省杭州市西湖区文三路 100 号' });
  const s = await ok(admin, 'POST', '/api/ship/eorder', { srcType: 'out', srcId: o.id, carrierId: kdnCarrier.id, party: '张三', mobile: '13800000000' });
  const req = kdnReqs.at(-1);
  assert.equal(req.type, '1007'); assert.ok(req.signOk); assert.equal(req.ebid, 'E10001');
  assert.deepEqual(req.data.Receiver, { Name: '张三', Mobile: '13800000000', ProvinceName: '浙江省', CityName: '杭州市', ExpAreaName: '西湖区', Address: '文三路100号' });
  assert.equal(req.data.ShipperCode, 'ZTO'); assert.equal(req.data.CustomerName, 'kh001'); assert.equal(req.data.CustomerPwd, 'secret-pwd'); assert.equal(req.data.PayType, 3);
  assert.equal(req.data.Commodity[0].GoodsName, '测试商品WL001'); assert.equal(req.data.Sender.Name, '王仓管');
  assert.equal(s.trackNo, 'KDN' + kdnReqs.length, '快递单号用快递鸟返回的'); assert.equal(s.hasLabel, true);
  assert.equal(s.eorder.orderCode, req.data.OrderCode); assert.equal(s.estFee, 4); assert.equal(s.mobile, '13800000000');
  const label = await ok(admin, 'GET', `/api/shipments/${s.id}/label`);
  assert.match(label.html, new RegExp(req.data.OrderCode));
  // 直辖市地址
  const o2 = await shipOut(1, { address: '北京市朝阳区建国路 1 号' });
  await ok(admin, 'POST', '/api/ship/eorder', { srcType: 'out', srcId: o2.id, carrierId: kdnCarrier.id, party: '李四', mobile: '13800000001' });
  assert.deepEqual([kdnReqs.at(-1).data.Receiver.ProvinceName, kdnReqs.at(-1).data.Receiver.CityName, kdnReqs.at(-1).data.Receiver.ExpAreaName], ['北京市', '北京市', '朝阳区']);
  // 只写城市不写省
  const o3 = await shipOut(1, { address: '广州天河区天河路 2 号' });
  await ok(admin, 'POST', '/api/ship/eorder', { srcType: 'out', srcId: o3.id, carrierId: kdnCarrier.id, party: '王五', mobile: '13800000002' });
  assert.deepEqual([kdnReqs.at(-1).data.Receiver.ProvinceName, kdnReqs.at(-1).data.Receiver.CityName, kdnReqs.at(-1).data.Receiver.ExpAreaName], ['广东省', '广州市', '天河区']);
});

test('快递鸟：下单失败时返回原因、不登记运单；地址不到区县直接拒绝', async () => {
  await kdnSetup();
  const before = (await data()).shipments.length;
  const o = await shipOut(1, { address: '浙江省杭州市西湖区文三路 100 号' });
  const r = await call(admin, 'POST', '/api/ship/eorder', { srcType: 'out', srcId: o.id, carrierId: kdnCarrier.id, party: '张三', mobile: '00000000000' });
  assert.equal(r.http, 400); assert.match(r.error, /收件人手机号不正确/);
  const n = kdnReqs.length;
  const r2 = await call(admin, 'POST', '/api/ship/eorder', { carrierId: kdnCarrier.id, party: '张三', mobile: '13800000000', address: '浙江省', weight: 1 });
  assert.equal(r2.http, 400); assert.match(r2.error, /写到区县/);
  assert.equal(kdnReqs.length, n, '地址不全时不调快递鸟');
  assert.equal((await data()).shipments.length, before);
});

test('快递鸟：查询轨迹、批量刷新、取消电子面单', async () => {
  await kdnSetup();
  const o = await shipOut(1, { address: '江苏省南京市鼓楼区中山路 1 号' });
  const s = await ok(admin, 'POST', '/api/ship/eorder', { srcType: 'out', srcId: o.id, carrierId: kdnCarrier.id, party: '赵六', mobile: '13812345678' });
  const t = await ok(admin, 'POST', `/api/shipments/${s.id}/track`);
  const q = kdnReqs.at(-1);
  assert.equal(q.type, '1002'); assert.equal(q.data.LogisticCode, s.trackNo); assert.equal(q.data.CustomerName, '5678', '中通 / 顺丰带收件人手机后四位');
  assert.equal(t.track.state, '3'); assert.equal(t.track.stateText, '已签收'); assert.equal(t.track.traces.length, 2);
  const all = await ok(admin, 'POST', '/api/ship/track-all');
  assert.ok(all.done >= 1); assert.equal(all.failed, all.total - all.done);
  // 取消：只能取消待对账的电子面单
  const s2 = await ok(admin, 'POST', '/api/ship/eorder', { srcType: 'out', srcId: (await shipOut(1, { address: '江苏省南京市鼓楼区中山路 2 号' })).id, carrierId: kdnCarrier.id, party: '赵六', mobile: '13812345678' });
  const c = await ok(admin, 'POST', `/api/shipments/${s2.id}/cancel-eorder`);
  assert.equal(kdnReqs.at(-1).type, '1147'); assert.equal(kdnReqs.at(-1).data.ExpNo, s2.trackNo); assert.equal(kdnReqs.at(-1).data.OrderCode, s2.eorder.orderCode);
  assert.equal(c.status, '已作废'); assert.equal(c.eorder.canceled, true);
  assert.equal((await call(admin, 'POST', `/api/shipments/${s2.id}/cancel-eorder`)).http, 400, '已作废的不能再取消');
  const manual = (await data()).shipments.find(x => !x.eorder && x.status === '待对账');
  assert.equal((await call(admin, 'POST', `/api/shipments/${manual.id}/cancel-eorder`)).http, 400, '手工登记的运单没有电子面单可取消');
});

test('销售退货：关联原单限退数量，按发货成本入库，退款记支出，冲抵原单欠款', async () => {
  await ok(admin, 'PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'] });
  const p = await newProduct('RT01', { price: 20 });
  await inDoc(admin, [{ productId: p.id, qty: 10, price: 8 }]);
  const cu = await ok(admin, 'POST', '/api/customers', { name: '退货测试客户' });
  const so = await ok(admin, 'POST', '/api/orders/sales', { partyId: cu.id, date: '2026-10-28', items: [{ productId: p.id, qty: 5, price: 20 }] });
  assert.equal((await call(admin, 'POST', '/api/orders/salesReturn', { partyId: cu.id, date: '2026-10-28', srcId: so.id, items: [{ productId: p.id, qty: 1, price: 20 }] })).http, 400, '没发货不能退');
  await ok(admin, 'POST', `/api/orders/sales/${so.id}/ship`, {});
  await inDoc(admin, [{ productId: p.id, qty: 5, price: 14 }]);  // 成本变成 (5×8+5×14)/10 = 11
  assert.equal((await call(admin, 'POST', '/api/orders/salesReturn', { partyId: cu.id, date: '2026-10-28', srcId: so.id, items: [{ productId: p.id, qty: 6, price: 20 }] })).http, 400, '超过原单数量');
  const r1 = await ok(admin, 'POST', '/api/orders/salesReturn', { partyId: cu.id, date: '2026-10-28', srcId: so.id, items: [{ productId: p.id, qty: 3, price: 20 }] });
  assert.equal(r1.status, '待入库'); assert.equal(r1.srcNo, so.no); assert.ok(r1.no.startsWith('XT'));
  assert.equal((await call(admin, 'POST', '/api/orders/salesReturn', { partyId: cu.id, date: '2026-10-28', srcId: so.id, items: [{ productId: p.id, qty: 3, price: 20 }] })).http, 400, '已退 3，只剩 2 可退');
  assert.equal((await prod(p.id)).stock, 10, '没入库前库存不变');
  assert.equal((await call(admin, 'POST', `/api/orders/salesReturn/${r1.id}/post`, {})).http, 400, '审核备注必填');
  assert.equal((await data()).salesReturns.find(o => o.id === r1.id).status, '待入库', '备注为空时不改库存');
  await ok(admin, 'POST', `/api/orders/salesReturn/${r1.id}/post`, { note: '客户退货，验收合格' });
  let q = await prod(p.id);
  assert.equal(q.stock, 13);
  assert.equal(q.cost, (10 * 11 + 3 * 8) / 13, '按原发货成本 8 入库，单位成本保留精度');
  assert.ok(Math.abs(q.stock * q.cost - 134) < 1e-10, '退货后库存价值守恒，不在单位成本上提前舍入');
  const log = (await data()).stockLogs.find(l => l.ref === r1.no);
  assert.equal(log.kind, '销售退货'); assert.equal(log.qty, 3);
  // 原单欠 100，冲抵 40 后欠 60；退货单剩 20 退现金
  await ok(admin, 'POST', `/api/orders/salesReturn/${r1.id}/offset`, { amount: 40 });
  let d = await data();
  assert.equal(d.sales.find(o => o.id === so.id).received, 40);
  assert.equal(d.salesReturns.find(o => o.id === r1.id).refunded, 40);
  assert.equal((await call(admin, 'POST', `/api/orders/salesReturn/${r1.id}/offset`, { amount: 30 })).http, 400, '冲抵不能超过退货单未退的 20');
  await ok(admin, 'POST', `/api/orders/salesReturn/${r1.id}/pay`, { amount: 20, method: '现金' });
  d = await data();
  const f = d.finance.find(x => x.ref === r1.no);
  assert.equal(f.type, 'expense'); assert.equal(f.category, '销售退款'); assert.equal(f.amount, 20);
  assert.equal((await call(admin, 'POST', `/api/orders/salesReturn/${r1.id}/cancel`, {})).http, 400, '已入库的不能作废');
  assert.equal((await call(admin, 'DELETE', `/api/customers/${cu.id}`)).http, 400, '被退货单引用的客户不能删');
});

test('采购退货：按原采购价冲减库存价值，库存不足不能出，供应商退款记收入', async () => {
  const p = await newProduct('RT02');
  const su = await ok(admin, 'POST', '/api/suppliers', { name: '退货测试供应商' });
  const po = await ok(admin, 'POST', '/api/orders/purchase', { partyId: su.id, date: '2026-10-28', items: [{ productId: p.id, qty: 10, price: 6 }] });
  await ok(admin, 'POST', `/api/orders/purchase/${po.id}/approve`, {});
  await ok(admin, 'POST', `/api/orders/purchase/${po.id}/inbound`, {});
  await inDoc(admin, [{ productId: p.id, qty: 10, price: 10 }]);  // 成本 8
  const r = await ok(admin, 'POST', '/api/orders/purchaseReturn', { partyId: su.id, date: '2026-10-28', srcId: po.id, items: [{ productId: p.id, qty: 4, price: 6 }] });
  assert.equal(r.status, '待出库'); assert.ok(r.no.startsWith('CT'));
  await ok(admin, 'POST', `/api/orders/purchaseReturn/${r.id}/post`, { note: '退回供应商' });
  const q = await prod(p.id);
  assert.equal(q.stock, 16);
  assert.equal(q.cost, round4((20 * 8 - 4 * 6) / 16), '按原采购价 6 冲减');
  assert.equal((await data()).purchaseReturns.find(o => o.id === r.id).status, '已出库');
  // 不关联原单的退货：库存不足时不能出库
  const r2 = await ok(admin, 'POST', '/api/orders/purchaseReturn', { partyId: su.id, date: '2026-10-28', items: [{ productId: p.id, qty: 99, price: 6 }] });
  assert.equal((await call(admin, 'POST', `/api/orders/purchaseReturn/${r2.id}/post`, { note: '退回供应商' })).http, 400);
  await ok(admin, 'POST', `/api/orders/purchaseReturn/${r2.id}/cancel`, {});
  await ok(admin, 'POST', `/api/orders/purchaseReturn/${r.id}/pay`, { amount: 24 });
  const f = (await data()).finance.find(x => x.ref === r.no);
  assert.equal(f.type, 'income'); assert.equal(f.category, '采购退款');
});

test('订单分批执行：销售分批发货、采购分批入库，库存只通过关联单据变动一次', async () => {
  await ok(admin, 'PUT', '/api/settings', { docApprove: { in: false, out: false } });
  const p = await newProduct('SPLIT-1', { cost: 5, price: 10 });
  await inDoc(admin, [{ productId: p.id, qty: 20, price: 5 }]);
  const cu = await ok(admin, 'POST', '/api/customers', { name: '分批客户' });
  const so = await ok(admin, 'POST', '/api/orders/sales', { partyId: cu.id, date: '2026-11-20', items: [{ productId: p.id, qty: 10, price: 10 }] });
  await ok(admin, 'POST', `/api/orders/sales/${so.id}/ship`, { items: [{ line: 0, productId: p.id, unit: '个', qty: 4 }] });
  let d = await data(), order = d.sales.find(o => o.id === so.id);
  assert.equal(order.status, '待发货'); assert.equal(order.items[0].fulfilledQty, 4);
  assert.equal((await prod(p.id)).stock, 16);
  let doc = d.stockDocs.find(x => x.srcOrderId === so.id);
  assert.ok(doc && doc.srcOrderNo === so.no && doc.dir === 'out');
  assert.equal((await call(admin, 'POST', `/api/orders/sales/${so.id}/ship`, { items: [{ line: 0, productId: p.id, unit: '个', qty: 7 }] })).http, 400, '超过未发数量被拒绝');
  await ok(admin, 'POST', '/api/stockdocs', { dir: 'out', type: '销售出库', party: '分批客户', srcOrderId: so.id, srcOrderKind: 'sales', items: [{ productId: p.id, unit: '个', qty: 2 }] });
  d = await data(); order = d.sales.find(o => o.id === so.id);
  assert.equal(order.items[0].fulfilledQty, 6);
  assert.equal((await prod(p.id)).stock, 14);
  assert.equal((await call(admin, 'POST', `/api/orders/sales/${so.id}/ship`, { items: [{ line: 0, productId: p.id, unit: '个', qty: 5 }] })).http, 400, '手工出库单也占用未发数量');
  await ok(admin, 'POST', `/api/orders/sales/${so.id}/ship`, { items: [{ line: 0, productId: p.id, unit: '个', qty: 4 }] });
  d = await data(); order = d.sales.find(o => o.id === so.id);
  assert.equal(order.status, '已发货'); assert.equal(order.items[0].fulfilledQty, 10);
  assert.equal((await prod(p.id)).stock, 10);
  assert.equal(d.stockDocs.filter(x => x.srcOrderId === so.id && x.status === '正常').length, 3);
  const su = await ok(admin, 'POST', '/api/suppliers', { name: '分批供应商' });
  const po = await ok(admin, 'POST', '/api/orders/purchase', { partyId: su.id, date: '2026-11-20', items: [{ productId: p.id, qty: 8, price: 4 }] });
  await ok(admin, 'POST', `/api/orders/purchase/${po.id}/approve`, {});
  await ok(admin, 'POST', `/api/orders/purchase/${po.id}/inbound`, { items: [{ line: 0, productId: p.id, unit: '个', qty: 3 }] });
  d = await data(); order = d.purchases.find(o => o.id === po.id);
  assert.equal(order.status, '已审核'); assert.equal(order.items[0].fulfilledQty, 3);
  assert.equal((await prod(p.id)).stock, 13);
  await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', party: '分批供应商', srcOrderId: po.id, srcOrderKind: 'purchase', items: [{ productId: p.id, unit: '个', qty: 2, price: 4 }] });
  assert.equal((await prod(p.id)).stock, 15);
  assert.equal((await call(admin, 'POST', `/api/orders/purchase/${po.id}/inbound`, { items: [{ line: 0, productId: p.id, unit: '个', qty: 4 }] })).http, 400, '分批入库也不能超过未入数量');
  await ok(admin, 'POST', `/api/orders/purchase/${po.id}/inbound`, { items: [{ line: 0, productId: p.id, unit: '个', qty: 3 }] });
  d = await data(); order = d.purchases.find(o => o.id === po.id);
  assert.equal(order.status, '已入库'); assert.equal(order.items[0].fulfilledQty, 8);
  assert.equal((await prod(p.id)).stock, 18);
  assert.equal(d.stockDocs.filter(x => x.srcOrderId === po.id && x.status === '正常').length, 3);
});

test('匿名使用统计：启动后报一次安装编号、版本、平台，不带业务数据；管理员可关闭', async () => {
  for (let i = 0; i < 50 && !statsReqs.length; i++) await new Promise(r => setTimeout(r, 100));
  assert.equal(statsReqs.length, 1, '同一天只报一次');
  assert.deepEqual(Object.keys(statsReqs[0]).sort(), ['id', 'plat', 'v']);
  assert.match(statsReqs[0].id, /^[0-9a-f]{32}$/);
  assert.equal(statsReqs[0].v, (await ok(null, 'GET', '/api/ping')).version);
  await ok(admin, 'PUT', '/api/settings', { stats: false });
  assert.equal((await ok(admin, 'GET', '/api/data')).settings.stats, false);
  await ok(admin, 'PUT', '/api/settings', { stats: true });
});

test('问题反馈：留言转发给作者服务器（带版本号、不带业务数据），取回作者回复', async () => {
  assert.equal((await call(admin, 'POST', '/api/feedback', { text: '  ' })).http, 400, '内容不能为空');
  const shot = 'data:image/png;base64,iVBORw0KGgo=';
  await ok(admin, 'POST', '/api/feedback', { text: '导入时报错\n第二行', nick: '老王', contact: 'wx:abc', allowPublic: true, image: shot });
  assert.equal(fbStore.length, 1);
  const sent = fbStore[0];
  assert.match(sent.token, /^[0-9a-f]{32}$/);
  assert.deepEqual(Object.keys(sent).filter(k => !['fid', 'reply', 'replied', 'public'].includes(k)).sort(), ['allowPublic', 'contact', 'image', 'nick', 'plat', 'text', 'token', 'v']);
  assert.equal(sent.text, '导入时报错\n第二行', '保留换行');
  assert.equal(sent.image, shot, '截图随留言发送');
  let r = await ok(admin, 'GET', '/api/feedback');
  assert.equal(r.list.length, 1); assert.equal(r.list[0].reply, ''); assert.equal(r.list[0].image, shot); assert.equal(r.error, '');
  // 作者回复后：未读 1，打开反馈页后清零
  Object.assign(fbStore[0], { reply: '已修复', replied: '2026-11-01 10:00', public: true });
  r = await ok(admin, 'GET', '/api/feedback');
  assert.equal(r.list[0].reply, '已修复'); assert.equal(r.list[0].public, true);
  assert.equal((await ok(admin, 'GET', '/api/data')).settings.feedbackUnread, 0, '看过就不算未读');
  Object.assign(fbStore[0], { reply: '补充说明', replied: '2026-11-01 11:00' });
  // 后台没同步前本地还是旧回复；打开页面同步后有新回复
  r = await ok(admin, 'GET', '/api/feedback');
  assert.equal(r.list[0].reply, '补充说明');
  // 作者删掉的留言，本地也去掉
  fbStore.length = 0;
  assert.equal((await ok(admin, 'GET', '/api/feedback')).list.length, 0);
});

test('序列号商品：采购入库、销售发货、销售退货都能逐件登记序列号', async () => {
  await ok(admin, 'PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'] });
  const p = await newProduct('SNO1', { serial: true }), q = await newProduct('SNO2');
  const su = await ok(admin, 'POST', '/api/suppliers', { name: '序列号供应商' }), cu = await ok(admin, 'POST', '/api/customers', { name: '序列号客户' });
  const po = await ok(admin, 'POST', '/api/orders/purchase', { partyId: su.id, date: '2026-11-05', items: [{ productId: q.id, qty: 5, price: 3 }, { productId: p.id, qty: 2, price: 100 }] });
  await ok(admin, 'POST', `/api/orders/purchase/${po.id}/approve`, {});
  let r = await call(admin, 'POST', `/api/orders/purchase/${po.id}/inbound`, {});
  assert.equal(r.http, 400); assert.match(r.error, /需要登记 2 个序列号/);
  await ok(admin, 'POST', `/api/orders/purchase/${po.id}/inbound`, { serials: { 1: ['A1', 'A2'] } });
  assert.deepEqual((await serials(p.id)).map(x => x.sn + x.status).sort(), ['A1在库', 'A2在库']);
  const so = await ok(admin, 'POST', '/api/orders/sales', { partyId: cu.id, date: '2026-11-05', items: [{ productId: p.id, qty: 1, price: 150 }] });
  r = await call(admin, 'POST', `/api/orders/sales/${so.id}/ship`, { serials: { 0: ['ZZ'] } });
  assert.equal(r.http, 400); assert.match(r.error, /ZZ 不存在/);
  await ok(admin, 'POST', `/api/orders/sales/${so.id}/ship`, { serials: { 0: ['A2'] } });
  assert.equal((await serials(p.id)).find(x => x.sn === 'A2').status, '已出库');
  assert.deepEqual((await data()).sales.find(o => o.id === so.id).items[0].serials, ['A2']);
  const rt = await ok(admin, 'POST', '/api/orders/salesReturn', { partyId: cu.id, date: '2026-11-05', srcId: so.id, items: [{ productId: p.id, qty: 1, price: 150 }] });
  await ok(admin, 'POST', `/api/orders/salesReturn/${rt.id}/post`, { note: '序列号退货入库', serials: { 0: ['A2'] } });
  assert.equal((await serials(p.id)).find(x => x.sn === 'A2').status, '在库');
  assert.equal((await prod(p.id)).stock, 2);
});

test('订单优惠：合计减去优惠，收款以优惠后为准，优惠不能超过明细合计', async () => {
  const p = await newProduct('DIS1', { price: 33.3 });
  await inDoc(admin, [{ productId: p.id, qty: 10, price: 10 }]);
  const cu = await ok(admin, 'POST', '/api/customers', { name: '优惠客户' });
  assert.equal((await call(admin, 'POST', '/api/orders/sales', { partyId: cu.id, date: '2026-11-05', discount: 999, items: [{ productId: p.id, qty: 3, price: 33.3 }] })).http, 400);
  const so = await ok(admin, 'POST', '/api/orders/sales', { partyId: cu.id, date: '2026-11-05', discount: 9.9, items: [{ productId: p.id, qty: 3, price: 33.3 }] });
  assert.equal(so.discount, 9.9);
  assert.equal((await call(admin, 'POST', `/api/orders/sales/${so.id}/pay`, { amount: 99.9 })).http, 400, '最多收 90');
  await ok(admin, 'POST', `/api/orders/sales/${so.id}/pay`, { amount: 90 });
  assert.equal((await data()).sales.find(o => o.id === so.id).received, 90);
  assert.equal((await call(admin, 'PUT', `/api/orders/sales/${so.id}`, { partyId: cu.id, date: '2026-11-05', discount: 20, items: [{ productId: p.id, qty: 3, price: 33.3 }] })).http, 400, '已收 90，改优惠后合计不能低于已收');
});

test('明细行优惠：行金额、订单合计和打印金额都按行优惠扣减', async () => {
  const p = await newProduct('LINEDISC1', { price:20 });
  const c = await ok(admin, 'POST', '/api/customers', { name:'行优惠客户', contact:'张三', phone:'13800000009' });
  const o = await ok(admin, 'POST', '/api/orders/sales', { partyId:c.id, date:'2026-11-05', items:[{productId:p.id, qty:2, price:20, lineDiscount:3}] });
  assert.equal(o.items[0].lineDiscount, 3);
  assert.equal(o.items.reduce((s, i) => s + i.qty * i.price - (i.lineDiscount || 0), 0), 37);
  const e = await ok(admin, 'PUT', `/api/orders/sales/${o.id}`, { partyId:c.id, date:'2026-11-05', items:[{productId:p.id, qty:2, price:20, lineDiscount:4}] });
  assert.equal(e.items.reduce((s, i) => s + i.qty * i.price - (i.lineDiscount || 0), 0), 36);
  const up = await ok(admin, 'POST', '/api/orders/sales', { partyId:c.id, date:'2026-11-05', items:[{productId:p.id, qty:2, price:20, lineDiscount:-5}] });
  assert.equal(up.items[0].lineDiscount, -5, '负行调整表示加价');
  assert.equal(up.items.reduce((s, i) => s + i.qty * i.price - (i.lineDiscount || 0), 0), 45, '小计可高于数量×单价');
  assert.equal((await call(admin, 'POST', '/api/orders/sales', { partyId:c.id, date:'2026-11-05', items:[{productId:p.id, qty:1, price:20, lineDiscount:21}] })).http, 400);
});

test('销售订单收货地址：可以按单保存和修改，不覆盖客户档案', async () => {
  await ok(admin, 'PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'] });
  const p = await newProduct('ADDR1', { price: 12 });
  const c = await ok(admin, 'POST', '/api/customers', { name: '地址测试客户', contact: '张三', phone: '13800000000', address: '客户档案地址' });
  const o = await ok(admin, 'POST', '/api/orders/sales', { partyId: c.id, date: '2026-11-05', address: '本单收货地址', items: [{ productId: p.id, qty: 1, price: 12 }] });
  assert.equal(o.address, '本单收货地址');
  const e = await ok(admin, 'PUT', `/api/orders/sales/${o.id}`, { partyId: c.id, date: '2026-11-05', address: '修改后的本单地址', items: [{ productId: p.id, qty: 1, price: 12 }] });
  assert.equal(e.address, '修改后的本单地址');
  assert.equal((await data()).customers.find(x => x.id === c.id).address, '客户档案地址');
});

test('同一商品可以在订单里多行，赠品行可按 0 元入库', async () => {
  await ok(admin, 'PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'] });
  const p = await newProduct('DUP1', { cost: 10, price: 20 });
  const c = await ok(admin, 'POST', '/api/customers', { name: '多行客户', contact: '李四', phone: '13900000000' });
  const so = await ok(admin, 'POST', '/api/orders/sales', { partyId: c.id, date: '2026-11-05', items: [{ productId: p.id, qty: 2, price: 20 }, { productId: p.id, qty: 1, price: 0 }] });
  assert.equal(so.items.length, 2);
  assert.equal(so.items[1].price, 0);
  const su = await ok(admin, 'POST', '/api/suppliers', { name: '赠品供应商', contact: '王五', phone: '13700000000' });
  const po = await ok(admin, 'POST', '/api/orders/purchase', { partyId: su.id, date: '2026-11-05', items: [{ productId: p.id, qty: 10, price: 5 }, { productId: p.id, qty: 1, price: 0 }] });
  assert.equal(po.items.length, 2);
  assert.equal(po.items[0].qty, 10);
  assert.equal(po.items[1].price, 0);
  await ok(admin, 'POST', `/api/orders/purchase/${po.id}/approve`);
  await ok(admin, 'POST', `/api/orders/purchase/${po.id}/inbound`);
  const stocked = await prod(p.id);
  assert.equal(stocked.stock, 11);
  assert.ok(Math.abs(stocked.cost - 50 / 11) < 0.0001, '0 元赠品行不应吃掉采购成本');
});

test('客户跟进记录：添加、查看、删除', async () => {
  const c = await ok(admin, 'POST', '/api/customers', { name: '跟进测试客户', contact: '赵六', phone: '13600000000' });
  const f = await ok(admin, 'POST', `/api/customers/${c.id}/followups`, { text: '第一次电话沟通，下周回访' });
  assert.equal(f.text, '第一次电话沟通，下周回访');
  assert.equal(f.by, '管理员');
  let row = (await data()).customers.find(x => x.id === c.id);
  assert.equal(row.followups.length, 1);
  await ok(admin, 'DELETE', `/api/customers/${c.id}/followups/${f.id}`);
  row = (await data()).customers.find(x => x.id === c.id);
  assert.equal(row.followups.length, 0);
});

test('客户/供应商独立收付款：可先记预收，再核销到订单', async () => {
  await ok(admin, 'PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'] });
  const p = await newProduct('PPAY1', { price: 20 });
  const c = await ok(admin, 'POST', '/api/customers', { name: '往来款客户', contact: '周七', phone: '13500000000' });
  const so = await ok(admin, 'POST', '/api/orders/sales', { partyId: c.id, date: '2026-11-05', items: [{ productId: p.id, qty: 1, price: 20 }] });
  const pp = await ok(admin, 'POST', '/api/party-payments', { partyType:'customer', partyId:c.id, date:'2026-11-05', amount:5, note:'预收测试' });
  assert.equal(pp.amount, 5);
  let d = await data();
  assert.equal(d.partyPayments.filter(x => x.partyId === c.id).length, 1);
  assert.equal(d.finance.find(x => x.id === pp.financeId).category, '客户预收款');
  await ok(admin, 'POST', `/api/party-payments/${pp.id}/apply`, { orderId:so.id });
  d = await data();
  assert.equal(d.sales.find(x => x.id === so.id).received, 5);
  assert.equal(d.partyPayments.find(x => x.id === pp.id).appliedOrderNo, so.no);
  await ok(admin, 'DELETE', `/api/party-payments/${pp.id}`);
  d = await data();
  assert.equal(d.sales.find(x => x.id === so.id).received, 0);
  assert.equal(d.partyPayments.filter(x => x.id === pp.id).length, 0);
});

test('记一笔：科目可以自己填，手工记录可以修改，单据生成的不能改', async () => {
  const f = await ok(admin, 'POST', '/api/finance', { type: 'expense', category: '物业费', amount: 200, date: '2026-11-05', method: '微信' });
  assert.equal(f.category, '物业费');
  assert.equal((await call(admin, 'POST', '/api/finance', { type: 'income', category: '销售收款', amount: 1, date: '2026-11-05' })).http, 400, '自动科目不能手工记');
  const e = await ok(admin, 'PUT', '/api/finance/' + f.id, { type: 'expense', category: '物业管理费', amount: 260, date: '2026-11-04', method: '现金', note: '10 月' });
  assert.equal(e.category, '物业管理费'); assert.equal(e.amount, 260); assert.equal(e.method, '现金');
  const auto = (await data()).finance.find(x => x.ref);
  assert.equal((await call(admin, 'PUT', '/api/finance/' + auto.id, { type: 'income', category: '其他收入', amount: 1, date: '2026-11-05' })).http, 400);
});

test('资金账户：老流水按方式归账户，收付款记入所选账户，余额 = 期初 + 收支 + 转账，有记录的账户只能停用', async () => {
  let d = await data();
  assert.ok(d.accounts.length >= 4, '自动建好默认账户');
  assert.ok(d.finance.every(f => d.accounts.some(a => a.id === f.account)), '每条流水都归到账户');
  const bank = await ok(admin, 'POST', '/api/accounts', { name: '工行对公户', kind: '银行转账', no: '6222', opening: 1000 });
  const wx = await ok(admin, 'POST', '/api/accounts', { name: '老板微信', kind: '微信', opening: 50 });
  assert.equal((await call(admin, 'POST', '/api/accounts', { name: '老板微信', kind: '微信' })).http, 400, '名称不能重复');
  const bal = async id => (await ok(admin, 'GET', '/api/accounts/balances'))[id];
  await ok(admin, 'POST', '/api/finance', { type: 'income', category: '其他收入', amount: 300, date: '2026-11-05', account: bank.id });
  await ok(admin, 'POST', '/api/finance', { type: 'expense', category: '房租', amount: 120.5, date: '2026-11-05', account: bank.id });
  // 销售收款进微信
  const p = await newProduct('ACC1', { price: 80 });
  const c = await ok(admin, 'POST', '/api/customers', { name: '账户测试客户' });
  const so = await ok(admin, 'POST', '/api/orders/sales', { partyId: c.id, date: '2026-11-05', items: [{ productId: p.id, qty: 1, price: 80 }] });
  await ok(admin, 'POST', `/api/orders/sales/${so.id}/pay`, { amount: 80, account: wx.id });
  d = await data();
  const pay = d.finance.find(f => f.ref === so.no);
  assert.equal(pay.account, wx.id); assert.equal(pay.method, '微信');
  assert.equal(await bal(bank.id), 1179.5);
  assert.equal(await bal(wx.id), 130);
  // 转账：微信提现到银行卡，不算收支
  const nf = d.finance.length;
  const t = await ok(admin, 'POST', '/api/acct-transfers', { from: wx.id, to: bank.id, amount: 100, date: '2026-11-05', note: '提现' });
  assert.equal(await bal(wx.id), 30); assert.equal(await bal(bank.id), 1279.5);
  assert.equal((await data()).finance.length, nf, '转账不产生收支流水');
  assert.equal((await call(admin, 'POST', '/api/acct-transfers', { from: wx.id, to: wx.id, amount: 1, date: '2026-11-05' })).http, 400);
  await ok(admin, 'DELETE', '/api/acct-transfers/' + t.id);
  assert.equal(await bal(wx.id), 130);
  // 有记录不能删，停用后不能再选
  assert.equal((await call(admin, 'DELETE', '/api/accounts/' + wx.id)).http, 400);
  await ok(admin, 'PUT', '/api/accounts/' + wx.id, { name: '老板微信', kind: '微信', opening: 50, off: true });
  assert.equal((await call(admin, 'POST', '/api/finance', { type: 'expense', category: '房租', amount: 1, date: '2026-11-05', account: wx.id })).http, 400);
  const empty = await ok(admin, 'POST', '/api/accounts', { name: '空账户', kind: '现金' });
  await ok(admin, 'DELETE', '/api/accounts/' + empty.id);
});

test('采购单：入库前可反审核修改；入库后必须作废入库单才能改数量或价格', async () => {
  const p = await newProduct('PU12', { cost: 5 });
  const su = await ok(admin, 'POST', '/api/suppliers', { name: '反审核供应商' });
  const po = await ok(admin, 'POST', '/api/orders/purchase', { partyId: su.id, date: '2026-11-05', items: [{ productId: p.id, qty: 2, price: 5 }] });
  await ok(admin, 'POST', `/api/orders/purchase/${po.id}/approve`);
  const e = await ok(admin, 'PUT', `/api/orders/purchase/${po.id}`, { partyId: su.id, date: '2026-11-05', items: [{ productId: p.id, qty: 3, price: 5 }] });
  assert.equal(e.status, '待审核', '已审核的改完退回待审核');
  assert.equal(e.items[0].qty, 3);
  await ok(admin, 'POST', `/api/orders/purchase/${po.id}/approve`);
  const u = await ok(admin, 'POST', `/api/orders/purchase/${po.id}/unapprove`);
  assert.equal(u.status, '待审核');
  assert.equal((await call(admin, 'POST', `/api/orders/purchase/${po.id}/unapprove`)).http, 400, '待审核不能再反审核');
  await ok(admin, 'POST', `/api/orders/purchase/${po.id}/approve`);
  await ok(admin, 'POST', `/api/orders/purchase/${po.id}/inbound`, {});
  const u2 = await ok(admin, 'PUT', `/api/orders/purchase/${po.id}`, { partyId: su.id, date: '2026-11-05', remark: '只改备注', items: [{ productId: p.id, qty: 3, price: 5 }] });
  assert.equal(u2.status, '已入库', '只改备注不影响库存');
  assert.equal((await call(admin, 'PUT', `/api/orders/purchase/${po.id}`, { partyId: su.id, date: '2026-11-05', items: [{ productId: p.id, qty: 1, price: 5 }] })).http, 400, '已生成入库单，不能直接改数量');
  assert.equal((await call(admin, 'POST', `/api/orders/purchase/${po.id}/unapprove`)).http, 400, '入库后不能反审核');
  const linked = (await data()).stockDocs.find(d => d.srcOrderId === po.id);
  assert.ok(linked, '订单生成了关联入库单');
  await ok(admin, 'POST', `/api/stockdocs/${linked.id}/void`, {});
  assert.equal((await prod(p.id)).stock, 0, '作废入库单后库存退回');
  const edit = await ok(admin, 'PUT', `/api/orders/purchase/${po.id}`, { partyId: su.id, date: '2026-11-05', items: [{ productId: p.id, qty: 1, price: 5 }] });
  assert.equal(edit.status, '待审核', '作废入库单后可以改，改完重新审核');
});

test('商品图片：上传后能取回原图、商品上有版本号；校验格式和大小；删图、删商品、备份恢复、清空都跟着走', async () => {
  const p = await newProduct('IMG1');
  const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2000, 7), Buffer.from([0xff, 0xd9])]);
  const url = b => 'data:image/jpeg;base64,' + b.toString('base64');
  assert.equal((await call(admin, 'GET', `/api/products/${p.id}/image`)).http, 404, '还没有图片');
  const up = await ok(admin, 'PUT', `/api/products/${p.id}/image`, { data: url(jpg) });
  assert.ok(up.img, '返回版本号');
  assert.equal((await prod(p.id)).img, up.img);
  const r = await fetch(BASE + `/api/products/${p.id}/image`, { headers: { Authorization: 'Bearer ' + admin } });
  assert.equal(r.status, 200); assert.equal(r.headers.get('content-type'), 'image/jpeg');
  assert.ok(Buffer.from(await r.arrayBuffer()).equals(jpg), '取回的就是上传的');
  assert.equal((await fetch(BASE + `/api/products/${p.id}/image`)).status, 401, '要登录');
  assert.equal((await call(admin, 'PUT', `/api/products/${p.id}/image`, { data: 'data:image/jpeg;base64,' + Buffer.from('<svg>hi</svg>').toString('base64') })).http, 400, '不是图片');
  assert.equal((await call(admin, 'PUT', `/api/products/${p.id}/image`, { data: url(Buffer.concat([jpg, Buffer.alloc(900 * 1024)])) })).http, 400, '太大');
  // 备份里带图片，清空后图片没了，恢复后又回来
  const bak = await ok(admin, 'GET', '/api/backup');
  assert.ok(bak.data.images.some(i => i.id === p.id));
  // 删图
  await ok(admin, 'DELETE', `/api/products/${p.id}/image`);
  assert.equal((await prod(p.id)).img, undefined);
  assert.equal((await call(admin, 'GET', `/api/products/${p.id}/image`)).http, 404);
  await ok(admin, 'PUT', `/api/products/${p.id}/image`, { data: url(jpg) });
  // 删商品连图一起删
  const p2 = await newProduct('IMG2');
  await ok(admin, 'PUT', `/api/products/${p2.id}/image`, { data: url(jpg) });
  await ok(admin, 'DELETE', '/api/products/' + p2.id);
  assert.ok(!(await ok(admin, 'GET', '/api/backup')).data.images.some(i => i.id === p2.id), '删商品后图片也删了');
  // 恢复旧备份：图片回到备份时的样子
  await ok(admin, 'POST', '/api/restore', bak);
  const r2 = await fetch(BASE + `/api/products/${p.id}/image`, { headers: { Authorization: 'Bearer ' + admin } });
  assert.equal(r2.status, 200);
});

test('供应商类目、客户等级可以自己填', async () => {
  const su = await ok(admin, 'POST', '/api/suppliers', { name: '钢材供应商', contact: '王', phone: '1', category: '钢材' });
  assert.equal(su.category, '钢材');
  const cu = await ok(admin, 'POST', '/api/customers', { name: '批发客户', contact: '李', phone: '2', level: '批发' });
  assert.equal(cu.level, '批发');
});

test('客户供应商期初应收应付可以保存并参与往来余额', async () => {
  const c = await ok(admin, 'POST', '/api/customers', { name: '期初客户', contact: '张三', phone: '13800000111', openingBalance: 1234.56 });
  const s = await ok(admin, 'POST', '/api/suppliers', { name: '期初供应商', contact: '李四', phone: '13800000222', openingBalance: 500 });
  assert.equal(c.openingBalance, 1234.56);
  assert.equal(s.openingBalance, 500);
  const d = await data();
  assert.equal(d.customers.find(x => x.id === c.id).openingBalance, 1234.56);
  assert.equal(d.suppliers.find(x => x.id === s.id).openingBalance, 500);
  const e = await ok(admin, 'PUT', `/api/customers/${c.id}`, { ...c, openingBalance: 2000 });
  assert.equal(e.openingBalance, 2000);
});

test('仓管员看不到商品成本价和出入库单金额', async () => {
  const full = await ok(admin, 'GET', '/api/data'), modules = full.settings.modules || [], approve = full.settings.docApprove || { in:false, out:false };
  try {
    await ok(admin, 'PUT', '/api/settings', { modules:[...new Set([...modules, 'inventory', 'products'])], docApprove:{ in:false, out:false } });
    const p = await newProduct('WH-HIDE', { cost: 7, price: 12 });
    const wh = await newUser('whhide', 'r_wh');
    const created = await ok(wh, 'POST', '/api/stockdocs', { dir:'in', type:'采购入库', items:[{ productId:p.id, qty:2, price:7 }] });
    const d = await data(wh);
    assert.equal(d.products.find(x => x.id === p.id).cost, undefined);
    assert.equal(d.products.find(x => x.id === p.id).price, undefined);
    const doc = d.stockDocs.find(x => x.id === created.id);
    assert.ok(doc);
    assert.equal(doc.items.find(i => i.productId === p.id).price, undefined, '入库单价不下发');
    assert.equal(doc.items.find(i => i.productId === p.id).sale, undefined, '出库售价不下发');
  } finally {
    await ok(admin, 'PUT', '/api/settings', { modules, docApprove: approve });
  }
});

test('默认仅监听 IPv4，关闭公网 IPv6 监听（未开启开关时 [::1] 不可达）', async t => {
  if (!Object.values(os.networkInterfaces()).flat().some(i => i && i.address === '::1')) return t.skip('本机没有 IPv6 回环地址');
  await assert.rejects(() => fetch(`http://[::1]:${PORT}/api/data`));
  const st = await ok(admin, 'GET', '/api/settings/network');
  assert.equal(st.allowPublicIpv6, false);
  assert.equal(st.activeListenHost, '0.0.0.0');
  assert.equal(st.activeIpv6, false);
});

test('采购单里新建的商品能直接开单，收付款记录能按单号对上往来单位', async () => {
  const su = await ok(admin, 'POST', '/api/suppliers', { name: '新品供应商', contact: '赵', phone: '3' });
  const p = await ok(admin, 'POST', '/api/products', { sku: 'QN-001', name: '临时新品', unit: '个', cost: 5, price: 9, stock: 0, safety: 0 });
  assert.equal(p.stock, 0);
  const po = await ok(admin, 'POST', '/api/orders/purchase', { partyId: su.id, date: '2026-11-06', items: [{ productId: p.id, qty: 3, price: 5 }] });
  await ok(admin, 'POST', `/api/orders/purchase/${po.id}/pay`, { amount: 10, date: '2026-11-06', note: '定金' });
  const d = await data();
  const f = d.finance.find(x => x.ref === po.no && x.category === '采购付款');
  assert.equal(f.amount, 10); assert.equal(f.note, '定金');
  assert.equal(d.purchases.find(o => o.no === f.ref).supplierId, su.id);
});

test('清空业务数据要输入正确的登录密码', async () => {
  const p = await newProduct('CLR-1');
  assert.equal((await call(admin, 'POST', '/api/clear', {})).http, 400);
  const r = await call(admin, 'POST', '/api/clear', { password: 'wrong-pass' });
  assert.equal(r.http, 400); assert.match(r.error, /密码不正确/);
  assert.ok((await data()).products.some(x => x.id === p.id), '密码错了不能清空');
});

test('商品成本价、销售价可以不填，按 0 记', async () => {
  const p = await ok(admin, 'POST', '/api/products', { sku: 'NOPRICE-1', name: '只记数量的商品', unit: '个', cost: '', price: '' });
  assert.equal(p.cost, 0); assert.equal(p.price, 0);
  const q = await ok(admin, 'POST', '/api/products', { sku: 'NOPRICE-2', name: '没传价格的商品', unit: '个' });
  assert.ok(!q.cost && !q.price);
});

test('商品分类：新增、改名同步商品、删除后商品变未分类', async () => {
  const a = await newProduct('CAT-1', { category: '五金' }), b = await newProduct('CAT-2', { category: '五金' }), c = await newProduct('CAT-3', { category: '油漆' });
  let r = await ok(admin, 'PUT', '/api/categories', { list: ['五金', '油漆', '空分类'] });
  assert.deepEqual(r.categories, ['五金', '油漆', '空分类']);
  assert.deepEqual((await ok(admin, 'GET', '/api/data')).settings.categories, ['五金', '油漆', '空分类']);
  r = await ok(admin, 'PUT', '/api/categories', { list: ['五金', '油漆', '空分类'], rename: { from: '五金', to: '五金配件' } });
  assert.equal(r.changed, 2); assert.deepEqual(r.categories, ['五金配件', '油漆', '空分类']);
  let d = await data();
  assert.equal(d.products.find(x => x.id === a.id).category, '五金配件');
  assert.equal(d.products.find(x => x.id === b.id).category, '五金配件');
  // 改成已有的名字 = 合并
  r = await ok(admin, 'PUT', '/api/categories', { list: r.categories, rename: { from: '油漆', to: '五金配件' } });
  assert.deepEqual(r.categories, ['五金配件', '空分类']);
  r = await ok(admin, 'PUT', '/api/categories', { list: r.categories, remove: '五金配件' });
  assert.equal(r.changed, 3); assert.deepEqual(r.categories, ['空分类']);
  d = await data();
  for (const x of [a, b, c]) assert.equal(d.products.find(y => y.id === x.id).category, '', '删除分类后商品变未分类，商品本身还在');
  // 没有编辑商品权限的账号不能改
  const t = await newUser('cat_viewer', 'r_read');
  assert.equal((await call(t, 'PUT', '/api/categories', { list: ['x'] })).http, 403);
});

test('部门：自定义新增、改名同步员工、删除后员工变未分配', async () => {
  await ok(admin, 'PUT', '/api/settings', { modules: ['inventory', 'products', 'hr'] });
  const a = await ok(admin, 'POST', '/api/employees', { name: '张三', dept: '生产部', position: '工人' });
  const b = await ok(admin, 'POST', '/api/employees', { name: '李四', dept: '生产部', position: '组长' });
  let r = await ok(admin, 'PUT', '/api/departments', { list: ['生产部', '售后部', '  售后部 ', ''] });
  assert.deepEqual(r.departments, ['生产部', '售后部']);
  assert.deepEqual((await ok(admin, 'GET', '/api/data')).settings.departments, ['生产部', '售后部']);
  r = await ok(admin, 'PUT', '/api/departments', { list: r.departments, rename: { from: '生产部', to: '一车间' } });
  assert.equal(r.changed, 2); assert.deepEqual(r.departments, ['一车间', '售后部']);
  let d = await data();
  assert.equal(d.employees.find(x => x.id === a.id).dept, '一车间');
  r = await ok(admin, 'PUT', '/api/departments', { list: r.departments, remove: '一车间' });
  assert.equal(r.changed, 2); assert.deepEqual(r.departments, ['售后部']);
  d = await data();
  for (const x of [a, b]) assert.equal(d.employees.find(y => y.id === x.id).dept, '', '删除部门后员工还在，部门变空');
  const t = await newUser('dept_viewer', 'r_read');
  assert.equal((await call(t, 'PUT', '/api/departments', { list: ['x'] })).http, 403);
});

test('出入库单可以填项目，打印模板能勾选项目', async () => {
  const p = await newProduct('PRJ-1');
  const d1 = await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', project: '  3号工地  ', items: [{ productId: p.id, qty: 5, price: 1 }] });
  assert.equal(d1.project, '3号工地');
  const d2 = await ok(admin, 'POST', '/api/stockdocs', { dir: 'out', type: '领料出库', project: '3号工地', items: [{ productId: p.id, qty: 2 }] });
  assert.equal(d2.project, '3号工地');
  const d3 = await ok(admin, 'POST', '/api/stockdocs', { dir: 'out', type: '领料出库', items: [{ productId: p.id, qty: 1 }] });
  assert.ok(!('project' in d3), '不填项目就不存这个字段');
  const all = await ok(admin, 'PUT', '/api/settings/print', { kind: 'out', tpl: { meta: { project: false, no: true }, paper: 'a4l', font: 'hei', logo: 'data:image/png;base64,iVBORw0KGgo=', cols: [{ k: 'idx', on: true, w: 20, al: 'center' }, { k: 'name', on: true, w: 80, al: 'left' }] } });
  assert.equal(all.out.meta.project, false);
  assert.equal(all.out.paper, 'a4l');
  assert.equal(all.out.font, 'hei');
  assert.equal(all.out.logo, 'data:image/png;base64,iVBORw0KGgo=');
  assert.equal(all.out.cols[0].w, 20);
  assert.equal(all.out.cols[0].al, 'center');
  await ok(admin, 'PUT', '/api/settings/print', { kind: 'out', tpl: null });
});

test('销售订单发货统一生成出库单：改优惠不动库存，改数量需先作废出库单，完成后不能改', async () => {
  await ok(admin, 'PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'] });
  const p = await newProduct('ED-S1', { price: 20 });
  await inDoc(admin, [{ productId: p.id, qty: 10, price: 8 }]);
  const cu = await ok(admin, 'POST', '/api/customers', { name: '改单客户' });
  const so = await ok(admin, 'POST', '/api/orders/sales', { partyId: cu.id, date: '2026-11-08', items: [{ productId: p.id, qty: 4, price: 20 }] });
  await ok(admin, 'POST', `/api/orders/sales/${so.id}/ship`, {});
  let doc = (await data()).stockDocs.find(d => d.srcOrderId === so.id);
  assert.ok(doc, '发货生成关联销售出库单');
  assert.equal((await prod(p.id)).stock, 6);
  await ok(admin, 'POST', `/api/orders/sales/${so.id}/pay`, { amount: 50, method: '现金' });
  // 出库单已存在时，改优惠不影响库存；改数量必须先作废出库单
  let o = await ok(admin, 'PUT', `/api/orders/sales/${so.id}`, { partyId: cu.id, date: '2026-11-08', discount: 10, items: [{ productId: p.id, qty: 4, price: 20 }] });
  assert.equal(o.status, '已发货'); assert.equal(o.discount, 10); assert.equal(o.items[0].cost, 8);
  assert.equal((await prod(p.id)).stock, 6);
  assert.equal((await data()).stockLogs.filter(l => l.ref === doc.no).length, 1, '只改优惠不产生新库存流水');
  assert.equal((await call(admin, 'PUT', `/api/orders/sales/${so.id}`, { partyId: cu.id, date: '2026-11-08', discount: 40, items: [{ productId: p.id, qty: 4, price: 20 }] })).http, 400, '合计不能少于已收的 50');
  assert.equal((await call(admin, 'PUT', `/api/orders/sales/${so.id}`, { partyId: cu.id, date: '2026-11-08', discount: 0, items: [{ productId: p.id, qty: 3, price: 19 }] })).http, 400, '已生成出库单不能直接改数量');
  await ok(admin, 'POST', `/api/stockdocs/${doc.id}/void`, {});
  assert.equal((await prod(p.id)).stock, 10, '作废出库单库存退回');
  assert.equal((await data()).sales.find(x => x.id === so.id).status, '待发货');
  o = await ok(admin, 'PUT', `/api/orders/sales/${so.id}`, { partyId: cu.id, date: '2026-11-08', discount: 0, items: [{ productId: p.id, qty: 3, price: 19 }] });
  assert.equal(o.status, '待发货');
  await ok(admin, 'POST', `/api/orders/sales/${so.id}/ship`, {});
  assert.equal((await prod(p.id)).stock, 7);
  assert.equal((await data()).sales.find(x => x.id === so.id).status, '已发货');
  // 已有退货快照后，数量和优惠均不能直接改，避免原单与退款金额失配
  const r = await ok(admin, 'POST', '/api/orders/salesReturn', { partyId: cu.id, date: '2026-11-08', srcId: so.id, items: [{ productId: p.id, qty: 1, price: 19 }] });
  assert.equal((await call(admin, 'PUT', `/api/orders/sales/${so.id}`, { partyId: cu.id, date: '2026-11-08', items: [{ productId: p.id, qty: 2, price: 19 }] })).http, 400);
  assert.equal((await call(admin, 'PUT', `/api/orders/sales/${so.id}`, { partyId: cu.id, date: '2026-11-08', discount: 2, items: [{ productId: p.id, qty: 3, price: 19 }] })).http, 409, '已有退货快照时禁止改优惠');
  assert.equal((await data()).sales.find(x=>x.id===so.id).discount || 0,0);
  await ok(admin, 'POST', `/api/orders/salesReturn/${r.id}/cancel`, {});
  await ok(admin, 'POST', `/api/orders/sales/${so.id}/complete`, {});
  assert.equal((await call(admin, 'PUT', `/api/orders/sales/${so.id}`, { partyId: cu.id, date: '2026-11-08', items: [{ productId: p.id, qty: 3, price: 19 }] })).http, 400, '已完成不能改');
});

test('采购入库统一生成入库单：入库后不能直接改数量价格，作废入库单后可改', async () => {
  const p = await newProduct('ED-P1', { price: 30 });
  const su = await ok(admin, 'POST', '/api/suppliers', { name: '改单供应商' });
  const po = await ok(admin, 'POST', '/api/orders/purchase', { partyId: su.id, date: '2026-11-08', items: [{ productId: p.id, qty: 10, price: 10 }] });
  await ok(admin, 'POST', `/api/orders/purchase/${po.id}/approve`, {});
  await ok(admin, 'POST', `/api/orders/purchase/${po.id}/inbound`, {});
  assert.equal((await prod(p.id)).cost, 10);
  assert.equal((await call(admin, 'PUT', `/api/orders/purchase/${po.id}`, { partyId: su.id, date: '2026-11-08', discount: 5, items: [{ productId: p.id, qty: 10, price: 10 }] })).http, 400, '已入库采购优惠会改变成本，必须先作废入库单');
  let o = (await data()).purchases.find(o=>o.id===po.id);
  assert.equal(o.status, '已入库'); assert.equal(o.discount || 0, 0);
  assert.equal((await call(admin, 'PUT', `/api/orders/purchase/${po.id}`, { partyId: su.id, date: '2026-11-08', items: [{ productId: p.id, qty: 12, price: 9 }] })).http, 400, '已生成入库单不能直接改数量单价');
  await outDoc(admin, [{ productId: p.id, qty: 5 }]);
  let x = await prod(p.id);
  assert.equal(x.stock, 5); assert.equal(x.cost, 10);
  const doc = (await data()).stockDocs.find(d => d.srcOrderId === po.id);
  assert.ok(doc, '采购入库生成关联入库单');
  assert.equal((await call(admin, 'POST', `/api/stockdocs/${doc.id}/void`, {})).http, 400, '货已卖出，入库单不能作废');
  await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '其他入库', items: [{ productId: p.id, qty: 5, price: 10 }] });
  await ok(admin, 'POST', `/api/stockdocs/${doc.id}/void`, {});
  x = await prod(p.id);
  assert.equal(x.stock, 0, '作废原入库单后，补入的 5 个也已被原单扣回');
  o = await ok(admin, 'PUT', `/api/orders/purchase/${po.id}`, { partyId: su.id, date: '2026-11-08', items: [{ productId: p.id, qty: 12, price: 9 }] });
  await ok(admin, 'POST', `/api/orders/purchase/${po.id}/approve`, {});
  await ok(admin, 'POST', `/api/orders/purchase/${po.id}/inbound`, {});
  x = await prod(p.id);
  assert.equal(x.stock, 12); assert.equal(x.cost, 9);
});

test('收付款记录可以修改和删除，单据已收同步', async () => {
  const p = await newProduct('ED-PAY', { price: 10 });
  await inDoc(admin, [{ productId: p.id, qty: 5, price: 1 }]);
  const cu = await ok(admin, 'POST', '/api/customers', { name: '改收款客户' });
  const so = await ok(admin, 'POST', '/api/orders/sales', { partyId: cu.id, date: '2026-11-08', items: [{ productId: p.id, qty: 5, price: 10 }] });
  await ok(admin, 'POST', `/api/orders/sales/${so.id}/pay`, { amount: 20, method: '现金' });
  await ok(admin, 'POST', `/api/orders/sales/${so.id}/pay`, { amount: 10, method: '现金' });
  const f = (await data()).finance.find(x => x.ref === so.no && x.amount === 20);
  let o = await ok(admin, 'PUT', `/api/orders/sales/${so.id}/pays/${f.id}`, { amount: 35, date: '2026-11-07', account: f.account, note: '改过' });
  assert.equal(o.received, 45);
  const f2 = (await data()).finance.find(x => x.id === f.id);
  assert.equal(f2.amount, 35); assert.equal(f2.date, '2026-11-07'); assert.equal(f2.note, '改过');
  assert.equal((await call(admin, 'PUT', `/api/orders/sales/${so.id}/pays/${f.id}`, { amount: 41, account: f.account })).http, 400, '不能超过合计 50');
  o = await ok(admin, 'DELETE', `/api/orders/sales/${so.id}/pays/${f.id}`);
  assert.equal(o.received, 10);
  assert.ok(!(await data()).finance.some(x => x.id === f.id));
  const other = await ok(admin, 'POST', '/api/orders/sales', { partyId: cu.id, date: '2026-11-08', items: [{ productId: p.id, qty: 1, price: 10 }] });
  const g = (await data()).finance.find(x => x.ref === so.no);
  assert.equal((await call(admin, 'DELETE', `/api/orders/sales/${other.id}/pays/${g.id}`)).http, 404, '不能拿别的单子的记录');
});

test('客户 / 供应商专属价：设置、表格导入、没权限不能改', async () => {
  const p = await newProduct('SP-1', { price: 10 }), q = await newProduct('SP-2', { price: 20, barcode: '6900000000099' });
  const cu = await ok(admin, 'POST', '/api/customers', { name: '专属价客户' }), su = await ok(admin, 'POST', '/api/suppliers', { name: '专属价供应商' });
  const r = await ok(admin, 'PUT', `/api/prices/customers/${cu.id}`, { prices: { [p.id]: 8.5, [q.id]: '' } });
  assert.deepEqual(r.prices, { [p.id]: 8.5 });
  assert.equal((await call(admin, 'PUT', `/api/prices/customers/${cu.id}`, { prices: { [p.id]: -1 } })).http, 400);
  // 改客户资料不会丢专属价
  await ok(admin, 'PUT', `/api/customers/${cu.id}`, { name: '专属价客户', phone: '123' });
  assert.deepEqual((await data()).customers.find(c => c.id === cu.id).prices, { [p.id]: 8.5 });
  const imp = await ok(admin, 'POST', '/api/prices/suppliers/import', { rows: [{ party: '专属价供应商', product: 'SP-1', price: 6 }, { party: '专属价供应商', product: '6900000000099', price: '15' }] });
  assert.equal(imp.rows, 2);
  assert.deepEqual((await data()).suppliers.find(s => s.id === su.id).prices, { [p.id]: 6, [q.id]: 15 });
  const bad = await call(admin, 'POST', '/api/prices/suppliers/import', { rows: [{ party: '专属价供应商', product: 'SP-1', price: '' }, { party: '没有这个供应商', product: 'SP-1', price: 1 }] });
  assert.equal(bad.http, 400); assert.match(bad.error, /第 3 行/);
  assert.equal((await data()).suppliers.find(s => s.id === su.id).prices[p.id], 6, '有错误整批不导入');
  await ok(admin, 'POST', '/api/prices/suppliers/import', { rows: [{ party: '专属价供应商', product: 'SP-1', price: '' }] });
  assert.deepEqual((await data()).suppliers.find(s => s.id === su.id).prices, { [q.id]: 15 }, '单价留空 = 删除');
  const t = await newUser('sp_reader', 'r_read');
  assert.equal((await call(t, 'PUT', `/api/prices/customers/${cu.id}`, { prices: {} })).http, 403);
});

test('出库单价（选填）：记在单据上，库存成本照旧按加权成本，看不到金额的账号拿不到', async () => {
  const p = await newProduct('SP27', { units: [{ name: '箱', rate: 10 }] });
  await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: p.id, qty: 50, price: 4 }] });
  const o = await ok(admin, 'POST', '/api/stockdocs', { dir: 'out', type: '销售出库', items: [{ productId: p.id, qty: 2, unit: '箱', sale: 75 }, { productId: p.id, qty: 3 }] });
  const d = await doc(o.id);
  assert.equal(d.items[0].price, 4, '成本单价不变');
  assert.equal(d.items[0].sale, 7.5); assert.equal(d.items[0].usale, 75);
  assert.equal(d.items[1].sale, undefined, '没填的不记');
  const q = await prod(p.id);
  assert.equal(q.stock, 27); assert.equal(q.cost, 4);
  assert.equal((await outDoc(admin, [{ productId: p.id, qty: 1, sale: -1 }])).http, 400);
  const wh = await newUser('sp27ro', 'r_read');
  const seen = (await data(wh)).stockDocs.find(x => x.id === o.id);
  assert.equal(seen.items[0].sale, undefined, '没有金额权限看不到出库单价');
});

test('报销：提交 → 驳回改了再提交 → 批准 → 付款记支出流水 → 撤销付款；员工只能看自己的', async () => {
  await ok(admin, 'PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'hr'] });
  const role = await ok(admin, 'POST', '/api/roles', { name: '报销员工', perms: ['expense'] });
  const roleId = role.id || (await ok(admin, 'GET', '/api/roles')).list.find(x => x.name === '报销员工').id;
  const a = await newUser('bxa', roleId), b = await newUser('bxb', roleId);
  assert.equal((await call(a, 'POST', '/api/expenses', { applicant: 'bxa', reason: '', lines: [{ category: '差旅', amount: 10 }] })).http, 400, '事由必填');
  assert.equal((await call(a, 'POST', '/api/expenses', { applicant: 'bxa', reason: '出差', lines: [] })).http, 400, '明细必填');
  assert.equal((await call(a, 'POST', '/api/expenses', { applicant: 'bxa', reason: '出差', lines: [{ category: '销售收款', amount: 10 }] })).http, 400, '不能用单据自动科目');
  const e = await ok(a, 'POST', '/api/expenses', { applicant: 'bxa', dept: '销售部', reason: '柳州出差', lines: [{ category: '差旅', amount: 120.5, note: '高铁' }, { category: '住宿费', amount: 200 }, { category: '差旅', amount: 30 }] });
  assert.equal(e.status, '待审批'); assert.equal(e.amount, 350.5); assert.match(e.no, /^BX\d{8}\d{3}$/);
  // 附件
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const im = await ok(a, 'POST', `/api/expenses/${e.id}/images`, { data: png });
  assert.equal(im.imgs.length, 1);
  const got = await fetch(BASE + `/api/expenses/${e.id}/images/${im.imgs[0]}`, { headers: { Authorization: 'Bearer ' + a } });
  assert.equal(got.status, 200); assert.equal(got.headers.get('content-type'), 'image/png');
  assert.equal((await fetch(BASE + `/api/expenses/${e.id}/images/${im.imgs[0]}`, { headers: { Authorization: 'Bearer ' + b } })).status, 403, '别人看不到附件');
  assert.equal((await fetch(BASE + `/api/products/bx_${e.id}_${im.imgs[0]}/image`, { headers: { Authorization: 'Bearer ' + admin } })).status, 404, '商品图片接口取不到报销附件');
  // 只能看自己的
  assert.equal((await data(b)).expenses.length, 0);
  assert.equal((await data(a)).expenses.length, 1);
  assert.equal((await call(b, 'PUT', `/api/expenses/${e.id}`, { applicant: 'bxb', reason: 'x', lines: [{ category: '差旅', amount: 1 }] })).http, 403);
  // 员工不能审批、付款
  assert.equal((await call(a, 'POST', `/api/expenses/${e.id}/approve`, {})).http, 403);
  assert.equal((await call(a, 'POST', `/api/expenses/${e.id}/pay`, {})).http, 403);
  // 驳回 → 修改 → 回到待审批
  assert.equal((await call(admin, 'POST', `/api/expenses/${e.id}/reject`, {})).http, 400, '驳回要填原因');
  await ok(admin, 'POST', `/api/expenses/${e.id}/reject`, { reason: '住宿超标' });
  const e2 = await ok(a, 'PUT', `/api/expenses/${e.id}`, { applicant: 'bxa', dept: '销售部', reason: '柳州出差', lines: [{ category: '差旅', amount: 150.5 }, { category: '住宿费', amount: 150 }] });
  assert.equal(e2.status, '待审批'); assert.equal(e2.amount, 300.5); assert.equal(e2.rejectReason, undefined);
  // 没批准不能付款（财务没有审批权限时）；批准后不能再改
  await ok(admin, 'POST', `/api/expenses/${e.id}/approve`, {});
  assert.equal((await call(a, 'PUT', `/api/expenses/${e.id}`, { applicant: 'bxa', reason: 'x', lines: [{ category: '差旅', amount: 1 }] })).http, 400);
  assert.equal((await call(a, 'POST', `/api/expenses/${e.id}/void`, {})).http, 403, '批准后员工不能作废');
  // 付款：按类别记支出流水，从账户扣
  const d0 = await data(), acct = d0.accounts.find(x => !x.off), fin0 = d0.finance.length;
  const paid = await ok(admin, 'POST', `/api/expenses/${e.id}/pay`, { date: new Date().toISOString().slice(0, 10), account: acct.id });
  assert.equal(paid.status, '已付款');
  let fs1 = (await data()).finance.filter(f => f.ref === e.no);
  assert.equal(fs1.length, 2); assert.equal(fs1.find(f => f.category === '差旅').amount, 150.5); assert.ok(fs1.every(f => f.type === 'expense' && f.account === acct.id));
  assert.equal((await call(admin, 'DELETE', '/api/finance/' + fs1[0].id)).http, 400, '报销生成的流水不能手工删');
  assert.equal((await call(admin, 'POST', `/api/expenses/${e.id}/void`, {})).http, 400, '已付款要先撤销付款');
  assert.equal((await call(a, 'POST', `/api/expenses/${e.id}/images`, { data: png })).http, 400, '已付款不能再加附件');
  // 撤销付款
  await ok(admin, 'POST', `/api/expenses/${e.id}/unpay`, {});
  const d2 = await data();
  assert.equal(d2.finance.length, fin0); assert.equal(d2.expenses.find(x => x.id === e.id).status, '已批准');
  // 有审批权限的可以从待审批直接付款；员工作废自己的待审批单
  const e3 = await ok(a, 'POST', '/api/expenses', { applicant: 'bxa', reason: '打车', lines: [{ category: '交通费', amount: 25 }] });
  assert.equal((await ok(admin, 'POST', `/api/expenses/${e3.id}/pay`, {})).status, '已付款');
  const e4 = await ok(a, 'POST', '/api/expenses', { applicant: 'bxa', reason: '买笔', lines: [{ category: '办公费', amount: 8 }] });
  assert.equal((await ok(a, 'POST', `/api/expenses/${e4.id}/void`, {})).status, '已作废');
  // 有「财务管理」的内置角色自动带报销权限
  const acc = (await ok(admin, 'GET', '/api/roles')).list.find(x => x.id === 'r_acct');
  assert.ok(acc.perms.includes('expense') && acc.perms.includes('exp.approve'));
});

test('订单业务员：不填默认开单人，填了就记填的', async () => {
  await ok(admin, 'PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'hr', 'reports'] });
  const c = await ok(admin, 'POST', '/api/customers', { name: '业绩客户' });
  const p = await newProduct('YJ01');
  const a = await ok(admin, 'POST', '/api/orders/sales', { partyId: c.id, date: '2026-11-09', items: [{ productId: p.id, qty: 1, price: 10 }] });
  assert.equal(a.handler, '管理员');
  const b = await ok(admin, 'POST', '/api/orders/sales', { partyId: c.id, date: '2026-11-09', handler: '小王', items: [{ productId: p.id, qty: 1, price: 10 }] });
  assert.equal(b.handler, '小王'); assert.equal(b.creator, '管理员');
  const e = await ok(admin, 'PUT', `/api/orders/sales/${b.id}`, { partyId: c.id, date: '2026-11-09', handler: '小李', items: [{ productId: p.id, qty: 2, price: 10 }] });
  assert.equal(e.handler, '小李');
});

test('BOM：保存校验、表头、导入、按 BOM 成本改成本价', async () => {
  const fp = await newProduct('BOMF1'), m1 = await newProduct('BOMM1', { cost: 2 }), m2 = await newProduct('BOMM2', { cost: 5 });
  // 「生产 / BOM」模块默认不启用：接口拒绝，也不下发 BOM
  const mods = ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'hr', 'reports'];
  await ok(admin, 'PUT', '/api/settings', { modules: mods });
  assert.equal((await call(admin, 'PUT', `/api/products/${fp.id}/bom`, { lines: [{ productId: m1.id, qty: 1 }] })).http, 403);
  assert.match((await call(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '生产入库', bom: true, items: [{ productId: fp.id, qty: 1 }] })).error, /模块未启用/);
  await ok(admin, 'PUT', '/api/settings', { modules: [...mods, 'bom'] });
  assert.equal((await call(admin, 'PUT', `/api/products/${fp.id}/bom`, { lines: [{ productId: fp.id, qty: 1 }] })).http, 400, '不能包含自己');
  assert.equal((await call(admin, 'PUT', `/api/products/${fp.id}/bom`, { lines: [{ productId: m1.id, qty: 0 }] })).http, 400, '用量要大于 0');
  assert.equal((await call(admin, 'PUT', `/api/products/${fp.id}/bom`, { lines: [{ productId: m1.id, qty: 1 }, { productId: m1.id, qty: 2 }] })).http, 400, '重复物料');
  await ok(admin, 'PUT', '/api/bom/cols', { show: ['sku', 'name', 'qty', 'price', 'amount'], custom: ['位号', '损耗率'] });
  assert.equal((await call(admin, 'PUT', '/api/bom/cols', { custom: ['用量'] })).http, 400, '自定义列不能和内置列重名');
  let r = await ok(admin, 'PUT', `/api/products/${fp.id}/bom`, { applyCost: true, lines: [{ productId: m1.id, qty: 3, x: { 位号: 'R1-R3', 乱写: 'x' } }, { sku: "BZ-01", name: "包装盒", unit: "个", qty: 1, price: 1.5 }] });
  assert.equal(r.bom.length, 2); assert.deepEqual(r.bom[0].x, { 位号: 'R1-R3' }, '只保留设置过的自定义列');
  assert.equal(r.bom[1].sku, "BZ-01", "档案外物料保留编码"); assert.equal(r.bom[0].sku, undefined);
  assert.equal(r.cost, 7.5, '3×2 + 1×1.5');
  // 导入：整份替换
  const imp = await ok(admin, 'POST', '/api/bom/import', { boms: [{ productId: fp.id, lines: [{ productId: m1.id, qty: 2 }, { productId: m2.id, qty: 1 }] }] });
  assert.equal(imp.rows, 2);
  r = await prod(fp.id); assert.equal(r.bom.length, 2); assert.equal(r.bom[1].productId, m2.id);
  assert.equal((await call(admin, 'POST', '/api/bom/import', { boms: [{ productId: fp.id, lines: [{ productId: 'nope', qty: 1 }] }] })).http, 400);
  // 有库存时不能直接改成本价
  await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: fp.id, qty: 1, price: 9 }] });
  assert.equal((await call(admin, 'PUT', `/api/products/${fp.id}/bom`, { applyCost: true, lines: [{ productId: m1.id, qty: 1 }] })).http, 400);
  // 看不到价格的账号拿不到档案外物料单价
  await ok(admin, 'PUT', `/api/products/${fp.id}/bom`, { lines: [{ productId: m1.id, qty: 2 }, { name: '胶水', qty: 1, price: 3 }] });
  const ro = await newUser('bomro', 'r_prod');  // 有 BOM 权限、看不到价格
  const seen = (await data(ro)).products.find(x => x.id === fp.id);
  assert.equal(seen.bom[1].price, undefined); assert.equal(seen.cost, undefined);
});

test('生产入库按 BOM 领料：扣原料，成品成本按原料累加，作废原路退回', async () => {
  const fp = await newProduct('SCF1'), m1 = await newProduct('SCM1'), m2 = await newProduct('SCM2');
  await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: m1.id, qty: 100, price: 2 }, { productId: m2.id, qty: 10, price: 5 }] });
  await ok(admin, 'PUT', `/api/products/${fp.id}/bom`, { lines: [{ productId: m1.id, qty: 3 }, { productId: m2.id, qty: 0.5 }, { name: '包装盒', qty: 1, price: 1 }] });
  // 原料不足 / 不是整数
  assert.match((await call(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '生产入库', bom: true, items: [{ productId: fp.id, qty: 30 }] })).error, /原料不足/);
  assert.match((await call(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '生产入库', bom: true, items: [{ productId: fp.id, qty: 3 }] })).error, /整数/);
  const nb = await newProduct('SCF2');
  assert.match((await call(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '生产入库', bom: true, items: [{ productId: nb.id, qty: 1 }] })).error, /没有设置 BOM/);
  // 生产 4 个：扣 m1 12、m2 2；成本 = (12×2 + 2×5 + 4×1) / 4 = 9.5
  const o = await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '生产入库', bom: true, items: [{ productId: fp.id, qty: 4, price: 999 }] });
  assert.equal(o.bom, true);
  let F = await prod(fp.id), A = await prod(m1.id), B = await prod(m2.id);
  assert.equal(F.stock, 4); assert.equal(F.cost, 9.5); assert.equal(A.stock, 88); assert.equal(B.stock, 8);
  const d = await doc(o.id); assert.equal(d.items[0].price, 9.5); assert.equal(d.items[0].mats.length, 2);
  // 作废：成品扣回，原料退回
  await ok(admin, 'POST', `/api/stockdocs/${o.id}/void`, { reason: '测试' });
  F = await prod(fp.id); A = await prod(m1.id); B = await prod(m2.id);
  assert.equal(F.stock, 0); assert.equal(A.stock, 100); assert.equal(B.stock, 10); assert.equal(A.cost, 2);
  // 不勾选按 BOM：照常按填的单价入库，不扣原料
  await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '生产入库', items: [{ productId: fp.id, qty: 2, price: 8 }] });
  assert.equal((await prod(m1.id)).stock, 100); assert.equal((await prod(fp.id)).cost, 8);
  // 开启入库审核：审核通过时才领料
  await setApprove(true, false);
  const pend = await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '生产入库', bom: true, items: [{ productId: fp.id, qty: 2 }] });
  assert.equal(pend.status, '待审核'); assert.equal((await prod(m1.id)).stock, 100);
  await ok(admin, 'POST', `/api/stockdocs/${pend.id}/approve`, {});
  assert.equal((await prod(m1.id)).stock, 94); assert.equal((await prod(m2.id)).stock, 9);
  await setApprove(false, false);
});

test('BOM 自动组装 / 拆卸：成对生成出入库单，成本连续分摊', async () => {
  const fp = await newProduct('ASF1'), m1 = await newProduct('ASM1', { cost: 2 }), m2 = await newProduct('ASM2', { cost: 5 });
  await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: m1.id, qty: 20, price: 2 }, { productId: m2.id, qty: 10, price: 5 }] });
  await ok(admin, 'PUT', `/api/products/${fp.id}/bom`, { lines: [{ productId: m1.id, qty: 2 }, { productId: m2.id, qty: 1 }, { name: '包装盒', qty: 1, price: 1 }] });
  assert.match((await call(admin, 'POST', '/api/bom/assemble', { productId: fp.id, qty: 11 })).error, /物料不足/);
  assert.match((await call(admin, 'POST', '/api/bom/assemble', { productId: fp.id, qty: 0 })).error, /正整数/);
  assert.match((await call(admin, 'POST', '/api/bom/disassemble', { productId: fp.id, qty: 1 })).error, /成品不足/);
  // 组装 4 个：领 m1 8、m2 4，再加 4 个包装盒；成本 = 8×2 + 4×5 + 4×1 = 40，单位成本 10
  const a = await ok(admin, 'POST', '/api/bom/assemble', { productId: fp.id, qty: 4 });
  assert.equal(a.out.type, '组装出库'); assert.equal(a.in.type, '组装入库'); assert.equal(a.unitCost, 10);
  let F = await prod(fp.id), A = await prod(m1.id), B = await prod(m2.id);
  assert.equal(F.stock, 4); assert.equal(F.cost, 10); assert.equal(A.stock, 12); assert.equal(B.stock, 6);
  const aOut = await doc(a.out.id), aIn = await doc(a.in.id);
  assert.equal(aOut.items.length, 2); assert.equal(aIn.items[0].qty, 4); assert.equal(aOut.bomGroup, aIn.bomGroup);
  // 拆卸 1 个：成品 -1，物料 +2 / +1；10 元成本按 BOM 金额 4:5 分摊
  const d = await ok(admin, 'POST', '/api/bom/disassemble', { productId: fp.id, qty: 1 });
  assert.equal(d.out.type, '拆卸出库'); assert.equal(d.in.type, '拆卸入库');
  F = await prod(fp.id); A = await prod(m1.id); B = await prod(m2.id);
  assert.equal(F.stock, 3); assert.equal(A.stock, 14); assert.equal(B.stock, 7);
  const dIn = await doc(d.in.id);
  assert.equal(dIn.items.length, 2);
  assert.ok(Math.abs(dIn.items[0].price - 2.2222) < 0.001, '物料 1 分到 4/9 的成本');
  const sumIn = dIn.items.reduce((s, i) => s + i.price * i.qty, 0);
  assert.ok(Math.abs(sumIn - 10) < 0.01, '拆回的物料成本合计等于成品出库成本');
  const nb = await newProduct('ASF2');
  assert.match((await call(admin, 'POST', '/api/bom/assemble', { productId: nb.id, qty: 1 })).error, /没有设置 BOM/);
});

test('「生产 / BOM」模块关掉后不下发 BOM；能编辑商品的内置角色自动有 BOM 权限', async () => {
  const fp = (await data()).products.find(p => p.bom && p.bom.length);
  assert.ok(fp, '前面的测试设置过 BOM');
  await ok(admin, 'PUT', '/api/settings', { modules: ['inventory', 'products'] });
  assert.equal((await data()).products.find(p => p.id === fp.id).bom, undefined);
  await ok(admin, 'PUT', '/api/settings', { modules: ['inventory', 'products', 'bom'] });
  assert.ok((await data()).products.find(p => p.id === fp.id).bom.length);
  const roles = (await ok(admin, 'GET', '/api/roles')).list;
  assert.ok(roles.find(r => r.id === 'r_prod').perms.includes('bom'));
  assert.ok(!roles.find(r => r.id === 'r_wh').perms.includes('bom'));
  await ok(admin, 'PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'hr', 'reports'] });
});

test('FIFO 成本：按最早入库成本结转，切换口径和成本修正重建成本层', async () => {
  const p = await newProduct('FIFO1');
  await ok(admin, 'PUT', '/api/settings', { costMethod: 'fifo' });
  await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: p.id, qty: 10, price: 2 }] });
  await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: p.id, qty: 10, price: 5 }] });
  let x = await prod(p.id);
  assert.equal(x.stock, 20); assert.equal(x.cost, 3.5);
  // 出 12：先出 10 个 2 元，再出 2 个 5 元，成本 30，单价 2.5；剩余 8 个 5 元
  const o = await ok(admin, 'POST', '/api/stockdocs', { dir: 'out', type: '领料出库', items: [{ productId: p.id, qty: 12 }] });
  x = await prod(p.id);
  assert.equal(x.stock, 8); assert.equal(x.cost, 5); assert.equal(o.items[0].price, 2.5);
  // 作废出库单：按 2.5 退回一层，库存价值 70 / 20 = 3.5
  await ok(admin, 'POST', `/api/stockdocs/${o.id}/void`, { reason: '测试' });
  x = await prod(p.id); assert.equal(x.stock, 20); assert.equal(x.cost, 3.5);
  // 切回移动加权：按当前平均成本出库，不重算历史
  await ok(admin, 'PUT', '/api/settings', { costMethod: 'avg' });
  const o2 = await ok(admin, 'POST', '/api/stockdocs', { dir: 'out', type: '领料出库', items: [{ productId: p.id, qty: 1 }] });
  assert.equal(o2.items[0].price, 3.5);
  // 再切回 FIFO：现有 19 个按 3.5 重建期初成本层
  await ok(admin, 'PUT', '/api/settings', { costMethod: 'fifo' });
  const o3 = await ok(admin, 'POST', '/api/stockdocs', { dir: 'out', type: '领料出库', items: [{ productId: p.id, qty: 2 }] });
  assert.equal(o3.items[0].price, 3.5);
  x = await prod(p.id); assert.equal(x.stock, 17); assert.equal(x.cost, 3.5);
  // 管理员修正成本：成本层按新成本重建，之后出库按 6 元结转
  await ok(admin, 'PUT', `/api/products/${p.id}/cost`, { cost: 6, reason: '测试修正' });
  const o4 = await ok(admin, 'POST', '/api/stockdocs', { dir: 'out', type: '领料出库', items: [{ productId: p.id, qty: 1 }] });
  assert.equal(o4.items[0].price, 6);
  assert.equal((await prod(p.id)).stock, 16);
  await ok(admin, 'PUT', '/api/settings', { costMethod: 'avg' });
});

test('在线更新：只检查并下载，SHA 校验失败拒绝，非管理员不能操作', async () => {
  const r = await ok(admin, 'GET', '/api/update/check');
  assert.equal(r.ok, true); assert.equal(r.hasUpdate, true); assert.equal(r.latest, '99.0.0');
  assert.equal(r.platform, 'win32'); assert.equal(r.package.kind, 'exe'); assert.equal(r.canDownload, true);
  const ro = await newUser('updread', 'r_read');
  assert.equal((await call(ro, 'GET', '/api/update/check')).http, 403);
  badPkg = true;
  const bad = await call(admin, 'POST', '/api/update/download', { version: '99.0.0' });
  assert.equal(bad.http, 400); assert.match(bad.error, /SHA-256/);
  badPkg = false;
  const d = await ok(admin, 'POST', '/api/update/download', { version: '99.0.0' });
  assert.equal(d.ok, true); assert.equal(d.sha256, FAKE_SHA); assert.equal(d.kind, 'exe');
  assert.ok(fs.existsSync(d.path)); assert.equal(fs.readFileSync(d.path).toString(), FAKE_PKG.toString());
  const d2 = await ok(admin, 'POST', '/api/update/download', { version: '99.0.0' });
  assert.equal(d2.path, d.path);
});

test('分批发货/入库与审核、改单、多行同商品及打印模板接口与页面回归', async () => {
  const p = await newProduct('PART_SYNC1');
  await ok(admin, 'POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: p.id, qty: 30, price: 5 }] });
  const c = await ok(admin, 'POST', '/api/customers', { name: '分批同步客户' });
  const todayStr = new Date().toISOString().slice(0, 10);

  // 1) 开启出库审核：待审核不计入已执行，但计入待审数量且阻断超发；审核通过后转入已执行
  await setApprove(false, true);
  try {
    const so = await ok(admin, 'POST', '/api/orders/sales', { partyId: c.id, date: todayStr, items: [{ productId: p.id, qty: 10, price: 12 }] });
    await ok(admin, 'POST', `/api/orders/sales/${so.id}/ship`, { items: [{ line: 0, productId: p.id, unit: '个', qty: 4 }] });
    let d = await data(), order = d.sales.find(o => o.id === so.id);
    assert.equal(order.status, '待发货');
    assert.equal(order.items[0].fulfilledQty, 0);
    assert.equal(order.items[0].pendingQty, 4);
    assert.equal((await call(admin, 'POST', `/api/orders/sales/${so.id}/ship`, { items: [{ line: 0, productId: p.id, unit: '个', qty: 7 }] })).http, 400, '待审数量计入已占用');
    const pendingDoc = d.stockDocs.find(x => x.srcOrderId === so.id && x.status === '待审核');
    assert.ok(pendingDoc);

    // 再发 3 并驳回，待审清零
    await ok(admin, 'POST', `/api/orders/sales/${so.id}/ship`, { items: [{ line: 0, productId: p.id, unit: '个', qty: 3 }] });
    d = await data();
    const doc2 = d.stockDocs.find(x => x.srcOrderId === so.id && x.id !== pendingDoc.id);
    assert.equal(d.sales.find(o => o.id === so.id).items[0].pendingQty, 7);
    await ok(admin, 'POST', `/api/stockdocs/${doc2.id}/reject`, { reason: '测试驳回' });
    await ok(admin, 'POST', `/api/stockdocs/${pendingDoc.id}/approve`, {});
    d = await data(); order = d.sales.find(o => o.id === so.id);
    assert.equal(order.items[0].fulfilledQty, 4);
    assert.equal(order.items[0].pendingQty, undefined);

    // 2) 编辑已部分发货订单（改备注/单价）不能清零 fulfilledQty
    const updated = await ok(admin, 'PUT', `/api/orders/sales/${so.id}`, {
      partyId: c.id, date: todayStr, remark: '改备注不断同步',
      items: [{ productId: p.id, unit: '个', qty: 10, price: 13 }]
    });
    assert.equal(updated.items[0].fulfilledQty, 4, '改单响应保留已执行数量');
    d = await data();
    assert.equal(d.sales.find(o => o.id === so.id).items[0].fulfilledQty, 4, '持久化保留已执行数量');
  } finally {
    await setApprove(false, false);
  }

  // 3) 同一商品多行订单按行顺序分配 fulfilledQty，不重复累加
  const multiSo = await ok(admin, 'POST', '/api/orders/sales', {
    partyId: c.id, date: todayStr,
    items: [{ productId: p.id, qty: 3, price: 10 }, { productId: p.id, qty: 2, price: 0 }]
  });
  assert.equal((await call(admin, 'POST', `/api/orders/sales/${multiSo.id}/ship`, { items: [{ line: 0, productId: p.id, unit: '个', qty: 4 }] })).http, 400, '指定行不能挪用另一行剩余量');
  await ok(admin, 'POST', `/api/orders/sales/${multiSo.id}/ship`, { items: [{ line: 0, productId: p.id, unit: '个', qty: 3 }, { line: 1, productId: p.id, unit: '个', qty: 1 }] });
  const multiSaved = (await data()).sales.find(o => o.id === multiSo.id);
  assert.equal(multiSaved.items[0].fulfilledQty, 3);
  assert.equal(multiSaved.items[1].fulfilledQty, 1);

  // 4) 打印模板全列保存（含医疗列与跨单据导入导出结构）
  const tplPayload = {
    title: '送货单', header: '电话：123', footer: '谢谢惠顾', signs: '制单,签收', fontSize: 13, paper: 'half', font: 'hei',
    upper: false, printer: true, meta: { no: true, date: true, party: true },
    cols: [{ k: 'idx', label: '行', on: true }, { k: 'name', label: '品名', on: true }, { k: 'regNo', label: '注册证号', on: true }, { k: 'expiry', label: '有效期', on: true }]
  };
  const savedTpl = await ok(admin, 'PUT', '/api/settings/print', { kind: 'sales', create: true, name: '医疗送货版', tpl: tplPayload });
  assert.equal(savedTpl.sales.title, '送货单');
  assert.ok(savedTpl.sales.cols.some(c => c.k === 'regNo' && c.on));
  assert.ok(savedTpl.sales.cols.some(c => c.k === 'expiry' && c.on));

  // 5) 前端页面结构与口径回归检查
  const html = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');
  assert.match(html, /NON_OP_EXP\s*=\s*new Set\(\['采购付款',\s*'供应商预付款',\s*'销售退款'\]\)/);
  assert.match(html, /id="oMoney"/);
  assert.match(html, /prefs\.orderMoney !== false/);
  assert.match(html, /id="tMoney"/);
  assert.match(html, /id="tpCopyFrom"/);
  assert.match(html, /id="tpExport"/);
  assert.match(html, /id="tpImport"/);
});
