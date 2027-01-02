import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { execSync } from 'node:child_process';
import { start } from './helpers/open-api.mjs';

const afterHtml = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
let beforeHtml = '';
try {
  beforeHtml = execSync('git show main:src/index.html', { encoding: 'utf8', maxBuffer: 30 * 1024 * 1024 });
} catch {
  beforeHtml = '';
}

function slice(src, a, b) {
  const i = src.indexOf(a);
  assert.ok(i >= 0, `start anchor not found: ${a}`);
  const j = src.indexOf(b, i + 1);
  assert.ok(j > i, `end anchor not found after ${a}: ${b}`);
  return src.slice(i, j);
}

function extractFunc(src, name) {
  const re = new RegExp(`^(?:async )?function ${name}\\(`, 'm');
  const startIdx = src.search(re);
  assert.ok(startIdx >= 0, `function not found: ${name}`);
  const rest = src.slice(startIdx);
  const next = rest.slice(1).search(/\n(?:function |async function |const [A-Za-z_]|let [A-Za-z_]|\/\* =)/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}

function makeFixtures() {
  const mainProd = {
    id: 'p_main',
    sku: 'D000015',
    barcode: '6901112220015',
    name: '立铣刀',
    spec: 'M10*50',
    brand: '山特维克',
    color: '钛金灰',
    category: '五金/刀具/立铣刀',
    unit: '支',
    price: 88,
    stock: 20,
    whStock: { wh1: 20 },
    units: [{ name: '箱', rate: 10, barcode: '6909998880015' }],
  };
  const activePrefix = {
    id: 'p_prefix',
    sku: 'D000016',
    barcode: '6901112220016',
    name: '立铣刀 M10',
    spec: 'M10*75',
    brand: '株洲钻石',
    color: '银灰色',
    category: '五金/刀具/立铣刀',
    unit: '支',
    price: 108,
    stock: 10,
    whStock: { wh1: 10 },
    units: [{ name: '盒', rate: 5, barcode: '6909998880016' }],
  };
  const archSameName = {
    id: 'p_arch',
    sku: 'OLD-001',
    barcode: '6900000000001',
    name: '立铣刀',
    spec: '旧款',
    brand: '旧厂',
    color: '黑色',
    category: '五金/刀具/旧款',
    unit: '支',
    price: 50,
    stock: 0,
    archived: true,
    units: [],
  };
  const steelProd = {
    id: 'p_steel',
    sku: 'Y000008',
    barcode: '6901112220008',
    name: '圆盘钢材螺丝',
    spec: 'M8*30',
    brand: '宝钢',
    color: '亮银',
    category: '原料/钢材/紧固件',
    unit: '件',
    price: 15,
    stock: 50,
    whStock: { wh1: 50 },
    units: [],
  };
  const similarSku = {
    id: 'p_sim',
    sku: 'D00001',
    barcode: '6901112220001',
    name: '钻头',
    spec: 'D5',
    brand: '国产',
    color: '灰色',
    category: '五金/钻头',
    unit: '支',
    price: 20,
    stock: 15,
    whStock: { wh1: 15 },
    units: [],
  };
  return [archSameName, mainProd, activePrefix, steelProd, similarSku];
}

function createHarness(html, products, isAfter = true) {
  const prodOf = id => products.find(p => p.id === id) || {};
  const byId = (arr, id) => (arr || []).find(x => x.id === id);
  const esc = x => String(x ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
  const modalBox = { html: '' };
  const prElements = {};

  const ctx = vm.createContext({
    URL,
    Event: class Event { constructor(t) { this.type = t; } },
    Option: class Option { constructor(text, value) { this.text = text; this.value = value; } },
    db: {
      products,
      sales: [],
      purchases: [],
      salesReturns: [],
      purchaseReturns: [],
      customers: [],
      suppliers: [],
      stockDocs: [],
      serials: [],
      shipments: [],
      purchaseRequests: [],
      contracts: [],
      quotations: [],
      settings: { pageSize: 50 },
    },
    ORD: {
      salesReturn: { db: 'salesReturns', perm: 'sales', title: '销售退货单' },
      purchaseReturn: { db: 'purchaseReturns', perm: 'purchase', title: '采购退货单' },
    },
    byId,
    prodOf,
    partyName: () => '',
    can: () => true,
    canSalePrice: () => true,
    salesCurrency: () => 'CNY',
    money: n => '¥' + n,
    num: String,
    whQty: (p, w) => !w ? Number(p.stock || 0) : Number(((p.wh || p.whStock) || {})[w] || 0),
    defaultUnitFor: p => p.unit || '个',
    customDefs: () => [],
    customText: () => '',
    esc,
    modalHead: x => x,
    openModal: h => { modalBox.html = h; },
    closeModal() {},
    toast() {},
    catPaths: xs => [...new Set(xs)],
    catMatch: (a, b) => !b || a === b || String(a).startsWith(b + '/'),
    resolveCategory: c => ({ path: c || '未分类', ambiguous: false, candidates: [] }),
    renderCollapsibleCatTree: () => '',
    $: id => {
      if (id === '#mOk') return { click() {}, after() {} };
      if (id === '#mform') return { dataset: {} };
      return prElements[id] || null;
    },
    $$: sel => sel === '[data-pr-product]' ? (prElements.select ? [prElements.select] : []) : [],
    document: {
      createElement: tag => ({
        tagName: tag.toUpperCase(),
        style: {},
        dataset: {},
        value: '',
        textContent: '',
        placeholder: '',
        type: '',
        className: '',
        innerHTML: '',
        handlers: {},
        addEventListener(k, fn) { this.handlers[k] = fn; },
        remove() {},
      }),
    },
  });

  const codeParts = [];
  if (isAfter) {
    codeParts.push(slice(html, 'const _T2S_HEX =', 'function srcOrderSearchOpts('));
  } else {
    codeParts.push(slice(html, 'function prodSearchText(p)', 'function srcOrderSearchOpts('));
  }
  codeParts.push(slice(html, 'const unitByCode =', 'const unitValid =') + '\nthis.unitByCode = unitByCode;');
  codeParts.push(slice(html, 'const prodLabel =', 'function findProductByAgriQr'));
  if (isAfter) codeParts.push(extractFunc(html, 'resolveExactProductMatch'), extractFunc(html, 'findProductDetailed'), extractFunc(html, 'findProduct'));
  codeParts.push(slice(html, 'const COMBO_LIMIT =', 'function comboMobile'));
  codeParts.push(extractFunc(html, 'uxGlobalSearch'));
  codeParts.push(extractFunc(html, 'uxRequestEditor'));
  codeParts.push(`
    function testListSearch(rows, searchFn, rankFn, q) {
      let data = rows.slice();
      if (q) {
        const toks = typeof searchTokens === 'function'
          ? searchTokens(q)
          : String(q).trim().toLowerCase().split(/\\s+/).filter(Boolean);
        ${isAfter
          ? `data = data.filter(r => { const h = typeof normSearchText === 'function' ? normSearchText(searchFn(r)) : String(searchFn(r) || '').toLowerCase(); return toks.every(t => h.includes(t)); });`
          : `const qq = String(q).trim().toLowerCase(); data = data.filter(r => String(searchFn(r) || '').toLowerCase().includes(qq));`}
      }
      ${isAfter ? `if (q && q.trim() && typeof rankFn === 'function') data = data.map((r, i) => ({ r, rk: rankFn(r, q), i })).sort((a, b) => a.rk - b.rk || a.i - b.i).map(x => x.r);` : ''}
      return data;
    }
  `);
  vm.runInContext(codeParts.join('\n'), ctx);

  // Extract actual products & inv search lambdas
  const prodStart = html.indexOf("mountList('products', {rows:() => db.products, search:");
  assert.ok(prodStart >= 0, 'products mountList search line found');
  const prodExprStart = prodStart + "mountList('products', {rows:() => db.products, search:".length;
  const prodExprEnd = (() => {
    const rIdx = html.indexOf(', rank:', prodExprStart);
    const fIdx = html.indexOf(', filters,', prodExprStart);
    return rIdx > 0 && rIdx < fIdx ? rIdx : fIdx;
  })();
  const prodSearchFn = vm.runInContext(`(${html.slice(prodExprStart, prodExprEnd)})`, ctx);

  const invStart = html.indexOf("mountList('inv', {rows:() => invStockRows(db.products, W), search:");
  assert.ok(invStart >= 0, 'inv mountList search line found');
  const invExprStart = invStart + "mountList('inv', {rows:() => invStockRows(db.products, W), search:".length;
  const invExprEnd = (() => {
    const rIdx = html.indexOf(', rank:', invExprStart);
    const fIdx = html.indexOf(', filters,', invExprStart);
    return rIdx > 0 && rIdx < fIdx ? rIdx : fIdx;
  })();
  const invSearchFn = vm.runInContext(`(${html.slice(invExprStart, invExprEnd)})`, ctx);

  const idx = ctx.productIndex(products);
  const activeOnly = p => !p.archived;

  // Picker search helper extracted directly from production productPicker
  const pickerSlice = slice(html, 'function productPicker(', '  const m = document.createElement');
  const pickerSearch = q => {
    const pCtx = vm.createContext({
      db: { products },
      kw: q,
      cat: '',
      catMatch: ctx.catMatch,
      normSearchText: ctx.normSearchText,
      searchTokens: ctx.searchTokens,
      rankProductMatch: ctx.rankProductMatch,
    });
    const hayStart = pickerSlice.indexOf('const _pkNorm') >= 0 ? pickerSlice.indexOf('const _pkNorm') : pickerSlice.indexOf('const hay =');
    const hayBody = pickerSlice.slice(hayStart);
    vm.runInContext(hayBody + '\n__out = rows();', pCtx);
    return pCtx.__out;
  };

  // uxRequestEditor search runner
  const reqSearch = q => {
    let searchEl = null;
    let hintEl = null;
    const select = {
      dataset: {},
      disabled: false,
      value: '',
      options: [],
      before(el) { searchEl = el; },
      after(el) { hintEl = el; },
      replaceChildren(...items) { this.options = items; },
      onchange() {},
      dispatchEvent() {},
    };
    prElements.select = select;
    ctx.uxRequestEditor();
    searchEl.value = q;
    searchEl.oninput();
    return {
      ids: select.options.slice(1).map(o => o.value),
      hint: hintEl ? hintEl.textContent : '',
    };
  };

  // uxGlobalSearch product IDs runner
  const globalSearchProdIds = q => {
    modalBox.html = '';
    ctx.uxGlobalSearch(q);
    const prodSec = modalBox.html.match(/<h4>商品（(\d+)）<\/h4>([\s\S]*?)(?=<h4>|$)/);
    if (!prodSec) return { count: 0, ids: [] };
    const ids = [...prodSec[2].matchAll(/data-id="(?:products\|)?([^"]+)"/g)].map(m => m[1]);
    return { count: Number(prodSec[1]), ids };
  };

  // mountProductCombo search runner (for bug #5 verification)
  const comboSearch = q => {
    const found = ctx.comboCandidates(idx, q, activeOnly, false);
    const result = q ? ctx.resolveComboProduct(idx, q, activeOnly, { skuOnly: false, agri: true }) : {};
    const archivedMasked = !!(isAfter && result.error && result.archivedOnly && found.shown.length > 0);
    const candidates = (result.candidates && (isAfter ? result.candidates.length : true))
      ? result.candidates.slice(0, 60).map(r => r.p)
      : archivedMasked ? found.shown
      : result.error ? []
      : result.qr && result.p ? [result.p]
      : found.shown;
    return { candidates, result, archivedMasked, found };
  };

  return {
    ctx,
    idx,
    productsSearch: q => ctx.testListSearch(products, prodSearchFn, ctx.rankProductMatch, q).map(p => p.id),
    invSearch: q => ctx.testListSearch(products, invSearchFn, ctx.rankProductMatch, q).map(p => p.id),
    globalSearch: q => globalSearchProdIds(q).ids,
    reqSearch: q => reqSearch(q).ids,
    reqSearchFull: reqSearch,
    pickerSearch: q => pickerSearch(q).map(p => p.id),
    fselectSearch: q => {
      const opts = ctx.prodSearchOpts(products).map(([v, l, s]) => ({ v, l, s }));
      return ctx.filterSearchableOpts(opts, q, 80).items.map(o => o.v);
    },
    comboSearch: q => comboSearch(q).candidates.map(p => p.id),
    comboSearchFull: comboSearch,
  };
}

const MATRIX_CASES = [
  ['1.正常名称', '立铣刀', 'p_main', { activeOnly: false }],
  ['2.名称片段', '铣刀', 'p_main', {}],
  ['3.SKU小写', 'd000015', 'p_main', {}],
  ['4.首尾空格', '  D000015  ', 'p_main', {}],
  ['5.主条码', '6901112220015', 'p_main', {}],
  ['6.包装条码', '6909998880015', 'p_main', {}],
  ['7.规格', 'M10*50', 'p_main', {}],
  ['8.品牌', '山特维克', 'p_main', {}],
  ['9.颜色', '钛金灰', 'p_main', {}],
  ['10.分类', '立铣刀', 'p_main', {}],
  ['11.多词正序', '刀具 M10', 'p_main', {}],
  ['12.多词倒序', 'M10 刀具', 'p_main', {}],
  ['13.全角空格', '刀具　M10', 'p_main', {}],
  ['14.繁体中文', '圓盤鋼材螺絲', 'p_steel', {}],
  ['15.全角编码', 'Ｄ００００１５', 'p_main', {}],
  ['16.同名停用历史', '立铣刀', 'p_main', { checkActiveFirst: true }],
];

test('16关键词 × 7入口 复验矩阵（before main vs after fix）', () => {
  const after = createHarness(afterHtml, makeFixtures(), true);
  const before = beforeHtml ? createHarness(beforeHtml, makeFixtures(), false) : null;
  const entries = [
    ['商品管理', h => h.productsSearch],
    ['库存', h => h.invSearch],
    ['全局搜索', h => h.globalSearch],
    ['采购申请', h => h.reqSearch],
    ['批量选择', h => h.pickerSearch],
    ['可搜索下拉', h => h.fselectSearch],
    ['单据联想', h => h.comboSearch],
  ];

  const reportLines = [];
  for (const [label, kw, expectedId, opts] of MATRIX_CASES) {
    const rowStatus = [];
    for (const [ename, getter] of entries) {
      const aIds = getter(after)(kw);
      const bIds = before ? getter(before)(kw) : null;
      const aOk = aIds.includes(expectedId) && (!opts.checkActiveFirst || aIds[0] !== 'p_arch');
      const bOk = bIds ? (bIds.includes(expectedId) && (!opts.checkActiveFirst || bIds[0] !== 'p_arch')) : null;
      rowStatus.push(`${ename}:${bOk === null ? '' : (bOk ? '1' : '0') + '->'}${aOk ? 'PASS' : 'FAIL(' + aIds.join(',') + ')'}`);
      assert.ok(aOk, `Matrix failed [${label}] (${kw}) in [${ename}]: got [${aIds.join(',')}]`);
    }
    reportLines.push(`${label.padEnd(10)} | ${rowStatus.join(' | ')}`);
  }
  console.log('\n=== 16x7 UNIFIED PRODUCT SEARCH MATRIX ===\n' + reportLines.join('\n') + '\n');
});

test('Bug #5: 同名已停用商品不遮蔽在用前缀匹配商品，且回车仍禁止误选停用项', () => {
  // Only archived exact name "特种阀" + active prefix "特种阀 DN50"
  const prods = [
    { id: 'arch_v', sku: 'OLD-V', name: '特种阀', spec: '旧', unit: '个', archived: true },
    { id: 'act_v', sku: 'NEW-V', name: '特种阀 DN50', spec: 'DN50', unit: '个' },
  ];
  const after = createHarness(afterHtml, prods, true);
  const res = after.comboSearchFull('特种阀');
  assert.equal(res.archivedMasked, true);
  assert.deepEqual(Array.from(res.candidates, p => p.id), ['act_v']);
  // Direct exact resolve still blocks selecting the archived item
  const exact = after.ctx.resolveComboProduct(after.idx, '特种阀', p => !p.archived, { skuOnly: false, agri: true });
  assert.equal(exact.archivedOnly, true);
  assert.ok(exact.error);

  // Dot 11:08 unified rule: active + archived sharing identical code/name MUST NOT silently collapse on auto-select;
  // candidates stay sorted active-first for explicit manual pick.
  const prods2 = [
    { id: 'arch_s', sku: 'SAME', name: '同名测试', unit: '个', archived: true },
    { id: 'act_s', sku: 'SAME', name: '同名测试', unit: '个' },
  ];
  const h2 = createHarness(afterHtml, prods2, true);
  for (const q of ['SAME', 'ＳＡＭＥ', '同名測試']) {
    const det = h2.ctx.findProductDetailed(q);
    assert.equal(det.p, null, `must not silently auto-select ambiguous ${q}`);
    assert.equal(det.ambiguous, true);
    assert.equal(det.candidates[0].id, 'act_s', `active candidate must come first for ${q}`);
    assert.equal(det.candidates.length, 2);
  }
});

test('精确扫码安全：全角包装条码正确识别箱单位、相似编码绝不误选、双单位冲突仍拦截', () => {
  const prods = makeFixtures();
  const h = createHarness(afterHtml, prods, true);
  const r = h.ctx.resolveComboProduct(h.idx, '６９０９９９８８８００１５', p => !p.archived, { skuOnly: false, agri: true });
  assert.equal(r.p.id, 'p_main');
  assert.equal(r.code, '6909998880015');
  assert.equal(h.ctx.unitByCode(r.p, '６９０９９９８８８００１５'), '箱');

  // Similar SKU prefix D00001 vs D000015 vs D0000 must never fuzzy auto-select
  assert.equal(h.ctx.resolveComboProduct(h.idx, 'D0000', p => !p.archived).p, undefined);
  assert.equal(h.ctx.resolveComboProduct(h.idx, 'Ｄ００００', p => !p.archived).p, undefined);
  assert.equal(h.ctx.resolveComboProduct(h.idx, 'D00001', p => !p.archived).p.id, 'p_sim');
  assert.equal(h.ctx.resolveComboProduct(h.idx, 'D000015', p => !p.archived).p.id, 'p_main');

  // Stored SKU/barcode not mutated
  assert.equal(prods[1].sku, 'D000015');
  assert.equal(prods[1].barcode, '6901112220015');
  assert.equal(prods[1].units[0].barcode, '6909998880015');

  // Dual unit same barcode conflict remains blocked
  const conflictIdx = h.ctx.productIndex([{ id: 'c1', sku: 'C1', name: '冲突品', barcode: '888', unit: '个', units: [{ name: '箱', rate: 10, barcode: '888' }] }]);
  assert.match(h.ctx.resolveComboProduct(conflictIdx, '８８８', () => true).error, /多个单位/);
});

test('大目录（2000 商品）：采购申请 100 条上限精确优先并提示总数，性能正常', () => {
  const many = Array.from({ length: 1999 }, (_, i) => ({
    id: 'm' + i,
    sku: 'SKU' + String(i).padStart(5, '0'),
    name: '标准螺栓 ' + i,
    spec: 'M8*' + (10 + (i % 50)),
    brand: '通用',
    color: '银色',
    category: '五金/紧固件',
    barcode: '690000' + String(i).padStart(7, '0'),
    unit: '个',
    units: [],
  }));
  many.push({
    id: 'target_exact',
    sku: 'M8',
    name: '特种标准螺栓',
    spec: 'M8*99',
    brand: '山特维克',
    color: '钛金灰',
    category: '五金/紧固件',
    barcode: '6999999999999',
    unit: '个',
    units: [{ name: '箱', rate: 100, barcode: '6988888888888' }],
  });
  const h = createHarness(afterHtml, many, true);

  const t0 = Date.now();
  const r1 = h.reqSearchFull('M8');
  const dt = Date.now() - t0;
  assert.equal(r1.ids.length, 100);
  assert.equal(r1.ids[0], 'target_exact', 'Exact SKU M8 must rank #1 above 100-item cap');
  assert.match(r1.hint, /2000|共匹配/);
  assert.match(r1.hint, /100/);
  assert.match(r1.hint, /缩小范围/);

  const r2 = h.reqSearchFull('６９８８８８８８８８８８８');
  assert.deepEqual(r2.ids, ['target_exact']);

  assert.equal(h.comboSearch('M8')[0], 'target_exact');
  assert.equal(h.fselectSearch('M8')[0], 'target_exact');
  assert.ok(dt < 250, `2000-product search took too long: ${dt}ms`);
  console.log(`2000-product uxRequestEditor("M8") elapsed: ${dt}ms, hint: ${r1.hint}`);
});

test('真实 HTTP：多仓隔离、零库存提示、盘点范围及旧账套兼容', async t => {
  const h = await start();
  t.after(() => h.close());
  const w1 = await h.ok('POST', '/api/warehouses', { name: '一仓' });
  const w2 = await h.ok('POST', '/api/warehouses', { name: '二仓' });
  const p1 = await h.ok('POST', '/api/products', {
    name: '圆盘立铣刀',
    sku: 'DT-100',
    barcode: '6912345678901',
    spec: 'M10*40',
    brand: '山特维克',
    color: '钛金灰',
    category: '五金/刀具',
    unit: '支',
    stock: 10,
    wh: w1.id,
    units: [{ name: '箱', rate: 10, barcode: '6912345678999' }],
  });
  const pOld = await h.ok('POST', '/api/products', { name: '旧格式无品牌商品', sku: 'OLD-G', unit: '个', stock: 5, wh: w1.id });
  assert.ok(p1.id && pOld.id);

  // Scoped user bound to wh1 only
  const role = await h.ok('POST', '/api/roles', { name: '一仓搜索测试员', perms: ['inv.view', 'inv.check', 'prod.view'] });
  const whUser = await h.ok('POST', '/api/users', {
    username: 'wh1_search_user',
    name: '一仓专员',
    password: 'StrongPassword#2026',
    roleId: role.id,
  });
  assert.ok(whUser.id);
  await h.ok('PUT', '/api/settings/wh-scopes', {
    roles: {},
    users: { [whUser.id]: { mode: 'selected', whIds: [w1.id], defaultWh: w1.id } },
  });
  const login = await h.ok('POST', '/api/login', { username: 'wh1_search_user', password: 'StrongPassword#2026' });
  const uDataRes = await fetch(h.base + '/api/data', { headers: { Authorization: 'Bearer ' + login.token } });
  const uData = (await uDataRes.json()).data;
  assert.equal(uDataRes.status, 200);
  // Scoped user only gets wh1 in warehouses
  assert.deepEqual(uData.warehouses.map(w => w.id), [w1.id]);

  // Verify stocktake doc includes p1 only; out-of-scope product pOld is NOT in stocktake lines
  const ck = await h.ok('POST', '/api/checkdocs', { wh: w1.id, scope: '指定商品', productIds: [p1.id] });
  assert.deepEqual(ck.lines.map(l => l.productId), [p1.id]);
  const ckDataQ = afterHtml.match(/data-q="\$\{esc\(dq\)\}"/);
  assert.ok(ckDataQ, 'checkOpen uses normalized data-q');

  // Verify invStockRows hides zero-stock in wh2 while visible in All
  const adminData = (await h.ok('GET', '/api/data')).data;
  const harness = createHarness(afterHtml, adminData.products, true);
  assert.equal(harness.ctx.whQty(adminData.products.find(x => x.id === p1.id), w1.id), 10);
  assert.equal(harness.ctx.whQty(adminData.products.find(x => x.id === p1.id), w2.id), 0);

  // Traditional, full-width & package barcode search works on live API products + old-ledger product
  assert.ok(harness.productsSearch('圓盤立銑刀').includes(p1.id));
  assert.ok(harness.productsSearch('6912345678999').includes(p1.id));
  assert.ok(harness.productsSearch('ＤＴ－１００').includes(p1.id));
  assert.ok(harness.productsSearch('旧格式').includes(pOld.id));
  assert.ok(harness.globalSearch('圓盤立銑刀').includes(p1.id));
  assert.ok(harness.reqSearch('6912345678999').includes(p1.id));
  assert.ok(harness.pickerSearch('山特維克 鈦金灰').includes(p1.id));
});

test('大目录性能回归（10000 商品）：单次查询耗时正常且精确匹配置顶', () => {
  const rows = Array.from({ length: 9999 }, (_, i) => ({
    id: 'k' + i, sku: 'K' + String(i).padStart(5, '0'), name: '通用五金件 ' + i, spec: 'M10*' + (i % 40),
    brand: '通用品牌', color: '银色', category: '五金/标准件', barcode: '69100' + String(i).padStart(8, '0'), unit: '个', units: [],
  }));
  rows.push({
    id: 'k_target', sku: 'K99999', name: '圓盤鋼材螺絲', spec: 'M10*99',
    brand: '山特维克', color: '钛金灰', category: '五金/刀具', barcode: '6999999990001', unit: '个',
    units: [{ name: '箱', rate: 20, barcode: '6999999990002' }],
  });
  const h = createHarness(afterHtml, rows, true);
  const t0 = Date.now();
  const r = h.reqSearchFull('圆盘钢材 M10');
  const dt = Date.now() - t0;
  assert.deepEqual(r.ids, ['k_target']);
  const t1 = Date.now();
  const c = h.comboSearch('Ｋ９９９９９');
  const dt2 = Date.now() - t1;
  assert.equal(c[0], 'k_target');
  console.log(`10000-product perf: uxRequestEditor=${dt}ms, comboCandidates=${dt2}ms`);
  assert.ok(dt < 300, `10000-product uxRequestEditor too slow: ${dt}ms`);
  assert.ok(dt2 < 100, `10000-product comboCandidates too slow: ${dt2}ms`);
});

test('P1 失效筛选状态同步：旧分类改名/删除后不再隐藏结果，合法筛选保持不变', () => {
  const ui = {};
  const toasts = [];
  const domSelects = { value: '旧分类' };
  const el = { innerHTML: '' };
  const db = {
    settings: { pageSize: 20 },
    categories: ['旧分类', '其他分类'],
    products: [{ id: 'p1', sku: 'DT-1', name: '硬质合金刀具', category: '旧分类' }],
    warehouses: [{ id: 'w1', name: '主仓' }],
  };
  const lists = {};
  const rStart = afterHtml.indexOf('function renderList(key)');
  const rEnd = afterHtml.indexOf('\nfunction ', rStart + 10);
  const rCtx = vm.createContext({
    ui, db, lists,
    esc: x => String(x ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;'),
    ic: () => '', emptySvg: '',
    toast: (m, t) => toasts.push({ m, t }),
    document: {
      getElementById: id => id === 'list-products' ? el : null,
      querySelectorAll: sel => sel.includes('products|cat') ? [domSelects] : [],
    },
    resolveListCols: (_, cols) => cols,
    listColSemanticKey: () => '',
    agClipBtn: () => '',
  });
  vm.runInContext(
    slice(afterHtml, 'function getState(key)', 'function listColKey(') + '\n' + afterHtml.slice(rStart, rEnd),
    rCtx
  );

  const makeFilters = () => [{
    key: 'cat',
    label: '全部分类',
    options: db.categories.map(c => [c, c]),
    test: (p, v) => p.category === v,
  }];
  lists.products = {
    rows: () => db.products,
    search: p => p.sku + ' ' + p.name + ' ' + p.category,
    filters: makeFilters(),
    columns: [{ t: '名称', r: p => p.name }],
  };
  const st = rCtx.getState('products');
  st.f.cat = '旧分类';
  st.q = '刀具';
  rCtx.renderList('products');
  assert.equal(lists.products.last.length, 1);

  // Simulate category renamed externally (product & options now have 新分类, stale st.f.cat still 旧分类)
  db.categories = ['新分类', '其他分类'];
  db.products[0].category = '新分类';
  lists.products.filters = makeFilters();
  const tbHtml = rCtx.toolbar('products', { filters: lists.products.filters });
  assert.equal(st.f.cat, undefined, 'stale cat must be cleared');
  assert.equal(domSelects.value, '', 'DOM select must sync to empty');
  assert.match(tbHtml, /option value="" selected>全部分类|value=""\s*>/);
  assert.ok(toasts.some(x => x.m.includes('已自动重置失效筛选') && x.m.includes('旧分类')));

  rCtx.renderList('products');
  assert.equal(lists.products.last.length, 1, 'recover 1 matching product immediately after stale filter reset');
  assert.match(el.innerHTML, /data-stale-filter-note="products"/);

  // Valid filter must be preserved
  st.f.cat = '新分类';
  st._staleFilterNote = '';
  const clearedValid = rCtx.syncListFilters('products', lists.products.filters);
  assert.equal(clearedValid.length, 0);
  assert.equal(st.f.cat, '新分类');

  // Direct rename reconciliation (nlSave path) preserves & migrates both exact and child category paths
  st.f.cat = '旧大类';
  rCtx.ui.inv = { q: '', page: 2, f: { cat: '旧大类/子分类' }, sel: new Set() };
  assert.equal(rCtx.reconcileListFilterRename('cat', '旧大类', '新大类'), 2);
  assert.equal(st.f.cat, '新大类');
  assert.equal(rCtx.ui.inv.f.cat, '新大类/子分类');
  assert.equal(rCtx.ui.inv.page, 1);

  // Direct renderList call with stale filter (without calling toolbar first) also self-heals
  st.f.cat = '已删除分类';
  st._lastStaleSig = '';
  rCtx.renderList('products');
  assert.equal(st.f.cat, undefined);
  assert.equal(lists.products.last.length, 1);
});

test('采购申请 101+ 条：尾部精确 SKU/名称排首位，且加载更多/显示全部可访问全部结果', () => {
  const prods = Array.from({ length: 103 }, (_, i) => ({
    id: 'b' + i, sku: 'BOLT-' + i, name: '普通螺栓 ' + i, spec: 'M8', unit: '个',
  }));
  prods.push({ id: 'tail_sku', sku: 'M8', name: '尾部精确编码品', spec: 'M8*50', unit: '个' });
  prods.push({ id: 'tail_name', sku: 'X99', name: 'M8', spec: 'M8*60', unit: '个' });

  let searchEl = null, hintEl = null;
  const moreBtn = { onclick: null }, allBtn = { onclick: null };
  hintEl = {
    innerHTML: '', textContent: '', dataset: {}, style: {},
    querySelector: sel => sel === '[data-pr-more]' ? moreBtn : sel === '[data-pr-all]' ? allBtn : null,
  };
  const select = {
    dataset: {}, disabled: false, value: '', options: [],
    before(e) { searchEl = e; },
    after() {},
    replaceChildren(...items) { this.options = items; },
    onchange() {}, dispatchEvent() {},
  };
  const ctx = vm.createContext({
    db: { products: prods },
    byId: (a, id) => a.find(x => x.id === id),
    defaultUnitFor: p => p.unit || '个',
    prodOf: id => prods.find(x => x.id === id) || {},
    esc: x => String(x ?? ''),
    Option: class { constructor(text, value) { this.text = text; this.value = value; } },
    Event: class {},
    $$: () => [select],
    $: id => id === '#mOk' ? { click() {}, after() {} } : id === '#mform' ? { dataset: {} } : null,
    document: {
      createElement: tag => tag === 'div' ? hintEl : { type: '', placeholder: '', value: '', addEventListener() {} },
    },
  });
  vm.runInContext(extractFunc(afterHtml, 'uxRequestEditor'), ctx);
  ctx.uxRequestEditor();
  searchEl.value = 'M8';
  searchEl.oninput();
  assert.equal(select.options.length, 101, 'initial cap shows 100 products + placeholder');
  assert.equal(select.options[1].value, 'tail_sku', 'tail exact SKU ranks #1');
  assert.equal(select.options[2].value, 'tail_name', 'tail exact name ranks #2');
  assert.ok(moreBtn.onclick && allBtn.onclick, 'Load more & Show all buttons rendered');
  allBtn.onclick();
  assert.equal(select.options.length, 106, 'Show all exposes all 105 products + placeholder');
  assert.match(hintEl.textContent, /已显示全部 105 个匹配商品/);
});

test('全局搜索入口提示、按钮与中文输入法保护及弹窗回车提交', () => {
  assert.match(afterHtml, /id="gsearchBtn"/);
  assert.match(afterHtml, /id="gsearch" placeholder="[^"]*回车/);
  assert.match(afterHtml, /id="mobSearchBtn"/);
  assert.match(afterHtml, /id="mobSearchIn"[^>]*placeholder="[^"]*回车/);
  assert.match(afterHtml, /\$\('#gsearch'\)\.addEventListener\('compositionstart'/);
  assert.match(afterHtml, /\$\('#gsearch'\)\.addEventListener\('keydown', e => \{ if \(_gsearchComposing \|\| e\.isComposing \|\| e\.keyCode === 229\) return;/);
  assert.match(afterHtml, /\$\('#mobSearchIn'\)\.addEventListener\('compositionstart'/);
  assert.match(afterHtml, /\$\('#mobSearchIn'\)\.addEventListener\('keydown', e => \{ if \(_mobComposing \|\| e\.isComposing \|\| e\.keyCode === 229\) return;/);
  assert.match(afterHtml, /function uxSearchPrompt\(\)\{[\s\S]*compositionstart[\s\S]*e\.isComposing \|\| e\.keyCode === 229/);
});

test('P1 原字面唯一精确匹配优先：全半角不同 SKU 与简繁不同商品名共存不串选，歧义拒绝自动选中', () => {
  const prods = [
    { id: 'p_half', sku: 'SKU001', name: '鼠标', barcode: 'BC001', unit: '个', units: [] },
    { id: 'p_full', sku: 'ＳＫＵ００１', name: '鼠標', barcode: 'ＢＣ００１', unit: '个', units: [] },
    { id: 'p_sim1', sku: 'A001', name: '电源', barcode: '', unit: '个', units: [] },
    { id: 'p_sim2', sku: 'A002', name: '電源', barcode: '', unit: '个', units: [] },
    { id: 'p_arch', sku: 'ARCH1', name: '旧货', barcode: 'ARCHBC', unit: '个', archived: true, units: [] },
    { id: 'p_act', sku: 'arch1', name: '新货', barcode: 'ACTBC', unit: '个', archived: false, units: [] },
    { id: 'p_dup1', sku: 'D001', name: '同名产品', barcode: '', unit: '个', units: [] },
    { id: 'p_dup2', sku: 'D002', name: '同名产品', barcode: '', unit: '个', units: [] },
  ];
  const ctx = vm.createContext({
    db: { products: prods, settings: {} },
    prodLabel: p => `${p.sku} · ${p.name}`,
    window: {},
    toast() {},
  });
  // Load normalization helpers + matchers
  vm.runInContext(slice(afterHtml, 'const _T2S_HEX =', 'function prodSearchFields'), ctx);
  for (const fn of ['resolveExactProductMatch', 'findProductDetailed', 'findProduct', 'productIndex', 'resolveComboProduct']) {
    const code = extractFunc(afterHtml, fn);
    if (code) vm.runInContext(code, ctx);
  }
  const unitCodeM = afterHtml.match(/const unitByCode = [\s\S]*?\n\};/);
  assert.ok(unitCodeM, 'unitByCode extracted');
  vm.runInContext(unitCodeM[0] + '\nthis.unitByCode = unitByCode;', ctx);
  const comboLimitM = afterHtml.match(/const COMBO_LIMIT = \d+;\s*let comboCache;/);
  if (comboLimitM) vm.runInContext(comboLimitM[0], ctx);

  // Full/half-width literal SKU coexistence
  assert.equal(ctx.findProduct('SKU001')?.id, 'p_half');
  assert.equal(ctx.findProduct('ＳＫＵ００１')?.id, 'p_full');
  assert.equal(ctx.findProduct('BC001')?.id, 'p_half');
  assert.equal(ctx.findProduct('ＢＣ００１')?.id, 'p_full');

  // Simplified/Traditional literal name coexistence
  assert.equal(ctx.findProduct('鼠标')?.id, 'p_half');
  assert.equal(ctx.findProduct('鼠標')?.id, 'p_full');

  // Ambiguous normalized-only collision (case-folded SKU with neither literal exact)
  const ambSku = ctx.findProductDetailed('sku001');
  assert.equal(ambSku.p, null);
  assert.equal(ambSku.ambiguous, true);
  assert.equal(ambSku.candidates.length, 2);
  assert.equal(ctx.findProduct('sku001'), null);

  // Same-name active collision must return ambiguous, never pick index 0
  const ambName = ctx.findProductDetailed('同名产品');
  assert.equal(ambName.p, null);
  assert.equal(ambName.ambiguous, true);
  assert.equal(ambName.candidates.length, 2);

  // Dot 10:37 P1-A: literal exact archived identity (ARCH1) MUST NOT fold onto a different active product (arch1)
  assert.equal(ctx.findProduct('ARCH1')?.id, 'p_arch');
  assert.equal(ctx.resolveExactProductMatch(prods, 'ARCH1', { activeOnly: true }).p, null);
  assert.equal(ctx.resolveExactProductMatch(prods, 'ARCH1', { activeOnly: true }).archivedOnly, true);

  // unitByCode literal-first + same-product duplicate unit barcode rejected
  const dupUnitProd = { id: 'u1', unit: '个', barcode: '123', units: [{ name: '盒', barcode: '１２３' }, { name: '箱', barcode: '123' }] };
  assert.equal(ctx.unitByCode(dupUnitProd, '123'), '', 'ambiguous literal main vs unit barcode returns empty');
  const fullHalfUnitProd = { id: 'u2', unit: '个', barcode: '123', units: [{ name: '盒', barcode: '１２３' }] };
  assert.equal(ctx.unitByCode(fullHalfUnitProd, '123'), '个');
  assert.equal(ctx.unitByCode(fullHalfUnitProd, '１２３'), '盒');

  // resolveComboProduct literal-first & ambiguous check
  const idx = ctx.productIndex(prods);
  assert.equal(ctx.resolveComboProduct(idx, 'SKU001', () => true).p?.id, 'p_half');
  assert.equal(ctx.resolveComboProduct(idx, 'ＳＫＵ００１', () => true).p?.id, 'p_full');
  assert.equal(ctx.resolveComboProduct(idx, '鼠標', () => true).p?.id, 'p_full');
  const ambCombo = ctx.resolveComboProduct(idx, 'sku001', () => true);
  assert.ok(ambCombo.error && ambCombo.candidates.length === 2, 'ambiguous combo returns error + candidates');

  // Static check: stocktake #ckQ Enter and __xerpInventoryScan resolve FULL catalog first, then verify membership
  assert.match(afterHtml, /const scanRes = \(_prodsCk && typeof resolveExactProductMatch === 'function'\)/);
  assert.match(afterHtml, /if \(scanRes\.ambiguous\) return \{ error: scanRes\.error \|\| '匹配到多个商品，请核对编码或在列表中点选目标商品' \};/);
  assert.match(afterHtml, /const inDocIds = new Set\(\(o\.lines \|\| \[\]\)\.map\(l => l\.productId\)\);/);
  assert.doesNotMatch(afterHtml, /const pick=lastAll\.length===1\?lastAll\[0\]:/);
});

test('P2 采购申请单：单一模糊前缀候选按 Enter 不得自动选中，仅唯一精确匹配可选中', () => {
  const prods = [
    { id: 'p_pref', sku: 'M8-BOLT-LONG', name: '六角螺栓', barcode: '690001', unit: '个', units: [] },
    { id: 'p_half', sku: 'SKU001', name: '鼠标', barcode: '', unit: '个', units: [] },
    { id: 'p_full', sku: 'ＳＫＵ００１', name: '鼠標', barcode: '', unit: '个', units: [] },
  ];
  let keydownHandler = null;
  const searchEl = {
    value: '', type: '', placeholder: '',
    addEventListener(ev, fn) { if (ev === 'keydown') keydownHandler = fn; },
  };
  let changed = 0;
  const hintEl = { textContent: '', innerHTML: '', className: '', dataset: {}, style: {}, querySelector: () => null };
  const rowStub = { querySelector: () => ({ value: '', min: '', step: '' }) };
  let dispatched = 0;
  const select = {
    value: '', dataset: {}, disabled: false, options: [],
    before() {}, after() {},
    closest: () => rowStub,
    dispatchEvent() { dispatched++; },
    replaceChildren(...opts) { this.options = opts; },
    onchange() { changed++; },
  };
  class Option { constructor(text, value) { this.text = text; this.value = value; } }
  const ctx = vm.createContext({
    db: { products: prods, settings: {} },
    prodLabel: p => `${p.sku} · ${p.name}`,
    prodOf: id => prods.find(x => x.id === id) || {},
    defaultUnitFor: p => p.unit || '个',
    Event: class Event { constructor(t) { this.type = t; } },
    byId: (arr, id) => arr.find(x => x.id === id),
    esc: s => String(s ?? ''),
    Option,
    $$: () => [select],
    $: id => id === '#mOk' ? { click() {}, after() {} } : id === '#mform' ? { dataset: {} } : null,
    document: { createElement: tag => tag === 'div' ? hintEl : searchEl },
  });
  vm.runInContext(slice(afterHtml, 'const _T2S_HEX =', 'function prodSearchFields'), ctx);
  for (const fn of ['resolveExactProductMatch', 'uxRequestEditor']) {
    const code = extractFunc(afterHtml, fn);
    if (code) vm.runInContext(code, ctx);
  }
  ctx.uxRequestEditor();

  // Single fuzzy prefix -> MUST NOT auto-select on Enter
  searchEl.value = 'M8-BO';
  keydownHandler({ key: 'Enter', isComposing: false, keyCode: 13, preventDefault() {} });
  assert.equal(select.value, '', 'single fuzzy prefix must NOT auto-select on Enter');
  assert.equal(changed, 0);
  assert.match(hintEl.textContent, /请在下拉框中点击确认选择/);

  // Ambiguous normalized-only -> MUST NOT auto-select on Enter
  searchEl.value = 'sku001';
  keydownHandler({ key: 'Enter', isComposing: false, keyCode: 13, preventDefault() {} });
  assert.equal(select.value, '', 'ambiguous normalized match must NOT auto-select on Enter');
  assert.match(hintEl.textContent, /请在下方下拉框中明确点选/);

  // Unique literal exact SKU -> MAY select on Enter
  searchEl.value = 'ＳＫＵ００１';
  keydownHandler({ key: 'Enter', isComposing: false, keyCode: 13, preventDefault() {} });
  assert.equal(select.value, 'p_full', 'unique literal exact match selects right product');
  assert.equal(dispatched, 1);
});

test('Dot 10:37 P1-A: stocktake full-catalog identity check stops out-of-doc full-width target from hitting in-doc half-width product; PR Enter stops archived full-width from selecting active half-width', () => {
  const pHalf = { id: 'p_half', sku: 'SKU001', barcode: 'SKU001', name: '半角商品', unit: '个', units: [] };
  const pFull = { id: 'p_full', sku: 'ＳＫＵ００１', barcode: 'ＳＫＵ００１', name: '全角商品', unit: '个', units: [] };
  const pFullArch = { id: 'p_full_arch', sku: 'ＳＫＵ００１', barcode: 'ＳＫＵ００１', name: '全角停用商品', unit: '个', units: [], archived: true };

  // Stocktake source guard: must resolve against FULL _prodsCk before checking inDocIds
  const invS = afterHtml.indexOf('window.__xerpInventoryScan =');
  const invFn = afterHtml.slice(invS, afterHtml.indexOf("if ($('#ckLoop')", invS));
  assert.match(invFn, /resolveExactProductMatch\(_prodsCk,\s*rawScan,\s*\{\s*parseScanRules:\s*true\s*\}\)/);
  assert.match(invFn, /resolveExactProductMatch\(_prodsCk,\s*code,\s*\{\s*parseScanRules:\s*true\s*\}\)/);
  assert.match(invFn, /inDocIds\.has\(p\.id\)/);

  // 1) Stocktake full-catalog resolution: scanning full-width target resolves pFull (NOT pHalf)
  const ctx1 = vm.createContext({
    db: { products: [pHalf, pFull], settings: {} },
    prodLabel: p => `${p.name}`,
    window: {},
  });
  vm.runInContext(slice(afterHtml, 'const _T2S_HEX =', 'function prodSearchFields'), ctx1);
  vm.runInContext(extractFunc(afterHtml, 'parseScanCodeByRules'), ctx1);
  vm.runInContext(extractFunc(afterHtml, 'resolveExactProductMatch'), ctx1);
  const fullHit = ctx1.resolveExactProductMatch([pHalf, pFull], 'ＳＫＵ００１', { parseScanRules: true });
  assert.equal(fullHit.p?.id, 'p_full', 'full-width literal must resolve to p_full so membership check rejects it instead of mutating p_half');
  assert.equal(fullHit.matchedTier, 'literal');

  // 2) Archived full-width + active half-width: literal archived MUST stop and NEVER fall through to pHalf!
  const archStop = ctx1.resolveExactProductMatch([pHalf, pFullArch], 'ＳＫＵ００１', { activeOnly: true, parseScanRules: true });
  assert.equal(archStop.p, null, 'archived full-width literal MUST NOT fall through to active half-width');
  assert.equal(archStop.archivedOnly, true);
  assert.equal(archStop.candidates[0].id, 'p_full_arch');

  const archStopStocktake = ctx1.resolveExactProductMatch([pHalf, pFullArch], 'ＳＫＵ００１', { activeOnly: false, parseScanRules: true });
  assert.equal(archStopStocktake.p?.id, 'p_full_arch');
  assert.equal(archStopStocktake.archived, true);

  // 3) PR Enter live handler with archived full-width + active half-width
  let keydownHandler = null;
  const searchEl = {
    type: '', placeholder: '', value: '',
    addEventListener(ev, fn) { if (ev === 'keydown') keydownHandler = fn; },
    oninput: null,
  };
  const hintEl = { className: '', dataset: {}, style: {}, textContent: '', innerHTML: '', querySelector: () => null };
  let changed = 0;
  const select = {
    dataset: {}, disabled: false, value: '',
    before() {}, after() {}, replaceChildren() {},
    closest: () => ({ querySelector: () => ({ value: '' }) }),
    onchange() { changed++; },
  };
  const prCtx = vm.createContext({
    db: { products: [pHalf, pFullArch], settings: {} },
    byId: (arr, id) => arr.find(x => x.id === id),
    prodOf: id => [pHalf, pFullArch].find(x => x.id === id),
    prodLabel: p => `${p.name}`,
    defaultUnitFor: () => '个',
    esc: s => String(s ?? ''),
    Option: function(t, v) { this.text = t; this.value = v; },
    $$: () => [select],
    $: id => id === '#mOk' ? { click() {}, after() {} } : id === '#mform' ? { dataset: {} } : null,
    document: { createElement: tag => tag === 'div' ? hintEl : searchEl },
    window: {},
  });
  vm.runInContext(slice(afterHtml, 'const _T2S_HEX =', 'function prodSearchFields'), prCtx);
  vm.runInContext(extractFunc(afterHtml, 'parseScanCodeByRules'), prCtx);
  vm.runInContext(extractFunc(afterHtml, 'resolveExactProductMatch'), prCtx);
  vm.runInContext(extractFunc(afterHtml, 'uxRequestEditor'), prCtx);
  prCtx.uxRequestEditor();
  searchEl.value = 'ＳＫＵ００１';
  keydownHandler({ key: 'Enter', isComposing: false, keyCode: 13, preventDefault() {} });
  assert.equal(select.value, '', 'PR Enter MUST NOT select active half-width when literal target is archived full-width');
  assert.equal(changed, 0);
  assert.match(hintEl.textContent, /已停用，不可自动选用/);
});

test('Dot 10:37 P1-B: same-product main/pack barcode collision rejects folded ambiguity & scan rules parse RAW string before normalization', () => {
  const pPack = {
    id: 'p_pack',
    sku: 'PK-001',
    barcode: 'ABC001',
    name: '多单位测试品',
    unit: '个',
    units: [{ name: '箱', rate: 10, barcode: 'ＡＢＣ００１' }],
  };
  const pPackCase = {
    id: 'p_pack2',
    sku: 'PK-002',
    barcode: 'XYZ001',
    name: '大小写多单位品',
    unit: '个',
    units: [{ name: '箱', rate: 12, barcode: 'xyz001' }],
  };
  const rules = [
    { id: 'r1', name: '全角竖线规则', enabled: true, mode: 'delimiter', delimiter: '｜', skuIndex: 0, batchIndex: 1 },
  ];
  const ctx = vm.createContext({
    db: { products: [pPack, pPackCase], settings: { scanParseRules: rules } },
    prodLabel: p => `${p.name}`,
    parseAgriQr: () => null,
    window: {},
    toast: () => {},
  });
  vm.runInContext(slice(afterHtml, 'const _T2S_HEX =', 'function prodSearchFields'), ctx);
  vm.runInContext(slice(afterHtml, 'const unitsOf =', 'const unitValid =') + '\nthis.unitByCode=unitByCode;this.rateOf=rateOf;', ctx);
  vm.runInContext(extractFunc(afterHtml, 'parseScanCodeByRules'), ctx);
  vm.runInContext(extractFunc(afterHtml, 'resolveExactProductMatch'), ctx);
  vm.runInContext(slice(afterHtml, 'const COMBO_LIMIT =', 'function comboCanCreate'), ctx);

  const idx = ctx.productIndex([pPack, pPackCase]);

  // 1) Literal full-width pack barcode picks pack unit (rate=10), NOT base unit!
  const litPack = ctx.resolveComboProduct(idx, 'ＡＢＣ００１', () => true);
  assert.equal(litPack.p?.id, 'p_pack');
  assert.equal(ctx.unitByCode(pPack, litPack.code), '箱');
  assert.equal(ctx.rateOf(pPack, ctx.unitByCode(pPack, litPack.code)), 10);

  // 2) Folded query colliding across main 'ABC001' and pack 'ＡＢＣ００１' -> MUST reject ambiguity, NOT pick base unit!
  const foldCollide = ctx.resolveComboProduct(idx, 'abc001', () => true);
  assert.ok(foldCollide.error && /多个单位/.test(foldCollide.error), `expected multi-unit collision error, got: ${JSON.stringify(foldCollide)}`);
  assert.equal(foldCollide.p, undefined);
  assert.equal(ctx.unitByCode(pPack, 'abc001'), '');

  const foldCaseCollide = ctx.resolveComboProduct(idx, 'ＸＹＺ００１', () => true);
  assert.ok(foldCaseCollide.error && /多个单位/.test(foldCaseCollide.error), `expected case+width multi-unit collision error, got: ${JSON.stringify(foldCaseCollide)}`);
  assert.equal(ctx.unitByCode(pPackCase, 'ＸＹＺ００１'), '');

  // 3) Delimiter rule with full-width delimiter '｜' AND full-width pack barcode -> raw rule runs BEFORE folding!
  const rawRuleRes = ctx.resolveComboProduct(idx, 'ＡＢＣ００１｜LOT-2026', () => true);
  assert.equal(rawRuleRes.p?.id, 'p_pack', 'delimiter rule must parse raw full-width string before normalization');
  assert.equal(rawRuleRes.code, 'ＡＢＣ００１');
  assert.equal(ctx.unitByCode(pPack, rawRuleRes.code), '箱', 'pack unit preserved through delimiter rule extraction');
  assert.equal(ctx.window._lastParsedScan.batchNo, 'LOT-2026');

  // Same for resolveExactProductMatch (stocktake / findProductDetailed)
  const exactRuleRes = ctx.resolveExactProductMatch([pPack, pPackCase], 'ＡＢＣ００１｜LOT-99', { parseScanRules: true });
  assert.equal(exactRuleRes.p?.id, 'p_pack');
  assert.equal(exactRuleRes.matchedCode, 'ＡＢＣ００１');
  assert.equal(ctx.unitByCode(pPack, exactRuleRes.matchedCode), '箱');
});

test('Dot 11:08 P1: unified literal-first identity (name vs folded SKU), literal conflict, mixed-width active+archived no-collapse, and PR composite scan when lastAll is empty', () => {
  // 1) Literal name vs folded SKU: A has sku='A123', B has sku='N1' and name='Ａ123'
  const pA = { id: 'p_a', sku: 'A123', name: '商品A', unit: '个' };
  const pB = { id: 'p_b', sku: 'N1', name: 'Ａ123', unit: '个' };
  const h1 = createHarness(afterHtml, [pA, pB], true);
  const detB = h1.ctx.findProductDetailed('Ａ123');
  assert.equal(detB.p?.id, 'p_b', 'findProductDetailed must pick literal name B over folded SKU A');
  const comboB = h1.ctx.resolveComboProduct(h1.idx, 'Ａ123', p => !p.archived);
  assert.equal(comboB.p?.id, 'p_b', 'resolveComboProduct must pick literal name B over folded SKU A (parity with findProductDetailed)');
  // Exact literal SKU 'A123' picks A
  assert.equal(h1.ctx.findProductDetailed('A123').p?.id, 'p_a');
  assert.equal(h1.ctx.resolveComboProduct(h1.idx, 'A123', p => !p.archived).p?.id, 'p_a');

  // 2) Literal business identity conflict (A.sku === 'A123' and B.name === 'A123') -> ambiguous across all resolvers!
  const pC = { id: 'p_c', sku: 'N2', name: 'A123', unit: '个' };
  const h2 = createHarness(afterHtml, [pA, pC], true);
  const detConf = h2.ctx.findProductDetailed('A123');
  assert.equal(detConf.p, null);
  assert.equal(detConf.ambiguous, true);
  assert.equal(detConf.candidates.length, 2);
  const comboConf = h2.ctx.resolveComboProduct(h2.idx, 'A123', p => !p.archived);
  assert.equal(comboConf.p, undefined);
  assert.equal(comboConf.ambiguous, true);
  assert.match(comboConf.error, /多个商品/);
  // Same product having both sku='SOLO' and name='SOLO' still resolves uniquely
  const pSolo = { id: 'p_solo', sku: 'SOLO', name: 'SOLO', unit: '个' };
  const hSolo = createHarness(afterHtml, [pSolo], true);
  assert.equal(hSolo.ctx.findProductDetailed('SOLO').p?.id, 'p_solo');
  assert.equal(hSolo.ctx.resolveComboProduct(hSolo.idx, 'SOLO', p => !p.archived).p?.id, 'p_solo');

  // 3) Mixed width with zero literal hits and 1 active + 1 archived (historical stocktake scenario)
  const pAct = { id: 'p_act', sku: 'A123', name: '混合在用', unit: '个' };
  const pArch = { id: 'p_arch', sku: 'Ａ１２３', name: '混合停用', unit: '个', archived: true };
  const h3 = createHarness(afterHtml, [pAct, pArch], true);
  const detMix = h3.ctx.resolveExactProductMatch([pAct, pArch], 'Ａ123', { parseScanRules: true });
  assert.equal(detMix.p, null, 'mixed-width must NOT silently select active A123 when archived full-width sibling exists');
  assert.equal(detMix.ambiguous, true);
  assert.equal(detMix.candidates[0].id, 'p_act');
  assert.equal(detMix.candidates.length, 2);
  const comboMix = h3.ctx.resolveComboProduct(h3.idx, 'Ａ123', p => !p.archived);
  assert.equal(comboMix.p, undefined);
  assert.equal(comboMix.ambiguous, true);
  assert.deepEqual(Array.from(comboMix.candidates, r => r.p.id), ['p_act'], 'dropdown still exposes active candidate for explicit click');
  assert.match(comboMix.error, /多个商品/);

  // 4) PR Enter with composite scan label when lastAll is empty!
  const pComp = { id: 'p_comp', sku: 'COMP01', name: '复合标签商品', unit: '个' };
  const pArchLit = { id: 'p_arch_lit', sku: 'ARCHONLY', name: '仅停用原码', unit: '个', archived: true };
  let prKeydown = null, prChanged = 0;
  const searchEl = {
    type: '', placeholder: '', value: '',
    addEventListener(evt, fn) { if (evt === 'keydown') prKeydown = fn; },
    oninput: null,
  };
  const hintEl = { className: '', dataset: {}, style: {}, textContent: '', innerHTML: '', querySelector: () => null };
  const optsList = [];
  const select = {
    dataset: {}, disabled: false, value: '',
    options: optsList,
    before() {}, after() {},
    replaceChildren(...xs) { optsList.length = 0; optsList.push(...xs); },
    append(x) { optsList.push(x); },
    dispatchEvent() { prChanged++; },
    closest: () => ({ querySelector: () => ({ value: '' }) }),
    onchange: null,
  };
  const prCtx = vm.createContext({
    db: {
      products: [pComp, pArchLit],
      settings: { scanParseRules: [{ id: 'r1', name: '竖线分隔', enabled: true, mode: 'delimiter', delimiter: '|', skuIndex: 0, batchIndex: 1 }] },
    },
    byId: (arr, id) => arr.find(x => x.id === id),
    prodOf: id => [pComp, pArchLit].find(x => x.id === id) || {},
    prodLabel: p => `${p.name}`,
    defaultUnitFor: () => '个',
    esc: s => String(s ?? ''),
    Option: function(t, v) { this.text = t; this.value = v; },
    $$: () => [select],
    $: id => id === '#mOk' ? { click() {}, after() {} } : id === '#mform' ? { dataset: {} } : null,
    document: { createElement: tag => tag === 'div' ? hintEl : searchEl },
    window: {},
    Event: function(t) { this.type = t; },
  });
  vm.runInContext(slice(afterHtml, 'const _T2S_HEX =', 'function prodSearchFields'), prCtx);
  vm.runInContext(extractFunc(afterHtml, 'parseScanCodeByRules'), prCtx);
  vm.runInContext(extractFunc(afterHtml, 'resolveExactProductMatch'), prCtx);
  vm.runInContext(extractFunc(afterHtml, 'uxRequestEditor'), prCtx);
  prCtx.uxRequestEditor();
  searchEl.value = 'COMP01|BATCH-99';
  searchEl.oninput?.();
  assert.equal(select.options.length, 1, 'composite scan label leaves lastAll empty before Enter');
  prKeydown({ key: 'Enter', isComposing: false, keyCode: 13, preventDefault() {} });
  assert.equal(select.value, 'p_comp', 'PR Enter must resolve composite scan label even when lastAll was empty');
  assert.equal(prChanged, 1);
  assert.doesNotMatch(hintEl.textContent, /未找到匹配在用商品/, 'P2: successful composite scan must update hint text');
  assert.match(hintEl.textContent, /已按扫码规则.*COMP01.*复合标签商品/);

  // Archived literal target when lastAll is empty still shows archived warning instead of silently returning
  select.value = '';
  searchEl.value = 'ARCHONLY';
  searchEl.oninput?.();
  prKeydown({ key: 'Enter', isComposing: false, keyCode: 13, preventDefault() {} });
  assert.equal(select.value, '');
  assert.match(hintEl.textContent, /已停用/);
});

test('Dot 19:39 P1+P2: mixed-width literal name matching own pack barcode stays rate=1 (+1, NOT +10), explicit matchedBy/matchedUnit/matchedRate propagation, folded unit-conflict error, and PR hint', () => {
  const afterHtml = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  const pMix = {
    id: 'p_mix',
    sku: 'SKU-MIX',
    name: 'ＢＯＸ－１',
    unit: '件',
    barcode: 'MAIN-MIX',
    units: [{ name: '箱', rate: 10, barcode: 'BOX-1' }],
  };
  const pSameSkuBar = {
    id: 'p_same',
    sku: 'SAME-01',
    name: '同码品',
    unit: '件',
    barcode: 'SAME-01',
    units: [],
  };
  const pPackRule = {
    id: 'p_rule',
    sku: 'RL-01',
    name: '规则多单位',
    unit: '个',
    barcode: 'RL-MAIN',
    units: [{ name: '箱', rate: 12, barcode: 'RL-BOX' }],
  };
  const h = createHarness(afterHtml, [pMix, pSameSkuBar, pPackRule], true);

  // 1) Literal mixed-width name 'ＢＯＸ－１' -> matchedBy='name', rate=1, code='', NOT pack_barcode rate=10!
  const exactName = h.ctx.resolveExactProductMatch([pMix, pSameSkuBar, pPackRule], 'ＢＯＸ－１', { parseScanRules: true });
  assert.equal(exactName.p?.id, 'p_mix');
  assert.equal(exactName.matchedTier, 'literal');
  assert.equal(exactName.matchedBy, 'name');
  assert.equal(exactName.matchedUnit, '');
  assert.equal(exactName.matchedRate, 1);
  assert.equal(exactName.matchedCode, '');

  const comboName = h.ctx.resolveComboProduct(h.idx, 'ＢＯＸ－１', () => true);
  assert.equal(comboName.p?.id, 'p_mix');
  assert.equal(comboName.matchedBy, 'name');
  assert.equal(comboName.matchedUnit, '');
  assert.equal(comboName.matchedRate, 1);
  assert.equal(comboName.code, '');

  // 2) Literal pack barcode 'BOX-1' -> matchedBy='pack_barcode', unit='箱', rate=10!
  const exactPack = h.ctx.resolveExactProductMatch([pMix, pSameSkuBar, pPackRule], 'BOX-1', { parseScanRules: true });
  assert.equal(exactPack.p?.id, 'p_mix');
  assert.equal(exactPack.matchedBy, 'pack_barcode');
  assert.equal(exactPack.matchedUnit, '箱');
  assert.equal(exactPack.matchedRate, 10);
  assert.equal(exactPack.matchedCode, 'BOX-1');

  const comboPack = h.ctx.resolveComboProduct(h.idx, 'BOX-1', () => true);
  assert.equal(comboPack.p?.id, 'p_mix');
  assert.equal(comboPack.matchedBy, 'pack_barcode');
  assert.equal(comboPack.matchedUnit, '箱');
  assert.equal(comboPack.matchedRate, 10);

  // 3) Literal main barcode 'MAIN-MIX' -> matchedBy='main_barcode', unit='件', rate=1
  const exactMain = h.ctx.resolveExactProductMatch([pMix, pSameSkuBar, pPackRule], 'MAIN-MIX', { parseScanRules: true });
  assert.equal(exactMain.matchedBy, 'main_barcode');
  assert.equal(exactMain.matchedUnit, '件');
  assert.equal(exactMain.matchedRate, 1);

  // 4) Folded input 'box-1' (neither literal name nor literal pack barcode) -> unit-conflict error!
  const foldConflict = h.ctx.resolveExactProductMatch([pMix, pSameSkuBar, pPackRule], 'box-1', { parseScanRules: true });
  assert.equal(foldConflict.p, null);
  assert.equal(foldConflict.ambiguous, true);
  assert.match(foldConflict.error, /不同单位/);
  const comboFoldConflict = h.ctx.resolveComboProduct(h.idx, 'box-1', () => true);
  assert.equal(comboFoldConflict.p, undefined);
  assert.equal(comboFoldConflict.ambiguous, true);
  assert.match(comboFoldConflict.error, /不同单位/);

  // 5) Same product SKU === main barcode -> rate 1 cleanly, zero false conflict
  const sameRes = h.ctx.resolveExactProductMatch([pMix, pSameSkuBar, pPackRule], 'SAME-01', { parseScanRules: true });
  assert.equal(sameRes.p?.id, 'p_same');
  assert.equal(sameRes.matchedRate, 1);

  // 6) Verify prodLabel literal match uses rate 1, not pack barcode
  const lbl = vm.runInContext('prodLabel', h.ctx)(pMix);
  const lblRes = h.ctx.resolveExactProductMatch([pMix, pSameSkuBar, pPackRule], lbl, { parseScanRules: true });
  assert.equal(lblRes.p?.id, 'p_mix');
  assert.equal(lblRes.matchedRate, 1);

  // 7) Composite scan rule matching SKU vs matching pack barcode preserves exact matchedBy/unit/rate
  vm.runInContext(extractFunc(afterHtml, 'parseScanCodeByRules'), h.ctx);
  h.ctx.db.settings = { scanParseRules: [{ id: 'r1', name: '竖线分隔', enabled: true, mode: 'delimiter', delimiter: '|', skuIndex: 0, batchIndex: 1 }] };
  const ruleSku = h.ctx.resolveExactProductMatch([pMix, pSameSkuBar, pPackRule], 'RL-01|LOT1', { parseScanRules: true });
  assert.equal(ruleSku.p?.id, 'p_rule');
  assert.equal(ruleSku.matchedBy, 'sku');
  assert.equal(ruleSku.matchedRate, 1);
  assert.equal(ruleSku.matchedCode, '');
  const rulePack = h.ctx.resolveExactProductMatch([pMix, pSameSkuBar, pPackRule], 'RL-BOX|LOT1', { parseScanRules: true });
  assert.equal(rulePack.p?.id, 'p_rule');
  assert.equal(rulePack.matchedBy, 'pack_barcode');
  assert.equal(rulePack.matchedUnit, '箱');
  assert.equal(rulePack.matchedRate, 12);

  // 8) Verify stocktake addScan & pickers consume matchedRate / matchedUnit directly (no secondary re-folding)
  assert.match(afterHtml, /return addScan\(p,\s*scanRes,\s*picked\.inp\);/);
  assert.match(afterHtml, /const result = addScan\(p,\s*scanRes,\s*inp\);/);
  assert.match(afterHtml, /matchedUnit !== undefined \? matchedUnit : unitByCode\(p,\s*v\)/);
});

test('Dot 12:07 P1: scan-rule extracted code matches ONLY legal SKU/main/pack barcode in both findProductDetailed and resolveComboProduct', () => {
  const afterHtml = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  const products = [
    // Product named 'MAT-NEW' (NO product has SKU/barcode 'MAT-NEW')
    { id: 'p_name_new', sku: 'OTHER-1', name: 'MAT-NEW', unit: '件', barcode: 'BAR-O1', units: [] },
    // Registered SKU 'MAT-001' + another product whose NAME is 'MAT-001'
    { id: 'p_sku_001', sku: 'MAT-001', name: '轴承A', unit: '件', barcode: 'MAIN-001', units: [] },
    { id: 'p_name_001', sku: 'OTHER-2', name: 'MAT-001', unit: '件', barcode: 'BAR-O2', units: [] },
    // Pack barcode 'BOX-001' colliding with its OWN name AND another product's name
    { id: 'p_pack_c', sku: 'SKU-C', name: 'BOX-001', unit: '个', barcode: 'MAIN-C', units: [{ name: '箱', rate: 10, barcode: 'BOX-001' }] },
    { id: 'p_name_box', sku: 'OTHER-3', name: 'BOX-001', unit: '个', barcode: 'BAR-O3', units: [] },
    // Two SKUs colliding after case folding (genuine code ambiguity)
    { id: 'p_dup_a', sku: 'DUP-A', name: '重码甲', unit: '件', barcode: '', units: [] },
    { id: 'p_dup_b', sku: 'dup-a', name: '重码乙', unit: '件', barcode: '', units: [] },
  ];
  const h = createHarness(afterHtml, products, true);
  h.ctx.window = {};
  vm.runInContext(extractFunc(afterHtml, 'parseScanCodeByRules'), h.ctx);

  const runBothRules = (rule, label, expectedNameInput) => {
    h.ctx.db.settings = { scanParseRules: [rule] };
    // 1) Unregistered extracted code 'MAT-NEW' MUST NOT mis-select product named 'MAT-NEW'
    const detMiss = h.ctx.findProductDetailed(`MAT-NEW${label}`);
    assert.equal(detMiss.p, null, `${rule.mode}: findProductDetailed must reject unregistered code matching product name`);
    const comboMiss = h.ctx.resolveComboProduct(h.idx, `MAT-NEW${label}`, () => true);
    assert.equal(comboMiss.p, undefined, `${rule.mode}: resolveComboProduct must reject unregistered code matching product name`);
    assert.equal(comboMiss.error, undefined, `${rule.mode}: unregistered code must not return false ambiguity`);

    // 2) Registered SKU 'MAT-001' MUST select p_sku_001 with ZERO false ambiguity vs p_name_001
    const detSku = h.ctx.findProductDetailed(`MAT-001${label}`);
    assert.equal(detSku.p?.id, 'p_sku_001');
    assert.equal(detSku.matchedBy, 'sku');
    assert.equal(detSku.matchedRate, 1);
    assert.equal(detSku.parsedScan?.batchNo, 'LOT2026');
    const comboSku = h.ctx.resolveComboProduct(h.idx, `MAT-001${label}`, () => true);
    assert.equal(comboSku.p?.id, 'p_sku_001');
    assert.equal(comboSku.matchedBy, 'sku');
    assert.equal(comboSku.matchedRate, 1);
    assert.equal(comboSku.parsedScan?.batchNo, 'LOT2026');
    assert.equal(h.ctx.window._lastParsedScan?.batchNo, 'LOT2026');
    assert.equal(h.ctx.window._lastParsedScan?.productId, 'p_sku_001');

    // 3) Registered pack barcode 'BOX-001' colliding with own & other product name MUST select p_pack_c with rate=10
    const detPack = h.ctx.findProductDetailed(`BOX-001${label}`);
    assert.equal(detPack.p?.id, 'p_pack_c');
    assert.equal(detPack.matchedBy, 'pack_barcode');
    assert.equal(detPack.matchedUnit, '箱');
    assert.equal(detPack.matchedRate, 10);
    assert.equal(detPack.matchedCode, 'BOX-001');
    const comboPack = h.ctx.resolveComboProduct(h.idx, `BOX-001${label}`, () => true);
    assert.equal(comboPack.p?.id, 'p_pack_c');
    assert.equal(comboPack.matchedBy, 'pack_barcode');
    assert.equal(comboPack.matchedUnit, '箱');
    assert.equal(comboPack.matchedRate, 10);
    assert.equal(comboPack.code, 'BOX-001');
    assert.equal(comboPack.parsedScan?.batchNo, 'LOT2026');

    // 4) Registered main barcode via scan rule preserves main_barcode & rate=1 & batch
    const detMain = h.ctx.findProductDetailed(`MAIN-001${label}`);
    assert.equal(detMain.p?.id, 'p_sku_001');
    assert.equal(detMain.matchedBy, 'main_barcode');
    assert.equal(detMain.matchedRate, 1);
    const comboMain = h.ctx.resolveComboProduct(h.idx, `MAIN-001${label}`, () => true);
    assert.equal(comboMain.p?.id, 'p_sku_001');
    assert.equal(comboMain.matchedBy, 'main_barcode');
    assert.equal(comboMain.matchedRate, 1);
    assert.equal(comboMain.parsedScan?.batchNo, 'LOT2026');

    // 5) Genuine folded two-code ambiguity via scan rule still rejects
    const detAmb = h.ctx.findProductDetailed(`Dup-a${label}`);
    assert.equal(detAmb.p, null);
    assert.equal(detAmb.ambiguous, true);
    const comboAmb = h.ctx.resolveComboProduct(h.idx, `Dup-a${label}`, () => true);
    assert.equal(comboAmb.p, undefined);
    assert.equal(comboAmb.ambiguous, true);
    assert.ok(comboAmb.error);

    // 6) Ordinary manual name/SKU/barcode input (no rule match) stays fully functional
    const manualNameNew = h.ctx.resolveComboProduct(h.idx, expectedNameInput, () => true);
    assert.equal(manualNameNew.p?.id, 'p_name_new');
    assert.equal(manualNameNew.matchedBy, 'name');
    assert.equal(h.ctx.findProductDetailed('轴承A').p?.id, 'p_sku_001');
    assert.equal(h.ctx.resolveComboProduct(h.idx, '轴承A', () => true).p?.id, 'p_sku_001');
    assert.equal(h.ctx.resolveComboProduct(h.idx, 'MAIN-C', () => true).p?.id, 'p_pack_c');
    assert.equal(h.ctx.resolveComboProduct(h.idx, 'MAIN-C', () => true).matchedBy, 'main_barcode');
  };

  runBothRules({ id: 'r_delim', name: '竖线规则', enabled: true, mode: 'delimiter', delimiter: '|', skuIndex: 0, batchIndex: 1 }, '|LOT2026', 'MAT-NEW');
  runBothRules({ id: 'r_regex', name: '正则规则', enabled: true, mode: 'regex', pattern: '^([^#]+)#([A-Za-z0-9]+)$', skuGroup: 1, batchGroup: 2 }, '#LOT2026', 'MAT-NEW');

  // 7) mountProductCombo.search exposes parsedScan product cleanly (no name-lookalike for unregistered label)
  assert.match(afterHtml, /\(result\.qr \|\| result\.parsedScan\) && result\.p \? \[result\.p\] : found\.shown/);
  assert.match(afterHtml, /resolveComboProduct\(index, parsed\.sku, allowed, \{ skuOnly: false, agri: false, allowName: false, _fromRule: true \}\)/);
});

test('Dot 12:36 P2: recognized scan-rule miss never auto-creates raw label as draft product name; guides user to create with extracted SKU while keeping ordinary new names working', () => {
  const afterHtml = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  const products = [
    { id: 'p_name_new', sku: 'OTHER-1', name: 'MAT-NEW', unit: '件', barcode: 'BAR-O1', units: [] },
    { id: 'p_sku_001', sku: 'MAT-001', name: '轴承A', unit: '件', barcode: 'MAIN-001', units: [] },
  ];
  const h = createHarness(afterHtml, products, true);
  h.ctx.window = {};
  vm.runInContext(extractFunc(afterHtml, 'parseScanCodeByRules'), h.ctx);
  h.ctx.db.settings = { scanParseRules: [{ id: 'r1', name: '竖线规则', enabled: true, mode: 'delimiter', delimiter: '|', skuIndex: 0, batchIndex: 1 }] };

  // 1) Unregistered structured label retains parsedScan metadata on miss
  const miss = h.ctx.resolveComboProduct(h.idx, 'MAT-NEW|LOT01', () => true);
  assert.equal(miss.p, undefined);
  assert.equal(miss.error, undefined);
  assert.equal(miss.parsedScan?.matched, true);
  assert.equal(miss.parsedScan?.sku, 'MAT-NEW');
  assert.equal(miss.parsedScan?.batchNo, 'LOT01');

  // 2) comboCanCreate rejects recognized structured scan-rule miss in BOTH explicit=false (Enter) and explicit=true (dropdown)
  assert.equal(h.ctx.comboCanCreate('MAT-NEW|LOT01', miss, false), false);
  assert.equal(h.ctx.comboCanCreate('MAT-NEW|LOT01', miss, true), false);

  // 3) Ordinary hand-typed new product name (no rule match) STILL allowed to auto-create
  const plainMiss = h.ctx.resolveComboProduct(h.idx, '新款不锈钢螺栓', () => true);
  assert.equal(plainMiss.p, undefined);
  assert.equal(plainMiss.parsedScan, undefined);
  assert.equal(h.ctx.comboCanCreate('新款不锈钢螺栓', plainMiss, false), true);
  assert.equal(h.ctx.comboCanCreate('新款不锈钢螺栓', plainMiss, true), true);

  // 4) Registered composite label still matches cleanly with batch preserved
  const hit = h.ctx.resolveComboProduct(h.idx, 'MAT-001|LOT02', () => true);
  assert.equal(hit.p?.id, 'p_sku_001');
  assert.equal(hit.parsedScan?.batchNo, 'LOT02');
  assert.equal(h.ctx.window._lastParsedScan?.batchNo, 'LOT02');

  // 5) Guard checks across mountProductCombo, productPicker, and both pick handlers (stock-in & purchase order)
  assert.match(afterHtml, /result\.parsedScan\?\.matched[\s\S]{0,160}newSku:result\.parsedScan\.sku/);
  assert.match(afterHtml, /function productPicker\(\{wh, have = \[\], onPick, newName, newSku, orderKind\}\)/);
  assert.match(afterHtml, /dir === 'in' && can\('prod\.edit'\) && !qr && !parsedScan\?\.matched/);
  assert.match(afterHtml, /kind === 'purchase' && can\('prod\.edit'\) && !qr && !parsedScan\?\.matched/);
  assert.match(afterHtml, /但商品档案中未找到该编码，请先新建商品档案/);
});

test('Order picker validates entered and converted quantities before committing rows',()=>{
  const source=afterHtml;
  const valid=vm.runInNewContext(slice(source,'function validPickerQty(','function productPicker(')+';validPickerQty',{rateOf:(_,unit)=>unit==='box'?10:1});
  for(const raw of ['','0','-1','Infinity','1.25','9007199254740991'])assert.equal(valid({},raw,'box'),false);
  assert.equal(valid({},'3','box'),true);
  assert.equal(valid({dec:true},'0.0001','kg'),true);
  assert.equal(valid({dec:true},'0.00001','kg'),false);
  assert.equal(valid({dec:true,serial:true},'0.5','box'),false);
});
