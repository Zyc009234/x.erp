import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');
const SERVER = fs.readFileSync(path.join(ROOT, 'src/server.js'), 'utf8');

function loadFrontendCatVm(categories = [], products = [], logs = []) {
  const s = HTML.lastIndexOf('<script>');
  const e = HTML.lastIndexOf('</script>');
  const mainScript = HTML.slice(s + 8, e);
  const catStart = mainScript.indexOf('const catBase =');
  const catEnd = mainScript.indexOf('const units =');
  assert.ok(catStart > 0 && catEnd > catStart, 'cat helper slice anchors found');

  const ssStart = mainScript.indexOf('const isTransferLog =');
  const ssEnd = mainScript.indexOf('function ledger(pid)');
  assert.ok(ssStart > 0 && ssEnd > ssStart, 'summary slice anchors found');

  const ctx = {
    db: { settings: { company: '测试账套', categories }, products, stockLogs: logs, checkDocs: [] },
    CATS: ['电子产品', '办公用品', '家居用品', '食品饮料'],
    META: { defaultWh: 'w1' },
    ME: { name: '管理员' },
    ui: { ssFrom: '2026-12-01', ssTo: '2026-12-31', ssWh: '', ssWhKind: 'all', ssByTopCat: true },
    lists: { ss: { last: null } },
    logsByProduct: () => {
      const m = {};
      for (const l of logs) (m[l.productId] ||= []).push(l);
      return m;
    },
    whQty: (p, wh) => wh ? ((p.wh && p.wh[wh]) || 0) : (p.stock || 0),
    today: () => '2026-12-28',
    fmtDate: dt => dt.toISOString().slice(0, 10),
    fmtTime: () => '2026-12-28 10:00',
    esc: x => String(x ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;'),
    sum: (arr, fn) => arr.reduce((a, x) => a + (+fn(x) || 0), 0),
    canMoney: () => true,
    multiWh: () => false,
    whName: () => '默认仓',
    agingRows: () => [],
    printFrame: () => {},
  };
  vm.createContext(ctx);
  vm.runInContext(mainScript.slice(catStart, catEnd), ctx);
  vm.runInContext(mainScript.slice(ssStart, ssEnd), ctx);
  vm.runInContext(
    'this.catPaths = catPaths; this.cats = cats; this.catFilterOpts = catFilterOpts; this.catMatch = catMatch; this.topCatOf = topCatOf; this.resolveCategory = resolveCategory; this.buildCatCtx = buildCatCtx;',
    ctx
  );
  return ctx;
}

function loadStandaloneTopCat() {
  const topCatLine = HTML.split('\n').find(l => l.startsWith('const topCatOf ='));
  assert.ok(topCatLine, 'single-line topCatOf found');
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(topCatLine + '\nthis.topCatOf = topCatOf;', ctx);
  return ctx.topCatOf;
}

function loadServerCatVm() {
  const stdStart = SERVER.indexOf('const STANDARD_33_CATS =');
  const stdEnd = SERVER.indexOf('function parseZhLeadingNum(', stdStart);
  const zhStart = SERVER.indexOf('function zhCatOrderNum(');
  const zhEnd = SERVER.indexOf('function rehomeCategoriesByPrefix(', zhStart);
  assert.ok(stdStart > 0 && stdEnd > stdStart && zhStart > 0 && zhEnd > zhStart);
  const ctx = {};
  vm.createContext(ctx);
  vm.runInContext(
    [
      SERVER.slice(stdStart, stdEnd),
      SERVER.slice(zhStart, zhEnd),
      'this.buildServerCategoryContext = buildServerCategoryContext;',
      'this.resolveServerCategory = resolveServerCategory;',
      'this.serverCategoryMatch = serverCategoryMatch;',
      'this.resolveServerTopCat = resolveServerTopCat;',
    ].join('\n'),
    ctx
  );
  return ctx;
}

test('Unified 3-level category resolver: 13+ formats have strict frontend/standalone/server parity and never corrupt legitimate special chars', () => {
  const configured = [
    '历史大类',
    '历史大类/中类',
    '历史大类/中类/小类',
    '工具',
    '设备/工具/专用',
    '大类A/中类1/通用',
    '大类B/中类2/通用',
    '二十七、工具',
    '坏//叶',
  ];
  const fe = loadFrontendCatVm(configured);
  const standaloneTopCat = loadStandaloneTopCat();
  const sv = loadServerCatVm();
  const feCtx = fe.buildCatCtx(configured, []);
  const svCtx = sv.buildServerCategoryContext(configured, []);

  // 13+ cases: [raw, expectedPath, expectedTop, expectedAmbiguous, expectedReason]
  const cases = [
    ['历史大类', '历史大类', '历史大类', false, 'explicit_top'],
    ['历史大类/中类', '历史大类/中类', '历史大类', false, 'canonical'],
    ['历史大类/中类/小类', '历史大类/中类/小类', '历史大类', false, 'canonical'],
    [' 历史大类 / 中类 / 小类 ', '历史大类/中类/小类', '历史大类', false, 'trimmed'],
    ['历史大类／中类／小类', '历史大类/中类/小类', '历史大类', false, 'legacy_sep'],
    ['历史大类 > 中类 > 小类', '历史大类/中类/小类', '历史大类', false, 'legacy_sep'],
    ['历史大类\\中类\\小类', '历史大类/中类/小类', '历史大类', false, 'legacy_sep'],
    ['小类', '历史大类/中类/小类', '历史大类', false, 'unique_leaf'],
    ['工具', '工具', '工具', false, 'explicit_top'],
    ['设备/工具/专用', '设备/工具/专用', '设备', false, 'canonical'],
    ['通用', '通用', '通用', true, 'ambiguous_leaf'],
    ['', '', '未分类', false, 'empty'],
    ['   ', '', '未分类', false, 'empty'],
    // Legitimate special chars NOT matching any known full path must NOT be rewritten
    ['尺寸>50mm', '尺寸>50mm', '尺寸>50mm', false, 'literal'],
    ['型号A\\B', '型号A\\B', '型号A\\B', false, 'literal'],
    ['电源／测试', '电源／测试', '电源／测试', false, 'literal'],
    ['设备/规格>100', '设备/规格>100', '设备', false, 'canonical'],
    // 2-digit coded legacy leaf & malformed slash legacy
    ['270104-剪刀', '二十七、工具/270104-剪刀', '二十七、工具', false, 'coded_prefix'],
    ['坏//叶', '坏//叶', '坏', false, 'malformed'],
  ];

  for (const [raw, expPath, expTop, expAmb, expReason] of cases) {
    const fr = fe.resolveCategory(raw, feCtx);
    const sr = sv.resolveServerCategory(raw, svCtx);
    assert.equal(fr.path, expPath, `FE path mismatch for ${JSON.stringify(raw)}`);
    assert.equal(fr.topCat, expTop, `FE topCat mismatch for ${JSON.stringify(raw)}`);
    assert.equal(fr.ambiguous, expAmb, `FE ambiguous mismatch for ${JSON.stringify(raw)}`);
    assert.equal(fr.reason, expReason, `FE reason mismatch for ${JSON.stringify(raw)}`);
    assert.equal(sr.path, expPath, `SV path mismatch for ${JSON.stringify(raw)}`);
    assert.equal(sr.topCat, expTop, `SV topCat mismatch for ${JSON.stringify(raw)}`);
    assert.equal(sr.ambiguous, expAmb, `SV ambiguous mismatch for ${JSON.stringify(raw)}`);
    assert.equal(sr.reason, expReason, `SV reason mismatch for ${JSON.stringify(raw)}`);
    assert.equal(fe.topCatOf(raw, configured), expTop, `FE topCatOf mismatch for ${JSON.stringify(raw)}`);
    assert.equal(standaloneTopCat(raw, configured), expTop, `Standalone topCatOf mismatch for ${JSON.stringify(raw)}`);
    assert.equal(sv.resolveServerTopCat(raw, configured, []), expTop, `SV resolveServerTopCat mismatch for ${JSON.stringify(raw)}`);
  }

  // Similar-prefix isolation at L1 / L2 / L3
  const isoFe = loadFrontendCatVm(['工具', '工具箱/塑料', '电子产品/手机', '电子产品/手机壳/玻璃', '历史大类', '历史大类二/中类/小类', 'A/B/C', 'A/B/C2']);
  const isoSv = loadServerCatVm();
  const isoSvCtx = isoSv.buildServerCategoryContext(['工具', '工具箱/塑料', '电子产品/手机', '电子产品/手机壳/玻璃', '历史大类', '历史大类二/中类/小类', 'A/B/C', 'A/B/C2'], []);
  const pairs = [
    ['工具箱/塑料', '工具', false],
    ['工具箱', '工具', false],
    ['电子产品/手机壳/玻璃', '电子产品/手机', false],
    ['电子产品/手机', '电子产品/手机', true],
    ['历史大类二/中类/小类', '历史大类', false],
    ['A/B/C2', 'A/B/C', false],
    ['A/B/C', 'A/B/C', true],
    ['', '未分类', true],
    ['   ', '未分类', true],
    ['设备/工具/专用', '工具', false],
    ['工具', '设备/工具', false],
    ['通用', '大类A', false],
    ['通用', '大类B', false],
  ];
  for (const [val, filt, exp] of pairs) {
    const ctxToUse = val === '设备/工具/专用' || val === '工具' || val === '通用' ? fe : isoFe;
    const sCtxToUse = val === '设备/工具/专用' || val === '工具' || val === '通用' ? svCtx : isoSvCtx;
    assert.equal(ctxToUse.catMatch(val, filt), exp, `FE catMatch(${val}, ${filt})`);
    assert.equal(sv.serverCategoryMatch(val, filt, sCtxToUse), exp, `SV catMatch(${val}, ${filt})`);
  }
});

test('Exact Codex repro: 5 legacy formats under 历史大类 (40件 / ¥200), same-name 工具 vs 设备/工具/专用, ambiguity, empty, old backup upgrade — full API + FE + Print + CSV/XLSX parity without silent mutation', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'reports'] });
  const wh1 = (await h.ok('GET', '/api/data')).data.warehouses[0].id;

  // Create canonical category tree + colliding explicit L1 + ambiguous candidates
  await h.ok('PUT', '/api/categories', {
    list: [
      '历史大类', '历史大类/中类', '历史大类/中类/小类',
      '工具', '设备/工具/专用',
      '大类A/中类1/通用', '大类B/中类2/通用',
    ],
  });

  // Create products with valid categories first, then inject legacy raw category strings via backup restore
  const pSpace = await h.ok('POST', '/api/products', { sku: 'LG1', name: '空格旧格式', category: '历史大类/中类/小类', unit: '件', cost: 5, price: 10, stock: 8 });
  const pFull = await h.ok('POST', '/api/products', { sku: 'LG2', name: '全角斜杠旧格式', category: '历史大类/中类/小类', unit: '件', cost: 5, price: 10, stock: 8 });
  const pGt = await h.ok('POST', '/api/products', { sku: 'LG3', name: '大于号旧格式', category: '历史大类/中类/小类', unit: '件', cost: 5, price: 10, stock: 8 });
  const pBack = await h.ok('POST', '/api/products', { sku: 'LG4', name: '反斜杠旧格式', category: '历史大类/中类/小类', unit: '件', cost: 5, price: 10, stock: 8 });
  const pLeaf = await h.ok('POST', '/api/products', { sku: 'LG5', name: '末级名旧格式', category: '历史大类/中类/小类', unit: '件', cost: 5, price: 10, stock: 8 });
  const pTool = await h.ok('POST', '/api/products', { sku: 'TL1', name: '显式工具', category: '工具', unit: '件', cost: 10, price: 20, stock: 3 });
  const pEquip = await h.ok('POST', '/api/products', { sku: 'EQ1', name: '设备专用工具', category: '设备/工具/专用', unit: '件', cost: 20, price: 40, stock: 2 });
  const pAmb = await h.ok('POST', '/api/products', { sku: 'AMB1', name: '歧义通用件', category: '通用', unit: '件', cost: 4, price: 8, stock: 5 });
  const pEmpty = await h.ok('POST', '/api/products', { sku: 'EMP1', name: '空分类件', category: '', unit: '件', cost: 3, price: 6, stock: 4 });
  const pSpecial = await h.ok('POST', '/api/products', { sku: 'SPC1', name: '合法特殊符号', category: '尺寸>50mm', unit: '件', cost: 2, price: 5, stock: 6 });

  const backup = await h.ok('GET', '/api/backup');
  const rawCats = new Map([
    [pSpace.id, ' 历史大类 / 中类 / 小类 '],
    [pFull.id, '历史大类／中类／小类'],
    [pGt.id, '历史大类 > 中类 > 小类'],
    [pBack.id, '历史大类\\中类\\小类'],
    [pLeaf.id, '小类'],
    [pEmpty.id, '   '],
  ]);
  for (const p of backup.data.products) {
    if (rawCats.has(p.id)) p.category = rawCats.get(p.id);
  }
  backup.legacyCategories = [...new Set([...(backup.legacyCategories || []), ...rawCats.values()])];
  const restored = await h.ok('POST', '/api/restore', backup);
  assert.ok(restored);

  // Verify NO silent migration of stored raw product.category values!
  const snap = await h.ok('GET', '/api/data');
  const byId = new Map(snap.data.products.map(p => [p.id, p]));
  for (const [pid, expRaw] of rawCats.entries()) {
    assert.equal(byId.get(pid).category, expRaw, `stored raw category must be preserved for ${pid}`);
  }
  assert.equal(byId.get(pSpecial.id).category, '尺寸>50mm');

  // Stocktake filter parity on real server API
  const ckL1 = await h.ok('POST', '/api/checkdocs', { category: '历史大类', wh: wh1 });
  assert.equal(ckL1.lines.length, 5, 'checkdoc L1 filter must return all 5 legacy products');
  const ckL2 = await h.ok('POST', '/api/checkdocs', { category: '历史大类/中类', wh: wh1 });
  assert.equal(ckL2.lines.length, 5, 'checkdoc L2 filter must return all 5 legacy products');
  const ckL3 = await h.ok('POST', '/api/checkdocs', { category: '历史大类/中类/小类', wh: wh1 });
  assert.equal(ckL3.lines.length, 5, 'checkdoc L3 filter must return all 5 legacy products');
  const ckTool = await h.ok('POST', '/api/checkdocs', { category: '工具', wh: wh1 });
  assert.deepEqual(ckTool.lines.map(l => l.productId), [pTool.id], 'checkdoc 工具 must exclude 设备/工具/专用');
  const ckEquip = await h.ok('POST', '/api/checkdocs', { category: '设备', wh: wh1 });
  assert.deepEqual(ckEquip.lines.map(l => l.productId), [pEquip.id]);
  const ckAmbA = await h.admin('POST', '/api/checkdocs', { category: '大类A', wh: wh1 });
  assert.equal(ckAmbA.status, 400, 'ambiguous 通用 must NOT match 大类A');
  const ckUn = await h.ok('POST', '/api/checkdocs', { category: '未分类', wh: wh1 });
  assert.deepEqual(ckUn.lines.map(l => l.productId), [pEmpty.id]);

  // Monthly & annual summary server API parity
  const y = new Date().getFullYear();
  const m = String(new Date().getMonth() + 1).padStart(2, '0');
  const lastDay = new Date(y, Number(m), 0).getDate();
  const from = `${y}-${m}-01`, to = `${y}-${m}-${String(lastDay).padStart(2, '0')}`;

  const msAll = await h.ok('GET', `/api/reports/material-summary?from=${from}&to=${to}`);
  const histGrp = msAll.byTopCat.find(g => g.topCat === '历史大类');
  assert.ok(histGrp, 'server monthly byTopCat must contain 历史大类');
  assert.equal(histGrp.itemCount, 5);
  assert.equal(histGrp.endQ, 40);
  assert.equal(histGrp.endA, 200);
  assert.equal(msAll.byTopCat.find(g => g.topCat === '工具').itemCount, 1);
  assert.equal(msAll.byTopCat.find(g => g.topCat === '设备').itemCount, 1);
  assert.equal(msAll.byTopCat.find(g => g.topCat === '未分类').itemCount, 1);
  assert.equal(msAll.byTopCat.find(g => g.topCat === '尺寸>50mm').itemCount, 1);
  assert.ok(msAll.ambiguousCategories.some(a => a.raw === '通用' && a.candidates.length === 2), 'server must flag ambiguous 通用');
  assert.equal(msAll.byTopCat.find(g => g.topCat === '通用').ambiguous, true);

  const msHist = await h.ok('GET', `/api/reports/material-summary?from=${from}&to=${to}&category=${encodeURIComponent('历史大类')}`);
  assert.equal(msHist.rows.length, 5);
  assert.equal(msHist.byTopCat.length, 1);
  assert.equal(msHist.byTopCat[0].endQ, 40);
  assert.equal(msHist.byTopCat[0].endA, 200);

  const yr = await h.ok('GET', `/api/reports/material-summary-year?year=${y}`);
  const curMo = yr.months.find(x => x.month === `${y}-${m}`);
  const yrHist = curMo.byTopCat.find(g => g.topCat === '历史大类');
  assert.ok(yrHist);
  assert.equal(yrHist.itemCount, 5);
  assert.equal(yrHist.endQ, 40);
  assert.equal(yrHist.endA, 200);
  assert.ok(yr.ambiguousCategories.some(a => a.raw === '通用' && a.candidates.length === 2));

  // Frontend VM parity: filter options, product filter, inventory filter, summary rollup, print & CSV/XLSX data
  const fe = loadFrontendCatVm(snap.settings.categories, snap.data.products, snap.data.stockLogs);
  fe.ui.ssFrom = from; fe.ui.ssTo = to;
  const opts = Array.from(fe.catFilterOpts());
  assert.ok(opts.includes('历史大类'));
  assert.ok(opts.includes('未分类'));
  assert.ok(!opts.includes('历史大类 > 中类 > 小类'), 'legacy sep alias must not pollute filter dropdown');

  assert.equal(snap.data.products.filter(p => fe.catMatch(p.category, '历史大类')).length, 5);
  assert.equal(snap.data.products.filter(p => fe.catMatch(p.category, '历史大类/中类')).length, 5);
  assert.equal(snap.data.products.filter(p => fe.catMatch(p.category, '历史大类/中类/小类')).length, 5);
  assert.equal(snap.data.products.filter(p => fe.catMatch(p.category, '工具')).length, 1);
  assert.equal(snap.data.products.filter(p => fe.catMatch(p.category, '设备')).length, 1);
  assert.equal(snap.data.products.filter(p => fe.catMatch(p.category, '未分类')).length, 1);
  assert.equal(snap.data.products.filter(p => fe.catMatch(p.category, '尺寸>50mm')).length, 1);

  const ssRows = fe.stockSummary(from, to, '');
  const ssHist = ssRows.filter(r => fe.catMatch(r.p.category, '历史大类'));
  assert.equal(ssHist.length, 5);
  assert.equal(ssHist.reduce((s, r) => s + r.endQ, 0), 40);
  assert.equal(ssHist.reduce((s, r) => s + r.endA, 0), 200);

  const gs = fe.rollupSummaryByTopCat(ssRows);
  const feHist = gs.find(g => g.cat === '历史大类');
  assert.ok(feHist);
  assert.equal(feHist.count, 5);
  assert.equal(feHist.endQ, 40);
  assert.equal(feHist.endA, 200);
  assert.equal(gs.find(g => g.cat === '工具').count, 1);
  assert.equal(gs.find(g => g.cat === '设备').count, 1);
  assert.equal(gs.find(g => g.cat === '通用').ambiguous, true);
  assert.equal(gs.find(g => g.cat === '未分类').count, 1);

  // Print HTML reconciliation
  const printed = fe.buildSsPrintBody(ssRows, { from, to, byTopCat: true, mo: true });
  assert.match(printed, /<b>历史大类<\/b><\/td><td class="r">5<\/td>[\s\S]*?<td class="r">40<\/td><td class="r">200\.00<\/td>/);
  assert.match(printed, /<b>通用<\/b>（需核对）/);
  assert.match(printed, /含多候选同名分类未自动归并，请人工核对/);

  // CSV/XLSX detail vs rollup reconciliation (sum of detail rows grouped by topCat matches rollup & server)
  const detailCsvRows = ssRows.map(r => ({
    topCat: fe.topCatOf(r.p.category),
    rawCat: r.p.category,
    endQ: r.endQ,
    endA: Number(r.endA.toFixed(2)),
  }));
  const histCsv = detailCsvRows.filter(x => x.topCat === '历史大类');
  assert.equal(histCsv.length, 5);
  assert.equal(histCsv.reduce((s, x) => s + x.endQ, 0), 40);
  assert.equal(histCsv.reduce((s, x) => s + x.endA, 0), 200);
  assert.equal(
    Number(detailCsvRows.reduce((s, x) => s + x.endA, 0).toFixed(2)),
    Number(gs.reduce((s, g) => s + g.endA, 0).toFixed(2)),
    'detail total amount must strictly equal rollup total amount'
  );

  // Category CRUD / merge / import regression still works alongside legacy products
  const imp = await h.ok('POST', '/api/categories/import', { rows: [{ path: '新大类/新中类/新小类' }], dryRun: false });
  assert.equal(imp.added, 3);
  const ren = await h.ok('PUT', '/api/categories', { rename: { from: '新大类/新中类/新小类', to: '工具/新小类' } });
  assert.ok(ren.categories.includes('工具/新小类'));
  const delParent = await h.admin('PUT', '/api/categories', { remove: '工具' });
  assert.equal(delParent.status, 400);
  const delLeaf = await h.ok('PUT', '/api/categories', { remove: '工具/新小类' });
  assert.ok(!delLeaf.categories.includes('工具/新小类'));
});

