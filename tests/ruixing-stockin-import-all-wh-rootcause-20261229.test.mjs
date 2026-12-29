import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { start } from './helpers/open-api.mjs';

const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
const todayStr = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
const yesterdayStr = (() => {
  const d = new Date(todayStr + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() - 1);
  return d.toISOString().slice(0, 10);
})();

test('Ruixing 16:40-16:41 stock-in import root causes: all-WH switching, storeScopes vs whScopes conflict, shared WH, backdate, uncreated products, header aliases', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['dashboard', 'inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'],
      docApprove: { in: false, out: false },
      orderApprove: { purchase: false, sales: false },
    });

    const wMain = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
    const whA = (await h.ok('POST', '/api/warehouses', { name: '维护中心01', code: 'WH-A' })).id;
    const whB = (await h.ok('POST', '/api/warehouses', { name: '配煤二中心', code: 'WH-B' })).id;
    const whS = (await h.ok('POST', '/api/warehouses', { name: '公共共享仓', code: 'WH-S', shared: true })).id;
    const allWhIds = [wMain, whA, whB, whS];
    const whNameMap = { [wMain]: '主仓库', [whA]: '维护中心01', [whB]: '配煤二中心', [whS]: '公共共享仓' };

    await h.ok('POST', '/api/products', { sku: 'IMP-01', name: '轴承6205', unit: '个', cost: 10, price: 20, supplierPrice: 10 });

    const rFull = await h.ok('POST', '/api/roles', { name: '入库全能员', perms: ['inv.view', 'inv.in', 'inv.out', 'inv.backdate', 'prod.view', 'prod.edit'] });
    const rNoBd = await h.ok('POST', '/api/roles', { name: '无补录仓管', perms: ['inv.view', 'inv.in', 'prod.view', 'prod.edit'] });
    const rNoPe = await h.ok('POST', '/api/roles', { name: '无建档权仓管', perms: ['inv.view', 'inv.in', 'inv.backdate', 'prod.view'] });

    const uBoundB = await h.ok('POST', '/api/users', { username: 'u_bound_b', name: '乙仓专员', roleId: rFull.id, password: 'Password123!' });
    const uBoundAB = await h.ok('POST', '/api/users', { username: 'u_bound_ab', name: '双仓专员', roleId: rFull.id, password: 'Password123!' });
    const uNoBackdate = await h.ok('POST', '/api/users', { username: 'u_nobd', name: '无补录员', roleId: rNoBd.id, password: 'Password123!' });
    const uNoProdEdit = await h.ok('POST', '/api/users', { username: 'u_nope', name: '无建档员', roleId: rNoPe.id, password: 'Password123!' });
    const uConflict = await h.ok('POST', '/api/users', { username: 'u_conflict', name: '双配冲突员', roleId: rFull.id, password: 'Password123!' });
    const uLegacyShared = await h.ok('POST', '/api/users', { username: 'u_legacy_s', name: '旧门店共享仓员', roleId: rFull.id, password: 'Password123!' });
    const uNone = await h.ok('POST', '/api/users', { username: 'u_none', name: '无仓员', roleId: rFull.id, password: 'Password123!' });

    await h.ok('PUT', '/api/settings/store-scopes', {
      roles: {},
      users: {
        [uConflict.id]: [wMain],
        [uLegacyShared.id]: [whA],
      },
    });
    await h.ok('PUT', '/api/settings/wh-scopes', {
      roles: {},
      users: {
        [uBoundB.id]: { mode: 'selected', whIds: [whB], defaultWh: whB },
        [uBoundAB.id]: { mode: 'selected', whIds: [whA, whB], defaultWh: whB },
        [uNoBackdate.id]: { mode: 'selected', whIds: [whB], defaultWh: whB },
        [uNoProdEdit.id]: { mode: 'selected', whIds: [whB], defaultWh: whB },
        [uConflict.id]: { mode: 'selected', whIds: [whB], defaultWh: whB },
        [uNone.id]: { mode: 'none', whIds: [], defaultWh: '' },
      },
    });

    const whScopeMeta = await h.ok('GET', '/api/settings/wh-scopes');
    assert.ok(whScopeMeta.legacyStoreScopes?.users?.[uConflict.id], 'Admin GET wh-scopes must surface legacyStoreScopes warning metadata');

    const loginTok = async username => (await h.ok('POST', '/api/login', { username, password: 'Password123!' }, null)).token;
    const tokB = await loginTok('u_bound_b');
    const tokAB = await loginTok('u_bound_ab');
    const tokNoBd = await loginTok('u_nobd');
    const tokNoPe = await loginTok('u_nope');
    const tokConf = await loginTok('u_conflict');
    const tokLegS = await loginTok('u_legacy_s');
    const tokNone = await loginTok('u_none');

    const makeRow = (doc, date = todayStr, sku = 'IMP-01', name = '轴承6205', qty = 2, wh = '') => ({
      doc, date, dir: '入库', type: '其他入库', wh, sku, name, qty, unit: '个', price: 10,
    });

    // 1) Admin succeeds switching across ALL 4 warehouses via defaultWh
    for (const [idx, wid] of allWhIds.entries()) {
      const docNo = `ADM-ALL-${idx}`;
      const pv = await h.ok('POST', '/api/stockdocs/import/preview', { rows: [makeRow(docNo)], defaultDir: '入库', defaultWh: wid });
      assert.equal(pv.summary.error, 0, `admin preview ${wid} should succeed`);
      assert.equal(pv.rows[0].wh, whNameMap[wid], `preview should return resolved warehouse name ${whNameMap[wid]}`);
      const imp = await h.ok('POST', '/api/stockdocs/import', { rows: [makeRow(docNo)], defaultDir: '入库', defaultWh: wid });
      assert.equal(imp.docs, 1, `admin import ${wid} should succeed`);
    }

    // 2) uBoundB: allowed ONLY on whB (and blank wh falls back to whB); blocked on wMain/whA/whS in BOTH preview and import without leaking unauth wh name
    for (const wid of [wMain, whA, whS]) {
      const pvDeny = await h.ok('POST', '/api/stockdocs/import/preview', { rows: [makeRow(`UB-DENY-${wid}`)], defaultDir: '入库', defaultWh: wid }, tokB);
      assert.equal(pvDeny.summary.error, 1, `uBoundB preview ${wid} must flag error`);
      assert.doesNotMatch(pvDeny.rows[0].errs.join(''), new RegExp(whNameMap[wid]), '403 preview hint must NOT leak unauthorized warehouse name');
      const impDeny = await h.admin('POST', '/api/stockdocs/import', { rows: [makeRow(`UB-DENY-${wid}`)], defaultDir: '入库', defaultWh: wid }, tokB);
      assert.equal(impDeny.status, 403, `uBoundB import ${wid} must be 403`);
      assert.doesNotMatch(JSON.stringify(impDeny.data), new RegExp(whNameMap[wid]), '403 import hint must NOT leak unauthorized warehouse name');
    }
    const pvBOk = await h.ok('POST', '/api/stockdocs/import/preview', { rows: [makeRow('UB-BLANK-OK')], defaultDir: '入库' }, tokB);
    assert.equal(pvBOk.summary.error, 0);
    assert.equal(pvBOk.rows[0].wh, '配煤二中心', 'blank wh for uBoundB must resolve to bound default 配煤二中心');
    const impBOk = await h.ok('POST', '/api/stockdocs/import', { rows: [makeRow('UB-BLANK-OK')], defaultDir: '入库' }, tokB);
    assert.equal(impBOk.docs, 1);

    // 3) uBoundAB: switching between whA and whB succeeds on both; blocked on wMain/whS
    for (const wid of [whA, whB]) {
      const docNo = `UAB-OK-${wid}`;
      const pv = await h.ok('POST', '/api/stockdocs/import/preview', { rows: [makeRow(docNo)], defaultDir: '入库', defaultWh: wid }, tokAB);
      assert.equal(pv.summary.error, 0);
      assert.equal(pv.rows[0].wh, whNameMap[wid]);
      const imp = await h.ok('POST', '/api/stockdocs/import', { rows: [makeRow(docNo)], defaultDir: '入库', defaultWh: wid }, tokAB);
      assert.equal(imp.docs, 1);
    }
    assert.equal((await h.admin('POST', '/api/stockdocs/import', { rows: [makeRow('UAB-DENY-S')], defaultDir: '入库', defaultWh: whS }, tokAB)).status, 403);

    // 4) uConflict (storeScopes=[wMain] ∩ whScopes=[whB] = ∅): blocked across ALL warehouses with conflict hint
    for (const wid of allWhIds) {
      const pvConf = await h.ok('POST', '/api/stockdocs/import/preview', { rows: [makeRow(`CONF-${wid}`)], defaultDir: '入库', defaultWh: wid }, tokConf);
      assert.equal(pvConf.summary.error, 1, `uConflict preview ${wid} must fail`);
      assert.match(pvConf.rows[0].errs.join(''), /门店权限配置.*多仓库数据权限/, 'must explain storeScopes vs whScopes disjoint conflict');
      const impConf = await h.admin('POST', '/api/stockdocs/import', { rows: [makeRow(`CONF-${wid}`)], defaultDir: '入库', defaultWh: wid }, tokConf);
      assert.equal(impConf.status, 403);
      assert.match(JSON.stringify(impConf.data), /门店权限配置.*多仓库数据权限/);
    }
    const pvConfBlank = await h.ok('POST', '/api/stockdocs/import/preview', { rows: [makeRow('CONF-BLANK')], defaultDir: '入库' }, tokConf);
    assert.equal(pvConfBlank.summary.error, 1);
    assert.match(pvConfBlank.rows[0].errs.join(''), /门店权限配置.*多仓库数据权限/);

    // 5) uNone (mode='none'): blank wh fails in preview AND import (does NOT fall back to DEFAULT_WH)
    const pvNone = await h.ok('POST', '/api/stockdocs/import/preview', { rows: [makeRow('NONE-BLANK')], defaultDir: '入库' }, tokNone);
    assert.equal(pvNone.summary.error, 1);
    assert.match(pvNone.rows[0].errs.join(''), /暂无任何已授权仓库/);
    assert.equal((await h.admin('POST', '/api/stockdocs/import', { rows: [makeRow('NONE-BLANK')], defaultDir: '入库' }, tokNone)).status, 403);

    // 6) uLegacyShared (legacy storeScopes=[whA]): shared warehouse whS MUST succeed on both preview & import
    const pvLegS = await h.ok('POST', '/api/stockdocs/import/preview', { rows: [makeRow('LEGS-OK')], defaultDir: '入库', defaultWh: whS }, tokLegS);
    assert.equal(pvLegS.summary.error, 0, JSON.stringify(pvLegS.rows[0].errs));
    const impLegS = await h.ok('POST', '/api/stockdocs/import', { rows: [makeRow('LEGS-OK')], defaultDir: '入库', defaultWh: whS }, tokLegS);
    assert.equal(impLegS.docs, 1, 'legacy storeScopes user must be allowed to import inbound doc into shared warehouse');

    // 7) uNoBackdate: yesterday fails in BOTH preview & import with actionable 补录 hint, while today succeeds and admin succeeds on yesterday
    const pvNoBd = await h.ok('POST', '/api/stockdocs/import/preview', { rows: [makeRow('NOBD-YEST', yesterdayStr)], defaultDir: '入库', defaultWh: whB }, tokNoBd);
    assert.equal(pvNoBd.summary.error, 1);
    assert.match(pvNoBd.rows[0].errs.join(''), /补录/);
    assert.equal((await h.admin('POST', '/api/stockdocs/import', { rows: [makeRow('NOBD-YEST', yesterdayStr)], defaultDir: '入库', defaultWh: whB }, tokNoBd)).status, 403);
    assert.equal((await h.ok('POST', '/api/stockdocs/import', { rows: [makeRow('NOBD-TODAY', todayStr)], defaultDir: '入库', defaultWh: whB }, tokNoBd)).docs, 1);
    assert.equal((await h.ok('POST', '/api/stockdocs/import', { rows: [makeRow('ADM-YEST', yesterdayStr)], defaultDir: '入库', defaultWh: whB })).docs, 1);

    // 8) uNoProdEdit: missing product returns canAutoCreate=false and 403 on autoCreateMissing; uBoundB & admin succeed
    const missRow = makeRow('MISS-01', todayStr, 'NEW-999', '全新物资A', 3);
    const pvNoPe = await h.ok('POST', '/api/stockdocs/import/preview', { rows: [missRow], defaultDir: '入库', defaultWh: whB }, tokNoPe);
    assert.equal(pvNoPe.summary.missing, 1);
    assert.equal(pvNoPe.canAutoCreate, false);
    assert.equal((await h.admin('POST', '/api/stockdocs/import', { rows: [missRow], defaultDir: '入库', defaultWh: whB, autoCreateMissing: true }, tokNoPe)).status, 403);
    const impMissB = await h.ok('POST', '/api/stockdocs/import', { rows: [missRow], defaultDir: '入库', defaultWh: whB, autoCreateMissing: true }, tokB);
    assert.equal(impMissB.docs, 1);
    assert.equal(impMissB.createdProducts.length, 1);

    // 9) #158 read/write split: read-only warehouse fails in preview AND import; writable warehouse succeeds
    await h.ok('POST', '/api/users', { username: 'u_rw_split', name: '读写分离员', roleId: rFull.id, password: 'Password123!', readWhIds: [whA, whB], writeWhIds: [whB] });
    const tokRW = await loginTok('u_rw_split');
    const pvRwReadOnly = await h.ok('POST', '/api/stockdocs/import/preview', { rows: [makeRow('RW-RO')], defaultDir: '入库', defaultWh: whA }, tokRW);
    assert.equal(pvRwReadOnly.summary.error, 1, 'read-only warehouse must fail in preview');
    assert.equal((await h.admin('POST', '/api/stockdocs/import', { rows: [makeRow('RW-RO')], defaultDir: '入库', defaultWh: whA }, tokRW)).status, 403);
    const pvRwBlank = await h.ok('POST', '/api/stockdocs/import/preview', { rows: [makeRow('RW-BLANK')], defaultDir: '入库' }, tokRW);
    assert.equal(pvRwBlank.summary.error, 0);
    assert.equal(pvRwBlank.rows[0].wh, '配煤二中心', 'blank wh for rw-split user must default to writable warehouse');
    assert.equal((await h.ok('POST', '/api/stockdocs/import', { rows: [makeRow('RW-BLANK')], defaultDir: '入库' }, tokRW)).docs, 1);

    // 10) Front-end DOC_IMPORT_COLS alternate warehouse headers parsed cleanly via docSheetToRows
    const colStart = html.indexOf('const DOC_IMPORT_COLS = [');
    const colEnd = html.indexOf('async function exportMissingProductsSheet');
    assert.ok(colStart > 0 && colEnd > colStart);
    const ctx = { fmtDate: d => d.toISOString().slice(0, 10) };
    vm.runInNewContext(html.slice(colStart, colEnd) + '\nthis.docSheetToRows = docSheetToRows;', ctx);
    for (const hdr of ['目标仓库', '入库仓库', '所属仓库', '库房', '门店']) {
      const parsed = ctx.docSheetToRows([['单据编号', '日期', '方向', hdr, '商品编码', '数量'], ['RK-1', todayStr, '入库', '配煤二中心', 'IMP-01', 1]]);
      assert.equal(parsed[0].wh, '配煤二中心', `DOC_IMPORT_COLS must recognize header "${hdr}"`);
    }
  } finally {
    await h.close();
  }
});
