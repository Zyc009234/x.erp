import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(root, 'src', 'server.js');
const HTML = fs.readFileSync(path.join(root, 'src', 'index.html'), 'utf8');

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-128-'));
  const port = 39200 + Math.floor(Math.random() * 600);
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
  const init = await req('POST', '/api/login', { username: 'admin', password: 'admin123' });
  assert.equal(init.status, 200);
  await req('PUT', '/api/settings', { modules: ['dashboard', 'products', 'inventory', 'purchase', 'sales', 'parties', 'finance', 'reports'] }, init.data.token);
  return { base, req, token: init.data.token };
}

test('#128-1 两段/多段运费（国内CNY + 国际多币种 + 普货敏感货分承运商 + 币种匹配账户独立付款 + 汇总分摊）', async t => {
  const { req, token } = await startServer(t);
  // 开启外币（以 PHP 1 CNY = 8 PHP 为例，验证通用多币种换算）
  const setRes = await req('PUT', '/api/settings', { currency: { purchase: 'CNY', sales: 'PHP', rate: 8 } }, token);
  assert.equal(setRes.status, 200);

  // 创建人民币账户与外币账户
  const accCny = await req('POST', '/api/accounts', { name: '国内人民币公户', kind: '银行转账', currency: 'CNY', opening: 10000 }, token);
  assert.equal(accCny.status, 200);
  const accPhp = await req('POST', '/api/accounts', { name: '海外本地钱包', kind: 'GCash', currency: 'PHP', opening: 50000 }, token);
  assert.equal(accPhp.status, 200);
  assert.equal(accPhp.data.currency, 'PHP');

  // 建供应商、商品、采购单、采购批次并关联
  const sup = await req('POST', '/api/suppliers', { name: '义乌供应商', contact: '张', phone: '13800001111' }, token);
  assert.equal(sup.status, 200);
  const prod = await req('POST', '/api/products', { sku: 'SKU-F1', name: '测试灯具', unit: '个', supplierPrice: 10, cost: 10, price: 150, weight: 1 }, token);
  assert.equal(prod.status, 200);
  const po = await req('POST', '/api/orders/purchase', {
    partyId: sup.data.id, date: '2026-12-20',
    items: [{ productId: prod.data.id, qty: 100, price: 10 }],
  }, token);
  assert.equal(po.status, 200);
  const batch = await req('POST', '/api/purchase-batches', { name: '12月混装柜', code: 'B128', shipMode: '船运' }, token);
  assert.equal(batch.status, 200);
  const link = await req('POST', `/api/purchase-batches/${batch.data.id}/orders`, { orderIds: [po.data.id], action: 'add' }, token);
  assert.equal(link.status, 200);

  // 1) 国内段拒绝非 CNY
  const badDom = await req('POST', `/api/purchase-batches/${batch.data.id}/freight-legs`, {
    stage: 'domestic', currency: 'PHP', amount: 500, carrier: '顺丰',
  }, token);
  assert.equal(badDom.status, 400);
  assert.match(String(badDom.data?.error || ''), /国内段运费固定使用本位币 CNY/);

  // 2) 国内段 CNY 成功
  const legDom = await req('POST', `/api/purchase-batches/${batch.data.id}/freight-legs`, {
    stage: 'domestic', currency: 'CNY', shipMode: '陆运', cargoType: '普货', carrier: '顺丰快运', trackingNo: 'SF001', amount: 200,
  }, token);
  assert.equal(legDom.status, 200);
  assert.equal(legDom.data.leg.cnyAmount, 200);

  // 3) 国际段敏感货走货代A（CNY）
  const legIntlA = await req('POST', `/api/purchase-batches/${batch.data.id}/freight-legs`, {
    stage: 'international', currency: 'CNY', shipMode: '空运', cargoType: '敏感货', carrier: '敏货运A公司', trackingNo: 'AIR-99', amount: 500,
  }, token);
  assert.equal(legIntlA.status, 200);
  assert.equal(legIntlA.data.leg.cnyAmount, 500);

  // 4) 国际段普货走货代B（当地币种 PHP 8000 / 汇率8 = CNY 1000）
  const legIntlB = await req('POST', `/api/purchase-batches/${batch.data.id}/freight-legs`, {
    stage: 'international', currency: 'PHP', shipMode: '船运', cargoType: '普货', carrier: '海运B公司', trackingNo: 'SEA-88', amount: 8000,
  }, token);
  assert.equal(legIntlB.status, 200);
  assert.equal(legIntlB.data.leg.cnyAmount, 1000);
  assert.equal(legIntlB.data.batch.freightTotalCny, 1700);

  // 5) 结算账户币种严格校验：PHP 运费不能用 CNY 账户付
  const badPay = await req('POST', `/api/purchase-batches/${batch.data.id}/freight-legs/${legIntlB.data.leg.id}/pay`, {
    account: accCny.data.id, date: '2026-12-20',
  }, token);
  assert.equal(badPay.status, 400);
  assert.match(String(badPay.data?.error || ''), /币种为 CNY.*不一致/);

  // 6) 三段各自用匹配账户独立结算，互不冲突
  const payDom = await req('POST', `/api/purchase-batches/${batch.data.id}/freight-legs/${legDom.data.leg.id}/pay`, {
    account: accCny.data.id, date: '2026-12-20',
  }, token);
  assert.equal(payDom.status, 200);
  assert.equal(payDom.data.finance.currency, 'CNY');
  assert.equal(payDom.data.finance.amount, 200);

  const payIntlA = await req('POST', `/api/purchase-batches/${batch.data.id}/freight-legs/${legIntlA.data.leg.id}/pay`, {
    account: accCny.data.id, date: '2026-12-20',
  }, token);
  assert.equal(payIntlA.status, 200);
  assert.equal(payIntlA.data.finance.amount, 500);

  const payIntlB = await req('POST', `/api/purchase-batches/${batch.data.id}/freight-legs/${legIntlB.data.leg.id}/pay`, {
    account: accPhp.data.id, date: '2026-12-20',
  }, token);
  assert.equal(payIntlB.status, 200);
  assert.equal(payIntlB.data.finance.currency, 'PHP');
  assert.equal(payIntlB.data.finance.amount, 8000);

  // 重复付款拦截 409；已付款分段禁止删除 409
  const dupPay = await req('POST', `/api/purchase-batches/${batch.data.id}/freight-legs/${legIntlB.data.leg.id}/pay`, {
    account: accPhp.data.id, date: '2026-12-20',
  }, token);
  assert.equal(dupPay.status, 409);
  const delPaid = await req('DELETE', `/api/purchase-batches/${batch.data.id}/freight-legs/${legIntlB.data.leg.id}`, undefined, token);
  assert.equal(delPaid.status, 409);

  // 7) 整批分摊不传 freight 时自动汇总各段 CNY（200+500+1000=1700）
  const alloc = await req('POST', `/api/purchase-batches/${batch.data.id}/allocate-freight`, { method: 'amount' }, token);
  assert.equal(alloc.status, 200);
  assert.equal(alloc.data.batch.freight, 1700);
  assert.equal(alloc.data.allocations[0].landedCost, 1700);
});

