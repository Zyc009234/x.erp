import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { start } from './helpers/open-api.mjs';

const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');

function extractFunc(name) {
  const idx = html.indexOf(`function ${name}(`);
  assert.ok(idx >= 0, `missing function ${name}`);
  let pDepth = 0, j = html.indexOf('(', idx);
  for (; j < html.length; j++) {
    if (html[j] === '(') pDepth++;
    else if (html[j] === ')') { pDepth--; if (pDepth === 0) break; }
  }
  let depth = 0, startIdx = html.indexOf('{', j), i = startIdx;
  for (; i < html.length; i++) {
    if (html[i] === '{') depth++;
    else if (html[i] === '}') { depth--; if (depth === 0) return html.slice(idx, i + 1); }
  }
  throw new Error(`unclosed function ${name}`);
}

test('#151 stock doc import: title direction auto-detect, amount warning, swapped columns & blank date fallback', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'sales', 'purchase', 'parties', 'reports'], docApprove: { in: false, out: false } });
    const prod = await h.ok('POST', '/api/products', { sku: 'M1001', name: '工业气体', unit: '瓶', price: 100, cost: 80 });
    assert.ok(prod.id);

    const colStart = html.indexOf('const DOC_IMPORT_COLS = [');
    const colEnd = html.indexOf('];', colStart) + 2;
    const ctx = vm.createContext({ fmtDate: d => d.toISOString().slice(0, 10) });
    vm.runInContext(
      html.slice(colStart, colEnd) + '\n' + extractFunc('detectDocDirFromTitle') + '\n' + extractFunc('docSheetToRows'),
      ctx
    );
    const aoaIn = [
      ['2026年8月1库区入库记录'],
      ['序号', '物资分类', '物资编码', '物资描述', '计量单位', '金额', '数量', '单价', '成本中心', '到货日期'],
      [1, '310546-工业气体', 'M1001', '工业气体', '瓶', 999, 2, 80, '一车间', '']
    ];
    const parsedIn = ctx.docSheetToRows(aoaIn, { defaultDate: '2026-12-01' });
    assert.equal(parsedIn.length, 1);
    assert.equal(parsedIn[0].dir, '入库');
    assert.equal(parsedIn[0].date, '2026-12-01');
    assert.equal(parsedIn[0].useDept, '一车间');
    assert.equal(parsedIn[0].sku, 'M1001');
    assert.equal(parsedIn[0].amount, 999);
    assert.equal(parsedIn[0].price, 80);

    const pv = await h.ok('POST', '/api/stockdocs/import/preview', { rows: parsedIn, defaultDate: '2026-12-01' });
    assert.equal(pv.summary.total, 1);
    assert.equal(pv.summary.matched, 1);
    assert.equal(pv.summary.amountWarningCount, 1);
    assert.match(pv.rows[0].amountWarning, /不一致/);

    const pvNoPrice = await h.ok('POST', '/api/stockdocs/import/preview', {
      rows: [{ doc: 'RK-AMT-1', dir: '入库', date: '2026-12-01', sku: 'M1001', qty: 4, amount: 320 }],
    });
    assert.equal(pvNoPrice.summary.matched, 1);
    assert.equal(pvNoPrice.rows[0].price, 80);
    assert.equal(pvNoPrice.summary.amountWarningCount, 0);
  } finally {
    await h.close();
  }
});

test('#152 scan parse rules: slice/delimiter/regex extraction, fallback & unmatched SKU guidance', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'reports'], docApprove: { in: false, out: false } });
    await h.ok('POST', '/api/products', { sku: '11515315', name: '无缝钢管', unit: '根', cost: 50, price: 80 });
    const rules = [
      { name: '复合切片规则', enabled: true, mode: 'slice', prefix: 'QR', skuStart: 2, skuLen: 8, batchStart: 10, batchLen: 4 },
      { name: '分隔符规则', enabled: true, mode: 'delimiter', delimiter: '#', skuIndex: 0, batchIndex: 1 },
      { name: '正则规则', enabled: true, mode: 'regex', pattern: '^ITEM:(\\d+):B(\\w+)$', skuGroup: 1, batchGroup: 2 }
    ];
    await h.ok('PUT', '/api/settings', { scanParseRules: rules });

    const r1 = await h.ok('POST', '/api/scan-rules/test', { code: 'QR115153152612' });
    assert.equal(r1.matched, true);
    assert.equal(r1.found, true);
    assert.equal(r1.sku, '11515315');
    assert.equal(r1.batchNo, '2612');

    const r2 = await h.ok('POST', '/api/scan-rules/test', { code: '11515315#2701' });
    assert.equal(r2.matched, true);
    assert.equal(r2.found, true);
    assert.equal(r2.batchNo, '2701');

    const r3 = await h.ok('POST', '/api/scan-rules/test', { code: 'ITEM:11515315:B2611' });
    assert.equal(r3.matched, true);
    assert.equal(r3.found, true);
    assert.equal(r3.batchNo, '2611');

    const rMiss = await h.ok('POST', '/api/scan-rules/test', { code: 'QR999999992612' });
    assert.equal(rMiss.matched, true);
    assert.equal(rMiss.found, false);
    assert.match(rMiss.message, /未找到对应商品/);

    const rPlain = await h.ok('POST', '/api/scan-rules/test', { code: '11515315' });
    assert.equal(rPlain.matched, false);
    assert.equal(rPlain.found, true);
  } finally {
    await h.close();
  }
});

