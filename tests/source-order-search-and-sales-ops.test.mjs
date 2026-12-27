import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const root = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(root, 'src', 'index.html'), 'utf8');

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

function loadSourceHelpers(dbOverride = {}) {
  const db = {
    products: [
      { id: 'p1', sku: 'SKU-001', name: '镀锌六角螺栓', spec: 'M10*50', barcode: '6900001111111' },
      { id: 'p2', sku: 'SKU-002', name: '环氧防锈底漆', spec: '20KG/桶', barcode: '6900002222222' },
      { id: 'p3', sku: 'SKU-003', name: '无纺布劳保手套', spec: '均码', barcode: '6900003333333' },
    ],
    ...dbOverride,
  };
  const code = [
    'const esc = s => String(s ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;");',
    'const byId = (arr, id) => (arr || []).find(x => x.id === id) || null;',
    'const sum = (arr, fn) => (arr || []).reduce((a, b) => a + (+fn(b) || 0), 0);',
    'const partyName = (kind, o) => o.partyName || (kind === "sales" ? "默认客户" : "默认供应商");',
    'const lineLeftQty = (kind, o, i) => Math.max(0, (+i.qty || 0) - (+i.fulfilledQty || 0));',
    extractFunc('srcOrderSearchOpts'),
    extractFunc('filterSearchableOpts'),
    extractFunc('fselectHtml'),
    extractFunc('wireFormCombos'),
  ].join('\n');
  const ctx = vm.createContext({
    db,
    setTimeout,
    clearTimeout,
    Event: class { constructor(type, opts) { this.type = type; this.bubbles = !!opts?.bubbles; } },
  });
  vm.runInContext(code, ctx);
  return ctx;
}

test('index.html 内联脚本语法可正常解析', () => {
  const s = HTML.lastIndexOf('<script>');
  const e = HTML.lastIndexOf('</script>');
  assert.ok(s >= 0 && e > s, 'main inline <script> block must exist');
  new vm.Script(HTML.slice(s + 8, e));
});

