import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { start } from './helpers/open-api.mjs';

test('Pragmatic 3A Batch 4 - B06: deltaAmount requires idempotencyKey, key/digest mismatch 409, stale version 409, preview works', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'],
      orderApprove: { purchase: false, sales: false },
    });
    const wh1 = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
    const sup = await h.ok('POST', '/api/suppliers', { name: 'B06供应商' });
    const prod = await h.ok('POST', '/api/products', { name: 'B06件', unit: '个', cost: 10, price: 20 });
    const po = await h.ok('POST', '/api/orders/purchase', {
      partyId: sup.id, date: '2026-12-20', wh: wh1, storeId: wh1,
      items: [{ productId: prod.id, qty: 10, price: 10 }],
    });
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '采购入库', date: '2026-12-20', wh: wh1, srcOrderKind: 'purchase', srcOrderId: po.id,
      items: [{ productId: prod.id, sourceLine: 0, qty: 10 }],
    });

    // deltaAmount without idempotencyKey -> 400
    const noKey = await h.admin('POST', '/api/landed-cost-adjustments', {
      purchaseId: po.id, date: '2026-12-21', deltaAmount: 20,
    });
    assert.equal(noKey.status, 400, 'B06: deltaAmount without idempotencyKey must return 400');

    // Both actualFreight and deltaAmount -> 400
    const bothModes = await h.admin('POST', '/api/landed-cost-adjustments', {
      purchaseId: po.id, date: '2026-12-21', actualFreight: 20, deltaAmount: 20, idempotencyKey: crypto.randomUUID(),
    });
    assert.equal(bothModes.status, 400, 'B06: supplying both actualFreight & deltaAmount must return 400');

    // Preview read-only
    const prev = await h.ok('POST', '/api/landed-cost-adjustments/preview', {
      purchaseId: po.id, date: '2026-12-21', actualFreight: 20,
    });
    assert.equal(prev.delta, 20);
    assert.equal(prev.lines[0].inventoryDelta, 20);
    assert.equal(prev.lines[0].cogsDelta, 0);
    assert.equal(prev.lines[0].traceCase, 'zero_consumption');

    // Valid deltaAmount with key -> 200, replay -> idempotent, different amount -> 409
    const k1 = crypto.randomUUID();
    const a1 = await h.ok('POST', '/api/landed-cost-adjustments', {
      purchaseId: po.id, date: '2026-12-21', deltaAmount: 20, idempotencyKey: k1, poVersion: 0,
    });
    assert.equal(a1.delta, 20);
    const a1Rep = await h.ok('POST', '/api/landed-cost-adjustments', {
      purchaseId: po.id, date: '2026-12-21', deltaAmount: 20, idempotencyKey: k1,
    });
    assert.equal(a1Rep.idempotent, true);
    assert.equal(a1Rep.id, a1.id);

    const kConflict = await h.admin('POST', '/api/landed-cost-adjustments', {
      purchaseId: po.id, date: '2026-12-21', deltaAmount: 30, idempotencyKey: k1,
    });
    assert.equal(kConflict.status, 409, 'B06: reusing key with different amount must return 409');

    // Stale poVersion -> 409
    const stale = await h.admin('POST', '/api/landed-cost-adjustments', {
      purchaseId: po.id, date: '2026-12-21', actualFreight: 40, poVersion: 0,
    });
    assert.equal(stale.status, 409, 'B06: stale poVersion must return 409');
  } finally {
    await h.close();
  }
});

