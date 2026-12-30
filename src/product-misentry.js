'use strict';

const crypto = require('crypto');

const EPS = 1e-9;
const REVERSIBLE_IN_TYPES = new Set(['期初入库', '其他入库']);

function r4(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 10000) / 10000 : 0;
}

function r6(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 1000000) / 1000000 : 0;
}

function r2(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
}

function nonZero(n) {
  return Math.abs(Number(n) || 0) > EPS;
}

function altUnitsText(p, qty) {
  const q = r4(qty);
  const units = Array.isArray(p?.units) ? p.units : [];
  if (!units.length || !nonZero(q)) return '';
  return units
    .filter(u => u && Number(u.rate) > 0)
    .map(u => `${r4(q / Number(u.rate))}${u.name}`)
    .join(' / ');
}

function rawWhStockMap(p, defaultWh) {
  const map = new Map();
  const whObj = (p && p.wh && typeof p.wh === 'object') ? p.wh : {};
  for (const [whId, rawQty] of Object.entries(whObj)) {
    const q = r4(rawQty);
    if (nonZero(q)) map.set(whId, q);
  }
  const total = r4(p?.stock || 0);
  if (map.size === 0 && nonZero(total)) {
    map.set(defaultWh, total);
  }
  return map;
}

function docInScope(doc, readScope, defaultWh) {
  if (!readScope) return true;
  if (!doc) return false;
  if (readScope.size === 0) return false;
  const k = doc.storeId || doc.wh || defaultWh;
  if (k && readScope.has(k)) return true;
  if (doc.from && readScope.has(doc.from)) return true;
  if (doc.to && readScope.has(doc.to)) return true;
  return false;
}

function transferFullyInScope(doc, readScope) {
  if (!readScope) return true;
  if (readScope.size === 0) return false;
  return Boolean(doc.from && readScope.has(doc.from) && doc.to && readScope.has(doc.to));
}

function docSummaryLite(doc, col) {
  return {
    col,
    id: doc.id,
    no: doc.no || doc.id,
    date: doc.date || '',
    status: doc.status || '',
    dir: doc.dir || '',
    type: doc.type || '',
    wh: doc.wh || doc.storeId || '',
  };
}

function sourceLineKeyOf(sr) {
  if (!sr) return '';
  if (sr.sourceType === 'stockDocLine') return `doc:${sr.sourceDocId}:${sr.sourceLineId || ''}`;
  if (sr.sourceType === 'openingLog') return `log:${(sr.sourceLogIds || []).slice().sort().join(',')}`;
  return '';
}

function stableStringify(val) {
  if (val === null || val === undefined) return 'null';
  if (typeof val !== 'object') return JSON.stringify(val);
  if (Array.isArray(val)) return '[' + val.map(stableStringify).join(',') + ']';
  const keys = Object.keys(val).sort();
  return '{' + keys.map(k => JSON.stringify(k) + ':' + stableStringify(val[k])).join(',') + '}';
}

function buildPreviewDigest(payload) {
  return crypto.createHash('sha256').update(stableStringify(payload)).digest('hex');
}

function extractDraftLineKeys(draft, productId) {
  const keys = [];
  for (const it of (draft?.items || [])) {
    if (!it || it.productId !== productId) continue;
    if (it.sourceReversal) {
      const k = sourceLineKeyOf(it.sourceReversal);
      if (k) keys.push(k);
    }
  }
  return [...new Set(keys)].sort();
}

function collectPostedReversedKeys(allStockDocs) {
  const reversed = new Set();
  for (const d of allStockDocs || []) {
    if (!d || d.status !== '正常' || d.dir !== 'out') continue;
    if (d.misentryCorrection?.mode !== 'source_reversal_draft') continue;
    for (const it of (d.items || [])) {
      const k = sourceLineKeyOf(it?.sourceReversal);
      if (k) reversed.add(k);
    }
  }
  return reversed;
}

