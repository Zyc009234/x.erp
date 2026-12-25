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

  // Verify frontend uxFinanceRef supports BX/YJ/WX/GC/RK/GL clickable jumps with permission gates
  assert.match(HTML, /data-act="expView"/);
  assert.match(HTML, /data-act="advView"/);
  assert.match(HTML, /data-act="repairView"/);
  assert.match(HTML, /data-act="engView"/);
  assert.match(HTML, /data-act="docView"/);
  assert.match(HTML, /data-act="grainView"/);
  assert.match(HTML, /hasPerm\('finance'\)\|\|hasPerm\('expense'\)\|\|hasPerm\('exp\.approve'\)/);
});
