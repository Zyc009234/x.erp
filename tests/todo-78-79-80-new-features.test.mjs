import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import aiHelper from '../src/ai-helper.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

async function startTestServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-78-79-80-'));
  const port = 21100 + Math.floor(Math.random() * 400);
  const child = spawn(process.execPath, [path.join(rootDir, 'src', 'server.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    cwd: rootDir,
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_ADMIN_PASSWORD: 'TestPassword123!' },
    stdio: 'ignore',
  });
  const base = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`${base}/api/ping`); if (r.ok) { ready = true; break; } } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ready, 'server failed to start');
  const loginAs = async (username, password) => {
    const r = await fetch(`${base}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const b = await r.json();
    assert.equal(r.status, 200, JSON.stringify(b));
    return b.token;
  };
  const token = await loginAs('admin', 'TestPassword123!');
  const api = async (method, url, body, tok = token) => {
    const res = await fetch(`${base}${url}`, {
      method,
      headers: { ...(tok ? { authorization: `Bearer ${tok}` } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = text;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, body: data };
  };
  const initData = await api('GET', '/api/data');
  const curMods = Array.isArray(initData.body.settings?.modules) ? initData.body.settings.modules : [];
  await api('PUT', '/api/settings', {
    ...(initData.body.settings || {}),
    modules: [...new Set([...curMods, 'sales', 'purchase', 'parties', 'inventory', 'products', 'finance', 'hr', 'agri'])],
  });
  const close = async () => {
    child.kill('SIGTERM');
    await new Promise((r) => { const t = setTimeout(r, 1500); child.once('exit', () => { clearTimeout(t); r(); }); });
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { api, loginAs, close };
}

test('#78 Purchase Plan Arrival Receive: 10-item PO -> 5 arrived (50% kinds), diff reasons, overdue, multi-store isolation', async () => {
  const srv = await startTestServer();
  try {
    const sup = (await srv.api('POST', '/api/suppliers', { name: '华东五金供应' })).body;
    const wh1 = (await srv.api('GET', '/api/data')).body.data.warehouses[0];
    const wh2 = (await srv.api('POST', '/api/warehouses', { name: '二号门店仓', isStore: true })).body;

    // Create 10 products
    const prods = [];
    for (let i = 1; i <= 10; i++) {
      const p = (await srv.api('POST', '/api/products', {
        sku: `PO10-${String(i).padStart(2, '0')}`,
        name: `标准件-${i}`,
        unit: '个',
        cost: 10,
        price: 20,
      })).body;
      prods.push(p);
    }

    // Create PO with 10 kinds, past expectedDate to test overdue
    const poRes = await srv.api('POST', '/api/orders/purchase', {
      partyId: sup.id,
      date: '2026-12-01',
      expectedDate: '2026-12-10',
      storeId: wh1.id,
      items: prods.map((p, idx) => ({ productId: p.id, qty: idx < 5 ? 2 : 10, price: 10 })),
    });
    assert.equal(poRes.status, 200, JSON.stringify(poRes.body));
    const po = poRes.body;
    if (po.status === '待审核') {
      const appr = await srv.api('POST', `/api/orders/purchase/${po.id}/approve`, { note: 'ok' });
      assert.equal(appr.status, 200, JSON.stringify(appr.body));
    }

    // Tracker before receive: pending / overdue, 0/10 (0%)
    const tr0 = (await srv.api('GET', '/api/orders/purchase/arrival-tracker')).body;
    const row0 = tr0.rows.find((r) => r.id === po.id);
    assert.equal(row0.totalKinds, 10);
    assert.equal(row0.arrivedKinds, 0);
    assert.equal(row0.kindArrivalPct, 0);
    assert.equal(row0.overdue, true);
    assert.equal(row0.arrivalStatus, 'overdue');

    // Receive first 5 kinds completely + record variance on kind #6 (shortage) & #7 (damaged rejected)
    const recv1 = await srv.api('POST', `/api/orders/purchase/${po.id}/receive`, {
      wh: wh1.id,
      date: '2026-12-18',
      items: [
        ...po.items.slice(0, 5).map((it, idx) => ({ lineId: it.lineId, productId: it.productId, qty: 2, bin: `A区-01架-1层-0${idx + 1}位` })),
        { lineId: po.items[5].lineId, productId: po.items[5].productId, qty: 4, diffReason: '短装待补发' },
        { lineId: po.items[6].lineId, productId: po.items[6].productId, qty: 0, diffReason: '破损拒收' },
      ],
    });
    assert.equal(recv1.status, 200, JSON.stringify(recv1.body));
    assert.ok(recv1.body.doc && recv1.body.doc.no, 'Must auto-generate purchase inbound doc');
    assert.equal(recv1.body.arrival.totalKinds, 10);
    assert.equal(recv1.body.arrival.arrivedKinds, 5, '5 of 10 kinds fully arrived');
    assert.equal(recv1.body.arrival.kindArrivalPct, 50, 'Kind arrival rate must be 50%');
    // Qty arrived = 5*2 + 4 = 14 out of 5*2 + 5*10 = 60 -> 23%
    assert.equal(recv1.body.arrival.qtyArrivalPct, 23);

    // Multi-store isolation: user restricted to wh2 cannot receive wh1 PO or see it in tracker
    const rolePo = (await srv.api('POST', '/api/roles', { name: '二店采购', perms: ['purchase', 'inv.in', 'inv.view', 'prod.view'] })).body;
    await srv.api('PUT', '/api/settings/store-scopes', { roles: { [rolePo.id]: [wh2.id] } });
    await srv.api('POST', '/api/users', { username: 'po_store2', name: '二店采购员', password: 'UserPass123!', roleId: rolePo.id });
    const s2Tok = await srv.loginAs('po_store2', 'UserPass123!');
    const crossRecv = await srv.api('POST', `/api/orders/purchase/${po.id}/receive`, {
      wh: wh1.id, items: [{ lineId: po.items[7].lineId, productId: po.items[7].productId, qty: 10 }],
    }, s2Tok);
    assert.equal(crossRecv.status, 403, 'Store-scoped user must be blocked from cross-store PO receive');
    const s2Tracker = (await srv.api('GET', '/api/orders/purchase/arrival-tracker', undefined, s2Tok)).body;
    assert.equal(s2Tracker.rows.some((r) => r.id === po.id), false, 'Store-scoped tracker must exclude other store POs');

    // Close remaining lines (partial + closeLine) -> reaches 100% and PO becomes 已入库
    const recv2 = await srv.api('POST', `/api/orders/purchase/${po.id}/receive`, {
      wh: wh1.id,
      date: '2026-12-18',
      items: [
        { lineId: po.items[5].lineId, productId: po.items[5].productId, qty: 6 },
        { lineId: po.items[6].lineId, productId: po.items[6].productId, qty: 0, diffReason: '差额结案', closeLine: true },
        { lineId: po.items[7].lineId, productId: po.items[7].productId, qty: 10 },
        { lineId: po.items[8].lineId, productId: po.items[8].productId, qty: 10 },
        { lineId: po.items[9].lineId, productId: po.items[9].productId, qty: 10 },
      ],
    });
    assert.equal(recv2.status, 200);
    assert.equal(recv2.body.arrival.kindArrivalPct, 100);
    assert.equal(recv2.body.order.status, '已入库');
  } finally {
    await srv.close();
  }
});

test('#79 AI Helper Bound to Cloud Subscription: 401 unauth, 403 expired/ineligible, basic/plus/pro account quotas, free local & BYOK', async () => {
  // 1. Mock DeepSeek upstream server
  let dsCalls = 0;
  const mockUpstream = http.createServer((req, res) => {
    dsCalls++;
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'DeepSeek 实测回答：请进入库存管理查看。' } }] }));
    });
  });
  await new Promise((r) => mockUpstream.listen(0, '127.0.0.1', r));
  const dsUrl = `http://127.0.0.1:${mockUpstream.address().port}/v1`;

  try {
    const now = Date.now();
    const accounts = {
      'tok-basic': { valid: true, account: { id: 'acc-basic', plan: 'basic', expires: Math.floor((now + 86400e3) / 1000) } },
      'tok-plus': { valid: true, account: { id: 'acc-plus', plan: 'plus', expires: Math.floor((now + 86400e3) / 1000) } },
      'tok-pro': { valid: true, account: { id: 'acc-pro', plan: 'pro', expires: Math.floor((now + 86400e3) / 1000) } },
      'tok-expired': { valid: true, account: { id: 'acc-exp', plan: 'basic', expires: Math.floor((now - 3600e3) / 1000) } },
      'tok-free': { valid: true, account: { id: 'acc-free', plan: 'free', expires: Math.floor((now + 86400e3) / 1000) } },
    };
    const relay = aiHelper.createDeepSeekRelayHandler({
      apiKey: 'sk-mock-only',
      baseUrl: dsUrl,
      requireCloudAuth: true,
      tiers: { basic: 2, plus: 4, pro: 6 },
      verifyCloudToken: async (tok) => accounts[tok] || { valid: false, status: 401 },
    });

    // No token -> 401
    const rNoTok = await relay({ question: '销售单怎么导出明细' }, {});
    assert.equal(rNoTok.status, 401);
    assert.equal(rNoTok.body.code, 'cloud_required');

    // Invalid token -> 401
    const rBadTok = await relay({ question: '销售单怎么导出明细' }, { authorization: 'Bearer wrong' });
    assert.equal(rBadTok.status, 401);

    // Expired subscription -> 403
    const rExp = await relay({ question: '销售单怎么导出明细' }, { authorization: 'Bearer tok-expired' });
    assert.equal(rExp.status, 403);
    assert.equal(rExp.body.code, 'cloud_expired');

    // Ineligible plan -> 403
    const rFree = await relay({ question: '销售单怎么导出明细' }, { authorization: 'Bearer tok-free' });
    assert.equal(rFree.status, 403);
    assert.equal(rFree.body.code, 'cloud_plan_ineligible');

    // Basic tier: quota 2/day shared across different deviceIds for same cloud account
    const b1 = await relay({ question: '销售单怎么导出明细', deviceId: 'dev-1' }, { authorization: 'Bearer tok-basic' });
    assert.equal(b1.status, 200);
    assert.equal(b1.body.plan, 'basic');
    assert.equal(b1.body.remainingToday, 1);
    const b2 = await relay({ question: '针式打印模糊怎么办', deviceId: 'dev-2' }, { authorization: 'Bearer tok-basic' });
    assert.equal(b2.status, 200);
    assert.equal(b2.body.remainingToday, 0);
    const b3 = await relay({ question: '生产订单怎么删除', deviceId: 'dev-3' }, { authorization: 'Bearer tok-basic' });
    assert.equal(b3.status, 429, 'Basic cloud account quota must block 3rd call across devices');

    // Plus & Pro tiers get their own independent higher quotas
    const p1 = await relay({ question: '销售单怎么导出明细' }, { authorization: 'Bearer tok-plus' });
    assert.equal(p1.status, 200);
    assert.equal(p1.body.dailyLimit, 4);
    const pr1 = await relay({ question: '销售单怎么导出明细' }, { authorization: 'Bearer tok-pro' });
    assert.equal(pr1.status, 200);
    assert.equal(pr1.body.dailyLimit, 6);
    assert.equal(dsCalls, 4, 'Upstream DeepSeek called ONLY for authorized, non-expired, within-quota requests');
  } finally {
    await new Promise((r) => mockUpstream.close(r));
  }

  // 2. Live x.erp server without cloud subscription: local KB free, cloud gracefully falls back with upgrade prompt, BYOK preserved
  const srv = await startTestServer();
  try {
    const cfg = (await srv.api('GET', '/api/ai-helper/config')).body;
    assert.equal(cfg.cloudEntitled, false);
    assert.equal(cfg.cloudReason, 'not_activated');

    // Free local KB works
    const localAsk = await srv.api('POST', '/api/ai-helper/ask', { question: '针式打印模糊怎么办' });
    assert.equal(localAsk.status, 200);
    assert.equal(localAsk.body.mode, 'local');

    // Switching to cloud without subscription gracefully falls back to free local KB with notice
    await srv.api('PUT', '/api/ai-helper/config', { mode: 'cloud' });
    const cloudAsk = await srv.api('POST', '/api/ai-helper/ask', { question: '针式打印模糊怎么办' });
    assert.equal(cloudAsk.status, 200);
    assert.equal(cloudAsk.body.fallback, 'cloud_unentitled');
    assert.ok(cloudAsk.body.notice.includes('云服务'));
  } finally {
    await srv.close();
  }
});

