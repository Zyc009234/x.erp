import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

test('Pragmatic 3A Batch 2 - H13: rejects same-name collision, syncs legacy laborEmpId-only log & preserves laborCount', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['agri', 'hr', 'finance', 'inventory'],
      orderApprove: { purchase: false, sales: false },
    });
    const empA = await h.ok('POST', '/api/employees', { name: '张三', dept: '种植部', salary: 3000 });
    const empB = await h.ok('POST', '/api/employees', { name: '张三', dept: '种植部', salary: 3000 });
    assert.notEqual(empA.id, empB.id);

    // 1. Multi-person representative legacy log with laborEmpId=empA, laborCount=3, NO workers array
    const fl = await h.ok('POST', '/api/farm-logs', {
      date: '2026-12-23', task: '采摘代表工', laborCount: 3, laborHours: 8, laborRate: 5,
      laborEmpId: empA.id, syncPayroll: true,
    });
    if (fl.approval?.state === 'pending') {
      const rAppr = await h.ok('POST', '/api/roles', { name: 'B2农审', perms: ['farm.approve', 'hr'] });
      await h.ok('POST', '/api/users', { username: 'b2_fappr', name: 'B2农审', password: 'Password123!', roleId: rAppr.id });
      const tokAppr = (await h.ok('POST', '/api/login', { username: 'b2_fappr', password: 'Password123!' }, null)).token;
      await h.ok('POST', `/api/farm-logs/${fl.id}/approval`, { action: 'approve', version: fl.version || 0, idempotencyKey: 'b2-fa-0001' }, tokAppr);
    }
    const flLive = (await h.ok('GET', '/api/data')).data.farmLogs.find(x => x.id === fl.id);
    assert.ok(flLive.attendanceId, 'H13: approved syncPayroll farmLog must link attendance');
    const attBefore = (await h.ok('GET', '/api/data')).data.attendance.find(a => a.id === flLive.attendanceId);
    assert.equal(attBefore.bonus, 120);

    // Preview returns canonical employeeId=empA.id with isRepresentative=true
    const pv = await h.ok('GET', `/api/farm-logs/${fl.id}/sync-preview`);
    assert.equal(pv.conflict, '');
    assert.equal(pv.workers.length, 1);
    assert.equal(pv.workers[0].employeeId, empA.id);
    assert.equal(pv.workers[0].isRepresentative, true);
    assert.equal(pv.hasAttendance, true);

    // Empty employeeId -> 400
    const badEmpty = await h.admin('POST', '/api/farm-logs/sync-payroll', {
      farmLogId: fl.id, version: pv.version,
      workers: [{ employeeId: '', name: '张三', hours: 8, overtimeHours: 0, wage: 270 }],
    });
    assert.equal(badEmpty.status, 400, 'H13: empty employeeId must return 400');

    // Syncing same-name [empA(200), empB(270)] -> 400, empA unchanged
    const badCollision = await h.admin('POST', '/api/farm-logs/sync-payroll', {
      farmLogId: fl.id, version: pv.version,
      workers: [
        { employeeId: empA.id, name: '张三', hours: 8, overtimeHours: 0, wage: 200 },
        { employeeId: empB.id, name: '张三', hours: 8, overtimeHours: 0, wage: 270 },
      ],
    });
    assert.equal(badCollision.status, 400, 'H13: same-name foreign employee must be rejected 400');
    const attStill = (await h.ok('GET', '/api/data')).data.attendance.find(a => a.id === flLive.attendanceId);
    assert.equal(attStill.bonus, 120, 'H13: rejected collision must leave attendance untouched');

    // Valid sync with canonical empA.id -> 200, attendanceUpdated=true, bonus=270, laborCount=3 preserved!
    const okRes = await h.ok('POST', '/api/farm-logs/sync-payroll', {
      farmLogId: fl.id, version: pv.version,
      workers: [{ employeeId: empA.id, name: '张三', hours: 8, overtimeHours: 1.5, wage: 270 }],
    });
    assert.equal(okRes.attendanceUpdated, true, 'H13: legacy laborEmpId-only sync must update attendance');
    assert.equal(okRes.laborCount, 3, 'H13: representative multi-person laborCount=3 must be preserved');
    const attAfter = (await h.ok('GET', '/api/data')).data.attendance.find(a => a.id === flLive.attendanceId);
    assert.equal(attAfter.bonus, 270);
    assert.equal(attAfter.overtime, 1.5);

    // Stale version -> 409
    const staleRes = await h.admin('POST', '/api/farm-logs/sync-payroll', {
      farmLogId: fl.id, version: pv.version,
      workers: [{ employeeId: empA.id, name: '张三', hours: 8, overtimeHours: 0, wage: 300 }],
    });
    assert.equal(staleRes.status, 409, 'H13: stale version must return 409');

    // Pure finance without hr/farm.edit cannot modify farm log even WITHOUT attendance
    const flNoAtt = await h.ok('POST', '/api/farm-logs', {
      date: '2026-12-23', task: '无考勤记录', laborCount: 1, laborHours: 4, laborRate: 20,
      laborEmpId: empA.id, syncPayroll: false,
    });
    if (flNoAtt.approval?.state === 'pending') {
      const tokAppr = (await h.ok('POST', '/api/login', { username: 'b2_fappr', password: 'Password123!' }, null)).token;
      await h.ok('POST', `/api/farm-logs/${flNoAtt.id}/approval`, { action: 'approve', version: flNoAtt.version || 0, idempotencyKey: 'b2-fa-0002' }, tokAppr);
    }
    const rFin = await h.ok('POST', '/api/roles', { name: 'B2纯财务', perms: ['finance'] });
    await h.ok('POST', '/api/users', { username: 'b2_fin', name: 'B2纯财务', password: 'Password123!', roleId: rFin.id });
    const tokFin = (await h.ok('POST', '/api/login', { username: 'b2_fin', password: 'Password123!' }, null)).token;
    const finPrevNoAtt = await h.admin('GET', `/api/farm-logs/${flNoAtt.id}/sync-preview`, undefined, tokFin);
    assert.equal(finPrevNoAtt.status, 403, 'H13: pure finance without hr/farm.edit must get 403 on sync-preview');
    const finNoAtt = await h.admin('POST', '/api/farm-logs/sync-payroll', {
      farmLogId: flNoAtt.id,
      workers: [{ employeeId: empA.id, name: '张三', hours: 4, overtimeHours: 0, wage: 99 }],
    }, tokFin);
    assert.equal(finNoAtt.status, 403, 'H13: pure finance without hr/farm.edit must get 403');
  } finally {
    await h.close();
  }
});

