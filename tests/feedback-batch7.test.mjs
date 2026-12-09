import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const NODE = process.execPath;
const PORT = 18957;
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-fb7-'));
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

async function req(method, url, body, tk = token) {
  const r = await fetch(baseUrl + url, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(tk ? { Authorization: 'Bearer ' + tk } : {})
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {})
  });
  const text = await r.text();
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: r.status, json, text };
}

test.before(async () => {
  srv = startServer(PORT, tmpDir);
  await srv.waitReady();
  const login = await req('POST', '/api/login', { username: 'admin', password: 'admin123' }, '');
  assert.equal(login.status, 200);
  token = login.json.token;
  const modsAll = ['inventory', 'products', 'bom', 'production', 'projects', 'dashboard', 'sales', 'purchase', 'engineering', 'repairs', 'parties', 'finance', 'hr', 'reports', 'shipping', 'agri'];
  assert.equal((await req('PUT', '/api/settings', { modules: modsAll })).status, 200);
  assert.equal((await req('PUT', '/api/agri-approval', { farm: false, grain: false })).status, 200);
});

test.after(() => {
  if (srv) srv.stop();
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('#232 打印模板支持自定义上下左右页边距（mm）持久化保存', async () => {
  const save = await req('PUT', '/api/settings/print', {
    kind: 'sales',
    tpl: { title: '销售单', fontSize: 12, paper: 'a4', marginTop: 12.5, marginRight: 15, marginBottom: 10, marginLeft: 15 }
  });
  assert.equal(save.status, 200, JSON.stringify(save.json));
  const d = (await req('GET', '/api/data')).json.settings;
  const tpl = d.printTpl?.sales || d.printTplList?.sales?.[0]?.tpl;
  assert.equal(tpl.marginTop, 12.5);
  assert.equal(tpl.marginLeft, 15);
  assert.equal(tpl.marginBottom, 10);
  assert.equal(tpl.marginRight, 15);
});

test('#233 销售订单与工程结算单支持已收定金并自动记财务收款，#231/#225 合同预览含表格与定金变量', async () => {
  const db = (await req('GET', '/api/data')).json.data;
  const cust = db.customers[0], prod = db.products[0];

  // 1. 销售订单带已收定金
  const so = await req('POST', '/api/orders/sales', {
    partyId: cust.id, date: '2026-12-08', deposit: 300,
    items: [{ productId: prod.id, qty: 5, price: 200 }]
  });
  assert.equal(so.status, 200, JSON.stringify(so.json));
  assert.equal(so.json.deposit, 300);
  assert.equal(so.json.received, 300);

  // 定金超过订单总额应拦截
  const badSo = await req('POST', '/api/orders/sales', {
    partyId: cust.id, date: '2026-12-08', deposit: 2000,
    items: [{ productId: prod.id, qty: 1, price: 200 }]
  });
  assert.equal(badSo.status, 400);

  // 合同预览默认含表格和已收定金
  const prev = await req('POST', `/api/orders/sales/${so.json.id}/contract-preview`, {});
  assert.equal(prev.status, 200);
  assert.match(prev.json.content, /\| 序号 \| 商品名称 \|/);
  assert.match(prev.json.content, /已收定金：300\.00/);

  // 2. 工程结算单带已收定金
  const eg = await req('POST', '/api/engjobs', {
    name: '装修工程定金测试', customerId: cust.id, date: '2026-12-08', deposit: 500,
    items: [], labors: [{ name: '安装人工', days: 2, rate: 500, amount: 1000 }], miscs: []
  });
  assert.equal(eg.status, 200, JSON.stringify(eg.json));
  assert.equal(eg.json.deposit, 500);
  assert.equal(eg.json.paid, 500);

  const fin = (await req('GET', '/api/data')).json.data.finance;
  assert.ok(fin.some(f => f.ref === so.json.no && f.category === '销售定金' && f.amount === 300));
  assert.ok(fin.some(f => f.ref === eg.json.no && f.category === '工程定金' && f.amount === 500));
});

test('#222 密保问题设置与忘记密码自助找回流程', async () => {
  // 创建测试用户
  const roles = (await req('GET', '/api/roles')).json;
  const uRes = await req('POST', '/api/users', { username: 'forgot_u1', name: '找回测试', password: 'oldpassword1', roleId: roles[0].id });
  assert.equal(uRes.status, 200);

  // 用新账号登录并设置密保
  const lg1 = await req('POST', '/api/login', { username: 'forgot_u1', password: 'oldpassword1' }, '');
  assert.equal(lg1.status, 200);
  const setQ = await req('PUT', '/api/me/security-question', { password: 'oldpassword1', question: '我的家乡城市？', answer: 'Chengdu' }, lg1.json.token);
  assert.equal(setQ.status, 200);

  // 未登录获取密保问题
  const getQ = await req('GET', '/api/password-reset/question?username=forgot_u1', undefined, '');
  assert.equal(getQ.status, 200);
  assert.equal(getQ.json.hasQuestion, true);
  assert.equal(getQ.json.question, '我的家乡城市？');

  // 错误答案被拒
  const badAns = await req('POST', '/api/password-reset/verify', { username: 'forgot_u1', answer: 'wrong', newPassword: 'newpassword9' }, '');
  assert.equal(badAns.status, 401);

  // 正确答案（不区分大小写）成功重置
  const okReset = await req('POST', '/api/password-reset/verify', { username: 'forgot_u1', answer: 'chengdu', newPassword: 'newpassword9' }, '');
  assert.equal(okReset.status, 200);

  // 新密码登录成功
  const lg2 = await req('POST', '/api/login', { username: 'forgot_u1', password: 'newpassword9' }, '');
  assert.equal(lg2.status, 200);
});

test('#223-#226/#229-#230 农业粮食：自动入库车辆、自动生成运输单、混合出库免填主客户、运费结算方核算', async () => {
  const gProd = (await req('POST', '/api/products', { sku: 'GR-FB7', name: '测试稻谷', unit: 'kg', price: 2.6, cost: 2.1, category: '粮食' })).json;

  // 1. 粮食入库：新车牌自动入库车辆档案 + 自动生成运输单
  const gIn = await req('POST', '/api/graindocs', {
    dir: 'in', grainType: 'dry', categories: ['烘干'], productId: gProd.id, farmerName: '陈农户',
    plateNo: '川A66778', driverName: '赵师傅', driverPhone: '13900112233',
    grossWeight: 55000, tareWeight: 15000, moisture: 14, stdMoisture: 14, impurity: 0,
    unitPrice: 2.1, freightPayer: '公司垫付', autoTransport: true, autoSaveVehicle: true
  });
  assert.equal(gIn.status, 200, JSON.stringify(gIn.json));
  assert.ok(gIn.json.transportNo, 'should auto-create transport doc');

  const d1 = (await req('GET', '/api/data')).json.data;
  assert.ok(d1.grainVehicles.some(v => v.plateNo === '川A66778'), 'should auto-save new vehicle');
  const autoTr = d1.grainTransports.find(t => t.docId === gIn.json.id);
  assert.ok(autoTr);
  assert.equal(autoTr.grossWeight, 55000);
  assert.equal(autoTr.tareWeight, 15000);
  assert.equal(autoTr.weight, 40000);
  assert.equal(autoTr.freightPayer, '公司垫付');

  // 2. 混合出库：不填顶部 farmerName，仅填 splits，自动生成运输单（客户自付）
  const gOut = await req('POST', '/api/graindocs', {
    dir: 'out', grainType: 'dry', productId: gProd.id, farmerName: '', stationName: '眉山粮库',
    saleMode: 'mixed', plateNo: '川A66778', driverName: '赵师傅',
    grossWeight: 35000, tareWeight: 15000, moisture: 14, stdMoisture: 14, impurity: 0,
    unitPrice: 2.5, freightPayer: '客户自付', autoTransport: true,
    splits: [
      { customerName: '客户A', grossWeight: 25000, tareWeight: 15000, selfWeight: 10000 },
      { customerName: '客户B', grossWeight: 25000, tareWeight: 15000, selfWeight: 10000 }
    ]
  });
  assert.equal(gOut.status, 200, JSON.stringify(gOut.json));
  assert.equal(gOut.json.farmerName, '客户A');
  assert.ok(gOut.json.transportId);

  // 编辑并审核该运输单（按吨 50 元/吨 × 20 吨 = 1000 元，客户自付）
  const trUpd = await req('PUT', `/api/grain-transports/${gOut.json.transportId}`, { feeMode: '按吨', unitFee: 50 });
  assert.equal(trUpd.status, 200);
  assert.equal(trUpd.json.totalFee, 1000);
  assert.equal((await req('POST', `/api/grain-transports/${gOut.json.transportId}/approve`, {})).status, 200);

  // 客户自付下生成确认单：运费计入结算总额（20000*2.5 + 1000 = 51000）
  const conf = await req('POST', '/api/grain-confirmations', {
    confirmType: 'station', outDocId: gOut.json.id, stationWeight: 20000, stationPrice: 2.5
  });
  assert.equal(conf.status, 200, JSON.stringify(conf.json));
  assert.equal(conf.json.totalAmount, 51000);
});
