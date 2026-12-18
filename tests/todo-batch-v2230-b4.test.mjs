import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start, root } from './helpers/open-api.mjs';

const HTML = fs.readFileSync(path.join(root, 'src/index.html'), 'utf8');

test('#73: Overseas employee nationality, relaxed 4-4-4-4 ID, formal dailyWage, 7-day PHP payroll, overlap guard & legacy monthly compatibility', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', {
    modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'hr'],
    currency: { purchase: 'CNY', sales: 'PHP', cnyToPhp: 8 },
  });

  // 1) Mainland employee still enforces 15/18 digit ID
  const badCn = await fetch(h.base + '/api/employees', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + h.token },
    body: JSON.stringify({ name: '大陆员工', position: '会计', nationality: '中国大陆', idCard: '1234-5678-9012-3456', salary: 6000, status: '在职' }),
  });
  assert.equal(badCn.status, 400);

  // 2) Philippine formal (在职) employee with 4-4-4-4 ID, birthday, dailyWage, payType='日薪', payCycle='周结', auto PHP currency
  const phEmp = await h.ok('POST', '/api/employees', {
    name: 'Juan Dela Cruz', position: '店员', nationality: '菲律宾',
    idCard: '1234-5678-9012-3456', birthday: '1995-06-15',
    payType: '日薪', payCycle: '周结', dailyWage: 650, status: '在职', joinDate: '2026-12-01',
  });
  assert.equal(phEmp.nationality, '菲律宾');
  assert.equal(phEmp.payCurrency, 'PHP');
  assert.equal(phEmp.idCard, '1234-5678-9012-3456');
  assert.equal(phEmp.birthday, '1995-06-15');

  // 3) Mainland monthly employee (CNY)
  const cnEmp = await h.ok('POST', '/api/employees', {
    name: '张月薪', position: '主管', nationality: '中国大陆',
    payType: '月薪', payCycle: '月结', payCurrency: 'CNY', salary: 8000, status: '在职', joinDate: '2026-12-01',
  });
  assert.equal(cnEmp.payCurrency, 'CNY');

  // Record 6 days attendance for Juan in week 2026-12-11 ~ 2026-12-17
  await h.ok('POST', '/api/attendance', { empId: phEmp.id, date: '2026-12-12', days: 3, overtime: 100 });
  await h.ok('POST', '/api/attendance', { empId: phEmp.id, date: '2026-12-16', days: 3, bonus: 200 });

  // 4) Generate 7-day weekly PHP payroll
  const wkPr = await h.ok('POST', '/api/payrolls/generate', {
    periodStart: '2026-12-11', periodEnd: '2026-12-17', payCycle: '周结', currency: 'PHP',
  });
  assert.equal(wkPr.currency, 'PHP');
  assert.equal(wkPr.items.length, 1);
  assert.equal(wkPr.items[0].days, 6);
  assert.equal(wkPr.items[0].basePay, 3900); // 650 * 6
  assert.equal(wkPr.items[0].netPay, 4200); // 3900 + 100 + 200
  assert.equal(wkPr.totalPay, 4200);

  // Pay weekly PHP payroll -> finance expense written with currency: 'PHP'
  await h.ok('POST', `/api/payrolls/${wkPr.id}/pay`, {});
  const d1 = await h.ok('GET', '/api/data');
  const finRow = d1.data.finance.find(f => f.ref === wkPr.no);
  assert.ok(finRow);
  assert.equal(finRow.currency, 'PHP');
  assert.equal(finRow.amount, 4200);

  // 5) Overlapping period for same already-paid employee MUST be blocked
  const dup = await fetch(h.base + '/api/payrolls/generate', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + h.token },
    body: JSON.stringify({ periodStart: '2026-12-15', periodEnd: '2026-12-21', payCycle: '周结', currency: 'PHP' }),
  });
  assert.equal(dup.status, 400);

  // 6) Legacy monthly CNY payroll still works seamlessly for Mainland monthly employee
  const monPr = await h.ok('POST', '/api/payrolls/generate', { month: '2026-12', currency: 'CNY' });
  assert.equal(monPr.currency, 'CNY');
  assert.equal(monPr.items.length, 1);
  assert.equal(monPr.items[0].empId, cnEmp.id);
  assert.equal(monPr.items[0].netPay, 8000);
});

test('#60: 1688 price monitor multi-supplier comparison, rise/drop alerts & daily report without mutating product price', async t => {
  const h = await start();
  t.after(() => h.close());
  await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'finance'] });

  const p1 = await h.ok('POST', '/api/products', { sku: 'AL-001', name: '不锈钢螺栓', spec: 'M12', unit: '个', cost: 10, price: 20 });
  const p2 = await h.ok('POST', '/api/products', { sku: 'AL-002', name: '工业控制器', spec: 'K200', unit: '台', cost: 100, price: 180 });

  // Add 2 suppliers for p1: one lower than cost (8.5 -> -15% drop alert), one at 9.8
  const m1 = await h.ok('POST', '/api/price-monitors', { productId: p1.id, supplierName: '温州紧固件厂', price: 8.5, url: 'https://detail.1688.com/offer/1.html', alertPct: 5 });
  await h.ok('POST', '/api/price-monitors', { productId: p1.id, supplierName: '永年螺丝商行', price: 9.8 });
  assert.equal(m1.alert, 'drop');

  // Add supplier for p2: higher than cost (115 -> +15% rise alert)
  const m2 = await h.ok('POST', '/api/price-monitors', { productId: p2.id, supplierName: '深圳电控源头厂', price: 115, alertPct: 5 });
  assert.equal(m2.alert, 'rise');

  // Update m2 price -> updates history
  const m2u = await h.ok('PUT', `/api/price-monitors/${m2.id}`, { price: 120 });
  assert.equal(m2u.price, 120);
  assert.equal(m2u.alert, 'rise');

  // Daily report
  const rep = await h.ok('GET', '/api/price-monitors/daily-report');
  assert.equal(rep.summary.monitoredProducts, 2);
  assert.equal(rep.summary.totalQuotes, 3);
  assert.equal(rep.summary.dropAlerts, 1);
  assert.equal(rep.summary.riseAlerts, 1);

  // Verify product cost & price were NEVER auto-modified
  const d = await h.ok('GET', '/api/data');
  assert.equal(d.data.products.find(x => x.id === p1.id).price, 20);
  assert.equal(d.data.products.find(x => x.id === p2.id).cost, 100);

  // Frontend modal entry verified
  assert.match(HTML, /data-act="priceMonitorModal"/);
  assert.match(HTML, /1688 行情监控/);
});
