import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src', 'index.html'), 'utf8');
const SERVER = path.join(ROOT, 'src', 'server.js');
const extract = (start, end) => {
  const s = HTML.indexOf(start);
  assert.ok(s >= 0, 'start not found: ' + start);
  const e = HTML.indexOf(end, s);
  assert.ok(e > s, 'end not found: ' + end);
  return HTML.slice(s, e);
};

async function startServer(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-todos-b1-'));
  const port = 40500 + Math.floor(Math.random() * 400);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [SERVER, '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_ADMIN_PASSWORD: 'TestPassword123!', XERP_STATS_URL: '', XERP_FEEDBACK_URL: '', XERP_CLOUD_URL: '' },
  });
  t.after(() => {
    try { child.kill('SIGTERM'); } catch {}
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
  });
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(base + '/api/ping'); if (r.ok) break; } catch {}
    await new Promise(r => setTimeout(r, 100));
  }
  const req = async (method, p, body, token = '') => {
    const r = await fetch(base + p, {
      method,
      headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, data: await r.json().catch(() => ({})) };
  };
  const login = await req('POST', '/api/login', { username: 'admin', password: 'TestPassword123!' });
  assert.equal(login.status, 200);
  return { req, token: login.data.token };
}

test('#249 purchaseUrl validation, role-based visibility, quick PATCH endpoint, import create/update & XSS guard', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports', 'dashboard'] }, token);

  // Reject javascript: / data: / invalid URL
  for (const bad of ['javascript:alert(1)', 'data:text/html,<script>', 'ftp://example.com/a', 'not-a-url', 'https://a.com/' + 'x'.repeat(500)]) {
    const r = await req('POST', '/api/products', { sku: 'BAD-' + Math.random().toString(36).slice(2, 6), name: '非法链接品', unit: '个', purchaseUrl: bad }, token);
    assert.equal(r.status, 400, `expected 400 for ${bad}`);
  }

  // Valid generic URLs (1688, Taobao, PDD, arbitrary vendor)
  const p1 = await req('POST', '/api/products', { sku: 'PU-1', name: '螺丝', unit: '个', cost: 1, price: 2, stock: 10, purchaseUrl: 'https://detail.1688.com/offer/12345.html' }, token);
  assert.equal(p1.status, 200);
  assert.equal(p1.data.purchaseUrl, 'https://detail.1688.com/offer/12345.html');

  // Create sales-only role (no purchase, no prod.edit, no inv.cost) vs purchase role
  const rSales = await req('POST', '/api/roles', { name: '纯销售', perms: ['sales', 'prod.view'] }, token);
  await req('POST', '/api/users', { username: 'u_sales', name: '纯销售员', roleId: rSales.data.id, password: 'Password123!' }, token);
  const tSales = (await req('POST', '/api/login', { username: 'u_sales', password: 'Password123!' })).data.token;

  const rBuy = await req('POST', '/api/roles', { name: '采购员', perms: ['purchase', 'prod.view'] }, token);
  await req('POST', '/api/users', { username: 'u_buy', name: '采购小王', roleId: rBuy.data.id, password: 'Password123!' }, token);
  const tBuy = (await req('POST', '/api/login', { username: 'u_buy', password: 'Password123!' })).data.token;

  // Sales-only cannot see or patch purchaseUrl
  const dSales = await req('GET', '/api/data', undefined, tSales);
  assert.equal(dSales.status, 200);
  const sProd = dSales.data.data.products.find(x => x.id === p1.data.id);
  assert.equal('purchaseUrl' in sProd, false, 'sales-only role must not see purchaseUrl');
  assert.equal((await req('PATCH', `/api/products/${p1.data.id}/purchase-url`, { purchaseUrl: 'https://evil.test' }, tSales)).status, 403);

  // Purchase role CAN view & PATCH purchaseUrl (e.g. switch to Taobao) & clear it
  const dBuy = await req('GET', '/api/data', undefined, tBuy);
  assert.equal(dBuy.data.data.products.find(x => x.id === p1.data.id).purchaseUrl, 'https://detail.1688.com/offer/12345.html');
  const patch1 = await req('PATCH', `/api/products/${p1.data.id}/purchase-url`, { purchaseUrl: 'https://item.taobao.com/item.htm?id=999' }, tBuy);
  assert.equal(patch1.status, 200);
  assert.equal(patch1.data.purchaseUrl, 'https://item.taobao.com/item.htm?id=999');
  assert.equal((await req('PATCH', `/api/products/${p1.data.id}/purchase-url`, { purchaseUrl: 'javascript:alert(1)' }, tBuy)).status, 400);

  // Import supports purchaseUrl column, rejects bad URL in preview, preserves existing URL when column absent
  const prevBad = await req('POST', '/api/products/import/preview', { rows: [{ _row: 2, sku: 'PU-BAD', name: '坏链接', unit: '个', purchaseUrl: 'javascript:void(0)' }] }, token);
  assert.equal(prevBad.data.canConfirm, false);
  const impOk = await req('POST', '/api/products/import', { rows: [{ _row: 2, sku: 'PU-2', name: '螺母', unit: '个', purchaseUrl: 'https://mobile.yangkeduo.com/goods.html?goods_id=1' }] }, token);
  assert.equal(impOk.status, 200);
  // Updating without purchaseUrl column keeps original link
  await req('POST', '/api/products/import', { rows: [{ _row: 2, sku: 'PU-2', name: '螺母升级', unit: '个' }], update: true }, token);
  const after = (await req('GET', '/api/data', undefined, token)).data.data.products.find(x => x.sku === 'PU-2');
  assert.equal(after.name, '螺母升级');
  assert.equal(after.purchaseUrl, 'https://mobile.yangkeduo.com/goods.html?goods_id=1');
});