test('#128-2 & #128-3 商品供应商单价、成本权脱敏与外部比价优先按供应商单价对比', async t => {
  const { req, token } = await startServer(t);
  // 案例：供应商单价 2.8，含运费成本价 3.71，外部 1688 报价 2.8 → 应判定为平稳 0%，而非 -24.5% 误报降价
  const p1 = await req('POST', '/api/products', {
    sku: 'SKU-P1', name: '热销小商品', unit: '个', supplierPrice: 2.8, cost: 3.71, price: 60,
  }, token);
  assert.equal(p1.status, 200);
  assert.equal(p1.data.supplierPrice, 2.8);
  assert.equal(p1.data.cost, 3.71);

  const pm1 = await req('POST', '/api/price-monitors', {
    productId: p1.data.id, supplierName: '1688源头厂', price: 2.8, alertPct: 5,
  }, token);
  assert.equal(pm1.status, 200);
  assert.equal(pm1.data.compareSource, 'supplierPrice');
  assert.equal(pm1.data.compareBase, 2.8);
  assert.equal(pm1.data.diffPct, 0);
  assert.equal(pm1.data.alert, 'ok');

  // 每日行情报告同步按 supplierPrice 对比
  const rep = await req('GET', '/api/price-monitors/daily-report', undefined, token);
  assert.equal(rep.status, 200);
  const item1 = rep.data.products.find(x => x.productId === p1.data.id);
  assert.equal(item1.compareSource, 'supplierPrice');
  assert.equal(item1.compareBase, 2.8);
  assert.equal(item1.diffPct, 0);
  assert.equal(item1.alert, 'ok');

  // 兜底：未填 supplierPrice 时回退按 cost 对比
  const p2 = await req('POST', '/api/products', {
    sku: 'SKU-P2', name: '老商品无供应商单价', unit: '个', cost: 10, price: 20,
  }, token);
  assert.equal(p2.status, 200);
  const pm2 = await req('POST', '/api/price-monitors', {
    productId: p2.data.id, supplierName: '1688B店', price: 8, alertPct: 5,
  }, token);
  assert.equal(pm2.status, 200);
  assert.equal(pm2.data.compareSource, 'cost');
  assert.equal(pm2.data.diffPct, -20);
  assert.equal(pm2.data.alert, 'drop');

  // 无成本权限角色看不到 supplierPrice
  const role = await req('POST', '/api/roles', { name: '普通销售', perms: ['prod.view'] }, token);
  assert.equal(role.status, 200);
  const u = await req('POST', '/api/users', { username: 'sales1', name: '销售员', password: 'Password123!', roleId: role.data.id }, token);
  assert.equal(u.status, 200);
  const login = await req('POST', '/api/login', { username: 'sales1', password: 'Password123!' });
  assert.equal(login.status, 200);
  const dataSales = await req('GET', '/api/data', undefined, login.data.token);
  assert.equal(dataSales.status, 200);
  const masked = dataSales.data.data.products.find(x => x.id === p1.data.id);
  assert.equal('supplierPrice' in masked, false);
  assert.equal('cost' in masked, false);
});

