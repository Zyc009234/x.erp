import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

test('Batch 6 (#129-#134): round-off, farm-log payroll sync, grain invoice link, contract columns, party pool & pager jump', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties', 'grain', 'agri', 'field', 'farm', 'contracts', 'hr', 'invoices'], agriApproval: { grain: false, farm: false } });

    // #130: Grain round-off preview API
    const rYuan = await h.ok('POST', '/api/grain/round-off-preview', { amount: 1234.78, mode: 'yuan' });
    assert.equal(rYuan.payable, 1234);
    assert.equal(rYuan.roundOff, 0.78);

    const rJiao = await h.ok('POST', '/api/grain/round-off-preview', { amount: 1234.78, mode: 'jiao' });
    assert.equal(rJiao.payable, 1234.7);
    assert.equal(rJiao.roundOff, 0.08);

    const rTen = await h.ok('POST', '/api/grain/round-off-preview', { amount: 1234.78, mode: 'ten' });
    assert.equal(rTen.payable, 1230);
    assert.equal(rTen.roundOff, 4.78);

    // #131 + H13: Farm log payroll reverse sync updates laborRate & linked attendance, rejects negative wage
    const emp = await h.ok('POST', '/api/employees', { name: '临工测试张', role: '临工', status: '临工', phone: '13800001111' });
    const fl = await h.ok('POST', '/api/farm-logs', {
      date: '2026-12-23', crop: '水稻', project: '26水稻', task: '秋收打谷',
      laborCount: 1, laborHours: 8, laborRate: 25, laborEmpId: emp.id, syncPayroll: true,
      workers: [{ employeeId: emp.id, name: '临工测试张', hours: 8, overtimeHours: 0, wage: 200 }]
    });
    const negSync = await h.admin('POST', '/api/farm-logs/sync-payroll', {
      farmLogId: fl.id, workers: [{ employeeId: emp.id, name: '临工测试张', hours: 8, overtimeHours: 0, wage: -50 }]
    });
    assert.equal(negSync.status, 400);
    const syncRes = await h.ok('POST', '/api/farm-logs/sync-payroll', {
      farmLogId: fl.id,
      workers: [{ employeeId: emp.id, name: '临工测试张', hours: 8, overtimeHours: 2, wage: 270 }]
    });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.changed, 1);
    assert.equal(syncRes.laborCost, 270);
    assert.equal(syncRes.laborRate, 27);
    if (fl.attendanceId) {
      assert.equal(syncRes.attendanceUpdated, true);
      const att = (await h.ok('GET', '/api/data')).data.attendance.find(a => a.id === fl.attendanceId);
      assert.equal(att.bonus, 270);
    }

    // #132 + H12: Grain order payment with roundOff clears balance to 0, deleting payment restores roundOff
    const prod = await h.ok('POST', '/api/products', { name: '测试玉米', unit: 'kg', price: 3, cost: 2.5 });
    const whs = (await h.ok('GET', '/api/data')).data.warehouses;
    const gDoc = await h.ok('POST', '/api/graindocs', {
      dir: 'in', date: '2026-12-23', farmerName: '测试农户A', productId: prod.id,
      wh: whs[0].id, grossWeight: 602.2, tareWeight: 500, moisture: 14, stdMoisture: 14, impurity: 0, unitPrice: 2.5
    }); // net=102.2 * 2.5 = 255.50
    assert.equal(gDoc.totalAmount, 255.5);
    const gPaid = await h.ok('POST', `/api/graindocs/${gDoc.id}/pay`, { amount: 255, roundOff: 0.5, date: '2026-12-23' });
    assert.equal(gPaid.paid, 255);
    assert.equal(gPaid.settlementReduction, 0.5);
    assert.equal(+(gPaid.totalAmount - gPaid.settlementReduction - gPaid.paid).toFixed(2), 0);
    const finRec = (await h.ok('GET', '/api/data')).data.finance.find(f => f.ref === gDoc.no && f.amount === 255);
    assert.ok(finRec && finRec.roundOff === 0.5);
    const gRestored = await h.ok('DELETE', `/api/graindocs/${gDoc.id}/pays/${finRec.id}`);
    assert.equal(gRestored.paid, 0);
    assert.equal(gRestored.settlementReduction, 0);
    const inv = await h.ok('POST', '/api/invoices', {
      dir: 'in', invType: '增值税普通发票', date: '2026-12-23', status: '已收票',
      invNo: 'GR-INV-001', partyName: '测试农户A', amount: gDoc.totalAmount, taxRate: 9,
      orderKind: 'grain', orderId: gDoc.id
    });
    assert.equal(inv.orderKind, 'grain');
    assert.equal(inv.orderId, gDoc.id);

    // #133: Contract layout.columns persisted on contract itself
    const ct = await h.ok('POST', '/api/contracts', {
      title: '双栏测试合同', kind: '通用合同', partyName: '测试甲方',
      amount: 10000, date: '2026-12-23', status: '执行中', content: '第一条 测试内容',
      layout: { columns: 2 }
    });
    assert.equal(ct.layout?.columns, 2);

    // UI static checks for #129, #130, #131, #132, #133, #134
    assert.match(HTML, /partyPool\s*=\s*\(col,\s*opts/, '#129 partyPool supports opts');
    assert.match(HTML, /data-ptoggle-cust/, '#129 purchase party combo has role-only toggle');
    assert.match(HTML, /id="gpRound"/, '#130 grainPay auto round-off UI');
    assert.match(HTML, /id="flSave"[\s\S]{0,60}'xl'\)/, '#131 farmLogModal uses xl width');
    assert.match(HTML, /data-act="grainInv"/, '#132 grainView has register invoice button');
    assert.match(HTML, /id="ctCols"/, '#133 contract edit form has layout columns select');
    assert.match(HTML, /data-pg-jump/, '#134 universal pager has page jump input');
    assert.match(HTML, /title="回到首页">首页<\/button>/, '#134 universal pager has first button');
    assert.match(HTML, /title="跳到末页">末页<\/button>/, '#134 universal pager has last button');
  } finally {
    await h.close();
  }
});
