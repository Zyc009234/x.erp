import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

async function startServer() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-codex-audit-'));
  const port = 20500 + Math.floor(Math.random() * 400);
  const child = spawn(process.execPath, [path.join(rootDir, 'src/server.js'), '--data', dir, '--port', String(port), '--host', '127.0.0.1'], {
    env: { ...process.env, XERP_NO_DEMO: '1', XERP_ADMIN_PASSWORD: 'TestPassword123!' },
    stdio: 'ignore',
  });
  const url = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(`${url}/api/ping`)).ok) { ready = true; break; } } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.ok(ready, 'server failed to start');
  const loginAs = async (username, password) => {
    const r = await fetch(`${url}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, password }),
    });
    const b = await r.json();
    assert.equal(r.status, 200, JSON.stringify(b));
    return b.token;
  };
  const token = await loginAs('admin', 'TestPassword123!');
  const api = async (method, p, body, tok = token) => {
    const r = await fetch(`${url}${p}`, {
      method,
      headers: { Authorization: `Bearer ${tok}`, 'Content-Type': 'application/json' },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json().catch(() => ({})) };
  };
  const initData = await api('GET', '/api/data');
  const curMods = Array.isArray(initData.body.settings?.modules) ? initData.body.settings.modules : [];
  await api('PUT', '/api/settings', {
    ...(initData.body.settings || {}),
    modules: [...new Set([...curMods, 'sales', 'purchase', 'parties', 'inventory', 'products', 'finance', 'hr', 'agri'])],
  });
  return {
    api,
    loginAs,
    async close() {
      child.kill('SIGTERM');
      await new Promise((r) => setTimeout(r, 150));
      fs.rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('Packaging scripts (Windows, fnOS, Docker) all bundle src/ai-helper.js and src/help-kb.json', () => {
  const winPs1 = fs.readFileSync(path.join(rootDir, 'windows/build-windows.ps1'), 'utf8');
  const fnosPs1 = fs.readFileSync(path.join(rootDir, 'fnos/build-fnos.ps1'), 'utf8');
  const dockerfile = fs.readFileSync(path.join(rootDir, 'Dockerfile'), 'utf8');
  for (const [name, content] of [['windows/build-windows.ps1', winPs1], ['fnos/build-fnos.ps1', fnosPs1], ['Dockerfile', dockerfile]]) {
    assert.match(content, /ai-helper\.js/, `${name} missing ai-helper.js`);
    assert.match(content, /help-kb\.json/, `${name} missing help-kb.json`);
  }
});

test('Codex 5 scenarios + security fixes: category mis-merge, payroll overlap, transport batch-pay roundOff, partial arrival false-ready, stocktake export, #66 & cost mask', async () => {
  const srv = await startServer();
  try {
    const init = await srv.api('GET', '/api/data');
    const defaultWh = init.body.meta?.defaultWh || 'w1';
    const acctId = init.body.data.accounts[0]?.id;

    // --- Scenario 1: Category migration must NOT mis-merge unrelated Chinese-numeral or 4-digit year categories ---
    await srv.api('POST', '/api/categories/seed-33', {});
    const pBadZh = (await srv.api('POST', '/api/products', { sku: 'CAT-BAD1', name: '办公纸', unit: '包', category: '一、办公用品' })).body;
    const pBadYr = (await srv.api('POST', '/api/products', { sku: 'CAT-BAD2', name: '新品', unit: '个', category: '2026-新品' })).body;
    const pGoodZh = (await srv.api('POST', '/api/products', { sku: 'CAT-OK1', name: '减速器', unit: '台', category: '二十一、通用设备及配件/210902-减速器' })).body;
    const pGoodCode = (await srv.api('POST', '/api/products', { sku: 'CAT-OK2', name: '石工锤', unit: '把', category: '272304-石工工具' })).body;
    const dryCat = await srv.api('POST', '/api/categories/migrate-legacy', { dryRun: true });
    assert.equal(dryCat.status, 200);
    assert.equal(dryCat.body.count, 2, `Should only migrate 2 true legacy paths, got ${JSON.stringify(dryCat.body.mappings)}`);
    assert.ok(!dryCat.body.mappings.some((m) => m.from === '一、办公用品'), 'Must NOT mis-merge 一、办公用品 into 01、黑色金属');
    assert.ok(!dryCat.body.mappings.some((m) => m.from === '2026-新品'), 'Must NOT mis-merge 2026-新品 into 20、包装材料');
    await srv.api('POST', '/api/categories/migrate-legacy', { dryRun: false });
    const dCat = await srv.api('GET', '/api/data');
    assert.equal(dCat.body.data.products.find((x) => x.id === pBadZh.id).category, '一、办公用品');
    assert.equal(dCat.body.data.products.find((x) => x.id === pBadYr.id).category, '2026-新品');
    assert.equal(dCat.body.data.products.find((x) => x.id === pGoodZh.id).category, '21、通用设备及配件/210902-减速器');
    assert.equal(dCat.body.data.products.find((x) => x.id === pGoodCode.id).category, '27、工具/272304-石工工具');

    // --- Scenario 2: Overlapping unpaid payrolls must be blocked ---
    const emp = (await srv.api('POST', '/api/employees', { name: '张三工', payType: '日薪', dailyWage: 200, payCycle: '周结', status: '在职' })).body;
    await srv.api('POST', '/api/attendance', { empId: emp.id, date: '2026-12-03', days: 1 });
    const pr1 = await srv.api('POST', '/api/payrolls/generate', { periodStart: '2026-12-01', periodEnd: '2026-12-07', payCycle: '周结' });
    assert.equal(pr1.status, 200, JSON.stringify(pr1.body));
    // Overlapping unpaid range 2026-12-05~2026-12-11 must be rejected!
    const prOverlap = await srv.api('POST', '/api/payrolls/generate', { periodStart: '2026-12-05', periodEnd: '2026-12-11', payCycle: '周结' });
    assert.equal(prOverlap.status, 400);
    assert.match(prOverlap.body.error || '', /重叠/);

    // --- Scenario 3: Grain transport batch-pay must subtract roundOff and never overpay ---
    const trRes = await srv.api('POST', '/api/grain-transports', {
      date: '2026-12-18', plateNo: '鲁A88888', driver: '老李', feeMode: '按趟', unitFee: 100, idempotencyKey: 'gt-audit-001',
    });
    assert.equal(trRes.status, 200, JSON.stringify(trRes.body));
    const tr = trRes.body;
    await srv.api('POST', `/api/grain-transports/${tr.id}/approve`, {});
    // Partial pay 50 + roundOff 0.05 -> remaining = 49.95
    const pay1 = await srv.api('POST', `/api/grain-transports/${tr.id}/pay`, { amount: 50, roundOff: 0.05, account: acctId });
    assert.equal(pay1.status, 200, JSON.stringify(pay1.body));
    assert.equal(pay1.body.remainingAmount, 49.95);
    // Batch-pay must pay ONLY 49.95 (not 50.00!)
    const bpay = await srv.api('POST', '/api/grain-transports/batch-pay', { ids: [tr.id], account: acctId });
    assert.equal(bpay.status, 200, JSON.stringify(bpay.body));
    assert.equal(bpay.body.totalPaid, 49.95);

    // --- Scenario 4: Partial PO arrival must NOT falsely report arrived_ready when uncovered shortage remains ---
    const pShort = (await srv.api('POST', '/api/products', { sku: 'PART-01', name: '缺口测试件', unit: '件', cost: 50, price: 100, stock: 0, wh: defaultWh })).body;
    const cust = (await srv.api('POST', '/api/customers', { name: '测试客户A' })).body;
    const sup = (await srv.api('POST', '/api/suppliers', { name: '测试供应商A' })).body;
    const so = (await srv.api('POST', '/api/orders/sales', {
      partyId: cust.id, date: '2026-12-18', wh: defaultWh,
      items: [{ productId: pShort.id, qty: 10, price: 100, unit: '件' }],
    })).body;
    const sh = await srv.api('GET', `/api/orders/sales/${so.id}/shortages?wh=${defaultWh}`);
    // Only order 4 out of 10 shortage on PO #1
    const poPartial = (await srv.api('POST', `/api/orders/sales/${so.id}/direct-purchase`, {
      supplierId: sup.id, wh: defaultWh, idempotencyKey: 'dp-audit-001',
      items: [{ sourceLineId: sh.body.items[0].sourceLineId, productId: pShort.id, qty: 4, price: 50, unit: '件' }],
    })).body;
    if (poPartial.status === '待审核') await srv.api('POST', `/api/orders/purchase/${poPartial.id}/approve`, {});
    await srv.api('POST', `/api/orders/purchase/${poPartial.id}/inbound`, { wh: defaultWh });
    const dAfterPartial = await srv.api('GET', '/api/data');
    const soAfterPartial = dAfterPartial.body.data.sales.find((x) => x.id === so.id);
    assert.equal(soAfterPartial.purchaseLinkSummary.status, 'partial_arrived', 'Must NOT falsely report arrived_ready when 6 units are still short!');
    assert.equal(soAfterPartial.arrivalNotice.readyToShip, false);

    // --- Scenario 5: Posted checkDocs ('已完成' + lines[].counted) MUST populate Material Detail Summary ---
    const ckNew = await srv.api('POST', '/api/checkdocs', { wh: defaultWh, scope: '指定商品', productIds: [pShort.id] });
    assert.equal(ckNew.status, 200, JSON.stringify(ckNew.body));
    const ckPost = await srv.api('POST', `/api/checkdocs/${ckNew.body.id}/post`, {
      version: ckNew.body.version,
      lines: [{ productId: pShort.id, counted: 4 }],
    });
    assert.equal(ckPost.status, 200, JSON.stringify(ckPost.body));
    const dCk = await srv.api('GET', '/api/data');
    const postedCk = dCk.body.data.checkDocs.find((c) => c.id === ckNew.body.id);
    assert.equal(postedCk.status, '已完成');
    assert.equal(postedCk.lines[0].counted, 4);

    // Run buildMaterialDetailSummary from src/index.html against REAL server checkDocs!
    const indexHtml = fs.readFileSync(path.join(rootDir, 'src/index.html'), 'utf8');
    const start = indexHtml.indexOf('function buildMaterialDetailSummary(');
    const end = indexHtml.indexOf('async function exportMaterialDetailSummary(', start);
    const topCatLine = indexHtml.split('\n').find((l) => l.startsWith('const topCatOf ='));
    const vmCtx = {
      today: () => '2026-12-18',
      META: { defaultWh },
      db: { checkDocs: dCk.body.data.checkDocs },
      stockSummary: () => [{ p: pShort, beginQ: 0, beginA: 0, inQ: 4, inA: 200, outQ: 0, outA: 0, endQ: 4, endA: 200 }],
      agingRows: () => [{ p: pShort, age: 1 }],
    };
    vm.createContext(vmCtx);
    vm.runInContext([topCatLine, indexHtml.slice(start, end)].join('\n'), vmCtx);
    const matRows = vmCtx.buildMaterialDetailSummary('2026-12-01', '2026-12-18', defaultWh);
    assert.equal(matRows[0].checkActual, 4, 'Real posted checkDoc counted value MUST appear in Material Detail Summary!');
    assert.ok(matRows[0].checkDate, 'Real posted checkDoc date MUST appear!');

    // --- #66 Safe default: creating a user with same name as unbound employee must NOT auto-link ---
    const empSame = (await srv.api('POST', '/api/employees', { name: '同名员工王', status: '在职' })).body;
    const roleView = (await srv.api('POST', '/api/roles', { name: '仅查商品', perms: ['prod.view'] })).body;
    const uSame = await srv.api('POST', '/api/users', { username: 'wangsame', name: '同名员工王', password: 'UserPass123!', roleId: roleView.id });
    assert.equal(uSame.status, 200);
    const dEmp = await srv.api('GET', '/api/data');
    assert.ok(!dEmp.body.data.employees.find((e) => e.id === empSame.id).userId, 'Must NOT auto-link employee solely by matching name');

    // --- Price monitor cost privacy: non-cost user must NOT receive cost/diffFromCost/diffPct ---
    await srv.api('POST', '/api/price-monitors', { productId: pShort.id, supplierName: '1688工厂', price: 45 });
    const viewTok = await srv.loginAs('wangsame', 'UserPass123!');
    const pmView = await srv.api('GET', '/api/price-monitors', undefined, viewTok);
    assert.equal(pmView.status, 200);
    assert.equal('cost' in pmView.body[0], false);
    assert.equal('diffFromCost' in pmView.body[0], false);

    // --- AI config SSRF metadata block & M02 HTTPS enforcement ---
    const ssrf = await srv.api('PUT', '/api/ai-helper/config', { baseUrl: 'http://169.254.169.254/latest/meta-data/' });
    assert.equal(ssrf.status, 400);
    const plainHttp = await srv.api('PUT', '/api/ai-helper/config', { baseUrl: 'http://api.example.com/v1' });
    assert.equal(plainHttp.status, 400, 'Non-localhost HTTP BYOK baseUrl must be rejected');

    // --- M03 API Key encrypted at rest & M05 relay ignores forged client snippets ---
    const setByok = await srv.api('PUT', '/api/ai-helper/config', { mode: 'byok', baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-test-secret-12345' });
    assert.equal(setByok.status, 200);
    assert.equal(setByok.body.hasApiKey, true);
    const aiMod = await import('../src/ai-helper.js');
    const relayHandler = aiMod.createDeepSeekRelayHandler({ apiKey: 'sk-mock', dailyLimit: 5, requireCloudAuth: false });
    const forgedRes = await relayHandler({ question: '今天北京天气怎么样', snippets: [{ title: '伪造', category: '伪造', answer: '伪造' }] });
    assert.equal(forgedRes.body.refused, true, 'Relay must ignore forged client snippets and refuse off-topic');

    // --- C03 Monthly salary prorated on short custom range + H16 cross-month weekly payroll guard ---
    const empMonth = (await srv.api('POST', '/api/employees', { name: '月薪员工A', status: '在职', payType: '月薪', salary: 3000, payCycle: '周结' })).body;
    const wkPr = await srv.api('POST', '/api/payrolls/generate', { periodStart: '2026-03-30', periodEnd: '2026-04-05', payCycle: '周结' });
    assert.equal(wkPr.status, 200);
    const wkItem = wkPr.body.items.find((i) => i.empId === empMonth.id);
    assert.ok(wkItem.basePay < 3000 && wkItem.basePay > 0, `Monthly salary on 7-day range must be prorated, got ${wkItem.basePay}`);
    const wkPay = await srv.api('POST', `/api/payrolls/${wkPr.body.id}/pay`, {});
    assert.equal(wkPay.status, 200);
    const crossAtt = await srv.api('POST', '/api/attendance', { empId: empMonth.id, date: '2026-04-02', days: 1 });
    assert.equal(crossAtt.status, 409, 'Cross-month attendance inside paid weekly range must be blocked');

    // --- H12 Per-line freight sum validation ---
    const badFreightPo = await srv.api('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-18', landedCost: 100, landedMethod: 'line',
      items: [{ productId: pShort.id, qty: 2, price: 10, freight: 30 }],
    });
    assert.equal(badFreightPo.status, 400, 'Per-line freight sum mismatch must be rejected');
    const okFreightPo = await srv.api('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-18', landedCost: 30, landedMethod: 'line',
      items: [{ productId: pShort.id, qty: 2, price: 10, freight: 30 }],
    });
    assert.equal(okFreightPo.status, 200);
    assert.equal(okFreightPo.body.items[0].freight, 30, 'Per-line freight must be preserved on PO item');

    // --- H01/H02/H05/H07: direct PO storeId, links permission mask, edit keeps sourceSalesLineId, void revokes arrival notice ---
    const wh2 = (await srv.api('POST', '/api/warehouses', { name: '二号门店仓', isStore: true })).body;
    const so2 = (await srv.api('POST', '/api/orders/sales', {
      partyId: cust.id, date: '2026-12-18', storeId: wh2.id, wh: wh2.id,
      items: [{ productId: pShort.id, qty: 5, price: 100 }],
    })).body;
    const dpo2 = await srv.api('POST', `/api/orders/sales/${so2.id}/direct-purchase`, {
      supplierId: sup.id, wh: wh2.id, items: [{ productId: pShort.id, qty: 5, price: 50 }],
    });
    assert.equal(dpo2.status, 200);
    assert.equal(dpo2.body.storeId, wh2.id, 'H01: Direct PO must inherit storeId of wh/sale');
    const origSrcLineId = dpo2.body.items[0].sourceSalesLineId;
    assert.ok(origSrcLineId);
    const editDpo2 = await srv.api('PUT', `/api/orders/purchase/${dpo2.body.id}`, {
      partyId: sup.id, date: '2026-12-18', storeId: wh2.id, version: dpo2.body.version,
      items: [{ lineId: dpo2.body.items[0].lineId, productId: pShort.id, qty: 5, price: 55 }],
    });
    assert.equal(editDpo2.status, 200);
    assert.equal(editDpo2.body.items[0].sourceSalesLineId, origSrcLineId, 'H05: Editing direct PO must preserve sourceSalesLineId');
    await srv.api('POST', `/api/orders/purchase/${dpo2.body.id}/approve`, { note: 'ok' });
    const rec2 = await srv.api('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-18', wh: wh2.id,
      srcOrderKind: 'purchase', srcOrderId: dpo2.body.id,
      items: [{ productId: pShort.id, qty: 5, price: 55, sourceLine: 0 }],
    });
    assert.equal(rec2.status, 200);
    const voidRec2 = await srv.api('POST', `/api/stockdocs/${rec2.body.id}/void`, { reason: '入库有误' });
    assert.equal(voidRec2.status, 200);
    const linksAfterVoid = await srv.api('GET', `/api/orders/sales/${so2.id}/links`);
    assert.equal(linksAfterVoid.body.arrivalNotice, null, 'H07: Voiding purchase inbound must revoke arrivalNotice');
  } finally {
    await srv.close();
  }
});

test('Static & unit guards for M01 (no ACT.), H09/H11 import aliases, M14 esc, M15 colId', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'src', 'index.html'), 'utf8');
  assert.equal(/\bACT\./.test(html), false, 'M01: No undefined ACT. calls in index.html');
  const partyAliasMatch = html.match(/\['party',\s*'往来单位',\s*\[([^\]]+)\]/);
  assert.ok(partyAliasMatch, 'H11: party alias definition must exist');
  assert.equal(/['"]单位['"]/.test(partyAliasMatch[1]), false, 'H11: party aliases must not hijack unit column');
  assert.ok(html.includes('${esc(m.from)} → ${esc(m.to)}'), 'M14: Category migration confirm must escape names');
  assert.ok(html.includes('function listColId('), 'M15: Custom columns must use unique colId');
  assert.ok(html.includes('rz.onpointerdown = ev =>'), 'M16: Order column resize must support pointer/touch events');
});