function proveSourcesForWh({ p, whId, qty, activeLogs, whBatches, whSerials, allStockDocs, allPlanLinks, allLandedAdj, enabledBooks, postedReversedKeys, defaultWh }) {
  const whLogs = activeLogs.filter(l => (l.wh || defaultWh) === whId);
  const errors = [];
  if (qty <= EPS) return { ok: true, sources: [], sourceValue: 0, errors: [] };
  if (!whLogs.length) {
    return { ok: false, sources: [], sourceValue: 0, errors: ['缺乏可核实的原始入库流水，无法证明库存来源与原成本'] };
  }

  const docByNo = new Map();
  for (const d of allStockDocs) {
    if (d && d.no) docByNo.set(d.no, d);
  }
  const hasAnyGlBook = enabledBooks.length > 0;
  const sources = [];
  let sumSourceQty = 0;
  let sumSourceValue = 0;
  const batchAgg = new Map(); // "no|expDate" -> qty

  for (const l of whLogs) {
    const lq = r4(l.qty || 0);
    if (lq < -EPS) {
      errors.push(`存在历史出库或冲减流水（${l.kind || '出库'} ${lq}），无法证明当前余额与原入库单据一一对应`);
      break;
    }
    if (lq <= EPS) continue;

    if (l.kind === '期初库存' && !l.ref) {
      if (hasAnyGlBook) {
        errors.push('已启用总账核算，独立「期初库存」无对应总账事件，请由财务人工纠错');
        break;
      }
      const unitPrice = l.cost != null ? Number(l.cost) : Number(p.cost || 0);
      if (!Number.isFinite(unitPrice) || unitPrice < 0) {
        errors.push('独立「期初库存」单价缺失或异常，无法安全冲回');
        break;
      }
      const key = `log:${l.id}`;
      if (postedReversedKeys.has(key)) {
        errors.push(`独立「期初库存」流水已被冲回，不可重复冲回`);
        break;
      }
      const src = {
        sourceType: 'openingLog',
        sourceDocId: '',
        sourceDocNo: '',
        sourceDocType: '期初库存',
        sourceDocDate: l.date || '',
        sourceLineId: '',
        sourceLogIds: [l.id],
        reversalKind: '期初冲回',
        qty: lq,
        sourceUnitPrice: r6(unitPrice),
        bin: l.binCode || '',
        batches: Array.isArray(l.batches) ? l.batches.map(b => ({ no: b.no || '', expDate: b.expDate || '', qty: r4(b.qty) })) : [],
        serials: Array.isArray(l.serials) ? l.serials.slice() : [],
      };
      sources.push(src);
      sumSourceQty = r4(sumSourceQty + lq);
      sumSourceValue += lq * unitPrice;
      for (const b of src.batches) {
        const bk = `${b.no}|${b.expDate || ''}`;
        batchAgg.set(bk, r4((batchAgg.get(bk) || 0) + b.qty));
      }
      continue;
    }

    const srcDoc = l.ref ? docByNo.get(l.ref) : null;
    if (!srcDoc || srcDoc.status !== '正常' || srcDoc.dir !== 'in') {
      errors.push(`流水（${l.kind || '入库'} ${l.ref || '无单号'}）不对应有效独立入库单，无法自动冲销`);
      break;
    }
    if (srcDoc.srcOrderId || srcDoc.productionOrderId || srcDoc.bom || srcDoc.bomGroup) {
      errors.push(`原入库单 ${srcDoc.no} 关联订单/生产/BOM 业务，请从原业务单据处理`);
      break;
    }
    if (!REVERSIBLE_IN_TYPES.has(String(srcDoc.type || '').trim())) {
      errors.push(`原入库单 ${srcDoc.no} 类型为「${srcDoc.type}」，不属于可安全纠错的「期初入库 / 其他入库」`);
      break;
    }
    if ((srcDoc.wh || defaultWh) !== whId) {
      errors.push(`原入库单 ${srcDoc.no} 仓库与当前流水仓库不一致`);
      break;
    }
    if (allPlanLinks.some(pl => pl.status !== 'voided' && pl.stockDocId === srcDoc.id)) {
      errors.push(`原入库单 ${srcDoc.no} 已核销采购计划，请先撤销计划核销`);
      break;
    }
    if (allLandedAdj.some(a => a.stockDocId === srcDoc.id && !a.isReversal && !a.reversedById && a.status !== '已作废')) {
      errors.push(`原入库单 ${srcDoc.no} 存在到岸成本调整，请先人工冲销`);
      break;
    }
    const matchingLines = (srcDoc.items || []).filter(it => it && it.productId === p.id);
    let srcLine = l.stockLineId ? matchingLines.find(it => it.lineId === l.stockLineId) : null;
    if (!srcLine && matchingLines.length === 1) srcLine = matchingLines[0];
    if (!srcLine) {
      errors.push(`原入库单 ${srcDoc.no} 存在多条同商品明细且缺乏唯一行标识，无法精确一一冲销`);
      break;
    }
    if (Math.abs(r4(srcLine.qty || 0) - lq) > 1e-6) {
      errors.push(`原入库单 ${srcDoc.no} 明细数量（${srcLine.qty}）与入库流水（${lq}）不一致`);
      break;
    }
    const unitPrice = srcLine.price != null ? Number(srcLine.price) : (l.cost != null ? Number(l.cost) : NaN);
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      errors.push(`原入库单 ${srcDoc.no} 缺少有效原始成本单价`);
      break;
    }
    const srKey = `doc:${srcDoc.id}:${srcLine.lineId || ''}`;
    if (postedReversedKeys.has(srKey)) {
      errors.push(`原入库单 ${srcDoc.no} 已被误录冲销，不可重复冲销`);
      break;
    }
    const revKind = srcDoc.type === '期初入库' ? '期初冲回' : '误录入库冲销';
    const lineBatches = Array.isArray(srcLine.batches) && srcLine.batches.length
      ? srcLine.batches.map(b => ({ no: b.no || '', expDate: b.expDate || '', qty: r4(b.qty) }))
      : (Array.isArray(l.batches) ? l.batches.map(b => ({ no: b.no || '', expDate: b.expDate || '', qty: r4(b.qty) })) : []);
    sources.push({
      sourceType: 'stockDocLine',
      sourceDocId: srcDoc.id,
      sourceDocNo: srcDoc.no,
      sourceDocType: srcDoc.type,
      sourceDocDate: srcDoc.date || '',
      sourceLineId: srcLine.lineId || '',
      sourceLogIds: [l.id],
      reversalKind: revKind,
      qty: lq,
      sourceUnitPrice: r6(unitPrice),
      bin: srcLine.bin || l.binCode || '',
      batches: lineBatches,
      serials: Array.isArray(srcLine.serials) ? srcLine.serials.slice() : [],
    });
    sumSourceQty = r4(sumSourceQty + lq);
    sumSourceValue += lq * unitPrice;
    for (const b of lineBatches) {
      const bk = `${b.no}|${b.expDate || ''}`;
      batchAgg.set(bk, r4((batchAgg.get(bk) || 0) + b.qty));
    }
  }

  if (errors.length) return { ok: false, sources, sourceValue: r2(sumSourceValue), errors };
  if (Math.abs(sumSourceQty - r4(qty)) > 1e-6) {
    return {
      ok: false, sources, sourceValue: r2(sumSourceValue),
      errors: [`可核实原入库数量（${sumSourceQty}）与当前仓库库存（${r4(qty)}）不一致，请人工核对`],
    };
  }

  // Match exact live batch IDs onto each source line when batch mode is enabled
  if (p.batch) {
    const liveByKey = new Map();
    for (const b of whBatches) {
      const bk = `${b.no || ''}|${b.expDate || ''}`;
      if (!liveByKey.has(bk)) liveByKey.set(bk, []);
      liveByKey.get(bk).push({ id: b.id, no: b.no || '', expDate: b.expDate || '', left: r4(b.qty) });
    }
    const liveTotalByKey = new Map();
    for (const [bk, arr] of liveByKey) liveTotalByKey.set(bk, r4(arr.reduce((a, x) => a + x.left, 0)));
    if (liveTotalByKey.size !== batchAgg.size) {
      return { ok: false, sources, sourceValue: r2(sumSourceValue), errors: ['原入库批次结构与当前在库批次不一致，请人工核对'] };
    }
    for (const [bk, needQty] of batchAgg) {
      if (Math.abs((liveTotalByKey.get(bk) || 0) - needQty) > 1e-6) {
        return { ok: false, sources, sourceValue: r2(sumSourceValue), errors: [`批次「${bk.split('|')[0] || '-'}」原入库数（${needQty}）与当前在库数（${liveTotalByKey.get(bk) || 0}）不一致`] };
      }
    }
    for (const src of sources) {
      const alloc = [];
      for (const b of (src.batches || [])) {
        let need = r4(b.qty);
        const bk = `${b.no || ''}|${b.expDate || ''}`;
        for (const pool of (liveByKey.get(bk) || [])) {
          if (need <= EPS) break;
          if (pool.left <= EPS) continue;
          const take = r4(Math.min(need, pool.left));
          pool.left = r4(pool.left - take);
          need = r4(need - take);
          alloc.push({ id: pool.id, no: pool.no, expDate: pool.expDate, qty: take });
        }
        if (need > 1e-6) {
          return { ok: false, sources, sourceValue: r2(sumSourceValue), errors: [`批次「${b.no || '-'}」可用数量不足以按原入库行冲销`] };
        }
      }
      src.batchAlloc = alloc;
    }
  }

  // Serial check when serial mode is enabled
  if (p.serial) {
    if (!Number.isInteger(qty) || whSerials.length !== Math.round(qty)) {
      return { ok: false, sources, sourceValue: r2(sumSourceValue), errors: ['序列号在库明细数量与仓库账面库存不一致'] };
    }
    const inSet = new Set(whSerials.map(s => s.sn));
    const srcSet = new Set();
    for (const src of sources) {
      if ((src.serials || []).length !== Math.round(src.qty)) {
        return { ok: false, sources, sourceValue: r2(sumSourceValue), errors: ['原入库单序列号记录不完整，无法按来源自动冲销'] };
      }
      for (const sn of src.serials) {
        if (!inSet.has(sn) || srcSet.has(sn)) {
          return { ok: false, sources, sourceValue: r2(sumSourceValue), errors: [`序列号「${sn}」状态已变动，无法按原单自动冲销`] };
        }
        srcSet.add(sn);
      }
    }
  }

  return { ok: true, sources, sourceValue: r2(sumSourceValue), errors: [] };
}