test('Pragmatic 3A Batch 2 - H11: page, print, CSV export & orderRefs all share buildFilteredStatement with zero leaks', () => {
  const sData = HTML.indexOf('function statementData(');
  const sPage = HTML.indexOf('function pageStatement() {');
  const sHtml = HTML.indexOf('function statementHtml(');
  const sCustody = HTML.indexOf('/* ---------- #91 客户存货管理');
  assert.ok(sData > 0 && sPage > sData && sHtml > sPage && sCustody > sHtml);
  const code = HTML.slice(sData, sPage) + '\n' + HTML.slice(sHtml, sCustody);

  const exported = [];
  let printedBody = '';
  const db = {
    settings: { company: '测试公司' },
    customers: [{ id: 'c1', name: '修车客户', openingBalance: 0 }],
    suppliers: [{ id: 's1', name: '测试供应商', openingBalance: 0 }],
    products: [{ id: 'p1', sku: 'P1', name: '螺丝', spec: '', unit: '个', price: 10 }],
    purchases: [
      { id: 'po1', no: 'PO001', supplierId: 's1', date: '2026-12-01', status: '已入库', reconciledAt: '2026-12-10', items: [{ productId: 'p1', qty: 1, price: 30 }] },
      { id: 'po2', no: 'PO002', supplierId: 's1', date: '2026-12-02', status: '已入库', items: [{ productId: 'p1', qty: 1, price: 40 }] },
      { id: 'po3', no: 'PO003', supplierId: 's1', date: '2026-12-03', status: '已审核', items: [{ productId: 'p1', qty: 1, price: 50 }] },
      { id: 'po4', no: 'PO004', supplierId: 's1', date: '2026-12-04', status: '已审核', items: [{ productId: 'p1', qty: 1, price: 60 }] },
      { id: 'po5', no: 'PO005', supplierId: 's1', date: '2026-12-05', status: '已审核', items: [{ productId: 'p1', qty: 1, price: 70 }] },
    ],
    purchaseReturns: [],
    sales: [],
    salesReturns: [],
    repairOrders: [
      { id: 'rp1', no: 'RP001', customerId: 'c1', date: '2026-12-05', status: '已完成', totalAmount: 100, paid: 0, reconciledAt: '2026-12-10', deviceName: '设备A' },
      { id: 'rp2', no: 'RP002', customerId: 'c1', date: '2026-12-06', status: '已完成', totalAmount: 200, paid: 0, deviceName: '设备B' },
    ],
    stockDocs: [
      { id: 'sd1', no: 'RK001', dir: 'in', type: '采购入库', status: '正常', date: '2026-12-01', srcOrderKind: 'purchase', srcOrderId: 'po1', srcOrderNo: 'PO001', items: [{ productId: 'p1', qty: 1, price: 30 }] },
      { id: 'sd2', no: 'RK002', dir: 'in', type: '采购入库', status: '正常', date: '2026-12-02', srcOrderKind: 'purchase', srcOrderId: 'po2', srcOrderNo: 'PO002', items: [{ productId: 'p1', qty: 1, price: 40 }] },
    ],
    finance: [],
    partyPayments: [
      { id: 'pp1', partyType: 'supplier', partyId: 's1', date: '2026-12-08', amount: 10, note: '无来源预付' },
    ],
  };

  const ui = { stName: '测试供应商', stFrom: '2026-12-01', stTo: '2026-12-31', stBy: 'cost', stDateBy: 'order', stPayFilter: 'all', stRecFilter: 'reconciled' };
  const ctx = {
    db, ui, ME: { name: '管理员' },
    ORD: {
      sales: { db: 'sales', partyKey: 'customerId', doc: '销售单', payWord: '销售收款' },
      purchase: { db: 'purchases', partyKey: 'supplierId', doc: '采购单', payWord: '采购付款' },
      salesReturn: { db: 'salesReturns', partyKey: 'customerId', doc: '销售退货' },
      purchaseReturn: { db: 'purchaseReturns', partyKey: 'supplierId', doc: '采购退货' },
    },
    statementIdentity: name => db.suppliers.find(x => x.name === name) || db.customers.find(x => x.name === name) || null,
    normPartyName: () => '',
    prodOf: id => db.products.find(p => p.id === id) || {},
    linePrice: i => +i.price || 0,
    saleItem: i => i,
    lineQty: i => +i.qty || 0,
    lineUnit: (i, p) => p.unit || '个',
    salesCurrency: () => 'CNY',
    currencyFor: () => 'CNY',
    convertCurrency: a => +a || 0,
    orderTotal: o => (o.items || []).reduce((s, i) => s + (+i.qty || 0) * (+i.price || 0), 0),
    ppAllocs: p => p.allocs || [],
    acctName: () => '现金',
    can: () => true,
    canMoney: () => true,
    sum: (arr, fn) => arr.reduce((s, x) => s + (+fn(x) || 0), 0),
    esc: s => String(s ?? ''),
    money: v => (+v || 0).toFixed(2),
    snText: () => '',
    today: () => '2026-12-24',
    fmtTime: () => '2026-12-24 10:00',
    grainStatement: () => ({ rows: [] }),
    printFrame: (_t, b) => { printedBody = b; },
    confirmBox: () => {},
    exportCSV: (name, headers, rows) => exported.push({ name, headers, rows }),
  };
  vm.createContext(ctx);
  vm.runInContext(code, ctx);

  // Case 1: Supplier with 5 POs (only PO001 reconciled) + 1 unlinked partyPayment
  const htmlSup = ctx.statementHtml('测试供应商', '2026-12-01', '2026-12-31', true, false);
  ctx.stPrint();
  ctx.stExport();
  const csvSup = JSON.stringify(exported.at(-1).rows);
  for (const label of ['page', 'print', 'csv']) {
    const txt = label === 'page' ? htmlSup : label === 'print' ? printedBody : csvSup;
    assert.ok(txt.includes('PO001'), `H11 ${label}: must contain PO001`);
    for (const bad of ['PO002', 'PO003', 'PO004', 'PO005', '无来源预付']) {
      assert.ok(!txt.includes(bad), `H11 ${label}: must NOT leak ${bad} in reconciled-only view`);
    }
  }
  assert.ok(htmlSup.includes('另有 1 笔未关联来源单据'), 'H11: page must hint about unlinked payment');
  assert.ok(csvSup.includes('另有 1 笔未关联来源单据'), 'H11: CSV must hint about unlinked payment');

  // Case 2: Repair customer with RP001 reconciled, RP002 unreconciled
  ui.stName = '修车客户';
  const htmlRep = ctx.statementHtml('修车客户', '2026-12-01', '2026-12-31', true, false);
  ctx.stPrint();
  ctx.stExport();
  const csvRep = JSON.stringify(exported.at(-1).rows);
  for (const label of ['page', 'print', 'csv']) {
    const txt = label === 'page' ? htmlRep : label === 'print' ? printedBody : csvRep;
    assert.ok(txt.includes('RP001'), `H11 repair ${label}: must contain RP001`);
    assert.ok(!txt.includes('RP002'), `H11 repair ${label}: must NOT leak RP002`);
  }
});

