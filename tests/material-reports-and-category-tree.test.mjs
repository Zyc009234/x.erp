import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const indexHtml = fs.readFileSync(path.join(rootDir, 'src/index.html'), 'utf8');

function extractFn(src, name) {
  const start = src.indexOf(`function ${name}(`);
  assert.ok(start !== -1, `Missing function ${name}`);
  let paren = 0, bodyStart = -1;
  for (let i = src.indexOf('(', start); i < src.length; i++) {
    if (src[i] === '(') paren++;
    else if (src[i] === ')') {
      paren--;
      if (paren === 0) { bodyStart = src.indexOf('{', i); break; }
    }
  }
  assert.ok(bodyStart !== -1, `Missing body for ${name}`);
  let depth = 0, inStr = '', esc = false;
  for (let i = bodyStart; i < src.length; i++) {
    const ch = src[i];
    if (esc) { esc = false; continue; }
    if (inStr) {
      if (ch === '\\') { esc = true; continue; }
      if (ch === inStr) inStr = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') { inStr = ch; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(start, i + 1);
    }
  }
  throw new Error(`Unclosed function ${name}`);
}

async function startServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-cat33-'));
  const port = 20300 + Math.floor(Math.random() * 400);
  const child = spawn(process.execPath, [path.join(rootDir, 'src/server.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_ADMIN_PASSWORD: 'TestPassword123!' },
    stdio: 'ignore',
  });
  const url = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${url}/api/ping`)).ok) { ready = true; break; } } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ready, 'server failed to start');
  const login = await (await fetch(`${url}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'TestPassword123!' }),
  })).json();
  const api = async (method, p, body) => {
    const r = await fetch(`${url}${p}`, {
      method,
      headers: { Authorization: `Bearer ${login.token}`, 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const initData = await api('GET', '/api/data');
  const curMods = Array.isArray(initData.body.settings?.modules) ? initData.body.settings.modules : [];
  await api('PUT', '/api/settings', {
    ...(initData.body.settings || {}),
    modules: [...new Set([...curMods, 'sales', 'purchase', 'parties', 'inventory', 'products', 'finance'])],
  });
  return {
    api,
    async close() {
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 150));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('33 major categories seed, multi-level paths, and lossless legacy category migration + PR line supplier', async () => {
  const srv = await startServer();
  try {
    // 1) Seed 33 standard industrial categories
    const seed = await srv.api('POST', '/api/categories/seed-33', {});
    assert.equal(seed.status, 200, JSON.stringify(seed.body));
    assert.ok(seed.body.categories.includes('01、黑色金属'));
    assert.ok(seed.body.categories.includes('21、通用设备及配件'));
    assert.ok(seed.body.categories.includes('27、工具'));
    assert.ok(seed.body.categories.includes('33、其他物资'));

    // 2) Create products with legacy Chinese-numeral path, flat coded subcategory, 3-level path, and custom flat
    const p1 = (await srv.api('POST', '/api/products', {
      sku: 'M2101', name: '行星减速器', unit: '台', cost: 500, price: 800, stock: 10,
      category: '二十一、通用设备及配件/210902-减速器',
    })).body;
    const p2 = (await srv.api('POST', '/api/products', {
      sku: 'M2701', name: '石工手锤', unit: '把', cost: 35, price: 60, stock: 20,
      category: '272304-石工工具',
    })).body;
    const p3 = (await srv.api('POST', '/api/products', {
      sku: 'M2702', name: '合金石工錾', unit: '把', cost: 80, price: 120, stock: 5,
      category: '27、工具/272304-石工工具/合金錾',
    })).body;
    const p4 = (await srv.api('POST', '/api/products', {
      sku: 'MCUST', name: '自定义杂项件', unit: '个', cost: 10, price: 15, stock: 4,
      category: '自定义杂项',
    })).body;
    assert.ok(p1.id && p2.id && p3.id && p4.id);

    // 3) Dry-run legacy migration preview
    const dry = await srv.api('POST', '/api/categories/migrate-legacy', { dryRun: true });
    assert.equal(dry.status, 200);
    assert.equal(dry.body.count, 2);
    assert.equal(dry.body.productCount, 2);
    assert.ok(dry.body.mappings.some((m) => m.from === '二十一、通用设备及配件/210902-减速器' && m.to === '21、通用设备及配件/210902-减速器'));
    assert.ok(dry.body.mappings.some((m) => m.from === '272304-石工工具' && m.to === '27、工具/272304-石工工具'));

    // 4) Execute lossless migration
    const mig = await srv.api('POST', '/api/categories/migrate-legacy', { dryRun: false, seed33: true });
    assert.equal(mig.status, 200);
    assert.equal(mig.body.changed, 2);

    const data = await srv.api('GET', '/api/data');
    const prods = data.body.data.products;
    const m1 = prods.find((x) => x.id === p1.id);
    const m2 = prods.find((x) => x.id === p2.id);
    const m3 = prods.find((x) => x.id === p3.id);
    const m4 = prods.find((x) => x.id === p4.id);
    assert.equal(m1.category, '21、通用设备及配件/210902-减速器');
    assert.equal(m1.stock, 10);
    assert.equal(m1.cost, 500);
    assert.equal(m2.category, '27、工具/272304-石工工具');
    assert.equal(m2.stock, 20);
    assert.equal(m3.category, '27、工具/272304-石工工具/合金錾');
    assert.equal(m4.category, '自定义杂项');

    // Second dry-run is idempotent (0 remaining)
    const dry2 = await srv.api('POST', '/api/categories/migrate-legacy', { dryRun: true });
    assert.equal(dry2.body.count, 0);

    // 5) Demand table PR creation with line-level supplierId
    const sup = (await srv.api('POST', '/api/suppliers', { name: '五金工具供应商' })).body;
    const pr = await srv.api('POST', '/api/purchase-requests', {
      purpose: '需求表导入测试',
      idempotencyKey: 'demand-pr-test-001',
      items: [{ productId: p2.id, unit: '把', qty: 15, estimatedPrice: 34.5, supplierId: sup.id, note: '急用' }],
    });
    assert.equal(pr.status, 200, JSON.stringify(pr.body));
    assert.equal(pr.body.items[0].supplierId, sup.id);
    assert.equal(pr.body.items[0].estimatedPrice, 34.5);
  } finally {
    await srv.close();
  }
});

test('cascading category path composition, opening import aliases, and top-category rollup reconciliation', () => {
  const topCatLine = indexHtml.split('\n').find((l) => l.startsWith('const topCatOf ='));
  const importColsStart = indexHtml.indexOf('const IMPORT_COLS =');
  const importColsEnd = indexHtml.indexOf('function loadXLSX()', importColsStart);
  const ctx = {
    today: () => '2026-12-18',
    META: { defaultWh: 'w1' },
    db: {
      checkDocs: [
        { id: 'c1', date: '2026-12-10', postDate: '2026-12-10', wh: 'w1', status: '已完成', lines: [{ productId: 'p1', counted: 9 }, { productId: 'p2', counted: 21 }] },
        { id: 'c0', date: '2026-11-01', postDate: '2026-11-01', wh: 'w1', status: '已完成', lines: [{ productId: 'p1', counted: 12 }] },
      ],
    },
    stockSummary: (from) => {
      const isYtd = from.endsWith('-01-01');
      return [
        { p: { id: 'p1', sku: 'M2101', name: '减速器', category: '21、通用设备及配件/210902-减速器', unit: '台' }, beginQ: isYtd ? 5 : 8, beginA: isYtd ? 2500 : 4000, inQ: isYtd ? 15 : 4, inA: isYtd ? 7500 : 2000, outQ: isYtd ? 10 : 2, outA: isYtd ? 5000 : 1000, endQ: 10, endA: 5000 },
        { p: { id: 'p2', sku: 'M2701', name: '石工手锤', category: '27、工具/272304-石工工具', unit: '把' }, beginQ: isYtd ? 10 : 15, beginA: isYtd ? 350 : 525, inQ: isYtd ? 20 : 10, inA: isYtd ? 700 : 350, outQ: isYtd ? 10 : 5, outA: isYtd ? 350 : 175, endQ: 20, endA: 700 },
        { p: { id: 'p3', sku: 'M2702', name: '合金錾', category: '27、工具/272304-石工工具/合金錾', unit: '把' }, beginQ: isYtd ? 2 : 3, beginA: isYtd ? 160 : 240, inQ: isYtd ? 5 : 3, inA: isYtd ? 400 : 240, outQ: isYtd ? 2 : 1, outA: isYtd ? 160 : 80, endQ: 5, endA: 400 },
      ];
    },
    agingRows: () => [
      { p: { id: 'p1' }, age: 45 },
      { p: { id: 'p2' }, age: 12 },
      { p: { id: 'p3' }, age: 88 },
    ],
  };
  vm.createContext(ctx);
  vm.runInContext([
    topCatLine,
    extractFn(indexHtml, 'composeCategoryPath'),
    extractFn(indexHtml, 'rollupSummaryByTopCat'),
    extractFn(indexHtml, 'buildMaterialDetailSummary'),
    indexHtml.slice(importColsStart, importColsEnd),
    'this.topCatOf = topCatOf; this.IMPORT_COLS = IMPORT_COLS;',
  ].join('\n'), ctx);

  // 1) Cascading category path auto-parenting
  assert.equal(ctx.composeCategoryPath('27、工具', '272304-石工工具'), '27、工具/272304-石工工具');
  assert.equal(ctx.composeCategoryPath('27、工具', '272304-石工工具', '合金錾'), '27、工具/272304-石工工具/合金錾');
  assert.equal(ctx.composeCategoryPath('27、工具', '二十一、通用设备及配件/210902-减速器'), '二十一、通用设备及配件/210902-减速器');
  assert.equal(ctx.topCatOf('27、工具/272304-石工工具/合金錾'), '27、工具');
  assert.equal(ctx.topCatOf(''), '未分类');

  // 2) Opening import aliases cover user spreadsheet headers
  const aliasMap = new Map(ctx.IMPORT_COLS.map(([k, _l, al]) => [k, al]));
  assert.ok(aliasMap.get('sku').includes('物料号'));
  assert.ok(aliasMap.get('name').includes('物料描述'));
  assert.ok(aliasMap.get('stock').includes('年初库存'));
  assert.ok(aliasMap.get('stock').includes('期末账面'));
  assert.ok(aliasMap.get('cost').includes('单价'));
  assert.ok(aliasMap.get('category').includes('大类'));

  // 3) Material detail summary merges YTD + period + stock age + latest stocktake
  const detail = ctx.buildMaterialDetailSummary('2026-12-01', '2026-12-18', 'w1');
  assert.equal(detail.length, 3);
  const d1 = detail.find((r) => r.p.id === 'p1');
  assert.equal(d1.topCategory, '21、通用设备及配件');
  assert.equal(d1.yearBeginQ, 5);
  assert.equal(d1.cumInQ, 15);
  assert.equal(d1.cumOutQ, 10);
  assert.equal(d1.endQ, 10);
  assert.equal(d1.avgAgeDays, 45);
  assert.equal(d1.checkActual, 9);
  assert.equal(d1.checkDate, '2026-12-10');

  // 4) Top-category rollup reconciles 100% with detail rows
  const rolled = ctx.rollupSummaryByTopCat(detail);
  assert.equal(rolled.length, 2);
  const tools = rolled.find((g) => g.cat === '27、工具');
  assert.equal(tools.count, 2);
  assert.equal(tools.endQ, 25);
  assert.equal(tools.endA, 1100);
  const sumField = (arr, k) => arr.reduce((s, x) => s + x[k], 0);
  for (const k of ['beginQ', 'beginA', 'inQ', 'inA', 'outQ', 'outA', 'endQ', 'endA']) {
    assert.equal(sumField(rolled, k), sumField(detail, k), `Rollup mismatch on ${k}`);
  }

  // 5) Outbound detail export & demand table export/import hooks exist
  assert.match(indexHtml, /async function exportOutboundDetailList\(/);
  assert.match(indexHtml, /'领用部门'/);
  assert.match(indexHtml, /'领用人'/);
  assert.match(indexHtml, /async function exportDemandDetailList\(/);
  assert.match(indexHtml, /function importDemandModal\(/);
});
