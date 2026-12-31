import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const SERVER = path.join(ROOT, 'src', 'server.js');
const INDEX_HTML = path.join(ROOT, 'src', 'index.html');

async function startServer(t, { extraEnv = {} } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-lsw-test-'));
  const port = 49000 + Math.floor(Math.random() * 1500);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dataDir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      TZ: 'Asia/Shanghai',
      XERP_NO_DEMO: '1',
      XERP_STATS_URL: '',
      XERP_FEEDBACK_URL: '',
      XERP_CLOUD_URL: '',
      ...extraEnv,
    },
  });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d.toString(); });
  const stop = async () => {
    if (child.exitCode === null) {
      await new Promise(resolve => {
        child.once('exit', resolve);
        try { child.kill('SIGTERM'); } catch { resolve(); }
        setTimeout(() => { try { child.kill('SIGKILL'); } catch {} resolve(); }, 3000);
      });
    }
  };
  t.after(async () => {
    await stop();
    try { fs.rmSync(dataDir, { recursive: true, force: true }); } catch {}
  });
  let ready = false;
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) { ready = true; break; } } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(ready, `server failed to start: ${stderr}`);
  const req = async (method, p, body, token) => {
    const h = { 'Content-Type': 'application/json' };
    if (token) h.Authorization = 'Bearer ' + token;
    const res = await fetch(base + p, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
    const text = await res.text();
    let data = null;
    try { data = JSON.parse(text); } catch {}
    return { status: res.status, data, text };
  };
  const login = async (username, password) => {
    const r = await req('POST', '/api/login', { username, password });
    assert.equal(r.status, 200, `login ${username} failed: ${r.text}`);
    return r.data.token;
  };
  const adminToken = await login('admin', 'admin123');
  return { req, login, adminToken, dataDir, base, stop };
}