test('Pragmatic 3A Batch 2 - H12: exact rule round-off parity, partial pay requires roundOff=0, 8元 ten-mode stays 8, #69 sub-yuan preserved', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', { modules: ['products', 'agri', 'finance', 'inventory'] });
    const prod = await h.ok('POST', '/api/products', { name: '小麦', unit: '斤', cost: 1, price: 2 });
    const gDoc = await h.ok('POST', '/api/graindocs', {
      dir: 'in', date: '2026-12-23', farmerName: '农户李', productId: prod.id,
      grossWeight: 300, tareWeight: 44.5, unitPrice: 1, totalAmount: 255.5,
    });
    if (gDoc.approval?.state === 'pending') {
      const rAppr = await h.ok('POST', '/api/roles', { name: 'H12粮审', perms: ['grain.approve', 'finance'] });
      await h.ok('POST', '/api/users', { username: 'h12_gappr', name: 'H12粮审', password: 'Password123!', roleId: rAppr.id });
      const tokAppr = (await h.ok('POST', '/api/login', { username: 'h12_gappr', password: 'Password123!' }, null)).token;
      await h.ok('POST', `/api/graindocs/${gDoc.id}/approval`, { action: 'approve', version: gDoc.version || 0, idempotencyKey: 'h12-ga-0001' }, tokAppr);
    }

    // Pay 100 with arbitrary roundOff 0.37 in yuan mode -> 400
    const badArbitrary = await h.admin('POST', `/api/graindocs/${gDoc.id}/pay`, {
      amount: 100, roundOff: 0.37, roundMode: 'yuan',
    });
    assert.equal(badArbitrary.status, 400, 'H12: arbitrary 0.37 roundOff must be rejected');

    // Pay 100 with roundOff=0.50 (partial payment with roundOff!) -> 400
    const badPartialRo = await h.admin('POST', `/api/graindocs/${gDoc.id}/pay`, {
      amount: 100, roundOff: 0.5, roundMode: 'yuan',
    });
    assert.equal(badPartialRo.status, 400, 'H12: partial payment with roundOff must be rejected');

    // Valid partial pay 100 (roundOff=0) -> 200
    await h.ok('POST', `/api/graindocs/${gDoc.id}/pay`, { amount: 100, roundOff: 0, roundMode: 'none' });
    // Then settle remaining 155.50 with pay 155 + roundOff 0.50 (yuan) -> 200
    const settled = await h.ok('POST', `/api/graindocs/${gDoc.id}/pay`, { amount: 155, roundOff: 0.5, roundMode: 'yuan' });
    assert.equal(settled.paid, 255);
    assert.equal(settled.settlementReduction, 0.5);

    // 8元 in ten mode -> preview keeps 8.00, UI helper keeps 8.00, forcing roundOff=8 -> 400
    const g8 = await h.ok('POST', '/api/graindocs', {
      dir: 'in', date: '2026-12-23', farmerName: '小额农户', productId: prod.id,
      grossWeight: 10, tareWeight: 2, unitPrice: 1, totalAmount: 8,
    });
    if (g8.approval?.state === 'pending') {
      const tokAppr = (await h.ok('POST', '/api/login', { username: 'h12_gappr', password: 'Password123!' }, null)).token;
      await h.ok('POST', `/api/graindocs/${g8.id}/approval`, { action: 'approve', version: g8.version || 0, idempotencyKey: 'h12-ga-0002' }, tokAppr);
    }
    const pv8 = await h.ok('POST', '/api/grain/round-off-preview', { amount: 8, mode: 'ten' });
    assert.equal(pv8.payable, 8);
    assert.equal(pv8.roundOff, 0);
    const bad8 = await h.admin('POST', `/api/graindocs/${g8.id}/pay`, { amount: 0, roundOff: 8, roundMode: 'ten' });
    assert.equal(bad8.status, 400);

    // Verify UI calcGrainRoundOff helper in src/index.html matches
    const hStart = HTML.indexOf('const calcGrainRoundOff =');
    const hEnd = HTML.indexOf('function grainBalanceModal', hStart);
    assert.ok(hStart > 0 && hEnd > hStart);
    const fnBox = {};
    vm.runInNewContext(`${HTML.slice(hStart, hEnd)}\nthis.calc = calcGrainRoundOff;`, fnBox);
    assert.deepEqual({ ...fnBox.calc(8, 'ten') }, { payable: 8, roundOff: 0 });
    assert.deepEqual({ ...fnBox.calc(255.5, 'yuan') }, { payable: 255, roundOff: 0.5 });

    // #69 sub-yuan transport roundOff 0.03 without roundMode still allowed
    const tr = await h.ok('POST', '/api/grain-transports', {
      date: '2026-12-23', plateNo: '鲁A12345', feeMode: '按趟', unitFee: 100.03, baseFee: 100.03, freightPayer: '公司垫付',
    });
    await h.ok('POST', `/api/grain-transports/${tr.id}/approve`, {});
    const trPaid = await h.ok('POST', `/api/grain-transports/${tr.id}/pay`, { amount: 100, roundOff: 0.03 });
    assert.equal(trPaid.status, '已结算');
    assert.equal(trPaid.roundOff, 0.03);

    // #393: settle the outstanding balance after an ordinary instalment.
    for (const [roundMode, amount, roundOff] of [['manual', 72.4, 1.05], ['jiao', 73.4, 0.05], ['yuan', 73, 0.45], ['ten', 70, 3.45]]) {
      const doc = await h.ok('POST', '/api/grain-transports', {
        date: '2026-12-23', plateNo: '鲁A12345', feeMode: '按趟', unitFee: 123.45, baseFee: 123.45, freightPayer: '公司垫付',
      });
      const url = '/api/grain-transports/' + doc.id;
      await h.ok('POST', url + '/approve', {});
      const partial = await h.ok('POST', url + '/pay', { amount: 50, roundMode: 'none', roundOff: 0 });
      assert.equal(partial.status, '部分结算');
      assert.equal(partial.remainingAmount, 73.45);
      const settled = await h.ok('POST', url + '/pay', { amount, roundMode, roundOff, roundOffReason: roundMode === 'manual' ? '协商减免' : '' });
      assert.equal(settled.status, '已结算');
      assert.equal(settled.remainingAmount, 0);
      assert.equal(settled.roundOff, roundOff);
      if (roundMode === 'manual') assert.equal(settled.roundOffHistory.at(-1).reason, '协商减免');
    }
  } finally {
    await h.close();
  }
});

