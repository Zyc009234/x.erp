import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

test('Audit B12, H14, M07, M08: same-dept cross-store repair blocked 403, profit cost masking & exact total, PDF 价税合计 priority, 20-digit e-invoice unique', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties', 'invoices', 'repair', 'engineering', 'hr', 'reports'],
      orderApprove: { sales: false }
    });
    const wh1 = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
    const wh2 = (await h.ok('POST', '/api/warehouses', { name: '分店二', isStore: true })).id;

    // B12: Two users in SAME department (售后部) but DIFFERENT stores (wh1 vs wh2) -> store2 user MUST get 403 on store1 repair
    await h.ok('POST', '/api/employees', { name: '一店售后', dept: '售后部', role: '售后' });
    await h.ok('POST', '/api/employees', { name: '二店售后', dept: '售后部', role: '售后' });
    const rSvc = await h.ok('POST', '/api/roles', { name: '售后员', perms: ['sales', 'inv.out'] });
    const u1 = await h.ok('POST', '/api/users', { username: 's1_svc', name: '一店售后', password: 'Password123!', roleId: rSvc.id });
    const u2 = await h.ok('POST', '/api/users', { username: 's2_svc', name: '二店售后', password: 'Password123!', roleId: rSvc.id });
    await h.ok('PUT', '/api/settings/store-scopes', { users: { [u1.id]: [wh1], [u2.id]: [wh2] } });
    const tok1 = (await h.ok('POST', '/api/login', { username: 's1_svc', password: 'Password123!' }, null)).token;
    const tok2 = (await h.ok('POST', '/api/login', { username: 's2_svc', password: 'Password123!' }, null)).token;
    const rep1 = await h.ok('POST', '/api/repairs', { deviceName: '一店设备', wh: wh1, deptShared: true }, tok1);
    const crossUpd = await h.admin('PUT', `/api/repairs/${rep1.id}`, { diagnosis: '跨店越权' }, tok2);
    assert.equal(crossUpd.status, 403);

    // H14: Sales order 100 - lineDiscount 10 + shippingFee 12 = 102; user without inv.cost gets NO cost/gp/rate
    const cust = await h.ok('POST', '/api/customers', { name: '利润客户' });
    const prod = await h.ok('POST', '/api/products', { name: '利润件', unit: '个', cost: 40, price: 100 });
    await h.ok('POST', '/api/orders/sales', {
      partyId: cust.id, date: '2026-12-23', storeId: wh1, shippingFee: 12,
      items: [{ productId: prod.id, qty: 1, price: 100, lineDiscount: 10 }]
    });
    const rAdmin = await h.ok('GET', `/api/reports/customer-contribution?from=2026-12-01&to=2026-12-31&customerId=${cust.id}`);
    assert.equal(rAdmin.customers[0].sales, 102);

    const rRptNoCost = await h.ok('POST', '/api/roles', { name: '无成本报表员', perms: ['reports', 'reports.all', 'parties', 'parties.all'] });
    await h.ok('POST', '/api/users', { username: 'rpt_nc', name: '无成本报表员', password: 'Password123!', roleId: rRptNoCost.id });
    const tokRpt = (await h.ok('POST', '/api/login', { username: 'rpt_nc', password: 'Password123!' }, null)).token;
    const rNoCost = await h.ok('GET', `/api/reports/customer-contribution?from=2026-12-01&to=2026-12-31&customerId=${cust.id}`, undefined, tokRpt);
    assert.equal(rNoCost.showCost, false);
    assert.equal(rNoCost.customers[0].gp, undefined);
    assert.equal(rNoCost.customers[0].totalCost, undefined);
    assert.equal(rNoCost.customers[0].rate, undefined);

    // M07: PDF with both 不含税合计 ¥100.00 and 价税合计 ¥113.00 -> extracts 113.00
    const pdfStream = zlib.deflateSync(Buffer.from('电子发票 发票号码：24312000000999999999 不含税合计 ¥100.00 税额 ¥13.00 价税合计 ¥113.00', 'utf8'));
    const fakePdf = Buffer.concat([Buffer.from('%PDF-1.4\nstream\n'), pdfStream, Buffer.from('\nendstream\n%%EOF')]);
    const parsed = await h.ok('POST', '/api/invoices/parse-attachment', {
      name: 'tax.pdf', data: 'data:application/pdf;base64,' + fakePdf.toString('base64')
    });
    assert.equal(parsed.amount, 113);

    // M08: Same 20-digit e-invoice number once without invCode and once with invCode -> second MUST fail 409!
    await h.ok('POST', '/api/invoices', {
      dir: 'out', invType: '电子发票', date: '2026-12-23', status: '已开具',
      invNo: '24312000000888888888', invCode: '', partyId: cust.id, partyName: cust.name, amount: 113, taxRate: 13
    });
    const dup20 = await h.admin('POST', '/api/invoices', {
      dir: 'out', invType: '电子发票', date: '2026-12-23', status: '已开具',
      invNo: '24312000000888888888', invCode: '031002300111', partyId: cust.id, partyName: cust.name, amount: 113, taxRate: 13
    });
    assert.equal(dup20.status, 409);

    assert.match(HTML, /let dateTouched = false/, 'M07 distinguishes default date from user-edited date');
    assert.match(HTML, /uploadErrors\.length/, 'M07 surfaces attachment upload failure instead of swallowing');
  } finally {
    await h.close();
  }
});