function pendingDraftMatchesWh(draft, productId, whId, qty, p, wBatches, whProof) {
  if (!draft || draft.dir !== 'out' || draft.status !== '待审核' || !draft.misentryCorrection) {
    return { inSync: false, staleReason: '非待审纠错草稿' };
  }
  if ((draft.wh || '') !== whId) return { inSync: false, staleReason: '草稿仓库不匹配' };
  const lines = (draft.items || []).filter(i => i && i.productId === productId);
  if (!lines.length) return { inSync: false, staleReason: '草稿未包含该商品明细' };
  const draftQty = r4(lines.reduce((a, i) => a + (Number(i.qty) || 0), 0));
  if (Math.abs(draftQty - r4(qty)) > 1e-6) {
    return { inSync: false, staleReason: `待审草稿数量（${draftQty}）与当前仓库库存（${r4(qty)}）不一致` };
  }
  if (!whProof || !whProof.ok) {
    return { inSync: false, staleReason: (whProof?.errors || ['期间库存来源或单据已变化'])[0] };
  }
  if (draft.misentryCorrection.mode === 'source_reversal_draft') {
    const draftKeys = extractDraftLineKeys(draft, productId);
    const liveKeys = (whProof.sources || []).map(sourceLineKeyOf).filter(Boolean).sort();
    if (draftKeys.length !== liveKeys.length || draftKeys.some((k, idx) => k !== liveKeys[idx])) {
      return { inSync: false, staleReason: '待审草稿绑定的原入库来源与当前有效来源不一致' };
    }
  } else {
    // Legacy v1 draft (generic 其他出库) is never considered clean source-reversal sync
    return { inSync: false, staleReason: '旧版未绑定原来源的待审草稿，请先驳回或作废后重新预览生成' };
  }
  if (p?.batch && wBatches.length > 0) {
    const need = new Map();
    for (const b of wBatches) need.set(b.id, r4((need.get(b.id) || 0) + b.qty));
    const got = new Map();
    for (const ln of lines) {
      for (const a of (Array.isArray(ln.batchAlloc) ? ln.batchAlloc : [])) {
        got.set(a.id, r4((got.get(a.id) || 0) + (Number(a.qty) || 0)));
      }
    }
    if (need.size !== got.size) return { inSync: false, staleReason: '待审草稿批次分配与当前在库批次不一致' };
    for (const [bid, bq] of need) {
      if (Math.abs((got.get(bid) || 0) - bq) > 1e-6) {
        return { inSync: false, staleReason: '待审草稿批次数量已与当前在库批次不一致' };
      }
    }
  }
  return { inSync: true, staleReason: '' };
}

