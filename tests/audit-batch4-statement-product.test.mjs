import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

test('Audit H10, H11, M02, M03: mark-reconciled permission guard, filter consistency, editEntity fix & /image URL', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'], orderApprove: { purchase: false } });
    const sup = await h.ok('POST', '/api/suppliers', { name: '对账测试供应商' });
    const prod = await h.ok('POST', '/api/products', { name: '查看测试品', unit: '个', cost: 5, price: 15 });
    const po = await h.ok('POST', '/api/orders/purchase', { partyId: sup.id, date: '2026-12-23', items: [{ productId: prod.id, qty: 2, price: 5 }] });

    // H10: User with ONLY inv.view + inv.print (no purchase/finance/parties) MUST get 403 when trying to mark PO reconciled
    const rPrint = await h.ok('POST', '/api/roles', { name: '纯打印仓管', perms: ['inv.view', 'inv.print'] });
    await h.ok('POST', '/api/users', { username: 'print_only', name: '纯打印员', password: 'Password123!', roleId: rPrint.id });
    const tokPrint = (await h.ok('POST', '/api/login', { username: 'print_only', password: 'Password123!' }, null)).token;
    const denied = await h.admin('POST', '/api/statements/mark-reconciled', {
      partyName: sup.name, from: '2026-12-01', to: '2026-12-31', orderRefs: [{ kind: 'purchase', id: po.id }]
    }, tokPrint);
    assert.equal(denied.status, 403);

    // Admin can mark reconciled
    const okRec = await h.ok('POST', '/api/statements/mark-reconciled', {
      partyName: sup.name, from: '2026-12-01', to: '2026-12-31', orderRefs: [{ kind: 'purchase', id: po.id }]
    });
    assert.equal(okRec.updated, 1);

    // H11, M02, M03 UI checks
    assert.ok(!HTML.includes("ACT.edit('products|'"), 'M02 must not reference undefined ACT');
    assert.match(HTML, /editEntity\('products',\s*p\.id\)/, 'M02 uses editEntity directly');
    assert.match(HTML, /\/api\/products\/\$\{encodeURIComponent\(p\.id\)\}\/image"/, 'M03 uses /image endpoint (not /images/:k)');
    assert.match(HTML, /确认标记已对账/, 'H11 asks user confirmation after print before marking');
    assert.match(HTML, /const evShown = recFilter === 'all'/, 'H11 filters AR/AP events by recFilter too');
  } finally {
    await h.close();
  }
});
