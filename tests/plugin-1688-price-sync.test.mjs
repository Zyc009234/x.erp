import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { spawn, spawnSync } from 'node:child_process';

const require = createRequire(import.meta.url);
const root = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(root, 'src', 'server.js');
const PORTAL = path.join(root, 'src', 'portal.js');
const EXT_DIR = path.join(root, 'extensions', 'xerp-order-importer');
const parser = require(path.join(EXT_DIR, '1688-parser.js'));

async function startNode(script, args, t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-1688-plug-'));
  const port = 39600 + Math.floor(Math.random() * 500);
  const base = `http://127.0.0.1:${port}`;
  const fullArgs = [script, '--data', dir, '--port', String(port), ...args];
  const child = spawn(process.execPath, fullArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  });
  for (let i = 0; i < 100; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  const req = async (method, p, body, headersExtra = {}) => {
    const headers = { ...headersExtra };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const r = await fetch(base + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
    const txt = await r.text();
    let data = null;
    try { data = JSON.parse(txt); } catch { data = txt; }
    return { status: r.status, data };
  };
  return { base, req, dir, port };
}

test('1688 解析器单元测试：正常阶梯价/起订量/移动端 URL 规范化、登录页与滑块验证安全拦截', () => {
  // 1) 正常详情页（带 spm 参数、多阶梯价取最低价）
  const r1 = parser.parse1688FromSnapshot({
    url: 'https://detail.1688.com/offer/712345678901.html?spm=a261y.7663282.0.0&tracelog=p4p',
    title: '304不锈钢六角螺丝 M8 - 阿里巴巴',
    titleText: '304不锈钢六角螺丝 M8*30',
    supplierText: '永年紧固件源头工厂',
    priceTexts: ['¥15.80', '¥12.50', '¥11.20'],
    moqText: '5盒起批',
    text: '批发价 ¥11.20 5盒起批',
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.offerId, '712345678901');
  assert.equal(r1.url, 'https://detail.1688.com/offer/712345678901.html');
  // H09: 多阶梯价优先取首档起批价（15.80），避免误取大宗千件价
  assert.equal(r1.price, 15.8);
  assert.equal(r1.moq, 5);
  assert.equal(r1.supplierName, '永年紧固件源头工厂');

  // 2) 移动端 m.1688.com 规范化为 detail.1688.com
  const r2 = parser.parse1688FromSnapshot({
    url: 'https://m.1688.com/offer/9988776655.html',
    title: '工业轴承 6205 - 阿里巴巴',
    priceTexts: ['￥8.6'],
    text: '起订量：10',
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.url, 'https://detail.1688.com/offer/9988776655.html');
  assert.equal(r2.moq, 10);

  // 3) 登录重定向识别
  const bLogin = parser.parse1688FromSnapshot({
    url: 'https://login.1688.com/member/signin.htm',
    title: '阿里巴巴登录',
    text: '密码登录',
  });
  assert.equal(bLogin.ok, false);
  assert.equal(bLogin.blocked, 'LOGIN_REQUIRED');

  // 4) 反爬滑块/安全验证识别（立即停止，绝不绕过）
  const bCap = parser.parse1688FromSnapshot({
    url: 'https://detail.1688.com/offer/712345678901.html?_____tmd_____=punish',
    title: '安全验证',
    text: '请按住滑块拖动到最右边完成验证',
  });
  assert.equal(bCap.ok, false);
  assert.equal(bCap.blocked, 'CAPTCHA_REQUIRED');

  // 5) 非 1688 商品页
  const bOther = parser.parse1688FromSnapshot({ url: 'https://www.taobao.com/', title: '淘宝' });
  assert.equal(bOther.ok, false);
  assert.equal(bOther.blocked, 'NOT_1688_OFFER');
});

test('服务端 1688 插件同步全链路：Token 鉴权、按 offerId 匹配更新、新增关联、权限拦截、吊销失效、不改商品成本', async t => {
  const { req } = await startNode(SERVER, ['--host', '127.0.0.1'], t);
  const login = await req('POST', '/api/login', { username: 'admin', password: 'admin123' });
  const adminH = { Authorization: 'Bearer ' + login.data.token };
  await req('PUT', '/api/settings', { modules: ['dashboard', 'products', 'inventory', 'sales', 'purchase'] }, adminH);

  // 创建商品（成本 12，售价 25）
  const prod = (await req('POST', '/api/products', { sku: 'LS-M8', name: '不锈钢螺丝', spec: 'M8*30', unit: '盒', cost: 12, price: 25 }, adminH)).data;

  // 创建可吊销插件 Token
  const tokRes = await req('POST', '/api/plugin-tokens', { name: '1688采价浏览器' }, adminH);
  assert.equal(tokRes.status, 200);
  const ptH = { 'X-Plugin-Token': tokRes.data.token };

  // 1) ping 返回包含 priceSyncPlatforms: ['1688']
  const ping = await req('GET', '/api/ecommerce/plugin-ping', undefined, ptH);
  assert.equal(ping.status, 200);
  assert.ok((ping.data.priceSyncPlatforms || []).includes('1688'));

  // 2) 搜索商品接口
  const prods = await req('GET', '/api/plugin/products?q=' + encodeURIComponent('螺丝 m8'), undefined, ptH);
  assert.equal(prods.status, 200);
  assert.equal(prods.data.items.length, 1);
  assert.equal(prods.data.items[0].id, prod.id);
  assert.equal(prods.data.items[0].cost, undefined, '商品搜索不暴露成本价');

  // 3) 未监控链接且不带 productId -> 返回 404 MONITOR_NOT_FOUND
  const miss = await req('POST', '/api/plugin/price-monitors/sync', {
    url: 'https://detail.1688.com/offer/6677889900.html?spm=123',
    price: 11.5,
  }, ptH);
  assert.equal(miss.status, 404);
  assert.equal(miss.data.code, 'MONITOR_NOT_FOUND');
  assert.equal(miss.data.offerId, '6677889900');

  // 4) 带 productId 新建监控
  const created = await req('POST', '/api/plugin/price-monitors/sync', {
    productId: prod.id,
    url: 'https://detail.1688.com/offer/6677889900.html?spm=123',
    supplierName: '义乌紧固件厂',
    itemTitle: '304螺丝',
    price: 12.0,
    moq: 5,
  }, ptH);
  assert.equal(created.status, 200, JSON.stringify(created.data));
  assert.equal(created.data.action, 'created');
  assert.equal(created.data.item.url, 'https://detail.1688.com/offer/6677889900.html');

  // 5) 拉取监控清单
  const listRes = await req('GET', '/api/plugin/price-monitors', undefined, ptH);
  assert.equal(listRes.status, 200);
  assert.equal(listRes.data.items.length, 1);
  assert.equal(listRes.data.items[0].offerId, '6677889900');

  // 6) 再次浏览同链接（不同 query 参数）且降价至 9.8 -> 按 offerId 命中更新 + 触发降价预警 + 不改本库商品成本/售价
  const upd = await req('POST', '/api/plugin/price-monitors/sync', {
    url: 'https://m.1688.com/offer/6677889900.html?tracelog=mobile',
    price: 9.8,
    moq: 10,
  }, ptH);
  assert.equal(upd.status, 200);
  assert.equal(upd.data.action, 'updated');
  assert.equal(upd.data.item.price, 9.8);
  assert.equal(upd.data.item.moq, 10);
  assert.equal(upd.data.item.alert, 'drop');
  assert.equal(upd.data.item.history.length, 1, '同日重复同步应合并当日历史记录');

  const dAfter = (await req('GET', '/api/data', undefined, adminH)).data.data;
  const pAfter = dAfter.products.find(x => x.id === prod.id);
  assert.equal(pAfter.cost, 12, '1688 采价绝不修改商品成本价');
  assert.equal(pAfter.price, 25, '1688 采价绝不修改商品销售价');

  // 7) 吊销 Token 后立即返回 401
  const rev = await req('DELETE', `/api/plugin-tokens/${tokRes.data.id}`, undefined, adminH);
  assert.equal(rev.status, 200);
  assert.equal((await req('GET', '/api/plugin/price-monitors', undefined, ptH)).status, 401);
  assert.equal((await req('POST', '/api/plugin/price-monitors/sync', { url: 'https://detail.1688.com/offer/6677889900.html', price: 9.5 }, ptH)).status, 401);
});

test('Portal 网关转发 X-Plugin-Token：无需浏览器登录会话即可同步 1688 报价', async t => {
  const basePort = 40300 + Math.floor(Math.random() * 200);
  const { req } = await startNode(PORTAL, ['--base-port', String(basePort)], t);
  const login = await req('POST', '/api/portal/login', { username: 'admin', password: 'admin123' });
  assert.equal(login.status, 200);
  const adminH = { Authorization: 'Bearer ' + login.data.token };
  await req('PUT', '/api/settings', { modules: ['dashboard', 'products', 'inventory', 'sales', 'purchase'] }, adminH);
  const tok = (await req('POST', '/api/plugin-tokens', { name: '网关1688插件' }, adminH)).data.token;

  // 仅带 X-Plugin-Token（无 Authorization 会话）经 portal.js 访问
  const r = await req('GET', '/api/plugin/price-monitors', undefined, { 'X-Plugin-Token': tok });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.ok, true);
});

test('扩展目录 manifest.json 与全部 JS 文件语法有效', () => {
  const mf = JSON.parse(fs.readFileSync(path.join(EXT_DIR, 'manifest.json'), 'utf8'));
  assert.equal(mf.manifest_version, 3);
  assert.ok(mf.host_permissions.includes('https://*.1688.com/*'));
  assert.ok(mf.permissions.includes('tabs'));
  assert.ok(Array.isArray(mf.content_scripts) && mf.content_scripts.length >= 1);
  for (const f of ['1688-parser.js', 'content-1688.js', 'background.js', 'popup.js', 'content.js']) {
    const chk = spawnSync(process.execPath, ['--check', path.join(EXT_DIR, f)], { encoding: 'utf8' });
    assert.equal(chk.status, 0, `${f} syntax error: ${chk.stderr}`);
  }
});