const todayStr = () => {
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

function loadClientHelpers({ db, ME, defaultWh = 'wh_main' }) {
  const html = fs.readFileSync(INDEX_HTML, 'utf8');
  const m = html.match(/function lowStockNotifyCfg\(\)[\s\S]*?(?=\nfunction invAlertCfg\(\))/);
  assert.ok(m, 'could not extract lowStock workbench helpers from index.html');
  const ctx = {
    db,
    ME,
    META: { defaultWh },
    isAdmin: () => ME?.role === 'admin',
  };
  vm.createContext(ctx);
  vm.runInContext(m[0], ctx);
  return ctx;
}

test('58-SKU batch inbound drafts: grouping, blank qty, idempotency, open-PO hint, manual submit & cost masking', async t => {
  const { req, login, adminToken } = await startServer(t);
  await req('PUT', '/api/settings', {
    modules: ['dashboard', 'inventory', 'products', 'purchase', 'parties', 'finance'],
    docApprove: { in: false, out: false },
  }, adminToken);

  const d0 = (await req('GET', '/api/data', undefined, adminToken)).data;
  const wh1 = d0.data.warehouses[0];
  const wh2Res = await req('POST', '/api/warehouses', { name: '分仓二' }, adminToken);
  assert.equal(wh2Res.status, 200, wh2Res.text);
  const wh2 = wh2Res.data;

  // Create categories and assign 分仓二 as default warehouse for 耗材
  assert.equal((await req('PUT', '/api/categories', { list: ['五金', '耗材'] }, adminToken)).status, 200);
  const catRuleRes = await req('PUT', '/api/settings', {
    categorySkuRules: {
      '耗材': { enabled: false, prefix: '', digits: 6, defaultWh: wh2.id },
    },
  }, adminToken);
  assert.equal(catRuleRes.status, 200, catRuleRes.text);

  // Seed 58 low-stock SKUs: 30 in 五金 (default wh1), 28 in 耗材 (default wh2)
  const createdIds = [];
  for (let i = 1; i <= 58; i++) {
    const isWh2 = i > 30;
    const pRes = await req('POST', '/api/products', {
      sku: `LSW-${String(i).padStart(3, '0')}`,
      name: `预警物料-${i}`,
      category: isWh2 ? '耗材' : '五金',
      unit: '件',
      stock: isWh2 ? 2 : 1,
      wh: isWh2 ? wh2.id : wh1.id,
      safety: 10,
      cost: 25.5,
    }, adminToken);
    assert.equal(pRes.status, 200, pRes.text);
    createdIds.push(pRes.data.id);
  }
  // 1 archived SKU (should be skipped and excluded from alerts)
  const archProd = (await req('POST', '/api/products', {
    sku: 'LSW-ARCH', name: '已停用物料', category: '五金', unit: '件', stock: 0, wh: wh1.id, safety: 10, cost: 10,
  }, adminToken)).data;
  assert.equal((await req('POST', `/api/catalog/products/${archProd.id}/archive`, { archived: true }, adminToken)).status, 200);

  // Open approved PO exceeding safety stock for SKU #1 — physical alert must STAY!
  const sup = (await req('POST', '/api/suppliers', { name: '测试供应商A' }, adminToken)).data;
  const poRes = await req('POST', '/api/orders/purchase', {
    partyId: sup.id,
    supplierId: sup.id,
    wh: wh1.id,
    date: todayStr(),
    items: [{ productId: createdIds[0], unit: '件', qty: 50, price: 25 }],
  }, adminToken);
  assert.equal(poRes.status, 200, poRes.text);
  const poStatus = poRes.data.status;
  if (poStatus === '待审核') {
    const app = await req('POST', `/api/orders/purchase/${poRes.data.id}/approve`, {}, adminToken);
    assert.equal(app.status, 200, app.text);
  }

  // Verify alert count includes SKU #1 (even with open PO qty=50) and excludes archived SKU
  const alerts0 = await req('GET', '/api/inventory/low-stock-alerts', undefined, adminToken);
  assert.equal(alerts0.status, 200);
  assert.equal(alerts0.data.count, 58);
  assert.ok(alerts0.data.items.some(x => x.id === createdIds[0]), 'SKU with open PO must remain in physical low-stock alerts');
  assert.ok(!alerts0.data.items.some(x => x.id === archProd.id), 'archived SKU must be excluded');

  // Snapshot before batch draft creation
  const beforeData = (await req('GET', '/api/data', undefined, adminToken)).data.data;
  const beforeDocCount = beforeData.stockDocs.length;
  const beforeFinanceCount = (beforeData.finance || []).length;

  // 1) Batch create grouped by default warehouse (58 active + 1 archived)
  const idemKey = 'batch-test-58-001';
  const gen1 = await req('POST', '/api/inventory/low-stock-inbound-drafts', {
    productIds: [...createdIds, archProd.id],
    groupMode: 'by_default',
    idempotencyKey: idemKey,
  }, adminToken);
  assert.equal(gen1.status, 200, gen1.text);
  assert.equal(gen1.data.reused, false);
  assert.equal(gen1.data.drafts.length, 2, 'should group into wh1 (30) and wh2 (28)');
  assert.equal(gen1.data.skipped.length, 1);
  assert.equal(gen1.data.skipped[0].id, archProd.id);

  const byWh = new Map(gen1.data.drafts.map(d => [d.payload.wh, d]));
  assert.equal(byWh.get(wh1.id).payload.items.length, 30);
  assert.equal(byWh.get(wh2.id).payload.items.length, 28);
  for (const d of gen1.data.drafts) {
    assert.equal(d.kind, 'inv.in');
    for (const it of d.payload.items) {
      assert.equal(it.qty, '', 'draft qty MUST stay blank');
      assert.equal(it.price, '', 'draft price MUST stay blank');
      assert.ok(it.suggestedGap > 0, 'suggestedGap should be > 0 for reference');
    }
  }

  // Verify ZERO stock/doc/finance side effects
  const midData = (await req('GET', '/api/data', undefined, adminToken)).data.data;
  assert.equal(midData.stockDocs.length, beforeDocCount);
  assert.equal((midData.finance || []).length, beforeFinanceCount);
  assert.equal(midData.products.find(p => p.id === createdIds[0]).stock, 1);

  // 2) Idempotency: repeat same key returns reused=true and identical draft IDs
  const genDup = await req('POST', '/api/inventory/low-stock-inbound-drafts', {
    productIds: [...createdIds],
    groupMode: 'by_default',
    idempotencyKey: idemKey,
  }, adminToken);
  assert.equal(genDup.status, 200);
  assert.equal(genDup.data.reused, true);
  assert.deepEqual(genDup.data.drafts.map(d => d.id).sort(), gen1.data.drafts.map(d => d.id).sort());

  // 3) Single warehouse mode
  const genSingle = await req('POST', '/api/inventory/low-stock-inbound-drafts', {
    productIds: [createdIds[0], createdIds[31]],
    groupMode: 'single_wh',
    whId: wh2.id,
    idempotencyKey: 'batch-single-002',
  }, adminToken);
  assert.equal(genSingle.status, 200);
  assert.equal(genSingle.data.drafts.length, 1);
  assert.equal(genSingle.data.drafts[0].payload.wh, wh2.id);
  assert.equal(genSingle.data.drafts[0].payload.items.length, 2);

  // 4) Non-admin scoped to wh2 WITHOUT inv.cost: 403 on wh1, 200 on wh2, cost masked on inv.in draft
  const roleRes = await req('POST', '/api/roles', {
    name: '分仓仓管无成本',
    perms: ['dashboard', 'inv.view', 'inv.in', 'prod.view'],
  }, adminToken);
  assert.equal(roleRes.status, 200, roleRes.text);
  const staffRes = await req('POST', '/api/users', {
    username: 'wh2_nocost',
    name: '分仓员',
    password: 'Password123!',
    roleId: roleRes.data.id,
  }, adminToken);
  assert.equal(staffRes.status, 200, staffRes.text);
  assert.equal((await req('PUT', '/api/settings/wh-scopes', {
    roles: {},
    users: { [staffRes.data.id]: { mode: 'selected', whIds: [wh2.id], defaultWh: wh2.id } },
  }, adminToken)).status, 200);
  const staffTok = await login('wh2_nocost', 'Password123!');

  const denyWh1 = await req('POST', '/api/inventory/low-stock-inbound-drafts', {
    productIds: [createdIds[31]],
    groupMode: 'single_wh',
    whId: wh1.id,
  }, staffTok);
  assert.equal(denyWh1.status, 403);

  const okWh2 = await req('POST', '/api/inventory/low-stock-inbound-drafts', {
    productIds: [createdIds[31]],
    groupMode: 'single_wh',
    whId: wh2.id,
  }, staffTok);
  assert.equal(okWh2.status, 200, okWh2.text);

  // Save a draft containing price via POST /api/order-drafts as inv.in -> must mask price for staff without inv.cost
  const pricedDraft = await req('POST', '/api/order-drafts', {
    kind: 'inv.in',
    title: '含价草稿',
    payload: { wh: wh2.id, items: [{ productId: createdIds[31], unit: '件', qty: 5, price: 99.9 }] },
  }, staffTok);
  assert.equal(pricedDraft.status, 200, pricedDraft.text);
  assert.equal(pricedDraft.data.payload._priceMasked, true);
  assert.equal('price' in pricedDraft.data.payload.items[0], false);
  const staffData = (await req('GET', '/api/data', undefined, staffTok)).data.data;
  const fetchedDraft = staffData.orderDrafts.find(x => x.id === pricedDraft.data.id);
  assert.ok(fetchedDraft);
  assert.equal(fetchedDraft.payload._priceMasked, true);
  assert.equal('price' in fetchedDraft.payload.items[0], false);

  // 5) Manual submit updates physical stock & DELETE cleans draft
  const draftToSubmit = genSingle.data.drafts[0];
  const docRes = await req('POST', '/api/stockdocs', {
    dir: 'in',
    type: '采购入库',
    wh: wh2.id,
    date: todayStr(),
    items: [{ productId: createdIds[31], unit: '件', qty: 12, price: 25 }],
  }, adminToken);
  assert.equal(docRes.status, 200, docRes.text);
  const delRes = await req('DELETE', `/api/order-drafts/${draftToSubmit.id}`, { version: draftToSubmit.version }, adminToken);
  assert.equal(delRes.status, 200, delRes.text);

  const afterData = (await req('GET', '/api/data', undefined, adminToken)).data.data;
  assert.equal(afterData.products.find(p => p.id === createdIds[31]).wh[wh2.id], 14, '2 + 12 = 14');
  assert.ok(!afterData.orderDrafts.some(d => d.id === draftToSubmit.id), 'draft deleted after submit');
});

test('low-stock alert recipient & warehouse scope filtering with exact FE/BE parity', async t => {
  const { req, login, adminToken } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['dashboard', 'inventory', 'products', 'purchase'] }, adminToken);
  const d0 = (await req('GET', '/api/data', undefined, adminToken)).data;
  const wh1 = d0.data.warehouses[0];
  const wh2 = (await req('POST', '/api/warehouses', { name: '分仓二' }, adminToken)).data;

  // 3 SKUs in wh1, 2 SKUs in wh2
  for (let i = 1; i <= 3; i++) {
    assert.equal((await req('POST', '/api/products', { sku: `W1-${i}`, name: `主仓低库存${i}`, unit: '件', stock: 1, wh: wh1.id, safety: 10 }, adminToken)).status, 200);
  }
  for (let i = 1; i <= 2; i++) {
    assert.equal((await req('POST', '/api/products', { sku: `W2-${i}`, name: `分仓低库存${i}`, unit: '件', stock: 2, wh: wh2.id, safety: 10 }, adminToken)).status, 200);
  }

  const rStaff = (await req('POST', '/api/roles', { name: '仓储查看员', perms: ['dashboard', 'inv.view', 'prod.view'] }, adminToken)).data;
  const whStaff = (await req('POST', '/api/users', { username: 'wh_staff', name: '分仓员工', password: 'Password123!', roleId: rStaff.id }, adminToken)).data;
  const otherStaff = (await req('POST', '/api/users', { username: 'other_staff', name: '其他员工', password: 'Password123!', roleId: rStaff.id }, adminToken)).data;
  assert.equal((await req('PUT', '/api/settings/wh-scopes', {
    roles: {},
    users: { [whStaff.id]: { mode: 'selected', whIds: [wh2.id], defaultWh: wh2.id } },
  }, adminToken)).status, 200);

  const whTok = await login('wh_staff', 'Password123!');
  const othTok = await login('other_staff', 'Password123!');

  const checkParity = async (label, tok, expectedCount, expectedWhIds = null) => {
    const dataResp = (await req('GET', '/api/data', undefined, tok)).data;
    const api = (await req('GET', '/api/inventory/low-stock-alerts', undefined, tok)).data;
    const vmCtx = loadClientHelpers({ db: { ...dataResp.data, settings: dataResp.settings }, ME: dataResp.user, defaultWh: wh1.id });
    const feItems = vmCtx.effectiveLowStockAlerts();
    assert.equal(api.count, expectedCount, `${label}: BE count`);
    assert.equal(feItems.length, expectedCount, `${label}: FE count`);
    assert.deepEqual(Array.from(feItems, x => x.id).sort(), Array.from(api.items, x => x.id).sort(), `${label}: FE/BE item IDs must match`);
    if (expectedWhIds !== null) {
      assert.deepEqual(dataResp.settings.lowStockAlertNotifyConfig.whIds, expectedWhIds, `${label}: safe whIds`);
    }
    return { api, data: dataResp.data, settings: dataResp.settings };
  };

  // Case 1: default OFF
  await checkParity('default-admin', adminToken, 5);
  await checkParity('default-whStaff', whTok, 2);
  await checkParity('default-otherStaff', othTok, 5);

  // Case 2: enabled selected recipient = wh_staff, whIds = [wh2]
  assert.equal((await req('PUT', '/api/settings', {
    lowStockAlertNotifyConfig: { enabled: true, recipientMode: 'selected', roleIds: [], userIds: [whStaff.id], whIds: [wh2.id] },
  }, adminToken)).status, 200);
  await checkParity('selected-whStaff', whTok, 2);
  const othRes = await checkParity('selected-otherStaff', othTok, 0);
  assert.equal(othRes.api.matchedRecipient, false);
  // Filter-only: other_staff can still browse products normally!
  assert.equal(othRes.data.products.length, 5, 'alert filter must NOT revoke product read access');

  // Case 3: non-overlapping warehouse filter (recipientMode='all', whIds=[wh1])
  assert.equal((await req('PUT', '/api/settings', {
    lowStockAlertNotifyConfig: { enabled: true, recipientMode: 'all', roleIds: [], userIds: [], whIds: [wh1.id] },
  }, adminToken)).status, 200);
  const whNoOverlap = await checkParity('no-overlap-whStaff', whTok, 0, []);
  assert.equal(whNoOverlap.settings.lowStockAlertNotifyConfig.whFilterActive, true);
  await checkParity('no-overlap-admin', adminToken, 3);
  await checkParity('no-overlap-otherStaff', othTok, 3);
});

