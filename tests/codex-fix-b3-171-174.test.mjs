import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { start, root } from './helpers/open-api.mjs';

const html = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');
const key = () => 'k' + crypto.randomBytes(8).toString('hex');

test('Batch3 #171: lastEditor self-approve blocked, reversal draft delete blocked, disabled used subject hierarchy blocked, delete version check', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'finance'] });
  await h.ok('POST', '/api/users', { username: 'acct2', name: '财务2', roleId: 'admin', password: 'Password123!' });
  const login2 = await h.ok('POST', '/api/login', { username: 'acct2', password: 'Password123!' }, null);

  const book = await h.ok('POST', '/api/accounting/books', { code: 'B3', name: '测试账簿', startDate: '2026-12-01', independentReview: true, idempotencyKey: key() });
  await h.ok('POST', `/api/accounting/books/${book.id}/periods`, { start: '2026-12-01', end: '2026-12-31', idempotencyKey: key() });

  const v = await h.ok('POST', `/api/accounting/books/${book.id}/vouchers`, {
    date: '2026-12-10', summary: '原始凭证', idempotencyKey: key(),
    lines: [{ subjectCode: '1001', debitCents: 9900, creditCents: 0 }, { subjectCode: '4001', debitCents: 0, creditCents: 9900 }],
  });
  const app1 = await h.ok('POST', `/api/accounting/vouchers/${v.id}/actions/approve`, { version: v.version, idempotencyKey: key() }, login2.token);
  const post1 = await h.ok('POST', `/api/accounting/vouchers/${v.id}/actions/post`, { version: app1.version, idempotencyKey: key() }, login2.token);

  // 171-01: acct2 unposts, edits amount, tries to self-approve -> 403
  const unp = await h.ok('POST', `/api/accounting/vouchers/${v.id}/actions/unpost`, { version: post1.version, reason: '改错', idempotencyKey: key() }, login2.token);
  const edited = await h.ok('PUT', `/api/accounting/vouchers/${v.id}`, {
    date: '2026-12-10', summary: '改金额', version: unp.version, idempotencyKey: key(),
    lines: [{ subjectCode: '1001', debitCents: 88800, creditCents: 0 }, { subjectCode: '4001', debitCents: 0, creditCents: 88800 }],
  }, login2.token);
  const selfApp = await h.admin('POST', `/api/accounting/vouchers/${v.id}/actions/approve`, { version: edited.version, idempotencyKey: key() }, login2.token);
  assert.equal(selfApp.status, 403);

  // 171-04: deleting draft with stale version -> 409
  const staleDel = await h.admin('DELETE', `/api/accounting/vouchers/${v.id}`, { version: unp.version });
  assert.equal(staleDel.status, 409);

  // 171-02: reversal draft cannot be deleted directly (use 3rd reviewer since admin=creatorId & acct2=lastEditorId)
  await h.ok('POST', '/api/users', { username: 'acct3', name: '财务3', roleId: 'admin', password: 'Password123!' });
  const login3 = await h.ok('POST', '/api/login', { username: 'acct3', password: 'Password123!' }, null);
  const app2 = await h.ok('POST', `/api/accounting/vouchers/${v.id}/actions/approve`, { version: edited.version, idempotencyKey: key() }, login3.token);
  const post2 = await h.ok('POST', `/api/accounting/vouchers/${v.id}/actions/post`, { version: app2.version, idempotencyKey: key() }, login3.token);
  const rev = await h.ok('POST', `/api/accounting/vouchers/${v.id}/actions/reverse`, { version: post2.version, reason: '冲回测试', idempotencyKey: key() });
  const delRev = await h.admin('DELETE', `/api/accounting/vouchers/${rev.id}`, { version: rev.version });
  assert.equal(delRev.status, 409);

  // 171-03: disabling used subject 1001 then trying to add child 100101 -> blocked
  const subs = await h.ok('GET', `/api/accounting/books/${book.id}/subjects`);
  const s1001 = subs.find(s => s.code === '1001');
  await h.ok('PUT', `/api/accounting/subjects/${s1001.id}`, { enabled: false, version: s1001.version, idempotencyKey: key() });
  const addChild = await h.admin('POST', `/api/accounting/books/${book.id}/subjects`, { code: '100101', name: '子现金', parentCode: '1001', idempotencyKey: key() });
  assert.equal(addChild.status, 400);
});

