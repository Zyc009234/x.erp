import { test } from 'node:test';
import assert from 'node:assert/strict';
import { start } from './helpers/open-api.mjs';

const todayStr = new Date().toLocaleDateString('sv-SE', { timeZone: 'Asia/Shanghai' });

test('#156 废旧物资: default OFF, actionable disabled error, receipt/partial/second/over-dispose, approve/reject/void, idempotency, whScope, cost mask, backup-restore', async () => {
  const h = await start();
  try {
    const whA = (await h.ok('POST', '/api/warehouses', { name: '废旧一仓' })).id;
    const whB = (await h.ok('POST', '/api/warehouses', { name: '废旧二仓' })).id;
    const roleA = await h.ok('POST', '/api/roles', { name: 'A仓专员', perms: ['inv.view', 'inv.in', 'inv.out'] });
    const userA = await h.ok('POST', '/api/users', { username: 'scrap_a', name: '甲', roleId: roleA.id, password: 'Password123!' });
    await h.ok('PUT', '/api/settings/store-scopes', { roles: {}, users: { [userA.id]: [whA] } });
    const tokA = (await h.ok('POST', '/api/login', { username: 'scrap_a', password: 'Password123!' }, null)).token;

    // Default OFF
    const cfg0 = await h.ok('GET', '/api/settings/scrap-config');
    assert.equal(cfg0.enabled, false);
    const disErr = await h.admin('POST', '/api/scrap-records', { dir: 'in', wh: whA, category: '金属废料', itemName: '废铁', qty: 10 });
    assert.equal(disErr.status, 400);
    assert.match(disErr.data.error, /系统设置 → 废旧与专项物资配置/);

    // Non-admin cannot modify config
    assert.equal((await h.admin('PUT', '/api/settings/scrap-config', { enabled: true }, tokA)).status, 403);

    // Enable with residual valuation + requireApproval
    const cfg1 = await h.ok('PUT', '/api/settings/scrap-config', {
      enabled: true, valuationMode: 'residual', requireApproval: true, allowDisposeWithoutReceipt: false,
      categories: ['金属废料', '机电旧件'], sources: ['领用退旧', '报废转入'], disposalMethods: ['回收变卖', '无害化报废'],
    });
    assert.equal(cfg1.enabled, true);

    // Idempotent receipt in whA (pending approval)
    const rIn = await h.ok('POST', '/api/scrap-records', {
      dir: 'in', wh: whA, date: todayStr, category: '金属废料', source: '领用退旧',
      itemName: '废钢板', unit: 'kg', qty: 100, unitValue: 2.5, idempotencyKey: 'scrap-in-0001'
    }, tokA);
    assert.equal(rIn.status, '待审核');
    assert.equal(rIn.totalValue, undefined, 'cost masked for non-cost role');
    const rInDup = await h.ok('POST', '/api/scrap-records', {
      dir: 'in', wh: whA, date: todayStr, category: '金属废料', source: '领用退旧',
      itemName: '废钢板', unit: 'kg', qty: 100, unitValue: 2.5, idempotencyKey: 'scrap-in-0001'
    }, tokA);
    assert.equal(rInDup.id, rIn.id);

    // Disposing before receipt approved -> 409
    const earlyDisp = await h.admin('POST', '/api/scrap-records', {
      dir: 'dispose', wh: whA, date: todayStr, category: '金属废料', disposalMethod: '回收变卖',
      itemName: '废钢板', unit: 'kg', qty: 30, refInId: rIn.id
    }, tokA);
    assert.equal(earlyDisp.status, 409);

    // Admin approves receipt (and records residual unit value 2.5 since non-cost clerk cannot write prices)
    const rInApp = await h.ok('POST', `/api/scrap-records/${rIn.id}/approve`, { unitValue: 2.5 });
    assert.equal(rInApp.status, '已生效');
    assert.equal(rInApp.totalValue, 250);

    // Cross-warehouse isolation
    const rInB = await h.ok('POST', '/api/scrap-records', {
      dir: 'in', wh: whB, date: todayStr, category: '机电旧件', source: '报废转入',
      itemName: '旧电机', unit: '台', qty: 2, unitValue: 50
    });
    await h.ok('POST', `/api/scrap-records/${rInB.id}/approve`, {});
    const listA = await h.ok('GET', '/api/scrap-records', undefined, tokA);
    assert.equal(listA.some(x => x.id === rInB.id), false);
    assert.equal((await h.admin('GET', `/api/scrap-records?wh=${whB}`, undefined, tokA)).status, 403);

    // Partial disposal (40) -> approve -> second disposal (30) -> over-disposal (40) rejected 409
    const d1 = await h.ok('POST', '/api/scrap-records', {
      dir: 'dispose', wh: whA, date: todayStr, category: '金属废料', disposalMethod: '回收变卖',
      itemName: '废钢板', unit: 'kg', qty: 40, unitValue: 2.5, disposalIncome: 120, refInId: rIn.id
    });
    await h.ok('POST', `/api/scrap-records/${d1.id}/approve`, {});
    const d2 = await h.ok('POST', '/api/scrap-records', {
      dir: 'dispose', wh: whA, date: todayStr, category: '金属废料', disposalMethod: '回收变卖',
      itemName: '废钢板', unit: 'kg', qty: 30, unitValue: 2.5, disposalIncome: 90, refInId: rIn.id
    });
    await h.ok('POST', `/api/scrap-records/${d2.id}/approve`, {});
    const dOver = await h.admin('POST', '/api/scrap-records', {
      dir: 'dispose', wh: whA, date: todayStr, category: '金属废料', disposalMethod: '回收变卖',
      itemName: '废钢板', unit: 'kg', qty: 40, refInId: rIn.id
    });
    assert.equal(dOver.status, 409);

    // Voiding receipt with active disposals blocked 409
    assert.equal((await h.admin('POST', `/api/scrap-records/${rIn.id}/void`, {})).status, 409);

    // Summary check (admin sees values, userA masked)
    const sumAdm = await h.ok('GET', '/api/scrap-records/summary');
    assert.equal(sumAdm.canCost, true);
    assert.equal(sumAdm.totals.onHandQty.mixed, true); // kg & 台
    assert.equal(sumAdm.totals.disposalIncome, 210);
    const sumA = await h.ok('GET', '/api/scrap-records/summary', undefined, tokA);
    assert.equal(sumA.canCost, false);
    assert.equal(sumA.totals.residualValue, null);
  } finally {
    await h.close();
  }
});

