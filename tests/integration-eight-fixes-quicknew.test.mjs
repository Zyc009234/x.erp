import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const HTML = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');

function extractFunc(name) {
  const sig = `function ${name}(`;
  const s = HTML.indexOf(sig);
  assert.ok(s >= 0, `function not found: ${name}`);
  const endMarker = '\n// 新商品编码建议：';
  const e = HTML.indexOf(endMarker, s);
  assert.ok(e > s, `end marker not found for: ${name}`);
  return HTML.slice(s, e);
}

function makeEl(id = '') {
  const listeners = new Map();
  const el = {
    id,
    value: '',
    placeholder: '',
    textContent: '',
    innerHTML: '',
    hidden: false,
    disabled: false,
    isConnected: true,
    style: {},
    dataset: {},
    className: '',
    focused: false,
    parentNode: null,
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatchEvent(ev) {
      for (const fn of (listeners.get(ev.type) || [])) fn(ev);
    },
    focus() { el.focused = true; },
    remove() { el.isConnected = false; },
    querySelector(sel) { return this._qs ? this._qs(sel) : null; },
    querySelectorAll() { return []; },
    click() { if (el.onclick) return el.onclick({ target: el }); },
  };
  return el;
}

function runProductPickerScenario(opts = {}) {
  const els = new Map();
  const ensure = id => { if (!els.has(id)) els.set(id, makeEl(id)); return els.get(id); };
  const mainWrap = makeEl('mainWrap');
  const pkWrap = makeEl('pkWrap'); pkWrap.parentNode = mainWrap;
  const footMain = makeEl('footMain');
  const headH3 = makeEl('headH3');
  const modalRoot = makeEl('pickMask');
  modalRoot._qs = sel => {
    if (sel === '.pk-wrap') return pkWrap;
    if (sel === '.m-head h3') return headH3;
    if (sel === '.m-foot:not(#pkNewFoot)') return footMain;
    return null;
  };
  const body = { appendChild() {}, querySelector: () => null };
  const qs = sel => {
    if (sel.startsWith('#')) return ensure(sel.slice(1));
    return null;
  };

  // Seed value attributes from box.innerHTML assignments so initial HTML values match browser DOM
  const pkNew = ensure('pkNew');
  Object.defineProperty(pkNew, 'innerHTML', {
    get() { return this._html || ''; },
    set(html) {
      this._html = html;
      for (const m of html.matchAll(/<input[^>]*\bid="([^"]+)"[^>]*>/g)) {
        const inp = ensure(m[1]);
        const vm2 = m[0].match(/\bvalue="([^"]*)"/);
        inp.value = vm2 ? vm2[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>') : '';
        const pm = m[0].match(/\bplaceholder="([^"]*)"/);
        inp.placeholder = pm ? pm[1] : '';
      }
    },
  });

  const apiCalls = [];
  const pendingPreviews = [];
  const toasts = [];
  const pickedIds = [];
  let closed = false;
  let postBehavior = opts.postBehavior || (async (_m, _p, bodyData) => ({ id: 'p_created', sku: bodyData.sku || 'G000001' }));

  const ctx = vm.createContext({
    console, Promise, Set, Map, Array, Object, String, Number, RegExp, Date, encodeURIComponent,
    db: { products: opts.products || [{ id: 'p_old', sku: 'P0000', name: '旧商品', unit: '个', category: '默认', stock: 1 }] },
    document: {
      body,
      createElement: () => modalRoot,
      querySelector: qs,
      getElementById: id => ensure(id),
    },
    $: qs,
    $$: () => [],
    esc: s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]),
    ic: () => '',
    num: n => String(n ?? 0),
    money: n => String(n ?? 0),
    salesCurrency: () => 'CNY',
    can: () => true,
    canCost: () => true,
    canSalePrice: () => true,
    multiWh: () => false,
    whName: () => '',
    whQty: () => 0,
    cats: () => ['默认', '工具'],
    units: () => ['个', '件'],
    defaultProdUnit: () => '个',
    catPaths: a => [...new Set(a)],
    compareCatPathNatural: (a, b) => String(a).localeCompare(String(b), 'zh'),
    resolveCategory: c => ({ path: c || '未分类' }),
    getCatCtx: () => null,
    catMatch: () => true,
    renderCollapsibleCatTree: () => '',
    pimg: () => '',
    prodHover: () => '',
    syncScanFab: () => {},
    closePicker: () => { closed = true; modalRoot.isConnected = false; },
    reload: async () => {},
    toast: (msg, kind) => toasts.push({ msg, kind }),
    nextSku: () => 'P0001',
    resolveCatRuleClient: opts.resolveCatRuleClient || (catVal => catVal === '工具' ? { matched: true, prefix: 'G', digits: 6 } : { matched: false }),
    api: (method, path, payload) => {
      apiCalls.push({ method, path, payload });
      if (method === 'GET' && path.startsWith('/api/products/sku-preview')) {
        return new Promise(resolve => pendingPreviews.push({ path, resolve }));
      }
      if (method === 'POST' && path === '/api/products') {
        return postBehavior(method, path, payload);
      }
      return Promise.resolve({});
    },
  });

  vm.runInContext(extractFunc('productPicker'), ctx);
  ctx.productPicker({
    newSku: opts.newSku,
    newName: opts.newName,
    onPick: ids => pickedIds.push(...ids),
  });
  closed = false;
  modalRoot.isConnected = true;

  return {
    els, ensure, apiCalls, pendingPreviews, toasts, pickedIds,
    isClosed: () => closed,
    flushPreviews: async (resolver) => {
      while (pendingPreviews.length) {
        const p = pendingPreviews.shift();
        p.resolve(resolver(p.path));
      }
      await new Promise(r => setImmediate(r));
      await new Promise(r => setImmediate(r));
    },
  };
}

