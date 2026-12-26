import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const indexHtml = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');
const portalJs = fs.readFileSync(path.join(ROOT, 'src/portal.js'), 'utf8');
const xerpIss = fs.readFileSync(path.join(ROOT, 'windows/xerp.iss'), 'utf8');
const barcodeGenJava = fs.readFileSync(path.join(ROOT, 'android-scanner/src/com/xerp/scanner/BarcodeGenHelper.java'), 'utf8');

function startServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-todo-2208-'));
  const port = 29000 + Math.floor(Math.random() * 5000);
  const child = spawn(process.execPath, [path.join(ROOT, 'src/server.js'), '--port', String(port), '--data', dir], {
    env: { ...process.env, NODE_ENV: 'test' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('server start timeout')), 15000);
    const poll = async () => {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/api/ping`);
        if (r.ok) {
          clearTimeout(timer);
          resolve({
            base: `http://127.0.0.1:${port}`,
            stop: () => { child.kill('SIGTERM'); fs.rmSync(dir, { recursive: true, force: true }); },
          });
          return;
        }
      } catch {}
      setTimeout(poll, 120);
    };
    poll();
  });
}

async function api(base, token, method, p, body) {
  const r = await fetch(base + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, ok: r.ok, body: j };
}

function makeLabelVm() {
  const start = indexHtml.indexOf('const C128 =');
  const end = indexHtml.indexOf('function labelOpen()');
  const ctx = {
    db: { settings: { company: '测试商贸' } },
    esc: s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])),
    money: v => '¥' + Number(v || 0).toFixed(2),
    salesCurrency: () => 'CNY',
    TextEncoder, Uint8Array, Math, Number, String, Array,
  };
  vm.createContext(ctx);
  vm.runInContext(indexHtml.slice(start, end), ctx);
  return ctx;
}

test('#7 商品分类自动排序：同品牌/父分类下新增子分类紧邻同级，不被其他品牌隔开', () => {
  const s = indexHtml.indexOf('const catBase =');
  const e = indexHtml.indexOf('const catMatch =');
  const ctx = { db: { settings: { categories: ['KUKE', 'KUKE/主机', 'TZ', 'TZ/主机', 'KUKE/配件'] }, products: [] }, CATS: [] };
  vm.createContext(ctx);
  const { cats, catPaths } = vm.runInContext(indexHtml.slice(s, e) + '; ({ cats, catPaths })', ctx);
  assert.deepEqual([...cats()], ['KUKE', 'KUKE/主机', 'KUKE/配件', 'TZ', 'TZ/主机']);
  // 三级子分类也紧跟其二级父分类
  assert.deepEqual([...catPaths(['KUKE', 'KUKE/主机', 'TZ', 'KUKE/配件', 'KUKE/主机/主板'])], ['KUKE', 'KUKE/主机', 'KUKE/主机/主板', 'KUKE/配件', 'TZ']);
});

test('#9 + #14 + #15 热敏标签：二维码放大、可关名称只打型号（20×20mm）、打印标签优先认勾选', () => {
  const ctx = makeLabelVm();
  const p = { name: '非常长非常长的商品名称二十毫米打不下', spec: 'K-200', sku: 'A001', barcode: 'A001', price: 20, unit: '件' };
  const ly20 = ctx.computeLabelLayout(p, { tpl: 'l2020', mode: 'auto', dpi: 203, symbology: 'qr', name: false, spec: true, price: false }, null);
  assert.equal(ly20.fits, true, `20x20 model+QR+code fits: ${ly20.issues.join('; ')}`);
  assert.ok(ly20.barH >= 11, `20x20 QR barH=${ly20.barH} should be enlarged >= 11mm`);
  assert.ok(ly20.dotsPerModule >= 3, `20x20 QR dpm=${ly20.dotsPerModule} should be >= 3`);
  const html = ctx.labelHtml(p, { tpl: 'l2020', mode: 'auto', dpi: 203, symbology: 'qr', name: false, spec: true, price: false }, null);
  assert.doesNotMatch(html, /lb-name/, 'name hidden when name=false');
  assert.match(html, /lb-spec[^>]*font-weight:700/, 'model/spec shown bold centered');
  assert.match(html, /K-200/);
  assert.match(barcodeGenJava, /Math\.min\(innerW,\s*spare\)/, 'Android scanner enlarges QR similarly');
  assert.match(indexHtml, /selSet\.has\(p\.id\)/, '#15 labelOpen reads selected products');
});

