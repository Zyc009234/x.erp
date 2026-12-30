'use strict';

const crypto = require('crypto');

const EPS = 1e-9;

function r4(n) {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 10000) / 10000 : 0;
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

function pendingMisentryCoversWh(draft, productId, whId, qty, p, activeBatches, inStockSerials) {
  if (!draft || draft.dir !== 'out' || draft.status !== '待审核' || !draft.misentryCorrection) return false;
  if ((draft.wh || '') !== whId) return false;
  const lines = (draft.items || []).filter(i => i && i.productId === productId);
  if (!lines.length) return false;
  const sumQty = r4(lines.reduce((a, i) => a + (Number(i.qty) || 0), 0));
  if (Math.abs(sumQty - r4(qty)) > 1e-6) return false;
  if (p?.batch && activeBatches.length > 0) {
    const need = new Map();
    for (const b of activeBatches) need.set(b.id, r4((need.get(b.id) || 0) + b.qty));
    const got = new Map();
    for (const ln of lines) {
      for (const a of (Array.isArray(ln.batchAlloc) ? ln.batchAlloc : [])) {
        got.set(a.id, r4((got.get(a.id) || 0) + (Number(a.qty) || 0)));
      }
    }
    if (need.size !== got.size) return false;
    for (const [bid, bq] of need) {
      if (Math.abs((got.get(bid) || 0) - bq) > 1e-6) return false;
    }
  }
  if (p?.serial && inStockSerials.length > 0) {
    const needSn = new Set(inStockSerials.map(s => s.sn));
    const gotSn = new Set(lines.flatMap(ln => Array.isArray(ln.serials) ? ln.serials : []));
    if (needSn.size !== gotSn.size) return false;
    for (const sn of needSn) if (!gotSn.has(sn)) return false;
  }
  return true;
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

    // Find all active related documents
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

    // Scope checks (never leak out-of-scope details!)
    let hasOutOfScopeStock = false;
    let hasOutOfScopeDocs = false;
    const allWhIdsForProd = new Set([...whStock.keys(), ...prodBatches.map(b => b.wh || defaultWh), ...prodSerials.map(s => s.wh || defaultWh)]);
    for (const wid of allWhIdsForProd) {
      if (readScope && !readScope.has(wid)) {
        hasOutOfScopeStock = true;
      }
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

    // Out-of-scope check for logs (wh field)
    if (readScope) {
      for (const l of activeLogs) {
        const lw = l.wh || l.storeId || defaultWh;
        if (!readScope.has(lw)) { hasOutOfScopeDocs = true; break; }
      }
      if (relProdOrders.length || relOutsource.length || relRepairs.length || relMes.length || relPurchaseRequests.length || relPlanLinks.length || relQuotations.length || relContracts.length) {
        // Check if any doc with wh/storeId is outside readScope
        for (const arr of [relPurchaseRequests, relQuotations, relContracts]) {
          for (const d of arr) {
            if ((d.storeId || d.wh) && !readScope.has(d.storeId || d.wh)) hasOutOfScopeDocs = true;
          }
        }
      }
    }

    // Partition visible stockDocs
    const existingMisentryDrafts = visStockDocs.filter(o => o.dir === 'out' && o.status === '待审核' && o.misentryCorrection);
    const otherPendingStockDocs = visStockDocs.filter(o => o.status === '待审核' && !existingMisentryDrafts.includes(o));
    const postedStockDocs = visStockDocs.filter(o => o.status === '正常');

    // Warehouse breakdown (strictly visible warehouses only)
    const whBreakdown = [];
    const plannedDraftWarehouses = [];
    let hasNegativeStock = false;
    let hasArchivedOrTransitWhStock = false;
    let hasUnwritableWhStock = false;
    let hasSerialMismatch = false;
    let visibleStockTotal = 0;

    for (const wid of [...allWhIdsForProd].sort()) {
      const qty = r4(whStock.get(wid) || 0);
      const wBatches = prodBatches
        .filter(b => (b.wh || defaultWh) === wid)
        .sort((a, b) => String(a.expDate || '9999-12-31').localeCompare(String(b.expDate || '9999-12-31')) || String(a.no || '').localeCompare(String(b.no || '')))
        .map(b => ({ id: b.id, no: b.no || '', qty: r4(b.qty), prodDate: b.prodDate || '', expDate: b.expDate || '' }));
      const wSerials = prodSerials.filter(s => (s.wh || defaultWh) === wid);

      if (readScope && !readScope.has(wid)) continue;
      if (!nonZero(qty) && !wBatches.length && !wSerials.length) continue;

      const wObj = whMap.get(wid);
      const writable = !writeScope || writeScope.has(wid);
      visibleStockTotal = r4(visibleStockTotal + qty);
      if (qty < -EPS) hasNegativeStock = true;
      if (wBatches.some(b => b.qty < -EPS)) hasNegativeStock = true;
      if (qty > EPS && (wObj?.archived || wObj?.systemTransit)) hasArchivedOrTransitWhStock = true;
      if (qty > EPS && !writable) hasUnwritableWhStock = true;

      const coveringDraft = qty > EPS ? existingMisentryDrafts.find(d => pendingMisentryCoversWh(d, id, wid, qty, p, wBatches, wSerials)) : null;
      const pendingDraftNos = existingMisentryDrafts.filter(d => (d.wh || defaultWh) === wid).map(d => d.no || d.id);

      let serialOk = true;
      if (p.serial && qty > EPS) {
        if (!Number.isInteger(qty) || wSerials.length !== Math.round(qty)) {
          serialOk = false;
          hasSerialMismatch = true;
        }
      }

      const unitCost = Number(p.cost || 0);
      whBreakdown.push({
        whId: wid,
        whName: wObj?.name || wid,
        archived: !!wObj?.archived,
        systemTransit: !!wObj?.systemTransit,
        qty,
        unit: p.unit || '个',
        altUnitsText: altUnitsText(p, qty),
        value: canCost ? r2(qty * unitCost) : null,
        writable,
        batches: wBatches,
        serialCount: p.serial ? wSerials.length : 0,
        pendingDraftNos,
        coveredByDraft: coveringDraft ? { id: coveringDraft.id, no: coveringDraft.no, date: coveringDraft.date } : null,
      });

      if (qty > EPS && !coveringDraft && !wObj?.archived && !wObj?.systemTransit && writable && serialOk) {
        plannedDraftWarehouses.push({
          whId: wid,
          whName: wObj?.name || wid,
          qty,
          unit: p.unit || '个',
          batchAlloc: p.batch && wBatches.length ? wBatches.map(b => ({ id: b.id, no: b.no, expDate: b.expDate || '', qty: b.qty })) : [],
          serials: p.serial ? wSerials.map(s => s.sn) : [],
          sourceDocNos: postedStockDocs.filter(d => (d.wh || defaultWh) === wid).map(d => d.no || d.id),
        });
      }
    }

    const totalStockAny = r4(p.stock || 0);
    const hasPositiveStock = [...whStock.values()].some(v => v > EPS) || totalStockAny > EPS || prodBatches.some(b => b.qty > EPS);
    const hasAnyStock = nonZero(totalStockAny) || [...whStock.values()].some(nonZero) || prodBatches.length > 0;
    const hasAnyPendingStockDoc = relStockDocs.some(o => o.status === '待审核');
    const hasOpenCheckDoc = relChecks.some(c => !['已完成', '已过账', '已作废', '已驳回'].includes(c.status));

    // Check closed periods & financial/settlement blockers (evaluate across all non-void related docs so server never misses an out-of-scope closed period)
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
        if (o.no && allFinance.some(f => f.ref === o.no)) {
          settledHits.push(`${tag}（已有财务流水）`);
        }
        const invs = inInvoiceMap.get(`${grp.kind}|${o.id}`) || [];
        if (invs.length) settledHits.push(`${tag}（已关联发票）`);
        if (postedVoucherKeys.has(`${grp.col}:${o.id}`)) {
          settledHits.push(`${tag}（已生成已记账凭证）`);
        }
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
      if (postedVoucherKeys.has(`stockDocs:${o.id}`)) settledHits.push(`${tag}（已生成已记账凭证）`);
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

    // Classify status, blockers & allowed actions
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
        if (hasOpenCheckDoc) parts.push(`未结盘点单`);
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

      if (blockedReasons.length > 0) {
        category = 'manual_required';
        recommendedAction = 'none';
        allowedActions = [];
      } else if (hasPositiveStock && plannedDraftWarehouses.length === 0 && existingMisentryDrafts.length > 0) {
        category = 'pending_draft';
        recommendedAction = 'review_draft';
        allowedActions = [];
        guidance.push('已生成待审核纠错草稿，请点击草稿单号经既有审批流程「审核通过」记账；余额归零后再重新预览执行归档停用。');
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
          if (existingMisentryDrafts.length > 0) {
            guidance.push(`已有部分仓库存在待审纠错草稿，本次仅补生成剩余 ${plannedDraftWarehouses.length} 个仓库的草稿，不会重复记账。`);
          } else {
            guidance.push('将按仓库/批次生成「待审核」其他出库纠错草稿，绝不直接扣库或作废原单；审核记账且余额归零后可归档停用。');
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
      cost: r4(p.cost || 0),
      batches: prodBatches.map(b => [b.id, b.wh || '', b.no || '', r4(b.qty), b.expDate || '']).sort(),
      serials: prodSerials.map(s => [s.id, s.wh || '', s.sn || '', s.status || '']).sort(),
      activeLogIds: activeLogs.map(l => l.id).sort(),
      stockDocs: relStockDocs.map(o => [o.id, o.no, o.status, o.dir, o.wh || '', o.date || '', o.editedAt || '', o.approvedAt || '']).sort(),
      purchases: relPurchases.map(o => [o.id, o.status, o.date || '', r2(o.paid || 0)]).sort(),
      purchaseReturns: relPurchaseReturns.map(o => [o.id, o.status, o.date || '', r2(o.received || o.paid || 0)]).sort(),
      sales: relSales.map(o => [o.id, o.status, o.date || '', r2(o.received || o.paid || 0)]).sort(),
      salesReturns: relSalesReturns.map(o => [o.id, o.status, o.date || '', r2(o.paid || 0)]).sort(),
      checks: relChecks.map(o => [o.id, o.status, o.date || '']).sort(),
      transfers: relTransfers.map(o => [o.id, o.status, o.date || '']).sort(),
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
      existingDrafts: existingMisentryDrafts.map(d => ({
        id: d.id,
        no: d.no || d.id,
        wh: d.wh || defaultWh,
        whName: whMap.get(d.wh || defaultWh)?.name || (d.wh || defaultWh),
        date: d.date || '',
        qty: r4((d.items || []).filter(i => i.productId === id).reduce((a, i) => a + (Number(i.qty) || 0), 0)),
      })),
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
    v: 1,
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

module.exports = { analyzeProductsForMisentry, buildPreviewDigest };
