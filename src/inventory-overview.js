'use strict';

// 通用采购与库存经营概况统计引擎（5A 核心版 + 5B 增强版）
// 纯只读聚合计算：复用 #123 采购计划核销、收发存期末结存、统一分类解析与多仓库数据隔离。
function createInventoryOverview(deps) {
  const {
    list, get, getMeta, fail, str, today, round2, round4, round6,
    DEFAULT_WH, userWhScope, userStoreScope, resolveUserWhPolicy, seesCost,
    prepareMaterialData, computeMaterialSummary, compareTopCatNatural,
    resolveServerCategory, buildServerCategoryContext,
    prAllowedInScope, prLineAllowedInScope,
  } = deps;

  const cache = new Map();
  let cacheEpoch = 1;
  function clearCache() { cache.clear(); cacheEpoch++; }

  const PURCHASE_RECEIPT_TYPES = new Set(['采购入库', '采购到货', '外购入库']);
  const EXCLUDE_CONSUME_TYPES = new Set(['调拨出库', '货位移位', '采购退货', '盘亏出库', '期初冲回', '误录冲销', '误录入库冲销']);

  const addUnitMap = (m, unit, qty) => {
    const u = String(unit || '件').trim() || '件';
    const q = round4((m.get(u) || 0) + (+qty || 0));
    if (Math.abs(q) > 1e-8) m.set(u, q);
    else m.delete(u);
  };
  const fmtUnitMap = m => {
    const entries = [...m.entries()].filter(([, q]) => Math.abs(q) > 1e-8)
      .sort((a, b) => a[0].localeCompare(b[0], 'zh-CN'));
    if (!entries.length) return { mixed: false, units: [], text: '0', breakdown: [] };
    const breakdown = entries.map(([unit, qty]) => ({ unit, qty: round4(qty) }));
    return {
      mixed: entries.length > 1,
      units: entries.map(([u]) => u),
      text: entries.map(([u, q]) => `${round4(q)} ${u}`).join(' / '),
      breakdown,
    };
  };
  const monthsBetween = (from, to) => {
    const out = [];
    const fy = Number(String(from).slice(0, 4)), fm = Number(String(from).slice(5, 7));
    const ty = Number(String(to).slice(0, 4)), tm = Number(String(to).slice(5, 7));
    if (!fy || !fm || !ty || !tm) return [today().slice(0, 7)];
    let y = fy, m = fm, guard = 0;
    while ((y < ty || (y === ty && m <= tm)) && guard < 120) {
      out.push(`${y}-${String(m).padStart(2, '0')}`);
      m++;
      if (m > 12) { m = 1; y++; }
      guard++;
    }
    return out;
  };
  const firstSubmitInfo = pr => {
    const hist = Array.isArray(pr?.history) ? pr.history : [];
    let best = '';
    for (const h of hist) {
      if (!h) continue;
      const act = String(h.action || h.type || '').toLowerCase();
      if (act === 'submit' || act === '提交' || act === '提交审核') {
        const ts = String(h.at || h.time || h.date || '').slice(0, 10);
        if (/^\d{4}-\d{2}-\d{2}$/.test(ts) && (!best || ts < best)) best = ts;
      }
    }
    if (best) return { date: best, estimated: false };
    const fallback = String(pr?.date || '').slice(0, 10);
    return { date: /^\d{4}-\d{2}-\d{2}$/.test(fallback) ? fallback : '', estimated: true };
  };
  const isPurchaseReceiptDoc = d => {
    if (!d || d.status !== '正常' || d.dir !== 'in') return false;
    if (d.srcOrderKind === 'purchase') return true;
    return PURCHASE_RECEIPT_TYPES.has(String(d.type || '').trim());
  };
  const isPurchaseReturnDoc = d => {
    if (!d || d.status !== '正常' || d.dir !== 'out') return false;
    return d.srcOrderKind === 'purchaseReturn' || String(d.type || '').trim() === '采购退货';
  };
  const isConsumptionDoc = d => {
    if (!d || d.status !== '正常' || d.dir !== 'out') return false;
    if (d.misentryCorrection) return false;
    if (d.srcOrderKind === 'purchaseReturn' || d.srcOrderKind === 'transfer') return false;
    if (EXCLUDE_CONSUME_TYPES.has(String(d.type || '').trim())) return false;
    return true;
  };
  // P1-I2: 确定性最大余数法（Hamilton）整分分摊，保证各行/各需求单位之和严格等于总分值（不出现 1 分拆成 1+1 分）
  const splitCentsByWeights = (totalCents, weights) => {
    const n = Array.isArray(weights) ? weights.length : 0;
    if (n === 0) return [];
    const target = Math.round(Number(totalCents) || 0);
    if (n === 1) return [target];
    const sign = target < 0 ? -1 : 1;
    const absTarget = Math.abs(target);
    const wArr = weights.map(w => Math.max(0, Number(w) || 0));
    const wSum = wArr.reduce((s, w) => s + w, 0);
    if (!(wSum > 0)) {
      const base = Math.floor(absTarget / n);
      let rem = absTarget - base * n;
      return wArr.map(() => sign * (base + (rem-- > 0 ? 1 : 0)));
    }
    const floors = [];
    const rems = [];
    let used = 0;
    for (let i = 0; i < n; i++) {
      const exact = (absTarget * wArr[i]) / wSum;
      const fl = Math.floor(exact + 1e-12);
      floors.push(fl);
      rems.push({ i, rem: exact - fl });
      used += fl;
    }
    let left = absTarget - used;
    rems.sort((a, b) => (b.rem - a.rem) || (a.i - b.i));
    for (let k = 0; k < left && k < n; k++) {
      floors[rems[k].i]++;
    }
    return floors.map(c => (c === 0 ? 0 : sign * c));
  };
  const docSkuAllocCache = new WeakMap();
  // P1-I2: 整单/SKU 级统一成本分摊（禁止逐行混用精确匹配与均价），保证整单 SKU 金额守恒到分
  const allocateDocSkuCents = (d, pid, prodMap, logCostByDoc) => {
    let byPid = docSkuAllocCache.get(d);
    if (!byPid) {
      byPid = new Map();
      docSkuAllocCache.set(d, byPid);
    }
    if (byPid.has(pid)) return byPid.get(pid);
    const allSameSku = (d.items || []).filter(x => x && x.productId === pid);
    if (!allSameSku.length) {
      const empty = { cents: [], estimated: false, totalCents: 0 };
      byPid.set(pid, empty);
      return empty;
    }
    const qtys = allSameSku.map(x => Math.max(0, round4(+x.qty || 0)));
    if (allSameSku.every(x => x.costCents != null)) {
      const cents = allSameSku.map(x => Math.round(Number(x.costCents) || 0));
      const res = { cents, estimated: false, totalCents: cents.reduce((s, c) => s + c, 0) };
      byPid.set(pid, res);
      return res;
    }
    const lc = logCostByDoc.get(`${d.no}|${pid}`);
    if (lc && lc.qty > 0) {
      const totalCents = Math.round(Number(lc.amt || 0) * 100);
      const totalLineQty = qtys.reduce((s, q) => s + q, 0);
      const effTotalCents = Math.abs(totalLineQty - lc.qty) <= 1e-6
        ? totalCents
        : Math.round((Number(lc.amt || 0) / lc.qty) * totalLineQty * 100);
      if (allSameSku.length === 1) {
        const res = { cents: [effTotalCents], estimated: false, totalCents: effTotalCents };
        byPid.set(pid, res);
        return res;
      }
      const entries = Array.isArray(lc.entries) ? lc.entries.filter(e => e && e.qty > 0) : [];
      // 1) 全行具备唯一稳定 stockLineId 匹配
      if (allSameSku.every(x => !!x.lineId) && entries.length >= allSameSku.length) {
        const usedIdx = new Set();
        const matched = [];
        let ok = true;
        for (const x of allSameSku) {
          const ei = entries.findIndex((e, idx) => !usedIdx.has(idx) && e.stockLineId && e.stockLineId === x.lineId);
          if (ei < 0) { ok = false; break; }
          usedIdx.add(ei);
          matched.push(entries[ei]);
        }
        if (ok) {
          const rawCents = matched.map(e => Math.round(Number(e.amt || 0) * 100));
          const sumRaw = rawCents.reduce((s, c) => s + c, 0);
          const cents = sumRaw === effTotalCents ? rawCents : splitCentsByWeights(effTotalCents, rawCents.map(c => Math.max(0, c)));
          const res = { cents, estimated: false, totalCents: effTotalCents };
          byPid.set(pid, res);
          return res;
        }
      }
      // 2) 严格位置与数量全部一一对应（任一行不匹配即整体回退，严禁混用精确匹配与均价）
      if (entries.length === allSameSku.length && allSameSku.every((x, idx) => Math.abs(entries[idx].qty - qtys[idx]) <= 1e-6)) {
        const rawCents = entries.map(e => Math.round(Number(e.amt || 0) * 100));
        const sumRaw = rawCents.reduce((s, c) => s + c, 0);
        const cents = sumRaw === effTotalCents ? rawCents : splitCentsByWeights(effTotalCents, rawCents.map(c => Math.max(0, c)));
        const res = { cents, estimated: false, totalCents: effTotalCents };
        byPid.set(pid, res);
        return res;
      }
      // 3) 全行显式金额之和与过账日志总额守恒
      const explicitAmts = allSameSku.map((x, idx) => {
        const qx = qtys[idx];
        if (x.costCents != null) return Number(x.costCents) / 100;
        if (x.price != null && Number.isFinite(+x.price) && +x.price > 0) return qx * (+x.price);
        if (x.cost != null && Number.isFinite(+x.cost) && +x.cost > 0) return qx * (+x.cost);
        return NaN;
      });
      if (explicitAmts.every(a => Number.isFinite(a) && a >= 0)) {
        const expSum = explicitAmts.reduce((s, a) => s + a, 0);
        if (Math.abs(expSum - Number(lc.amt || 0)) <= 0.02) {
          const cents = splitCentsByWeights(effTotalCents, explicitAmts);
          const res = { cents, estimated: false, totalCents: effTotalCents };
          byPid.set(pid, res);
          return res;
        }
      }
      // 4) 历史无稳定行标识/顺序不一致：统一按整单 SKU 日志总额与数量权重做 Hamilton 分币，金额严格守恒到分
      const entryPrices = entries.map(e => e.amt / e.qty);
      const entriesDistinct = entryPrices.length > 1 && (Math.max(...entryPrices) - Math.min(...entryPrices) > 0.005);
      const cents = splitCentsByWeights(effTotalCents, qtys);
      const res = { cents, estimated: entriesDistinct || entries.length !== allSameSku.length, totalCents: effTotalCents };
      byPid.set(pid, res);
      return res;
    }
    const p = prodMap.get(pid);
    const cents = allSameSku.map((x, idx) => {
      const qx = qtys[idx];
      if (x.price != null && Number.isFinite(+x.price) && +x.price > 0) return Math.round(qx * (+x.price) * 100);
      if (x.cost != null && Number.isFinite(+x.cost) && +x.cost > 0) return Math.round(qx * (+x.cost) * 100);
      return Math.round(qx * Number(p?.cost || 0) * 100);
    });
    const res = { cents, estimated: false, totalCents: cents.reduce((s, c) => s + c, 0) };
    byPid.set(pid, res);
    return res;
  };
  const docItemAmount = (d, it, prodMap, logCostByDoc, skuLineIdx = 0, onEstimate = null) => {
    const alloc = allocateDocSkuCents(d, it.productId, prodMap, logCostByDoc);
    if (alloc.estimated && typeof onEstimate === 'function') onEstimate();
    return round2((alloc.cents[skuLineIdx] ?? 0) / 100);
  };

  function resolvePrLineWh(pr, it, whById, whsByDu) {
    if (it?.wh && whById.has(it.wh)) return { whId: it.wh, unattributed: false };
    const lDuId = it?.demandUnitId || '';
    if (lDuId) {
      const mapped = whsByDu.get(lDuId) || [];
      if (mapped.length === 1) return { whId: mapped[0].id, unattributed: false };
      if (mapped.length > 1) return { whId: '', unattributed: true, reason: 'demand_unit_multi_wh' };
    }
    if (pr?.wh && whById.has(pr.wh)) return { whId: pr.wh, unattributed: false };
    if (pr?.salesSource?.wh && whById.has(pr.salesSource.wh)) return { whId: pr.salesSource.wh, unattributed: false };
    const hDuId = pr?.demandUnitId || '';
    if (hDuId) {
      const mapped = whsByDu.get(hDuId) || [];
      if (mapped.length === 1) return { whId: mapped[0].id, unattributed: false };
      if (mapped.length > 1) return { whId: '', unattributed: true, reason: 'demand_unit_multi_wh' };
    }
    if (pr?.storeId && whById.has(pr.storeId)) return { whId: pr.storeId, unattributed: false };
    return { whId: '', unattributed: true, reason: 'no_wh_binding' };
  }

  function computeInventoryOverview(ctx, rawQuery = {}) {
    const qget = k => (rawQuery?.get ? rawQuery.get(k) : rawQuery?.[k]) || '';
    const td = today();
    const from = /^\d{4}-\d{2}-\d{2}$/.test(qget('from')) ? qget('from') : (td.slice(0, 7) + '-01');
    const to = /^\d{4}-\d{2}-\d{2}$/.test(qget('to')) ? qget('to') : td;
    if (from > to) fail('开始日期不能晚于结束日期', 400);
    const rawWh = str(qget('warehouseIds') || qget('wh'), 500);
    const reqWhIds = rawWh ? [...new Set(rawWh.split(',').map(s => s.trim()).filter(Boolean))] : [];
    const demandUnitId = str(qget('demandUnitId'), 64);
    const category = str(qget('category'), 130);
    const planScope = qget('planScope') === 'period' ? 'period' : 'cumulative';
    const view = qget('view') === 'summary' ? 'summary' : 'full';

    const whPol = resolveUserWhPolicy ? resolveUserWhPolicy(ctx) : { explicit: false, mode: 'all', allowedSet: null, defaultWh: '' };
    const whScope = userWhScope(ctx);
    const storeScope = userStoreScope(ctx);
    const isAdmin = ctx.user?.role === 'admin';
    const hideAll = !!getMeta('settings', {}).hideStockDocPrice && !isAdmin;
    const canCost = !hideAll && seesCost(ctx.perms);

    // 校验请求的仓库均已授权
    for (const wid of reqWhIds) {
      if (whScope && !whScope.has(wid)) fail('无权查看未授权仓库的数据', 403);
    }

    // 轻量缓存键（仅针对同一账套、用户、权限与参数；任何变更会 clearCache）
    const cacheKey = [
      cacheEpoch, ctx.user?.id || 'anon', isAdmin ? '1' : '0', canCost ? 'C' : 'N',
      from, to, reqWhIds.join('|'), demandUnitId, category, planScope, view,
    ].join('::');
    const cached = cache.get(cacheKey);
    if (cached && (Date.now() - cached.at) < 10000) return cached.data;

    const allWhs = list('warehouses').filter(w => w && !w.systemTransit);
    const whById = new Map(allWhs.map(w => [w.id, w]));
    const whsByDu = new Map();
    for (const w of allWhs) {
      if (!w.demandUnitId || w.archived) continue;
      const arr = whsByDu.get(w.demandUnitId) || [];
      arr.push(w); whsByDu.set(w.demandUnitId, arr);
    }
    const authWhs = allWhs.filter(w => !w.archived && (!whScope || whScope.has(w.id)));
    const authWhSet = new Set(authWhs.map(w => w.id));
    const effectiveWhSet = reqWhIds.length
      ? new Set(reqWhIds.filter(id => authWhSet.has(id) || whById.has(id)))
      : (whScope ? new Set(whScope) : null);
    const singleWh = reqWhIds.length === 1 ? reqWhIds[0] : '';

    // 无任何仓库权限（mode === 'none'）直接返回严格空结构
    if (whScope && whScope.size === 0) {
      const empty = {
        scope: { from, to, whIds: [], demandUnitId, category, planScope, restricted: true, mode: 'none', authorizedWarehouses: [] },
        permissions: { canCost, canExport: isAdmin || ctx.perms.has('inv.export') || ctx.perms.has('reports') },
        kpis: {
          planSubmitted: { docCount: 0, lineCount: 0, approvedLines: 0, pendingApprovalLines: 0, rejectedOrCancelledLines: 0, qtyByUnit: fmtUnitMap(new Map()), estAmount: canCost ? 0 : null },
          purchaseReceipt: { docCount: 0, lineCount: 0, skuCount: 0, qtyByUnit: fmtUnitMap(new Map()), amount: canCost ? 0 : null, returnDocs: 0, returnQtyByUnit: fmtUnitMap(new Map()), returnAmount: canCost ? 0 : null, netQtyByUnit: fmtUnitMap(new Map()), netAmount: canCost ? 0 : null },
          planPending: { lineCount: 0, partialLines: 0, unarrivedLines: 0, overdueLines: 0, crossWhRestrictedLines: 0, remainingQtyByUnit: fmtUnitMap(new Map()), overQtyByUnit: fmtUnitMap(new Map()) },
          rates: { execRate: null, poArrivalRate: null, completionRate: null, skuCompletionRate: null },
          endingStock: { skuCount: 0, negativeSkuCount: 0, lowStockCount: 0, qtyByUnit: fmtUnitMap(new Map()), endingValue: canCost ? 0 : null, isToday: to >= td },
        },
        byWarehouse: [], byWarehouseTotal: null, byDemandUnit: [], byMonth: [], byMonthTotal: null,
        byTopCategory: [], rankings: { consumptionTop10: [] },
        alerts: { overduePlans: [], lowStock: [], negativeStock: [], checkDiffs: [] },
        warnings: { legacyEstimatedSubmits: 0, unattributedPlans: 0, crossWhRestrictedLines: 0, ambiguousCategories: [], notes: ['当前账号未授权任何仓库，已隐藏全部业务数据'] },
        drill: view === 'summary' ? null : { planLines: [], receiptDocs: [], pendingLines: [], consumptionItems: [] },
      };
      return empty;
    }

    const products = list('products');
    const prodMap = new Map(products.map(p => [p.id, p]));
    const catCtx = buildServerCategoryContext(getMeta('settings', {}).categories || [], products.map(p => p.category));
    const catOk = p => {
      if (!category) return true;
      const r = resolveServerCategory(p?.category, catCtx);
      return r.path === category || r.path.startsWith(category + '/') || r.topCat === category;
    };

    const allDocs = list('stockDocs');
    const allLogs = list('stockLogs');
    const logCostByDoc = new Map();
    // list() returns rowid DESC; reverse so per-doc entries match stockDoc.items insertion order
    for (const l of [...allLogs].reverse()) {
      if (!l || l.voided || l.kind === '作废冲回' || !l.ref || !l.productId) continue;
      const k = `${l.ref}|${l.productId}`;
      const prev = logCostByDoc.get(k) || { qty: 0, amt: 0, entries: [] };
      const q = Math.abs(+l.qty || 0);
      const a = l.costCents != null ? (Number(l.costCents) / 100) : q * (+l.cost || 0);
      prev.qty += q; prev.amt += a;
      prev.entries.push({ stockLineId: l.stockLineId || '', qty: q, amt: a, unitPrice: q > 0 ? a / q : (+l.cost || 0) });
      logCostByDoc.set(k, prev);
    }

    const allPrs = list('purchaseRequests');
    const allPoLinks = list('purchaseRequestLinks');
    const allPurchases = new Map(list('purchases').map(o => [o.id, o]));
    const allReceiptLinks = list('planReceiptLinks');
    const allDemandUnits = new Map(list('demandUnits').map(u => [u.id, u]));

    // 建立索引避免 O(N^2)
    const poLinksByLine = new Map();
    for (const l of allPoLinks) {
      const po = allPurchases.get(l.purchaseId);
      if (!po || po.status === '已作废') continue;
      const k = `${l.requestId}|${l.requestLineId}`;
      const arr = poLinksByLine.get(k) || [];
      arr.push(l); poLinksByLine.set(k, arr);
    }
    const receiptLinksByLine = new Map();
    for (const l of allReceiptLinks) {
      const k = `${l.requestId}|${l.requestLineId}`;
      const arr = receiptLinksByLine.get(k) || [];
      arr.push(l); receiptLinksByLine.set(k, arr);
    }

    const months = monthsBetween(from, to);
    const fromMonth = from.slice(0, 7), toMonth = to.slice(0, 7);
    const monthBuckets = new Map(months.map(mk => [mk, {
      month: mk, submittedLines: 0, approvedLines: 0, receiptDocs: new Set(), receiptLines: 0,
      returnDocs: new Set(), inAmount: 0, outAmount: 0, endValue: null, endSkuCount: 0,
      sumComp: 0, compCount: 0, sumPlanAmt: 0, sumCompEstAmt: 0, hasAllEst: true,
    }]));

    const whStatsMap = new Map();
    const ensureWhStat = wid => {
      let s = whStatsMap.get(wid);
      if (!s) {
        const w = whById.get(wid);
        s = {
          whId: wid, whName: w ? w.name : wid, whCode: w?.code || '', shared: !!w?.shared, kind: w?.kind || 'warehouse',
          submittedLines: 0, approvedLines: 0, fullLines: 0, partialLines: 0, unarrivedLines: 0, pendingLines: 0, overdueLines: 0,
          sumComp: 0, compCount: 0, sumPlanAmt: 0, sumCompEstAmt: 0, hasAllEst: true,
          receiptDocs: new Set(), receiptAmount: 0,
          endSkuCount: 0, endQtyMap: new Map(), endValue: 0,
        };
        whStatsMap.set(wid, s);
      }
      return s;
    };
    for (const w of authWhs) {
      if (!effectiveWhSet || effectiveWhSet.has(w.id)) ensureWhStat(w.id);
    }

    const duStatsMap = new Map();
    const ensureDuStat = (id, name) => {
      const k = id || '__none__';
      let s = duStatsMap.get(k);
      if (!s) {
        s = {
          demandUnitId: id || '', demandUnitName: name || '未指定单位',
          approvedLines: 0, fullLines: 0, partialLines: 0, unarrivedLines: 0, pendingLines: 0, overdueLines: 0,
          sumComp: 0, sumPlanAmt: 0, sumCompEstAmt: 0, hasAllEst: true, actualAmount: 0,
        };
        duStatsMap.set(k, s);
      }
      return s;
    };

    // 1. 统计本期计划提报 + 批准计划执行/待到货
    const subDocIds = new Set();
    let subLines = 0, subApproved = 0, subPendingAppr = 0, subRejected = 0, subEstAmt = 0;
    const subQtyMap = new Map();

    let pendLines = 0, pendPartial = 0, pendUnarrived = 0, pendOverdue = 0, crossWhRestrictedLines = 0;
    const pendRemMap = new Map(), pendOverMap = new Map();
    let totalPlanLines = 0, totalExecSum = 0, totalPoLines = 0, totalPoArrSum = 0, totalCompSum = 0;
    let totalPlanEst = 0, totalCompEst = 0, allEstPresent = true;
    const skuPlanMap = new Map();

    let legacyEstimatedSubmits = 0, unattributedPlans = 0;
    const drillPlanLines = [], drillPendingLines = [], overdueAlerts = [];

    for (const pr of allPrs) {
      if (!pr || pr.status === '草稿') continue;
      if (storeScope && !isAdmin && !prAllowedInScope(pr, storeScope)) {
        // Check if any line explicitly maps to an authorized warehouse before skipping
        const hasLineWh = (pr.items || []).some(it => {
          const r = resolvePrLineWh(pr, it, whById, whsByDu);
          return r.whId && (!effectiveWhSet || effectiveWhSet.has(r.whId));
        });
        if (!hasLineWh) continue;
      }
      const sub = firstSubmitInfo(pr);
      const subInRange = !!(sub.date && sub.date >= from && sub.date <= to);
      const hDu = pr.demandUnitId ? allDemandUnits.get(pr.demandUnitId) : null;
      const hDuName = hDu ? hDu.name : (pr.demandUnitName || pr.dept || '未指定单位');
      let docCountedForSub = false;

      for (const it of (pr.items || [])) {
        if (!it || !it.productId) continue;
        const p = prodMap.get(it.productId) || {};
        if (!catOk(p)) continue;
        const lDuId = it.demandUnitId || pr.demandUnitId || '';
        if (demandUnitId && lDuId !== demandUnitId) continue;
        const lDu = lDuId ? allDemandUnits.get(lDuId) : null;
        const lDuName = lDu ? lDu.name : (it.demandUnitName || hDuName);
        const attr = resolvePrLineWh(pr, it, whById, whsByDu);

        // 严格仓库权限：未归属仓库的历史计划不向受限账号泄露
        if (attr.unattributed) {
          if (whScope) continue;
          if (reqWhIds.length) continue;
          unattributedPlans++;
        } else if (effectiveWhSet && !effectiveWhSet.has(attr.whId)) {
          continue;
        }
        const planQty = round4(+it.qty || 0);
        const rate = +it.rate > 0 ? +it.rate : 1;
        const hasEst = it.baseEstimatedPrice != null || it.estimatedPrice != null;
        const estUnit = it.baseEstimatedPrice != null ? +it.baseEstimatedPrice : (it.estimatedPrice != null ? round6(+it.estimatedPrice / rate) : 0);
        const estAmt = hasEst ? round2(planQty * estUnit) : 0;
        const unit = p.unit || it.baseUnit || it.unit || '件';
        const pm = it.planMonth || pr.planMonth || String(pr.date || '').slice(0, 7);

        // (A) 本期正式提报
        if (subInRange) {
          if (!docCountedForSub) {
            subDocIds.add(pr.id);
            docCountedForSub = true;
            if (sub.estimated) legacyEstimatedSubmits++;
          }
          subLines++;
          addUnitMap(subQtyMap, unit, planQty);
          if (pr.status === '批准') subApproved++;
          else if (pr.status === '待审' || pr.status === '待审核') subPendingAppr++;
          else subRejected++;
          if (canCost && hasEst) subEstAmt = round2(subEstAmt + estAmt);
          const mb = monthBuckets.get(sub.date.slice(0, 7));
          if (mb) mb.submittedLines++;
          if (attr.whId && whStatsMap.has(attr.whId)) whStatsMap.get(attr.whId).submittedLines++;
        }

        // (B) 已批准计划执行/到货/待到货（按 planMonth 与截止日 to）
        if (pr.status !== '批准') continue;
        const inPlanScope = planScope === 'period'
          ? (pm >= fromMonth && pm <= toMonth)
          : (pm <= toMonth);
        if (!inPlanScope) continue;

        const key = `${pr.id}|${it.lineId}`;
        const allocatedQty = round4((poLinksByLine.get(key) || []).reduce((s, l) => s + (+l.qty || 0), 0));
        const rawRLinks = receiptLinksByLine.get(key) || [];
        // 严格截止日过滤：未来月份到货不得计入历史查询
        const cutoffLinks = rawRLinks.filter(rl => {
          const sdDate = String(rl.stockDocDate || '').slice(0, 10);
          return !sdDate || sdDate <= to;
        });

        let netArrived = 0, poNetArrived = 0, overQty = 0, actualAmtAuth = 0, hasCrossWh = false;
        const visibleReceipts = [];
        for (const rl of cutoffLinks) {
          const rq = +rl.qty || 0;
          const oq = +rl.overQty || 0;
          netArrived += rq;
          if (rl.purchaseId) poNetArrived += rq;
          overQty += oq;
          const sd = rl.stockDocId ? get('stockDocs', rl.stockDocId) : null;
          const rWh = rl.wh || sd?.wh || rl.storeId || DEFAULT_WH;
          const rAuthorized = !whScope || whScope.has(rWh);
          if (!rAuthorized) {
            // 调整 3：跨仓集中收货仅计入脱敏后的聚合完成数量，绝不泄露中心仓单号/仓库/价格！
            hasCrossWh = true;
          } else {
            if (canCost) actualAmtAuth = round2(actualAmtAuth + (rq + oq) * (+rl.unitPrice || 0));
            visibleReceipts.push({
              stockDocId: rl.stockDocId, stockDocNo: rl.stockDocNo || sd?.no || '', stockDocDate: rl.stockDocDate || sd?.date || '',
              whId: rWh, whName: whById.get(rWh)?.name || rWh,
              qty: round4(rq), overQty: round4(oq),
            });
          }
        }
        const arrivedQty = round4(Math.min(planQty, Math.max(0, netArrived)));
        const poArrivedQty = round4(Math.min(allocatedQty, Math.max(0, poNetArrived)));
        overQty = round4(Math.max(0, overQty));
        const closedUnallocRem = pr.closed ? Math.max(0, round4(planQty - Math.max(allocatedQty, arrivedQty))) : 0;
        const chaseRemainingQty = pr.closed
          ? round4(Math.max(0, allocatedQty - poArrivedQty))
          : round4(Math.max(0, planQty - arrivedQty));
        const remainingQty = round4(Math.max(0, planQty - arrivedQty));
        const lineExec = planQty > 0 ? Math.min(1, allocatedQty / planQty) : 0;
        const linePoArr = allocatedQty > 0 ? Math.min(1, poArrivedQty / allocatedQty) : null;
        const lineComp = planQty > 0 ? Math.min(1, arrivedQty / planQty) : 0;
        const status = arrivedQty >= planQty - 1e-6 && planQty > 0
          ? 'full'
          : (arrivedQty > 1e-6 ? 'partial' : 'unarrived');
        const needDate = String(it.needDate || pr.needDate || '').slice(0, 10);
        const isOverdue = !!(needDate && needDate < to && chaseRemainingQty > 1e-6);

        totalPlanLines++;
        totalExecSum += lineExec;
        if (linePoArr != null) { totalPoLines++; totalPoArrSum += linePoArr; }
        totalCompSum += lineComp;
        if (hasEst) { totalPlanEst += estAmt; totalCompEst += estAmt * lineComp; } else allEstPresent = false;
        const spk = skuPlanMap.get(it.productId) || { plan: 0, arrived: 0 };
        spk.plan = round4(spk.plan + planQty);
        spk.arrived = round4(spk.arrived + arrivedQty);
        skuPlanMap.set(it.productId, spk);

        if (hasCrossWh) crossWhRestrictedLines++;
        if (overQty > 1e-6) addUnitMap(pendOverMap, unit, overQty);

        const showAsPending = chaseRemainingQty > 1e-6;
        if (showAsPending) {
          pendLines++;
          if (status === 'partial') pendPartial++;
          else pendUnarrived++;
          if (isOverdue) pendOverdue++;
          addUnitMap(pendRemMap, unit, chaseRemainingQty);
        }

        const ws = attr.whId && whStatsMap.has(attr.whId) ? whStatsMap.get(attr.whId) : null;
        if (ws) {
          ws.approvedLines++;
          if (status === 'full') ws.fullLines++;
          else if (status === 'partial') ws.partialLines++;
          else ws.unarrivedLines++;
          if (showAsPending) ws.pendingLines++;
          if (isOverdue) ws.overdueLines++;
          ws.sumComp += lineComp; ws.compCount++;
          if (hasEst) { ws.sumPlanAmt += estAmt; ws.sumCompEstAmt += estAmt * lineComp; } else ws.hasAllEst = false;
        }
        const ds = ensureDuStat(lDuId, lDuName);
        ds.approvedLines++;
        if (status === 'full') ds.fullLines++;
        else if (status === 'partial') ds.partialLines++;
        else ds.unarrivedLines++;
        if (showAsPending) ds.pendingLines++;
        if (isOverdue) ds.overdueLines++;
        ds.sumComp += lineComp;
        if (hasEst) { ds.sumPlanAmt += estAmt; ds.sumCompEstAmt += estAmt * lineComp; } else ds.hasAllEst = false;
        if (canCost) ds.actualAmount = round2(ds.actualAmount + actualAmtAuth);

        const mb = monthBuckets.get(pm);
        if (mb) {
          mb.approvedLines++;
          mb.sumComp += lineComp; mb.compCount++;
          if (hasEst) { mb.sumPlanAmt += estAmt; mb.sumCompEstAmt += estAmt * lineComp; } else mb.hasAllEst = false;
        }

        const lineRec = {
          requestId: pr.id, requestNo: pr.no, lineId: it.lineId, planMonth: pm, needDate,
          demandUnitId: lDuId, demandUnitName: lDuName,
          whId: attr.whId, whName: attr.whId ? (whById.get(attr.whId)?.name || attr.whId) : '未归属',
          productId: it.productId, sku: p.sku || '', productName: p.name || '', spec: p.spec || '', unit,
          planQty, allocatedQty, arrivedQty, poArrivedQty, remainingQty, chaseRemainingQty, closedUnallocRem, overQty,
          closed: !!pr.closed, status, isOverdue,
          crossWhRestricted: hasCrossWh,
          completionPct: round2(lineComp * 100),
          estAmount: canCost && hasEst ? estAmt : null,
          receipts: visibleReceipts,
        };
        if (view !== 'summary') {
          drillPlanLines.push(lineRec);
          if (showAsPending) drillPendingLines.push(lineRec);
        }
        if (isOverdue) overdueAlerts.push(lineRec);
      }
    }

    // 2. 统计本期实际采购到货、退货、以及 5B 物资领用消耗 TOP10
    const recDocIds = new Set(), recSkuIds = new Set(), retDocIds = new Set();
    let recLineCount = 0, recAmount = 0, retAmount = 0;
    const recQtyMap = new Map(), retQtyMap = new Map();
    const drillReceiptDocs = [];
    const consumeMap = new Map();
    const drillConsume = [];
    // Dot P1-7: when demandUnitId is set, split consolidated receipts/returns by PR line demandUnit
    const selDu = demandUnitId ? allDemandUnits.get(demandUnitId) : null;
    const selDuTokens = selDu ? new Set([selDu.name, selDu.code, ...(Array.isArray(selDu.aliases) ? selDu.aliases : [])].map(x => String(x || '').trim().toLowerCase()).filter(Boolean)) : new Set();
    const prById = demandUnitId ? new Map(allPrs.map(r => [r.id, r])) : null;
    const prLineDemandUnit = (requestId, requestLineId) => {
      if (!prById) return '';
      const pr = prById.get(requestId);
      const it = pr?.items?.find(x => x.lineId === requestLineId);
      return it?.demandUnitId || pr?.demandUnitId || '';
    };
    const receiptLinksByDoc = new Map();
    const poLinksByPo = new Map();
    if (demandUnitId) {
      for (const rl of allReceiptLinks) {
        if (!rl || !rl.stockDocId) continue;
        const arr = receiptLinksByDoc.get(rl.stockDocId) || [];
        arr.push(rl); receiptLinksByDoc.set(rl.stockDocId, arr);
      }
      for (const l of allPoLinks) {
        const po = allPurchases.get(l.purchaseId);
        if (!po || po.status === '已作废') continue;
        const arr = poLinksByPo.get(l.purchaseId) || [];
        arr.push(l); poLinksByPo.set(l.purchaseId, arr);
      }
    }
    const headerMatchesDemandUnit = (d, poOverride = null) => {
      if (!demandUnitId) return true;
      const po = poOverride || (d.srcOrderId ? allPurchases.get(d.srcOrderId) : null);
      if (po && (po.demandUnitId || (Array.isArray(po.demandUnitIds) && po.demandUnitIds.length))) {
        return po.demandUnitId === demandUnitId || (Array.isArray(po.demandUnitIds) && po.demandUnitIds.includes(demandUnitId));
      }
      if (d.useDept && selDuTokens.has(String(d.useDept).trim().toLowerCase())) return true;
      const whObj = whById.get(d.wh || DEFAULT_WH);
      if (whObj && whObj.demandUnitId) return whObj.demandUnitId === demandUnitId;
      return false;
    };
    const docMatchesDemandUnit = d => {
      if (!demandUnitId) return true;
      const rls = receiptLinksByDoc.get(d.id) || [];
      if (rls.length) {
        return rls.some(rl => prLineDemandUnit(rl.requestId, rl.requestLineId) === demandUnitId);
      }
      return headerMatchesDemandUnit(d);
    };
    let estimatedDuAttributionCount = 0;
    const markEst = () => { estimatedDuAttributionCount++; };
    const skuOccIdx = (doc, idx) => {
      const target = (doc.items || [])[idx];
      if (!target) return 0;
      let occ = 0;
      for (let i = 0; i < idx; i++) {
        if ((doc.items || [])[i]?.productId === target.productId) occ++;
      }
      return occ;
    };
    const itemAmtRatio = (d, pid, qty, purchaseLineId = '', stockLineId = '', stockItemIdx = null, linkUnitPrice = null) => {
      const allItems = d.items || [];
      const lineIdxPairs = allItems.map((x, idx) => ({ x, idx })).filter(p => p.x && p.x.productId === pid);
      // 1) 稳定库存明细行 ID 精确匹配
      if (stockLineId) {
        const hits = lineIdxPairs.filter(p => p.x.lineId === stockLineId || p.x.sourceLineId === stockLineId);
        if (hits.length) {
          const totQ = hits.reduce((s, p) => s + (+p.x.qty || 0), 0);
          if (totQ > 0) {
            const totA = hits.reduce((s, p) => s + docItemAmount(d, p.x, prodMap, logCostByDoc, skuOccIdx(d, p.idx), markEst), 0);
            return round2(totA * (qty / totQ));
          }
        }
      }
      // 2) 库存明细行索引精确匹配
      if (Number.isInteger(stockItemIdx) && stockItemIdx >= 0 && stockItemIdx < allItems.length) {
        const it = allItems[stockItemIdx];
        if (it && it.productId === pid) {
          const totQ = +it.qty || 0;
          if (totQ > 0) {
            const totA = docItemAmount(d, it, prodMap, logCostByDoc, skuOccIdx(d, stockItemIdx), markEst);
            return round2(totA * (qty / totQ));
          }
        }
      }
      // 3) 关联采购行 ID 精确匹配
      if (purchaseLineId) {
        const hits = lineIdxPairs.filter(p => p.x.purchaseLineId === purchaseLineId || p.x.sourceLineId === purchaseLineId);
        if (hits.length) {
          const totQ = hits.reduce((s, p) => s + (+p.x.qty || 0), 0);
          if (totQ > 0) {
            const totA = hits.reduce((s, p) => s + docItemAmount(d, p.x, prodMap, logCostByDoc, skuOccIdx(d, p.idx), markEst), 0);
            return round2(totA * (qty / totQ));
          }
        }
      }
      // 4) 同 SKU 多行且异价时：若有真实成交/过账单价，直接按精确单价计价，避免均摊污染
      const unitPrices = lineIdxPairs.map(p => {
        const q0 = +p.x.qty || 0;
        const a0 = docItemAmount(d, p.x, prodMap, logCostByDoc, skuOccIdx(d, p.idx), markEst);
        return q0 > 0 ? a0 / q0 : 0;
      });
      const distinctPrices = unitPrices.length > 1 && (Math.max(...unitPrices) - Math.min(...unitPrices) > 0.005);
      if (distinctPrices && linkUnitPrice != null && Number.isFinite(+linkUnitPrice) && +linkUnitPrice > 0) {
        const exactPriceHits = lineIdxPairs.filter((p, i) => Math.abs(unitPrices[i] - (+linkUnitPrice)) <= 0.01);
        if (exactPriceHits.length === 1) {
          const hit = exactPriceHits[0];
          const totQ = +hit.x.qty || 0;
          if (totQ > 0) {
            const totA = docItemAmount(d, hit.x, prodMap, logCostByDoc, skuOccIdx(d, hit.idx), markEst);
            return round2(totA * (qty / totQ));
          }
        }
        return round2(qty * (+linkUnitPrice));
      }
      // 5) 历史数据缺少明细行标识且存在异价时：比例估算并明确标记警告
      if (distinctPrices) markEst();
      const totQ = lineIdxPairs.reduce((s, p) => s + (+p.x.qty || 0), 0);
      if (!(totQ > 0)) return 0;
      const totA = lineIdxPairs.reduce((s, p) => s + docItemAmount(d, p.x, prodMap, logCostByDoc, skuOccIdx(d, p.idx), markEst), 0);
      return round2(totA * (qty / totQ));
    };
    const allocateReceiptLinkCents = (d, activeRls, qtyOf) => {
      const result = new Map();
      const allItems = d.items || [];
      const pools = new Map();
      const addToPool = (poolKey, meta, entry) => {
        let pool = pools.get(poolKey);
        if (!pool) {
          pool = { ...meta, items: [] };
          pools.set(poolKey, pool);
        }
        pool.items.push(entry);
      };
      for (const rl of activeRls) {
        const pid = rl.productId;
        const q = qtyOf(rl);
        if (!(q > 0)) continue;
        const alloc = allocateDocSkuCents(d, pid, prodMap, logCostByDoc);
        const lineIdxPairs = allItems.map((x, idx) => ({ x, idx })).filter(p => p.x && p.x.productId === pid);
        const lineCentsOf = p => alloc.cents[skuOccIdx(d, p.idx)] ?? 0;
        const linkUnitPrice = rl.unitPrice != null && Number.isFinite(+rl.unitPrice) && +rl.unitPrice > 0 ? +rl.unitPrice : null;
        if (rl.stockLineId) {
          const hits = lineIdxPairs.filter(p => p.x.lineId === rl.stockLineId || p.x.sourceLineId === rl.stockLineId);
          if (hits.length) {
            const totQ = hits.reduce((s, p) => s + (+p.x.qty || 0), 0);
            const totC = hits.reduce((s, p) => s + lineCentsOf(p), 0);
            if (totQ > 0) {
              addToPool(`sl:${pid}:${rl.stockLineId}`, { poolTotalQ: totQ, poolTotalC: totC, estimated: alloc.estimated }, { rl, q });
              continue;
            }
          }
        }
        if (Number.isInteger(rl.stockItemIdx) && rl.stockItemIdx >= 0 && rl.stockItemIdx < allItems.length) {
          const it = allItems[rl.stockItemIdx];
          if (it && it.productId === pid) {
            const totQ = +it.qty || 0;
            const totC = alloc.cents[skuOccIdx(d, rl.stockItemIdx)] ?? 0;
            if (totQ > 0) {
              addToPool(`idx:${pid}:${rl.stockItemIdx}`, { poolTotalQ: totQ, poolTotalC: totC, estimated: alloc.estimated }, { rl, q });
              continue;
            }
          }
        }
        if (rl.purchaseLineId) {
          const hits = lineIdxPairs.filter(p => p.x.purchaseLineId === rl.purchaseLineId || p.x.sourceLineId === rl.purchaseLineId);
          if (hits.length) {
            const totQ = hits.reduce((s, p) => s + (+p.x.qty || 0), 0);
            const totC = hits.reduce((s, p) => s + lineCentsOf(p), 0);
            if (totQ > 0) {
              addToPool(`pl:${pid}:${rl.purchaseLineId}`, { poolTotalQ: totQ, poolTotalC: totC, estimated: alloc.estimated }, { rl, q });
              continue;
            }
          }
        }
        const unitPrices = lineIdxPairs.map(p => {
          const q0 = +p.x.qty || 0;
          return q0 > 0 ? (lineCentsOf(p) / 100) / q0 : 0;
        });
        const distinctPrices = unitPrices.length > 1 && (Math.max(...unitPrices) - Math.min(...unitPrices) > 0.005);
        if (distinctPrices && linkUnitPrice != null) {
          const exactHits = lineIdxPairs.filter((p, i) => Math.abs(unitPrices[i] - linkUnitPrice) <= 0.01);
          if (exactHits.length === 1) {
            const hit = exactHits[0];
            const totQ = +hit.x.qty || 0;
            const totC = lineCentsOf(hit);
            if (totQ > 0) {
              addToPool(`idx:${pid}:${hit.idx}`, { poolTotalQ: totQ, poolTotalC: totC, estimated: alloc.estimated }, { rl, q });
              continue;
            }
          }
          addToPool(`up:${pid}:${linkUnitPrice.toFixed(4)}`, { poolTotalQ: null, poolTotalC: null, unitPrice: linkUnitPrice, estimated: false }, { rl, q });
          continue;
        }
        const totQ = lineIdxPairs.reduce((s, p) => s + (+p.x.qty || 0), 0);
        const totC = alloc.totalCents;
        addToPool(`sku:${pid}`, { poolTotalQ: totQ, poolTotalC: totC, estimated: alloc.estimated || distinctPrices }, { rl, q });
      }
      for (const pool of pools.values()) {
        if (pool.estimated) markEst();
        pool.items.sort((a, b) => {
          const da = prLineDemandUnit(a.rl.requestId, a.rl.requestLineId) || '';
          const db = prLineDemandUnit(b.rl.requestId, b.rl.requestLineId) || '';
          return da.localeCompare(db)
            || String(a.rl.requestId || '').localeCompare(String(b.rl.requestId || ''))
            || String(a.rl.requestLineId || '').localeCompare(String(b.rl.requestLineId || ''))
            || String(a.rl.id || '').localeCompare(String(b.rl.id || ''));
        });
        const weights = pool.items.map(e => e.q);
        const sumQ = weights.reduce((s, w) => s + w, 0);
        if (!(sumQ > 0)) continue;
        let poolCents = 0;
        if (pool.poolTotalQ == null) {
          poolCents = Math.round(sumQ * pool.unitPrice * 100);
        } else if (pool.poolTotalQ > 0) {
          poolCents = Math.abs(sumQ - pool.poolTotalQ) <= 1e-6
            ? pool.poolTotalC
            : Math.round(pool.poolTotalC * (sumQ / pool.poolTotalQ));
        }
        const shares = splitCentsByWeights(poolCents, weights);
        pool.items.forEach((e, idx) => result.set(e.rl, shares[idx] ?? 0));
      }
      return result;
    };
    const allocatePoShareCents = (poId, pid, lineCents, targetDuId) => {
      const links = poLinksByPo.get(poId) || [];
      const matching = links.filter(l => {
        const pr = prById?.get(l.requestId);
        const it = pr?.items?.find(x => x.lineId === l.requestLineId);
        return (l.productId || it?.productId) === pid;
      });
      if (!matching.length) return 0;
      const byDu = new Map();
      for (const l of matching) {
        const du = prLineDemandUnit(l.requestId, l.requestLineId) || '';
        byDu.set(du, (byDu.get(du) || 0) + (+l.qty || 0));
      }
      const keys = [...byDu.keys()].sort((a, b) => a.localeCompare(b));
      const shares = splitCentsByWeights(lineCents, keys.map(k => byDu.get(k) || 0));
      const idx = keys.indexOf(targetDuId);
      return idx >= 0 ? (shares[idx] ?? 0) : 0;
    };

    for (const d of allDocs) {
      if (!d || d.status !== '正常') continue;
      if (!d.date || d.date < from || d.date > to) continue;
      const dWh = d.wh || DEFAULT_WH;
      if (effectiveWhSet && !effectiveWhSet.has(dWh)) continue;
      if (storeScope && !storeScope.has(d.storeId || dWh)) continue;

      if (isPurchaseReceiptDoc(d)) {
        let docMatched = false, docAmt = 0;
        const docQtyMap = new Map();
        const rls = demandUnitId ? (receiptLinksByDoc.get(d.id) || []).filter(rl => (+rl.qty || 0) + (+rl.overQty || 0) > 1e-8) : [];
        if (demandUnitId && rls.length) {
          const rlCentsMap = canCost ? allocateReceiptLinkCents(d, rls, rl => round4((+rl.qty || 0) + (+rl.overQty || 0))) : null;
          const duRls = rls.filter(rl => prLineDemandUnit(rl.requestId, rl.requestLineId) === demandUnitId);
          for (const rl of duRls) {
            const p = prodMap.get(rl.productId) || {};
            if (!catOk(p)) continue;
            const q = round4((+rl.qty || 0) + (+rl.overQty || 0));
            if (!(q > 0)) continue;
            docMatched = true;
            recLineCount++;
            recSkuIds.add(rl.productId);
            const u = p.unit || rl.unit || '件';
            addUnitMap(recQtyMap, u, q);
            addUnitMap(docQtyMap, u, q);
            if (canCost) {
              const a = round2((rlCentsMap.get(rl) ?? 0) / 100);
              docAmt = round2(docAmt + a);
              recAmount = round2(recAmount + a);
            }
            const mb = monthBuckets.get(String(d.date).slice(0, 7));
            if (mb) mb.receiptLines++;
          }
        } else if (demandUnitId && d.srcOrderId && (poLinksByPo.get(d.srcOrderId) || []).length) {
          const dItems = d.items || [];
          for (let idx = 0; idx < dItems.length; idx++) {
            const it = dItems[idx];
            const p = prodMap.get(it.productId) || {};
            if (!catOk(p)) continue;
            const linksForPo = (poLinksByPo.get(d.srcOrderId) || []).filter(l => {
              const pr = prById?.get(l.requestId);
              const pit = pr?.items?.find(x => x.lineId === l.requestLineId);
              return (l.productId || pit?.productId) === it.productId;
            });
            const totPoQ = linksForPo.reduce((s, l) => s + (+l.qty || 0), 0);
            const minePoQ = linksForPo.filter(l => prLineDemandUnit(l.requestId, l.requestLineId) === demandUnitId).reduce((s, l) => s + (+l.qty || 0), 0);
            const share = totPoQ > 0 ? minePoQ / totPoQ : 0;
            if (!(share > 0)) continue;
            const q = round4((+it.qty || 0) * share);
            if (!(q > 0)) continue;
            docMatched = true;
            recLineCount++;
            recSkuIds.add(it.productId);
            const u = p.unit || it.unit || '件';
            addUnitMap(recQtyMap, u, q);
            addUnitMap(docQtyMap, u, q);
            if (canCost) {
              if (share > 0 && share < 1) {
                const sameSkuPrices = dItems.filter(x => x && x.productId === it.productId).map(x => +x.price || +x.cost || 0);
                if (sameSkuPrices.length > 1 && (Math.max(...sameSkuPrices) - Math.min(...sameSkuPrices) > 0.005)) markEst();
              }
              const alloc = allocateDocSkuCents(d, it.productId, prodMap, logCostByDoc);
              if (alloc.estimated) markEst();
              const lineCents = alloc.cents[skuOccIdx(d, idx)] ?? 0;
              const a = round2(allocatePoShareCents(d.srcOrderId, it.productId, lineCents, demandUnitId) / 100);
              docAmt = round2(docAmt + a);
              recAmount = round2(recAmount + a);
            }
            const mb = monthBuckets.get(String(d.date).slice(0, 7));
            if (mb) mb.receiptLines++;
          }
        } else {
          if (demandUnitId && !headerMatchesDemandUnit(d)) continue;
          const dItems = d.items || [];
          for (let idx = 0; idx < dItems.length; idx++) {
            const it = dItems[idx];
            const p = prodMap.get(it.productId) || {};
            if (!catOk(p)) continue;
            docMatched = true;
            recLineCount++;
            recSkuIds.add(it.productId);
            const q = round4(+it.qty || 0);
            addUnitMap(recQtyMap, p.unit || it.unit || '件', q);
            addUnitMap(docQtyMap, p.unit || it.unit || '件', q);
            if (canCost) {
              const a = docItemAmount(d, it, prodMap, logCostByDoc, skuOccIdx(d, idx), markEst);
              docAmt = round2(docAmt + a);
              recAmount = round2(recAmount + a);
            }
            const mb = monthBuckets.get(String(d.date).slice(0, 7));
            if (mb) mb.receiptLines++;
          }
        }
        if (docMatched) {
          recDocIds.add(d.id);
          const mb = monthBuckets.get(String(d.date).slice(0, 7));
          if (mb) mb.receiptDocs.add(d.id);
          const ws = whStatsMap.get(dWh);
          if (ws) { ws.receiptDocs.add(d.id); if (canCost) ws.receiptAmount = round2(ws.receiptAmount + docAmt); }
          if (view !== 'summary') {
            drillReceiptDocs.push({
              docId: d.id, docNo: d.no, date: d.date, type: d.type, whId: dWh, whName: whById.get(dWh)?.name || dWh,
              srcOrderNo: d.srcOrderNo || '', qtyText: fmtUnitMap(docQtyMap).text,
              amount: canCost ? docAmt : null,
            });
          }
        }
      } else if (isPurchaseReturnDoc(d)) {
        let docMatched = false;
        const rls = demandUnitId ? (receiptLinksByDoc.get(d.id) || []).filter(rl => ((+rl.qty || 0) + (+rl.overQty || 0)) < -1e-8) : [];
        const retSrc = demandUnitId && d.srcOrderKind === 'purchaseReturn' && d.srcOrderId ? get('purchaseReturns', d.srcOrderId) : null;
        const linkedPoId = retSrc?.purchaseId || retSrc?.srcId || retSrc?.srcOrderId || (d.srcOrderKind === 'purchase' ? d.srcOrderId : '');
        if (demandUnitId && rls.length) {
          const rlCentsMap = canCost ? allocateReceiptLinkCents(d, rls, rl => round4(Math.abs((+rl.qty || 0) + (+rl.overQty || 0)))) : null;
          const duRls = rls.filter(rl => prLineDemandUnit(rl.requestId, rl.requestLineId) === demandUnitId);
          for (const rl of duRls) {
            const p = prodMap.get(rl.productId) || {};
            if (!catOk(p)) continue;
            const q = round4(Math.abs((+rl.qty || 0) + (+rl.overQty || 0)));
            if (!(q > 0)) continue;
            docMatched = true;
            addUnitMap(retQtyMap, p.unit || rl.unit || '件', q);
            if (canCost) {
              const a = round2((rlCentsMap.get(rl) ?? 0) / 100);
              retAmount = round2(retAmount + a);
            }
          }
        } else if (demandUnitId && linkedPoId && (poLinksByPo.get(linkedPoId) || []).length) {
          const dItems = d.items || [];
          for (let idx = 0; idx < dItems.length; idx++) {
            const it = dItems[idx];
            const p = prodMap.get(it.productId) || {};
            if (!catOk(p)) continue;
            const linksForPo = (poLinksByPo.get(linkedPoId) || []).filter(l => {
              const pr = prById?.get(l.requestId);
              const pit = pr?.items?.find(x => x.lineId === l.requestLineId);
              return (l.productId || pit?.productId) === it.productId;
            });
            const totPoQ = linksForPo.reduce((s, l) => s + (+l.qty || 0), 0);
            const minePoQ = linksForPo.filter(l => prLineDemandUnit(l.requestId, l.requestLineId) === demandUnitId).reduce((s, l) => s + (+l.qty || 0), 0);
            const share = totPoQ > 0 ? minePoQ / totPoQ : 0;
            if (!(share > 0)) continue;
            const q = round4((+it.qty || 0) * share);
            if (!(q > 0)) continue;
            docMatched = true;
            addUnitMap(retQtyMap, p.unit || it.unit || '件', q);
            if (canCost) {
              if (share > 0 && share < 1) {
                const sameSkuPrices = dItems.filter(x => x && x.productId === it.productId).map(x => +x.price || +x.cost || 0);
                if (sameSkuPrices.length > 1 && (Math.max(...sameSkuPrices) - Math.min(...sameSkuPrices) > 0.005)) markEst();
              }
              const alloc = allocateDocSkuCents(d, it.productId, prodMap, logCostByDoc);
              if (alloc.estimated) markEst();
              const lineCents = alloc.cents[skuOccIdx(d, idx)] ?? 0;
              retAmount = round2(retAmount + round2(allocatePoShareCents(linkedPoId, it.productId, lineCents, demandUnitId) / 100));
            }
          }
        } else {
          if (demandUnitId && !headerMatchesDemandUnit(d, linkedPoId ? allPurchases.get(linkedPoId) : null)) continue;
          const dItems = d.items || [];
          for (let idx = 0; idx < dItems.length; idx++) {
            const it = dItems[idx];
            const p = prodMap.get(it.productId) || {};
            if (!catOk(p)) continue;
            docMatched = true;
            const q = round4(+it.qty || 0);
            addUnitMap(retQtyMap, p.unit || it.unit || '件', q);
            if (canCost) retAmount = round2(retAmount + docItemAmount(d, it, prodMap, logCostByDoc, skuOccIdx(d, idx), markEst));
          }
        }
        if (docMatched) {
          retDocIds.add(d.id);
          const mb = monthBuckets.get(String(d.date).slice(0, 7));
          if (mb) mb.returnDocs.add(d.id);
        }
      } else if (isConsumptionDoc(d)) {
        if (demandUnitId && !docMatchesDemandUnit(d)) continue;
        const dItems = d.items || [];
        for (let idx = 0; idx < dItems.length; idx++) {
          const it = dItems[idx];
          const p = prodMap.get(it.productId) || {};
          if (!catOk(p)) continue;
          const q = round4(+it.qty || 0);
          if (q <= 0) continue;
          const a = canCost ? docItemAmount(d, it, prodMap, logCostByDoc, skuOccIdx(d, idx), markEst) : 0;
          const prev = consumeMap.get(it.productId) || {
            productId: it.productId, sku: p.sku || '', name: p.name || '', unit: p.unit || it.unit || '件',
            qty: 0, docIds: new Set(), lineCount: 0, amount: 0,
          };
          prev.qty = round4(prev.qty + q);
          prev.docIds.add(d.id);
          prev.lineCount++;
          if (canCost) prev.amount = round2(prev.amount + a);
          consumeMap.set(it.productId, prev);
          if (view !== 'summary') {
            drillConsume.push({
              docId: d.id, docNo: d.no, date: d.date, type: d.type, useDept: d.useDept || '',
              whId: dWh, whName: whById.get(dWh)?.name || dWh,
              productId: it.productId, sku: p.sku || '', name: p.name || '', qty: q, unit: p.unit || it.unit || '件',
              amount: canCost ? a : null,
            });
          }
        }
      }
    }

    const netQtyMap = new Map(recQtyMap);
    for (const [u, q] of retQtyMap.entries()) addUnitMap(netQtyMap, u, -q);

    // 3. 期末库存与一级大类占比（直接复用收发存 computeMaterialSummary，传入统一 effectiveWhIds，保证多仓/单仓/全授权仓口径 100% 对平）
    const preloaded = prepareMaterialData(ctx);
    const effectiveWhIds = effectiveWhSet ? [...effectiveWhSet] : null;
    const matSummary = computeMaterialSummary(ctx, { from, to, wh: singleWh, whIds: singleWh ? null : effectiveWhIds, whKind: 'all', category, preloaded });
    const endQtyMap = new Map();
    const endSkuSet = new Set();
    let endValue = 0, positiveEndValue = 0, negativeEndValue = 0, zeroQtyResidualValue = 0, negSkuCount = 0, zeroQtyResidualSkuCount = 0, lowStockCount = 0;
    const lowStockAlerts = [], negStockAlerts = [], zeroQtyResidualAlerts = [], checkDiffAlerts = [];

    for (const r of matSummary.rows) {
      if (r.endQ > 1e-8) {
        endSkuSet.add(r.productId);
        addUnitMap(endQtyMap, r.unit || '件', r.endQ);
        if (canCost) positiveEndValue = round2(positiveEndValue + (+r.endA || 0));
      } else if (r.endQ < -1e-8) {
        negSkuCount++;
        negStockAlerts.push({ productId: r.productId, sku: r.sku, name: r.name, unit: r.unit, endQ: r.endQ, endA: canCost ? r.endA : null });
        if (canCost) negativeEndValue = round2(negativeEndValue + (+r.endA || 0));
      } else if (canCost && Math.abs(+r.endA || 0) > 0.004) {
        // P2-I10: 零数量非零货值残差（如跨仓 AVG 均价出库导致的单仓残差）单独列示，绝不隐藏
        zeroQtyResidualSkuCount++;
        zeroQtyResidualValue = round2(zeroQtyResidualValue + (+r.endA || 0));
        zeroQtyResidualAlerts.push({ productId: r.productId, sku: r.sku, name: r.name, unit: r.unit, endQ: 0, endA: r.endA, reason: 'zero_qty_nonzero_value' });
      }
      if (canCost) endValue = round2(endValue + (+r.endA || 0));
      const p = prodMap.get(r.productId);
      const saf = Number(p?.safety || 0);
      if (saf > 0 && r.endQ < saf - 1e-8) {
        lowStockCount++;
        lowStockAlerts.push({
          productId: r.productId, sku: r.sku, name: r.name, unit: r.unit,
          endQ: r.endQ, safety: saf, thresholdScope: singleWh ? '全局安全库存阈值（单仓参考）' : (reqWhIds.length > 1 ? '所选仓库合计对比全局阈值' : '全授权范围'),
        });
      }
      if (['盘盈', '盘亏', '部分盘点（盘盈）', '部分盘点（盘亏）'].includes(r.checkStatus)) {
        checkDiffAlerts.push({
          productId: r.productId, sku: r.sku, name: r.name, unit: r.unit,
          checkBook: r.checkBook, checkActual: r.checkActual, checkDiff: r.checkDiff,
          checkStatus: r.checkStatus, checkDate: r.checkDate,
        });
      }
    }

    // 逐仓库计算期末库存（多仓库对比表）
    for (const w of authWhs) {
      if (effectiveWhSet && !effectiveWhSet.has(w.id)) continue;
      const ws = ensureWhStat(w.id);
      const wMat = computeMaterialSummary(ctx, { from, to, wh: w.id, whKind: 'all', category, preloaded });
      for (const r of wMat.rows) {
        if (r.endQ > 1e-8) {
          ws.endSkuCount++;
          addUnitMap(ws.endQtyMap, r.unit || '件', r.endQ);
        }
        if (canCost) ws.endValue = round2(ws.endValue + (+r.endA || 0));
      }
    }
    const finalEndQtyFmt = fmtUnitMap(endQtyMap);

    // 4. 月度收发存趋势（非累计余额，复用相同 effectiveWhIds）
    const byMonth = [];
    for (const mk of months) {
      const mb = monthBuckets.get(mk);
      const [yy, mm] = mk.split('-').map(Number);
      const mFrom = `${mk}-01`;
      const mLast = `${mk}-${String(new Date(yy, mm, 0).getDate()).padStart(2, '0')}`;
      const effFrom = mFrom < from ? from : mFrom;
      const effTo = mLast > to ? to : mLast;
      const mMat = computeMaterialSummary(ctx, { from: effFrom, to: effTo, wh: singleWh, whIds: singleWh ? null : effectiveWhIds, whKind: 'all', category, preloaded });
      let inA = 0, outA = 0, endA = 0, endSkus = 0;
      for (const r of mMat.rows) {
        if (canCost) { inA = round2(inA + (+r.inA || 0)); outA = round2(outA + (+r.outA || 0)); endA = round2(endA + (+r.endA || 0)); }
        if (r.endQ > 1e-8) endSkus++;
      }
      const mAmtW = mb.hasAllEst && mb.sumPlanAmt > 0;
      const mComp = mb.compCount === 0 ? null : (mAmtW ? round2(mb.sumCompEstAmt / mb.sumPlanAmt * 100) : round2(mb.sumComp / mb.compCount * 100));
      byMonth.push({
        month: mk,
        submittedLines: mb.submittedLines,
        approvedLines: mb.approvedLines,
        receiptDocs: mb.receiptDocs.size,
        receiptLines: mb.receiptLines,
        returnDocs: mb.returnDocs.size,
        inAmount: canCost ? inA : null,
        outAmount: canCost ? outA : null,
        endValue: canCost ? endA : null,
        endSkuCount: endSkus,
        completionRate: mComp,
        completionMethod: mb.compCount === 0 ? 'none' : (mAmtW ? 'amount_weighted' : 'line_average'),
        completionMethodLabel: mb.compCount === 0 ? '无有效计划' : (mAmtW ? '按估算金额加权' : '按计划行均权（部分行缺少估算单价）'),
      });
    }

    const totalExecRate = totalPlanLines > 0 ? round2(totalExecSum / totalPlanLines * 100) : null;
    const totalPoArrRate = totalPoLines > 0 ? round2(totalPoArrSum / totalPoLines * 100) : null;
    const totalAmtW = allEstPresent && totalPlanEst > 0;
    const totalCompMethod = totalPlanLines === 0 ? 'none' : (totalAmtW ? 'amount_weighted' : 'line_average');
    const totalCompMethodLabel = totalPlanLines === 0 ? '无有效计划' : (totalAmtW ? '按估算金额加权' : '按计划行均权（部分行缺少估算单价）');
    const totalCompRate = totalPlanLines > 0
      ? (totalAmtW ? round2(totalCompEst / totalPlanEst * 100) : round2(totalCompSum / totalPlanLines * 100))
      : null;
    const skuFull = [...skuPlanMap.values()].filter(x => x.plan > 0 && x.arrived >= x.plan - 1e-6).length;
    const skuCompRate = skuPlanMap.size > 0 ? round2(skuFull / skuPlanMap.size * 100) : null;

    const byWarehouse = [...whStatsMap.values()].map(s => {
      const wAmtW = s.hasAllEst && s.sumPlanAmt > 0;
      return {
        whId: s.whId, whName: s.whName, whCode: s.whCode, shared: s.shared, kind: s.kind,
        submittedLines: s.submittedLines, approvedLines: s.approvedLines,
        fullLines: s.fullLines, partialLines: s.partialLines, unarrivedLines: s.unarrivedLines,
        pendingLines: s.pendingLines, overdueLines: s.overdueLines,
        completionRate: s.compCount === 0 ? null : (wAmtW ? round2(s.sumCompEstAmt / s.sumPlanAmt * 100) : round2(s.sumComp / s.compCount * 100)),
        completionMethod: s.compCount === 0 ? 'none' : (wAmtW ? 'amount_weighted' : 'line_average'),
        completionMethodLabel: s.compCount === 0 ? '无有效计划' : (wAmtW ? '按估算金额加权' : '按计划行均权（部分行缺少估算单价）'),
        receiptDocs: s.receiptDocs.size, receiptAmount: canCost ? s.receiptAmount : null,
        endSkuCount: s.endSkuCount, endQtyText: fmtUnitMap(s.endQtyMap).text, endValue: canCost ? s.endValue : null,
      };
    });
    const byWarehouseTotal = {
      submittedLines: byWarehouse.reduce((s, w) => s + w.submittedLines, 0),
      approvedLines: byWarehouse.reduce((s, w) => s + w.approvedLines, 0),
      fullLines: byWarehouse.reduce((s, w) => s + w.fullLines, 0),
      partialLines: byWarehouse.reduce((s, w) => s + w.partialLines, 0),
      unarrivedLines: byWarehouse.reduce((s, w) => s + w.unarrivedLines, 0),
      pendingLines: byWarehouse.reduce((s, w) => s + w.pendingLines, 0),
      overdueLines: byWarehouse.reduce((s, w) => s + w.overdueLines, 0),
      completionRate: totalCompRate,
      completionMethod: totalCompMethod,
      completionMethodLabel: totalCompMethodLabel,
      receiptDocs: recDocIds.size,
      receiptAmount: canCost ? recAmount : null,
      endSkuCount: endSkuSet.size, // SKU 去重，不简单累加
      endQtyText: finalEndQtyFmt.text,
      endValue: canCost ? endValue : null,
    };

    const byDemandUnit = [...duStatsMap.values()].map(d => {
      const dAmtW = d.hasAllEst && d.sumPlanAmt > 0;
      return {
        demandUnitId: d.demandUnitId, demandUnitName: d.demandUnitName,
        approvedLines: d.approvedLines, fullLines: d.fullLines, partialLines: d.partialLines, unarrivedLines: d.unarrivedLines,
        pendingLines: d.pendingLines, overdueLines: d.overdueLines,
        completionRate: d.approvedLines === 0 ? null : (dAmtW ? round2(d.sumCompEstAmt / d.sumPlanAmt * 100) : round2(d.sumComp / d.approvedLines * 100)),
        completionMethod: d.approvedLines === 0 ? 'none' : (dAmtW ? 'amount_weighted' : 'line_average'),
        completionMethodLabel: d.approvedLines === 0 ? '无有效计划' : (dAmtW ? '按估算金额加权' : '按计划行均权（部分行缺少估算单价）'),
        actualAmount: canCost ? d.actualAmount : null,
      };
    }).sort((a, b) => (b.completionRate ?? -1) - (a.completionRate ?? -1) || b.approvedLines - a.approvedLines);

    // I10 + P2-I10: 正库存分类图、负库存分类汇总与零数量非零货值残差三栏分开列示，确保与期末货值 KPI 严格对平
    const topCatMap = new Map();
    const negTopCatMap = new Map();
    const zeroQtyResCatMap = new Map();
    for (const r of matSummary.rows) {
      const isPos = r.endQ > 1e-8;
      const isNeg = r.endQ < -1e-8;
      const isZeroRes = !isPos && !isNeg && canCost && Math.abs(+r.endA || 0) > 0.004;
      if (!isPos && !isNeg && !isZeroRes) continue;
      const targetMap = isPos ? topCatMap : (isNeg ? negTopCatMap : zeroQtyResCatMap);
      const tc = r.topCategory || '未分类';
      const g = targetMap.get(tc) || { topCat: tc, itemCount: 0, units: new Set(), qMap: new Map(), endA: 0 };
      g.itemCount += 1;
      const u = String(r.unit || '件').trim() || '件';
      g.units.add(u);
      addUnitMap(g.qMap, u, r.endQ);
      if (canCost) g.endA = round2(g.endA + (+r.endA || 0));
      targetMap.set(tc, g);
    }
    const fmtCatList = map => [...map.values()].map(g => {
      const endQSplit = fmtUnitMap(g.qMap);
      return {
        topCat: g.topCat,
        itemCount: g.itemCount,
        mixedUnits: g.units.size > 1,
        endQ: g.units.size > 1 ? null : (endQSplit.breakdown[0]?.qty ?? 0),
        endQSplit,
        endQtyText: endQSplit.text,
        endA: canCost ? g.endA : null,
      };
    }).sort((a, b) => compareTopCatNatural ? compareTopCatNatural(a.topCat, b.topCat) : String(a.topCat).localeCompare(String(b.topCat), 'zh-CN'));
    const byTopCategory = fmtCatList(topCatMap);
    const negativeByTopCategory = fmtCatList(negTopCatMap);
    const zeroQtyResidualByTopCategory = fmtCatList(zeroQtyResCatMap);
    const categoryValueReconciliation = {
      rule: 'positive_negative_and_zero_qty_residual_reconciled',
      label: '分类占比按正库存货值统计，负库存与零数量非零货值残差单独列示以严格对平期末库存货值',
      positiveEndValue: canCost ? positiveEndValue : null,
      negativeEndValue: canCost ? negativeEndValue : null,
      zeroQtyResidualValue: canCost ? zeroQtyResidualValue : null,
      netEndValue: canCost ? endValue : null,
      negativeSkuCount: negSkuCount,
      zeroQtyResidualSkuCount,
      matchesKpi: !canCost || Math.abs(round2(positiveEndValue + negativeEndValue + zeroQtyResidualValue) - endValue) < 0.01,
    };

    const consumptionTop10 = [...consumeMap.values()]
      .map(c => ({
        productId: c.productId, sku: c.sku, name: c.name, unit: c.unit,
        qty: c.qty, docCount: c.docIds.size, lineCount: c.lineCount,
        amount: canCost ? c.amount : null,
      }))
      .sort((a, b) => canCost ? (b.amount - a.amount) : (b.docCount - a.docCount || b.lineCount - a.lineCount))
      .slice(0, 10);

    const byMonthTotal = {
      submittedLines: byMonth.reduce((s, m) => s + m.submittedLines, 0),
      approvedLines: byMonth.reduce((s, m) => s + m.approvedLines, 0),
      receiptDocs: recDocIds.size,
      receiptLines: byMonth.reduce((s, m) => s + m.receiptLines, 0),
      returnDocs: retDocIds.size,
      inAmount: canCost ? round2(byMonth.reduce((s, m) => s + (+m.inAmount || 0), 0)) : null,
      outAmount: canCost ? round2(byMonth.reduce((s, m) => s + (+m.outAmount || 0), 0)) : null,
      // 余额不能累加：取最后一个统计截止日
      endValue: canCost ? endValue : null,
      endSkuCount: endSkuSet.size,
      completionRate: totalCompRate,
      completionMethod: totalCompMethod,
      completionMethodLabel: totalCompMethodLabel,
    };

    const notes = [];
    if (demandUnitId) notes.push('已按需求单位筛选采购计划、关联到货、退货与领用消耗；物理期末库存仍按所选授权仓库口径统计。');
    if (totalPlanLines > 0) notes.push(`计划完成率权重口径：${totalCompMethodLabel}。`);
    if (legacyEstimatedSubmits > 0) notes.push(`有 ${legacyEstimatedSubmits} 张历史采购申请缺少提交操作记录，已按申请日期兼容统计。`);
    if (unattributedPlans > 0) notes.push(`有 ${unattributedPlans} 条采购计划未明确绑定单一仓库（仅管理员可见，未向受限仓库账号暴露）。`);
    if (crossWhRestrictedLines > 0) notes.push(`有 ${crossWhRestrictedLines} 条采购计划存在跨仓集中收货，仅计入聚合完成状态，已隐藏未授权收货仓单号与金额。`);
    if (estimatedDuAttributionCount > 0) notes.push('部分历史同商品多行异价或收退货关联缺少稳定明细行标识，相关金额按日志总额或比例估算，请结合原凭证核对。');
    if ((matSummary.ambiguousCategories || []).length > 0) notes.push(`存在 ${matSummary.ambiguousCategories.length} 个多候选同名分类，请人工核对。`);

    const result = {
      scope: {
        from, to, whIds: reqWhIds, demandUnitId, category, planScope,
        restricted: !!whScope, mode: whPol.mode,
        authorizedWarehouses: authWhs.map(w => ({ id: w.id, name: w.name, code: w.code || '', shared: !!w.shared, kind: w.kind || 'warehouse' })),
      },
      permissions: { canCost, canExport: isAdmin || ctx.perms.has('inv.export') || ctx.perms.has('reports') },
      kpis: {
        planSubmitted: {
          docCount: subDocIds.size, lineCount: subLines,
          approvedLines: subApproved, pendingApprovalLines: subPendingAppr, rejectedOrCancelledLines: subRejected,
          qtyByUnit: fmtUnitMap(subQtyMap), estAmount: canCost ? subEstAmt : null,
        },
        purchaseReceipt: {
          docCount: recDocIds.size, lineCount: recLineCount, skuCount: recSkuIds.size,
          qtyByUnit: fmtUnitMap(recQtyMap), amount: canCost ? recAmount : null,
          returnDocs: retDocIds.size, returnQtyByUnit: fmtUnitMap(retQtyMap), returnAmount: canCost ? retAmount : null,
          netQtyByUnit: fmtUnitMap(netQtyMap), netAmount: canCost ? round2(recAmount - retAmount) : null,
        },
        planPending: {
          lineCount: pendLines, partialLines: pendPartial, unarrivedLines: pendUnarrived,
          overdueLines: pendOverdue, crossWhRestrictedLines,
          remainingQtyByUnit: fmtUnitMap(pendRemMap), overQtyByUnit: fmtUnitMap(pendOverMap),
        },
        rates: {
          execRate: totalExecRate, poArrivalRate: totalPoArrRate,
          completionRate: totalCompRate, completionMethod: totalCompMethod, completionMethodLabel: totalCompMethodLabel,
          skuCompletionRate: skuCompRate,
        },
        endingStock: {
          skuCount: endSkuSet.size, negativeSkuCount: negSkuCount, lowStockCount,
          qtyByUnit: finalEndQtyFmt,
          endingValue: canCost ? endValue : null,
          positiveEndValue: canCost ? positiveEndValue : null,
          negativeEndValue: canCost ? negativeEndValue : null,
          zeroQtyResidualValue: canCost ? zeroQtyResidualValue : null,
          zeroQtyResidualSkuCount,
          isToday: to >= td,
        },
      },
      byWarehouse, byWarehouseTotal,
      byDemandUnit, byMonth, byMonthTotal,
      byTopCategory,
      negativeByTopCategory,
      zeroQtyResidualByTopCategory,
      categoryValueReconciliation,
      rankings: { consumptionTop10 },
      alerts: {
        overduePlans: overdueAlerts.slice(0, 100),
        lowStock: lowStockAlerts.slice(0, 100),
        negativeStock: negStockAlerts.slice(0, 100),
        zeroQtyValueResiduals: zeroQtyResidualAlerts.slice(0, 100),
        checkDiffs: checkDiffAlerts.slice(0, 100),
      },
      warnings: {
        legacyEstimatedSubmits, unattributedPlans, crossWhRestrictedLines,
        estimatedDemandUnitAttribution: estimatedDuAttributionCount > 0,
        estimatedDuAttributionCount,
        ambiguousCategories: matSummary.ambiguousCategories || [],
        singleWhAvgNote: matSummary.singleWhAvgNote || '',
        notes,
      },
      drill: view === 'summary' ? null : {
        planLines: drillPlanLines.slice(0, 500),
        receiptDocs: drillReceiptDocs.slice(0, 300),
        pendingLines: drillPendingLines.slice(0, 500),
        consumptionItems: drillConsume.slice(0, 300),
      },
    };
    cache.set(cacheKey, { at: Date.now(), data: result });
    while (cache.size > 40) cache.delete(cache.keys().next().value);
    return result;
  }

  return { computeInventoryOverview, clearCache };
}

module.exports = { createInventoryOverview };
