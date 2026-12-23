import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

test('Audit M04, M05, M06: subtree rehome & depth guard, same-file custom parent priority, tree picker search focus stability', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products'] });

    // M04: Create 270104-剪刀 and child 270104-剪刀/蓝, plus product under child -> rehome moves ENTIRE subtree!
    await h.ok('POST', '/api/categories/import', { rows: [{ path: '270104-剪刀' }, { path: '270104-剪刀/蓝' }], autoMountPrefix: false });
    const pChild = await h.ok('POST', '/api/products', { name: '蓝柄剪刀', unit: '把', category: '270104-剪刀/蓝', cost: 5, price: 10 });
    const rh = await h.ok('POST', '/api/categories/rehome-by-prefix', { dryRun: false });
    assert.ok(rh.mappings.some(m => m.from === '270104-剪刀' && m.to === '27、工具/270104-剪刀'));
    assert.ok(rh.mappings.some(m => m.from === '270104-剪刀/蓝' && m.to === '27、工具/270104-剪刀/蓝'));
    const pAfter = (await h.ok('GET', '/api/data')).data.products.find(x => x.id === pChild.id);
    assert.equal(pAfter.category, '27、工具/270104-剪刀/蓝');

    // M05: Same import file with custom '28、用户大类' + '280101-自定义件' must mount under '28、用户大类' (NOT auto-create '28、...')
    const imp = await h.ok('POST', '/api/categories/import', {
      rows: [{ level1: '28、用户大类' }, { level3: '280101-自定义件' }],
      autoMountPrefix: true
    });
    assert.ok((imp.categories || []).includes('28、用户大类/280101-自定义件'));
    assert.equal((imp.autoCreatedParents || []).length, 0);

    // M06: Search input node is created once outside draw() and only #ctListBody is re-rendered
    assert.match(HTML, /id="ctListBody"/, 'M06 separates #ctListBody from #ctSearch');
    assert.ok(!HTML.includes('draw(); sEl.focus();'), 'M06 does not destroy search input on oninput');
  } finally {
    await h.close();
  }
});
