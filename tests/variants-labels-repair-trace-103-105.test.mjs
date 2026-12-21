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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-vlt-'));
  const port = 38600 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  const req = async (method, p, body, token) => {
    const h = { 'Content-Type': 'application/json' };
    if (token) h.Authorization = 'Bearer ' + token;
    const res = await fetch(base + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text };
  };
  return { req };
}

test('#103 与 #105 前端语法、标签居中开关、包装防遮挡、多色多码与序列号追溯弹窗均存在', () => {
  const s = HTML.lastIndexOf('<script>');
  const e = HTML.lastIndexOf('</script>');
  new vm.Script(HTML.slice(s + 8, e));
  assert.match(HTML, /id="lbCenter"/);
  assert.match(HTML, /const centerText = is4020 \|\| !!f\.centerAlign;/);
  assert.match(HTML, /class="tbl pk-tbl" style="min-width:620px"/);
  assert.match(HTML, /function prodVariantModal\(\)/);
  assert.match(HTML, /function serialTraceModal\(initialQ = ''\)/);
  assert.match(HTML, /id="rpRepeatBox"/);
  assert.match(HTML, /id="rpTraceBtn"/);
});

test('#103 多颜色/多尺码变体批量建档：矩阵生成、跳过重复编码与边界拦截', async t => {
  const { req } = await startServer(t);
  const tok = (await req('POST', '/api/login', { username: 'admin', password: 'admin123' })).json.token;

  // 1) 2 颜色 × 3 尺码 = 6 个 SKU
  const r1 = await req('POST', '/api/products/variants', {
    baseSku: 'TS001', baseName: '纯棉圆领T恤', colors: '黑,白', sizes: 'M,L,XL', unit: '件', cost: 25, price: 69,
  }, tok);
  assert.equal(r1.status, 200, r1.text);
  assert.equal(r1.json.createdCount, 6);
  assert.equal(r1.json.skippedCount, 0);
  const skus = r1.json.created.map(p => p.sku);
  assert.ok(skus.includes('TS001-黑-M'));
  assert.ok(skus.includes('TS001-白-XL'));
  assert.equal(r1.json.created[0].variantGroup, 'TS001');

  // 2) 追加新颜色「藏青」并包含已有颜色「黑」-> 跳过 3 个已存在，新增 3 个
  const r2 = await req('POST', '/api/products/variants', {
    baseSku: 'TS001', baseName: '纯棉圆领T恤', colors: ['黑', '藏青'], sizes: ['M', 'L', 'XL'], unit: '件',
  }, tok);
  assert.equal(r2.status, 200, r2.text);
  assert.equal(r2.json.createdCount, 3);
  assert.equal(r2.json.skippedCount, 3);

  // 3) 颜色与尺码均为空 -> 400
  const bad1 = await req('POST', '/api/products/variants', { baseSku: 'X1', baseName: '空变体', colors: '', sizes: '' }, tok);
  assert.equal(bad1.status, 400);

  // 4) 超过 100 组合 -> 400
  const manyC = Array.from({ length: 11 }, (_, i) => 'C' + i);
  const manyS = Array.from({ length: 10 }, (_, i) => 'S' + i);
  const bad2 = await req('POST', '/api/products/variants', { baseSku: 'X2', baseName: '超限变体', colors: manyC, sizes: manyS }, tok);
  assert.equal(bad2.status, 400);
});

test('#105 维修二次送修识别与序列号全链路追溯（采购入库 → 销售客户 → 历次维修）', async t => {
  const { req } = await startServer(t);
  const tok = (await req('POST', '/api/login', { username: 'admin', password: 'admin123' })).json.token;
  const initData = (await req('GET', '/api/data', undefined, tok)).json;
  const initMods = initData.settings?.modules || [];
  assert.equal((await req('PUT', '/api/settings', { modules: [...new Set([...initMods, 'sales', 'purchase', 'parties', 'repairs'])] }, tok)).status, 200);

  // 1) 建客户与序列号商品
  const cust = (await req('POST', '/api/customers', { name: '明达办公设备', phone: '13800138000' }, tok)).json;
  const prod = (await req('POST', '/api/products', { sku: 'PRN-M1005', name: '激光打印机', spec: 'M1005', unit: '台', cost: 800, price: 1500, serial: true }, tok)).json;

  // 2) 采购入库 2 台（SN-TRACE-001, SN-TRACE-002）
  const inRes = await req('POST', '/api/stockdocs', {
    dir: 'in', type: '采购入库', party: '打印总代',
    items: [{ productId: prod.id, qty: 2, price: 800, serials: ['SN-TRACE-001', 'SN-TRACE-002'] }],
  }, tok);
  assert.equal(inRes.status, 200, inRes.text);

  // 3) 销售出库 SN-TRACE-001 与 SN-TRACE-002 给「明达办公设备」
  const outRes = await req('POST', '/api/stockdocs', {
    dir: 'out', type: '销售出库', party: cust.name, customerId: cust.id,
    items: [{ productId: prod.id, qty: 2, sale: 1500, serials: ['SN-TRACE-001', 'SN-TRACE-002'] }],
  }, tok);
  assert.equal(outRes.status, 200, outRes.text);

  // 4) 尚未维修过的 SN-TRACE-002 追溯 -> repeatRepair=false，但自动识别历史销售客户
  const trBefore = (await req('GET', '/api/serials/trace?q=SN-TRACE-002', undefined, tok)).json;
  assert.equal(trBefore.repeatRepair, false);
  assert.equal(trBefore.repairCount, 0);
  assert.equal(trBefore.suggestedCustomer.source, 'sales');
  assert.equal(trBefore.suggestedCustomer.customerName, '明达办公设备');
  assert.equal(trBefore.timeline.filter(x => x.stage === 'inbound').length, 1);
  assert.equal(trBefore.timeline.filter(x => x.stage === 'outbound').length, 1);

  // 5) 为 SN-TRACE-001 建第 1 次维修工单
  const rpRes = await req('POST', '/api/repairs', {
    customerId: cust.id, customerName: cust.name, phone: '13800138000',
    deviceName: '激光打印机', deviceModel: 'M1005', serialNo: 'SN-TRACE-001',
    faultDesc: '进纸卡纸',
  }, tok);
  assert.equal(rpRes.status, 200, rpRes.text);

  // 6) 再次查询 SN-TRACE-001 -> 识别二次送修 + 完整 3 阶段链路（入库 -> 出库 -> 维修）
  const trAfter = (await req('GET', '/api/serials/trace?q=SN-TRACE-001', undefined, tok)).json;
  assert.equal(trAfter.repeatRepair, true);
  assert.equal(trAfter.repairCount, 1);
  assert.equal(trAfter.suggestedCustomer.source, 'repair');
  assert.equal(trAfter.suggestedCustomer.customerName, '明达办公设备');
  assert.equal(trAfter.suggestedCustomer.phone, '13800138000');
  assert.equal(trAfter.suggestedCustomer.deviceModel, 'M1005');
  assert.deepEqual(
    trAfter.timeline.map(x => x.stage),
    ['inbound', 'outbound', 'repair'],
  );
  assert.equal(trAfter.repairs[0].faultDesc, '进纸卡纸');
});
