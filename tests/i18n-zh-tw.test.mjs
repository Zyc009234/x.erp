import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { start } from './helpers/open-api.mjs';

const require = createRequire(import.meta.url);
const create = require('../src/vendor/i18n.js');
const enCatalog = JSON.parse(fs.readFileSync(new URL('../src/vendor/i18n-en.json', import.meta.url), 'utf8'));
const twCatalog = JSON.parse(fs.readFileSync(new URL('../src/vendor/i18n-zh-TW.json', import.meta.url), 'utf8'));
const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');

const storage = initial => {
  const data = new Map(initial ? Object.entries(initial) : []);
  return { getItem: k => data.get(k) ?? null, setItem: (k, v) => data.set(k, v), data };
};

function fakeDOM() {
  class Element {
    constructor(tag, attrs = {}) {
      this.nodeType = 1;
      this.tagName = tag.toUpperCase();
      this.attrs = { ...attrs };
      this.children = [];
      this.parentElement = null;
      this.isConnected = true;
    }
    append(node) { node.parentElement = this; this.children.push(node); return node; }
    hasAttribute(k) { return Object.hasOwn(this.attrs, k); }
    getAttribute(k) { return this.attrs[k] ?? null; }
    setAttribute(k, v) { this.attrs[k] = String(v); }
    get value() { return this.attrs.value ?? this.children.map(n => n.nodeValue || '').join(''); }
    closest(selector) {
      let n = this;
      while (n) {
        const tags = selector.split(',').map(s => s.trim().toUpperCase());
        if (
          tags.includes(n.tagName) ||
          (selector.includes('[data-i18n-user]') && n.hasAttribute('data-i18n-user')) ||
          (selector.includes('[translate="no"]') && n.attrs.translate === 'no') ||
          (selector.includes('[contenteditable="true"]') && n.attrs.contenteditable === 'true')
        ) return n;
        n = n.parentElement;
      }
      return null;
    }
    querySelectorAll() { return this.children.flatMap(n => n.nodeType === 1 ? [n, ...n.querySelectorAll('*')] : []); }
  }
  const Text = value => ({ nodeType: 3, nodeValue: value, parentElement: null, isConnected: true });
  const body = new Element('body'), documentElement = { lang: 'zh-CN' };
  const document = {
    body,
    documentElement,
    createTreeWalker(root) {
      const list = [];
      const visit = n => { for (const c of n.children || []) { if (c.nodeType === 3) list.push(c); else visit(c); } };
      visit(root);
      let i = 0;
      return { nextNode: () => list[i++] };
    },
  };
  return { Element, Text, body, document };
}

test('通用繁體核心詞彙校對：含簡繁用詞差異與一簡多繁消歧，且保留中文標點不插多餘空格', async () => {
  const api = create({ catalogs: { en: enCatalog, 'zh-TW': twCatalog } });
  await api.setLanguage('zh-TW');
  const expected = [
    ['软件', '軟件'],
    ['打印', '列印'],
    ['打印模板', '列印範本'],
    ['系统设置', '系統設定'],
    ['默认', '預設'],
    ['搜索', '搜尋'],
    ['退出登录', '登出'],
    ['登录密码', '登入密碼'],
    ['导出明细', '匯出明細'],
    ['导入采购单', '匯入採購單'],
    ['刷新', '重新整理'],
    ['新建销售订单', '新增銷售訂單'],
    ['新建采购订单', '新增採購訂單'],
    ['保存偏好', '儲存偏好'],
    ['往来对账', '往來對帳'],
    ['应收账款', '應收帳款'],
    ['应付账款', '應付帳款'],
    ['服务器', '伺服器'],
    ['浏览器', '瀏覽器'],
    ['云备份', '雲端備份'],
    ['手写签字', '手寫簽名'],
    ['序列号', '序號'],
    ['汇总', '彙總'],
    ['汇率', '匯率'],
    ['冲抵', '沖抵'],
    ['冲突', '衝突'],
    ['合并', '合併'],
  ];
  for (const [cn, tw] of expected) {
    assert.equal(api.text(cn), tw, `${cn} -> ${tw}`);
  }
  // 混合標點句子不轉成英文標點，也不插入額外空白
  assert.equal(api.text('请先保存设置，再打印模板！'), '請先儲存設定，再列印範本！');
});

