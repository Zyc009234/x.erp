import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { start } from './helpers/open-api.mjs';

const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
const todayStr = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });

test('Dot P1-1..P1-7, P2-1..P2-4, and Ruixing PM #1-#3 comprehensive verification', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['dashboard', 'inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'],
      docApprove: { in: false, out: false },
      orderApprove: { purchase: false, sales: false },
      purchaseRequestFlow: [],
    });

    const whMain = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
    const whA = (await h.ok('POST', '/api/warehouses', { name: '维护中心01', code: 'WH-A' })).id;
    const whB = (await h.ok('POST', '/api/warehouses', { name: '配煤二中心', code: 'WH-B' })).id;
    const whC = (await h.ok('POST', '/api/warehouses', { name: '外部总仓C', code: 'WH-C' })).id;
    const duA = await h.ok('POST', '/api/demand-units', { name: 'A维护单位', storeId: whA });
    const duB = await h.ok('POST', '/api/demand-units', { name: 'B配煤单位', storeId: whB });
    const sup = await h.ok('POST', '/api/suppliers', { name: '供应商甲' });
    const cust = await h.ok('POST', '/api/customers', { name: '客户甲' });
    const p1 = await h.ok('POST', '/api/products', { sku: 'DOT-01', name: '轴承', unit: '个', cost: 10, price: 30, supplierPrice: 10 });
    const p2 = await h.ok('POST', '/api/products', { sku: 'DOT-02', name: '钢丝绳', unit: '米', cost: 20, price: 50, supplierPrice: 20 });

    // Roles & Users
    const invRole = await h.ok('POST', '/api/roles', { name: '分仓员', perms: ['inv.view', 'inv.in', 'inv.out', 'prod.view', 'prod.edit', 'reports'] });
    const apprRole = await h.ok('POST', '/api/roles', { name: '无仓采购员', perms: ['purchase', 'purchase.request', 'purchase.request.approve', 'inv.view', 'inv.in'] });
    const uA = await h.ok('POST', '/api/users', { username: 'user_a', name: '甲仓员', roleId: invRole.id, password: 'Password123!' });
    const uB = await h.ok('POST', '/api/users', { username: 'user_b', name: '乙仓员', roleId: invRole.id, password: 'Password123!' });
    const uAB = await h.ok('POST', '/api/users', { username: 'user_ab', name: '双仓员', roleId: invRole.id, password: 'Password123!' });
    const uOverride = await h.ok('POST', '/api/users', { username: 'user_all', name: '全仓覆盖员', roleId: invRole.id, password: 'Password123!' });
    const uNone = await h.ok('POST', '/api/users', { username: 'user_none', name: '无仓员', roleId: invRole.id, password: 'Password123!' });
    const uCC = await h.ok('POST', '/api/users', { username: 'user_cc', name: '抄送仓员', roleId: invRole.id, password: 'Password123!' });
    const uAppr = await h.ok('POST', '/api/users', { username: 'user_appr', name: '审批员', roleId: apprRole.id, password: 'Password123!' });

    // === Dot P2-1: Role has selected [whA], user explicitly overrides with mode:'all' (empty defaultWh) ===
    const savedScopes = await h.ok('PUT', '/api/settings/wh-scopes', {
      roles: { [invRole.id]: { mode: 'selected', whIds: [whA], defaultWh: whA } },
      users: {
        [uA.id]: { mode: 'selected', whIds: [whA], defaultWh: whA },
        [uB.id]: { mode: 'selected', whIds: [whB], defaultWh: whB },
        [uAB.id]: { mode: 'selected', whIds: [whA, whB], defaultWh: whA },
        [uOverride.id]: { mode: 'all', whIds: [], defaultWh: '' },
        [uNone.id]: { mode: 'none', whIds: [], defaultWh: '' },
        [uCC.id]: { mode: 'selected', whIds: [whA], defaultWh: whA },
      },
    });
    assert.equal(savedScopes.users[uOverride.id]?.mode, 'all', 'bare user-level mode:all must be persisted');

    const login = async u => (await h.ok('POST', '/api/login', { username: u, password: 'Password123!' }, null)).token;
    const tokA = await login('user_a');
    const tokB = await login('user_b');
    const tokAB = await login('user_ab');
    const tokAll = await login('user_all');
    const tokNone = await login('user_none');
    const tokCC = await login('user_cc');
    const tokAppr = await login('user_appr');

    // Verify P2-1 user override actually grants all warehouses
    const allData = await h.ok('GET', '/api/data', undefined, tokAll);
    assert.ok(allData.data.warehouses.some(w => w.id === whC), 'user mode:all must override role selected');

    // === Ruixing PM #1: Single-wh user (non-main warehouse whB) creates inbound doc without specifying wh ===
    const inB = await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '期初入库', date: todayStr, items: [{ productId: p1.id, qty: 10, price: 10 }]
    }, tokB);
    assert.equal(inB.wh, whB, 'inbound doc with omitted wh must default to user bound warehouse whB');

    // Attempting unauthorized warehouse returns actionable 403 naming both wh & settings path
    const badIn = await h.admin('POST', '/api/stockdocs', {
      dir: 'in', type: '期初入库', date: todayStr, wh: whA, items: [{ productId: p1.id, qty: 1, price: 10 }]
    }, tokB);
    assert.equal(badIn.status, 403);
    assert.ok(!badIn.data.error.includes('维护中心01'), '403 must not leak unauthorized warehouse name');
    assert.match(badIn.data.error, /配煤二中心/);
    assert.match(badIn.data.error, /多仓库数据权限/);

    // === Ruixing PM #2: Non-admin user importing Excel targeting their own warehouse (配煤二中心) succeeds! ===
    const impB = await h.ok('POST', '/api/products/import', {
      rows: [{ sku: 'IMP-B01', name: '配煤专用件', unit: '个', stock: 5, cost: 8, wh: '配煤二中心' }],
    }, tokB);
    assert.equal(impB.created, 1);
    const impBBlankWh = await h.ok('POST', '/api/products/import', {
      rows: [{ sku: 'IMP-B02', name: '默认落仓件', unit: '个', stock: 3, cost: 5 }],
    }, tokB);
    assert.equal(impBBlankWh.created, 1);
    const impBCheck = await h.ok('GET', '/api/data', undefined, tokB);
    const b02 = impBCheck.data.products.find(x => x.sku === 'IMP-B02');
    assert.equal(b02.wh[whB], 3, 'blank Excel wh must default to user defaultWh (whB), NOT wh_main');

    // Non-admin targeting unauthorized whA -> actionable 403
    const impBad = await h.admin('POST', '/api/products/import', {
      rows: [{ sku: 'IMP-A01', name: '越权件', unit: '个', stock: 1, wh: '维护中心01' }],
    }, tokB);
    assert.equal(impBad.status, 403);
    assert.ok(!impBad.data.error.includes('维护中心01'), '403 must not leak unauthorized warehouse name');
    assert.match(impBad.data.error, /配煤二中心/);
    assert.match(impBad.data.error, /多仓库数据权限/);

    // No-warehouse user gets clear error when stock > 0 and no wh
    const impNone = await h.admin('POST', '/api/products/import', {
      rows: [{ sku: 'IMP-N01', name: '无仓件', unit: '个', stock: 1 }],
    }, tokNone);
    assert.equal(impNone.status, 403);
    assert.match(impNone.data.error, /多仓库数据权限/);

    // === Dot P1-1: CC/Approver purchase copy, order detail/copy, todos, and PR scope isolation ===
    const poC = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: todayStr, storeId: whC, cc: ['user_cc'],
      items: [{ productId: p1.id, qty: 4, price: 10 }]
    });
    const ccData = await h.ok('GET', '/api/data', undefined, tokCC);
    assert.equal(ccData.data.purchases.some(o => o.id === poC.id), false, 'unauthorized CC purchase copy must NOT leak');
    const badGetPo = await h.admin('GET', `/api/orders/purchase/${poC.id}`, undefined, tokCC);
    assert.equal(badGetPo.status, 403);
    const badCopyPo = await h.admin('GET', `/api/orders/purchase/${poC.id}/copy`, undefined, tokCC);
    assert.equal(badCopyPo.status, 403);
    const badHist = await h.admin('GET', `/api/order-price-history?kind=purchase&partyId=${sup.id}&productId=${p1.id}`, undefined, tokCC);
    assert.equal(badHist.status, 403);
    const admHist = await h.ok('GET', `/api/order-price-history?kind=purchase&partyId=${sup.id}&productId=${p1.id}`);
    assert.equal(admHist.length || 0, 1); // admin sees whC PO
    // Scoped purchaser (only whA) must NOT see whC PO in price history
    const purRoleA = await h.ok('POST', '/api/roles', { name: 'A仓采购', perms: ['purchase', 'inv.cost'] });
    const uPurA = await h.ok('POST', '/api/users', { username: 'pur_a', name: 'A采购', roleId: purRoleA.id, password: 'Password123!' });
    await h.ok('PUT', '/api/settings/wh-scopes', {
      roles: { [invRole.id]: { mode: 'selected', whIds: [whA], defaultWh: whA } },
      users: {
        [uA.id]: { mode: 'selected', whIds: [whA], defaultWh: whA },
        [uB.id]: { mode: 'selected', whIds: [whB], defaultWh: whB },
        [uAB.id]: { mode: 'selected', whIds: [whA, whB], defaultWh: whA },
        [uOverride.id]: { mode: 'all', whIds: [], defaultWh: '' },
        [uNone.id]: { mode: 'none', whIds: [], defaultWh: '' },
        [uCC.id]: { mode: 'selected', whIds: [whA], defaultWh: whA },
        [uPurA.id]: { mode: 'selected', whIds: [whA], defaultWh: whA },
      },
    });
    const tokPurA = await login('pur_a');
    const histPurA = await h.ok('GET', `/api/order-price-history?kind=purchase&partyId=${sup.id}&productId=${p1.id}`, undefined, tokPurA);
    assert.equal(histPurA.length, 0, 'scoped whA purchaser must not see whC PO price history');

    // Todo scoping
    const todoA = await h.ok('POST', '/api/todos', { title: 'A仓专属待办', scope: 'team' }, tokA);
    assert.equal(todoA.storeId, whA);
    const dataB = await h.ok('GET', '/api/data', undefined, tokB);
    assert.equal(dataB.data.todos.some(t => t.id === todoA.id), false, 'whB user must not see whA team todo');
    const putTodoBad = await h.admin('PUT', `/api/todos/${todoA.id}`, { done: true }, tokB);
    assert.equal(putTodoBad.status, 403);
    const delTodoBad = await h.admin('DELETE', `/api/todos/${todoA.id}`, undefined, tokB);
    assert.equal(delTodoBad.status, 403);

    // === Dot P1-6: Cross-boundary transfer must NOT cancel inside authorized subset ===
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', date: todayStr, wh: whC, items: [{ productId: p1.id, qty: 20, price: 10 }] });
    await h.ok('POST', '/api/transfers', { from: whC, to: whA, date: todayStr, items: [{ productId: p1.id, qty: 6 }] });
    await h.ok('POST', '/api/transfers', { from: whA, to: whB, date: todayStr, items: [{ productId: p1.id, qty: 2 }] });

    const msAB = await h.ok('GET', `/api/reports/material-summary?from=${todayStr}&to=${todayStr}`, undefined, tokAB);
    const rowP1AB = msAB.rows.find(r => r.productId === p1.id);
    // In {whA, whB}: C->A (+6) is cross-boundary -> MUST count in inQ; A->B (2) is internal -> MUST cancel!
    // Plus B's initial opening 10 (openQ goes to beginQ). So inQ === 6, outQ === 0, endQ === 16!
    assert.equal(rowP1AB.inQ, 6, 'cross-boundary transfer C->A must count as inbound in {whA,whB}, internal A->B must cancel');
    assert.equal(rowP1AB.outQ, 0, 'internal transfer A->B must cancel in {whA,whB}');
    assert.equal(rowP1AB.endQ, 16);

    // === Dot P1-5 & P1-7 & P2-2 & P2-4: Inventory Overview parity, demandUnit doc filtering, mixed unit subtotals, completion method ===
    const prA = await h.ok('POST', '/api/purchase-requests', {
      purpose: 'A单位计划', demandUnitId: duA.id, date: todayStr, planMonth: todayStr.slice(0, 7),
      items: [{ productId: p1.id, qty: 10, unit: '个', estimatedPrice: 10 }],
      idempotencyKey: 'pr-dot-a1-0001',
    });
    const subA = await h.ok('POST', `/api/purchase-requests/${prA.id}/actions/submit`, { version: prA.version, steps: [{ mode: 'all', approvers: ['user_appr'] }], idempotencyKey: 'sub-dot-a1-0001' });
    const appA = await h.ok('POST', `/api/purchase-requests/${prA.id}/actions/approve`, { version: subA.version, idempotencyKey: 'app-dot-a1-0001' }, tokAppr);
    const poA = await h.ok('POST', '/api/purchase-requests/convert', {
      confirmMode: true, supplierId: sup.id, wh: whA, idempotencyKey: 'conv-dot-a1-0001',
      sources: [{ requestId: appA.id, lineId: appA.items[0].lineId, version: appA.version, qty: 10, supplierId: sup.id, wh: whA, price: 10 }]
    });
    await h.ok('POST', `/api/orders/purchase/${poA.id}/receive`, {
      wh: whA, date: todayStr, items: [{ productId: p1.id, qty: 5, unit: '个' }], idempotencyKey: 'rcv-dot-a1-0001'
    });
    // Also add p2 (unit 米) in whB to test mixed-unit subtotal
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', date: todayStr, wh: whB, items: [{ productId: p2.id, qty: 8, price: 20 }] });
    // Separate PR & receipt for duB
    const prB = await h.ok('POST', '/api/purchase-requests', {
      purpose: 'B单位计划', demandUnitId: duB.id, date: todayStr, planMonth: todayStr.slice(0, 7),
      items: [{ productId: p2.id, qty: 4, unit: '米' }], // NO estimatedPrice -> line_average!
      idempotencyKey: 'pr-dot-b1-0001',
    });
    const subB = await h.ok('POST', `/api/purchase-requests/${prB.id}/actions/submit`, { version: prB.version, steps: [{ mode: 'all', approvers: ['user_appr'] }], idempotencyKey: 'sub-dot-b1-0001' });
    const appB = await h.ok('POST', `/api/purchase-requests/${prB.id}/actions/approve`, { version: subB.version, idempotencyKey: 'app-dot-b1-0001' }, tokAppr);
    const poB = await h.ok('POST', '/api/purchase-requests/convert', {
      confirmMode: true, supplierId: sup.id, wh: whB, idempotencyKey: 'conv-dot-b1-0001',
      sources: [{ requestId: appB.id, lineId: appB.items[0].lineId, version: appB.version, qty: 4, supplierId: sup.id, wh: whB, price: 20 }]
    });
    await h.ok('POST', `/api/orders/purchase/${poB.id}/receive`, {
      wh: whB, date: todayStr, items: [{ productId: p2.id, qty: 4, unit: '米' }], idempotencyKey: 'rcv-dot-b1-0001'
    });

    // Multi-warehouse selection parity (whA,whB): KPI endingValue == byWarehouse sum == byMonth endingValue == byTopCategory sum
    const ovAB = await h.ok('GET', `/api/reports/inventory-overview?from=${todayStr}&to=${todayStr}&warehouseIds=${whA},${whB}`);
    const whSumVal = ovAB.byWarehouse.reduce((s, w) => s + (+w.endValue || 0), 0);
    const catSumVal = ovAB.byTopCategory.reduce((s, c) => s + (+c.endA || 0), 0);
    assert.equal(ovAB.kpis.endingStock.endingValue, whSumVal, 'KPI endValue must match byWarehouse sum');
    assert.equal(ovAB.kpis.endingStock.endingValue, catSumVal, 'KPI endValue must match byTopCategory sum');
    assert.equal(ovAB.byMonth[ovAB.byMonth.length - 1].endValue, ovAB.kpis.endingStock.endingValue, 'byMonth endValue must match KPI endValue');
    // Dot P2-2: mixed-unit category subtotal provides unit-split text
    assert.ok(ovAB.byTopCategory.length > 0);
    const uncat = ovAB.byTopCategory.find(c => c.topCat === '未分类');
    assert.ok(uncat && uncat.mixedUnits && uncat.endQtyText.includes('个') && uncat.endQtyText.includes('米'), `expected mixed unit text, got ${uncat?.endQtyText}`);
    // Dot P2-4: completionMethod explicit
    assert.equal(ovAB.kpis.rates.completionMethod, 'line_average');
    assert.match(ovAB.kpis.rates.completionMethodLabel, /均权/);

    // Dot P1-7: filtering by demandUnitId filters actual purchase receipts too!
    const ovDuA = await h.ok('GET', `/api/reports/inventory-overview?from=${todayStr}&to=${todayStr}&demandUnitId=${duA.id}`);
    assert.equal(ovDuA.kpis.purchaseReceipt.docCount, 1, 'demandUnitId=duA should only include duA receipt doc');
    assert.equal(ovDuA.kpis.rates.completionMethod, 'amount_weighted');
    assert.match(ovDuA.kpis.rates.completionMethodLabel, /金额加权/);

    // === Dot P1-3, P1-4 & Ruixing PM #3: Category protection + unique code+name leaf mapping ===
    await h.ok('PUT', '/api/categories', {
      list: ['工具', '设备/工具', '尺寸>50mm', '尺寸/50mm', '13、管件', '13、管件/132902-弯头', '14、泵类/141108-齿轮泵'],
    });
    const pLeg1 = await h.ok('POST', '/api/products', { sku: 'CAT-01', name: '特殊量规', unit: '个', category: '尺寸>50mm' });
    const pLeg2 = await h.ok('POST', '/api/products', { sku: 'CAT-02', name: '独立工具', unit: '个', category: '工具' });
    const pOrphan = await h.ok('POST', '/api/products', { sku: 'CAT-03', name: '历史弯头', unit: '个', category: '132902 弯头' });
    assert.equal(pLeg1.category, '尺寸>50mm');
    assert.equal(pLeg2.category, '工具');

    // P1-3: importing 尺寸>50mm matches itself (NOT 尺寸/50mm)!
    const catImp = await h.ok('POST', '/api/products/import/preview', {
      rows: [{ sku: 'CAT-04', name: '量规2', unit: '个', category: '尺寸>50mm' }],
      strictCategoryMatch: true,
    });
    assert.equal(catImp.rows[0].matchedCategory, '尺寸>50mm', 'explicit registered 尺寸>50mm must NOT be hijacked to 尺寸/50mm');
    assert.equal(catImp.rows[0].catStatus, 'exact');

    // P1-4: rematch-products must NOT mark registered top-level '工具' or '尺寸>50mm' as auto-rematch orphans!
    const rmPre = await h.ok('POST', '/api/categories/rematch-products', { dryRun: true });
    assert.equal(rmPre.groups.some(g => g.rawCategory === '工具'), false, 'registered top-level 工具 must not be treated as orphan');
    assert.equal(rmPre.groups.some(g => g.rawCategory === '尺寸>50mm'), false, 'registered 尺寸>50mm must not be treated as orphan');
    const elbowGrp = rmPre.groups.find(g => g.rawCategory === '132902 弯头');
    assert.ok(elbowGrp && elbowGrp.canAutoApply && elbowGrp.suggestedPath === '13、管件/132902-弯头', 'code+name orphan should suggest unique 2-level path');

    // Ruixing PM #3: frontend resolveCategory maps exact leaf '132902-弯头' into '13、管件/132902-弯头' while preserving '尺寸>50mm', '工具', and non-exact '132902 弯头'
    const c1 = html.indexOf('function normalizeSlashCat(');
    const c2 = html.indexOf('function openCategoryTreePicker(');
    const catCode = html.slice(c1, c2);
    const pExactLeaf = await h.ok('POST', '/api/products', { sku: 'CAT-05', name: '精确弯头', unit: '个', category: '132902-弯头' });
    const sandbox = {
      db: {
        settings: { categories: ['工具', '设备/工具', '尺寸>50mm', '尺寸/50mm', '13、管件/132902-弯头', '14、泵类/141108-齿轮泵'] },
        products: [pExactLeaf, pLeg1, pLeg2],
      },
      catBase: () => ['工具', '设备/工具', '尺寸>50mm', '尺寸/50mm', '13、管件/132902-弯头', '14、泵类/141108-齿轮泵'],
      catPaths: arr => [...new Set(arr)],
    };
    vm.runInNewContext(catCode + '; this.resolveCategory = resolveCategory; this.cats = cats;', sandbox);
    assert.equal(sandbox.resolveCategory('尺寸>50mm').path, '尺寸>50mm');
    assert.equal(sandbox.resolveCategory('工具').path, '工具');
    assert.equal(sandbox.resolveCategory('132902 弯头').path, '132902 弯头');
    assert.equal(sandbox.resolveCategory('132902-弯头').path, '13、管件/132902-弯头');
    assert.equal(sandbox.cats().includes('132902-弯头'), false, 'cats() must not hang standalone exact leaf 132902-弯头');
    assert.equal(sandbox.cats().includes('13、管件/132902-弯头'), true);

    // === Dot P1-2: Slim workspace masks historical outbound sale/usale even for admin ===
    const so = await h.ok('POST', '/api/orders/sales', { partyId: cust.id, date: todayStr, storeId: whA, items: [{ productId: p1.id, qty: 1, price: 99 }] });
    const outDoc = await h.ok('POST', '/api/stockdocs', { dir: 'out', type: '销售出库', date: todayStr, wh: whA, srcOrderId: so.id, srcOrderKind: 'sales', items: [{ productId: p1.id, qty: 1, sale: 99 }] });
    assert.equal(outDoc.items[0].sale, 99);
    // Activate slim inventory_lite workspace via real Ed25519 mock redeem endpoint
    const crypto = await import('node:crypto');
    const http = await import('node:http');
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519', {
      publicKeyEncoding: { type: 'spki', format: 'pem' },
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });
    const mockSrv = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', c => chunks.push(c));
      req.on('end', () => {
        const b = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        const payload = JSON.stringify({ installId: String(b.installId || '').toLowerCase(), feature: 'mod_inventory_lite', code: b.code, issuedAt: new Date().toISOString() });
        const sig = crypto.sign(null, Buffer.from(payload, 'utf8'), privateKey).toString('base64');
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, feature: 'mod_inventory_lite', payload, sig }));
      });
    });
    await new Promise(r => mockSrv.listen(0, '127.0.0.1', r));
    const redeemUrl = `http://127.0.0.1:${mockSrv.address().port}/redeem`;
    const h2 = await start('server', { dir: h.dir, env: { XERP_FEATURE_PUBKEY: publicKey, XERP_REDEEM_URL: redeemUrl } });
    try {
      const red = await h2.ok('POST', '/api/settings/redeem', { code: 'XP-TEST-LITE-0001' });
      assert.equal(red.ok, true);
      const d2 = await h2.ok('GET', '/api/data');
      const maskedOut = d2.data.stockDocs.find(x => x.id === outDoc.id);
      assert.ok(maskedOut, 'historical outbound stockDoc remains visible');
      assert.equal(maskedOut.items[0].sale, undefined, 'slim workspace must strip historical outbound sale price even for admin');
      assert.equal(maskedOut.items[0].usale, undefined);
      assert.equal(d2.data.sales.length, 0, 'slim workspace hides sales collection');
    } finally {
      await h2.close(false);
      await new Promise(r => mockSrv.close(r));
    }
  } finally {
    await h.close();
  }
});