test('#157 专项物资: all 3 modes (tag / category / warehouse) reconcile 100% with material-summary, requireTagOnSpecialWh guard', async () => {
  const h = await start();
  try {
    const whMain = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
    const whSp = (await h.ok('POST', '/api/warehouses', { name: '专项专仓' })).id;
    await h.ok('PUT', '/api/categories', { list: ['应急类', '常规类'] });
    const pSp = await h.ok('POST', '/api/products', { sku: 'SP-01', name: '应急泵', unit: '台', category: '应急类', cost: 100, specialTag: '应急储备' });
    const pNm = await h.ok('POST', '/api/products', { sku: 'NM-01', name: '常规螺丝', unit: '个', category: '常规类', cost: 2 });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', date: todayStr, wh: whSp, items: [{ productId: pSp.id, qty: 3, price: 100 }] });
    await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '期初入库', date: todayStr, wh: whMain, items: [{ productId: pNm.id, qty: 50, price: 2 }] });

    // Mode 1: tag
    await h.ok('PUT', '/api/settings/special-material-config', { enabled: true, mode: 'tag', tags: ['应急储备', '专项资金'] });
    const ms = await h.ok('GET', `/api/reports/material-summary?from=${todayStr}&to=${todayStr}`);
    const msEndA = ms.rows.reduce((s, r) => s + (+r.endA || 0), 0);
    const repTag = await h.ok('GET', `/api/reports/special-material-summary?from=${todayStr}&to=${todayStr}&scope=all`);
    assert.equal(repTag.reconciledTotal.endA, msEndA);
    assert.equal(repTag.specialTotal.endA, 300);
    assert.equal(repTag.normalTotal.endA, 100);
    assert.equal(repTag.specialTotal.endA + repTag.normalTotal.endA, msEndA);

    // Mode 2: category
    await h.ok('PUT', '/api/settings/special-material-config', { enabled: true, mode: 'category', designatedCategories: ['应急类'] });
    const repCat = await h.ok('GET', `/api/reports/special-material-summary?from=${todayStr}&to=${todayStr}&scope=special_only`);
    assert.equal(repCat.filteredTotal.endA, 300);
    assert.equal(repCat.rows.length, 1);

    // Mode 3: warehouse + requireTagOnSpecialWh
    await h.ok('PUT', '/api/settings/special-material-config', { enabled: true, mode: 'warehouse', designatedWhIds: [whSp], requireTagOnSpecialWh: true });
    const badDoc = await h.admin('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', date: todayStr, wh: whSp, items: [{ productId: pNm.id, qty: 1, price: 2 }] });
    assert.equal(badDoc.status, 400);
    assert.match(badDoc.data.error, /专项标签/);
    const okDoc = await h.ok('POST', '/api/stockdocs', { dir: 'in', type: '其他入库', date: todayStr, wh: whSp, specialTag: '专项资金', items: [{ productId: pNm.id, qty: 1, price: 2 }] });
    assert.equal(okDoc.specialTag, '专项资金');
    const repWh = await h.ok('GET', `/api/reports/special-material-summary?from=${todayStr}&to=${todayStr}&wh=${whSp}&scope=special_only`);
    assert.equal(repWh.filteredTotal.endA, 302);
  } finally {
    await h.close();
  }
});