test('Batch3 #172: SN lookup marks multi-customer exact SN as ambiguous with candidates', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'parties', 'repairs'] });
  const c1 = await h.ok('POST', '/api/customers', { name: '客户甲', phone: '13800000001' });
  const c2 = await h.ok('POST', '/api/customers', { name: '客户乙', phone: '13800000002' });
  await h.ok('POST', '/api/repairs', { customerId: c1.id, deviceName: '设备X', serialNo: 'DUP-SN-001', faultDesc: 'A' });
  await h.ok('POST', '/api/repairs', { customerId: c2.id, deviceName: '设备X', serialNo: 'DUP-SN-001', faultDesc: 'B' });
  const tr = await h.ok('GET', '/api/serials/trace?q=DUP-SN-001');
  assert.equal(tr.ambiguous, true);
  assert.equal(tr.suggestedCustomer, null);
  assert.equal(tr.candidates.length, 2);
});

test('Batch3 #173: grain remark edit preserves approval, non-weight/archived product rejected, unit split remark', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'agri'],
    agriApproval: { farm: false, grain: true },
  });
  const whA = await h.ok('POST', '/api/warehouses', { name: '甲仓' });
  const whB = await h.ok('POST', '/api/warehouses', { name: '乙仓' });
  const roleA = await h.ok('POST', '/api/roles', { name: '甲仓员', perms: ['inv.view', 'inv.in', 'grain.create', 'grain.view'] });
  const uA = await h.ok('POST', '/api/users', { username: 'guserA', name: '甲员', roleId: roleA.id, password: 'Password123!' });
  await h.ok('PUT', '/api/settings/store-scopes', { roles: {}, users: { [uA.id]: [whA.id] } });
  const loginA = await h.ok('POST', '/api/login', { username: 'guserA', password: 'Password123!' }, null);

  const corn = await h.ok('POST', '/api/products', { sku: 'G-KG', name: '玉米', unit: 'kg', cost: 2, price: 2 });
  const jin = await h.ok('POST', '/api/products', { sku: 'G-JIN', name: '小麦', unit: '斤', cost: 1, price: 1 });
  const pcs = await h.ok('POST', '/api/products', { sku: 'G-PCS', name: '箱子', unit: '件', cost: 5, price: 10 });
  const arch = await h.ok('POST', '/api/products', { sku: 'G-ARC', name: '停用粮', unit: 'kg', cost: 2, price: 2 });
  await h.ok('POST', `/api/catalog/products/${arch.id}/archive`, { archived: true });

  const gd = await h.ok('POST', '/api/graindocs', {
    dir: 'in', date: '2026-12-20', wh: whB.id, farmerName: '农户乙', productId: corn.id,
    grossWeight: 1000, tareWeight: 100, moisture: 14, stdMoisture: 14, impurity: 0, unitPrice: 2,
  });
  // 173-10: guserA cannot modify whB grain doc
  const crossEdit = await h.admin('PUT', `/api/graindocs/${gd.id}`, { productId: jin.id, version: gd.version }, loginA.token);
  assert.equal(crossEdit.status, 403);

  // 173-12: changing to non-weight or archived product rejected
  const badUnit = await h.admin('PUT', `/api/graindocs/${gd.id}`, { productId: pcs.id, version: gd.version });
  assert.equal(badUnit.status, 400);
  const badArch = await h.admin('PUT', `/api/graindocs/${gd.id}`, { productId: arch.id, version: gd.version });
  assert.equal(badArch.status, 400);

  // 173-13: converting 900kg -> jin keeps weighing unit kg in remark while showing converted stock qty 1800斤
  const chg = await h.ok('PUT', `/api/graindocs/${gd.id}`, { productId: jin.id, version: gd.version });
  assert.equal(chg.stockQty, 1800);
  const sd = (await h.ok('GET', '/api/data')).data.stockDocs.find(x => x.id === chg.stockDocId);
  assert.match(sd.remark, /净重 900kg（入库 1800斤）/);

  // 173-11: approved grain doc note-only edit keeps approval & stock, core product edit returns 409
  await h.ok('PUT', '/api/agri-approval', { farm: false, grain: true });
  const roleAppr = await h.ok('POST', '/api/roles', { name: '粮审员', perms: ['inv.view', 'grain.view', 'grain.approve'] });
  const uAppr = await h.ok('POST', '/api/users', { username: 'gappr173', name: '粮审', roleId: roleAppr.id, password: 'Password123!' });
  const loginAppr = await h.ok('POST', '/api/login', { username: 'gappr173', password: 'Password123!' }, null);
  const gd2 = await h.ok('POST', '/api/graindocs', {
    dir: 'in', date: '2026-12-20', wh: whA.id, farmerName: '农户甲', productId: corn.id,
    grossWeight: 600, tareWeight: 100, moisture: 14, stdMoisture: 14, impurity: 0, unitPrice: 2,
  });
  const appr = await h.ok('POST', `/api/graindocs/${gd2.id}/approval`, { action: 'approve', version: gd2.version || 0, idempotencyKey: 'g-appr-17311' }, loginAppr.token);
  assert.equal(appr.approval?.state, 'approved');
  const noteEdit = await h.ok('PUT', `/api/graindocs/${gd2.id}`, { note: '仅改备注不退审', version: appr.version });
  assert.equal(noteEdit.approval?.state, 'approved');
  assert.equal(noteEdit.note, '仅改备注不退审');
  const sd2 = (await h.ok('GET', '/api/data')).data.stockDocs.find(x => x.id === noteEdit.stockDocId);
  assert.equal(sd2.status, '正常');
  const blockedProd = await h.admin('PUT', `/api/graindocs/${gd2.id}`, { productId: jin.id, version: noteEdit.version });
  assert.equal(blockedProd.status, 409);
});

