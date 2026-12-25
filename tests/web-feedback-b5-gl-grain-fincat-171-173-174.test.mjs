import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start, root } from './helpers/open-api.mjs';

const HTML = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

test('#171: accounting draft delete, unapprove/unpost with trail, admin LIFO unclose, subject edit/batch-toggle', async t => {
  const h = await start();
  t.after(() => h.close());
  let seq = 0;
  const ik = () => `gl-test-key-${++seq}-${Date.now()}`;
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'accounting'] });

  const book = await h.ok('POST', '/api/accounting/books', {
    idempotencyKey: ik(),
    code: 'B171', name: '总账增强测试账簿', currency: 'CNY', startDate: '2026-01-01', independentReview: false
  });
  const p1 = await h.ok('POST', `/api/accounting/books/${book.id}/periods`, { idempotencyKey: ik(), start: '2026-01-01', end: '2026-01-31' });
  const p2 = await h.ok('POST', `/api/accounting/books/${book.id}/periods`, { idempotencyKey: ik(), start: '2026-02-01', end: '2026-02-28' });

  // Draft voucher delete
  const vDel = await h.ok('POST', `/api/accounting/books/${book.id}/vouchers`, {
    idempotencyKey: ik(),
    date: '2026-01-10', summary: '待删草稿',
    lines: [{ subjectCode: '1001', debitCents: 10000, creditCents: 0 }, { subjectCode: '4001', debitCents: 0, creditCents: 10000 }]
  });
  await h.ok('DELETE', `/api/accounting/vouchers/${vDel.id}`);

  // Approve -> unapprove -> approve -> post -> unpost -> delete
  let v = await h.ok('POST', `/api/accounting/books/${book.id}/vouchers`, {
    idempotencyKey: ik(),
    date: '2026-01-15', summary: '反记账测试',
    lines: [{ subjectCode: '1001', debitCents: 20000, creditCents: 0 }, { subjectCode: '4001', debitCents: 0, creditCents: 20000 }]
  });
  v = await h.ok('POST', `/api/accounting/vouchers/${v.id}/actions/approve`, { idempotencyKey: ik(), version: v.version });
  assert.equal(v.status, 'approved');
  // Cannot delete approved voucher
  const delApproved = await h.admin('DELETE', `/api/accounting/vouchers/${v.id}`);
  assert.equal(delApproved.status, 409);

  v = await h.ok('POST', `/api/accounting/vouchers/${v.id}/actions/unapprove`, { idempotencyKey: ik(), version: v.version, reason: '复核退回' });
  assert.equal(v.status, 'draft');
  v = await h.ok('POST', `/api/accounting/vouchers/${v.id}/actions/approve`, { idempotencyKey: ik(), version: v.version });
  v = await h.ok('POST', `/api/accounting/vouchers/${v.id}/actions/post`, { idempotencyKey: ik(), version: v.version });
  assert.equal(v.status, 'posted');

  // Close p1 and p2 -> unpost in closed p1 must fail 409
  const c1 = await h.ok('POST', `/api/accounting/periods/${p1.id}/close`, { idempotencyKey: ik(), version: p1.version });
  const c2 = await h.ok('POST', `/api/accounting/periods/${p2.id}/close`, { idempotencyKey: ik(), version: p2.version });
  const unpostClosed = await h.admin('POST', `/api/accounting/vouchers/${v.id}/actions/unpost`, { idempotencyKey: ik(), version: v.version });
  assert.equal(unpostClosed.status, 409);

  // Non-admin cannot unclose
  const dRoles = await h.ok('GET', '/api/roles');
  const nonAdminRole = (Array.isArray(dRoles) ? dRoles : (dRoles.roles || [])).find(r => r.perms?.includes('finance')) || (Array.isArray(dRoles) ? dRoles : dRoles.roles)[0];
  const u = await h.ok('POST', '/api/users', { username: 'fin_no_admin', password: 'Password123!', name: '普通财务', roleId: nonAdminRole.id });
  const staffTok = (await h.ok('POST', '/api/login', { username: 'fin_no_admin', password: 'Password123!', company: 'default' }, null)).token;
  assert.ok(u.id);
  const nonAdminUnclose = await h.admin('POST', `/api/accounting/periods/${p2.id}/unclose`, { idempotencyKey: ik(), version: c2.version }, staffTok);
  assert.equal(nonAdminUnclose.status, 403);

  // Non-LIFO unclose of p1 while p2 closed must fail 409
  const badUnclose = await h.admin('POST', `/api/accounting/periods/${p1.id}/unclose`, { idempotencyKey: ik(), version: c1.version });
  assert.equal(badUnclose.status, 409);

  // LIFO unclose p2 then p1
  await h.ok('POST', `/api/accounting/periods/${p2.id}/unclose`, { idempotencyKey: ik(), version: c2.version, reason: '测试倒序反结账' });
  await h.ok('POST', `/api/accounting/periods/${p1.id}/unclose`, { idempotencyKey: ik(), version: c1.version, reason: '修改1月凭证' });

  // Now unpost succeeds and leaves auditTrail
  v = await h.ok('POST', `/api/accounting/vouchers/${v.id}/actions/unpost`, { idempotencyKey: ik(), version: v.version, reason: '金额调整' });
  assert.equal(v.status, 'draft');
  assert.ok(Array.isArray(v.auditTrail) && v.auditTrail.some(x => x.action === 'unpost'));

  // Subject edit & batch toggle
  const subs = await h.ok('GET', `/api/accounting/books/${book.id}/subjects`);
  const s = subs.find(x => x.code === '1001');
  const edited = await h.ok('PUT', `/api/accounting/subjects/${s.id}`, { idempotencyKey: ik(), version: s.version, name: '现金总账' });
  assert.equal(edited.name, '现金总账');
  const batchOff = await h.ok('POST', '/api/accounting/subjects/batch-toggle', { idempotencyKey: ik(), bookId: book.id, ids: [s.id], enabled: false });
  assert.equal(batchOff.updated, 1);
  await h.ok('POST', '/api/accounting/subjects/batch-toggle', { idempotencyKey: ik(), bookId: book.id, ids: [s.id], enabled: true });

  assert.match(HTML, /反结账/);
  assert.match(HTML, /批量停用/);
});

