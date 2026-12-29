import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { start } from './helpers/open-api.mjs';

const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');

test('arrival rate Bug A (wh filter), Bug B (unassigned PR isolation & list/board consistency), Item 3 (3 columns), Item 4 (dual-wh convert guard)', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['dashboard', 'inventory', 'products', 'sales', 'purchase', 'parties', 'finance', 'reports'],
      docApprove: { in: false, out: false },
      orderApprove: { purchase: false, sales: false },
      purchaseRequestFlow: [],
    });
    const whMain = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
    const whA = (await h.ok('POST', '/api/warehouses', { name: '一仓A' })).id;
    const whB = (await h.ok('POST', '/api/warehouses', { name: '二仓B' })).id;
    const duA = await h.ok('POST', '/api/demand-units', { name: 'A区维护', storeId: whA });
    const duB = await h.ok('POST', '/api/demand-units', { name: 'B区电仪', storeId: whB });
    const sup = await h.ok('POST', '/api/suppliers', { name: '默认供应商' });
    const p1 = await h.ok('POST', '/api/products', { sku: 'AR-01', name: '螺栓', unit: '个', cost: 10, price: 20, supplierPrice: 10 });
    const p2 = await h.ok('POST', '/api/products', { sku: 'AR-02', name: '螺母', unit: '个', cost: 5, price: 10, supplierPrice: 5 });
    const p3 = await h.ok('POST', '/api/products', { sku: 'AR-03', name: '垫片', unit: '个', cost: 2, price: 4, supplierPrice: 2 });

    // Create second approver to satisfy independent PR approval
    const apprRole = await h.ok('POST', '/api/roles', { name: '审批员', perms: ['purchase.request.approve', 'purchase.request'] });
    await h.ok('POST', '/api/users', { username: 'approver1', name: '审批甲', roleId: apprRole.id, password: 'Password123!' });
    const apprTok = (await h.ok('POST', '/api/login', { username: 'approver1', password: 'Password123!' }, null)).token;

    const createAndApprove = async payload => {
      const pr = await h.ok('POST', '/api/purchase-requests', { ...payload, date: '2026-12-01', idempotencyKey: 'pr-' + Math.random().toString(36).slice(2) });
      const sub = await h.ok('POST', `/api/purchase-requests/${pr.id}/actions/submit`, { version: pr.version, steps: [{ mode: 'all', approvers: ['approver1'] }], idempotencyKey: 'sub-' + Math.random().toString(36).slice(2) });
      const app = await h.ok('POST', `/api/purchase-requests/${pr.id}/actions/approve`, { version: sub.version, idempotencyKey: 'app-' + Math.random().toString(36).slice(2) }, apprTok);
      return app;
    };

    // PR-A in Wh A (10 pcs) -> convert to Wh A -> receive 10 pcs (100% arrival)
    const prA = await createAndApprove({ purpose: 'A仓需求', demandUnitId: duA.id, items: [{ productId: p1.id, qty: 10, unit: '个', estimatedPrice: 10 }] });
    // PR-B1 in Wh B (10 pcs) -> convert to Wh B -> receive 5 pcs (50% arrival)
    const prB1 = await createAndApprove({ purpose: 'B仓部分到货', demandUnitId: duB.id, items: [{ productId: p2.id, qty: 10, unit: '个', estimatedPrice: 5 }] });
    // PR-B2 in Wh B (4 pcs) -> unconverted (— 未转采购)
    const prB2 = await createAndApprove({ purpose: 'B仓未转采购', demandUnitId: duB.id, items: [{ productId: p3.id, qty: 4, unit: '个', estimatedPrice: 2 }] });
    // Unassigned admin PR (no demandUnitId, no storeId/wh) -> must NOT leak to scoped users or pollute denominator to 0%
    const prUnassigned = await createAndApprove({ purpose: '未归属总单', items: [{ productId: p1.id, qty: 100, unit: '个', estimatedPrice: 10 }] });
    assert.ok(!prUnassigned.storeId && !prUnassigned.wh && !prUnassigned.demandUnitId);

    // Dual-warehouse buyer (whA + whB)
    const dualRole = await h.ok('POST', '/api/roles', { name: '双仓采购', perms: ['inv.view', 'inv.in', 'purchase', 'purchase.request'] });
    const dualUser = await h.ok('POST', '/api/users', { username: 'buyer_ab', name: '双仓员', roleId: dualRole.id, password: 'Password123!' });
    // Single-warehouse user (whB only)
    const singleUser = await h.ok('POST', '/api/users', { username: 'user_b', name: 'B仓员', roleId: dualRole.id, password: 'Password123!' });
    // Single-warehouse user bound to whMain (DEFAULT_WH) — must STILL NOT see unassigned PR!
    const mainUser = await h.ok('POST', '/api/users', { username: 'user_main', name: '主仓员', roleId: dualRole.id, password: 'Password123!' });
    await h.ok('PUT', '/api/settings/store-scopes', {
      roles: {},
      users: {
        [dualUser.id]: [whA, whB],
        [singleUser.id]: [whB],
        [mainUser.id]: [whMain],
      }
    });
    const dualTok = (await h.ok('POST', '/api/login', { username: 'buyer_ab', password: 'Password123!' }, null)).token;
    const tokB = (await h.ok('POST', '/api/login', { username: 'user_b', password: 'Password123!' }, null)).token;
    const tokMain = (await h.ok('POST', '/api/login', { username: 'user_main', password: 'Password123!' }, null)).token;

    // === Item 4: Dual-warehouse convert wrong-warehouse guard ===
    const badConv = await h.admin('POST', '/api/purchase-requests/convert', {
      confirmMode: true,
      supplierId: sup.id,
      wh: whB,
      idempotencyKey: 'bad-conv-1',
      sources: [{ requestId: prA.id, lineId: prA.items[0].lineId, version: prA.version, qty: 10, supplierId: sup.id, wh: whB, price: 10 }]
    }, dualTok);
    assert.equal(badConv.status, 400);
    assert.match(badConv.data.error, /一仓A/);
    assert.match(badConv.data.error, /二仓B/);

    // Convert PR-A with explicit matching whA -> succeeds and carries demandWh=whA
    const poA = await h.ok('POST', '/api/purchase-requests/convert', {
      confirmMode: true,
      supplierId: sup.id,
      wh: whA,
      idempotencyKey: 'good-conv-a',
      sources: [{ requestId: prA.id, lineId: prA.items[0].lineId, version: prA.version, qty: 10, supplierId: sup.id, wh: whA, price: 10 }]
    }, dualTok);
    assert.equal(poA.storeId, whA);
    assert.equal(poA.demandWh, whA);

    // Receive PO-A full qty (10) into Wh A -> succeeds (no cross-store error!)
    const todayStr = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });
    const rcvA = await h.ok('POST', `/api/orders/purchase/${poA.id}/receive`, {
      wh: whA, date: todayStr, items: [{ productId: p1.id, qty: 10, unit: '个' }], idempotencyKey: 'rcv-a-0001'
    }, dualTok);
    assert.ok(rcvA.doc?.id || rcvA.id);

    // Convert PR-B1 with omitted wh -> auto-uses Wh B and receives 5 pcs (50%)
    const poB = await h.ok('POST', '/api/purchase-requests/convert', {
      confirmMode: true,
      supplierId: sup.id,
      idempotencyKey: 'good-conv-b',
      sources: [{ requestId: prB1.id, lineId: prB1.items[0].lineId, version: prB1.version, qty: 10, supplierId: sup.id, price: 5 }]
    }, dualTok);
    assert.equal(poB.storeId, whB);
    assert.equal(poB.demandWh, whB);
    await h.ok('POST', `/api/orders/purchase/${poB.id}/receive`, {
      wh: whB, date: todayStr, items: [{ productId: p2.id, qty: 5, unit: '个' }], idempotencyKey: 'rcv-b-0001'
    }, dualTok);

    // === Bug A: Admin switching whA / whB returns per-warehouse arrival rate (NOT full-warehouse!) ===
    const admAll = await h.ok('GET', '/api/reports/purchase-plan-board?year=2026&month=2026-12');
    assert.equal(admAll.kpis.totalLines, 4);

    const admA = await h.ok('GET', `/api/reports/purchase-plan-board?year=2026&month=2026-12&wh=${whA}`);
    assert.equal(admA.kpis.totalLines, 1);
    assert.equal(admA.kpis.poArrivalRate, 1);
    assert.equal(admA.lines[0].requestNo, prA.no);
    assert.equal(admA.byQuarter[0].poArrivalRate, 1);
    assert.equal(admA.byDemandUnit[0].poArrivalRate, 1);

    const admB = await h.ok('GET', `/api/reports/purchase-plan-board?year=2026&month=2026-12&wh=${whB}`);
    assert.equal(admB.kpis.totalLines, 2);
    assert.equal(admB.kpis.poArrivalRate, 0.5);
    assert.equal(admB.byQuarter[0].poArrivalRate, 0.5);
    assert.equal(admB.byDemandUnit[0].poArrivalRate, 0.5);
    const unconvertedLine = admB.lines.find(l => l.requestNo === prB2.no);
    assert.equal(unconvertedLine.poArrivalApplicable, false);
    assert.equal(unconvertedLine.poArrivalRate, null);

    // Dual-warehouse buyer switching whA vs whB also gets exact isolated arrival rates
    const dualA = await h.ok('GET', `/api/reports/purchase-plan-board?year=2026&month=2026-12&wh=${whA}`, undefined, dualTok);
    assert.equal(dualA.kpis.totalLines, 1);
    assert.equal(dualA.kpis.poArrivalRate, 1);

    // === Bug B: Scoped user PR list & board scope strictly match; unassigned PR never leaks ===
    const listB = await h.ok('GET', '/api/purchase-requests', undefined, tokB);
    const boardB = await h.ok('GET', '/api/reports/purchase-plan-board?year=2026&month=2026-12', undefined, tokB);
    assert.deepEqual(
      [...new Set(listB.map(r => r.no))].sort(),
      [...new Set(boardB.lines.map(l => l.requestNo))].sort()
    );
    assert.equal(boardB.kpis.totalLines, 2);
    assert.equal(boardB.kpis.poArrivalRate, 0.5); // NOT polluted to 0% by unassigned PR!

    // Main warehouse user must NOT see unassigned PR in either list or board!
    const listMain = await h.ok('GET', '/api/purchase-requests', undefined, tokMain);
    const boardMain = await h.ok('GET', '/api/reports/purchase-plan-board?year=2026&month=2026-12', undefined, tokMain);
    assert.equal(listMain.length, 0);
    assert.equal(boardMain.kpis.totalLines, 0);

    // Independent whScopes (mode: 'selected') single-warehouse user (whB) — same strict isolation!
    const whScopeUserB = await h.ok('POST', '/api/users', { username: 'whscope_b', name: '独立B仓员', roleId: dualRole.id, password: 'Password123!' });
    await h.ok('PUT', '/api/settings/wh-scopes', {
      roles: {},
      users: {
        [whScopeUserB.id]: { mode: 'selected', whIds: [whB], defaultWh: whB },
      }
    });
    const tokWsB = (await h.ok('POST', '/api/login', { username: 'whscope_b', password: 'Password123!' }, null)).token;
    const listWsB = await h.ok('GET', '/api/purchase-requests', undefined, tokWsB);
    const boardWsB = await h.ok('GET', '/api/reports/purchase-plan-board?year=2026&month=2026-12', undefined, tokWsB);
    assert.deepEqual(
      [...new Set(listWsB.map(r => r.no))].sort(),
      [...new Set(boardWsB.lines.map(l => l.requestNo))].sort()
    );
    assert.equal(boardWsB.kpis.totalLines, 2);
    assert.equal(boardWsB.kpis.poArrivalRate, 0.5);
    const wsForbidA = await h.admin('GET', `/api/reports/purchase-plan-board?year=2026&wh=${whA}`, undefined, tokWsB);
    assert.equal(wsForbidA.status, 403);

    // Single-warehouse user attempting to query whA board -> 403
    const forbidA = await h.admin('GET', `/api/reports/purchase-plan-board?year=2026&wh=${whA}`, undefined, tokB);
    assert.equal(forbidA.status, 403);

    // === Item 3: UI renders 到货率 column in 季度汇总, 按需求单位汇总, and 计划行明细 ===
    assert.match(html, /季度<\/th><th class="num">项数<\/th><th class="num">执行率<\/th><th class="num">到货率<\/th><th class="num">完成率<\/th>/);
    assert.match(html, /需求单位<\/th><th class="num">项数<\/th><th class="num">执行率<\/th><th class="num">到货率<\/th><th class="num">完成率<\/th>/);
    assert.match(html, /计划\/已转\/已到<\/th><th class="num">到货率<\/th><th class="num">超收<\/th>/);

    // Also test batch convert across two warehouses cleanly splits into 2 POs when wh omitted
    const prA2 = await createAndApprove({ purpose: 'A仓合转', demandUnitId: duA.id, items: [{ productId: p1.id, qty: 2, unit: '个', estimatedPrice: 10 }] });
    const prB3 = await createAndApprove({ purpose: 'B仓合转', demandUnitId: duB.id, items: [{ productId: p2.id, qty: 3, unit: '个', estimatedPrice: 5 }] });
    const splitRes = await h.ok('POST', '/api/purchase-requests/convert', {
      confirmMode: true,
      supplierId: sup.id,
      idempotencyKey: 'split-ab-1',
      sources: [
        { requestId: prA2.id, lineId: prA2.items[0].lineId, version: prA2.version, qty: 2, supplierId: sup.id, price: 10 },
        { requestId: prB3.id, lineId: prB3.items[0].lineId, version: prB3.version, qty: 3, supplierId: sup.id, price: 5 },
      ]
    }, dualTok);
    assert.equal(splitRes.count, 2);
    const splitWhs = new Set(splitRes.orders.map(o => o.storeId));
    assert.ok(splitWhs.has(whA) && splitWhs.has(whB));
  } finally {
    await h.close();
  }
});
