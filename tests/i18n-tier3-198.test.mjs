import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { start } from './helpers/open-api.mjs';

const require = createRequire(import.meta.url);
const create = require('../src/vendor/i18n.js');
const en = JSON.parse(fs.readFileSync(new URL('../src/vendor/i18n-en.json', import.meta.url), 'utf8'));
const tw = JSON.parse(fs.readFileSync(new URL('../src/vendor/i18n-zh-TW.json', import.meta.url), 'utf8'));
const es = JSON.parse(fs.readFileSync(new URL('../src/vendor/i18n-es.json', import.meta.url), 'utf8'));
const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');

test('#198 P2-11: EN/ZH-TW/ES catalogs cover 100% of Chinese fragments in src/, zero Han leaks in EN/ES, zero script tags', () => {
  for (const [lang, cat] of [['en', en], ['zh-TW', tw], ['es', es]]) {
    assert.ok(Object.keys(cat).length >= 16000, `${lang} catalog size must reflect full update`);
    for (const [k, v] of Object.entries(cat)) {
      assert.equal(typeof v, 'string', `${lang}:${k}`);
      assert.ok(v.trim().length > 0, `${lang}:${k} must be non-empty`);
      assert.doesNotMatch(v, /<script/i, `${lang}:${k}`);
      if (lang === 'en' || lang === 'es') {
        assert.doesNotMatch(v, /[\u4e00-\u9fff]/, `${lang}:${k} must not contain Han characters: ${v}`);
      }
    }
  }
  const srcDir = new URL('../src/', import.meta.url);
  for (const file of ['index.html', ...fs.readdirSync(srcDir).filter(f => f.endsWith('.js'))]) {
    const content = fs.readFileSync(new URL(file, srcDir), 'utf8');
    for (const m of content.matchAll(/[\u4e00-\u9fff]+/g)) {
      const frag = m[0];
      assert.ok(Object.hasOwn(en, frag), `en missing (${file}): ${frag}`);
      assert.ok(Object.hasOwn(tw, frag), `zh-TW missing (${file}): ${frag}`);
      assert.ok(Object.hasOwn(es, frag), `es missing (${file}): ${frag}`);
    }
  }
});

test('#198 P2-11: audit-cited phrases translate as natural whole phrases in EN/ZH-TW/ES and business values stay original', async () => {
  const api = create({ catalogs: { en, 'zh-TW': tw, es } });
  api.setBusinessValues(['客户张三', '测试商品A']);
  const keys = [
    '树形选择商品分类',
    '回到首页',
    '跳转页码',
    '预退款待入库',
    '预退款待出库',
    '撤回预退款',
    '在途退货',
    '新建一级大类',
    '搜索分类名称',
    '供应商单价',
    '不借用客户应收期初',
    '首次登录',
    '请修改初始密码',
  ];
  for (const lang of ['en', 'zh-TW', 'es']) {
    await api.setLanguage(lang);
    for (const k of keys) {
      const out = api.text(k);
      assert.ok(out && out.trim().length > 0, `${lang} empty for ${k}`);
      if (lang === 'en' || lang === 'es') {
        assert.doesNotMatch(out, /[\u4e00-\u9fff]/, `${lang} mixed Han in ${k} => ${out}`);
      }
    }
    assert.equal(api.text('客户张三'), '客户张三', `${lang} must protect business customer name`);
    assert.equal(api.text('测试商品A'), '测试商品A', `${lang} must protect business product name`);
  }
  await api.setLanguage('en');
  assert.doesNotMatch(api.text('树形选择商品分类'), /树形 Select/i);
  assert.doesNotMatch(api.text('回到首页'), /回 Present|page\(s\)/i);
  assert.doesNotMatch(api.text('跳转页码'), /跳转 Page/i);
});

test('payRedo route regression: uses plural /api/orders/:kind/:id/pays/:fid and live DELETE returns 200', async t => {
  assert.match(html, /payRedo:[\s\S]*DELETE', `\/api\/orders\/\$\{kind\}\/\$\{oid\}\/pays\/\$\{fid\}`[\s\S]*orderAct\('pay', kind, oid\)/);
  assert.doesNotMatch(html, /payRedo:[\s\S]*\/pay\/\$\{fid\}`/);
  assert.doesNotMatch(html, /payRedo:[\s\S]*orderPay\(/);
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'], docApprove: { in: false, out: false } });
  const c = await h.ok('POST', '/api/customers', { name: '重收客户' });
  const p = await h.ok('POST', '/api/products', { name: '重收品', unit: '个', stock: 5, cost: 10, price: 50 });
  const so = await h.ok('POST', '/api/orders/sales', { partyId: c.id, date: new Date().toLocaleDateString('en-CA'), items: [{ productId: p.id, qty: 1, price: 50 }] });
  const pay = await h.ok('POST', `/api/orders/sales/${so.id}/pay`, { amount: 50, payKey: 'payredo-test-1' });
  const del = await h.admin('DELETE', `/api/orders/sales/${so.id}/pays/${pay.lastFinanceId}`);
  assert.equal(del.status, 200);
  assert.equal(del.data.received, 0);
});