test('#173: grain doc variety editable when pending/unsettled and swaps stock cleanly, blocked when approved/settled', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'agri'], agriApproval: { farm: false, grain: false } });

  const pCorn = await h.ok('POST', '/api/products', { sku: 'G-CORN', name: '玉米', unit: 'kg', price: 2.5, cost: 2.0 });
  const pWheat = await h.ok('POST', '/api/products', { sku: 'G-WHEAT', name: '小麦', unit: 'kg', price: 3.0, cost: 2.4 });

  const doc = await h.ok('POST', '/api/graindocs', {
    dir: 'in', date: '2026-12-20', farmerName: '测试农户', productId: pCorn.id,
    grossWeight: 1000, tareWeight: 100, moisture: 14, stdMoisture: 14, impurity: 0, unitPrice: 2.0
  });
  assert.equal(doc.productId, pCorn.id);

  const edited = await h.ok('PUT', `/api/graindocs/${doc.id}`, { productId: pWheat.id, version: doc.version });
  assert.equal(edited.productId, pWheat.id);
  assert.equal(edited.productName, '小麦');

  const d = await h.ok('GET', '/api/data');
  const prods = d.data?.products || d.products;
  assert.equal(prods.find(x => x.id === pCorn.id).stock, 0);
  assert.equal(prods.find(x => x.id === pWheat.id).stock, 900);

  // Settle/pay blocks editing variety
  await h.ok('POST', `/api/graindocs/${doc.id}/pay`, { amount: 100, date: '2026-12-20', account: (d.data?.accounts || d.accounts)[0].id });
  const blocked = await h.admin('PUT', `/api/graindocs/${doc.id}`, { productId: pCorn.id, version: edited.version });
  assert.equal(blocked.status, 409);

  assert.match(HTML, /粮食种类（未审核\/未结算前可改）/);
});

test('#174: finance category presets, strict mode blocks free-text manual entry, merge rewrites history', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'] });
  const d0 = await h.ok('GET', '/api/data');
  const acctId = (d0.data?.accounts || d0.accounts)[0].id;

  // Non-strict allows free-text
  await h.ok('POST', '/api/finance', { type: 'expense', category: '临时水票', amount: 50, date: '2026-12-20', account: acctId });
  await h.ok('POST', '/api/finance', { type: 'expense', category: '饮用水票', amount: 30, date: '2026-12-21', account: acctId });

  // Merge history
  const merged = await h.ok('POST', '/api/finance/categories/merge', { type: 'expense', from: '临时水票', to: '办公费' });
  assert.equal(merged.updated, 1);

  // Configure presets + strict mode
  await h.ok('PUT', '/api/settings', {
    finCatStrict: true,
    finCatPresets: {
      expense: [{ name: '办公费', sort: 10, enabled: true }, { name: '房租', sort: 20, enabled: true }],
      income: [{ name: '其他收入', sort: 10, enabled: true }]
    }
  });

  // Strict rejects non-preset manual entry
  const rejected = await h.admin('POST', '/api/finance', { type: 'expense', category: '随便填的科目', amount: 20, date: '2026-12-21', account: acctId });
  assert.equal(rejected.status, 400);

  // Strict accepts enabled preset
  await h.ok('POST', '/api/finance', { type: 'expense', category: '办公费', amount: 20, date: '2026-12-21', account: acctId });

  // Cannot merge AUTO_CATS
  const badMerge = await h.admin('POST', '/api/finance/categories/merge', { type: 'income', from: '销售收款', to: '其他收入' });
  assert.equal(badMerge.status, 400);

  assert.match(HTML, /finCatManage/);
  assert.match(HTML, /防手填严格模式/);
});