test('#10 + #16 + #17 + #18 前端静态与 BOM 回归验证', () => {
  // #10 打印备注栏常驻
  assert.doesNotMatch(indexHtml, /k === 'note' \? d\.items\.every/, 'single-line note column not auto-hidden');
  assert.match(indexHtml, /const extraRemark = `<span class="pp-lbl">备注：<\/span>\$\{esc\(d\.remark \|\| ''\)\}`;/);
  // #16 往来对账导出与页面表格均含双日期列及规格型号列
  assert.match(indexHtml, /\['销售\/订单日期', '出\/入库日期', '单号', '关联单号', '类型', '商品编码', '商品', '规格型号', '单位'/);
  assert.match(indexHtml, /<th>商品<\/th><th>规格型号<\/th><th>单位<\/th>/);
  // #17 销售单登记发票传 orderId/orderKind/partyId（UX-03 统一走 invModal）
  assert.match(indexHtml, /ui\._invPrefill = \{ dir: 'out', orderId: o\.id, orderKind: kind, orderNo: o\.no, partyId: o\.customerId \|\| ''/);
  assert.match(indexHtml, /invModal\(\{\s*dir: pf\.dir \|\| 'out',[\s\S]{0,220}orderKind: pf\.orderKind \|\| '', orderId: pf\.orderId \|\| ''/);
  // #18 Windows BOM 修复
  assert.match(portalJs, /replace\(\/\^\\uFEFF\/, ''\)/);
  assert.match(xerpIss, /if not SaveStringsToUTF8FileWithoutBOM\(/);
  assert.equal('\uFEFFMyPass123\r\n'.replace(/^\uFEFF/, '').replace(/[\r\n]+$/, ''), 'MyPass123');
});

test('#8 + #11 + #12 + #13 服务端端到端 API 验证', async () => {
  const srv = await startServer();
  try {
    const login = await api(srv.base, '', 'POST', '/api/login', { username: 'admin', password: 'admin123' });
    assert.equal(login.ok, true);
    const tok = login.body.token;

    // #8 商品默认单位设置
    const setDu = await api(srv.base, tok, 'PUT', '/api/settings', { defaultUnit: 'PCS' });
    assert.equal(setDu.ok, true);
    const state1 = await api(srv.base, tok, 'GET', '/api/data');
    assert.equal(state1.body.settings.defaultUnit, 'PCS');

    // #11 入库单自动新建商品（继承默认单位 PCS）
    const whId = state1.body.data.warehouses[0].id;
    const inDoc = await api(srv.base, tok, 'POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', wh: whId, date: new Date().toISOString().slice(0, 10),
      items: [{ autoCreateProduct: true, productName: '自动建档螺丝M6', qty: 5, price: 2.5 }]
    });
    assert.equal(inDoc.ok, true, JSON.stringify(inDoc.body));
    const state2 = await api(srv.base, tok, 'GET', '/api/data');
    const createdP = state2.body.data.products.find(p => p.name === '自动建档螺丝M6');
    assert.ok(createdP, 'new product auto-created on stock-in');
    assert.equal(createdP.unit, 'PCS');
    assert.equal(createdP.stock, 5);

    // #13 Item 2: 打印模板 repair 保存不再报「单据类型不正确」
    const saveRepTpl = await api(srv.base, tok, 'PUT', '/api/settings/print', {
      kind: 'repair', tpl: { title: '维修工单模板', fontSize: 12, cols: [{ k: 'idx', on: true }, { k: 'name', on: true }] }
    });
    assert.equal(saveRepTpl.ok, true, JSON.stringify(saveRepTpl.body));

    // #13 Item 1: 基础资料常用信息字典 + 维修工单三表
    const saveDict = await api(srv.base, tok, 'PUT', '/api/settings', {
      basicDicts: { maintTypes: [{ name: '保内维修', code: 'M01', note: '免费' }], servicePrices: [{ category: '主板', name: '主板检测', price: 80, commission: 10, note: '标准检测' }] }
    });
    assert.equal(saveDict.ok, true);
    const rpCreate = await api(srv.base, tok, 'POST', '/api/repairs', { deviceName: '打印机X1', customerName: '陈总', date: new Date().toISOString().slice(0, 10) });
    assert.equal(rpCreate.ok, true, JSON.stringify(rpCreate.body));
    const rpUpd = await api(srv.base, tok, 'PUT', `/api/repairs/${rpCreate.body.id}`, {
      serviceItems: [{ name: '主板检测', amount: 80, cost: 20, technician: '老王' }],
      repairItems: [{ name: '打印机X1', fee: 120, cost: 30, technician: '老王', fault: '不通电', process: '换电容', warranty: '一年', handleMode: '现场修', tag: '加急' }]
    });
    assert.equal(rpUpd.ok, true, JSON.stringify(rpUpd.body));
    assert.equal(rpUpd.body.serviceTotal, 200);
    assert.equal(rpUpd.body.repairItems.length, 1);

    // #12 粮食：提前付款进入确认单/汇总结算单 + 汇总结算付款同步回写 grainDocs.paid + 批量掺混按车均扣
    const enableGrain = await api(srv.base, tok, 'PUT', '/api/settings', { modules: Object.keys(state1.body.meta.modules) });
    assert.equal(enableGrain.ok, true, JSON.stringify(enableGrain.body));
    const gp = await api(srv.base, tok, 'POST', '/api/products', { sku: 'GRAIN-CORN', name: '玉米', unit: 'kg', stock: 10000, cost: 2, price: 2.5 });
    assert.equal(gp.ok, true, JSON.stringify(gp.body));
    const cust = await api(srv.base, tok, 'POST', '/api/customers', { name: '中心粮站', contact: '李站长', phone: '13900001111' });
    assert.equal(cust.ok, true, JSON.stringify(cust.body));
    const today = new Date().toISOString().slice(0, 10);
    // 入库支持掺混对象B
    const gIn = await api(srv.base, tok, 'POST', '/api/graindocs', {
      dir: 'in', productId: gp.body.id, wh: whId, date: today, farmerName: '农户甲',
      grossWeight: 6000, tareWeight: 1000, unitPrice: 2, blendEnabled: true, blendTargetName: '掺混玉米B', blendTargetQty: 600
    });
    assert.equal(gIn.ok, true, JSON.stringify(gIn.body));
    assert.equal(gIn.body.blendEnabled, true);
    assert.equal(gIn.body.blendTargetName, '掺混玉米B');
    // 2车混合出库（含预付 1000 且 B 数量留空）
    const gOut1 = await api(srv.base, tok, 'POST', '/api/graindocs', {
      dir: 'out', saleMode: 'mixed', productId: gp.body.id, wh: whId, date: today, partyId: cust.body.id, stationId: cust.body.id,
      farmerName: '中心粮站', plateNo: '鲁A11111', grossWeight: 3000, tareWeight: 1000, unitPrice: 2.5, payNow: 1000, autoTransport: true,
      splits: [{ customerName: '中心粮站', customerId: cust.body.id, selfWeight: 2000 }, { customerName: '掺混玉米B', selfWeight: 0, deferredQty: true }]
    });
    const gOut2 = await api(srv.base, tok, 'POST', '/api/graindocs', {
      dir: 'out', saleMode: 'mixed', productId: gp.body.id, wh: whId, date: today, partyId: cust.body.id, stationId: cust.body.id,
      farmerName: '中心粮站', plateNo: '鲁A22222', grossWeight: 3000, tareWeight: 1000, unitPrice: 2.5, payNow: 500, autoTransport: true,
      splits: [{ customerName: '中心粮站', customerId: cust.body.id, selfWeight: 2000 }, { customerName: '掺混玉米B', selfWeight: 0, deferredQty: true }]
    });
    assert.equal(gOut1.ok, true, JSON.stringify(gOut1.body));
    assert.equal(gOut2.ok, true, JSON.stringify(gOut2.body));
    assert.equal(gOut1.body.splits.length, 2, 'mixed out keeps B split even with blank selfWeight');
    // 审核两张运输单
    const reviewer = await api(srv.base,tok,'POST','/api/users',{username:'review8',name:'复核',password:'review888',roleId:'admin'});
    assert.ok(reviewer.ok,JSON.stringify(reviewer.body));
    const review = (await api(srv.base,'','POST','/api/login',{username:'review8',password:'review888'})).body.token;
    for (const d of [gOut1.body,gOut2.body]) {
      assert.equal((await api(srv.base,tok,'POST','/api/grain-settlements',{docIds:[d.id]})).ok,false);
      const pass=await api(srv.base,review,'POST','/api/graindocs/'+d.id+'/approval',{version:d.version,action:'approve',idempotencyKey:crypto.randomUUID()});
      assert.ok(pass.ok,JSON.stringify(pass.body));
    }
    assert.equal((await api(srv.base, tok, 'POST', `/api/grain-transports/${gOut1.body.transportId}/approve`, {})).ok, true);
    assert.equal((await api(srv.base, tok, 'POST', `/api/grain-transports/${gOut2.body.transportId}/approve`, {})).ok, true);
    // 批量掺混确认：总扣 B 600kg -> 每车平均扣 300kg
    const batchC = await api(srv.base, tok, 'POST', '/api/grain-confirmations/batch-blend', {
      outDocIds: [gOut1.body.id, gOut2.body.id], confirmType: 'station', blendTotalQty: 600, blendTargetName: '掺混玉米B', stationPrice: 2.5
    });
    assert.equal(batchC.ok, true, JSON.stringify(batchC.body));
    assert.equal(batchC.body.perTruckDeduct, 300);
    assert.equal(batchC.body.items[0].prepaidAmount, 1000);
    assert.equal(batchC.body.items[0].remainingAmount, 4000);
    // 审核确认单 -> 生成汇总结算单 -> 审核 -> 收款，验证 grainDocs.paid 同步更新
    for (const c of batchC.body.items) assert.equal((await api(srv.base, tok, 'POST', `/api/grain-confirmations/${c.id}/approve`, {})).ok, true);
    const gs = await api(srv.base, tok, 'POST', '/api/grain-settlements', { confirmationIds: batchC.body.items.map(c => c.id) });
    assert.equal(gs.ok, true, JSON.stringify(gs.body));
    assert.equal(gs.body.prepaidAmount, 1500);
    assert.equal(gs.body.remainingAmount, 8500);
    assert.equal((await api(srv.base, tok, 'POST', `/api/grain-settlements/${gs.body.id}/approve`, {})).ok, true);
    assert.equal((await api(srv.base,tok,'POST','/api/grain-settlements',{docIds:[gOut1.body.id]})).ok,false);
    assert.equal((await api(srv.base,tok,'POST','/api/grain-settlements/'+gs.body.id+'/pay',{amount:10000})).ok,false);
    const partial=await api(srv.base,tok,'POST','/api/grain-settlements/'+gs.body.id+'/pay',{amount:500});
    assert.equal(partial.body.status,'部分结算');
    assert.equal(partial.body.remainingAmount,8000);
    const gsPay = await api(srv.base, tok, 'POST', `/api/grain-settlements/${gs.body.id}/pay`, {});
    assert.equal(gsPay.ok, true, JSON.stringify(gsPay.body));
    assert.equal(gsPay.body.paid, 8500);
    assert.equal(gsPay.body.remainingAmount, 0);
    const state3 = await api(srv.base, tok, 'GET', '/api/data');
    const gd1 = state3.body.data.grainDocs.find(d => d.id === gOut1.body.id);
    const gd2 = state3.body.data.grainDocs.find(d => d.id === gOut2.body.id);
    assert.equal(gd1.paid, 5000, 'gOut1 paid synced by remaining share 4000 plus 1000 prepaid');
    assert.equal(gd2.paid, 5000, 'gOut2 paid synced by remaining share 4500 plus 500 prepaid');
  } finally {
    srv.stop();
  }
});