test('#128-5 已取消采购申请可删除 + #128-6 已取消申请/作废流水不误拦商品删除及错误指引', async t => {
  const { req, token } = await startServer(t);
  const p = await req('POST', '/api/products', { sku: '1003', name: '待删测试商品', unit: '个', cost: 5, price: 10 }, token);
  assert.equal(p.status, 200);

  // 新建采购申请（草稿状态不能直接删）
  const pr = await req('POST', '/api/purchase-requests', {
    purpose: '测试请购', idempotencyKey: 'pr-128-create-1', items: [{ productId: p.data.id, qty: 2, unit: '个' }],
  }, token);
  assert.equal(pr.status, 200);
  const delDraft = await req('DELETE', `/api/purchase-requests/${pr.data.id}`, undefined, token);
  assert.equal(delDraft.status, 409);

  // 取消申请后：1) 关联商品不应被已取消申请误拦删除；2) 已取消申请本身可删除
  const cancelRes = await req('POST', `/api/purchase-requests/${pr.data.id}/actions/cancel`, {
    version: pr.data.version, idempotencyKey: 'cancel-128-1',
  }, token);
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.data.status, '取消');

  // 给商品挂一条价格监控，验证删除商品时自动清理且不被已取消申请拦截
  await req('POST', '/api/price-monitors', { productId: p.data.id, supplierName: '测试店', price: 4.5 }, token);
  const delProd = await req('DELETE', `/api/products/${p.data.id}`, undefined, token);
  assert.equal(delProd.status, 200);

  // 删除已取消的采购申请
  const delCancel = await req('DELETE', `/api/purchase-requests/${pr.data.id}`, undefined, token);
  assert.equal(delCancel.status, 200);
  const prList = await req('GET', '/api/purchase-requests', undefined, token);
  assert.equal(prList.data.some(x => x.id === pr.data.id), false);

  // 被有效采购单引用的商品删除时，返回明确错误与「停用」指引
  const sup = await req('POST', '/api/suppliers', { name: '供应商X', contact: '李', phone: '13900001111' }, token);
  const pActive = await req('POST', '/api/products', { sku: '1004', name: '有效单据引用商品', unit: '个', cost: 8, price: 15 }, token);
  await req('POST', '/api/orders/purchase', {
    partyId: sup.data.id, date: '2026-12-20',
    items: [{ productId: pActive.data.id, qty: 5, price: 8 }],
  }, token);
  const delBlocked = await req('DELETE', `/api/products/${pActive.data.id}`, undefined, token);
  assert.equal(delBlocked.status, 400);
  assert.match(String(delBlocked.data?.error || ''), /采购单/);
  assert.match(String(delBlocked.data?.error || ''), /停用/);
});

test('#128 前端静态结构检查（勾选导出需求表、停用筛选、供应商单价列、分段运费、已取消申请删除按钮）', () => {
  // #128-4: 采购申请导出需求明细优先按勾选行过滤
  assert.match(HTML, /#prExportDemand.*getState\('purchaseRequests'\).*st\?\.sel\?\.size\?pool\.filter\(o=>st\.sel\.has\(o\.id\)\):pool/);
  // #128-5: 已取消采购申请显示「删除申请」按钮
  assert.match(HTML, /o\.status==='取消'&&\(owner\|\|can\('purchase'\)\)\)action\('删除申请'/);
  // #128-6: 商品管理「商品状态：仅在用 / 已停用」筛选与已停用徽章
  assert.match(HTML, /key:'archived',\s*label:'商品状态',\s*options:\['仅在用',\s*'已停用'\]/);
  assert.match(HTML, /p\.archived\s*\?\s*' <span class="badge gray">已停用<\/span>'/);
  // #128-2: 商品列表含供应商单价列及多币种成本换算展示
  assert.match(HTML, /t:'供应商单价'/);
  assert.match(HTML, /salesUnitCost\(p\.cost\), sc/);
  // #128-1: 采购批次详情含分段运费登记与结算入口
  assert.match(HTML, /分段运费登记与结算/);
  assert.match(HTML, /\/freight-legs/);
});
