import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start, root } from './helpers/open-api.mjs';

const HTML = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

test('#167: customer/supplier bidirectional link (客商合一) syncs and unlinks cleanly without stale pointers', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'] });

  const c1 = await h.ok('POST', '/api/customers', { name: '双向客户A', contact: '甲', phone: '13811110001' });
  const c2 = await h.ok('POST', '/api/customers', { name: '双向客户B', contact: '乙', phone: '13811110002' });
  const s1 = await h.ok('POST', '/api/suppliers', { name: '双向供应商A', contact: '甲', phone: '13811110001' });

  // Bind c1 <-> s1 from customer side
  await h.ok('PUT', `/api/customers/${c1.id}`, { name: c1.name, contact: c1.contact, phone: c1.phone, linkedSupplierId: s1.id });
  let d = await h.ok('GET', '/api/data');
  let custs = d.data?.customers || d.customers, sups = d.data?.suppliers || d.suppliers;
  assert.equal(custs.find(x => x.id === c1.id).linkedSupplierId, s1.id);
  assert.equal(sups.find(x => x.id === s1.id).linkedCustomerId, c1.id);

  // Rebind s1 to c2 -> c1 must lose stale pointer
  await h.ok('PUT', `/api/suppliers/${s1.id}`, { name: s1.name, contact: s1.contact, phone: s1.phone, linkedCustomerId: c2.id });
  d = await h.ok('GET', '/api/data');
  custs = d.data?.customers || d.customers; sups = d.data?.suppliers || d.suppliers;
  assert.equal(custs.find(x => x.id === c1.id).linkedSupplierId || '', '');
  assert.equal(custs.find(x => x.id === c2.id).linkedSupplierId, s1.id);
  assert.equal(sups.find(x => x.id === s1.id).linkedCustomerId, c2.id);

  // Unbind c2 -> s1 must also clear
  await h.ok('PUT', `/api/customers/${c2.id}`, { name: c2.name, contact: c2.contact, phone: c2.phone, linkedSupplierId: '' });
  d = await h.ok('GET', '/api/data');
  sups = d.data?.suppliers || d.suppliers;
  assert.equal(sups.find(x => x.id === s1.id).linkedCustomerId || '', '');

  assert.match(HTML, /客商合一合并对账参考/);
  assert.match(HTML, /净额抵销参考（应收−应付）/);
});

test('#170: product color is surfaced and searchable across summary, productLabel, quotes & BOM selects', () => {
  assert.match(HTML, /search:r => r\.p\.sku \+ r\.p\.name \+ \(r\.p\.color \|\| ''\)/);
  assert.match(HTML, /\['颜色', r => r\.p\.color \|\| ''\]/);
  assert.match(HTML, /const productLabel=p=>\[p\.sku,p\.name,p\.color,p\.spec,p\.barcode,p\.unit\]/);
  assert.match(HTML, /const _prFields = p => \[p\.sku, p\.barcode, \.\.\.\(p\.units \|\| \[\]\)\.map\(u => u && u\.barcode\), p\.name, p\.color, p\.spec, p\.brand, p\.category\]/);
});
