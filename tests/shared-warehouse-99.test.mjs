import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(root, 'src', 'server.js');

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-shared-wh-'));
  const port = 38300 + Math.floor(Math.random() * 500);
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

test('#99 单账套多门店共享仓：共享实时库存与出库扣减，单据/流水/盘点按门店严格隔离', async t => {
  const { req } = await startServer(t);
  const login = async (username, password) => {
    const r = await req('POST', '/api/login', { username, password });
    assert.equal(r.status, 200, r.text);
    return r.json.token;
  };
  const adminTok = await login('admin', 'admin123');

  // 1) 建门店 A、门店 B、共享总仓、私有仓
  const wA = (await req('POST', '/api/warehouses', { name: '城东门店', kind: 'store' }, adminTok)).json;
  const wB = (await req('POST', '/api/warehouses', { name: '城西门店', kind: 'store' }, adminTok)).json;
  const wShared = (await req('POST', '/api/warehouses', { name: '共享总仓', kind: 'warehouse', shared: true }, adminTok)).json;
  const wPriv = (await req('POST', '/api/warehouses', { name: '总部私有仓', kind: 'warehouse', shared: false }, adminTok)).json;
  assert.equal(wShared.shared, true);
  assert.equal(wPriv.shared, false);

  // 2) 建门店 A/B 角色与员工账号并配置门店范围
  const perms = ['inv.view', 'inv.in', 'inv.out', 'inv.void', 'inv.check', 'inv.checkpost', 'prod.view', 'sales', 'purchase'];
  const roleRes = await req('POST', '/api/roles', { name: '门店仓管', perms }, adminTok);
  assert.equal(roleRes.status, 200, roleRes.text);
  const roleId = roleRes.json.id;
  const rUA = await req('POST', '/api/users', { username: 'storea', password: 'Password123!', name: '东店员', roleId }, adminTok);
  assert.equal(rUA.status, 200, rUA.text);
  const rUB = await req('POST', '/api/users', { username: 'storeb', password: 'Password123!', name: '西店员', roleId }, adminTok);
  assert.equal(rUB.status, 200, rUB.text);
  const uA = rUA.json, uB = rUB.json;
  const scRes = await req('PUT', '/api/settings/store-scopes', { roles: {}, users: { [uA.id]: [wA.id], [uB.id]: [wB.id] } }, adminTok);
  assert.equal(scRes.status, 200, scRes.text);

  const tokA = await login('storea', 'Password123!');
  const tokB = await login('storeb', 'Password123!');

  // 3) 管理员建商品并向共享总仓入库 100、总部私有仓入库 50
  const prod = (await req('POST', '/api/products', { sku: 'SH-001', name: '共享测试商品', unit: '个', cost: 10, price: 20 }, adminTok)).json;
  assert.equal((await req('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', wh: wShared.id, items: [{ productId: prod.id, qty: 100, price: 10 }] }, adminTok)).status, 200);
  assert.equal((await req('POST', '/api/stockdocs', { dir: 'in', type: '采购入库', wh: wPriv.id, items: [{ productId: prod.id, qty: 50, price: 10 }] }, adminTok)).status, 200);

  // 4) 门店 A 查看 /api/data：能看到自己门店 + 共享总仓（库存 100），看不到门店 B 和私有仓
  const dataA1 = (await req('GET', '/api/data', undefined, tokA)).json.data;
  const whIdsA = dataA1.warehouses.map(w => w.id);
  assert.ok(whIdsA.includes(wA.id));
  assert.ok(whIdsA.includes(wShared.id));
  assert.ok(!whIdsA.includes(wB.id));
  assert.ok(!whIdsA.includes(wPriv.id));
  const pA1 = dataA1.products.find(p => p.id === prod.id);
  assert.equal(pA1.wh[wShared.id], 100);
  assert.equal(pA1.stock, 100);
  assert.equal(pA1.wh[wPriv.id], undefined);

  // 5) 门店 A 从共享总仓出库 25：成功，且 stockDoc.storeId 记为 wA
  const docARes = await req('POST', '/api/stockdocs', { dir: 'out', type: '其他出库', wh: wShared.id, items: [{ productId: prod.id, qty: 25 }] }, tokA);
  assert.equal(docARes.status, 200, docARes.text);
  const docA = docARes.json;
  assert.equal(docA.wh, wShared.id);
  assert.equal(docA.storeId, wA.id);

  // 6) 门店 B 拉取 /api/data：看到共享总仓实时库存已变为 75，但完全看不到门店 A 的出库单和库存流水
  const dataB1 = (await req('GET', '/api/data', undefined, tokB)).json.data;
  const pB1 = dataB1.products.find(p => p.id === prod.id);
  assert.equal(pB1.wh[wShared.id], 75);
  assert.ok(!dataB1.stockDocs.some(d => d.id === docA.id), 'Store B must NOT see Store A stockDoc on shared warehouse');
  assert.ok(!dataB1.stockLogs.some(l => l.ref === docA.no), 'Store B must NOT see Store A stockLogs on shared warehouse');

  // 门店 B 尝试直接作废门店 A 的单据 -> 403
  const voidByB = await req('POST', `/api/stockdocs/${docA.id}/void`, {}, tokB);
  assert.equal(voidByB.status, 403);

  // 7) 门店 B 从共享总仓出库 15，并在共享总仓发起盘点单 -> 均成功且归属 wB
  const docBRes = await req('POST', '/api/stockdocs', { dir: 'out', type: '其他出库', wh: wShared.id, items: [{ productId: prod.id, qty: 15 }] }, tokB);
  assert.equal(docBRes.status, 200, docBRes.text);
  assert.equal(docBRes.json.storeId, wB.id);

  const chkBRes = await req('POST', '/api/checkdocs', { wh: wShared.id, productIds: [prod.id] }, tokB);
  assert.equal(chkBRes.status, 200, chkBRes.text);
  const chkB = chkBRes.json;
  assert.equal(chkB.wh, wShared.id);
  assert.equal(chkB.storeId, wB.id);

  // 门店 A 看到共享总仓实时库存已变为 60，但看不到门店 B 的出库单、流水和盘点单，也不能操作门店 B 的盘点单
  const dataA2 = (await req('GET', '/api/data', undefined, tokA)).json.data;
  assert.equal(dataA2.products.find(p => p.id === prod.id).wh[wShared.id], 60);
  assert.ok(dataA2.stockDocs.some(d => d.id === docA.id));
  assert.ok(!dataA2.stockDocs.some(d => d.id === docBRes.json.id));
  assert.ok(!dataA2.stockLogs.some(l => l.ref === docBRes.json.no));
  assert.ok(!dataA2.checkDocs.some(c => c.id === chkB.id));
  assert.equal((await req('POST', `/api/checkdocs/${chkB.id}/void`, {}, tokA)).status, 403);

  // 8) 门店 A 尝试向非共享的私有仓开单 / 盘点 -> 403
  assert.equal((await req('POST', '/api/stockdocs', { dir: 'out', type: '其他出库', wh: wPriv.id, items: [{ productId: prod.id, qty: 1 }] }, tokA)).status, 403);
  assert.equal((await req('POST', '/api/checkdocs', { wh: wPriv.id, productIds: [prod.id] }, tokA)).status, 403);

  // 9) 管理员关闭共享仓开关 -> 门店 A 立即失去访问权
  assert.equal((await req('PUT', `/api/warehouses/${wShared.id}`, { name: '共享总仓', kind: 'warehouse', shared: false }, adminTok)).status, 200);
  const dataA3 = (await req('GET', '/api/data', undefined, tokA)).json.data;
  assert.ok(!dataA3.warehouses.some(w => w.id === wShared.id));
  assert.equal((await req('POST', '/api/stockdocs', { dir: 'out', type: '其他出库', wh: wShared.id, items: [{ productId: prod.id, qty: 1 }] }, tokA)).status, 403);
});
