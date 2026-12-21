import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(root, 'src', 'server.js');
const HTML = fs.readFileSync(path.join(root, 'src', 'index.html'), 'utf8');

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-codex59-'));
  const port = 38800 + Math.floor(Math.random() * 500);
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
  const req = async (method, p, body, token, extraHeaders = {}) => {
    const h = { 'Content-Type': 'application/json', ...extraHeaders };
    if (token) h.Authorization = 'Bearer ' + token;
    const res = await fetch(base + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, headers: res.headers, json, text };
  };
  return { req };
}

test('Codex B04/B07/L02/#113/#114/#115: 前端脚本语法、poBatchOf 全局可用、变体 cats()、工具栏与农事编辑按钮', () => {
  const s = HTML.lastIndexOf('<script>');
  const e = HTML.lastIndexOf('</script>');
  new vm.Script(HTML.slice(s + 8, e));
  assert.match(HTML, /const poBatchOf = o =>/);
  assert.match(HTML, /n:\s*'category'.*opts:\s*\(\)\s*=>\s*cats\(\)/);
  assert.match(HTML, /engjobs:\['engJobs'\],repair:\['repairOrders'\],repairs:\['repairOrders'\]/);
  assert.match(HTML, /data-fl-edit=/);
  assert.match(HTML, /id="rpStatsBtn"/);
  assert.match(HTML, /id="rpSnScan"/);
});

test('Codex B01/B02/B03/H01/M01: 共享仓跨店来源单拦截、取消共享禁审、盘点无 books 防冲回', async t => {
  const { req } = await startServer(t);
  const adminTok = (await req('POST', '/api/login', { username: 'admin', password: 'admin123' })).json.token;
  const initMods = (await req('GET', '/api/data', undefined, adminTok)).json.settings?.modules || [];
  await req('PUT', '/api/settings', { modules: [...new Set([...initMods, 'sales', 'purchase', 'parties'])], docApprove: { out: true, in: false } }, adminTok);

  const wA = (await req('POST', '/api/warehouses', { name: 'A店', kind: 'store' }, adminTok)).json;
  const wB = (await req('POST', '/api/warehouses', { name: 'B店', kind: 'store' }, adminTok)).json;
  const wSh = (await req('POST', '/api/warehouses', { name: '共享总仓', kind: 'warehouse', shared: true }, adminTok)).json;

  const perms = ['inv.view', 'inv.in', 'inv.out', 'inv.approve', 'inv.void', 'inv.check', 'inv.checkpost', 'inv.print', 'prod.view', 'sales', 'parties.all'];
  const roleId = (await req('POST', '/api/roles', { name: '店员全权', perms }, adminTok)).json.id;
  const uA = (await req('POST', '/api/users', { username: 'ua1', password: 'Password123!', name: 'A员', roleId }, adminTok)).json;
  const uB = (await req('POST', '/api/users', { username: 'ub1', password: 'Password123!', name: 'B员', roleId }, adminTok)).json;
  await req('PUT', '/api/settings/store-scopes', { roles: {}, users: { [uA.id]: [wA.id], [uB.id]: [wB.id] } }, adminTok);

  const tokA = (await req('POST', '/api/login', { username: 'ua1', password: 'Password123!' })).json.token;
  const tokB = (await req('POST', '/api/login', { username: 'ub1', password: 'Password123!' })).json.token;

  const cust = (await req('POST', '/api/customers', { name: '客户甲' }, adminTok)).json;
  const prod = (await req('POST', '/api/products', { sku: 'S59-1', name: '共享测试件', unit: '个', cost: 10, price: 20 }, adminTok)).json;
  await req('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', wh: wSh.id, items: [{ productId: prod.id, qty: 100, price: 10 }] }, adminTok);

  // B01: A 店建销售单，B 店试图经共享仓出库关联 A 店销售单 -> 403
  const soARes = await req('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-20', storeId: wA.id, items: [{ productId: prod.id, unit: '个', qty: 2, price: 20 }] }, tokA);
  assert.equal(soARes.status, 200, soARes.text);
  const soA = soARes.json;
  const crossShip = await req('POST', '/api/stockdocs', { dir: 'out', type: '销售出库', wh: wSh.id, srcOrderId: soA.id, srcOrderKind: 'sales', items: [{ productId: prod.id, qty: 1 }] }, tokB);
  assert.equal(crossShip.status, 403);

  // B03: A 店开共享仓盘点单并录实盘 100；管理员出库 10（库存剩 90）；A 店不传 books 直接审核 -> 409 防冲回
  await req('PUT', '/api/settings', { docApprove: { out: false, in: false } }, adminTok);
  const chk = (await req('POST', '/api/checkdocs', { wh: wSh.id, productIds: [prod.id] }, tokA)).json;
  await req('PUT', `/api/checkdocs/${chk.id}`, { lines: [{ productId: prod.id, counted: 100 }] }, tokA);
  await req('POST', '/api/stockdocs', { dir: 'out', type: '其他出库', wh: wSh.id, items: [{ productId: prod.id, qty: 10 }] }, adminTok);
  const postStale = await req('POST', `/api/checkdocs/${chk.id}/post`, {}, tokA);
  assert.equal(postStale.status, 409);

  // B02: B 店建共享仓待审出库单，管理员关闭共享后 B 店无法审核 -> 403
  await req('PUT', '/api/settings', { docApprove: { out: true, in: false } }, adminTok);
  const pendB = (await req('POST', '/api/stockdocs', { dir: 'out', type: '其他出库', wh: wSh.id, items: [{ productId: prod.id, qty: 5 }] }, tokB)).json;
  assert.equal(pendB.status, '待审核');
  await req('PUT', `/api/warehouses/${wSh.id}`, { name: '共享总仓', kind: 'warehouse', shared: false }, adminTok);
  const appAfterRevoke = await req('POST', `/api/stockdocs/${pendB.id}/approve`, { pass: true }, tokB);
  assert.equal(appAfterRevoke.status, 403);
});