test('三語切換與持久化（zh-CN <-> zh-TW <-> en），DOM 切換不串味、保護業務資料與原生選單值', async () => {
  const st = storage({ erp_prefs: JSON.stringify({ theme: 'light', pageSize: 15 }) });
  const loadedLangs = [];
  const d = fakeDOM();
  const btn = d.body.append(new d.Element('button'));
  const btnText = btn.append(d.Text('打印'));
  const input = d.body.append(new d.Element('input', { value: '深圳软件公司', placeholder: '搜索商品名称', title: '默认搜索' }));
  const opt = d.body.append(new d.Element('option'));
  const optText = opt.append(d.Text('待发货'));
  const userCell = d.body.append(new d.Element('b', { 'data-i18n-user': '' }));
  const userText = userCell.append(d.Text('打印纸'));
  const fixedOpt = d.body.append(new d.Element('option', { value: 'zh-CN', translate: 'no' }));
  const fixedText = fixedOpt.append(d.Text('简体中文'));

  const api = create({
    document: d.document,
    storage: st,
    loadCatalog: async (lang = 'en') => {
      loadedLangs.push(lang);
      return lang === 'zh-TW' ? twCatalog : enCatalog;
    },
  });

  await api.init();
  assert.deepEqual(loadedLangs, []);
  assert.equal(api.getLanguage(), 'zh-CN');

  // 切到繁體中文
  await api.setLanguage('zh-TW');
  assert.deepEqual(loadedLangs, ['zh-TW']);
  assert.equal(JSON.parse(st.getItem('erp_prefs')).language, 'zh-TW');
  assert.equal(d.document.documentElement.lang, 'zh-TW');
  assert.equal(btnText.nodeValue, '列印');
  assert.equal(input.attrs.placeholder, '搜尋商品名稱');
  assert.equal(input.attrs.title, '預設搜尋');
  assert.equal(input.attrs.value, '深圳软件公司');
  assert.equal(opt.value, '待发货');
  assert.equal(optText.nodeValue, '待出貨');
  assert.equal(userText.nodeValue, '打印纸');
  assert.equal(fixedText.nodeValue, '简体中文');

  // 直接從繁體切到英文（必須從原始簡體翻譯，不能拿繁體再去查英文表）
  await api.setLanguage('en');
  assert.equal(d.document.documentElement.lang, 'en');
  assert.equal(btnText.nodeValue, 'Print');
  assert.equal(optText.nodeValue, 'Awaiting shipment');
  assert.equal(fixedText.nodeValue, '简体中文');

  // 直接從英文切回繁體
  await api.setLanguage('zh-TW');
  assert.equal(d.document.documentElement.lang, 'zh-TW');
  assert.equal(btnText.nodeValue, '列印');
  assert.equal(optText.nodeValue, '待出貨');

  // 切回簡體中文
  await api.setLanguage('zh-CN');
  assert.equal(d.document.documentElement.lang, 'zh-CN');
  assert.equal(btnText.nodeValue, '打印');
  assert.equal(optText.nodeValue, '待发货');
  assert.equal(input.attrs.placeholder, '搜索商品名称');

  // 重載恢復 zh-TW
  st.setItem('erp_prefs', JSON.stringify({ theme: 'light', pageSize: 15, language: 'zh-TW' }));
  const reloaded = create({ storage: st, catalogs: { 'zh-TW': twCatalog } });
  await reloaded.init();
  assert.equal(reloaded.getLanguage(), 'zh-TW');
});

test('繁體模式圖表翻譯與業務名稱保護', async () => {
  const api = create({ catalogs: { 'zh-TW': twCatalog } });
  api.setBusinessValues(['深圳软件有限公司', '自定义打印备注']);
  await api.setLanguage('zh-TW');
  assert.equal(api.text('深圳软件有限公司'), '深圳软件有限公司');
  assert.equal(api.text('自定义打印备注'), '自定义打印备注');
  assert.equal(api.text('客户：深圳软件有限公司'), '客戶：深圳软件有限公司');
  const cfg = { data: { labels: ['本月'], datasets: [{ label: '销售额', data: [1234.5] }] } };
  api.translateChart(cfg);
  assert.equal(cfg.data.labels[0], '本月');
  assert.equal(cfg.data.datasets[0].label, '銷售額');
  assert.equal(cfg.data.datasets[0].data[0], 1234.5);
});

test('繁體詞庫全量覆蓋源碼中文片段，介面語言切換含「繁體中文」選項', () => {
  assert.ok(Object.keys(twCatalog).length > 10000);
  for (const [k, v] of Object.entries(twCatalog)) {
    assert.equal(typeof v, 'string', k);
    assert.ok(v.trim(), k);
    assert.doesNotMatch(v, /<script/i, k);
  }
  const src = new URL('../src/', import.meta.url);
  for (const file of ['index.html', ...fs.readdirSync(src).filter(f => f.endsWith('.js'))]) {
    for (const match of fs.readFileSync(new URL(file, src), 'utf8').matchAll(/[\u4e00-\u9fff]+/g)) {
      assert.ok(Object.hasOwn(twCatalog, match[0]), `i18n-zh-TW.json 缺少詞條 (${file}): ${match[0]}`);
    }
  }
  assert.match(html, /id="sLanguage"[\s\S]*zh-TW[\s\S]*繁體中文/);
  assert.match(html, /setInterfaceLanguage[\s\S]*XerpI18n\?\.languages/);
});

test('服務端正常提供 /vendor/i18n-zh-TW.json（JSON MIME、no-cache）', async t => {
  const h = await start();
  t.after(() => h.close());
  const r = await fetch(h.base + '/vendor/i18n-zh-TW.json');
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /application\/json/);
  assert.equal(r.headers.get('cache-control'), 'no-cache');
  const data = await r.json();
  assert.equal(data['软件'], '軟件');
  assert.equal(data['打印'], '列印');
});