test('#110 来源订单下拉已切换为 .fselect 可搜索组件（#dSrcWrap + fselectHtml + wireFormCombos）', () => {
  assert.match(HTML, /<div class="field" id="dSrcField"[^>]*><span>来源订单（只显示还有未执行数量的单）<\/span><div id="dSrcWrap"><\/div><\/div>/);
  assert.match(HTML, /wrap\.innerHTML = fselectHtml\(\{\s*id:\s*'dSrc',[\s\S]*?opts:\s*srcOrderSearchOpts\(srcKind, list\)/);
  assert.match(HTML, /wireFormCombos\(wrap\);/);
});

test('#110 srcOrderSearchOpts 支持按单号 / 往来单位 / 商品名称・编码・规格・条码多关键词模糊搜索', () => {
  const { srcOrderSearchOpts, filterSearchableOpts } = loadSourceHelpers();
  const orders = [
    {
      id: 'so1', no: 'SO20261220001', partyName: '华东建材有限公司', date: '2026-12-20',
      items: [{ productId: 'p1', qty: 100, fulfilledQty: 30 }],
    },
    {
      id: 'so2', no: 'SO20261220002', partyName: '南方船舶工程部', date: '2026-12-19',
      items: [{ productId: 'p2', qty: 50, fulfilledQty: 0 }, { productId: 'p3', qty: 200, fulfilledQty: 50 }],
    },
  ];
  const raw = srcOrderSearchOpts('sales', orders);
  assert.equal(raw[0][0], '');
  assert.equal(raw[0][1], '不关联订单');
  assert.equal(raw[1][1], 'SO20261220001 · 华东建材有限公司 · 未执行 70');
  assert.equal(raw[2][1], 'SO20261220002 · 南方船舶工程部 · 未执行 200');

  const norm = raw.map(([v, l, s]) => ({ v, l, s }));

  const pickIds = q => Array.from(filterSearchableOpts(norm, q).items, x => x.v);

  // 1) 按单号搜
  assert.deepEqual(pickIds('20261220001'), ['so1']);
  // 2) 按往来单位搜
  assert.deepEqual(pickIds('南方船舶'), ['so2']);
  // 3) 按商品名称搜
  assert.deepEqual(pickIds('防锈底漆'), ['so2']);
  // 4) 按商品编码搜
  assert.deepEqual(pickIds('sku-001'), ['so1']);
  // 5) 按商品规格搜
  assert.deepEqual(pickIds('m10*50'), ['so1']);
  // 6) 按条码搜
  assert.deepEqual(pickIds('6900003333333'), ['so2']);
  // 7) 跨字段多关键词（客户 + 商品名）
  assert.deepEqual(pickIds('华东 螺栓'), ['so1']);
  // 8) 无匹配
  assert.equal(filterSearchableOpts(norm, '不存在的订单XYZ').total, 0);
});

test('#110 fselectHtml 与 wireFormCombos 来源订单交互：未关联时输入框留空、搜索选中、清空与选不关联均触发 change', () => {
  const { srcOrderSearchOpts, fselectHtml, wireFormCombos } = loadSourceHelpers();
  const orders = [
    { id: 'po1', no: 'PO20261220008', partyName: '义乌五金厂', items: [{ productId: 'p1', qty: 20, fulfilledQty: 5 }] },
    { id: 'po2', no: 'PO20261220009', partyName: '青岛涂料厂', items: [{ productId: 'p2', qty: 10, fulfilledQty: 0 }] },
  ];
  const opts = srcOrderSearchOpts('purchase', orders);

  // 未选来源订单时，hidden value 为 ""，文本输入 value 也为 "" 方便直接打字搜索
  const htmlEmpty = fselectHtml({
    id: 'dSrc', value: '', opts,
    ph: '不关联订单（输入单号 / 往来单位 / 商品搜索…）',
    emptyText: '未找到匹配订单，请换个关键词',
    moreHint: '继续输入单号/往来单位/商品缩小范围…',
  });
  assert.match(htmlEmpty, /type="hidden" id="dSrc" value=""/);
  assert.match(htmlEmpty, /class="fselect-in" value=""/);
  assert.match(htmlEmpty, /data-empty="未找到匹配订单，请换个关键词"/);

  // 预选 po2 时回显订单标签
  const htmlPre = fselectHtml({ id: 'dSrc', value: 'po2', opts });
  assert.match(htmlPre, /type="hidden" id="dSrc" value="po2"/);
  assert.match(htmlPre, /class="fselect-in" value="PO20261220009 · 青岛涂料厂 · 未执行 10"/);

  // 模拟 DOM 交互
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
        el.events = el.events || [];
        el.events.push(ev);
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
  const drop = makeEl({ querySelectorAll: () => dropItems });
  Object.defineProperty(drop, 'innerHTML', {
    get() { return dropHtml; },
    set(v) {
      dropHtml = v;
      dropItems = [...v.matchAll(/id="([^"]+)"[^>]*data-val="([^"]*)"/g)].map(m => makeEl({ id: m[1], dataset: { val: m[2] } }));
    },
  });
  const dataEl = {
    textContent: JSON.stringify(opts.map(([v, l, s]) => ({ v, l, s }))),
  };
  const box = makeEl({
    dataset: { empty: '未找到匹配订单，请换个关键词', more: '继续输入单号/往来单位/商品缩小范围…' },
    querySelector: sel => ({
      'input[type="hidden"]': hid,
      '.fselect-in': inp,
      '.pcombo-drop': drop,
      '.fselect-data': dataEl,
      '.fselect-tog': tog,
    }[sel] || null),
  });
  wireFormCombos({ querySelectorAll: sel => (sel === '.fselect' ? [box] : []) });

  // 1) 输入商品关键词「底漆」匹配 po2，回车选中
  inp.value = '底漆';
  inp.dispatchEvent({ type: 'input' });
  assert.equal(dropItems.length, 1);
  assert.equal(dropItems[0].dataset.val, 'po2');
  inp.dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault() {}, stopPropagation() {} });
  assert.equal(hid.value, 'po2');
  assert.equal(inp.value, 'PO20261220009 · 青岛涂料厂 · 未执行 10');
  assert.equal(hid.events.length, 1);

  // 2) 搜索无匹配时展示订单专属空提示
  inp.value = '无此单号999';
  inp.dispatchEvent({ type: 'input' });
  assert.ok(dropHtml.includes('未找到匹配订单，请换个关键词'));

  // 3) 再次选中 po1 后，直接清空输入框 -> 立即清空 hidden 并触发 change
  inp.value = '义乌';
  inp.dispatchEvent({ type: 'input' });
  inp.dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault() {}, stopPropagation() {} });
  assert.equal(hid.value, 'po1');
  const prevEvents = hid.events.length;
  inp.value = '';
  inp.dispatchEvent({ type: 'input' });
  assert.equal(hid.value, '');
  assert.equal(hid.events.length, prevEvents + 1);

  // 4) 选中 po1 后，通过点击「不关联订单」恢复空值并触发 change
  inp.value = 'po20261220008';
  inp.dispatchEvent({ type: 'input' });
  inp.dispatchEvent({ type: 'keydown', key: 'Enter', preventDefault() {}, stopPropagation() {} });
  assert.equal(hid.value, 'po1');
  const beforeClear = hid.events.length;
  inp.dispatchEvent({ type: 'focus' });
  assert.equal(dropItems[0].dataset.val, '');
  drop.dispatchEvent({ type: 'click', target: { closest: () => dropItems[0] }, preventDefault() {}, stopPropagation() {} });
  assert.equal(hid.value, '');
  assert.equal(inp.value, '');
  assert.equal(hid.events.length, beforeClear + 1);
});