function analyzeProductsForMisentry({ ids, deps, ctx }) {
  const uniqueIds = [...new Set((Array.isArray(ids) ? ids : []).map(x => String(x || '').trim()).filter(Boolean))];
  const {
    get, list, defaultWh, todayStr,
    readScope, writeScope, canCost, canDelete, canArchive, canDraftOut,
    productRefDetails, invoiceOrderLinks,
  } = deps;

  const warehouses = list('warehouses') || [];
  const whMap = new Map(warehouses.map(w => [w.id, w]));
  const allStockLogs = list('stockLogs') || [];
  const allStockDocs = list('stockDocs') || [];
  const allPurchases = list('purchases') || [];
  const allPurchaseReturns = list('purchaseReturns') || [];
  const allPurchaseRequests = list('purchaseRequests') || [];
  const allPlanLinks = list('planReceiptLinks') || [];
  const allSales = list('sales') || [];
  const allSalesReturns = list('salesReturns') || [];
  const allQuotations = list('quotations') || [];
  const allDeliveries = list('deliveries') || [];
  const allContracts = list('contracts') || [];
  const allCheckDocs = list('checkDocs') || [];
  const allTransferDocs = list('transferDocs') || [];
  const allProductionOrders = list('productionOrders') || [];
  const allOutsourceOrders = list('outsourceOrders') || [];
  const allRepairOrders = list('repairOrders') || [];
  const allMesWorkOrders = list('mesWorkOrders') || [];
  const allGrainDocs = list('grainDocs') || [];
  const allKits = list('kits') || [];
  const allProducts = list('products') || [];
  const allBatches = list('batches') || [];
  const allSerials = list('serials') || [];
  const allPartyPayments = list('partyPayments') || [];
  const allFinance = list('finance') || [];
  const allInvoices = list('invoices') || [];
  const allLandedAdj = list('landedCostAdjustments') || [];
  const enabledBooks = (list('glBooks') || []).filter(b => b.enabled !== false);
  const enabledBookIds = new Set(enabledBooks.map(b => b.id));
  const closedPeriods = (list('glPeriods') || []).filter(gp => gp.status === 'closed' && enabledBookIds.has(gp.bookId));
  const postedVouchers = (list('glVouchers') || []).filter(v => v.status === 'posted' && enabledBookIds.has(v.bookId));
  const postedVoucherKeys = new Set(postedVouchers.map(v => v.sourceKey).filter(Boolean));
  const postedReversedKeys = collectPostedReversedKeys(allStockDocs);

  const closedHitForDate = d => {
    const dt = String(d || '').slice(0, 10);
    if (!dt || !closedPeriods.length) return null;
    return closedPeriods.find(gp => gp.start <= dt && gp.end >= dt) || null;
  };
  const todayClosed = closedHitForDate(todayStr);

  const inInvoiceMap = new Map();
  for (const inv of allInvoices) {
    if (inv.status === '已作废') continue;
    const links = typeof invoiceOrderLinks === 'function' ? invoiceOrderLinks(inv) : [];
    for (const l of links) {
      const k = `${l.orderKind}|${l.orderId}`;
      if (!inInvoiceMap.has(k)) inInvoiceMap.set(k, []);
      inInvoiceMap.get(k).push(inv.no || inv.id);
    }
  }

  const digestEntries = [];
  const items = [];

  for (const id of uniqueIds) {
    const p = get('products', id);
    if (!p) {
      digestEntries.push({ id, missing: true });
      items.push({
        id,
        sku: '',
        name: '(商品不存在)',
        unit: '',
        archived: false,
        category: 'not_found',
        stockTotal: 0,
        warehouses: [],
        relatedDocs: { stockDocs: [], purchases: [], purchaseReturns: [], sales: [], salesReturns: [], checkDocs: [], transferDocs: [], others: [] },
        existingDrafts: [],
        blockedReasons: ['商品不存在或已被删除'],
        guidance: ['刷新商品列表后重新选择'],
        recommendedAction: 'none',
        allowedActions: [],
        plannedDraftWarehouses: [],
      });
      continue;
    }

    const whStock = rawWhStockMap(p, defaultWh);
    const prodBatches = allBatches.filter(b => b.productId === id && nonZero(b.qty));
    const prodSerials = allSerials.filter(s => s.productId === id && s.status === '在库');
    const activeLogs = allStockLogs.filter(l => l.productId === id && !l.voided);
    const refs = productRefDetails(id);

    const relStockDocs = allStockDocs.filter(o => o.status !== '已作废' && (o.items || []).some(i => i.productId === id));
    const relPurchases = allPurchases.filter(o => o.status !== '已作废' && (o.items || []).some(i => i.productId === id));
    const relPurchaseReturns = allPurchaseReturns.filter(o => o.status !== '已作废' && (o.items || []).some(i => i.productId === id));
    const relPurchaseRequests = allPurchaseRequests.filter(o => o.status !== '取消' && (o.items || []).some(i => i.productId === id));
    const relPlanLinks = allPlanLinks.filter(l => l.status !== 'voided' && l.productId === id);
    const relSales = allSales.filter(o => o.status !== '已作废' && (o.items || []).some(i => i.productId === id));
    const relSalesReturns = allSalesReturns.filter(o => o.status !== '已作废' && (o.items || []).some(i => i.productId === id));
    const relQuotations = allQuotations.filter(o => o.status !== '已作废' && (o.items || []).some(i => i.productId === id));
    const relDeliveries = allDeliveries.filter(o => o.status !== '已作废' && (o.items || []).some(i => i.productId === id));
    const relContracts = allContracts.filter(o => o.status !== '已作废' && (o.items || []).some(i => i.productId === id));
    const relChecks = allCheckDocs.filter(o => o.status !== '已作废' && (o.lines || []).some(l => l.productId === id));
    const relTransfers = allTransferDocs.filter(o => o.status !== '已作废' && (o.items || []).some(i => i.productId === id));
    const relProdOrders = allProductionOrders.filter(o => o.status !== '已取消' && (o.productId === id || (o.bomSnapshot || []).some(l => l.productId === id)));
    const relOutsource = allOutsourceOrders.filter(o => o.status !== '已取消' && (o.productId === id || (o.materials || []).some(m => m.productId === id)));
    const relRepairs = allRepairOrders.filter(o => o.status !== '已取消' && (o.parts || []).some(m => m.productId === id));
    const relMes = allMesWorkOrders.filter(o => o.status !== '已取消' && o.productId === id);
    const relGrain = allGrainDocs.filter(o => o.status !== '已作废' && o.productId === id);
    const relKits = allKits.filter(o => (o.items || []).some(i => i.productId === id));
    const relBomParents = allProducts.filter(op => op.id !== id && (op.bom || []).some(l => l.productId === id));

    let hasOutOfScopeStock = false;
    let hasOutOfScopeDocs = false;
    const allWhIdsForProd = new Set([
      ...whStock.keys(),
      ...prodBatches.map(b => b.wh || defaultWh),
      ...prodSerials.map(s => s.wh || defaultWh),
      ...relStockDocs.filter(o => o.dir === 'out' && o.status === '待审核' && o.misentryCorrection).map(o => o.wh || defaultWh),
    ]);
    for (const wid of allWhIdsForProd) {
      if (readScope && !readScope.has(wid)) hasOutOfScopeStock = true;
    }
    const scopedDocCheck = (arr, col, fn = docInScope) => {
      const visible = [];
      for (const d of arr) {
        if (fn(d, readScope, defaultWh)) visible.push(d);
        else hasOutOfScopeDocs = true;
      }
      return visible;
    };
    const visStockDocs = scopedDocCheck(relStockDocs, 'stockDocs');
    const visPurchases = scopedDocCheck(relPurchases, 'purchases');
    const visPurchaseReturns = scopedDocCheck(relPurchaseReturns, 'purchaseReturns');
    const visSales = scopedDocCheck(relSales, 'sales');
    const visSalesReturns = scopedDocCheck(relSalesReturns, 'salesReturns');
    const visChecks = scopedDocCheck(relChecks, 'checkDocs');
    const visTransfers = relTransfers.filter(d => {
      if (transferFullyInScope(d, readScope)) return true;
      hasOutOfScopeDocs = true;
      return false;
    });
    const visDeliveries = scopedDocCheck(relDeliveries, 'deliveries');
    const visGrain = scopedDocCheck(relGrain, 'grainDocs');

    if (readScope) {
      for (const l of activeLogs) {
        const lw = l.wh || l.storeId || defaultWh;
        if (!readScope.has(lw)) { hasOutOfScopeDocs = true; break; }
      }
      for (const arr of [relPurchaseRequests, relQuotations, relContracts]) {
        for (const d of arr) {
          if ((d.storeId || d.wh) && !readScope.has(d.storeId || d.wh)) hasOutOfScopeDocs = true;
        }
      }
    }

    const existingMisentryDrafts = visStockDocs.filter(o => o.dir === 'out' && o.status === '待审核' && o.misentryCorrection);
    const otherPendingStockDocs = visStockDocs.filter(o => o.status === '待审核' && !existingMisentryDrafts.includes(o));
    const postedMisentryCount = visStockDocs.filter(o => o.dir === 'out' && o.status === '正常' && o.misentryCorrection).length;

    const whBreakdown = [];
    const plannedDraftWarehouses = [];
    const existingDraftSummaries = [];
    const sourceProofErrors = [];
    const stalePendingErrors = [];
    const overlapPendingWhs = new Set();
    let hasNegativeStock = false;
    let hasArchivedOrTransitWhStock = false;
    let hasUnwritableWhStock = false;
    let hasSerialMismatch = false;
    let visibleStockTotal = 0;
    let totalProvenValue = 0;
    let allPositiveWhsProven = true;

    for (const wid of [...allWhIdsForProd].sort()) {
      const qty = r4(whStock.get(wid) || 0);
      const wBatches = prodBatches
        .filter(b => (b.wh || defaultWh) === wid)
        .sort((a, b) => String(a.expDate || '9999-12-31').localeCompare(String(b.expDate || '9999-12-31')) || String(a.no || '').localeCompare(String(b.no || '')))
        .map(b => ({ id: b.id, no: b.no || '', qty: r4(b.qty), prodDate: b.prodDate || '', expDate: b.expDate || '' }));
      const wSerials = prodSerials.filter(s => (s.wh || defaultWh) === wid);

      if (readScope && !readScope.has(wid)) continue;
      const whPendingDrafts = existingMisentryDrafts.filter(d => (d.wh || defaultWh) === wid);
      if (!nonZero(qty) && !wBatches.length && !wSerials.length && !whPendingDrafts.length) continue;

      const wObj = whMap.get(wid);
      const wName = wObj?.name || wid;
      const writable = !writeScope || writeScope.has(wid);
      visibleStockTotal = r4(visibleStockTotal + qty);
      if (qty < -EPS || wBatches.some(b => b.qty < -EPS)) hasNegativeStock = true;
      if (qty > EPS && (wObj?.archived || wObj?.systemTransit)) hasArchivedOrTransitWhStock = true;
      if (qty > EPS && !writable) hasUnwritableWhStock = true;

      const whProof = qty > EPS
        ? proveSourcesForWh({ p, whId: wid, qty, activeLogs, whBatches: wBatches, whSerials: wSerials, allStockDocs, allPlanLinks, allLandedAdj, enabledBooks, postedReversedKeys, defaultWh })
        : { ok: true, sources: [], sourceValue: 0, errors: [] };
      if (qty > EPS) {
        if (whProof.ok) totalProvenValue += whProof.sourceValue;
        else {
          allPositiveWhsProven = false;
          for (const e of whProof.errors) sourceProofErrors.push(`${wName}：${e}`);
        }
      }
      if (p.serial && qty > EPS && (!Number.isInteger(qty) || wSerials.length !== Math.round(qty))) {
        hasSerialMismatch = true;
      }

      // Check ALL pending misentry drafts on this warehouse (conservative P1-2 lock)
      let coveringDraft = null;
      if (whPendingDrafts.length > 0) {
        overlapPendingWhs.add(wid);
        const totalPendingQty = r4(whPendingDrafts.reduce((sum, d) => {
          return sum + (d.items || []).filter(i => i.productId === id).reduce((s2, i) => s2 + (Number(i.qty) || 0), 0);
        }, 0));
        if (whPendingDrafts.length > 1) {
          stalePendingErrors.push(`${wName} 存在 ${whPendingDrafts.length} 张重叠待审核纠错草稿（合计待审 ${totalPendingQty}，当前库存 ${qty}），请先驳回或作废多余草稿后再核对`);
        }
        for (const d of whPendingDrafts) {
          const dq = r4((d.items || []).filter(i => i.productId === id).reduce((s2, i) => s2 + (Number(i.qty) || 0), 0));
          const sync = whPendingDrafts.length === 1 && qty > EPS
            ? pendingDraftMatchesWh(d, id, wid, qty, p, wBatches, whProof)
            : { inSync: false, staleReason: qty <= EPS ? `当前仓库库存已为 ${qty}，但待审草稿仍待冲销 ${dq}` : '存在多张重叠待审草稿' };
          const dSummary = {
            id: d.id,
            no: d.no || d.id,
            wh: wid,
            whName: wName,
            date: d.date || '',
            qty: dq,
            sourceDocNos: d.misentryCorrection?.sourceDocNos || [],
            sourceLineKeys: extractDraftLineKeys(d, id),
            inSync: sync.inSync,
            staleReason: sync.staleReason,
          };
          existingDraftSummaries.push(dSummary);
          if (sync.inSync) coveringDraft = dSummary;
          else if (whPendingDrafts.length === 1) {
            stalePendingErrors.push(`${wName} 已有待审核纠错草稿 ${d.no}（待审 ${dq} ${p.unit || '件'}，当前 ${qty} ${p.unit || '件'}）：${sync.staleReason}；为防止待审超额叠加，禁止新增重叠草稿，请先审核、驳回或作废原草稿后再刷新预览`);
          }
        }
      }

      const unitCost = Number(p.cost || 0);
      whBreakdown.push({
        whId: wid,
        whName: wName,
        archived: !!wObj?.archived,
        systemTransit: !!wObj?.systemTransit,
        qty,
        unit: p.unit || '个',
        altUnitsText: altUnitsText(p, qty),
        value: canCost ? r2(qty * unitCost) : null,
        writable,
        batches: wBatches,
        serialCount: p.serial ? wSerials.length : 0,
        sources: whProof.sources.map(s => ({
          sourceType: s.sourceType,
          sourceDocId: s.sourceDocId,
          sourceDocNo: s.sourceDocNo,
          sourceDocType: s.sourceDocType,
          sourceDocDate: s.sourceDocDate,
          reversalKind: s.reversalKind,
          qty: s.qty,
          sourceUnitPrice: canCost ? s.sourceUnitPrice : null,
          batches: s.batches,
        })),
        pendingDraftNos: whPendingDrafts.map(d => d.no || d.id),
        coveredByDraft: coveringDraft ? { id: coveringDraft.id, no: coveringDraft.no, date: coveringDraft.date } : null,
      });

      const hasAnyPendingOutInWh = visStockDocs.some(d => d.dir === 'out' && d.status === '待审核' && (d.wh || defaultWh) === wid);
      if (qty > EPS && !coveringDraft && !hasAnyPendingOutInWh && whProof.ok && !wObj?.archived && !wObj?.systemTransit && writable) {
        plannedDraftWarehouses.push({
          whId: wid,
          whName: wName,
          qty,
          unit: p.unit || '个',
          sourceDocNos: [...new Set(whProof.sources.map(s => s.sourceDocNo).filter(Boolean))],
          lines: whProof.sources.map(s => ({
            productId: id,
            unit: p.unit || '个',
            qty: s.qty,
            batchAlloc: s.batchAlloc || [],
            serials: s.serials || [],
            sourceReversal: {
              sourceType: s.sourceType,
              sourceDocId: s.sourceDocId,
              sourceDocNo: s.sourceDocNo,
              sourceDocType: s.sourceDocType,
              sourceDocDate: s.sourceDocDate,
              sourceLineId: s.sourceLineId,
              sourceLogIds: s.sourceLogIds,
              reversalKind: s.reversalKind,
              sourceUnitPrice: s.sourceUnitPrice,
            },
          })),
        });
      }
    }

    const totalStockAny = r4(p.stock || 0);
    const hasAnyStock = nonZero(totalStockAny) || [...whStock.values()].some(nonZero) || prodBatches.length > 0;
    const hasPositiveStock = [...whStock.values()].some(v => v > EPS) || totalStockAny > EPS || prodBatches.some(b => b.qty > EPS);
    const hasAnyPendingStockDoc = relStockDocs.some(o => o.status === '待审核');
    const hasOpenCheckDoc = relChecks.some(c => !['已完成', '已过账', '已作废', '已驳回'].includes(c.status));

    // Value conservation check when all warehouses are visible & proven
    const valueErrors = [];
    if (!hasOutOfScopeStock && hasPositiveStock && allPositiveWhsProven && !hasNegativeStock) {
      const bookVal = r2(totalStockAny * Number(p.cost || 0));
      const srcVal = r2(totalProvenValue);
      if (Math.abs(srcVal - bookVal) > 0.05) {
        valueErrors.push(`原入库来源金额合计（${srcVal.toFixed(2)}）与当前账面库存价值（${bookVal.toFixed(2)}）不一致，请人工财务核对`);
      }
    }

    // Closed periods & financial/settlement blockers
    const closedPeriodHits = [];
    const settledHits = [];
    const checkDate = (colLabel, doc) => {
      const hit = closedHitForDate(doc?.date);
      if (hit) closedPeriodHits.push(`${docInScope(doc, readScope, defaultWh) ? (doc.no || colLabel) : colLabel}（期间 ${hit.start}～${hit.end}）`);
    };
    const allOrderChecks = [
      { col: 'purchases', kind: 'purchase', label: '采购单', arr: relPurchases },
      { col: 'purchaseReturns', kind: 'purchaseReturn', label: '采购退货单', arr: relPurchaseReturns },
      { col: 'sales', kind: 'sales', label: '销售单', arr: relSales },
      { col: 'salesReturns', kind: 'salesReturn', label: '销售退货单', arr: relSalesReturns },
    ];
    for (const grp of allOrderChecks) {
      for (const o of grp.arr) {
        checkDate(grp.label, o);
        const vis = docInScope(o, readScope, defaultWh);
        const tag = vis ? `${grp.label} ${o.no || o.id}` : `存在受限${grp.label}`;
        if ((Number(o.paid || 0) > 0.001) || (Number(o.received || 0) > 0.001)) {
          settledHits.push(`${tag}（已${grp.kind.startsWith('sales') ? '收' : '付'}款）`);
        }
        if (allPartyPayments.some(pp => pp.status !== '已作废' && (pp.orderId === o.id || (Array.isArray(pp.appliedOrders) && pp.appliedOrders.some(a => a.orderId === o.id))))) {
          settledHits.push(`${tag}（已有往来核销记录）`);
        }
        if (o.no && allFinance.some(f => f.ref === o.no)) settledHits.push(`${tag}（已有财务流水）`);
        if ((inInvoiceMap.get(`${grp.kind}|${o.id}`) || []).length) settledHits.push(`${tag}（已关联发票）`);
        if (postedVoucherKeys.has(`${grp.col}:${o.id}`)) settledHits.push(`${tag}（已生成已记账凭证）`);
        if (grp.col === 'purchases' && allLandedAdj.some(a => a.purchaseId === o.id && !a.isReversal && !a.reversedById && a.status !== '已作废')) {
          settledHits.push(`${tag}（已有到岸成本调整单）`);
        }
      }
    }
    for (const o of relStockDocs) {
      checkDate('出入库单', o);
      const vis = docInScope(o, readScope, defaultWh);
      const tag = vis ? `出入库单 ${o.no || o.id}` : '存在受限出入库单';
      if (o.no && allFinance.some(f => f.ref === o.no)) settledHits.push(`${tag}（已有财务流水）`);
      // A posted stock-in with a posted GL voucher is reversible ONLY if it's a standalone 期初入库/其他入库 (GL posts reversing entry),
      // so block vouchers for all other doc types or when a reversal voucher would be ambiguous
      if (postedVoucherKeys.has(`stockDocs:${o.id}`) && !(o.dir === 'in' && !o.srcOrderId && !o.productionOrderId && REVERSIBLE_IN_TYPES.has(o.type))) {
        settledHits.push(`${tag}（已生成已记账凭证）`);
      }
    }
    for (const o of relChecks) checkDate('盘点单', o);
    for (const o of relTransfers) checkDate('调拨单', o);
    for (const o of relGrain) checkDate('粮食收购单', o);

    const hasSalesOutDoc = relStockDocs.some(o => o.dir === 'out' && o.type === '销售出库');
    const hasSalesFlow = relSales.length > 0 || relSalesReturns.length > 0 || relDeliveries.length > 0 || hasSalesOutDoc;
    const hasPurchaseOrderFlow = relPurchases.length > 0 || relPurchaseReturns.length > 0;
    const hasDownstreamFlow = relProdOrders.length > 0 || relOutsource.length > 0 || relRepairs.length > 0
      || relMes.length > 0 || relGrain.length > 0 || relKits.length > 0 || relBomParents.length > 0
      || relTransfers.length > 0 || hasOpenCheckDoc || relPurchaseRequests.length > 0 || relPlanLinks.length > 0;

    const blockedReasons = [];
    const guidance = [];
    let category = 'manual_required';
    let recommendedAction = 'none';
    let allowedActions = [];
    const hasAnyRefOrLog = refs.length > 0 || activeLogs.length > 0;

    if (!hasAnyStock && !hasAnyRefOrLog && !hasOutOfScopeStock && !hasOutOfScopeDocs) {
      category = 'safe_delete';
      allowedActions = [
        ...(canDelete ? ['delete'] : []),
        ...(canArchive && !p.archived ? ['archive'] : []),
      ];
      recommendedAction = canDelete ? 'delete' : (canArchive && !p.archived ? 'archive' : 'none');
      if (!canDelete) blockedReasons.push('当前账号无「删除商品」权限，可改为归档停用');
    } else if (!hasAnyStock && !hasOutOfScopeStock && !hasAnyPendingStockDoc && !hasOpenCheckDoc) {
      if (p.archived) {
        category = 'already_archived';
        recommendedAction = 'none';
        allowedActions = [];
      } else {
        category = 'can_archive';
        allowedActions = canArchive ? ['archive'] : [];
        recommendedAction = canArchive ? 'archive' : 'none';
        if (!canArchive) blockedReasons.push('当前账号无「编辑商品」权限，无法归档停用');
        guidance.push('库存余额已为 0 且无待审核出入库单/未结盘点单，确认历史账目无误后可归档停用（完整保留原单据与历史报表）。');
      }
    } else {
      if (hasOutOfScopeStock) {
        blockedReasons.push('存在当前账号可见范围外的仓库库存，无法自动生成纠错草稿');
        guidance.push('请联系拥有全仓权限的管理员或对应仓库负责人核查处理。');
      }
      if (hasOutOfScopeDocs) {
        blockedReasons.push('存在当前账号可见范围外的关联单据或流水，需全范围核对');
        guidance.push('请联系拥有全仓权限的管理员核查跨仓关联记录。');
      }
      if (todayClosed) {
        blockedReasons.push(`当前业务日期 ${todayStr} 所在会计期间（${todayClosed.start}～${todayClosed.end}）已结账关闭`);
        guidance.push('请待财务开放新会计期间或由管理员按倒序反结账后再生成纠错草稿。');
      }
      if (closedPeriodHits.length) {
        blockedReasons.push(`关联历史单据处于已结账期间：${[...new Set(closedPeriodHits)].slice(0, 3).join('、')}`);
        guidance.push('已关账历史期间禁止自动冲改，请走财务红字冲销/期间调整流程。');
      }
      if (settledHits.length) {
        blockedReasons.push(`存在已结算/已收付款/已开票/已记账财务依赖：${[...new Set(settledHits)].slice(0, 3).join('、')}`);
        guidance.push('请先通过财务退款、往来核销撤销、红字发票或凭证冲销等正常财务流程处理。');
      }
      if (hasSalesFlow) {
        blockedReasons.push(`已发生销售业务（销售单 ${relSales.length} / 退货 ${relSalesReturns.length} / 销售出库 ${relStockDocs.filter(o => o.dir === 'out' && o.type === '销售出库').length}）`);
        guidance.push('请走正常销售退货、订单作废/更正或客户对账流程，不可直接冲销商品库存。');
      }
      if (hasPurchaseOrderFlow) {
        blockedReasons.push(`已关联采购订单/采购退货单（采购单 ${relPurchases.length} / 退货 ${relPurchaseReturns.length}）`);
        guidance.push('请先在「采购管理」核对采购单收货、退货与应付往来，通过采购退货或正常作废流程更正。');
      }
      if (hasDownstreamFlow) {
        const parts = [];
        if (relProdOrders.length) parts.push(`生产单 ${relProdOrders.length}`);
        if (relOutsource.length) parts.push(`外协单 ${relOutsource.length}`);
        if (relRepairs.length) parts.push(`维修单 ${relRepairs.length}`);
        if (relMes.length) parts.push(`MES工单 ${relMes.length}`);
        if (relGrain.length) parts.push(`粮食单 ${relGrain.length}`);
        if (relKits.length) parts.push(`套餐 ${relKits.length}`);
        if (relBomParents.length) parts.push(`父级BOM ${relBomParents.length}`);
        if (relTransfers.length) parts.push(`调拨单 ${relTransfers.length}`);
        if (hasOpenCheckDoc) parts.push('未结盘点单');
        if (relPurchaseRequests.length) parts.push(`采购申请 ${relPurchaseRequests.length}`);
        if (relPlanLinks.length) parts.push(`计划核销 ${relPlanLinks.length}`);
        blockedReasons.push(`存在下游业务依赖（${parts.join('、')}）`);
        guidance.push('请先在对应业务模块处理/撤销下游依赖后再进行库存纠错。');
      }
      if (otherPendingStockDocs.length || (hasAnyPendingStockDoc && existingMisentryDrafts.length === 0)) {
        blockedReasons.push('存在尚未审核的其他出入库单');
        guidance.push('请先在「库存管理 → 出入库单」审核、驳回或作废相关待审单据后再预览。');
      }
      if (hasNegativeStock) {
        blockedReasons.push('存在负库存或负批次余额');
        guidance.push('请先核对历史出入库顺序并通过盘点或正常补录纠正负库存。');
      }
      if (hasArchivedOrTransitWhStock) {
        blockedReasons.push('库存位于已停用仓库或系统在途仓');
        guidance.push('请先启用仓库或完成调拨/在途接收，再执行误录纠错。');
      }
      if (hasUnwritableWhStock) {
        blockedReasons.push('部分库存所在仓库当前账号无写入权限');
        guidance.push('请联系拥有对应仓库出库权限的人员或管理员处理。');
      }
      if (hasSerialMismatch) {
        blockedReasons.push('序列号在库明细数量与仓库账面库存不一致');
        guidance.push('请先在序列号管理核对在库序列号后再走正常出库纠错流程。');
      }
      if (stalePendingErrors.length) {
        blockedReasons.push(...stalePendingErrors);
        guidance.push('请先点击下方原待审草稿进行驳回或作废，再刷新预览生成与当前库存一致的新草稿。');
      }
      if (sourceProofErrors.length && !stalePendingErrors.length) {
        blockedReasons.push(...sourceProofErrors);
        guidance.push('仅支持对来源清晰且未消耗的「期初入库 / 其他入库」生成可追溯冲销草稿；其余情况请走原单据作废或人工纠正流程。');
      }
      if (valueErrors.length && !stalePendingErrors.length) {
        blockedReasons.push(...valueErrors);
        guidance.push('原入库单成本与当前账面库存价值不一致，请由财务人工核对纠正。');
      }

      if (blockedReasons.length > 0) {
        category = 'manual_required';
        recommendedAction = 'none';
        allowedActions = [];
      } else if (hasPositiveStock && plannedDraftWarehouses.length === 0 && existingDraftSummaries.length > 0) {
        category = 'pending_draft';
        recommendedAction = 'review_draft';
        allowedActions = [];
        guidance.push('已生成按原单据/原成本冲回的待审核「误录冲销」草稿，请点击单号审批记账；不计入消耗或正常出库，归零后可归档停用。');
      } else if (hasPositiveStock && plannedDraftWarehouses.length > 0) {
        if (!canDraftOut) {
          category = 'manual_required';
          blockedReasons.push('当前账号无「开出库单」权限，无法生成纠错出库草稿');
          guidance.push('请联系具备出库权限的仓管人员或管理员执行误录纠错。');
          recommendedAction = 'none';
          allowedActions = [];
        } else {
          category = 'draft_correction';
          recommendedAction = 'draft_out';
          allowedActions = ['draft_out'];
          if (existingDraftSummaries.length > 0) {
            guidance.push(`已有部分仓库存在一致的待审冲销草稿，本次仅补生成剩余 ${plannedDraftWarehouses.length} 个仓库的草稿，不会重叠超额。`);
          } else {
            guidance.push('将按原单据/原成本逐行生成待审核「误录冲销」草稿（期初→期初冲回，其他入库→误录入库冲销），审核记账后不计入虚假消耗或正常出库。');
          }
        }
      } else {
        category = 'manual_required';
        blockedReasons.push('当前库存状态无法自动生成纠错草稿，请人工核对');
        guidance.push('请在「库存管理」逐仓核对库存余额与流水后按正常业务流程处理。');
      }
    }

    digestEntries.push({
      id: p.id,
      sku: p.sku || '',
      archived: !!p.archived,
      stock: r4(p.stock || 0),
      wh: Object.entries(p.wh || {}).sort((a, b) => a[0].localeCompare(b[0])).map(([k, v]) => [k, r4(v)]),
      unit: p.unit || '',
      batch: !!p.batch,
      serial: !!p.serial,
      cost: r6(p.cost || 0),
      batches: prodBatches.map(b => [b.id, b.wh || '', b.no || '', r4(b.qty), b.expDate || '']).sort(),
      serials: prodSerials.map(s => [s.id, s.wh || '', s.sn || '', s.status || '']).sort(),
      activeLogIds: activeLogs.map(l => l.id).sort(),
      stockDocs: relStockDocs.map(o => [o.id, o.no, o.status, o.dir, o.type || '', o.wh || '', o.date || '', o.editedAt || '', o.approvedAt || '', extractDraftLineKeys(o, id)]).sort(),
      purchases: relPurchases.map(o => [o.id, o.status, o.date || '', r2(o.paid || 0)]).sort(),
      purchaseReturns: relPurchaseReturns.map(o => [o.id, o.status, o.date || '', r2(o.received || o.paid || 0)]).sort(),
      sales: relSales.map(o => [o.id, o.status, o.date || '', r2(o.received || o.paid || 0)]).sort(),
      salesReturns: relSalesReturns.map(o => [o.id, o.status, o.date || '', r2(o.paid || 0)]).sort(),
      checks: relChecks.map(o => [o.id, o.status, o.date || '']).sort(),
      transfers: relTransfers.map(o => [o.id, o.status, o.date || '']).sort(),
      postedMisentryCount,
      others: [relPurchaseRequests.length, relPlanLinks.length, relProdOrders.length, relOutsource.length, relRepairs.length, relMes.length, relGrain.length, relKits.length, relBomParents.length, relQuotations.length, relDeliveries.length, relContracts.length],
    });

    items.push({
      id: p.id,
      sku: p.sku || '',
      name: p.name || '',
      unit: p.unit || '个',
      archived: !!p.archived,
      batchMode: !!p.batch,
      serialMode: !!p.serial,
      category,
      stockTotal: readScope ? visibleStockTotal : totalStockAny,
      stockAltUnitsText: altUnitsText(p, readScope ? visibleStockTotal : totalStockAny),
      stockValue: canCost ? r2((readScope ? visibleStockTotal : totalStockAny) * Number(p.cost || 0)) : null,
      unitCost: canCost ? r4(p.cost || 0) : null,
      activeLogCount: readScope ? activeLogs.filter(l => readScope.has(l.wh || l.storeId || defaultWh)).length : activeLogs.length,
      refCount: readScope ? (visStockDocs.length + visPurchases.length + visPurchaseReturns.length + visSales.length + visSalesReturns.length + visChecks.length + visTransfers.length + visDeliveries.length + visGrain.length) : refs.length,
      hasOutOfScopeStock,
      hasOutOfScopeDocs,
      warehouses: whBreakdown,
      relatedDocs: {
        stockDocs: visStockDocs.map(o => ({ ...docSummaryLite(o, 'stockDocs'), isMisentryDraft: !!o.misentryCorrection })),
        purchases: visPurchases.map(o => docSummaryLite(o, 'purchases')),
        purchaseReturns: visPurchaseReturns.map(o => docSummaryLite(o, 'purchaseReturns')),
        sales: visSales.map(o => docSummaryLite(o, 'sales')),
        salesReturns: visSalesReturns.map(o => docSummaryLite(o, 'salesReturns')),
        checkDocs: visChecks.map(o => docSummaryLite(o, 'checkDocs')),
        transferDocs: visTransfers.map(o => docSummaryLite(o, 'transferDocs')),
        others: [
          ...(relQuotations.length ? [{ label: '报价单', count: relQuotations.length }] : []),
          ...(relPurchaseRequests.length ? [{ label: '采购申请', count: relPurchaseRequests.length }] : []),
          ...(relPlanLinks.length ? [{ label: '计划核销', count: relPlanLinks.length }] : []),
          ...(relDeliveries.length ? [{ label: '配送单', count: relDeliveries.length }] : []),
          ...(relContracts.length ? [{ label: '合同', count: relContracts.length }] : []),
          ...(relProdOrders.length ? [{ label: '生产单', count: relProdOrders.length }] : []),
          ...(relOutsource.length ? [{ label: '外协单', count: relOutsource.length }] : []),
          ...(relRepairs.length ? [{ label: '维修单', count: relRepairs.length }] : []),
          ...(relMes.length ? [{ label: 'MES工单', count: relMes.length }] : []),
          ...(relGrain.length ? [{ label: '粮食单', count: relGrain.length }] : []),
          ...(relKits.length ? [{ label: '套餐', count: relKits.length }] : []),
          ...(relBomParents.length ? [{ label: '父级BOM', count: relBomParents.length }] : []),
        ],
      },
      existingDrafts: existingDraftSummaries,
      closedPeriodHits: [...new Set(closedPeriodHits)],
      settledHits: [...new Set(settledHits)],
      blockedReasons: [...new Set(blockedReasons)],
      guidance: [...new Set(guidance)],
      recommendedAction,
      allowedActions,
      plannedDraftWarehouses,
    });
  }

  const previewToken = buildPreviewDigest({
    v: 2,
    today: todayStr,
    ids: [...uniqueIds].sort(),
    closedPeriods: closedPeriods.map(gp => [gp.bookId, gp.start, gp.end]).sort(),
    postedVouchers: [...postedVoucherKeys].sort(),
    entries: digestEntries.sort((a, b) => a.id.localeCompare(b.id)),
  });

  const summary = {
    total: items.length,
    safeDelete: items.filter(x => x.category === 'safe_delete').length,
    draftCorrection: items.filter(x => x.category === 'draft_correction').length,
    pendingDraft: items.filter(x => x.category === 'pending_draft').length,
    canArchive: items.filter(x => x.category === 'can_archive').length,
    alreadyArchived: items.filter(x => x.category === 'already_archived').length,
    manualRequired: items.filter(x => x.category === 'manual_required').length,
    notFound: items.filter(x => x.category === 'not_found').length,
  };

  return {
    previewToken,
    previewIds: uniqueIds,
    today: todayStr,
    canCost: !!canCost,
    permissions: { canDelete: !!canDelete, canArchive: !!canArchive, canDraftOut: !!canDraftOut },
    summary,
    items,
  };
}