test('#393 grain balance modal keeps instalments separate from explicit final settlement', () => {
  const source = HTML.slice(HTML.indexOf('const calcGrainRoundOff ='), HTML.indexOf('function renderGrainTransports'));
  const field = () => ({
    value: '', validity: { valid: true },
    get valueAsNumber() { return Number(this.value); },
    reportValidity() { return this.validity.valid; },
    edit(value) { this.value = value; this.oninput(); }
  });
  const amount = field(), roundOff = field(), roundMode = field();
  const select = mode => { roundMode.value = mode; roundMode.onchange(); };
  let submit, sent, error;
  const context = {
    $: () => ({ elements: { amount, roundOff, roundMode } }),
    today: () => '2027-01-01', acctDefault: () => 'test', acctOpts: () => [],
    toast: message => { error = message; },
    formModal({ data, onSubmit }) {
      amount.value = String(data.amount);
      roundMode.value = data.roundMode;
      submit = reason => onSubmit({ amount: +amount.value, roundOff: +roundOff.value, roundMode: roundMode.value, roundOffReason: reason });
    }
  };
  vm.runInNewContext(source, context);
  const open = due => context.grainBalanceModal({ due, onSubmit: v => { sent = v; } });
  const pair = () => [+amount.value, +roundOff.value];
  open(123.45);
  assert.equal(roundMode.value, 'none');
  assert.ok(roundOff.readOnly);
  amount.edit('20');
  submit();
  assert.equal(sent.amount, 20);
  assert.equal(sent.roundOff, 0);
  select('manual');
  assert.deepEqual(pair(), [20, 103.45]);
  amount.edit('123.44');
  assert.deepEqual(pair(), [123.44, 0.01]);
  roundOff.edit('1.05');
  assert.deepEqual(pair(), [122.4, 1.05]);
  submit('');
  assert.match(error, /原因/);
  assert.equal(sent.amount, 20);
  submit('协商');
  assert.equal(sent.roundOffReason, '协商');
  for (const [mode, pay, off] of [['jiao',123.4,0.05], ['yuan',123,0.45], ['ten',120,3.45]]) {
    select(mode);
    assert.ok(amount.readOnly && roundOff.readOnly);
    assert.deepEqual(pair(), [pay, off]);
  }
  select('none');
  assert.deepEqual(pair(), [20, 0]);
  open(0.01);
  select('ten');
  assert.deepEqual(pair(), [0.01, 0]);
  select('manual');
  amount.edit('0');
  assert.deepEqual(pair(), [0, 0.01]);
  roundOff.edit('');
  assert.equal(amount.value, '');
});

test('Grain settlement reason applies only to manual waivers and shared Spanish labels are localized',()=>{
  assert.ok(HTML.includes('抹零原因（仅人工减免≥1元必填）'));
  const es=JSON.parse(fs.readFileSync(path.join(ROOT,'src/vendor/i18n-es.json'),'utf8'));
  assert.match(es['抹零原因（仅人工减免≥1元必填）'],/solo para condonaciones manuales/);
  assert.equal(es['付款账户'],'Cuenta de pago');
  assert.equal(es['付款日期'],'Fecha de pago');
  assert.deepEqual(['支付司机','出纳支付','出纳结算'].map(k=>es[k]),['Pagar al conductor','Registrar pago','Liquidar saldo']);
  assert.match(es['抹零 / 尾款减免'],/^Redondeo/);
});