test('#155 center summary & #158 read-only cross-warehouse vs write-locked user isolation', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', { modules: ['inventory', 'products', 'reports'], docApprove: { in: false, out: false } });
    const wA = await h.ok('POST', '/api/warehouses', { name: '仓库A', groupName: '一中心' });
    const wB = await h.ok('POST', '/api/warehouses', { name: '仓库B', groupName: '二中心' });
    const p = await h.ok('POST', '/api/products', { sku: 'C5001', name: '轴承', unit: '个', cost: 20, price: 35 });

    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wA.id, date: '2026-12-01', useDept: '机修车间', items: [{ productId: p.id, qty: 10, price: 20 }] });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wB.id, date: '2026-12-01', useDept: '电仪车间', items: [{ productId: p.id, qty: 5, price: 20 }] });

    const cs = await h.ok('GET', '/api/reports/center-summary?from=2026-12-01&to=2026-12-31&groupBy=whGroup');
    const sumIn = cs.centers.reduce((s, c) => s + c.totals.inQty, 0);
    assert.equal(sumIn, cs.grandTotal.totals.inQty);
    assert.equal(cs.grandTotal.totals.inQty, 15);
    assert.equal(cs.grandTotal.totals.inAmt, 300);

    const csOne = await h.ok('GET', '/api/reports/center-summary?from=2026-12-01&to=2026-12-31&groupBy=whGroup&centers=' + encodeURIComponent('grp:一中心'));
    assert.equal(csOne.centers.length, 1);
    assert.equal(csOne.grandTotal.totals.inQty, 10);

    const role = await h.ok('POST', '/api/roles', { name: '仓管读写测试', perms: ['inv.view', 'inv.in', 'inv.out', 'inv.cost', 'inv.transfer'] });
    await h.ok('POST', '/api/users', { username: 'whuser_a', name: '仓管A', roleId: role.id, password: 'Password123!', readWhIds: [wA.id, wB.id], writeWhIds: [wA.id] });

    const loginRes = await h.admin('POST', '/api/login', { username: 'whuser_a', password: 'Password123!' }, null);
    assert.equal(loginRes.status, 200);
    const tok = loginRes.data.token;

    const uCs = await h.admin('GET', '/api/reports/center-summary?from=2026-12-01&to=2026-12-31&groupBy=warehouse', undefined, tok);
    assert.equal(uCs.status, 200);
    const seenIds = new Set(uCs.data.centers.map(c => c.key));
    assert.ok(seenIds.has(wA.id) && seenIds.has(wB.id));

    const todayStr = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
    const writeA = await h.admin('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wA.id, date: todayStr, items: [{ productId: p.id, qty: 2, price: 20 }] }, tok);
    assert.equal(writeA.status, 200, JSON.stringify(writeA));

    const writeB = await h.admin('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', wh: wB.id, date: todayStr, items: [{ productId: p.id, qty: 2, price: 20 }] }, tok);
    assert.equal(writeB.status, 403);
    assert.match(writeB.data.error, /无权操作(该仓库|其他门店或未授权仓库)/);

    // Also verify transfer to read-only warehouse B is blocked (403)
    const trBlocked = await h.admin('POST', '/api/transfers', { from: wA.id, to: wB.id, date: todayStr, items: [{ productId: p.id, qty: 1 }] }, tok);
    assert.equal(trBlocked.status, 403);
  } finally {
    await h.close();
  }
});

test('#235 module order: settings persistence & applyModuleOrder sorting helper', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', { moduleOrder: ['reports', 'inventory', 'sales'] });
    const data = await h.ok('GET', '/api/data');
    assert.deepEqual(data.settings.moduleOrder, ['reports', 'inventory', 'sales']);

    const ctx = vm.createContext({ prefs: {}, db: data });
    vm.runInContext(extractFunc('getEffectiveModuleOrder') + '\n' + extractFunc('applyModuleOrder'), ctx);
    const sorted = ctx.applyModuleOrder([{ id: 'sales' }, { id: 'dashboard' }, { id: 'inventory' }, { id: 'reports' }], x => x.id);
    assert.deepEqual(sorted.map(x => x.id), ['reports', 'inventory', 'sales', 'dashboard']);

    ctx.prefs.moduleOrder = ['inventory', 'sales'];
    const userSorted = ctx.applyModuleOrder([{ id: 'sales' }, { id: 'inventory' }, { id: 'reports' }], x => x.id);
    assert.deepEqual(userSorted.map(x => x.id), ['inventory', 'sales', 'reports']);
  } finally {
    await h.close();
  }
});
