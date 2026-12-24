import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { start } from './helpers/open-api.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
const HTML = fs.readFileSync(path.join(ROOT, 'src/index.html'), 'utf8');

test('Balanced Batch B (H11-H14, M04, M05, M07, #135x#133): grain round-off, farm-payroll sync, category conflict/priority, PDF spaced total & docFilesModal top-level', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties', 'invoices', 'agri', 'hr', 'contracts', 'repair', 'engineering', 'reports'],
    });

    // --- H12: Grain rule-only round-off & no auto-zeroing when due <= unit ---
    const rSmall = await h.ok('POST', '/api/grain/round-off-preview', { amount: 8, mode: 'ten' });
    assert.equal(rSmall.roundOff, 0, 'H12: 8.00 with mode=ten must NOT auto-zero');
    assert.equal(rSmall.payable, 8, 'H12: payable must stay 8.00');

    const rNormal = await h.ok('POST', '/api/grain/round-off-preview', { amount: 255.5, mode: 'yuan' });
    assert.equal(rNormal.roundOff, 0.5);
    assert.equal(rNormal.payable, 255);

    const grainProd = await h.ok('POST', '/api/products', { name: '玉米', unit: '斤', cost: 1, price: 2 });
    const gDoc = await h.ok('POST', '/api/graindocs', {
      dir: 'in', date: '2026-12-23', farmerName: '农户张', productId: grainProd.id,
      grossWeight: 300, tareWeight: 44.5, unitPrice: 1, totalAmount: 255.5,
    });
    // Approve grain doc if pending
    if (gDoc.approval?.state === 'pending') {
      const rAppr = await h.ok('POST', '/api/roles', { name: '粮审', perms: ['grain.approve', 'finance'] });
      await h.ok('POST', '/api/users', { username: 'g_appr', name: '粮审员', password: 'Password123!', roleId: rAppr.id });
      const tokAppr = (await h.ok('POST', '/api/login', { username: 'g_appr', password: 'Password123!' }, null)).token;
      await h.ok('POST', `/api/graindocs/${gDoc.id}/approval`, { action: 'approve', version: gDoc.version || 0, idempotencyKey: 'g-appr-0001' }, tokAppr);
    }

    // Attempt arbitrary huge roundOff (pay 0.50 + roundOff 255 on 255.50) -> 400
    const badPay = await h.admin('POST', `/api/graindocs/${gDoc.id}/pay`, {
      amount: 0.5, roundOff: 255, roundMode: 'yuan',
    });
    assert.equal(badPay.status, 400, 'H12: arbitrary huge roundOff 255 must be rejected');

    // Attempt roundOff when roundMode=none -> 400
    const badNone = await h.admin('POST', `/api/graindocs/${gDoc.id}/pay`, {
      amount: 255, roundOff: 0.5, roundMode: 'none',
    });
    assert.equal(badNone.status, 400, 'H12: roundOff > 0 with roundMode=none must be rejected');

    // Valid rule-generated roundOff (0.50 on 255.50 with mode=yuan) -> 200
    const okPay = await h.ok('POST', `/api/graindocs/${gDoc.id}/pay`, {
      amount: 255, roundOff: 0.5, roundMode: 'yuan',
    });
    assert.equal(okPay.paid, 255);
    assert.equal(okPay.settlementReduction, 0.5);

    // --- H13: Farm-log real status + HR perm + same-employee attendance guard ---
    const empA = await h.ok('POST', '/api/employees', { name: '员工甲', dept: '种植部', salary: 3000 });
    const empB = await h.ok('POST', '/api/employees', { name: '员工乙', dept: '种植部', salary: 3000 });
    const fl = await h.ok('POST', '/api/farm-logs', {
      date: '2026-12-23', task: '秋收施肥', laborCount: 1, laborHours: 8, laborRate: 15, laborEmpId: empA.id, syncPayroll: true,
    });
    // Unapproved/pending farm log must be rejected with 409
    let attId = fl.attendanceId;
    if (fl.approval?.state === 'pending') {
      const pendingSync = await h.admin('POST', '/api/farm-logs/sync-payroll', {
        farmLogId: fl.id, workers: [{ employeeId: empA.id, name: '员工甲', hours: 8, overtimeHours: 0, wage: 150 }],
      });
      assert.equal(pendingSync.status, 409, 'H13: pending farm log must be rejected with 409');
      const rFarmAppr = await h.ok('POST', '/api/roles', { name: '农审', perms: ['farm.approve', 'hr'] });
      await h.ok('POST', '/api/users', { username: 'f_appr', name: '农审员', password: 'Password123!', roleId: rFarmAppr.id });
      const tokFarmAppr = (await h.ok('POST', '/api/login', { username: 'f_appr', password: 'Password123!' }, null)).token;
      const appRes = await h.ok('POST', `/api/farm-logs/${fl.id}/approval`, { action: 'approve', version: fl.version || 0, idempotencyKey: 'f-appr-0001' }, tokFarmAppr);
      attId = appRes.attendanceId || (await h.ok('GET', '/api/data')).data.farmLogs.find(x => x.id === fl.id)?.attendanceId;
    }
    assert.ok(attId, 'H13: approved farm log with syncPayroll must have linked attendanceId');
    // Finance-only user (no hr perm) cannot modify linked attendance -> 403
    const rFinOnly = await h.ok('POST', '/api/roles', { name: '纯财务', perms: ['finance'] });
    await h.ok('POST', '/api/users', { username: 'u_finonly', name: '纯财务', password: 'Password123!', roleId: rFinOnly.id });
    const tokFinOnly = (await h.ok('POST', '/api/login', { username: 'u_finonly', password: 'Password123!' }, null)).token;
    const finSync = await h.admin('POST', '/api/farm-logs/sync-payroll', {
      farmLogId: fl.id, workers: [{ employeeId: empA.id, name: '员工甲', hours: 8, overtimeHours: 1, wage: 180 }],
    }, tokFinOnly);
    assert.equal(finSync.status, 403, 'H13: finance user without hr perm must get 403 on attendance-linked farm log');

    // Syncing ONLY Employee B onto Employee A's attendance-linked log -> 400
    const foreignSync = await h.admin('POST', '/api/farm-logs/sync-payroll', {
      farmLogId: fl.id, workers: [{ employeeId: empB.id, name: '员工乙', hours: 8, overtimeHours: 2, wage: 999 }],
    });
    assert.equal(foreignSync.status, 400, 'H13: foreign employee must not overwrite Employee A attendance');

    // Syncing Employee A's own wage -> 200 & updates attA.bonus to 200 (carries latest version after approval)
    const curLog = (await h.ok('GET', '/api/data')).data.farmLogs.find(x => x.id === fl.id);
    const okSync = await h.ok('POST', '/api/farm-logs/sync-payroll', {
      farmLogId: fl.id, version: curLog?.version || 1, workers: [{ employeeId: empA.id, name: '员工甲', hours: 8, overtimeHours: 2, wage: 200 }],
    });
    assert.equal(okSync.attendanceUpdated, true);
    const dataAfterSync = await h.ok('GET', '/api/data');
    const attAfter = dataAfterSync.data.attendance.find(a => a.id === attId);
    assert.equal(attAfter.bonus, 200, 'H13: attA.bonus must reflect Employee A wage');
    assert.equal(attAfter.overtime, 2, 'H13: attA.overtime must reflect Employee A overtime');

    // --- M04: Category rehome skips name conflicts by default, merges only with explicit mergeConflicts: true ---
    await h.ok('POST', '/api/categories/import', {
      rows: [{ path: '二十七、工具/270104-剪刀' }], autoMountPrefix: false,
    });
    await h.ok('POST', '/api/categories/import', {
      rows: [{ path: '270104-剪刀' }], autoMountPrefix: false,
    });
    const prodConf = await h.ok('POST', '/api/products', { name: '冲突剪刀', unit: '把', category: '270104-剪刀', cost: 5, price: 10 });
    const rehomeDefault = await h.ok('POST', '/api/categories/rehome-by-prefix', { dryRun: false });
    assert.equal(rehomeDefault.conflicts.length, 1, 'M04: default rehome must skip conflict and report it');
    assert.equal(rehomeDefault.count, 0, 'M04: conflicting category must not be merged by default');

    const rehomeMerge = await h.ok('POST', '/api/categories/rehome-by-prefix', { dryRun: false, mergeConflicts: true });
    assert.equal(rehomeMerge.count, 1, 'M04: explicit mergeConflicts: true must merge');
    const prodAfterMerge = (await h.ok('GET', '/api/data')).data.products.find(p => p.id === prodConf.id);
    assert.equal(prodAfterMerge.category, '二十七、工具/270104-剪刀');

    // --- M05: File-declared custom top category beats existing/standard 33 category ---
    const impCustom = await h.ok('POST', '/api/categories/import', {
      rows: [{ path: '27、自建工具' }, { path: '270320-钳子' }], dryRun: false,
    });
    assert.ok(impCustom.added >= 2);
    const catsAfterImp = (await h.ok('GET', '/api/data')).settings.categories || [];
    assert.ok(catsAfterImp.includes('27、自建工具/270320-钳子'), 'M05: file-declared 27、自建工具 must win over existing 二十七、工具');

    // --- M07: PDF attachment parser handles spaced & newline-broken「价 税\n合 计」 ---
    const fakePdfText = '%PDF-1.4\n发票代码: 044001900111\n发票号码: 25312000000011223344\n开票日期: 2026年12月23日\n合 计 ¥ 1,092.53\n价 税\n合 计 ¥ 1,234.56\n%%EOF';
    const b64 = 'data:application/pdf;base64,' + Buffer.from(fakePdfText, 'utf8').toString('base64');
    const parsed = await h.ok('POST', '/api/invoices/parse-attachment', { data: b64, name: 'spaced-total.pdf' });
    assert.equal(parsed.recognized, true);
    assert.equal(parsed.invNo, '25312000000011223344');
    assert.equal(parsed.amount, 1234.56, 'M07: spaced/newline 价 税 合 计 must beat earlier 合计');

    // --- Static verification of H11, H13 UI, M05 UI, M07 retry & #135x#133 top-level docFilesModal ---
    assert.ok(HTML.includes('function buildFilteredStatement('), 'H11: shared buildFilteredStatement helper exists');
    assert.ok(!HTML.includes('!e.orderId || matchRec('), 'H11: stExport must NOT let unlinked events bypass recFilter');
    assert.ok(HTML.includes('const expRepairs = d.repairLines || [];'), 'H11: stExport uses filtered repairLines from buildFilteredStatement');
    assert.ok(HTML.includes('id="prSyncFarmBtn"'), 'H13: HR payroll UI has sync farm-log button');
    assert.ok(HTML.includes('id="nlRehomePrefix"'), 'M05: category manager UI has rehome-by-prefix button');
    assert.ok(HTML.includes('let savedInvId = x ? x.id : \'\';'), 'M07: invModal tracks savedInvId for per-file retry');

    const idxPageContracts = HTML.indexOf('function pageContracts() {');
    const idxDocFiles = HTML.indexOf('function docFilesModal(title, baseUrl, files, onReload) {');
    const idxEngPrint = HTML.indexOf('async function engPrint(id) {');
    assert.ok(idxPageContracts > 0 && idxDocFiles > idxPageContracts && idxDocFiles < idxEngPrint, '#135: docFilesModal exists after pageContracts');
    const betweenContractsAndDocFiles = HTML.slice(idxPageContracts, idxDocFiles);
    assert.ok(betweenContractsAndDocFiles.includes('layout: { columns: Number($(\'#ctCols\')?.value || 1) }'), '#133: contract layout.columns preserved');
    assert.ok(betweenContractsAndDocFiles.includes("ctBody.addEventListener('click'"), '#135x#133: ctBody click handler stays inside pageContracts before top-level docFilesModal');
  } finally {
    await h.close();
  }
});
