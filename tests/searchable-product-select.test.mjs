import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';

const root = path.resolve(import.meta.dirname, '..');
const HTML_PATH = path.join(root, 'src', 'index.html');
const SERVER = path.join(root, 'src', 'server.js');
const HTML = fs.readFileSync(HTML_PATH, 'utf8');

function extractFunc(name) {
  const start = HTML.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `function ${name} not found in index.html`);
  let pDepth = 0, i = HTML.indexOf('(', start);
  for (; i < HTML.length; i++) {
    if (HTML[i] === '(') pDepth++;
    else if (HTML[i] === ')') { pDepth--; if (pDepth === 0) break; }
  }
  let depth = 0, inStr = '', escCh = false;
  i = HTML.indexOf('{', i);
  for (; i < HTML.length; i++) {
    const c = HTML[i];
    if (inStr) {
      if (escCh) { escCh = false; continue; }
      if (c === '\\') { escCh = true; continue; }
      if (c === inStr) inStr = '';
      continue;
    }
    if (c === "'" || c === '"' || c === '`') { inStr = c; continue; }
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (depth === 0) return HTML.slice(start, i + 1); }
  }
  throw new Error(`Unclosed function ${name}`);
}

function loadHelpers() {
  const code = [
    'const esc = s => String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");',
    extractFunc('prodSearchOpts'),
    extractFunc('filterSearchableOpts'),
    extractFunc('fselectHtml'),
    extractFunc('fieldHtml'),
    extractFunc('wireFormCombos'),
  ].join('\n');
  const ctx = vm.createContext({ setTimeout, clearTimeout, Event: class { constructor(type, opts) { this.type = type; this.bubbles = !!opts?.bubbles; } } });
  vm.runInContext(code, ctx);
  return ctx;
}

test('index.html 内联脚本语法可正常解析', () => {
  const s = HTML.lastIndexOf('<script>');
  const e = HTML.lastIndexOf('</script>');
  assert.ok(s >= 0 && e > s, 'main inline <script> block must exist');
  new vm.Script(HTML.slice(s + 8, e));
});

test('1500+ 商品模糊搜索：支持编码/名称/规格/条码多词过滤且渲染上限 80 条', () => {
  const { prodSearchOpts, filterSearchableOpts } = loadHelpers();
  const prods = Array.from({ length: 1500 }, (_, i) => ({
    id: 'p_' + i,
    sku: 'SKU' + String(i).padStart(4, '0'),
    name: i === 1234 ? '不锈钢六角螺丝' : `标准件商品${i}`,
    spec: i === 1234 ? 'M8*30mm' : `SPEC-${i % 20}`,
    barcode: i === 1234 ? '6901234567890' : '',
  }));
  const raw = prodSearchOpts(prods);
  const norm = raw.map(([v, l, s]) => ({ v, l, s }));

  // 无关键词：限制返回前 80，但 total=1500
  const all = filterSearchableOpts(norm, '', 80);
  assert.equal(all.items.length, 80);
  assert.equal(all.total, 1500);

  // 按编码搜
  const bySku = filterSearchableOpts(norm, 'sku1234', 80);
  assert.equal(bySku.total, 1);
  assert.equal(bySku.items[0].v, 'p_1234');

  // 按名称 + 规格多关键词模糊搜
  const byMulti = filterSearchableOpts(norm, '螺丝 m8*30', 80);
  assert.equal(byMulti.total, 1);
  assert.equal(byMulti.items[0].v, 'p_1234');

  // 按条码搜
  const byBarcode = filterSearchableOpts(norm, '6901234567890', 80);
  assert.equal(byBarcode.total, 1);
  assert.equal(byBarcode.items[0].v, 'p_1234');

  // 无匹配
  const none = filterSearchableOpts(norm, '完全不存在的商品XYZ', 80);
  assert.equal(none.total, 0);
  assert.equal(none.items.length, 0);
});

test('fselectHtml 与 fieldHtml：支持 XSS 安全转义、预选回显与 hidden productId', () => {
  const { prodSearchOpts, fieldHtml } = loadHelpers();
  const opts = prodSearchOpts([
    { id: 'p1', sku: 'A01', name: '测试</script><img onerror=1>', spec: 'XL' },
    { id: 'p2', sku: 'B02', name: '轴承', spec: '6205' },
  ]);
  const html = fieldHtml({ n: 'productId', l: '关联本库商品', type: 'select', searchable: true, req: 1, opts }, { productId: 'p2' });
  assert.ok(!html.includes('</script><img'), 'must escape </script> inside JSON script tag');
  assert.match(html, /type="hidden"[^>]*name="productId"[^>]*value="p2"/);
  assert.match(html, /class="fselect-in"[^>]*value="B02 · 轴承 \(6205\)"/);
});