test('#154 & #153 & #250: initAge bucket/date rollover across years, computeMaterialSummary parity, inventoryAlertConfig persistence & backup', async t => {
  const { req, token } = await startServer(t);
  await req('PUT', '/api/settings', { modules: ['inventory', 'products', 'reports', 'dashboard'] }, token);

  // Reject future initAgeDate or unknown bucket
  assert.equal((await req('POST', '/api/products', { sku: 'AG-BAD1', name: '坏日期', unit: '个', initAgeDate: '2099-01-01' }, token)).status, 400);
  assert.equal((await req('POST', '/api/products', { sku: 'AG-BAD2', name: '坏分档', unit: '个', initAgeBucket: '10年以上' }, token)).status, 400);

  // Create product with opening bucket 1-2年 -> server derives initAgeDate ~540 days ago
  const pBucket = await req('POST', '/api/products', { sku: 'AG-1', name: '老备件', unit: '个', cost: 100, stock: 5, initAgeBucket: '1-2年' }, token);
  assert.equal(pBucket.status, 200);
  assert.match(pBucket.data.initAgeDate, /^\d{4}-\d{2}-\d{2}$/);

  // Create product with explicit old base date (2023-06-01 -> >3 years old by 2026-12-29)
  const pOld = await req('POST', '/api/products', { sku: 'AG-OLD', name: '超期库存', unit: '个', cost: 50, stock: 4, initAgeDate: '2023-06-01' }, token);
  assert.equal(pOld.status, 200);

  // Cross-year rolling in material summary: as of 2026-12-29 pOld is 3年以上; as of 2024-06-01 it is 1年内!
  const ms2026 = await req('GET', '/api/reports/material-summary?from=2026-01-01&to=2026-12-29', undefined, token);
  assert.equal(ms2026.status, 200);
  const old2026 = ms2026.data.rows.find(r => r.sku === 'AG-OLD');
  assert.equal(old2026.age3YPlus, 200);
  assert.equal(old2026.ageSubTotal, 200);
  const b2026 = ms2026.data.rows.find(r => r.sku === 'AG-1');
  assert.equal(b2026.age1_2Y, 500);
  assert.equal(b2026.ageSubTotal, 500);

  // Alert config persistence, validation & backup/restore
  assert.equal((await req('PUT', '/api/settings', { inventoryAlertConfig: { staleDays: 3 } }, token)).status, 400);
  const cfgRes = await req('PUT', '/api/settings', {
    inventoryAlertConfig: { staleDays: 60, idleDays: 120, catStaleDays: { '电子元件': 45 }, whStaleDays: { w1: 30 } },
    dashboardCards: ['stock_value', 'aging_over_1y', 'stale_alert', 'low_stock'],
  }, token);
  assert.equal(cfgRes.status, 200);
  const backup = await req('GET', '/api/backup', undefined, token);
  assert.equal(backup.data.settings.inventoryAlertConfig.staleDays, 60);
  assert.ok(backup.data.settings.dashboardCards.includes('aging_over_1y'));
  await req('PUT', '/api/settings', { inventoryAlertConfig: null }, token);
  assert.equal((await req('GET', '/api/data', undefined, token)).data.settings.inventoryAlertConfig, undefined);
  assert.equal((await req('POST', '/api/restore', backup.data, token)).status, 200);
  const restored = (await req('GET', '/api/data', undefined, token)).data.settings;
  assert.equal(restored.inventoryAlertConfig.idleDays, 120);
  assert.equal(restored.inventoryAlertConfig.catStaleDays['电子元件'], 45);
  assert.equal(restored.inventoryAlertConfig.whStaleDays.w1, 30);
});