test('#111 销售单列表操作列「查看」在全部状态下均排第一位，其余按钮顺序保持不变', () => {
  const opsStart = HTML.indexOf('function orderOps(kind, o) {');
  const opsEnd = HTML.indexOf('\n// 可搜索的客户', opsStart);
  assert.ok(opsStart >= 0 && opsEnd > opsStart);

  const makeCtx = (approveOn = false) => {
    const ctx = vm.createContext({
      ORD: {
        sales: { db: 'sales', payWord: '收款', paidKey: 'received', statuses: ['待发货', '已发货', '已完成', '已作废'] },
        salesReturn: { db: 'salesReturns', srcOk: ['已发货', '已完成'], statuses: ['待入库', '已入库', '已作废'] },
        purchase: { db: 'purchases', payWord: '付款', paidKey: 'paid', statuses: ['待审核', '已审核', '已入库', '已完成', '已作废'] },
        purchaseReturn: { db: 'purchaseReturns', srcOk: ['已入库', '已完成'], statuses: ['待出库', '已出库', '已作废'] },
      },
      db: { stockDocs: [] },
      tbtn: (label) => `[${label}]`,
      unpaidOf: () => 100,
      can: () => true,
      isAdmin: () => true,
      orderApproveOn: () => approveOn,
      orderHasDocs: () => false,
      byId: () => null,
    });
    vm.runInContext(HTML.slice(opsStart, opsEnd), ctx);
    return ctx;
  };

  const extractLabels = str => [...str.matchAll(/\[([^\]]+)\]/g)].map(m => m[1]);

  // 1) 待审核（未开审核）
  const cNoApp = makeCtx(false);
  assert.deepEqual(
    extractLabels(cNoApp.orderOps('sales', { id: 's0', status: '待审核', items: [] })),
    ['查看', '发货', '编辑', '收款', '组合收款', '复制复购', '生成销售合同', '直转采购单', '生成采购申请'],
  );

  // 2) 待审核（开启审核）
  const cApp = makeCtx(true);
  assert.deepEqual(
    extractLabels(cApp.orderOps('sales', { id: 's0a', status: '待审核', items: [] })),
    ['查看', '审核', '驳回', '编辑', '收款', '组合收款', '复制复购', '生成销售合同', '直转采购单', '生成采购申请'],
  );

  // 3) 待发货（含部分已发货 + 无付款可作废）
  assert.deepEqual(
    extractLabels(cNoApp.orderOps('sales', { id: 's1', status: '待发货', items: [{ fulfilledQty: 2 }] })),
    ['查看', '发货', '编辑', '收款', '组合收款', '完成发货', '复制复购', '生成销售合同', '直转采购单', '生成采购申请', '退货', '作废'],
  );

  // 4) 已发货
  assert.deepEqual(
    extractLabels(cNoApp.orderOps('sales', { id: 's2', status: '已发货', items: [] })),
    ['查看', '完成', '编辑', '收款', '组合收款', '退货', '复制复购', '生成销售合同'],
  );

  // 5) 已完成
  assert.deepEqual(
    extractLabels(cNoApp.orderOps('sales', { id: 's3', status: '已完成', items: [] })),
    ['查看', '收款', '组合收款', '退货', '复制复购', '生成销售合同'],
  );

  // 6) 已作废
  assert.deepEqual(
    extractLabels(cNoApp.orderOps('sales', { id: 's4', status: '已作废', items: [] })),
    ['查看', '复制复购', '删除'],
  );

  // 7) 详情弹窗底部自动剔除「查看」仍正常
  const raw = cNoApp.orderOps('sales', { id: 's1', status: '待发货', items: [] });
  const modalFoot = raw.replace('[查看]', '');
  assert.ok(!modalFoot.includes('[查看]'));
  assert.equal(extractLabels(modalFoot)[0], '发货');

  // 8) 采购单仍保持「查看」排第一
  assert.equal(extractLabels(cNoApp.orderOps('purchase', { id: 'p1', status: '已审核', items: [] }))[0], '查看');
});
