import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');
const labelTabJava = fs.readFileSync(path.join(ROOT, 'android-scanner/src/com/xerp/scanner/LabelTab.java'), 'utf8');
const barcodeHelperJava = fs.readFileSync(path.join(ROOT, 'android-scanner/src/com/xerp/scanner/BarcodeGenHelper.java'), 'utf8');
const mainActivityJava = fs.readFileSync(path.join(ROOT, 'android/src/com/xerp/client/MainActivity.java'), 'utf8');

function extract(startMarker, endMarker) {
  const a = html.indexOf(startMarker);
  const b = html.indexOf(endMarker, a);
  assert.ok(a >= 0 && b > a, `slice not found: ${startMarker} -> ${endMarker}`);
  return html.slice(a, b);
}

function makeLabelVm() {
  const ctx = {
    db: { settings: { company: '示例商贸有限公司' } },
    esc: s => String(s ?? ''),
    money: n => '¥' + Number(n || 0).toFixed(2),
    salesCurrency: () => 'CNY',
  };
  vm.createContext(ctx);
  vm.runInContext(extract('const C128 =', 'function labelOpen()'), ctx);
  return ctx;
}

test('第 1 项: 网页与扫码端支持 40×20mm 热敏标签且 @page 指定实际纸张尺寸', () => {
  const ctx = makeLabelVm();
  assert.deepEqual([...vm.runInContext('LABELS.l4020', ctx)], ['40×20 毫米（热敏标签）', 40, 20]);
  const css = vm.runInContext("labelStyle('l4020')", ctx);
  assert.match(css, /width:40mm;height:20mm/);
  assert.match(css, /box-sizing:border-box/);
  assert.match(css, /page-break-after:always/);

  assert.ok(labelTabJava.includes('"l4020"'), 'LabelTab should include l4020');
  assert.ok(labelTabJava.includes('40×20 毫米（热敏标签）'));
  assert.ok(barcodeHelperJava.includes('"l4020"'), 'BarcodeGenHelper should map l4020');
  assert.ok(barcodeHelperJava.includes('return new int[]{40, 20, 0};'));
  assert.ok(barcodeHelperJava.includes('@page{size:'), 'BarcodeGenHelper must set @page size');
});

test('第 2 项: 自动适配模板可缩放适配、超载明确提示不悄悄隐藏，扫码端预览与打印共用布局参数且 MainActivity 设 PrintAttributes', () => {
  const ctx = makeLabelVm();
  const fit4020 = vm.runInContext(`computeLabelLayout(
    { name: '矿泉水', spec: '500ml', unit: '瓶', price: 2.5, barcode: '6901234567892', sku: 'P001' },
    { tpl: 'l4020', mode: 'auto', dpi: 203, symbology: 'auto', company: false, spec: false, price: true }
  )`, ctx);
  assert.equal(fit4020.fits, true, '40x20 auto-fit with name+price+EAN13 should fit: ' + fit4020.issues.join(';'));
  assert.ok(fit4020.barH >= 5.2);
  assert.equal(fit4020.enc.format, 'EAN-13');
  assert.equal(fit4020.dotsPerModule, 2);

  const overflow2020 = vm.runInContext(`computeLabelLayout(
    { name: '超长商品名测试款高端礼盒装', spec: '1000g×12盒大包装', unit: '箱', price: 199.0, barcode: '6901234567892', sku: 'P002' },
    { tpl: 'l2020', mode: 'auto', dpi: 203, symbology: 'auto', company: true, spec: true, price: true, showDate: true, printDate: '2026-12-10', showOp: true, operatorName: '管理员' }
  )`, ctx);
  assert.equal(overflow2020.fits, false);
  assert.ok(overflow2020.issues.some(x => x.includes('内容超出')), 'must report overflow explicitly');
  const outHtml = vm.runInContext(`labelHtml(
    { name: '超长商品名测试款', spec: '规格A', unit: '箱', price: 99, barcode: '6901234567892', sku: 'P002' },
    { tpl: 'l2020', mode: 'auto', dpi: 203, symbology: 'auto', company: true, spec: true, price: true }
  )`, ctx);
  assert.ok(outHtml.includes('lb-co') && outHtml.includes('lb-spec') && outHtml.includes('lb-price'), 'must never silently hide selected fields');

  assert.ok(labelTabJava.includes('BarcodeGenHelper.computeLayout('));
  assert.ok(labelTabJava.includes('autoFit'));
  assert.ok(mainActivityJava.includes('buildPrintAttributes(html)'));
  assert.ok(mainActivityJava.includes('PrintAttributes.MediaSize'));
  assert.ok(mainActivityJava.includes('PrintAttributes.Margins.NO_MARGINS'));
});

