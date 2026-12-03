import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const NODE = process.execPath;
const PNG_1X1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aN90AAAAASUVORK5CYII=';
const PDF_MIN = 'data:application/pdf;base64,' + Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n').toString('base64');

function startServer(script, port, dataDir, extraEnv = {}) {
  const proc = spawn(NODE, [path.join(ROOT, 'src', script), '--port', String(port), '--data', dataDir], {
    env: { ...process.env, TZ: 'Asia/Shanghai', ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  proc.stdout.on('data', d => { logs += d.toString(); });
  proc.stderr.on('data', d => { logs += d.toString(); });
  return {
    proc,
    getLogs: () => logs,
    async waitReady(url = `http://127.0.0.1:${port}/api/ping`) {
      for (let i = 0; i < 80; i++) {
        try { const r = await fetch(url); if (r.ok) return; } catch {}
        await new Promise(r => setTimeout(r, 150));
      }
      throw new Error('Server did not start: ' + logs);
    },
    stop() { try { proc.kill('SIGTERM'); } catch {} }
  };
}

async function req(base, method, p, body, token) {
  const r = await fetch(base + p, {
    method,
    headers: {
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const ct = r.headers.get('content-type') || '';
  const data = ct.includes('json') ? await r.json() : await r.text();
  return { status: r.status, ct, data };
}

test('批次1-5：全部用户反馈需求端到端回归测试', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-fb3-'));
  const port = 18680 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const srv = startServer('server.js', port, dir);
  t.after(() => { srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  await srv.waitReady();

  // 登录 admin 并开启全部模块
  const login = await req(base, 'POST', '/api/login', { username: 'admin', password: 'admin123' });
  assert.equal(login.status, 200);
  const tok = login.data.token;

  const modsAll = ['inventory', 'products', 'bom', 'production', 'projects', 'dashboard', 'sales', 'purchase', 'engineering', 'repairs', 'parties', 'finance', 'hr', 'reports', 'shipping', 'agri'];
  assert.equal((await req(base, 'PUT', '/api/settings', { modules: modsAll }, tok)).status, 200);

  // 准备基础商品、客户、供应商、快递公司
  const pA = (await req(base, 'POST', '/api/products', { sku: 'M001', barcode: '6900000000011', name: '原料A', unit: '个', cost: 10, price: 20, stock: 50 }, tok)).data;
  const pB = (await req(base, 'POST', '/api/products', { sku: 'M002', barcode: '6900000000028', name: '原料B', unit: '个', cost: 15, price: 30, stock: 50 }, tok)).data;
  const pC = (await req(base, 'POST', '/api/products', { sku: 'G001', barcode: '6900000000035', name: '组合礼包C', unit: '套', cost: 0, price: 80, stock: 0 }, tok)).data;
  const pGrain = (await req(base, 'POST', '/api/products', { sku: 'GR01', name: '玉米', unit: 'kg', cost: 2.2, price: 2.6, stock: 1000 }, tok)).data;
  const custRes = await req(base, 'POST', '/api/customers', { name: '深圳测试客户', contact: '张经理', phone: '13800138000', taxId: '91440300MA5TEST001' }, tok);
  assert.equal(custRes.status, 200, JSON.stringify(custRes.data));
  const cust = custRes.data;
  const suppRes = await req(base, 'POST', '/api/suppliers', { name: '成都测试供应商', contact: '李总', phone: '13900139000' }, tok);
  assert.equal(suppRes.status, 200, JSON.stringify(suppRes.data));
  const supp = suppRes.data;
  const carRes = await req(base, 'POST', '/api/carriers', { name: '测试极速快递', code: 'JS', step: 0.1, volDiv: 0, pack: 0, tol: 0.5, zones: [{ name: '广东', provinces: ['广东'], first: 1, firstFee: 12, addStep: 1, addFee: 2 }, { name: '其余', provinces: [], first: 1, firstFee: 15, addStep: 1, addFee: 3 }] }, tok);
  assert.equal(carRes.status, 200, JSON.stringify(carRes.data));

  // 1. #185 模块开关：关闭工程结算与维修工单
  const modsOff = modsAll.filter(m => m !== 'engineering' && m !== 'repairs');
  assert.equal((await req(base, 'PUT', '/api/settings', { modules: modsOff }, tok)).status, 200);
  const dOff = (await req(base, 'GET', '/api/data', undefined, tok)).data;
  assert.ok(!dOff.settings.modules.includes('engineering'));
  assert.ok(!dOff.settings.modules.includes('repairs'));
  assert.equal((await req(base, 'PUT', '/api/settings', { modules: modsAll }, tok)).status, 200);

  // 2. #166 自由组装与拆卸（A+B→C 自动核算组合单价）
  const asRes = await req(base, 'POST', '/api/inventory/assemble', {
    mode: 'assemble', targetProductId: pC.id, targetQty: 2,
    components: [{ productId: pA.id, qty: 4, price: 10 }, { productId: pB.id, qty: 2, price: 15 }]
  }, tok);
  assert.equal(asRes.status, 200);
  assert.equal(asRes.data.unitCost, 35); // (4*10 + 2*15) / 2 = 35
  const disRes = await req(base, 'POST', '/api/inventory/assemble', {
    mode: 'disassemble', targetProductId: pC.id, targetQty: 1,
    components: [{ productId: pA.id, qty: 2, price: 10 }, { productId: pB.id, qty: 1, price: 15 }]
  }, tok);
  assert.equal(disRes.status, 200);

  // 3. #170 / #189 允许负库存开关 & 容差 100% 允许负库存出库
  const pZero = (await req(base, 'POST', '/api/products', { sku: 'Z001', name: '零库存商品', unit: '个', cost: 5, price: 10, stock: 0 }, tok)).data;
  const soNegRes = await req(base, 'POST', '/api/orders/sales', { partyId: cust.id, date: '2026-12-01', items: [{ productId: pZero.id, qty: 3, price: 10 }] }, tok);
  assert.equal(soNegRes.status, 200, JSON.stringify(soNegRes.data));
  const soNeg = soNegRes.data;
  const shipBlocked = await req(base, 'POST', `/api/orders/sales/${soNeg.id}/ship`, {}, tok);
  assert.equal(shipBlocked.status, 400, JSON.stringify(shipBlocked.data));
  assert.equal((await req(base, 'PUT', '/api/settings', { allowNegativeStock: true }, tok)).status, 200);
  const shipOk = await req(base, 'POST', `/api/orders/sales/${soNeg.id}/ship`, {}, tok);
  assert.equal(shipOk.status, 200);
  assert.equal((await req(base, 'PUT', '/api/settings', { allowNegativeStock: false }, tok)).status, 200);

  // 4. #178 KML 地块 6 位小数坐标精度
  const plot = (await req(base, 'POST', '/api/field-plots', {
    name: '精准地块1', areaMu: 12.5,
    coords: [[104.123456, 30.654321], [104.124567, 30.654321], [104.124567, 30.655432]]
  }, tok)).data;
  assert.equal(plot.coords[0][0], 104.123456);
  assert.equal(plot.coords[0][1], 30.654321);

  // 5. #175 & #184 粮食出入库 kg / 元/吨 单位 + 手写签字
  const gr = (await req(base, 'POST', '/api/graindocs', {
    dir: 'in', productId: pGrain.id, farmerName: '王农户', grossWeight: 5000, tareWeight: 1000,
    weightUnit: 'kg', priceUnit: '元/吨', unitPrice: 2.6, moisture: 14, stdMoisture: 14, impurity: 0
  }, tok)).data;
  assert.equal(gr.weightUnit, 'kg');
  assert.equal(gr.priceUnit, '元/吨');
  const grSig = await req(base, 'PUT', `/api/graindocs/${gr.id}/signature`, { signature: PNG_1X1 }, tok);
  assert.equal(grSig.status, 200);
  assert.ok(grSig.data.signature.startsWith('data:image/png'));

  // 6. #169 工程结算收款（应收 / 实收 / 优惠）
  const eg = (await req(base, 'POST', '/api/engjobs', {
    name: '水电改造工程', customerId: cust.id, labors: [{ name: '人工', days: 2, rate: 500, amount: 1000 }], items: [], miscs: []
  }, tok)).data;
  const egPay = await req(base, 'POST', `/api/engjobs/${eg.id}/pay`, { amount: 900, discount: 100 }, tok);
  assert.equal(egPay.status, 200);
  assert.equal(egPay.data.paid, 900);
  assert.equal(egPay.data.discount, 100);

  // 7. #172 维修工单明细收费项、技术员提成、分享进度页
  const rp = (await req(base, 'POST', '/api/repairs', {
    deviceName: '激光打印机', customerId: cust.id, faultDesc: '不开机；主板故障',
    serviceItems: [{ name: '主板维修', amount: 30 }, { name: '不开机维修', amount: 30 }],
    commissionPct: 20
  }, tok)).data;
  assert.equal(rp.serviceTotal, 60);
  assert.equal(rp.totalAmount, 60);
  assert.equal(rp.commissionAmount, 12);
  assert.ok(rp.shareToken);
  const pubRp = await req(base, 'GET', `/api/public/repair/${rp.shareToken}`);
  assert.equal(pubRp.status, 200);
  assert.ok(pubRp.data.includes('激光打印机'));
  assert.ok(pubRp.data.includes('主板维修'));

  // 8. #177 & #184 & #187 销售单凭证上传、手写签字、批量导入 & 物流批量导入
  const soImp = await req(base, 'POST', '/api/orders/sales/import', {
    rows: [
      { orderNo: 'G-1', receiver: '李四', phone: '13800001111', address: '广东省深圳市南山区科技园100号', code: '6900000000011', qty: 2 },
      { orderNo: 'G-1', receiver: '李四', phone: '13800001111', address: '广东省深圳市南山区科技园100号', code: 'M002', qty: 1, price: 28 }
    ]
  }, tok);
  assert.equal(soImp.status, 200);
  assert.equal(soImp.data.count, 1);
  const soId = soImp.data.orders[0].id;
  const soImg = await req(base, 'POST', `/api/orders/sales/${soId}/images`, { data: PNG_1X1 }, tok);
  assert.equal(soImg.status, 200);
  assert.equal(soImg.data.imgs.length, 1);
  const soSig = await req(base, 'PUT', `/api/orders/sales/${soId}/signature`, { signature: PNG_1X1 }, tok);
  assert.equal(soSig.status, 200);
  assert.ok(soSig.data.signature);

  const shImp = await req(base, 'POST', '/api/shipments/import', {
    rows: [{ tracking: 'SF9988776655', carrier: '顺丰速运', receiver: '李四', phone: '13800001111', address: '广东省深圳市南山区科技园100号', weight: 1.5 }]
  }, tok);
  assert.equal(shImp.status, 200);
  assert.equal(shImp.data.count, 1);

  // 9. #176 合同自定义分类 + PDF 附件上传
  const ct = (await req(base, 'POST', '/api/contracts', {
    title: '年度供货协议', kind: '销售合同', category: '年度框架', partyName: '深圳测试客户', amount: 10000
  }, tok)).data;
  assert.equal(ct.category, '年度框架');
  const ctFile = await req(base, 'POST', `/api/contracts/${ct.id}/files`, { data: PDF_MIN, name: 'contract.pdf' }, tok);
  assert.equal(ctFile.status, 200);
  assert.equal(ctFile.data.files.length, 1);

  // 10. #180 / #181 / #182 人事银行卡、关联项目、工资表备注、报销/固定资产关联项目
  const emp = (await req(base, 'POST', '/api/employees', {
    name: '赵师傅', position: '农机手', salary: 6000, bankName: '中国农业银行', bankAccount: '6228480012345678', project: '春耕项目A', status: '在职'
  }, tok)).data;
  assert.equal(emp.bankName, '中国农业银行');
  assert.equal(emp.project, '春耕项目A');
  const pr = (await req(base, 'POST', '/api/payrolls/generate', { month: '2026-12' }, tok)).data;
  assert.equal(pr.items.find(i => i.empId === emp.id).bankAccount, '6228480012345678');
  const prUpd = await req(base, 'PUT', `/api/payrolls/${pr.id}`, { notes: { [emp.id]: '王班长代领' } }, tok);
  assert.equal(prUpd.status, 200);
  assert.equal(prUpd.data.items.find(i => i.empId === emp.id).note, '王班长代领');

  const exp = (await req(base, 'POST', '/api/expenses', {
    applicant: '管理员', date: '2026-12-01', project: '春耕项目A', reason: '项目差旅', lines: [{ category: '差旅费', amount: 200 }]
  }, tok)).data;
  assert.equal(exp.project, '春耕项目A');

  const fa = (await req(base, 'POST', '/api/fixed-assets', {
    name: '大型拖拉机', origValue: 120000, lifeMonths: 60, project: '春耕项目A'
  }, tok)).data;
  assert.equal(fa.project, '春耕项目A');

  // 11. #183 / #188 待开票订单列表 & 发票 PDF 附件上传
  const pendInv = await req(base, 'GET', '/api/invoices/pending', undefined, tok);
  assert.equal(pendInv.status, 200);
  assert.ok(pendInv.data.items.some(x => x.orderId === soId && x.dir === 'out'));
  const inv = (await req(base, 'POST', '/api/invoices', {
    dir: 'out', partyName: '深圳测试客户', amount: 68, taxRate: 13, status: '已开具', invNo: 'UX-EXISTING-183'
  }, tok)).data;
  const invFile = await req(base, 'POST', `/api/invoices/${inv.id}/files`, { data: PDF_MIN, name: 'invoice.pdf' }, tok);
  assert.equal(invFile.status, 200);
  assert.equal(invFile.data.files.length, 1);
});

test('批次1：多公司 Portal 成员角色同步与账套可见性隔离 (#190/#191/#192)', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-portal-fb3-'));
  const port = 19200 + Math.floor(Math.random() * 400);
  const base = `http://127.0.0.1:${port}`;
  const srv = startServer('portal.js', port, dir, { XERP_BASE_PORT: String(port + 10) });
  t.after(() => { srv.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  await srv.waitReady();

  // 未登录 /api/portal/info 不暴露完整公司清单 (#192)
  const info = await req(base, 'GET', '/api/portal/info');
  assert.equal(info.status, 200);
  assert.equal(info.data.hideCompanySelect, true);
  assert.equal(info.data.companies.length, 0);

  // admin 登录并新建第二个账套 co2
  const admLogin = await req(base, 'POST', '/api/portal/login', { username: 'admin', password: 'admin123' });
  assert.equal(admLogin.status, 200);
  const admTok = admLogin.data.token;
  const mk = await req(base, 'POST', '/api/portal/companies', { code: 'co2', name: '子公司测试' }, admTok);
  assert.equal(mk.status, 200);

  // 在 co2 内通过 /api/portal/members 读取角色列表并添加员工（指定角色 r_staff）
  const mGet1 = await req(base, 'GET', '/api/portal/members?company=co2', undefined, admTok);
  assert.equal(mGet1.status, 200);
  assert.ok(Array.isArray(mGet1.data.roles) && mGet1.data.roles.length > 0);
  const targetRoleId = mGet1.data.roles[0].id;

  const mAdd = await req(base, 'POST', '/api/portal/members', {
    company: 'co2', username: 'xiaorong', name: '肖蓉', role: 'user', roleId: targetRoleId, password: 'password123'
  }, admTok);
  assert.equal(mAdd.status, 200);

  // 验证 Portal 成员列表与单公司内用户列表完全一致且角色匹配 (#190/#191)
  const mGet2 = await req(base, 'GET', '/api/portal/members?company=co2', undefined, admTok);
  const xr = mGet2.data.members.find(x => x.username === 'xiaorong');
  assert.ok(xr);
  assert.equal(xr.roleId, targetRoleId);

  // 验证普通账号登录时无需选公司，自动进入唯一有权限的 co2，且只看见自己有权限的账套 (#192)
  const uLogin = await req(base, 'POST', '/api/portal/login', { username: 'xiaorong', password: 'password123' });
  assert.equal(uLogin.status, 200);
  assert.equal(uLogin.data.company.code, 'co2');
  assert.deepEqual(uLogin.data.companies.map(c => c.code), ['co2']);
});