test('explicit non-barcode newSku (full-width, Chinese, underscore, short, ASCII) survives async sku-preview & category rule switch', async () => {
  for (const sku of ['ＡＢＣ１２３', '中文物资01', 'A_123', 'Q1', 'ABC123']) {
    const sc = runProductPickerScenario({ newSku: sku });
    assert.equal(sc.ensure('qnSku').value, sku, `${sku}: initial #qnSku`);
    assert.equal(sc.ensure('qnBar').value, '', `${sku}: #qnBar must stay empty`);
    assert.equal(sc.ensure('qnName').value, '', `${sku}: #qnName must stay empty`);

    // 1) Initial async sku-preview returns ruleMatched: false -> MUST NOT overwrite with P0001
    await sc.flushPreviews(() => ({ ruleMatched: false }));
    assert.equal(sc.ensure('qnSku').value, sku, `${sku}: after ruleMatched=false preview`);

    // 2) Switch category to '工具' (has custom rule G+6位) & resolve async preview ruleMatched: true -> MUST NOT clear #qnSku
    sc.ensure('qnCat').value = '工具';
    sc.ensure('qnCat').dispatchEvent({ type: 'change' });
    await sc.flushPreviews(() => ({ ruleMatched: true, prefix: 'G', digits: 6, nextSku: 'G000001' }));
    assert.equal(sc.ensure('qnSku').value, sku, `${sku}: after category rule preview`);

    // 3) Fill name and submit -> POST /api/products sends EXACT explicit sku!
    sc.ensure('qnName').value = `测试商品-${sku}`;
    await sc.ensure('qnOk').click();
    const postCall = sc.apiCalls.find(c => c.method === 'POST' && c.path === '/api/products');
    assert.ok(postCall, `${sku}: expected POST /api/products`);
    assert.equal(postCall.payload.sku, sku, `${sku}: POST payload.sku must remain exact`);
    assert.equal(sc.isClosed(), true, `${sku}: picker closes after successful create`);
  }
});