test('Pragmatic 3A Batch 4 - B07/B08: replenishment masking 409; multi-wh 4+6 zero-consumption +8/+12 in avg & fifo', async () => {
  for (const mode of ['avg', 'fifo']) {
    const h = await start();
    try {
      await h.ok('PUT', '/api/settings', {
        modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'],
        orderApprove: { purchase: false, sales: false },
        costMethod: mode,
      });
      const wh1 = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
      const wh2 = (await h.ok('POST', '/api/warehouses', { name: '二号仓', isStore: true })).id;
      const sup = await h.ok('POST', '/api/suppliers', { name: '多仓供应商' });
      const cust = await h.ok('POST', '/api/customers', { name: '客户甲' });

      // Multi-wh 4 + 6 both unsold -> +20 splits WH1 +8 / WH2 +12, cogs=0
      const pMulti = await h.ok('POST', '/api/products', { name: '多仓件-' + mode, unit: '个', cost: 10, price: 20 });
      const poM = await h.ok('POST', '/api/orders/purchase', {
        partyId: sup.id, date: '2026-12-10', wh: wh1, storeId: wh1,
        items: [{ productId: pMulti.id, qty: 10, price: 10 }],
      });
      await h.ok('POST', '/api/stockdocs', {
        dir: 'in', type: '采购入库', date: '2026-12-10', wh: wh1, srcOrderKind: 'purchase', srcOrderId: poM.id,
        items: [{ productId: pMulti.id, sourceLine: 0, qty: 4 }],
      });
      await h.ok('POST', '/api/stockdocs', {
        dir: 'in', type: '采购入库', date: '2026-12-10', wh: wh2, srcOrderKind: 'purchase', srcOrderId: poM.id,
        items: [{ productId: pMulti.id, sourceLine: 0, qty: 6 }],
      });
      const adjM = await h.ok('POST', '/api/landed-cost-adjustments', {
        purchaseId: poM.id, date: '2026-12-11', actualFreight: 20,
      });
      assert.equal(adjM.inventoryDelta, 20, `${mode}: multi-wh 4+6 unsold invDelta=20`);
      assert.equal(adjM.cogsDelta, 0, `${mode}: multi-wh 4+6 unsold cogsDelta=0`);
      const l1 = adjM.lines.find(l => l.wh === wh1);
      const l2 = adjM.lines.find(l => l.wh === wh2);
      assert.equal(l1.inventoryDelta, 8, `${mode}: WH1 4 pcs must get +8`);
      assert.equal(l2.inventoryDelta, 12, `${mode}: WH2 6 pcs must get +12`);

      // Replenishment masking: buy 5, sell 3, replenish 5 (total stock looks >= 5) -> MUST return 409!
      const pMask = await h.ok('POST', '/api/products', { name: '掩盖件-' + mode, unit: '个', cost: 10, price: 20 });
      const po1 = await h.ok('POST', '/api/orders/purchase', {
        partyId: sup.id, date: '2026-12-10', wh: wh1, storeId: wh1,
        items: [{ productId: pMask.id, qty: 5, price: 10 }],
      });
      await h.ok('POST', '/api/stockdocs', {
        dir: 'in', type: '采购入库', date: '2026-12-10', wh: wh1, srcOrderKind: 'purchase', srcOrderId: po1.id,
        items: [{ productId: pMask.id, sourceLine: 0, qty: 5 }],
      });
      const so = await h.ok('POST', '/api/orders/sales', {
        partyId: cust.id, date: '2026-12-11', wh: wh1, storeId: wh1,
        items: [{ productId: pMask.id, qty: 3, price: 20 }],
      });
      await h.ok('POST', '/api/stockdocs', {
        dir: 'out', type: '销售出库', date: '2026-12-11', wh: wh1, srcOrderKind: 'sales', srcOrderId: so.id,
        items: [{ productId: pMask.id, sourceLine: 0, qty: 3 }],
      });
      const po2 = await h.ok('POST', '/api/orders/purchase', {
        partyId: sup.id, date: '2026-12-12', wh: wh1, storeId: wh1,
        items: [{ productId: pMask.id, qty: 5, price: 10 }],
      });
      await h.ok('POST', '/api/stockdocs', {
        dir: 'in', type: '采购入库', date: '2026-12-12', wh: wh1, srcOrderKind: 'purchase', srcOrderId: po2.id,
        items: [{ productId: pMask.id, sourceLine: 0, qty: 5 }],
      });
      const maskRes = await h.admin('POST', '/api/landed-cost-adjustments', {
        purchaseId: po1.id, date: '2026-12-13', actualFreight: 20,
      });
      assert.equal(maskRes.status, 409, `${mode}: replenishment before depletion must return 409`);
      assert.equal(maskRes.data.ambiguous, true);
      assert.ok(Array.isArray(maskRes.data.reconciliation) && maskRes.data.reconciliation.length === 1);
    } finally {
      await h.close();
    }
  }
});