test('#246 collapsible category tree (default collapsed +/-) + uncategorized filter & #250/#154 agingRows frontend parity', () => {
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
  const ctx = vm.createContext({
    esc, URL,
    db: {
      settings: { inventoryAlertConfig: { staleDays: 60, idleDays: 150, catStaleDays: { '电子': 30 }, whStaleDays: {} } },
      products: [
        { id: 'p1', sku: 'S1', name: '当年品', category: '电子/IC', stock: 10, cost: 10, createdAt: '2026-10-01' },
        { id: 'p2', sku: 'S2', name: '老龄品', category: '五金/螺栓/M8', stock: 2, cost: 50, createdAt: '2026-10-01', initAgeDate: '2023-01-01' },
        { id: 'p3', sku: 'S3', name: '未归类品', category: '', stock: 3, cost: 20, createdAt: '2025-05-01' },
      ],
      stockLogs: [
        { productId: 'p1', kind: '采购入库', qty: 10, date: '2026-11-20', wh: 'w1' },
        { productId: 'p2', kind: '期初库存', qty: 2, date: '2026-12-01', wh: 'w1' },
      ],
    },
    today: () => '2026-12-29',
    sum: (a, f) => (a || []).reduce((s, x) => s + (+f(x) || 0), 0),
    logsByProduct: () => ({
      p1: [{ productId: 'p1', kind: '采购入库', qty: 10, date: '2026-11-20', wh: 'w1' }],
      p2: [{ productId: 'p2', kind: '期初库存', qty: 2, date: '2026-12-01', wh: 'w1' }],
    }),
    logWh: l => l.wh || 'w1',
    whQty: (p) => p.stock || 0,
    isTransferLog: () => false,
    normalizeSlashCat: s => { const v = String(s || '').trim(); return { valid: !!v, canonical: v }; },
    resolveCategory: s => { const v = String(s || '').trim(); return { path: v || '未分类', topCat: v ? v.split('/')[0] : '未分类', ambiguous: false, candidates: [] }; },
    topCatOf: s => { const v = String(s || '').trim(); return v ? v.split('/')[0] : '未分类'; },
  });
  vm.runInContext(extract('const catMatch =', '\nconst topCatOf ='), ctx);
  vm.runInContext(extract('const AGE_BUCKETS =', '\nfunction pageAging('), ctx);
  vm.runInContext('this.catMatch = catMatch; this.safeHttpUrl = safeHttpUrl;', ctx);

  // Collapsible tree: default collapsed hides level 2/3 children and shows + toggle + 未分类
  const exp = new Set();
  const collapsed = ctx.renderCollapsibleCatTree({
    catList: ['电子', '电子/IC', '五金', '五金/螺栓', '五金/螺栓/M8'],
    counts: new Map([['电子', 1], ['电子/IC', 1], ['五金', 1], ['五金/螺栓', 1], ['五金/螺栓/M8', 1]]),
    totalCount: 3, uncatCount: 1, activeCat: '', expandedSet: exp, prefix: 'pk',
  });
  assert.ok(collapsed.includes('未分类'));
  assert.ok(collapsed.includes('data-pk-toggle="五金"'));
  assert.ok(!collapsed.includes('>IC<'), 'level 2 should be collapsed by default');
  assert.ok(!collapsed.includes('>M8<'), 'level 3 should be collapsed by default');

  // Expand 五金 -> shows 螺栓; still hides M8 until 螺栓 expanded
  exp.add('五金');
  const mid = ctx.renderCollapsibleCatTree({
    catList: ['电子', '电子/IC', '五金', '五金/螺栓', '五金/螺栓/M8'],
    counts: new Map([['电子', 1], ['电子/IC', 1], ['五金', 1], ['五金/螺栓', 1], ['五金/螺栓/M8', 1]]),
    totalCount: 3, uncatCount: 1, activeCat: '', expandedSet: exp, prefix: 'pk',
  });
  assert.ok(mid.includes('螺栓'));
  assert.ok(!mid.includes('>M8<'));

  // catMatch supports 未分类 & __uncategorized__
  assert.equal(ctx.catMatch('', '未分类'), true);
  assert.equal(ctx.catMatch('', '__uncategorized__'), true);
  assert.equal(ctx.catMatch('电子/IC', '未分类'), false);

  // safeHttpUrl XSS defense
  assert.equal(ctx.safeHttpUrl('javascript:alert(1)'), '');
  assert.equal(ctx.safeHttpUrl('https://detail.1688.com/offer/1.html'), 'https://detail.1688.com/offer/1.html');

  // agingRows & summarizeAgingYearBuckets parity (#250 + #154 + #153)
  const rows = ctx.agingRows(null);
  const p1 = rows.find(r => r.p.id === 'p1');
  const p2 = rows.find(r => r.p.id === 'p2');
  const p3 = rows.find(r => r.p.id === 'p3');
  assert.equal(p1.stale, true, 'category override 电子=30 triggers stale at 39 days');
  assert.equal(p1.longIdle, false);
  assert.equal(p2.yAmounts[3], 100, 'initAgeDate 2023-01-01 rolls p2 into 3年以上');
  assert.equal(p2.estimated, false);
  assert.equal(p3.yAmounts[1], 60, 'createdAt 2025-05-01 falls into 1-2年');
  assert.equal(p3.longIdle, true);
  const sum = ctx.summarizeAgingYearBuckets(rows);
  assert.equal(sum.totalAmount, 260);
  assert.equal(sum.buckets[0].amount, 100);
  assert.equal(sum.buckets[1].amount, 60);
  assert.equal(sum.buckets[3].amount, 100);
});