test('explicit 8-14 digit barcode pre-fills #qnBar and keeps category auto-numbering working', async () => {
  const sc = runProductPickerScenario({ newSku: '6901234567890' });
  assert.equal(sc.ensure('qnBar').value, '6901234567890');
  assert.equal(sc.ensure('qnName').value, '');
  assert.equal(sc.ensure('qnSku').value, 'P0001');

  await sc.flushPreviews(() => ({ ruleMatched: false }));
  assert.equal(sc.ensure('qnSku').value, 'P0001');

  // Switching to category '工具' clears auto-sku to '' so server allocates G000001
  sc.ensure('qnCat').value = '工具';
  sc.ensure('qnCat').dispatchEvent({ type: 'change' });
  await sc.flushPreviews(() => ({ ruleMatched: true, prefix: 'G', digits: 6, nextSku: 'G000001' }));
  assert.equal(sc.ensure('qnSku').value, '');
  sc.ensure('qnName').value = '条码自动续号商品';
  await sc.ensure('qnOk').click();
  const postCall = sc.apiCalls.find(c => c.method === 'POST' && c.path === '/api/products');
  assert.equal(postCall.payload.sku, '');
  assert.equal(postCall.payload.barcode, '6901234567890');
});

test('user manually editing or clearing explicit SKU works, and duplicate SKU surfaces server error without closing', async () => {
  // Edit explicit SKU to custom value
  const sc1 = runProductPickerScenario({ newSku: 'Q1' });
  await sc1.flushPreviews(() => ({ ruleMatched: false }));
  sc1.ensure('qnSku').value = 'CUSTOM_99';
  sc1.ensure('qnSku').dispatchEvent({ type: 'input' });
  sc1.ensure('qnCat').value = '工具';
  sc1.ensure('qnCat').dispatchEvent({ type: 'change' });
  await sc1.flushPreviews(() => ({ ruleMatched: true, prefix: 'G', digits: 6, nextSku: 'G000001' }));
  assert.equal(sc1.ensure('qnSku').value, 'CUSTOM_99');

  // Clear explicit SKU -> opts back into category rule auto-numbering
  sc1.ensure('qnSku').value = '';
  sc1.ensure('qnSku').dispatchEvent({ type: 'input' });
  sc1.ensure('qnName').value = '清空转自动';
  await sc1.ensure('qnOk').click();
  assert.equal(sc1.apiCalls.find(c => c.method === 'POST').payload.sku, '');

  // Duplicate SKU error stays open & shows toast
  const sc2 = runProductPickerScenario({
    newSku: 'A_123',
    postBehavior: async () => { throw new Error('商品编码 A_123 已存在'); },
  });
  await sc2.flushPreviews(() => ({ ruleMatched: false }));
  sc2.ensure('qnName').value = '重码测试';
  await sc2.ensure('qnOk').click();
  await new Promise(r => setImmediate(r));
  assert.equal(sc2.isClosed(), false, `expected open, toasts=${JSON.stringify(sc2.toasts)} calls=${JSON.stringify(sc2.apiCalls)}`);
  assert.equal(sc2.ensure('qnOk').disabled, false);
  assert.ok(sc2.toasts.some(t => t.kind === 'error' && t.msg.includes('已存在')));
});

test('ordinary manual newName keeps name pre-filled and honors category rule auto-numbering', async () => {
  const sc = runProductPickerScenario({ newName: '新款不锈钢螺栓' });
  assert.equal(sc.ensure('qnName').value, '新款不锈钢螺栓');
  assert.equal(sc.ensure('qnBar').value, '');
  sc.ensure('qnCat').value = '工具';
  sc.ensure('qnCat').dispatchEvent({ type: 'change' });
  await sc.flushPreviews(() => ({ ruleMatched: true, prefix: 'G', digits: 6, nextSku: 'G000001' }));
  assert.equal(sc.ensure('qnSku').value, '');
  await sc.ensure('qnOk').click();
  const postCall = sc.apiCalls.find(c => c.method === 'POST');
  assert.equal(postCall.payload.sku, '');
  assert.equal(postCall.payload.name, '新款不锈钢螺栓');
});
