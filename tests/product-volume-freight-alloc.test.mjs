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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-vol-alloc-'));
  const port = 38600 + Math.floor(Math.random() * 600);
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
  const req = async (method, p, body, token = '') => {
    const headers = {};
    if (token) headers.Authorization = 'Bearer ' + token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(base + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const txt = await r.text();
    let data = null;
    try { data = JSON.parse(txt); } catch { data = txt; }
    return { status: r.status, data };
  };
  const login = await req('POST', '/api/login', { username: 'admin', password: 'admin123' });
  assert.equal(login.status, 200);
  await req('PUT', '/api/settings', { modules: ['dashboard', 'products', 'inventory', 'purchase', 'sales', 'parties', 'finance', 'reports'] }, login.data.token);
  return { base, token: login.data.token, req };
}

test('商品体积字段：包装尺寸自动换算 CBM、直接填体积、非法值校验及 Excel 导入兼容', async t => {
  const { token, req } = await startServer(t);

  // 1) 仅填包装尺寸 50×40×30 cm -> 自动算体积 0.06 m³
  const pSize = await req('POST', '/api/products', {
    sku: 'VOL-SIZE-1', name: '泡沫箱', unit: '个', cost: 10, price: 20, weight: 2, size: '50×40×30',
  }, token);
  assert.equal(pSize.status, 200, JSON.stringify(pSize.data));
  assert.equal(pSize.data.size, '50×40×30');
  assert.equal(pSize.data.volume, 0.06);

  // 2) 直接填写体积 0.25 m³
  const pDirect = await req('POST', '/api/products', {
    sku: 'VOL-DIR-1', name: '泡货纸箱', unit: '箱', cost: 50, price: 80, weight: 5, volume: 0.25,
  }, token);
  assert.equal(pDirect.status, 200);
  assert.equal(pDirect.data.volume, 0.25);

  // 3) 负数/超大体积校验拦截
  const badVol = await req('POST', '/api/products', {
    sku: 'VOL-BAD', name: '非法体积', unit: '个', volume: -1,
  }, token);
  assert.equal(badVol.status, 400);

  // 4) Excel 导入支持 volume 和 size 自动算体积
  const imp = await req('POST', '/api/products/import', {
    rows: [
      { sku: 'IMP-VOL-1', name: '导入直接体积', unit: '件', cost: 10, price: 20, weight: 3, volume: 0.12 },
      { sku: 'IMP-VOL-2', name: '导入尺寸算体积', unit: '件', cost: 10, price: 20, weight: 4, size: '100x50x20' },
    ],
  }, token);
  assert.equal(imp.status, 200, JSON.stringify(imp.data));
  const d = await req('GET', '/api/data', undefined, token);
  const prods = (d.data.data || d.data).products;
  const iv1 = prods.find(x => x.sku === 'IMP-VOL-1');
  const iv2 = prods.find(x => x.sku === 'IMP-VOL-2');
  assert.equal(iv1.volume, 0.12);
  assert.equal(iv2.volume, 0.1);
});

test('船运运费分摊：按体积/重量取大（1m³=1000kg）、老商品无体积兼容原重量、无体积无重量降级金额', async t => {
  const { token, req } = await startServer(t);
  const sup = (await req('POST', '/api/suppliers', { name: '海运供应商', contact: '张', phone: '13800000001' }, token)).data;

  // 抛货 A：单件 0.1 m³，单重 5 kg -> 10 件 = 1.0 CBM vs 0.05 吨 -> 取 1.0（按体积）
  const pBulky = (await req('POST', '/api/products', { sku: 'SEA-A', name: '抛货A', unit: '箱', cost: 100, price: 150, weight: 5, volume: 0.1 }, token)).data;
  // 重货 B：单件 0.01 m³，单重 300 kg -> 10 件 = 0.1 CBM vs 3.0 吨 -> 取 3.0（按重量）
  const pHeavy = (await req('POST', '/api/products', { sku: 'SEA-B', name: '重货B', unit: '箱', cost: 100, price: 150, weight: 300, volume: 0.01 }, token)).data;

  // 1) 采购单按 volume_weight 分摊 ¥400：A 摊 ¥100（1/4），B 摊 ¥300（3/4）
  const po1 = await req('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-19', landedCost: 400, landedMethod: 'volume_weight',
    items: [
      { productId: pBulky.id, qty: 10, price: 100 },
      { productId: pHeavy.id, qty: 10, price: 100 },
    ],
  }, token);
  assert.equal(po1.status, 200, JSON.stringify(po1.data));
  assert.equal(po1.data.landedMethod, 'volume_weight');
  assert.equal(po1.data.items[0].tax.landedCents, 10000, '抛货按体积占比 1/4 应分摊 100.00');
  assert.equal(po1.data.items[1].tax.landedCents, 30000, '重货按重量占比 3/4 应分摊 300.00');

  // 2) 老商品无体积（仅填 weight）：volume_weight 自动兼容按重量分摊（10kg : 30kg = 1:3）
  const pOld1 = (await req('POST', '/api/products', { sku: 'OLD-1', name: '老商品1', unit: '件', cost: 50, price: 80, weight: 10 }, token)).data;
  const pOld2 = (await req('POST', '/api/products', { sku: 'OLD-2', name: '老商品2', unit: '件', cost: 50, price: 80, weight: 30 }, token)).data;
  const poOld = await req('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-19', landedCost: 200, landedMethod: 'volume_weight',
    items: [
      { productId: pOld1.id, qty: 1, price: 50 },
      { productId: pOld2.id, qty: 1, price: 50 },
    ],
  }, token);
  assert.equal(poOld.status, 200);
  assert.equal(poOld.data.items[0].tax.landedCents, 5000);
  assert.equal(poOld.data.items[1].tax.landedCents, 15000);

  // 3) 整单既无体积也无重量：不报错，兼容回退按金额分摊（100 : 300 = 1:3）
  const pEmpty1 = (await req('POST', '/api/products', { sku: 'EMP-1', name: '无重无体1', unit: '件', cost: 10, price: 20 }, token)).data;
  const pEmpty2 = (await req('POST', '/api/products', { sku: 'EMP-2', name: '无重无体2', unit: '件', cost: 30, price: 60 }, token)).data;
  const poEmp = await req('POST', '/api/orders/purchase', {
    partyId: sup.id, date: '2026-12-19', landedCost: 100, landedMethod: 'volume_weight',
    items: [
      { productId: pEmpty1.id, qty: 1, price: 100 },
      { productId: pEmpty2.id, qty: 1, price: 300 },
    ],
  }, token);
  assert.equal(poEmp.status, 200);
  assert.equal(poEmp.data.items[0].tax.landedCents, 2500);
  assert.equal(poEmp.data.items[1].tax.landedCents, 7500);
});