function verifyMisentryDraftForApproval({ doc, deps }) {
  const { get, list, defaultWh } = deps;
  const whId = doc.wh || defaultWh;
  if (!doc || !doc.misentryCorrection) return { ok: true };
  if (doc.misentryCorrection.mode !== 'source_reversal_draft') {
    return { ok: false, message: '旧版未绑定原入库来源的纠错草稿已停用过账，请驳回或作废后重新预览生成「误录冲销」草稿' };
  }
  const allStockDocs = list('stockDocs') || [];
  const allStockLogs = list('stockLogs') || [];
  const allBatches = list('batches') || [];
  const allSerials = list('serials') || [];
  const allPlanLinks = list('planReceiptLinks') || [];
  const allLandedAdj = list('landedCostAdjustments') || [];
  const enabledBooks = (list('glBooks') || []).filter(b => b.enabled !== false);
  const postedReversedKeys = collectPostedReversedKeys(allStockDocs.filter(d => d.id !== doc.id));

  // Verify no other pending misentry draft overlaps the same (wh, product)
  const prodIds = [...new Set((doc.items || []).map(i => i.productId).filter(Boolean))];
  for (const pid of prodIds) {
    const p = get('products', pid);
    if (!p) return { ok: false, message: '草稿关联商品不存在或已被删除' };
    const docLines = (doc.items || []).filter(i => i.productId === pid);
    const docQty = r4(docLines.reduce((a, i) => a + (Number(i.qty) || 0), 0));
    const curWhQty = r4((p.wh && p.wh[whId] != null) ? p.wh[whId] : (whId === defaultWh && !p.wh ? p.stock : 0));
    if (roundDiff(curWhQty, docQty) < -1e-6) {
      return { ok: false, message: `「${p.name}」当前仓库库存（${curWhQty}）小于待冲销数量（${docQty}），禁止扣成负库存` };
    }
    const otherPending = allStockDocs.some(d => d.id !== doc.id && d.dir === 'out' && d.status === '待审核' && (d.wh || defaultWh) === whId && (d.items || []).some(i => i.productId === pid));
    if (otherPending) {
      return { ok: false, message: `「${p.name}」存在其他待审核出库/纠错草稿，请先核对处理后再审批` };
    }
    // Check no new sales/PO/transfer/production/settlement blockers appeared
    if (list('sales').some(o => o.status !== '已作废' && (o.items || []).some(i => i.productId === pid))) {
      return { ok: false, message: `「${p.name}」已产生销售单据，不能直接冲销` };
    }
    if (list('purchases').some(o => o.status !== '已作废' && (o.items || []).some(i => i.productId === pid))) {
      return { ok: false, message: `「${p.name}」已产生采购订单，请走采购流程处理` };
    }
    if (list('salesReturns').some(o => o.status !== '已作废' && (o.items || []).some(i => i.productId === pid)) ||
        list('purchaseReturns').some(o => o.status !== '已作废' && (o.items || []).some(i => i.productId === pid))) {
      return { ok: false, message: `「${p.name}」已产生退货单据，不能直接冲销` };
    }
    if (list('transferDocs').some(o => o.status !== '已作废' && (o.items || []).some(i => i.productId === pid))) {
      return { ok: false, message: `「${p.name}」已产生调拨单，不能直接冲销` };
    }
    if (list('productionOrders').some(o => o.status !== '已取消' && (o.productId === pid || (o.bomSnapshot || []).some(l => l.productId === pid)))) {
      return { ok: false, message: `「${p.name}」已关联生产订单，不能直接冲销` };
    }
    // Re-run exact source proof on current live state
    const activeLogs = allStockLogs.filter(l => l.productId === pid && !l.voided);
    const wBatches = allBatches.filter(b => b.productId === pid && (b.wh || defaultWh) === whId && nonZero(b.qty));
    const wSerials = allSerials.filter(s => s.productId === pid && (s.wh || defaultWh) === whId && s.status === '在库');
    const proof = proveSourcesForWh({ p, whId, qty: curWhQty, activeLogs, whBatches: wBatches, whSerials: wSerials, allStockDocs, allPlanLinks, allLandedAdj, enabledBooks, postedReversedKeys, defaultWh });
    if (!proof.ok) {
      return { ok: false, message: `「${p.name}」审批前来源复核失败：${proof.errors[0] || '库存来源已变化'}` };
    }
    const sync = pendingDraftMatchesWh(doc, pid, whId, curWhQty, p, wBatches, proof);
    if (!sync.inSync) {
      return { ok: false, message: `「${p.name}」${sync.staleReason}` };
    }
    // Confirm each draft item's sourceUnitPrice still matches live proof
    for (const ln of docLines) {
      const sr = ln.sourceReversal;
      const k = sourceLineKeyOf(sr);
      const live = proof.sources.find(s => sourceLineKeyOf(s) === k);
      if (!live || Math.abs(r6(live.sourceUnitPrice) - r6(sr?.sourceUnitPrice)) > 1e-6) {
        return { ok: false, message: `「${p.name}」原入库来源单价已变化，请驳回/作废后重新预览` };
      }
      if (live.reversalKind !== sr?.reversalKind) {
        return { ok: false, message: `「${p.name}」原入库冲销口径不一致，请驳回/作废后重新预览` };
      }
    }
  }
  return { ok: true };
}

function roundDiff(a, b) {
  return r4((Number(a) || 0) - (Number(b) || 0));
}

module.exports = {
  analyzeProductsForMisentry,
  buildPreviewDigest,
  verifyMisentryDraftForApproval,
  REVERSIBLE_IN_TYPES,
};