test('第 3 项: 打印盒模型 box-sizing、DPI 整数点宽度、EAN-13/Code128 码制与静区、扫码端预览打印格式一致', () => {
  const ctx = makeLabelVm();
  const printLabelsFn = extract('function printLabels(', '/* ---------- Excel 导入商品');
  assert.ok(printLabelsFn.includes('box-sizing:border-box'), 'printLabels HTML must include box-sizing:border-box');

  const ean = vm.runInContext("encodeBarcode('6901234567892', 'auto')", ctx);
  assert.equal(ean.format, 'EAN-13');
  assert.equal(ean.qLeft, 11);
  assert.equal(ean.qRight, 7);
  assert.equal(ean.totalModules, 113);

  const badCheck = vm.runInContext("encodeBarcode('6901234567890', 'auto')", ctx);
  assert.equal(badCheck.format, 'CODE-128');
  assert.equal(badCheck.qLeft, 10);
  assert.equal(badCheck.qRight, 10);

  const svg = vm.runInContext("barcodeSvg('6901234567892', 40, { maxWidthMm: 36, dpi: 203, symbology: 'auto' })", ctx);
  assert.match(svg, /shape-rendering="crispEdges"/);
  assert.match(svg, /viewBox="0 0 113 40"/);
  assert.match(svg, /width:28\.28mm;margin:0 auto/);

  const dense = vm.runInContext(`computeLabelLayout(
    { name: '长码商品', unit: '个', price: 10, barcode: 'LONG-SKU-20261210-9999', sku: 'LONG-SKU-20261210-9999' },
    { tpl: 'l4030', mode: 'auto', dpi: 203, symbology: 'auto', company: false, spec: false, price: false }
  )`, ctx);
  assert.equal(dense.dotsPerModule, 0);
  assert.ok(dense.issues.some(x => x.includes('条码超宽')));

  assert.ok(labelTabJava.includes('BarcodeGenHelper.renderBarcodeBitmap(code, ly.format,'));
  assert.ok(barcodeHelperJava.includes('public static BarcodeFormat selectFormat('));
  assert.ok(barcodeHelperJava.includes('if (ly.format == BarcodeFormat.EAN_13) return ean13Svg('));
  assert.ok(barcodeHelperJava.includes('return qrSvg(text, ly);'));
});