test('Codex B05/B08/B10/H04/H05/H09/#108/#109/#112/#114/#115 综合回归验证', async t => {
  const { req } = await startServer(t);
  const tok = (await req('POST', '/api/login', { username: 'admin', password: 'admin123' })).json.token;
  const initMods = (await req('GET', '/api/data', undefined, tok)).json.settings?.modules || [];
  await req('PUT', '/api/settings', { modules: [...new Set([...initMods, 'sales', 'purchase', 'parties', 'finance', 'repairs', 'agri'])] }, tok);

  const sup = (await req('POST', '/api/suppliers', { name: '综合供应商' }, tok)).json;
  const cust = (await req('POST', '/api/customers', { name: '综合客户', phone: '13900002222' }, tok)).json;
  const prod = (await req('POST', '/api/products', { sku: 'C59-P1', name: '测试机', unit: '台', cost: 100, price: 200, serial: true }, tok)).json;

  // B05 + H04 + H05: 显式传 landedCost:0 时行运费仍生效，且同商品多行无 lineId 拦截，全行未来交期不误报逾期
  const po = (await req('POST', '/api/orders/purchase', {
    supplierId: sup.id, partyId: sup.id, date: '2026-12-01', expectedDate: '2026-12-05',
    landedCost: 0, landedMethod: 'amount', discount: 20,
    items: [
      { productId: prod.id, unit: '台', qty: 20, price: 100, shipMode: '空运', etaDate: '2027-03-01', freight: 400 },
      { productId: prod.id, unit: '台', qty: 80, price: 100, shipMode: '船运', etaDate: '2027-04-01', freight: 160 },
    ],
  }, tok)).json;
  assert.equal(po.landedCost, 560);
  assert.equal(po.landedMethod, 'line');
  const board = (await req('GET', '/api/orders/purchase/arrival-tracker', undefined, tok)).json;
  assert.equal(board.rows.find(r => r.id === po.id).overdue, false);
  await req('POST', `/api/orders/purchase/${po.id}/approve`, {}, tok);
  const badRecv = await req('POST', `/api/orders/purchase/${po.id}/receive`, { items: [{ productId: prod.id, qty: 1 }] }, tok);
  assert.equal(badRecv.status, 400);

  // B10: 带图采购单导出金额与正式 orderTotal 一致（含整单优惠 -20 与运杂费 +560）
  const poExp = await req('GET', `/api/orders/purchase/${po.id}/export-with-images?format=xls`, undefined, tok);
  assert.equal(poExp.status, 200);
  assert.ok(poExp.text.includes('整单优惠：-¥20.00'));
  assert.ok(poExp.text.includes('运杂费：¥560.00'));
  assert.ok(poExp.text.includes('合计金额：¥10540.00'));

  // H09 + B08 + #109 B06: 无 inv.export / 无维修权限 / 无售价权限严格隔离
  const limRole = (await req('POST', '/api/roles', { name: '纯入库员', perms: ['inv.in', 'prod.view', 'prod.edit'] }, tok)).json.id;
  await req('POST', '/api/users', { username: 'limuser', password: 'Password123!', name: '受限员', roleId: limRole }, tok);
  const limTok = (await req('POST', '/api/login', { username: 'limuser', password: 'Password123!' })).json.token;
  assert.equal((await req('GET', '/api/products/export-with-images?format=xls', undefined, limTok)).status, 403);

  // #115: 开启序列号必填后无序列号建维修单被拒；有序列号成功；统计报表可用；纯入库员追溯看不到维修记录
  await req('PUT', '/api/settings', { repairRequireSn: true }, tok);
  assert.equal((await req('POST', '/api/repairs', { customerId: cust.id, customerName: cust.name, deviceName: '测试机', faultDesc: '不开机' }, tok)).status, 400);
  const rp = (await req('POST', '/api/repairs', { customerId: cust.id, customerName: cust.name, phone: '13900002222', deviceName: '测试机', serialNo: 'SN-FULL-9999', faultDesc: '不开机' }, tok)).json;
  assert.ok(rp.id);
  const stats = (await req('GET', '/api/repairs/stats', undefined, tok)).json;
  assert.equal(stats.totalCount, 1);
  const limTrace = (await req('GET', '/api/serials/trace?q=SN-FULL-9999', undefined, limTok)).json;
  assert.equal(limTrace.repairs.length, 0);
  // H07: 短前缀不自动推荐客户
  const fuzzyTrace = (await req('GET', '/api/serials/trace?q=SN-FULL', undefined, tok)).json;
  assert.equal(fuzzyTrace.suggestedCustomer, null);

  // #108 B03: 订单 A 已开 80/100，A+B 合开 120 -> A 分摊 20、B 分摊 100
  const s1 = (await req('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-20', items: [{ productId: prod.id, unit: '台', qty: 1, price: 100 }] }, tok)).json;
  const s2 = (await req('POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-20', items: [{ productId: prod.id, unit: '台', qty: 1, price: 100 }] }, tok)).json;
  await req('POST', '/api/invoices', { dir: 'out', status: '已开具', invNo: 'INV-A1', partyId: cust.id, amount: 80, taxRate: 13, orderLinks: [{ orderKind: 'sales', orderId: s1.id }] }, tok);
  const inv2 = (await req('POST', '/api/invoices', { dir: 'out', status: '已开具', invNo: 'INV-AB2', partyId: cust.id, amount: 120, taxRate: 13, orderLinks: [{ orderKind: 'sales', orderId: s1.id }, { orderKind: 'sales', orderId: s2.id }] }, tok)).json;
  assert.equal(inv2.orderLinks.find(l => l.orderId === s1.id).allocatedAmount, 20);
  assert.equal(inv2.orderLinks.find(l => l.orderId === s2.id).allocatedAmount, 100);

  // #112: 销售单发货后建退货单并生成退货运输单关联原销售单
  await req('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', items: [{ productId: prod.id, qty: 1, price: 100, serials: ['SN-RET-001'] }] }, tok);
  assert.equal((await req('POST', `/api/orders/sales/${s1.id}/ship`, { serials: { 0: ['SN-RET-001'] } }, tok)).status, 200);
  const srRes = await req('POST', '/api/orders/salesReturn', { partyId: cust.id, srcId: s1.id, date: '2026-12-20', items: [{ productId: prod.id, unit: '台', qty: 1, price: 100 }] }, tok);
  assert.equal(srRes.status, 200, srRes.text);
  const sr = srRes.json;
  const rdRes = await req('POST', '/api/deliveries/return-from-order', { returnId: sr.id, driver: '张师傅', plateNo: '川B12345', freightFee: 30 }, tok);
  assert.equal(rdRes.status, 200, rdRes.text);
  const rd = rdRes.json;
  assert.equal(rd.kind, 'return');
  assert.equal(rd.srcReturnId, sr.id);
  assert.equal(rd.orderId, s1.id);

  // #114: 农事草稿暂存后支持二次编辑并更换地块
  const pl = (await req('POST', '/api/field-plots', { name: '东一号田', area: 12 }, tok)).json;
  const fl = (await req('POST', '/api/farm-logs', { task: '育苗草稿', date: '2026-12-20', draft: true }, tok)).json;
  assert.equal(fl.status, '草稿');
  const flEdit = (await req('PUT', `/api/farm-logs/${fl.id}`, { task: '育苗已补充', plotId: pl.id, note: '补录农资', draft: true }, tok)).json;
  assert.equal(flEdit.task, '育苗已补充');
  assert.equal(flEdit.plotId, pl.id);
});