test('dashboard main titles, XSS escaping, backup/restore, and inventory_lite compatibility', async t => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const CODE = 'XP-LSWT-LITE-2026';
  const mockSrv = http.createServer((req, res) => {
    let raw = '';
    req.on('data', c => { raw += c; });
    req.on('end', () => {
      const b = JSON.parse(raw || '{}');
      const payload = JSON.stringify({ installId: String(b.installId || '').toLowerCase(), feature: 'mod_inventory_lite', code: CODE, issuedAt: new Date().toISOString() });
      const sig = crypto.sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64');
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, feature: 'mod_inventory_lite', payload, sig }));
    });
  });
  await new Promise(r => mockSrv.listen(0, '127.0.0.1', r));
  t.after(() => mockSrv.close());

  const { req, adminToken } = await startServer(t, {
    extraEnv: {
      XERP_FEATURE_PUBKEY: publicKey,
      XERP_REDEEM_URL: `http://127.0.0.1:${mockSrv.address().port}/redeem`,
    },
  });

  // Static XSS escaping check for both dashboard title render sites
  const html = fs.readFileSync(INDEX_HTML, 'utf8');
  assert.ok(html.includes('<div class="dash-cc-title">${esc(centerTitle)}</div>'), 'dash-cc-title must escape centerTitle');
  assert.ok(html.includes('id="dashClassicMainTitle"') && html.includes('${esc(typeof dashboardMainTitle'), 'dashClassicMainTitle must escape title');

  // Set custom titles + alert notify config
  const titleRes = await req('PUT', '/api/settings', {
    dashboardTitles: { warehouse: '测试仓储看板', business: '测试经营看板' },
    lowStockAlertNotifyConfig: { enabled: true, recipientMode: 'all', roleIds: [], userIds: [], whIds: [] },
  }, adminToken);
  assert.equal(titleRes.status, 200, titleRes.text);
  const s1 = (await req('GET', '/api/data', undefined, adminToken)).data.settings;
  const vm1 = loadClientHelpers({ db: { settings: s1, products: [], warehouses: [] }, ME: { id: 'u1', role: 'admin' } });
  assert.equal(vm1.dashboardMainTitle(true), '测试仓储看板');
  assert.equal(vm1.dashboardMainTitle(false), '测试经营看板');

  // Backup and restore preserve both settings
  const bak = await req('GET', '/api/backup', undefined, adminToken);
  assert.equal(bak.status, 200);
  assert.equal(bak.data.settings.dashboardTitles.warehouse, '测试仓储看板');
  assert.equal(bak.data.settings.lowStockAlertNotifyConfig.enabled, true);

  // Reset titles
  assert.equal((await req('PUT', '/api/settings', { dashboardTitles: null }, adminToken)).status, 200);
  const sReset = (await req('GET', '/api/data', undefined, adminToken)).data.settings;
  const vmReset = loadClientHelpers({ db: { settings: sReset, products: [], warehouses: [] }, ME: { id: 'u1', role: 'admin' } });
  assert.equal(vmReset.dashboardMainTitle(true), '仓储运营总控中心');
  assert.equal(vmReset.dashboardMainTitle(false), '经营运营总控中心');

  // Restore brings back custom titles & notify config
  const restRes = await req('POST', '/api/restore', bak.data, adminToken);
  assert.equal(restRes.status, 200, restRes.text);
  const sAfter = (await req('GET', '/api/data', undefined, adminToken)).data.settings;
  assert.equal(sAfter.dashboardTitles.warehouse, '测试仓储看板');
  assert.equal(sAfter.lowStockAlertNotifyConfig.enabled, true);

  // Activate inventory_lite and verify new endpoints work while hidden modules remain 403
  const red = await req('POST', '/api/settings/redeem', { code: CODE }, adminToken);
  assert.equal(red.status, 200, red.text);
  assert.equal(red.data.workspaceProfile?.id, 'inventory_lite');
  assert.equal((await req('GET', '/api/orders/sales', undefined, adminToken)).status, 403);
  assert.equal((await req('POST', '/api/finance', {}, adminToken)).status, 403);

  const p = (await req('POST', '/api/products', { sku: 'LITE-001', name: '精简模式预警品', unit: '件', stock: 1, safety: 10 }, adminToken)).data;
  assert.ok(p.id);
  const liteAlerts = await req('GET', '/api/inventory/low-stock-alerts', undefined, adminToken);
  assert.equal(liteAlerts.status, 200);
  assert.equal(liteAlerts.data.count, 1);

  const liteDraft = await req('POST', '/api/inventory/low-stock-inbound-drafts', {
    productIds: [p.id],
    groupMode: 'by_default',
  }, adminToken);
  assert.equal(liteDraft.status, 200, liteDraft.text);
  assert.equal(liteDraft.data.drafts.length, 1);
  assert.equal(liteDraft.data.drafts[0].payload.items[0].qty, '');
});