test('第 4 项: 粮食单据归集客户/供应商台账（收购、销售、粮站、混售分摊）、不按姓名猜测、历史单显式补关联且余额对齐粮食结算台账', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-grain-party-'));
  const port = 19500 + Math.floor(Math.random() * 200);
  const child = spawn(process.execPath, [path.join(ROOT, 'src/server.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, XERP_NO_DEMO: '1' },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  const req = async (m, p, body, tok) => {
    const r = await fetch(base + p, {
      method: m,
      headers: { 'Content-Type': 'application/json', ...(tok ? { Authorization: 'Bearer ' + tok } : {}) },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return { status: r.status, json: await r.json().catch(() => null) };
  };
  try {
    for (let i = 0; i < 40; i++) {
      try { const r = await fetch(base + '/api/ping'); if (r.ok) break; } catch {}
      await new Promise(r => setTimeout(r, 100));
    }
    const tok = (await req('POST', '/api/login', { username: 'admin', password: 'admin123' })).json.token;
    await req('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'agri'], agriApproval: { grain: false, farm: false } }, tok);
    const prod = (await req('POST', '/api/products', { sku: 'GR1', name: '水稻', unit: 'kg', cost: 2, price: 3, stock: 50000 }, tok)).json;
    const sup = (await req('POST', '/api/suppliers', { name: '张三合作社', contact: '张三', phone: '13800000001' }, tok)).json;
    const custA = (await req('POST', '/api/customers', { name: '李四粮贸', contact: '李四', phone: '13800000002' }, tok)).json;
    const custB = (await req('POST', '/api/customers', { name: '王五粮行', contact: '王五', phone: '13800000003' }, tok)).json;
    const stationC = (await req('POST', '/api/customers', { name: '城南中心粮站', contact: '赵站长', phone: '13800000004' }, tok)).json;

    // 1. 收购单（关联供应商）
    const gIn = await req('POST', '/api/graindocs', {
      dir: 'in', productId: prod.id, partyType: 'supplier', partyId: sup.id, farmerName: sup.name,
      grossWeight: 12000, tareWeight: 2000, moisture: 14, stdMoisture: 14, impurity: 0, unitPrice: 2.5, payNow: 5000
    }, tok);
    assert.equal(gIn.status, 200);
    assert.equal(gIn.json.partyType, 'supplier');
    assert.equal(gIn.json.partyId, sup.id);

    // 2. 单客户售粮出库（关联客户 A）
    const gOut1 = await req('POST', '/api/graindocs', {
      dir: 'out', productId: prod.id, partyType: 'customer', partyId: custA.id, farmerName: custA.name,
      grossWeight: 7000, tareWeight: 2000, moisture: 14, stdMoisture: 14, impurity: 0, unitPrice: 3.0, payNow: 3000
    }, tok);
    assert.equal(gOut1.status, 200);
    assert.equal(gOut1.json.partyId, custA.id);

    // 3. 混合出库（粮站 C + splits 客户 A 与客户 B）
    const gMix = await req('POST', '/api/graindocs', {
      dir: 'out', saleMode: 'mixed', productId: prod.id, stationId: stationC.id, stationName: stationC.name,
      grossWeight: 12000, tareWeight: 2000, moisture: 14, stdMoisture: 14, impurity: 0, unitPrice: 3.0, payNow: 0,
      splits: [
        { customerId: custA.id, customerName: custA.name, selfWeight: 6000 },
        { customerId: custB.id, customerName: custB.name, selfWeight: 4000 },
      ]
    }, tok);
    assert.equal(gMix.status, 200);
    assert.equal(gMix.json.stationId, stationC.id);
    assert.equal(gMix.json.splits.length, 2);

    // 4. 历史未关联出库单（手填同名李四粮贸，但不传 partyId，且已部分付款）
    const gHist = await req('POST', '/api/graindocs', {
      dir: 'out', productId: prod.id, farmerName: custA.name,
      grossWeight: 4000, tareWeight: 2000, moisture: 14, stdMoisture: 14, impurity: 0, unitPrice: 3.0, payNow: 1000
    }, tok);
    assert.equal(gHist.status, 200);
    assert.equal(gHist.json.partyId, '');

    // 用前端真实归集逻辑评估归集前（严禁按姓名猜）
    const snap1 = (await req('GET', '/api/data', undefined, tok)).json.data;
    const ctx = {
      db: snap1,
      ORD: {
        sales: { db: 'sales', party: 'customers', partyKey: 'customerId', paidKey: 'received' },
        purchase: { db: 'purchases', party: 'suppliers', partyKey: 'supplierId', paidKey: 'paid' },
        salesReturn: { db: 'salesReturns', party: 'customers', partyKey: 'customerId', paidKey: 'refunded' },
        purchaseReturn: { db: 'purchaseReturns', party: 'suppliers', partyKey: 'supplierId', paidKey: 'refunded' },
      },
      byId: (arr, id) => (arr || []).find(x => x.id === id),
      sum: (arr, fn) => (arr || []).reduce((a, x) => a + (+fn(x) || 0), 0),
      uniq: arr => [...new Set((arr || []).filter(Boolean))],
      orderTotal: o => +o.total || 0,
      unpaidOf: () => 0,
      retUnpaid: () => 0,
      ppAllocs: () => [],
      ppApplied: () => 0,
      ppRemaining: () => 0,
    };
    vm.createContext(ctx);
    vm.runInContext(extract('const unappliedParty =', 'const isSalesKind ='), ctx);

    // 供应商：1 笔 25000，已付 5000，应付 20000
    assert.equal(vm.runInContext(`grainPartyEntries('suppliers', '${sup.id}').length`, ctx), 1);
    assert.equal(vm.runInContext(`partyDue('purchase', '${sup.id}')`, ctx), 20000);

    // 客户 A：单笔 15000(待结 12000) + 混售分摊 18000(待结 18000) = 2 笔、应收 30000（不含同名未关联的 gHist！）
    assert.equal(vm.runInContext(`grainPartyEntries('customers', '${custA.id}').length`, ctx), 2);
    assert.equal(vm.runInContext(`partyDue('sales', '${custA.id}')`, ctx), 30000);
    // 客户 B：混售分摊 12000
    assert.equal(vm.runInContext(`partyDue('sales', '${custB.id}')`, ctx), 12000);
    // 粮站 C：混售整单 30000
    assert.equal(vm.runInContext(`partyDue('sales', '${stationC.id}')`, ctx), 30000);
    // 合计 KPI 不重复计算混售单：gOut1(12000) + gMix(30000) = 42000
    assert.equal(vm.runInContext(`partyDue('sales')`, ctx), 42000);
    // 历史未关联单被识别出来，等待手动补关联
    assert.equal(vm.runInContext(`grainUnlinkedDocs('customers').length`, ctx), 1);

    // 5. 显式补关联历史已部分结算单据 PUT /api/graindocs/:id/party
    const linked = await req('PUT', `/api/graindocs/${gHist.json.id}/party`, { partyType: 'customer', partyId: custA.id }, tok);
    assert.equal(linked.status, 200);
    assert.equal(linked.json.partyId, custA.id);

    ctx.db = (await req('GET', '/api/data', undefined, tok)).json.data;
    assert.equal(vm.runInContext(`grainUnlinkedDocs('customers').length`, ctx), 0);
    assert.equal(vm.runInContext(`grainPartyEntries('customers', '${custA.id}').length`, ctx), 3);
    // 补关联后客户 A 应收 = 30000 + (6000 - 1000) = 35000，与粮食结算台账一致
    assert.equal(vm.runInContext(`partyDue('sales', '${custA.id}')`, ctx), 35000);
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
