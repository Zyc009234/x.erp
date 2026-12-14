import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { start } from './helpers/open-api.mjs';

const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
const badNames = ['空//层', '长'.repeat(41), '控\u0001制', '零\u0000字符', '\t边界控制符', '四/级/旧/分类', '   '];
const esc = x => String(x ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
function source(name) {
  const start = html.search(new RegExp('^(?:async )?function ' + name + '\\(', 'm'));
  assert.ok(start >= 0, name);
  const rest = html.slice(start), end = rest.slice(1).search(/\n(?:function |async function |const [A-Za-z]|let [A-Za-z]|\/\* =)/);
  return end < 0 ? rest : rest.slice(0, end + 1);
}
async function setup(t) {
  const h = await start(); t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'] });
  h.data = async () => (await h.ok('GET', '/api/data')).data;
  h.product = (name, category = '') => h.ok('POST', '/api/products', { name, category, unit: '个', stock: 10, price: 10, cost: 5 });
  return h;
}
// Inject historical records into an isolated test DB, since current create APIs correctly reject these names.
function seedLegacy(h, categories, products = []) {
  const sql = new DatabaseSync(path.join(h.dir, 'erp.db'));
  try {
    sql.exec('PRAGMA busy_timeout=5000');
    const settings = JSON.parse(sql.prepare("SELECT value FROM meta WHERE key='settings'").get().value);
    settings.categories = categories;
    sql.prepare("UPDATE meta SET value=? WHERE key='settings'").run(JSON.stringify(settings));
    for (const p of products) {
      const old = JSON.parse(sql.prepare("SELECT data FROM docs WHERE col='products' AND id=?").get(p.id).data);
      sql.prepare("UPDATE docs SET data=? WHERE col='products' AND id=?").run(JSON.stringify({ ...old, category: p.category }), p.id);
    }
  } finally { sql.close(); }
}
const settings = async h => (await h.ok('GET', '/api/data')).settings;

test('category delete ignores unrelated legacy empty/long/control names, preserves them, and only clears the selected products', async t => {
  const h = await setup(t), selected = await h.product('待删分类商品', '可删除'), other = await h.product('旧坏分类商品');
  seedLegacy(h, ['可删除', '保留', ...badNames], [{ id: other.id, category: badNames[2] }]);
  const result = await h.ok('PUT', '/api/categories', { remove: '可删除' });
  assert.equal(result.changed, 1); assert.ok(result.categories.includes('保留'));
  for (const name of badNames) assert.ok(result.categories.includes(name), JSON.stringify(name));
  const d = await h.data(); assert.equal(d.products.find(p => p.id === selected.id).category, '');
  assert.equal(d.products.find(p => p.id === other.id).category, badNames[2]); assert.ok(d.products.every(p => p.stock === 10 && p.cost === 5));
});

test('legal subtree rename tolerates unrelated bad names and retains other stored categories', async t => {
  const h = await setup(t), p = await h.product('三级商品', '旧/子/叶');
  seedLegacy(h, ['旧', '旧/子', '旧/子/叶', '其他新分类', ...badNames]);
  const result = await h.ok('PUT', '/api/categories', { rename: { from: '旧', to: '新' } });
  assert.equal(result.changed, 1); assert.ok(result.categories.includes('新/子/叶')); assert.ok(result.categories.includes('其他新分类'));
  for (const name of badNames) assert.ok(result.categories.includes(name));
  assert.equal((await h.data()).products.find(x => x.id === p.id).category, '新/子/叶');
});

for (const [index, bad] of badNames.entries()) test('repair a legacy bad category into a legal name: ' + JSON.stringify(bad), async t => {
  const h = await setup(t), p = await h.product('历史商品'), other = await h.product('无关商品');
  const unrelated = bad === badNames[2] ? badNames[1] : badNames[2];
  seedLegacy(h, [bad, unrelated, '保留'], [{ id: p.id, category: bad }, { id: other.id, category: unrelated }]);
  const to = '修复分类' + index;
  const result = await h.ok('PUT', '/api/categories', { list: [bad, unrelated, '保留'], rename: { from: bad, to } });
  assert.equal(result.changed, 1); assert.ok(result.categories.includes(to)); assert.ok(!result.categories.includes(bad));
  assert.ok(result.categories.includes(unrelated)); assert.ok(result.categories.includes('保留'));
  const d = await h.data(); assert.equal(d.products.find(x => x.id === p.id).category, to);
  assert.equal(d.products.find(x => x.id === other.id).category, unrelated); assert.ok(d.products.every(x => x.stock === 10));
});

test('adding a legal category with old malformed names succeeds, while new malformed entries name their exact offending path', async t => {
  const h = await setup(t); seedLegacy(h, badNames);
  const added = await h.ok('PUT', '/api/categories', { list: [...badNames, '新/子'] });
  assert.ok(added.categories.includes('新/子')); for (const name of badNames) assert.ok(added.categories.includes(name));
  for (const value of ['新增//错误', '新'.repeat(41), '新\u0000错', '\n新', '新/增/四/级']) {
    const before = await settings(h), r = await h.admin('PUT', '/api/categories', { list: [...before.categories, value] });
    assert.equal(r.status, 400); assert.ok(r.data.error.includes(JSON.stringify(value)), r.data.error);
    assert.deepEqual(await settings(h), before);
  }
});

test('invalid rename targets and still-invalid descendants fail atomically with a specific name; product create validation stays strict', async t => {
  const h = await setup(t), p = await h.product('旧子类商品'); seedLegacy(h, ['根', '根//叶', '无关'], [{ id: p.id, category: '根//叶' }]);
  let r = await h.admin('PUT', '/api/categories', { rename: { from: '根', to: '新根' } });
  assert.equal(r.status, 400); assert.ok(r.data.error.includes(JSON.stringify('根//叶')), r.data.error);
  assert.equal((await h.data()).products[0].category, '根//叶');
  r = await h.admin('PUT', '/api/categories', { rename: { from: '根//叶', to: '仍//错误' } });
  assert.equal(r.status, 400); assert.ok(r.data.error.includes(JSON.stringify('仍//错误')));
  assert.equal((await h.admin('POST', '/api/products', { name: '不得新增', unit: '个', category: '新//错误' })).status, 400);
  assert.equal((await h.data()).products.length, 1);
});

test('parent delete remains blocked until children are handled, including historical malformed descendants', async t => {
  const h = await setup(t), p = await h.product('子类商品'); seedLegacy(h, ['父', '父//叶', '无关'], [{ id: p.id, category: '父//叶' }]);
  const before = await settings(h), r = await h.admin('PUT', '/api/categories', { remove: '父' });
  assert.equal(r.status, 400); assert.match(r.data.error, /子分类/); assert.deepEqual(await settings(h), before);
  await h.ok('PUT', '/api/categories', { rename: { from: '父//叶', to: '正常叶' } });
  assert.equal((await h.admin('PUT', '/api/categories', { remove: '父' })).status, 200);
  assert.equal((await h.data()).products[0].category, '正常叶');
});

function categoryUi(categories, products = []) {
  const nodes = {}, calls = [], messages = [], confirms = [];
  const c = { db: { settings: { categories }, products }, CATS: [], esc, can: () => true, tbtn: () => '', ic: () => '', modalHead: x => x,
    openModal: s => c.markup = s, $: id => nodes[id] ??= {}, nlSave: (...args) => calls.push(args), toast: (...args) => messages.push(args), confirmBox: (...args) => confirms.push(args) };
  vm.createContext(c); vm.runInContext(html.slice(html.indexOf('const catBase ='), html.indexOf('const units =')), c); vm.runInContext('globalThis.readCats=cats;', c);
  c.NL = { cat: { title: '商品分类', what: '分类', perm: 'prod.edit', parent: true, list: () => c.readCats(), rows: () => c.db.products, field: 'category', unit: '个商品', thing: '商品', none: '未分类' } };
  vm.runInContext(['nlManage', 'nlRename', 'nlDel', 'nlAdd'].map(source).join('\n'), c);
  return { c, nodes, calls, messages, confirms };
}

test('category manager keeps real bad names addressable, avoids inferred broken parents, and preserves child-delete interception', () => {
  const f = categoryUi(['坏//叶', '零\u0000字符', '父/子']); f.c.nlManage('cat');
  assert.ok(Array.from(f.c.readCats()).includes('坏//叶')); assert.ok(!Array.from(f.c.readCats()).includes('坏/'));
  assert.match(f.c.markup, /data-old-json="[^"]*\\u0000/);
  f.nodes['#nlN0'] = { dataset: { oldJson: JSON.stringify('零\u0000字符') }, value: '正常名字', focus() {} };
  f.c.nlRename('cat', 0); assert.equal(f.calls[0][1].rename.from, '零\u0000字符'); assert.equal(f.calls[0][1].rename.to, '正常名字');
  f.nodes['#nlN1'] = { dataset: { oldJson: JSON.stringify('父') } }; f.c.nlDel('cat', 1);
  assert.equal(f.confirms.length, 0); assert.match(f.messages.at(-1)[0], /子分类/);
});

