import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start, root } from './helpers/open-api.mjs';

const HTML = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');
// Minimal valid 1x1 PNG
const PNG_DATA = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

test('#178: expense payment receipt syncs to linked finance payment images & uxFinanceRef supports clickable links with permission gates', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'repairs', 'engineering', 'agri'] });

  const d0 = await h.ok('GET', '/api/data');
  const acctId = (d0.data?.accounts || d0.accounts)[0].id;

  // Create & pay an expense (admin can approve+pay directly)
  const exp = await h.ok('POST', '/api/expenses', {
    date: '2026-12-20', applicant: '张三', reason: '出差打车回单同步测试',
    lines: [{ category: '差旅', amount: 120 }]
  });
  await h.ok('POST', `/api/expenses/${exp.id}/pay`, { account: acctId, date: '2026-12-20' });

  // Upload payment receipt on expense
  const up = await h.ok('POST', `/api/expenses/${exp.id}/payimages`, { data: PNG_DATA });
  assert.equal(up.payImgs.length, 1);
  const pyKey = up.payImgs[0];

  // Linked finance record must immediately have synced bx_<key> image
  const d1 = await h.ok('GET', '/api/data');
  const finRec = (d1.data?.finance || d1.finance).find(f => f.exp === exp.id);
  assert.ok(finRec, 'linked finance record should exist');
  assert.ok(Array.isArray(finRec.imgs) && finRec.imgs.includes('bx_' + pyKey), 'finance record should include synced bx_ key');

  // Verify the synced image is readable via finance image endpoint
  const imgRes = await fetch(`${h.base}/api/finance/${finRec.id}/images/bx_${pyKey}`, {
    headers: { Authorization: 'Bearer ' + h.token }
  });
  assert.equal(imgRes.status, 200);
  assert.match(imgRes.headers.get('content-type') || '', /image\/png/);

  // Deleting receipt from expense must remove it from finance record too
  await h.ok('DELETE', `/api/expenses/${exp.id}/payimages/${pyKey}`);
  const d2 = await h.ok('GET', '/api/data');
  const finAfter = (d2.data?.finance || d2.finance).find(f => f.exp === exp.id);
  assert.ok(!(finAfter.imgs || []).includes('bx_' + pyKey));

  // 178-25: finance side delete of synced bx_ receipt is blocked (409 read-only)
  const up2 = await h.ok('POST', `/api/expenses/${exp.id}/payimages`, { data: PNG_DATA });
  const roDel = await h.admin('DELETE', `/api/finance/${finRec.id}/images/bx_${up2.payImgs[0]}`);
  assert.equal(roDel.status, 409);

  // 178-24: upload up to 9 receipts total -> all 9 sync to finance
  for (let i = 1; i < 9; i++) {
    await h.ok('POST', `/api/expenses/${exp.id}/payimages`, { data: PNG_DATA });
  }
  const d9 = (await h.ok('GET', '/api/data')).data.finance.find(f => f.exp === exp.id);
  assert.equal((d9.imgs || []).filter(x => x.startsWith('bx_')).length, 9);

  // 178-24 (independent cap): 9 synced bx_ receipts must NOT block uploading independent finance vouchers
  const indepUp = await h.admin('POST', `/api/finance/${finRec.id}/images`, { data: PNG_DATA });
  assert.equal(indepUp.status, 200);
  const indepKey = indepUp.data.key;
  const indepDel = await h.admin('DELETE', `/api/finance/${finRec.id}/images/${indepKey}`);
  assert.equal(indepDel.status, 200);
  const bxStillRo = await h.admin('DELETE', `/api/finance/${finRec.id}/images/bx_${up2.payImgs[0]}`);
  assert.equal(bxStillRo.status, 409);

  // 178-23: unpay then repay does NOT auto-attach old receipts
  await h.ok('POST', `/api/expenses/${exp.id}/unpay`, {});
  await h.ok('POST', `/api/expenses/${exp.id}/pay`, { account: acctId, date: '2026-12-21' });
  const dRepay = (await h.ok('GET', '/api/data')).data.finance.find(f => f.exp === exp.id);
  assert.equal((dRepay.imgs || []).length, 0);

  // 178-22: store-scoped finance user cannot access another store's finance attachment
  const whA = await h.ok('POST', '/api/warehouses', { name: '店A', kind: 'store' });
  const whB = await h.ok('POST', '/api/warehouses', { name: '店B', kind: 'store' });
  const rFin = await h.ok('POST', '/api/roles', { name: 'A财务', perms: ['finance'] });
  const uFin = await h.ok('POST', '/api/users', { username: 'fA178', name: 'A财', roleId: rFin.id, password: 'Password123!' });
  await h.ok('PUT', '/api/settings/store-scopes', { roles: {}, users: { [uFin.id]: [whA.id] } });
  const loginA = await h.ok('POST', '/api/login', { username: 'fA178', password: 'Password123!' }, null);
  const fB = await h.ok('POST', '/api/finance', { type: 'expense', category: '房租', amount: 10, date: '2026-12-20', account: acctId, storeId: whB.id });
  const fBImg = await h.ok('POST', `/api/finance/${fB.id}/images`, { data: PNG_DATA });
  const crossGet = await fetch(`${h.base}/api/finance/${fB.id}/images/${fBImg.key}`, { headers: { Authorization: 'Bearer ' + loginA.token } });
  assert.equal(crossGet.status, 403);

  // Verify frontend uxFinanceRef supports BX/YJ/WX/GC/RK/GL clickable jumps with permission gates & 报销同步 badge
  assert.match(HTML, /报销同步/);
  assert.match(HTML, /data-act="expView"/);
  assert.match(HTML, /data-act="advView"/);
  assert.match(HTML, /data-act="repairView"/);
  assert.match(HTML, /data-act="engView"/);
  assert.match(HTML, /data-act="docView"/);
  assert.match(HTML, /data-act="grainView"/);
  assert.match(HTML, /hasPerm\('finance'\)\|\|hasPerm\('expense'\)\|\|hasPerm\('exp\.approve'\)/);
});