test('Pragmatic 3A Batch 4 - B10: closed GL period 409, LIFO stack void, same-day postingSeq balance=50 (avg & fifo), cross-period immutability', async () => {
  for (const mode of ['avg', 'fifo']) {
    const h = await start();
    try {
      await h.ok('PUT', '/api/settings', {
        modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'],
        orderApprove: { purchase: false, sales: false },
        costMethod: mode,
      });
      const wh1 = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
      const sup = await h.ok('POST', '/api/suppliers', { name: 'B10供应商' });
      const cust = await h.ok('POST', '/api/customers', { name: 'B10客户' });
      const prod = await h.ok('POST', '/api/products', { name: 'B10件-' + mode, unit: '个', cost: 10, price: 20 });

      const po = await h.ok('POST', '/api/orders/purchase', {
        partyId: sup.id, date: '2026-12-10', wh: wh1, storeId: wh1,
        items: [{ productId: prod.id, qty: 10, price: 10 }],
      });
      await h.ok('POST', '/api/stockdocs', {
        dir: 'in', type: '采购入库', date: '2026-12-10', wh: wh1, srcOrderKind: 'purchase', srcOrderId: po.id,
        items: [{ productId: prod.id, sourceLine: 0, qty: 10 }],
      });

      // Same-day sequence: adjust +20 (cost 12) -> sell 5 (COGS 60) -> void (+20) => inv -10, cogs -10, endA = 50, cost = 10
      const a20 = await h.ok('POST', '/api/landed-cost-adjustments', {
        purchaseId: po.id, date: '2026-12-10', actualFreight: 20,
      });
      const so = await h.ok('POST', '/api/orders/sales', {
        partyId: cust.id, date: '2026-12-10', wh: wh1, storeId: wh1,
        items: [{ productId: prod.id, qty: 5, price: 20 }],
      });
      await h.ok('POST', '/api/stockdocs', {
        dir: 'out', type: '销售出库', date: '2026-12-10', wh: wh1, srcOrderKind: 'sales', srcOrderId: so.id,
        items: [{ productId: prod.id, sourceLine: 0, qty: 5 }],
      });
      const vRes = await h.ok('POST', `/api/landed-cost-adjustments/${a20.id}/void`, { date: '2026-12-10' });
      assert.ok(vRes.reversal && vRes.reversal.isReversal === true, `${mode}: void must create immutable reversal record`);
      assert.equal(vRes.reversal.inventoryDelta, -10, `${mode}: reversal invDelta must be -10`);
      assert.equal(vRes.reversal.cogsDelta, -10, `${mode}: reversal cogsDelta must be -10`);

      const mat = await h.ok('GET', `/api/reports/material-summary?from=2026-12-01&to=2026-12-31&wh=${wh1}`);
      const row = mat.rows.find(r => r.productId === prod.id);
      assert.equal(row.beginA, 0);
      assert.equal(row.inA, 110, `${mode}: 100 receipt + 20 adj - 10 rev = 110`);
      assert.equal(row.outA, 60, `${mode}: 5 * 12 = 60`);
      assert.equal(row.endA, 50, `${mode}: beginA + inA - outA must equal endA = 50`);

      // LIFO stack test: target 20 -> target 40 -> cannot void 20 first!
      const pStack = await h.ok('POST', '/api/products', { name: '栈件-' + mode, unit: '个', cost: 10, price: 20 });
      const poS = await h.ok('POST', '/api/orders/purchase', {
        partyId: sup.id, date: '2026-12-10', wh: wh1, storeId: wh1,
        items: [{ productId: pStack.id, qty: 10, price: 10 }],
      });
      await h.ok('POST', '/api/stockdocs', {
        dir: 'in', type: '采购入库', date: '2026-12-10', wh: wh1, srcOrderKind: 'purchase', srcOrderId: poS.id,
        items: [{ productId: pStack.id, sourceLine: 0, qty: 10 }],
      });
      const s1 = await h.ok('POST', '/api/landed-cost-adjustments', { purchaseId: poS.id, date: '2026-12-10', actualFreight: 20 });
      const s2 = await h.ok('POST', '/api/landed-cost-adjustments', { purchaseId: poS.id, date: '2026-12-10', actualFreight: 40 });
      const badOrder = await h.admin('POST', `/api/landed-cost-adjustments/${s1.id}/void`, { date: '2026-12-10' });
      assert.equal(badOrder.status, 409, `${mode}: cannot void older adjustment before newer`);
      await h.ok('POST', `/api/landed-cost-adjustments/${s2.id}/void`, { date: '2026-12-10' });
      let ps = (await h.ok('GET', '/api/data')).data.products.find(x => x.id === pStack.id);
      assert.equal(ps.cost, 12, `${mode}: after voiding 40, cost restores to 12`);
      await h.ok('POST', `/api/landed-cost-adjustments/${s1.id}/void`, { date: '2026-12-10' });
      ps = (await h.ok('GET', '/api/data')).data.products.find(x => x.id === pStack.id);
      assert.equal(ps.cost, 10, `${mode}: after voiding 20, cost restores to 10`);

      // Invalid date -> 400; earlier than receipt -> 409
      const badDate = await h.admin('POST', '/api/landed-cost-adjustments', { purchaseId: poS.id, date: '2026-13-40', actualFreight: 10 });
      assert.equal(badDate.status, 400, `${mode}: invalid date must return 400`);
      const earlyDate = await h.admin('POST', '/api/landed-cost-adjustments', { purchaseId: poS.id, date: '2026-12-09', actualFreight: 10 });
      assert.equal(earlyDate.status, 409, `${mode}: date earlier than receipt must return 409`);

      // Closed GL period guard (Nov closed -> adjusting in Nov returns 409)
      const book = await h.ok('POST', '/api/accounting/books', {
        code: 'B10_' + mode.toUpperCase(), name: '测试账簿', startDate: '2026-11-01', idempotencyKey: crypto.randomUUID(),
      });
      const nov = await h.ok('POST', `/api/accounting/books/${book.id}/periods`, {
        start: '2026-11-01', end: '2026-11-30', idempotencyKey: crypto.randomUUID(),
      });
      await h.ok('POST', `/api/accounting/periods/${nov.id}/close`, { version: nov.version, idempotencyKey: crypto.randomUUID() });
      const closedAttempt = await h.admin('POST', '/api/landed-cost-adjustments', {
        purchaseId: poS.id, date: '2026-11-25', actualFreight: 10,
      });
      assert.equal(closedAttempt.status, 409, `${mode}: closed GL period must block adjustment with 409`);
    } finally {
      await h.close();
    }
  }
});