test('category UI names the bad target and its mutations omit stale category lists; departments keep their existing request shape', async () => {
  const f = categoryUi(['旧', '坏//叶']); f.nodes['#nlN0'] = { dataset: { oldJson: JSON.stringify('旧') }, value: '仍//坏', focus() {} };
  f.c.nlRename('cat', 0); assert.ok(f.messages.at(-1)[0].includes(JSON.stringify('仍//坏'))); assert.equal(f.calls.length, 0);
  const requests = []; Object.assign(f.c, { api: async (m, p, b) => { requests.push(b); return {}; }, reload: async () => {}, render() {}, nlManage() {} });
  f.c.NL.cat.url = '/api/categories'; f.c.NL.dept = { url: '/api/departments', list: () => ['部门'] };
  vm.runInContext(source('nlSave'), f.c);
  await f.c.nlSave('cat', { rename: { from: '旧', to: '新' } }, '完成'); assert.equal(requests[0].list, undefined);
  await f.c.nlSave('cat', { remove: '旧' }, '完成'); assert.equal(requests[1].list, undefined);
  await f.c.nlSave('dept', { remove: '部门' }, '完成'); assert.deepEqual(Array.from(requests[2].list), ['部门']);
});

test('referenced first product fails but actual bulk-delete UI continues deleting later free products and retry only targets failures', async t => {
  const h = await setup(t), referenced = await h.product('被引用'), free1 = await h.ok('POST','/api/products',{name:'可删除一',unit:'个',stock:0}), free2 = await h.ok('POST','/api/products',{name:'可删除二',unit:'个',stock:0});
  const customer = await h.ok('POST', '/api/customers', { name: '客户' });
  await h.ok('POST', '/api/orders/sales', { partyId: customer.id, date: new Date().toLocaleDateString('en-CA'), items: [{ productId: referenced.id, qty: 1, price: 10 }] });
  const state = { page: 1, f: {}, sel: new Set([referenced.id, free1.id, free2.id]) }, deleteButton = {}, requests = [], results = [], messages = [];
  const el = { querySelector: s => s === '[data-bulk-del]' ? deleteButton : { append() {} }, querySelectorAll: () => [] };
  let confirm, retry, refreshed = 0;
  const ctx = { db: { settings: {}, products: [referenced, free1, free2] }, lists: { products: { rows: () => ctx.db.products, columns: [{ t: '商品', r: p => esc(p.name) }], bulk: { label: '商品', remove: id => '/api/products/' + id } } },
    document: { getElementById: () => el, createElement: () => ({}) }, getState: () => state, esc, confirmBox: (_m, fn) => confirm = fn,
    LS: { get: () => h.token }, ME: null, busy() {}, setConn() {}, toast: (...x) => messages.push(x),
    fetch: (p, opts) => { requests.push(p); return fetch(h.base + p, opts); },
    reload: async () => { refreshed++; ctx.db.products = (await h.data()).products; }, render() {}, uxBatchResult: (r, fn) => { results.push(r); retry = fn; } };
  vm.createContext(ctx); vm.runInContext('let uxBatchTrace=null;\n' + ['api', 'uxTrackedBatch', 'renderList'].map(source).join('\n'), ctx);
  ctx.renderList('products'); deleteButton.onclick(); assert.equal(requests.length, 0); await confirm();
  assert.deepEqual(requests, [referenced.id, free1.id, free2.id].map(id => '/api/products/' + id));
  assert.deepEqual(Array.from(results[0], r => r.ok), [false, true, true]); assert.match(results[0][0].error, /引用/);
  assert.equal(messages.some(x => /已删除 3 条/.test(x[0])), false); assert.equal(refreshed, 1);
  assert.deepEqual((await h.data()).products.map(p => p.id), [referenced.id]);
  await retry([referenced.id]); assert.equal(requests.length, 4); assert.equal(requests.at(-1), '/api/products/' + referenced.id);
  assert.equal(results[1].length, 1); assert.equal(results[1][0].ok, false); assert.equal(refreshed, 2);
});

test('continue-on-error records network failures without an API trace and retains continuation mode when retrying', async () => {
  const calls = [], shown = []; let retry, refreshes = 0, retryMode = false;
  const ctx = { uxBatchResult: (r, fn) => { shown.push(r); retry = fn; }, fn: async ids => {
    const id = ids[0]; calls.push(id); if (id === 'a' || retryMode && id === 'b') throw Error('网络中断');
  }, refresh: async () => refreshes++ };
  vm.createContext(ctx); vm.runInContext('let uxBatchTrace=null;\n' + source('uxTrackedBatch'), ctx);
  await ctx.uxTrackedBatch(['a', 'b', 'c'], ctx.fn, ctx.refresh, { continueOnError: true });
  assert.deepEqual(calls, ['a', 'b', 'c']); assert.deepEqual(Array.from(shown[0], r => r.ok), [false, true, true]); assert.equal(shown[0][0].error, '网络中断');
  retryMode = true; await retry(['a', 'b']); assert.deepEqual(calls.slice(3), ['a', 'b']); assert.ok(shown[1].every(r => !r.ok)); assert.equal(refreshes, 2);
});