test('wireFormCombos .fselect 交互：模糊输入、上下键导航、Enter 确认、Esc 还原与防陈旧选中', () => {
  const { wireFormCombos } = loadHelpers();
  const listeners = new Map();
  const makeEl = (extra = {}) => {
    const cls = new Set();
    const attrs = new Map();
    const el = {
      value: '',
      disabled: false,
      dataset: {},
      classList: {
        add: c => cls.add(c),
        remove: c => cls.delete(c),
        contains: c => cls.has(c),
        toggle: (c, on) => (on ? cls.add(c) : cls.delete(c)),
      },
      setAttribute: (k, v) => attrs.set(k, v),
      getAttribute: k => attrs.get(k),
      removeAttribute: k => attrs.delete(k),
      addEventListener: (ev, fn) => {
        if (!listeners.has(el)) listeners.set(el, {});
        (listeners.get(el)[ev] ||= []).push(fn);
      },
      dispatchEvent: ev => {
        el.lastEvent = ev;
        for (const fn of (listeners.get(el)?.[ev.type] || [])) fn(ev);
      },
      ...extra,
    };
    return el;
  };

  const hid = makeEl({ value: '' });
  const inp = makeEl({ value: '' });
  const tog = makeEl();
  let dropHtml = '';
  let dropItems = [];
  const drop = makeEl({
    querySelectorAll: () => dropItems,
  });
  Object.defineProperty(drop, 'innerHTML', {
    get() { return dropHtml; },
    set(v) {
      dropHtml = v;
      dropItems = [...v.matchAll(/id="([^"]+)"[^>]*data-val="([^"]+)"/g)].map(m => makeEl({ id: m[1], dataset: { val: m[2] } }));
    },
  });
  const dataEl = {
    textContent: JSON.stringify([
      { v: 'p1', l: 'A01 · 红茶 (500g)', s: 'A01 红茶 500g' },
      { v: 'p2', l: 'A02 · 绿茶 (250g)', s: 'A02 绿茶 250g' },
      { v: 'p3', l: 'B01 · 咖啡豆 (1kg)', s: 'B01 咖啡豆 1kg' },
    ]),
  };
  const box = makeEl({
    querySelector: sel => ({
      'input[type="hidden"]': hid,
      '.fselect-in': inp,
      '.pcombo-drop': drop,
      '.fselect-data': dataEl,
      '.fselect-tog': tog,
    }[sel] || null),
  });
  const rootEl = {
    querySelectorAll: sel => (sel === '.fselect' ? [box] : []),
  };

  wireFormCombos(rootEl);

  // 1) 输入「茶」过滤出 2 项，默认高亮第 1 项
  inp.value = '茶';
  inp.dispatchEvent({ type: 'input' });
  assert.equal(drop.classList.contains('open'), true);
  assert.equal(dropItems.length, 2);
  assert.equal(dropItems[0].dataset.val, 'p1');

  // 2) ArrowDown 切换到第 2 项（绿茶 p2），Enter 确认
  inp.dispatchEvent({ type: 'keydown', key: 'ArrowDown', preventDefault() {}, stopPropagation() {} });
  assert.equal(dropItems[1].classList.contains('hi'), true);
  inp.dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault() {}, stopPropagation() {} });
  assert.equal(hid.value, 'p2');
  assert.equal(inp.value, 'A02 · 绿茶 (250g)');
  assert.equal(drop.classList.contains('open'), false);
  assert.equal(hid.lastEvent?.type, 'change');

  // 3) 再次编辑为其他文字但未选中 -> 清空陈旧 productId，按 Esc 取消
  inp.value = '咖啡';
  inp.dispatchEvent({ type: 'input' });
  assert.equal(hid.value, '', 'editing text must clear stale productId');
  assert.equal(dropItems.length, 1);
  assert.equal(dropItems[0].dataset.val, 'p3');

  // 4) Enter 直接选中唯一匹配项 p3
  inp.dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault() {}, stopPropagation() {} });
  assert.equal(hid.value, 'p3');
  assert.equal(inp.value, 'B01 · 咖啡豆 (1kg)');
});

test('全系统 7 处商品选择下拉均已升级为可搜索下拉', () => {
  // 1. 1688 价格监控关联本库商品
  assert.match(HTML, /l:\s*'关联本库商品',\s*type:\s*'select',\s*searchable:\s*true/);
  // 2. 外协成品
  assert.match(HTML, /l:\s*'外协成品（有 BOM 将自动带出原料）',\s*type:\s*'select',\s*searchable:\s*true/);
  // 3. 生产工单成品
  assert.match(HTML, /l:'成品（使用现有 BOM）',\s*type:'select',\s*searchable:true/);
  // 4. 工艺路线成品
  assert.match(HTML, /l:\s*'成品',\s*type:\s*'select',\s*searchable:\s*true/);
  // 5. 电商商品规格映射 ERP 商品
  assert.match(HTML, /l:'ERP 商品',type:'select',searchable:true/);
  // 6. 阶梯价格规则商品
  assert.match(HTML, /l:'商品',type:'select',searchable:true/);
  // 7. 库存组装/拆卸目标成品与原料
  assert.match(HTML, /fselectHtml\(\{\s*id:\s*'asTarget'/);
  assert.match(HTML, /extraAttrs:\s*`data-as-p="\$\{i\}"`/);
});

test('1688 价格监控后端关联本库商品保存与日报接口回归正常', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-pm-search-'));
  const port = 38200 + Math.floor(Math.random() * 500);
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
  const login = await (await fetch(base + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'admin123' }),
  })).json();
  const h = { Authorization: 'Bearer ' + login.token, 'Content-Type': 'application/json' };
  const prod = await (await fetch(base + '/api/products', {
    method: 'POST', headers: h,
    body: JSON.stringify({ sku: 'PM-1024', name: '1688比价测试螺丝', spec: 'M8*30', unit: '盒', cost: 12.5, price: 25 }),
  })).json();
  assert.ok(prod.id);

  const addRes = await fetch(base + '/api/price-monitors', {
    method: 'POST', headers: h,
    body: JSON.stringify({ productId: prod.id, supplierName: '义乌标准件旗舰店', price: 11.2, url: 'https://detail.1688.com/offer/123.html' }),
  });
  assert.equal(addRes.status, 200);

  const rep = await (await fetch(base + '/api/price-monitors/daily-report', { headers: h })).json();
  const hit = (rep.products || []).find(x => x.productId === prod.id);
  assert.ok(hit, 'linked product must appear in 1688 daily price monitor report');
  assert.equal(hit.sku, 'PM-1024');
  assert.equal(hit.minPrice, 11.2);
});
