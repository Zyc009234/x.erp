import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

test('Batch 7 (#150, #136, #137, #138): voided invNo reuse, PDF parse, same-dept repair sharing, 0-yuan svc profit', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties', 'invoices', 'repair', 'engineering', 'hr', 'reports']
    });
    const cust1 = await h.ok('POST', '/api/customers', { name: '发票客户甲' });
    const cust2 = await h.ok('POST', '/api/customers', { name: '发票客户乙' });

    // #150: Voided invoice with same invNo must NOT block re-registration; active conflict must include no & status
    const invVoidable = await h.ok('POST', '/api/invoices', {
      dir: 'out', invType: '增值税普通发票', date: '2026-12-23', status: '已开具',
      invNo: '15000088', partyId: cust1.id, partyName: cust1.name, amount: 500, taxRate: 13
    });
    await h.ok('PUT', `/api/invoices/${invVoidable.id}`, { ...invVoidable, status: '已作废' });

    const invReused = await h.ok('POST', '/api/invoices', {
      dir: 'out', invType: '增值税普通发票', date: '2026-12-23', status: '已开具',
      invNo: '15000088', partyId: cust1.id, partyName: cust1.name, amount: 500, taxRate: 13
    });
    assert.equal(invReused.invNo, '15000088');
    assert.equal(invReused.status, '已开具');

    // Conflict against active invoice of different party must return 409 with conflicting no and status
    const dupOther = await h.admin('POST', '/api/invoices', {
      dir: 'out', invType: '增值税普通发票', date: '2026-12-23', status: '已开具',
      invNo: '15000088', partyId: cust2.id, partyName: cust2.name, amount: 500, taxRate: 13
    });
    assert.equal(dupOther.status, 409);
    assert.match(dupOther.data.error, new RegExp(invReused.no));
    assert.match(dupOther.data.error, /已开具/);

    // #136: Parse invoice PDF (compressed FlateDecode stream) + graceful image fallback
    const pdfStreamContent = zlib.deflateSync(Buffer.from('电子发票 发票代码：031002300111 发票号码：24312000000123456789 开票日期：2026年12月23日 价税合计 ¥1,280.00', 'utf8'));
    const fakePdf = Buffer.concat([
      Buffer.from('%PDF-1.4\n1 0 obj\n<< /Filter /FlateDecode >>\nstream\n'),
      pdfStreamContent,
      Buffer.from('\nendstream\nendobj\n%%EOF')
    ]);
    const parsePdf = await h.ok('POST', '/api/invoices/parse-attachment', {
      name: 'invoice-sample.pdf',
      data: 'data:application/pdf;base64,' + fakePdf.toString('base64')
    });
    assert.equal(parsePdf.recognized, true);
    assert.equal(parsePdf.invCode, '031002300111');
    assert.equal(parsePdf.invNo, '24312000000123456789');
    assert.equal(parsePdf.date, '2026-12-23');
    assert.equal(parsePdf.amount, 1280);

    const png1x1 = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
    const parseImg = await h.ok('POST', '/api/invoices/parse-attachment', { name: 'scan.png', data: png1x1 });
    assert.equal(parseImg.ok, true);
    assert.equal(parseImg.recognized, false);

    // #137: Same-department repair ticket sharing
    const empA = await h.ok('POST', '/api/employees', { name: '售后小王', dept: '售后部', role: '售后' });
    const empB = await h.ok('POST', '/api/employees', { name: '售后小李', dept: '售后部', role: '售后' });
    const empC = await h.ok('POST', '/api/employees', { name: '销售小赵', dept: '销售部', role: '销售' });
    const role = await h.ok('POST', '/api/roles', { name: '售后技术员', perms: ['sales', 'inv.out'] });
    const uA = await h.ok('POST', '/api/users', { username: 'svc_a', name: '售后小王', password: 'Password123!', roleId: role.id });
    const uB = await h.ok('POST', '/api/users', { username: 'svc_b', name: '售后小李', password: 'Password123!', roleId: role.id });
    const uC = await h.ok('POST', '/api/users', { username: 'svc_c', name: '销售小赵', password: 'Password123!', roleId: role.id });
    assert.ok(empA.id && empB.id && empC.id && uA.id && uB.id && uC.id);

    const tokA = (await h.ok('POST', '/api/login', { username: 'svc_a', password: 'Password123!' }, null)).token;
    const tokB = (await h.ok('POST', '/api/login', { username: 'svc_b', password: 'Password123!' }, null)).token;
    const tokC = (await h.ok('POST', '/api/login', { username: 'svc_c', password: 'Password123!' }, null)).token;

    const repA = await h.ok('POST', '/api/repairs', { deviceName: '空调主机A', faultDesc: '不制冷', deptShared: true }, tokA);
    assert.equal(repA.dept, '售后部');

    // User B (same dept 售后部) can see & update repA
    const dataB = await h.ok('GET', '/api/data', undefined, tokB);
    assert.ok(dataB.data.repairOrders.some(r => r.id === repA.id), 'same-dept colleague sees shared repair order');
    const updB = await h.ok('PUT', `/api/repairs/${repA.id}`, { diagnosis: '缺氟利昂' }, tokB);
    assert.equal(updB.diagnosis, '缺氟利昂');

    // User C (other dept 销售部) cannot see or update repA
    const dataC = await h.ok('GET', '/api/data', undefined, tokC);
    assert.ok(!dataC.data.repairOrders.some(r => r.id === repA.id), 'other-dept user does not see repair order');
    const updC = await h.admin('PUT', `/api/repairs/${repA.id}`, { diagnosis: '越权修改' }, tokC);
    assert.equal(updC.status, 403);

    // #138: Customer profit & margin including 0-yuan repair/engineering costs
    const prod = await h.ok('POST', '/api/products', { name: '主机设备', unit: '台', price: 10000, cost: 6000 });
    const part = await h.ok('POST', '/api/products', { name: '保修主板', unit: '块', price: 0, cost: 1000 });
    const whs = (await h.ok('GET', '/api/data')).data.warehouses;
    const wh = whs[0].id;
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh, date: '2026-12-01', items: [{ productId: prod.id, qty: 10, price: 6000 }, { productId: part.id, qty: 10, price: 1000 }] });
    await h.ok('POST', '/api/orders/sales', {
      partyId: cust1.id, date: '2026-12-10', wh,
      items: [{ productId: prod.id, qty: 1, price: 10000 }]
    });
    // 0-yuan free warranty repair consuming ¥1,000 part
    await h.ok('POST', '/api/repairs', {
      customerId: cust1.id, date: '2026-12-15', wh, deviceName: '主机设备', faultDesc: '保修换主板',
      laborFee: 0, otherFee: 0,
      parts: [{ productId: part.id, qty: 1, price: 0 }]
    });
    const rPure = await h.ok('GET', `/api/reports/customer-contribution?from=2026-12-01&to=2026-12-31&customerId=${cust1.id}&includeService=0`);
    assert.equal(rPure.customers[0].gp, 4000);
    assert.equal(rPure.customers[0].rate, 40);

    const rWithSvc = await h.ok('GET', `/api/reports/customer-contribution?from=2026-12-01&to=2026-12-31&customerId=${cust1.id}&includeService=1`);
    assert.equal(rWithSvc.customers[0].svcOrders, 1);
    assert.equal(rWithSvc.customers[0].svcCost, 1000);
    assert.equal(rWithSvc.customers[0].gp, 3000);
    assert.equal(rWithSvc.customers[0].rate, 30);

    // UI static assertions for #136 & #138
    assert.match(HTML, /id="ivAutoFile"/, '#136 direct invoice PDF/image upload input');
    assert.match(HTML, /id="crIncludeSvc"/, '#138 customer report include eng/repair cost toggle');
  } finally {
    await h.close();
  }
});