test('Branch 2 (Z 20:49): 501-item batch limit preserves remaining item, and atomic draft-to-stockdoc conversion supports failure recovery & dedup', async t => {
  const { req, adminToken } = await startServer(t);
  const d0 = (await req('GET', '/api/data', undefined, adminToken)).data;
  const wh1 = d0.data.warehouses[0];

  // Seed 501 low-stock products quickly via backup/restore
  const bak = (await req('GET', '/api/backup', undefined, adminToken)).data;
  const ids = [];
  for (let i = 1; i <= 501; i++) {
    const id = `lsw501_${i}`;
    ids.push(id);
    bak.data.products.push({
      id,
      sku: `LSW-${String(i).padStart(3, '0')}`,
      name: `预警物料${i}`,
      unit: '件',
      stock: 0,
      safety: 5,
      cost: 10,
      price: 15,
      wh: { [wh1.id]: 0 },
    });
  }
  assert.equal((await req('POST', '/api/restore', bak, adminToken)).status, 200);

  // 501 WITHOUT allowPartialBatch -> 400 (0 drafts created)
  const rReject = await req('POST', '/api/inventory/low-stock-inbound-drafts', {
    productIds: ids,
    groupMode: 'single_wh',
    whId: wh1.id,
  }, adminToken);
  assert.equal(rReject.status, 400, rReject.text);
  assert.equal(rReject.data.code, 'LOW_STOCK_BATCH_LIMIT');
  assert.equal((await req('GET', '/api/order-drafts', undefined, adminToken)).data.length, 0);

  // 501 WITH allowPartialBatch: true -> 200, processes 500, preserves #501 in remainingProductIds!
  const rBatch1 = await req('POST', '/api/inventory/low-stock-inbound-drafts', {
    productIds: ids,
    allowPartialBatch: true,
    groupMode: 'single_wh',
    whId: wh1.id,
    idempotencyKey: 'b2-batch1-501',
  }, adminToken);
  assert.equal(rBatch1.status, 200, rBatch1.text);
  assert.equal(rBatch1.data.maxBatchSize, 500);
  assert.equal(rBatch1.data.requestedCount, 501);
  assert.equal(rBatch1.data.processedCount, 500);
  assert.equal(rBatch1.data.remainingCount, 1);
  assert.deepEqual(rBatch1.data.remainingProductIds, ['lsw501_501']);

  // Idempotent replay preserves exact response fields
  const rBatch1Replay = await req('POST', '/api/inventory/low-stock-inbound-drafts', {
    productIds: ids,
    allowPartialBatch: true,
    groupMode: 'single_wh',
    whId: wh1.id,
    idempotencyKey: 'b2-batch1-501',
  }, adminToken);
  assert.equal(rBatch1Replay.status, 200);
  assert.equal(rBatch1Replay.data.reused, true);
  assert.equal(rBatch1Replay.data.processedCount, 500);
  assert.deepEqual(rBatch1Replay.data.remainingProductIds, ['lsw501_501']);

  // Submit remaining #501 -> succeeds and creates draft for item 501!
  const rBatch2 = await req('POST', '/api/inventory/low-stock-inbound-drafts', {
    productIds: rBatch1.data.remainingProductIds,
    groupMode: 'single_wh',
    whId: wh1.id,
    idempotencyKey: 'b2-batch2-rem',
  }, adminToken);
  assert.equal(rBatch2.status, 200, rBatch2.text);
  assert.equal(rBatch2.data.processedCount, 1);
  assert.equal(rBatch2.data.remainingCount, 0);
  const draft501 = rBatch2.data.drafts[0];
  assert.equal(draft501.payload.items[0].productId, 'lsw501_501');

  // Atomic conversion failure recovery: invalid qty -> 400, 0 stockDocs created, draft STILL exists!
  const badConv = await req('POST', '/api/stockdocs', {
    dir: 'in',
    type: '采购入库',
    wh: wh1.id,
    date: todayStr(),
    sourceDraftId: draft501.id,
    sourceDraftVersion: draft501.version,
    idempotencyKey: 'draftconv-bad-501',
    items: [{ productId: 'lsw501_501', unit: '件', qty: -3, price: 10 }],
  }, adminToken);
  assert.equal(badConv.status, 400);
  const draftsAfterFail = (await req('GET', '/api/order-drafts', undefined, adminToken)).data;
  assert.ok(draftsAfterFail.some(d => d.id === draft501.id), 'draft MUST remain recoverable after failed saveStockDoc');

  // Valid atomic conversion -> 200, stockDoc created with sourceDraftId, AND draft atomically deleted!
  const okConv = await req('POST', '/api/stockdocs', {
    dir: 'in',
    type: '采购入库',
    wh: wh1.id,
    date: todayStr(),
    sourceDraftId: draft501.id,
    sourceDraftVersion: draft501.version,
    idempotencyKey: 'draftconv-ok-501',
    items: [{ productId: 'lsw501_501', unit: '件', qty: 5, price: 10 }],
  }, adminToken);
  assert.equal(okConv.status, 200, okConv.text);
  assert.equal(okConv.data.sourceDraftId, draft501.id);
  const draftsAfterOk = (await req('GET', '/api/order-drafts', undefined, adminToken)).data;
  assert.ok(!draftsAfterOk.some(d => d.id === draft501.id), 'draft MUST be atomically deleted after conversion');

  // Same idempotencyKey returns same stockDoc (no duplicate)
  const replaySameKey = await req('POST', '/api/stockdocs', {
    dir: 'in',
    type: '采购入库',
    wh: wh1.id,
    date: todayStr(),
    sourceDraftId: draft501.id,
    sourceDraftVersion: draft501.version,
    idempotencyKey: 'draftconv-ok-501',
    items: [{ productId: 'lsw501_501', unit: '件', qty: 5, price: 10 }],
  }, adminToken);
  assert.equal(replaySameKey.status, 200);
  assert.equal(replaySameKey.data.id, okConv.data.id);

  // Different idempotencyKey (e.g. second tab) attempting to convert same draft -> 409 DRAFT_ALREADY_CONVERTED!
  const dupTab = await req('POST', '/api/stockdocs', {
    dir: 'in',
    type: '采购入库',
    wh: wh1.id,
    date: todayStr(),
    sourceDraftId: draft501.id,
    sourceDraftVersion: draft501.version,
    idempotencyKey: 'draftconv-second-tab-501',
    items: [{ productId: 'lsw501_501', unit: '件', qty: 5, price: 10 }],
  }, adminToken);
  assert.equal(dupTab.status, 409, dupTab.text);
  assert.equal(dupTab.data.code, 'DRAFT_ALREADY_CONVERTED');
});