test('Batch3 #174: strict mode preserves legacy category on remark edit, blocks empty presets, merge scoped & strict checked', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'finance'] });
  const whA = await h.ok('POST', '/api/warehouses', { name: '店A', kind: 'store' });
  const whB = await h.ok('POST', '/api/warehouses', { name: '店B', kind: 'store' });
  const accts = (await h.ok('GET', '/api/data')).data.accounts || [];
  const acctId = accts[0]?.id || (await h.ok('POST', '/api/accounts', { name: '现金', kind: '现金' })).id;

  const oldRec = await h.ok('POST', '/api/finance', { type: 'expense', category: '以前出差', amount: 50, date: '2026-12-10', account: acctId, storeId: whA.id, note: '旧备注' });
  await h.ok('POST', '/api/finance', { type: 'expense', category: '以前出差', amount: 80, date: '2026-12-11', account: acctId, storeId: whB.id, note: 'B店' });

  // 174-17: cannot enable strict mode with empty expense presets
  const emptyStrict = await h.admin('PUT', '/api/settings', { finCatStrict: true, finCatPresets: { income: [{ name: '杂项收入', enabled: true }], expense: [] } });
  assert.equal(emptyStrict.status, 400);

  // Enable strict mode with valid presets
  await h.ok('PUT', '/api/settings', { finCatStrict: true, finCatPresets: { income: [{ name: '杂项收入', enabled: true }], expense: [{ name: '房租', enabled: true }, { name: '采购费', enabled: true }] } });

  // 174-15: editing remark on legacy record preserves legacy category
  const updLegacy = await h.ok('PUT', `/api/finance/${oldRec.id}`, { type: 'expense', category: '以前出差', amount: 50, date: '2026-12-10', account: acctId, note: '新备注' });
  assert.equal(updLegacy.category, '以前出差');
  assert.equal(updLegacy.note, '新备注');

  // 174-16: merge target must be enabled preset under strict mode
  const badMerge = await h.admin('POST', '/api/finance/categories/merge', { type: 'expense', from: '以前出差', to: '随意分类' });
  assert.equal(badMerge.status, 400);

  // 174-14: store-scoped finance user merge only touches own store
  const rFin = await h.ok('POST', '/api/roles', { name: 'A店财务', perms: ['finance'] });
  const uFin = await h.ok('POST', '/api/users', { username: 'finA', name: 'A财务', roleId: rFin.id, password: 'Password123!' });
  await h.ok('PUT', '/api/settings/store-scopes', { roles: {}, users: { [uFin.id]: [whA.id] } });
  const loginFin = await h.ok('POST', '/api/login', { username: 'finA', password: 'Password123!' }, null);
  const mRes = await h.ok('POST', '/api/finance/categories/merge', { type: 'expense', from: '以前出差', to: '房租' }, loginFin.token);
  assert.equal(mRes.updated, 1);
  assert.equal(mRes.skipped, 1);
});

test('Batch3 UI guards: GL batch confirm/clear, repair tab reset & deviceModel search, finCat readonly & legacy opt', () => {
  assert.match(html, /glSubClearSel/);
  assert.match(html, /其中 \$\{hidden\} 项被筛选隐藏/);
  assert.match(html, /\{version:v\.version\}/);
  assert.match(html, /\(r\.deviceModel \|\| ''\)/);
  assert.match(html, /if \(st && st\.f && st\.f\.status\) \{ delete st\.f\.status; \}/);
  assert.match(html, /历史\/未在预设/);
  assert.match(html, /当前账号非管理员，仅可查看预设科目/);
  assert.match(html, /id="fcRestoreDef"/);
});