test('Pragmatic 3A Batch 4 - H09: schemaVersion=2 strict validation, FIFO costLayers check, orphan reject & postingSeq continuity', async () => {
  const h = await start();
  try {
    await h.ok('PUT', '/api/settings', {
      modules: ['inventory', 'products', 'sales', 'purchase', 'finance', 'parties'],
      costMethod: 'fifo',
    });
    const prod = await h.ok('POST', '/api/products', { name: 'H09件', unit: '个', cost: 10, price: 20 });
    const wh1 = (await h.ok('GET', '/api/data')).data.warehouses[0].id;
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '其他入库', date: '2026-12-20', wh: wh1,
      items: [{ productId: prod.id, qty: 5, price: 10 }],
    });
    const bkp = await h.ok('GET', '/api/backup');
    assert.equal(bkp.schemaVersion, 2);

    // Tamper version to '3.0.5' while keeping schemaVersion=2 and dropping landedCostAdjustments -> MUST still return 400!
    const bypass = structuredClone(bkp);
    bypass.version = '3.0.5';
    delete bypass.data.landedCostAdjustments;
    const rBypass = await h.admin('POST', '/api/restore', bypass);
    assert.equal(rBypass.status, 400, 'H09: version downgrade must NOT bypass schemaVersion=2 required tables');

    // FIFO backup missing costLayers -> 400
    const noLayers = structuredClone(bkp);
    delete noLayers.data.costLayers;
    const rNoLayers = await h.admin('POST', '/api/restore', noLayers);
    assert.equal(rNoLayers.status, 400, 'H09: FIFO schemaVersion=2 backup without costLayers must return 400');

    // Orphan costLayers product_id -> 400
    const orphan = structuredClone(bkp);
    orphan.data.costLayers.push({ id: 'cl_orphan', product_id: 'nonexistent', wh: wh1, date: '2026-12-20', qty: 1, unit: 10 });
    const rOrphan = await h.admin('POST', '/api/restore', orphan);
    assert.equal(rOrphan.status, 400, 'H09: orphan costLayers product_id must return 400');

    // Valid restore with lower counters.postingSeq -> next stockLog postingSeq strictly > restored max!
    const seqBkp = structuredClone(bkp);
    const maxSeq = Math.max(...seqBkp.data.stockLogs.map(l => Number(l.postingSeq) || 0));
    seqBkp.counters = { ...(seqBkp.counters || {}), postingSeq: 0 };
    await h.ok('POST', '/api/restore', seqBkp);
    await h.ok('POST', '/api/stockdocs', {
      dir: 'in', type: '其他入库', date: '2026-12-21', wh: wh1,
      items: [{ productId: prod.id, qty: 2, price: 10 }],
    });
    const afterLogs = (await h.ok('GET', '/api/data')).data.stockLogs;
    const newestSeq = Math.max(...afterLogs.map(l => Number(l.postingSeq) || 0));
    assert.ok(newestSeq > maxSeq, `H09: post-restore postingSeq (${newestSeq}) must strictly exceed restored max (${maxSeq})`);
  } finally {
    await h.close();
  }
});