test('采购合批 / 货柜批次运费分摊：按 volume_weight 同步各采购单到岸成本，已入库拦截', async t => {
  const { token, req } = await startServer(t);
  const sup = (await req('POST', '/api/suppliers', { name: '货柜供应商', contact: '李', phone: '13800000002' }, token)).data;
  const pBulky = (await req('POST', '/api/products', { sku: 'CTN-A', name: '整柜抛货', unit: '箱', cost: 100, price: 150, weight: 5, volume: 0.1 }, token)).data;
  const pHeavy = (await req('POST', '/api/products', { sku: 'CTN-B', name: '整柜重货', unit: '箱', cost: 100, price: 150, weight: 300, volume: 0.01 }, token)).data;

  const batch = (await req('POST', '/api/purchase-batches', { name: '12月海运01号柜', code: 'SEA01', shipMode: '船运' }, token)).data;
  const poA = (await req('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-19', batchId: batch.id, items: [{ productId: pBulky.id, qty: 10, price: 100 }] }, token)).data;
  const poB = (await req('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-19', batchId: batch.id, items: [{ productId: pHeavy.id, qty: 10, price: 100 }] }, token)).data;

  const alloc = await req('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { freight: 800, method: 'volume_weight' }, token);
  assert.equal(alloc.status, 200, JSON.stringify(alloc.data));
  assert.equal(alloc.data.allocations.find(x => x.orderId === poA.id).landedCost, 200);
  assert.equal(alloc.data.allocations.find(x => x.orderId === poB.id).landedCost, 600);

  // 验证落库后的采购单明细 landedCents 与 inventoryCents 已同步
  const d = await req('GET', '/api/data', undefined, token);
  const purchases = (d.data.data || d.data).purchases;
  const savedA = purchases.find(x => x.id === poA.id);
  const savedB = purchases.find(x => x.id === poB.id);
  assert.equal(savedA.landedCost, 200);
  assert.equal(savedA.landedMethod, 'volume_weight');
  assert.equal(savedA.items[0].tax.landedCents, 20000);
  assert.equal(savedB.landedCost, 600);
  assert.equal(savedB.items[0].tax.landedCents, 60000);

  // 审核并入库 poA 后，禁止再次重新分摊批次运费（返回 409）
  await req('POST', `/api/orders/purchase/${poA.id}/approve`, {}, token);
  const rcv = await req('POST', `/api/orders/purchase/${poA.id}/receive`, {
    date: '2026-12-19',
    items: [{ lineId: savedA.items[0].lineId, productId: pBulky.id, qty: 10 }],
  }, token);
  assert.equal(rcv.status, 200, JSON.stringify(rcv.data));
  const blocked = await req('POST', `/api/purchase-batches/${batch.id}/allocate-freight`, { freight: 1000, method: 'volume_weight' }, token);
  assert.equal(blocked.status, 409);
});

test('前端体积字段、船运分摊下拉、合批分摊 UI 与脚本语法检查', () => {
  const s = HTML.lastIndexOf('<script>');
  const e = HTML.lastIndexOf('</script>');
  assert.ok(s >= 0 && e > s);
  new vm.Script(HTML.slice(s + 8, e));
  assert.match(HTML, /\{n:'volume', l:'体积（m³ \/ CBM/);
  assert.match(HTML, /value="volume_weight"/);
  assert.match(HTML, /\/allocate-freight/);
  assert.match(HTML, /i\.tax && i\.tax\.landedCents != null/);
});
