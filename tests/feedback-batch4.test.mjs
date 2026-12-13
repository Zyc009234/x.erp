import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const NODE = process.execPath;
const PORT = 18944;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-fb4-'));
const baseUrl = `http://127.0.0.1:${PORT}`;
let srv = null;
let token = '';

function startServer(port, dataDir) {
  const proc = spawn(NODE, [path.join(ROOT, 'src', 'server.js'), '--port', String(port), '--data', dataDir], {
    env: { ...process.env, TZ: 'Asia/Shanghai' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  proc.stdout.on('data', d => { logs += d.toString(); });
  proc.stderr.on('data', d => { logs += d.toString(); });
  return {
    proc,
    async waitReady() {
      for (let i = 0; i < 80; i++) {
        try { const r = await fetch(`http://127.0.0.1:${port}/api/ping`); if (r.ok) return; } catch {}
        await new Promise(r => setTimeout(r, 150));
      }
      throw new Error('Server did not start: ' + logs);
    },
    stop() { try { proc.kill('SIGTERM'); } catch {} }
  };
}

async function req(method, url, body) {
  const r = await fetch(baseUrl + url, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: 'Bearer ' + token } : {})
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, json, text };
}

test.before(async () => {
  srv = startServer(PORT, tmpDir);
  await srv.waitReady();
  const login = await req('POST', '/api/login', { username: 'admin', password: 'admin123' });
  assert.equal(login.status, 200);
  token = login.json.token;
  const modsAll = ['inventory', 'products', 'bom', 'production', 'projects', 'dashboard', 'sales', 'purchase', 'engineering', 'repairs', 'parties', 'finance', 'hr', 'reports', 'shipping', 'agri'];
  assert.equal((await req('PUT', '/api/settings', { agriApproval: {farm:false,grain:false}, modules: modsAll })).status, 200);
});

test.after(() => {
  if (srv) srv.stop();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('#197 收款支持优惠/抹零并同步减少订单应收', async () => {
  const cRes = await req('POST', '/api/customers', { name: '抹零测试客户', contact: '马乐', phone: '13333331405' });
  assert.equal(cRes.status, 200, JSON.stringify(cRes.json));
  const cust = cRes.json;
  const pRes = await req('POST', '/api/products', { name: '测试抹零商品', unit: '个', cost: 50, price: 103.5, stock: 10 });
  assert.equal(pRes.status, 200, JSON.stringify(pRes.json));
  const prod = pRes.json;
  const so = await req('POST', '/api/orders/sales', {
    partyId: cust.id,
    customer: cust.id,
    customerId: cust.id,
    date: '2026-12-01',
    items: [{ productId: prod.id, qty: 1, price: 103.5 }]
  });
  assert.equal(so.status, 200, JSON.stringify(so.json));
  const pay = await req('POST', `/api/orders/sales/${so.json.id}/pay`, {
    amount: 100,
    discount: 3.5,
    date: '2026-12-01',
    note: '抹零'
  });
  assert.equal(pay.status, 200);
  assert.equal(pay.json.received, 100);
  assert.equal(pay.json.discount, 3.5);
});

test('#199 维修流程优化2：员工档案提成月度结算、配件改价/删除退库、0库存自动生采购单、保修备注、完工审核修改/删除', async () => {
  const emp = await req('POST', '/api/employees', {
    name: '陈师傅', position: '维修技师', salary: 5000, commissionPct: 10, status: '在职', joinDate: '2026-01-01'
  });
  assert.equal(emp.status, 200);
  const p0 = await req('POST', '/api/products', {
    name: '零库存电容', unit: '个', cost: 15, price: 30, stock: 0
  });
  assert.equal(p0.status, 200);

  // 0 库存领料 + autoPurchaseOnLack 自动生成待审采购单
  const rp = await req('POST', '/api/repairs', {
    deviceName: '打印机A1',
    technician: '陈师傅',
    date: '2026-12-01',
    autoPurchaseOnLack: true, autoSupplierId: (await req("POST", "/api/suppliers", {name:"维修补货商"})).json.id,
    parts: [{ productId: p0.json.id, qty: 2, price: 30 }],
    serviceItems: [{ name: '主板维修', amount: 100, warranty: '保修一年', note: '换电容' }]
  });
  assert.equal(rp.status, 200);
  assert.ok(rp.json.autoPurchaseNo, '应自动生成补货采购单号');
  assert.equal(rp.json.totalAmount, 160);
  assert.equal(rp.json.serviceItems[0].warranty, '保修一年');

  // 公开分享页展示保修备注
  const pub = await req('GET', `/api/public/repair/${rp.json.shareToken}`);
  assert.equal(pub.status, 200);
  assert.ok(pub.text.includes('保修一年'));

  // 领料后修改配件单价
  const updP = await req('PUT', `/api/repairs/${rp.json.id}`, {
    updatePartPrice: { index: 0, price: 25 }
  });
  assert.equal(updP.status, 200);
  assert.equal(updP.json.partsTotal, 50);
  assert.equal(updP.json.totalAmount, 150);

  // 领料后删除配件并退回库存
  const delP = await req('PUT', `/api/repairs/${rp.json.id}`, { removePartIndex: 0 });
  assert.equal(delP.status, 200);
  assert.equal(delP.json.parts.length, 0);
  assert.equal(delP.json.totalAmount, 100);

  // 完工后月度工资表自动核算维修提成（100 * 10% = 10）
  const done = await req('PUT', `/api/repairs/${rp.json.id}`, { status: '已完工' });
  assert.equal(done.status, 200);

  const pr = await req('POST', '/api/payrolls/generate', { month: '2026-12' });
  assert.equal(pr.status, 200);
  const item = pr.json.items.find(i => i.empName === '陈师傅');
  assert.ok(item);
  assert.equal(item.commission, 10);
  assert.equal(item.netPay, 5010);

  // 完工后未传 approvedEdit 拦截修改
  const blk = await req('PUT', `/api/repairs/${rp.json.id}`, { diagnosis: '未审核改' });
  assert.equal(blk.status, 409);

  // 审核解锁后允许修改并允许审核删除
  const okEdit = await req('PUT', `/api/repairs/${rp.json.id}`, { approvedEdit: true, approveReason: '复核调整', diagnosis: '已审核修改' });
  assert.equal(okEdit.status, 200);
  const okDel = await req('DELETE', `/api/repairs/${rp.json.id}`, { reason: '测试单审核删除' });
  assert.equal(okDel.status, 200);
});

test('#196 请假审批流、粮食未结算修改与干重预估、地块批量改色/项目、农事汇总面积与临工工资同步', async () => {
  // 请假与审批
  const lv = await req('POST', '/api/leaves', { type: '事假', startDate: '2026-12-02', endDate: '2026-12-03', days: 2, reason: '家事' });
  assert.equal(lv.status, 200);
  assert.equal(lv.json.status, '待审批');
  const lvOk = await req('POST', `/api/leaves/${lv.json.id}/approve`, { note: '同意' });
  assert.equal(lvOk.status, 200);
  assert.equal(lvOk.json.status, '已批准');

  // 粮食过磅单预估干重 + 未结算修改
  const boot = await req('GET', '/api/data');
  const prod = boot.json.data.products.find(p => !p.serial);
  const gd = await req('POST', '/api/graindocs', {
    dir: 'in', date: '2026-12-01', farmerName: '老王', productId: prod.id,
    grossWeight: 2000, tareWeight: 1000, moisture: 20, stdMoisture: 14, impurity: 1, unitPrice: 2.5
  });
  assert.equal(gd.status, 200);
  assert.ok(gd.json.estDryWeight > 0);
  const gdUpd = await req('PUT', `/api/graindocs/${gd.json.id}`, { unitPrice: 2.8, note: '调整单价' });
  assert.equal(gdUpd.status, 200);
  assert.equal(gdUpd.json.unitPrice, 2.8);

  // 地块颜色/项目 + 批量改色 + 农事汇总面积 + 临工同步工资
  const p1 = await req('POST', '/api/field-plots', { name: '东1块', areaMu: 12.5, crop: '水稻', project: '26水稻', color: '#22c55e' });
  const p2 = await req('POST', '/api/field-plots', { name: '东2块', areaMu: 7.5, crop: '水稻', project: '26水稻', color: '#22c55e' });
  assert.equal(p1.status, 200);
  const batch = await req('POST', '/api/field-plots/batch', { ids: [p1.json.id, p2.json.id], color: '#f59e0b', project: '26香菜' });
  assert.equal(batch.status, 200);
  assert.equal(batch.json.count, 2);

  const emp = await req('POST', '/api/employees', { name: '李班长', position: '临工', status: '临工', dailyWage: 200, joinDate: '2026-01-01' });
  const fl = await req('POST', '/api/farm-logs', {
    plotIds: [p1.json.id, p2.json.id], date: '2026-12-02', task: '除草施肥', project: '26香菜',
    laborCount: 3, laborHours: 1, laborRate: 150, laborEmpId: emp.json.id, syncPayroll: true
  });
  assert.equal(fl.status, 200);
  assert.equal(fl.json.areaMu, 20);
  assert.equal(fl.json.laborCost, 450);
  assert.ok(fl.json.attendanceId, '应自动同步写入考勤记录');
});