test('Old ledger upgrade with empty settings.categories resolves multi-segment product paths without silent mutation', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'reports'], categories: [] });
  const p1 = await h.ok('POST', '/api/products', { sku: 'OLD1', name: '旧主商品', category: '旧大类/中类/叶节点', unit: '件', cost: 10, stock: 5 });
  const p2 = await h.ok('POST', '/api/products', { sku: 'OLD2', name: '旧末级商品', category: '旧大类/中类/叶节点', unit: '件', cost: 10, stock: 5 });

  const backup = await h.ok('GET', '/api/backup');
  backup.settings.categories = []; // Simulate old ledger with no settings.categories
  backup.data.products.find(p => p.id === p2.id).category = '叶节点';
  await h.ok('POST', '/api/restore', backup);

  const after = await h.ok('GET', '/api/data');
  assert.equal(after.data.products.find(p => p.id === p2.id).category, '叶节点', 'raw value preserved');
  assert.equal(after.settings.categories.length, 0, 'settings.categories not mutated');

  const y = new Date().getFullYear();
  const m = String(new Date().getMonth() + 1).padStart(2, '0');
  const lastDay = new Date(y, Number(m), 0).getDate();
  const ms = await h.ok('GET', `/api/reports/material-summary?from=${y}-${m}-01&to=${y}-${m}-${String(lastDay).padStart(2, '0')}`);
  const grp = ms.byTopCat.find(g => g.topCat === '旧大类');
  assert.ok(grp, 'leaf-only product resolves via unique product path even when settings.categories is empty');
  assert.equal(grp.itemCount, 2);
  assert.equal(grp.endQ, 10);
  assert.equal(grp.endA, 100);
});