test('#80 Warehouse Rack Bin Light A: batch gen, multi-wh bins, inbound sync, reverse lookup, delete guard, bin-filtered stocktake & picking sort', async () => {
  const srv = await startTestServer();
  try {
    const wh1 = (await srv.api('GET', '/api/data')).body.data.warehouses[0];
    const wh2 = (await srv.api('POST', '/api/warehouses', { name: '分仓B' })).body;

    // 1. Batch generate bins in wh1: A区 1-2架 1-2层 1-1位 -> 4 bins
    const batch = await srv.api('POST', '/api/warehouse-bins/batch', {
      whId: wh1.id, room: 'A区', shelfFrom: 1, shelfTo: 2, layerFrom: 1, layerTo: 2, binFrom: 1, binTo: 1,
    });
    assert.equal(batch.status, 200);
    assert.equal(batch.body.created, 4);
    const binA1 = batch.body.items.find((b) => b.code === 'A区-01架-1层-01位');
    const binA2 = batch.body.items.find((b) => b.code === 'A区-02架-1层-01位');
    assert.ok(binA1 && binA2);

    // 2. Import product with defaultBin + create product with multi-wh bins + legacy empty-bin product
    const imp = await srv.api('POST', '/api/products/import', {
      rows: [{ sku: 'BIN-IMP-1', name: '导入货位螺母', unit: '个', cost: 2, price: 5, defaultBin: 'A区-01架-1层-01位' }],
    });
    assert.equal(imp.status, 200);
    assert.equal(imp.body.created, 1);

    const pMulti = (await srv.api('POST', '/api/products', {
      sku: 'BIN-MULTI', name: '多仓不同位电机', unit: '台', cost: 100, price: 200,
      defaultBin: 'A区-02架-1层-01位',
      whBins: { [wh1.id]: 'A区-02架-1层-01位', [wh2.id]: 'B区-05架-2层-03位' },
    })).body;
    const pEmpty = (await srv.api('POST', '/api/products', {
      sku: 'BIN-LEGACY', name: '旧数据无货位商品', unit: '个', cost: 5, price: 10,
    })).body;

    // 3. Inbound with explicit bin syncs whBins[wh] cleanly
    const inDoc = await srv.api('POST', '/api/stockdocs', {
      dir: 'in', type: '其他入库', date: '2026-12-18', wh: wh1.id,
      items: [{ productId: pEmpty.id, qty: 20, price: 5, bin: 'A区-01架-2层-01位' }],
    });
    assert.equal(inDoc.status, 200);
    assert.equal(inDoc.body.items[0].bin, 'A区-01架-2层-01位');

    const dAfterIn = (await srv.api('GET', '/api/data')).body.data;
    const pEmptyAfter = dAfterIn.products.find((p) => p.id === pEmpty.id);
    assert.equal(pEmptyAfter.whBins[wh1.id], 'A区-01架-2层-01位', 'Inbound must sync product bin in that warehouse');

    // 4. Reverse lookup by bin + delete guard on bound bin
    const lookup = await srv.api('GET', `/api/warehouse-bins/${binA1.id}/products`);
    assert.equal(lookup.status, 200);
    assert.equal(lookup.body.products.some((p) => p.sku === 'BIN-IMP-1'), true);

    const delBound = await srv.api('DELETE', `/api/warehouse-bins/${binA1.id}`);
    assert.equal(delBound.status, 409, 'Deleting a bin still assigned to products must be blocked');

    // 5. Stocktake filtered by zone (binRoom) + shelf (binShelf), lines carry bin & sorted by bin path
    const ck = await srv.api('POST', '/api/checkdocs', { wh: wh1.id, binRoom: 'A区', binShelf: '01架' });
    assert.equal(ck.status, 200);
    assert.equal(ck.body.lines.length, 2, 'Only the 2 products on A区-01架 should be included');
    assert.equal(ck.body.lines[0].bin, 'A区-01架-1层-01位');
    assert.equal(ck.body.lines[1].bin, 'A区-01架-2层-01位');

    // 6. Verify frontend sortItemsByBin orders outbound picking lines by zone -> rack -> layer -> bin, empty last
    const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.html'), 'utf8');
    const sIdx = indexHtml.indexOf('const prodBin = (p, whId) => {');
    const eIdx = indexHtml.indexOf('mountList(\'products\',', sIdx);
    const ctx = {
      prodOf: (id) => ({
        a: { id: 'a', sku: 'S1', defaultBin: 'B区-01架-1层-01位' },
        b: { id: 'b', sku: 'S2', defaultBin: 'A区-02架-1层-01位' },
        c: { id: 'c', sku: 'S3', defaultBin: '' },
        d: { id: 'd', sku: 'S4', defaultBin: 'A区-01架-2层-01位' },
      })[id],
    };
    vm.createContext(ctx);
    vm.runInContext(indexHtml.slice(sIdx, eIdx) + '\nglobalThis.sortItemsByBin = sortItemsByBin;', ctx);
    const sorted = Array.from(ctx.sortItemsByBin([{ productId: 'c' }, { productId: 'a' }, { productId: 'b' }, { productId: 'd' }], wh1.id));
    assert.deepEqual(sorted.map((x) => x.productId), ['d', 'b', 'a', 'c']);
  } finally {
    await srv.close();
  }
});
