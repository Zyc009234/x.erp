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

// 最小合法 1x1 PNG（base64）
const TINY_PNG_DATA_URI = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2dIAAAAASUVORK5CYII=';

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-img-exp-'));
  const port = 38700 + Math.floor(Math.random() * 500);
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
    return { status: res.status, headers: res.headers, json, text };
  };
  return { req };
}

test('#116 前端脚本语法正确且包含商品带图导出、采购单带图打印/导出入口', () => {
  const s = HTML.lastIndexOf('<script>');
  const e = HTML.lastIndexOf('</script>');
  new vm.Script(HTML.slice(s + 8, e));
  assert.match(HTML, /data-act="exportProductsWithImages"/);
  assert.match(HTML, /id="poPrintWithImg"/);
  assert.match(HTML, /id="poExportWithImg"/);
  assert.match(HTML, /async function printPurchaseWithImages\(poId\)/);
  assert.match(HTML, /async function exportPurchaseWithImages\(poId\)/);
});

test('#116 商品带图导出、采购单带图导出与批量拉图：有图嵌入、无图留空不报错、防跨页截断与权限隔离', async t => {
  const { req } = await startServer(t);
  const tok = (await req('POST', '/api/login', { username: 'admin', password: 'admin123' })).json.token;
  const initData = (await req('GET', '/api/data', undefined, tok)).json;
  const initMods = initData.settings?.modules || [];
  assert.equal((await req('PUT', '/api/settings', { modules: [...new Set([...initMods, 'purchase', 'sales', 'parties'])] }, tok)).status, 200);

  // 1) 建供应商与两个商品（A 有图，B 无图）
  const sup = (await req('POST', '/api/suppliers', { name: '东莞配件厂', contact: '李厂长', phone: '13900001111' }, tok)).json;
  const prodA = (await req('POST', '/api/products', { sku: 'IMG-A01', name: '带图阀门', spec: 'DN25', color: '黄铜', unit: '个', cost: 45, price: 88 }, tok)).json;
  const prodB = (await req('POST', '/api/products', { sku: 'NOIMG-B02', name: '无图垫片', spec: 'DN25', unit: '片', cost: 2, price: 5 }, tok)).json;
  const upImg = await req('PUT', `/api/products/${prodA.id}/image`, { data: TINY_PNG_DATA_URI }, tok);
  assert.equal(upImg.status, 200, upImg.text);

  // 2) 批量拉图接口：返回 A 的 data URI，B 与不存在的 ID 静默忽略不报错
  const batchRes = await req('POST', '/api/products/images-batch', { ids: [prodA.id, prodB.id, 'missing_id'] }, tok);
  assert.equal(batchRes.status, 200, batchRes.text);
  assert.ok(batchRes.json.images[prodA.id].startsWith('data:image/png;base64,'));
  assert.equal(batchRes.json.images[prodB.id], undefined);
  assert.equal(batchRes.json.images.missing_id, undefined);

  // 3) 商品带图导出（.xls）
  const pExp = await req('GET', `/api/products/export-with-images?format=xls&ids=${prodA.id},${prodB.id}`, undefined, tok);
  assert.equal(pExp.status, 200);
  assert.match(pExp.headers.get('content-type') || '', /application\/vnd\.ms-excel/);
  assert.ok(pExp.text.includes('<img src="data:image/png;base64,'));
  assert.ok(pExp.text.includes('<td class="img-cell"></td>'));
  assert.ok(pExp.text.includes('带图阀门'));
  assert.ok(pExp.text.includes('无图垫片'));
  assert.ok(pExp.text.includes('page-break-inside:avoid'));

  // 4) 采购单带图导出（.xls & .html）
  const po = (await req('POST', '/api/orders/purchase', {
    supplierId: sup.id, partyId: sup.id, date: '2026-12-20', remark: '请按图核对发货',
    items: [
      { productId: prodA.id, unit: '个', qty: 10, price: 45, note: '务必带黄铜标识' },
      { productId: prodB.id, unit: '片', qty: 50, price: 2 },
    ],
  }, tok)).json;
  assert.ok(po.id);

  const poXls = await req('GET', `/api/orders/purchase/${po.id}/export-with-images?format=xls`, undefined, tok);
  assert.equal(poXls.status, 200);
  assert.match(poXls.headers.get('content-type') || '', /application\/vnd\.ms-excel/);
  assert.ok(poXls.text.includes(po.no));
  assert.ok(poXls.text.includes('东莞配件厂'));
  assert.ok(poXls.text.includes('<img src="data:image/png;base64,'));
  assert.ok(poXls.text.includes('<td class="img-cell"></td>'));
  assert.ok(poXls.text.includes('合计数量：60'));
  assert.ok(poXls.text.includes('合计金额：¥550.00'));

  const poHtml = await req('GET', `/api/orders/purchase/${po.id}/export-with-images?format=html`, undefined, tok);
  assert.equal(poHtml.status, 200);
  assert.match(poHtml.headers.get('content-type') || '', /text\/html/);

  // 5) 权限与跨门店隔离：无成本权限账号不泄露采购单价/金额；跨门店账号返回 403
  const wOther = (await req('POST', '/api/warehouses', { name: '分店仓', kind: 'store' }, tok)).json;
  const roleRes = await req('POST', '/api/roles', { name: '无成本采购员', perms: ['purchase', 'prod.view'] }, tok);
  const uNoCost = (await req('POST', '/api/users', { username: 'nocostpo', password: 'Password123!', name: '无成本员', roleId: roleRes.json.id }, tok)).json;
  const tokNoCost = (await req('POST', '/api/login', { username: 'nocostpo', password: 'Password123!' })).json.token;

  const poMasked = await req('GET', `/api/orders/purchase/${po.id}/export-with-images?format=xls`, undefined, tokNoCost);
  assert.equal(poMasked.status, 200);
  assert.ok(!poMasked.text.includes('合计金额'), 'user without cost perm must NOT see purchase amount');
  assert.ok(poMasked.text.includes('带图阀门'));

  // 限制该账号仅访问分店仓 -> 访问主仓采购单应返回 403
  await req('PUT', '/api/settings/store-scopes', { roles: {}, users: { [uNoCost.id]: [wOther.id] } }, tok);
  const poCross = await req('GET', `/api/orders/purchase/${po.id}/export-with-images?format=xls`, undefined, tokNoCost);
  assert.equal(poCross.status, 403);
});
