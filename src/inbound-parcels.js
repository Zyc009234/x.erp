'use strict';

const DEFAULT_PARCEL_CONFIG = {
  enabled: false,
};

const ALIBABA_HEADER_ALIASES = {
  orderNo: ['订单编号', '订单号', '主订单号', '采购单号', '平台单号', 'order no', 'order_no', 'order number', 'orderid'],
  supplierName: ['卖家公司名', '卖家名称', '供应商', '供应商名称', '商家名称', '店铺名称', 'seller', 'supplier', 'vendor'],
  carrier: ['物流公司', '快递公司', '承运商', '物流商', '快递', 'carrier', 'logistics', 'courier'],
  trackingNo: ['运单号', '物流单号', '快递单号', '运单编号', '快递号', '物流编号', '发货单号', 'tracking no', 'tracking_no', 'tracking number', 'waybill'],
  destAddress: ['收货地址', '收件地址', '目的地址', '配送地址', '收货地点', 'shipping address', 'address', 'destination'],
  pieces: ['件数', '包裹数', '箱数', '总件数', 'pieces', 'packages', 'parcel count'],
  qty: ['数量', '货品数量', '采购数量', 'qty', 'quantity'],
  itemSummary: ['货品标题', '商品名称', '产品名称', '货品名称', '品名', '货物描述', 'item', 'product', 'title', 'goods'],
};

const ALLOWED_MAP_FIELDS = ['orderNo', 'supplierName', 'carrier', 'trackingNo', 'destAddress', 'pieces', 'qty', 'itemSummary'];

function normalizeParcelConfig(raw) {
  return {
    enabled: !!(raw && typeof raw === 'object' && raw.enabled === true),
  };
}

function asText(v, maxLen = 200) {
  if (v == null) return '';
  if (typeof v === 'object') return '';
  return String(v).replace(/\r\n/g, '\n').replace(/[\u200B-\u200D\uFEFF]/g, '').trim().slice(0, maxLen);
}

function normKey(s) {
  return String(s || '').replace(/\s+/g, '').replace(/[：:()（）_\-\/]/g, '').toLowerCase();
}

function normalizeHeaderMapping(headers, explicitMapping) {
  const hdrs = Array.isArray(headers) ? headers.map(h => String(h ?? '').trim()) : [];
  const mapping = {};
  if (explicitMapping && typeof explicitMapping === 'object') {
    for (const field of ALLOWED_MAP_FIELDS) {
      const val = explicitMapping[field];
      if (val === undefined || val === null || val === '') continue;
      if (typeof val === 'number' && Number.isInteger(val) && val >= 0 && val < hdrs.length) {
        mapping[field] = val;
      } else if (typeof val === 'string') {
        const idx = hdrs.indexOf(val.trim());
        if (idx >= 0) mapping[field] = idx;
      }
    }
  }
  const usedIdx = new Set(Object.values(mapping));
  for (const field of ALLOWED_MAP_FIELDS) {
    if (field in mapping) continue;
    const aliases = ALIBABA_HEADER_ALIASES[field] || [];
    const normAliases = aliases.map(normKey);
    // Exact normalized match first
    let found = hdrs.findIndex((h, i) => !usedIdx.has(i) && normAliases.includes(normKey(h)));
    // Contains match fallback for headers like "运单号(必填)" or "收货地址/门店"
    if (found < 0) {
      found = hdrs.findIndex((h, i) => {
        if (usedIdx.has(i)) return false;
        const nk = normKey(h);
        if (!nk) return false;
        return normAliases.some(a => a.length >= 2 && nk.includes(a));
      });
    }
    if (found >= 0) {
      mapping[field] = found;
      usedIdx.add(found);
    }
  }
  const mappedIndices = new Set(Object.values(mapping));
  const ignoredHeaders = hdrs.filter((_, i) => !mappedIndices.has(i));
  return { headers: hdrs, mapping, ignoredHeaders };
}

function splitTrackingTokens(raw) {
  const s = asText(raw, 500);
  if (!s) return [];
  const cleaned = s.replace(/^[单号：:\s]+/, '').trim();
  if (!cleaned) return [];
  const tokens = cleaned
    .split(/[\n\r,，;；|、\/]+/)
    .map(t => t.trim())
    .filter(t => t && !/^(无|暂无|无单号|待发|待填|空|-+|—+|N\/A|none|null)$/i.test(t));
  if (tokens.length === 1 && /\s{1,}/.test(tokens[0])) {
    const spaceParts = tokens[0].split(/\s+/).map(t => t.trim()).filter(Boolean);
    if (spaceParts.length > 1 && spaceParts.every(p => /^[A-Za-z0-9\-_]{6,}$/.test(p))) {
      return [...new Set(spaceParts)];
    }
  }
  return [...new Set(tokens)];
}

function parseBatchText(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n').map(l => l.trim()).filter(Boolean);
  const items = [];
  const seen = new Set();
  const duplicates = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const parts = line.includes('\t') ? line.split('\t') : line.split(/[,，;；|]+/);
    const trackingNo = asText(parts[0], 100);
    if (!trackingNo) continue;
    const key = trackingNo.toLowerCase();
    if (seen.has(key)) {
      duplicates.push({ lineNo: i + 1, trackingNo });
      continue;
    }
    seen.add(key);
    const carrier = asText(parts[1] || '', 80);
    const supplierName = asText(parts[2] || '', 120);
    const orderNo = asText(parts[3] || '', 100);
    const piecesRaw = Number(parts[4]);
    const totalPieces = Number.isFinite(piecesRaw) && piecesRaw > 0 ? Math.min(99999, Math.round(piecesRaw)) : 1;
    const destAddress = asText(parts[5] || '', 240);
    items.push({ lineNo: i + 1, trackingNo, carrier, supplierName, orderNo, totalPieces, destAddress });
  }
  return { items, duplicates, totalLines: lines.length };
}

function parseImportTable({ headers, rows, explicitMapping, existingTrackingSet, includeEmptyTracking = false }) {
  const { headers: hdrs, mapping, ignoredHeaders } = normalizeHeaderMapping(headers, explicitMapping);
  const srcRows = Array.isArray(rows) ? rows : [];
  const cell = (row, field) => {
    const idx = mapping[field];
    if (idx == null || idx < 0) return '';
    const raw = Array.isArray(row) ? row[idx] : (row && typeof row === 'object' ? row[hdrs[idx]] : '');
    return asText(raw, 400);
  };
  const byTracking = new Map();
  const emptyTrackingRows = [];
  const existingDuplicates = [];
  let splitMultiTrackingCount = 0;
  let mergedRowCount = 0;
  let rawRowCount = 0;

  for (let i = 0; i < srcRows.length; i++) {
    const row = srcRows[i];
    if (!row || (Array.isArray(row) && row.every(v => !asText(v, 50)))) continue;
    rawRowCount++;
    const rowNo = i + 2; // 1-based + header row
    const orderNo = cell(row, 'orderNo');
    const supplierName = cell(row, 'supplierName');
    const carrier = cell(row, 'carrier');
    const destAddress = cell(row, 'destAddress');
    const itemSummary = cell(row, 'itemSummary');
    const rawTracking = cell(row, 'trackingNo');
    const rawPieces = cell(row, 'pieces');
    const parsedPieces = Number(rawPieces);
    const pieces = Number.isFinite(parsedPieces) && parsedPieces > 0 ? Math.min(99999, Math.round(parsedPieces)) : 1;
    const tokens = splitTrackingTokens(rawTracking);

    if (!tokens.length) {
      emptyTrackingRows.push({
        rowNo,
        orderNo,
        supplierName,
        carrier,
        destAddress,
        itemSummary,
        totalPieces: pieces,
        reason: rawTracking ? '运单号内容无效，需人工核对' : '空运单号，需人工核对',
      });
      continue;
    }

    if (tokens.length > 1) splitMultiTrackingCount += (tokens.length - 1);

    for (const trackingNo of tokens) {
      const key = trackingNo.toLowerCase();
      if (existingTrackingSet && existingTrackingSet.has(key)) {
        if (!existingDuplicates.some(d => d.trackingNo.toLowerCase() === key)) {
          existingDuplicates.push({ rowNo, trackingNo, orderNo, supplierName, carrier });
        }
        continue;
      }
      if (byTracking.has(key)) {
        mergedRowCount++;
        const ex = byTracking.get(key);
        ex.sourceRowCount++;
        if (orderNo && !ex.orderNos.includes(orderNo)) ex.orderNos.push(orderNo);
        if (!ex.supplierName && supplierName) ex.supplierName = supplierName;
        if (!ex.carrier && carrier) ex.carrier = carrier;
        if (!ex.destAddress && destAddress) ex.destAddress = destAddress;
        if (itemSummary && ex.itemSummaries.length < 5 && !ex.itemSummaries.includes(itemSummary)) {
          ex.itemSummaries.push(itemSummary);
        }
        if (rawPieces && parsedPieces > ex.totalPieces) ex.totalPieces = pieces;
      } else {
        byTracking.set(key, {
          trackingNo,
          orderNos: orderNo ? [orderNo] : [],
          supplierName,
          carrier,
          destAddress,
          totalPieces: pieces,
          itemSummaries: itemSummary ? [itemSummary] : [],
          sourceRowCount: 1,
          firstRowNo: rowNo,
          needsTrackingReview: false,
        });
      }
    }
  }

  const parcels = [...byTracking.values()].map(p => ({
    trackingNo: p.trackingNo,
    orderNo: p.orderNos.join(', ').slice(0, 200),
    supplierName: p.supplierName,
    carrier: p.carrier,
    destAddress: p.destAddress,
    totalPieces: p.totalPieces,
    itemSummary: p.itemSummaries.join(' / ').slice(0, 300),
    sourceRowCount: p.sourceRowCount,
    firstRowNo: p.firstRowNo,
    needsTrackingReview: false,
  }));

  const emptyCandidates = includeEmptyTracking
    ? emptyTrackingRows.map(r => ({
        trackingNo: '',
        orderNo: r.orderNo,
        supplierName: r.supplierName,
        carrier: r.carrier,
        destAddress: r.destAddress,
        totalPieces: r.totalPieces,
        itemSummary: r.itemSummary,
        sourceRowCount: 1,
        firstRowNo: r.rowNo,
        needsTrackingReview: true,
      }))
    : [];

  return {
    headers: hdrs,
    mapping,
    ignoredHeaders,
    stats: {
      rawRowCount,
      uniqueParcelCount: parcels.length,
      mergedRowCount,
      splitMultiTrackingCount,
      existingDuplicateCount: existingDuplicates.length,
      emptyTrackingCount: emptyTrackingRows.length,
      ignoredColumnCount: ignoredHeaders.length,
      willCommitCount: parcels.length + emptyCandidates.length,
    },
    parcels,
    emptyTrackingRows,
    existingDuplicates,
    emptyCandidates,
  };
}

function createInboundParcels(deps) {
  const {
    route, tx, get, list, put, del, getMeta, setMeta, uid, fail, audit, str, today,
  } = deps;

  const nowIso = () => new Date().toISOString();

  const getConfig = () => normalizeParcelConfig((getMeta('settings', {}) || {}).inboundParcelConfig);
  const ensureEnabled = () => {
    if (!getConfig().enabled) fail('快递签收台账尚未启用，请管理员到「系统设置 → 常规设置」开启', 400);
  };
  const canView = ctx => ctx.user.role === 'admin' || ['inv.view', 'inv.in', 'purchase'].some(p => ctx.perms.has(p));
  const canWrite = ctx => ctx.user.role === 'admin' || ['inv.in', 'purchase'].some(p => ctx.perms.has(p));
  const requireView = ctx => { if (!canView(ctx)) fail('没有权限查看快递签收台账', 403); };
  const requireWrite = ctx => { if (!canWrite(ctx)) fail('没有权限操作快递签收台账', 403); };
  const isKdnConfigured = () => {
    const k = (getMeta('settings', {}) || {}).kdn || {};
    return !!(k.ebusinessId && k.apiKey);
  };

  const stationReferenced = stationId => {
    const parcels = list('inboundParcels') || [];
    for (const p of parcels) {
      if ((p.routeSteps || []).some(st => st.stationId === stationId)) return '历史包裹路线记录';
      if ((p.logs || []).some(lg => lg.stationId === stationId)) return '历史签收审计记录';
    }
    const routes = list('parcelRoutes') || [];
    if (routes.some(r => (r.stationIds || []).includes(stationId))) return '路线模板';
    const cons = list('parcelConsolidations') || [];
    if (cons.some(c => (c.routeSteps || []).some(st => st.stationId === stationId))) return '合并运输记录';
    return '';
  };

  const buildRouteSteps = (routeId, explicitStationIds) => {
    const stations = list('parcelStations') || [];
    const stMap = new Map(stations.map(s => [s.id, s]));
    let stationIds = [];
    let resolvedRouteId = '';
    let resolvedRouteName = '';

    if (Array.isArray(explicitStationIds) && explicitStationIds.length) {
      stationIds = explicitStationIds.map(x => str(x, 64)).filter(Boolean);
      resolvedRouteName = '自定义路线';
    } else if (routeId) {
      const rt = get('parcelRoutes', str(routeId, 64));
      if (!rt) fail('所选路线模板不存在');
      if (rt.enabled === false) fail(`路线模板「${rt.name}」已停用，请选择其他路线`);
      stationIds = Array.isArray(rt.stationIds) ? rt.stationIds : [];
      resolvedRouteId = rt.id;
      resolvedRouteName = rt.name;
    } else {
      const enabledRoutes = (list('parcelRoutes') || []).filter(r => r.enabled !== false);
      if (enabledRoutes.length === 1) {
        stationIds = enabledRoutes[0].stationIds || [];
        resolvedRouteId = enabledRoutes[0].id;
        resolvedRouteName = enabledRoutes[0].name;
      } else {
        const activeStations = stations.filter(s => s.enabled !== false).sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
        if (!activeStations.length) fail('请先在「站点与路线模板」中创建至少一个启用站点或路线模板');
        stationIds = [activeStations[activeStations.length - 1].id];
        resolvedRouteName = '默认直达';
      }
    }

    if (!stationIds.length) fail('路线至少需要包含一个站点');
    const steps = stationIds.map((sid, idx) => {
      const st = stMap.get(sid);
      if (!st) fail(`站点不存在（ID: ${sid}）`);
      if (st.enabled === false) fail(`站点「${st.name}」已停用，不能用于新包裹`);
      return {
        stepIndex: idx,
        stationId: st.id,
        stationName: st.name,
        stationAddress: st.address || '',
        stationKind: st.kind || '自定义',
        status: 'pending', // 'pending' | 'confirmed' | 'exception'
        receiver: '',
        receivedAt: '',
        pieces: 0,
        note: '',
        exceptionReason: '',
        confirmedBy: '',
      };
    });
    return { routeId: resolvedRouteId, routeName: resolvedRouteName, routeSteps: steps };
  };

  const recomputeParcelStatus = p => {
    const steps = Array.isArray(p.routeSteps) ? p.routeSteps : [];
    const excStep = steps.find(st => st.status === 'exception');
    if (excStep) { p.status = '异常'; return; }
    let nextIdx = 0;
    while (nextIdx < steps.length && steps[nextIdx].status === 'confirmed') nextIdx++;
    p.currentStepIndex = nextIdx;
    if (steps.length > 0 && nextIdx >= steps.length) p.status = '已完成';
    else if (nextIdx > 0) p.status = '在途';
    else p.status = '待签收';
  };

  const recomputeConsolidationStatus = c => {
    const pids = Array.isArray(c.parcelIds) ? c.parcelIds : [];
    const verMap = c.verifiedMap && typeof c.verifiedMap === 'object' ? c.verifiedMap : {};
    if (!pids.length) { c.status = '已拆分'; return; }
    const vCount = pids.filter(id => verMap[id] && verMap[id].verified).length;
    if (vCount === pids.length) c.status = '已全部核对';
    else if (vCount > 0) c.status = '部分到达/核对中';
    else c.status = '已合并';
  };

  const appendLog = (p, ctx, action, extra = {}) => {
    if (!Array.isArray(p.logs)) p.logs = [];
    p.logs.push({
      id: uid(),
      action,
      operator: ctx.user.name || ctx.user.username || 'system',
      operatorId: ctx.user.id || '',
      at: nowIso(),
      ...extra,
    });
  };

  const createParcelRecord = (ctx, payload, importSource = 'manual') => {
    const trackingNo = asText(payload.trackingNo, 120);
    const needsTrackingReview = !trackingNo || payload.needsTrackingReview === true;
    if (trackingNo) {
      const dup = (list('inboundParcels') || []).find(x => x.trackingNo && x.trackingNo.toLowerCase() === trackingNo.toLowerCase());
      if (dup) fail(`运单号「${trackingNo}」已存在，请勿重复登记`, 409);
    }
    const { routeId, routeName, routeSteps } = buildRouteSteps(payload.routeId, payload.stationIds);
    const piecesRaw = Number(payload.totalPieces);
    const totalPieces = Number.isFinite(piecesRaw) && piecesRaw > 0 ? Math.min(99999, Math.round(piecesRaw)) : 1;
    const kdnOk = isKdnConfigured();
    const rec = {
      id: uid(),
      trackingNo,
      needsTrackingReview,
      carrier: asText(payload.carrier, 80),
      supplierId: str(payload.supplierId, 64),
      supplierName: asText(payload.supplierName, 120),
      orderNo: asText(payload.orderNo, 200),
      destAddress: asText(payload.destAddress, 240),
      itemSummary: asText(payload.itemSummary, 300),
      totalPieces,
      routeId,
      routeName,
      routeSteps,
      currentStepIndex: 0,
      status: '待签收',
      carrierTrackingStatus: '未查询',
      carrierTrackingNote: kdnOk ? '尚未执行承运商轨迹查询' : '未配置承运商查询，仅记录实收签收（不推断丢失）',
      consolidationId: '',
      finalVerified: false,
      importSource,
      remark: asText(payload.remark, 300),
      createdDate: today(),
      createdAt: nowIso(),
      createdBy: ctx.user.name || ctx.user.username || '',
      logs: [],
    };
    appendLog(rec, ctx, 'create', {
      note: trackingNo
        ? `登记包裹（${routeName}，共 ${routeSteps.length} 站）`
        : '无运单号记录登记，待人工核对补录运单号',
      routeName,
      stepCount: routeSteps.length,
    });
    put('inboundParcels', rec);
    return rec;
  };

  // ---------- Config ----------
  route('GET', '/api/inbound-parcels/config', ctx => {
    requireView(ctx);
    return { ...getConfig(), carrierQueryConfigured: isKdnConfigured() };
  });
  route('PUT', '/api/inbound-parcels/config', ctx => tx(() => {
    const s = getMeta('settings', {});
    const nextCfg = normalizeParcelConfig(ctx.body || {});
    s.inboundParcelConfig = nextCfg;
    setMeta('settings', s);
    audit(ctx, 'settings', 'inboundParcelConfig', `快递签收台账：${nextCfg.enabled ? '启用' : '关闭'}`);
    return { ...nextCfg, carrierQueryConfigured: isKdnConfigured() };
  }), { admin: true });

  // ---------- Dashboard Summary ----------
  route('GET', '/api/inbound-parcels/summary', ctx => {
    if (!canView(ctx) || !getConfig().enabled) {
      return { enabled: false, pendingCount: 0, inTransitCount: 0, exceptionCount: 0, needsReviewCount: 0, totalActive: 0, carrierQueryConfigured: false };
    }
    const all = list('inboundParcels') || [];
    const pendingCount = all.filter(p => p.status === '待签收').length;
    const inTransitCount = all.filter(p => p.status === '在途').length;
    const exceptionCount = all.filter(p => p.status === '异常').length;
    const needsReviewCount = all.filter(p => p.needsTrackingReview && !p.trackingNo).length;
    return {
      enabled: true,
      total: all.length,
      pendingCount,
      inTransitCount,
      exceptionCount,
      needsReviewCount,
      completedCount: all.filter(p => p.status === '已完成').length,
      totalActive: pendingCount + inTransitCount + exceptionCount,
      carrierQueryConfigured: isKdnConfigured(),
    };
  });

  // ---------- Stations CRUD ----------
  route('GET', '/api/inbound-parcels/stations', ctx => {
    requireView(ctx);
    ensureEnabled();
    const stations = (list('parcelStations') || []).slice().sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0) || String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    return stations.map(s => ({ ...s, referencedBy: stationReferenced(s.id) }));
  });
  route('POST', '/api/inbound-parcels/stations', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const b = ctx.body || {};
    const name = asText(b.name, 80);
    if (!name) fail('站点名称不能为空');
    const all = list('parcelStations') || [];
    if (all.some(s => s.name === name)) fail(`站点名称「${name}」已存在`);
    const rec = {
      id: uid(),
      name,
      address: asText(b.address, 240),
      kind: asText(b.kind || '自定义', 30) || '自定义',
      sortOrder: Number.isFinite(Number(b.sortOrder)) ? Number(b.sortOrder) : (all.length + 1) * 10,
      enabled: b.enabled !== false,
      remark: asText(b.remark, 200),
      createdAt: nowIso(),
    };
    put('parcelStations', rec);
    audit(ctx, 'parcelStation', rec.id, `新增签收站点：${rec.name}`);
    return rec;
  }));
  route('PUT', '/api/inbound-parcels/stations/:id', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const existing = get('parcelStations', ctx.params.id);
    if (!existing) fail('站点不存在', 404);
    const b = ctx.body || {};
    const name = b.name !== undefined ? asText(b.name, 80) : existing.name;
    if (!name) fail('站点名称不能为空');
    if ((list('parcelStations') || []).some(s => s.id !== existing.id && s.name === name)) fail(`站点名称「${name}」已存在`);
    const next = {
      ...existing,
      name,
      address: b.address !== undefined ? asText(b.address, 240) : existing.address,
      kind: b.kind !== undefined ? (asText(b.kind, 30) || '自定义') : existing.kind,
      sortOrder: b.sortOrder !== undefined && Number.isFinite(Number(b.sortOrder)) ? Number(b.sortOrder) : existing.sortOrder,
      enabled: b.enabled !== undefined ? !!b.enabled : existing.enabled,
      remark: b.remark !== undefined ? asText(b.remark, 200) : existing.remark,
      updatedAt: nowIso(),
    };
    // Intentionally does NOT alter existing inboundParcels.routeSteps snapshots
    put('parcelStations', next);
    audit(ctx, 'parcelStation', next.id, `更新签收站点：${next.name}（${next.enabled ? '启用' : '停用'}）`);
    return next;
  }));
  route('DELETE', '/api/inbound-parcels/stations/:id', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const existing = get('parcelStations', ctx.params.id);
    if (!existing) fail('站点不存在', 404);
    const ref = stationReferenced(existing.id);
    if (ref) fail(`站点「${existing.name}」已被${ref}引用，不可删除，请改为停用`, 400);
    del('parcelStations', existing.id);
    audit(ctx, 'parcelStation', existing.id, `删除签收站点：${existing.name}`);
    return { ok: true, id: existing.id };
  }));

  // ---------- Routes CRUD ----------
  route('GET', '/api/inbound-parcels/routes', ctx => {
    requireView(ctx);
    ensureEnabled();
    const stMap = new Map((list('parcelStations') || []).map(s => [s.id, s]));
    return (list('parcelRoutes') || []).slice().sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || ''))).map(r => ({
      ...r,
      stations: (r.stationIds || []).map(sid => stMap.get(sid) ? { id: sid, name: stMap.get(sid).name, address: stMap.get(sid).address || '', enabled: stMap.get(sid).enabled !== false } : { id: sid, name: '(已删站点)', address: '', enabled: false }),
    }));
  });
  const validateRouteStations = rawIds => {
    if (!Array.isArray(rawIds) || !rawIds.length) fail('路线模板至少需要选择一个站点');
    const stMap = new Map((list('parcelStations') || []).map(s => [s.id, s]));
    const ids = rawIds.map(x => str(x, 64)).filter(Boolean);
    if (!ids.length) fail('路线模板至少需要选择一个有效站点');
    for (let i = 0; i < ids.length; i++) {
      const st = stMap.get(ids[i]);
      if (!st) fail(`站点不存在（ID: ${ids[i]}）`);
      if (i > 0 && ids[i] === ids[i - 1]) fail(`路线中不能连续重复选择同一站点「${st.name}」`);
    }
    return ids;
  };
  route('POST', '/api/inbound-parcels/routes', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const b = ctx.body || {};
    const name = asText(b.name, 80);
    if (!name) fail('路线名称不能为空');
    if ((list('parcelRoutes') || []).some(r => r.name === name)) fail(`路线名称「${name}」已存在`);
    const stationIds = validateRouteStations(b.stationIds);
    const rec = {
      id: uid(),
      name,
      stationIds,
      enabled: b.enabled !== false,
      remark: asText(b.remark, 200),
      createdAt: nowIso(),
    };
    put('parcelRoutes', rec);
    audit(ctx, 'parcelRoute', rec.id, `新增路线模板：${rec.name}（${stationIds.length} 站）`);
    return rec;
  }));
  route('PUT', '/api/inbound-parcels/routes/:id', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const existing = get('parcelRoutes', ctx.params.id);
    if (!existing) fail('路线模板不存在', 404);
    const b = ctx.body || {};
    const name = b.name !== undefined ? asText(b.name, 80) : existing.name;
    if (!name) fail('路线名称不能为空');
    if ((list('parcelRoutes') || []).some(r => r.id !== existing.id && r.name === name)) fail(`路线名称「${name}」已存在`);
    const stationIds = b.stationIds !== undefined ? validateRouteStations(b.stationIds) : existing.stationIds;
    const next = {
      ...existing,
      name,
      stationIds,
      enabled: b.enabled !== undefined ? !!b.enabled : existing.enabled,
      remark: b.remark !== undefined ? asText(b.remark, 200) : existing.remark,
      updatedAt: nowIso(),
    };
    // Intentionally does NOT alter existing inboundParcels.routeSteps snapshots
    put('parcelRoutes', next);
    audit(ctx, 'parcelRoute', next.id, `更新路线模板：${next.name}（不影响已登记包裹历史路线）`);
    return next;
  }));
  route('DELETE', '/api/inbound-parcels/routes/:id', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const existing = get('parcelRoutes', ctx.params.id);
    if (!existing) fail('路线模板不存在', 404);
    del('parcelRoutes', existing.id);
    audit(ctx, 'parcelRoute', existing.id, `删除路线模板：${existing.name}（已登记包裹保留路线快照）`);
    return { ok: true, id: existing.id };
  }));

  // ---------- Parcels List & CRUD ----------
  route('GET', '/api/inbound-parcels', ctx => {
    requireView(ctx);
    ensureEnabled();
    const q = ctx.query || {};
    const getQ = k => (q.get ? q.get(k) : q[k]) || '';
    const kw = String(getQ('q')).trim().toLowerCase();
    const stationId = String(getQ('stationId')).trim();
    const routeId = String(getQ('routeId')).trim();
    const supplier = String(getQ('supplier')).trim().toLowerCase();
    const carrier = String(getQ('carrier')).trim().toLowerCase();
    const status = String(getQ('status')).trim();
    const from = String(getQ('from')).trim();
    const to = String(getQ('to')).trim();
    const consolidationId = String(getQ('consolidationId')).trim();
    const needsReview = String(getQ('needsTrackingReview')).trim();

    const all = (list('inboundParcels') || []).slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    const filtered = all.filter(p => {
      if (kw) {
        const hay = [p.trackingNo, p.orderNo, p.supplierName, p.carrier, p.destAddress, p.itemSummary, p.routeName, p.remark].join(' ').toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      if (stationId && !(p.routeSteps || []).some(st => st.stationId === stationId)) return false;
      if (routeId && p.routeId !== routeId) return false;
      if (supplier && !String(p.supplierName || '').toLowerCase().includes(supplier)) return false;
      if (carrier && !String(p.carrier || '').toLowerCase().includes(carrier)) return false;
      if (status && p.status !== status) return false;
      if (from && String(p.createdDate || '').slice(0, 10) < from) return false;
      if (to && String(p.createdDate || '').slice(0, 10) > to) return false;
      if (consolidationId && p.consolidationId !== consolidationId) return false;
      if (needsReview === '1' && !p.needsTrackingReview) return false;
      return true;
    });

    return {
      items: filtered,
      kpis: {
        total: all.length,
        pending: all.filter(p => p.status === '待签收').length,
        inTransit: all.filter(p => p.status === '在途').length,
        completed: all.filter(p => p.status === '已完成').length,
        exception: all.filter(p => p.status === '异常').length,
        needsReview: all.filter(p => p.needsTrackingReview && !p.trackingNo).length,
      },
      carrierQueryConfigured: isKdnConfigured(),
    };
  });

  route('POST', '/api/inbound-parcels', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const rec = createParcelRecord(ctx, ctx.body || {}, asText(ctx.body?.importSource || 'manual', 40) || 'manual');
    audit(ctx, 'inboundParcel', rec.id, `登记快递包裹：${rec.trackingNo || '(待核对空单号)'}`);
    return rec;
  }));

  route('PUT', '/api/inbound-parcels/:id', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const p = get('inboundParcels', ctx.params.id);
    if (!p) fail('包裹记录不存在', 404);
    const b = ctx.body || {};
    const changes = [];
    if (b.trackingNo !== undefined) {
      const nextNo = asText(b.trackingNo, 120);
      if (nextNo && nextNo !== p.trackingNo) {
        const dup = (list('inboundParcels') || []).find(x => x.id !== p.id && x.trackingNo && x.trackingNo.toLowerCase() === nextNo.toLowerCase());
        if (dup) fail(`运单号「${nextNo}」已存在，不能重复`, 409);
        changes.push(`运单号：${p.trackingNo || '(空)'} → ${nextNo}`);
        p.trackingNo = nextNo;
        p.needsTrackingReview = false;
      }
    }
    if (b.carrier !== undefined) { p.carrier = asText(b.carrier, 80); changes.push('更新物流公司'); }
    if (b.supplierName !== undefined) { p.supplierName = asText(b.supplierName, 120); changes.push('更新供应商'); }
    if (b.orderNo !== undefined) { p.orderNo = asText(b.orderNo, 200); changes.push('更新关联订单号'); }
    if (b.destAddress !== undefined) { p.destAddress = asText(b.destAddress, 240); changes.push('更新收货地址'); }
    if (b.remark !== undefined) { p.remark = asText(b.remark, 300); changes.push('更新备注'); }
    if (b.totalPieces !== undefined) {
      const pc = Number(b.totalPieces);
      if (Number.isFinite(pc) && pc > 0) { p.totalPieces = Math.min(99999, Math.round(pc)); changes.push(`更新件数为 ${p.totalPieces}`); }
    }
    if (changes.length) {
      p.updatedAt = nowIso();
      appendLog(p, ctx, 'update_meta', { note: changes.join('；') });
      put('inboundParcels', p);
      audit(ctx, 'inboundParcel', p.id, `修改包裹信息：${p.trackingNo || p.id}（${changes.join('；')}）`);
    }
    return p;
  }));

  // ---------- Batch Text Paste ----------
  route('POST', '/api/inbound-parcels/batch-text', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const b = ctx.body || {};
    const parsed = parseBatchText(b.text || '');
    if (!parsed.items.length) fail('未识别到有效的运单号行');
    const existingSet = new Set((list('inboundParcels') || []).filter(x => x.trackingNo).map(x => x.trackingNo.toLowerCase()));
    const created = [];
    const skipped = [];
    for (const item of parsed.items) {
      if (existingSet.has(item.trackingNo.toLowerCase())) {
        skipped.push({ trackingNo: item.trackingNo, reason: '运单号已存在' });
        continue;
      }
      const rec = createParcelRecord(ctx, {
        ...item,
        carrier: item.carrier || b.carrier || '',
        supplierName: item.supplierName || b.supplierName || '',
        routeId: b.routeId || '',
        stationIds: b.stationIds,
      }, 'batch_text');
      existingSet.add(item.trackingNo.toLowerCase());
      created.push(rec);
    }
    audit(ctx, 'inboundParcel', 'batch', `批量文本登记包裹：新增 ${created.length}，跳过 ${skipped.length + parsed.duplicates.length}`);
    return {
      ok: true,
      createdCount: created.length,
      skippedCount: skipped.length,
      batchDuplicateCount: parsed.duplicates.length,
      created,
      skipped,
      batchDuplicates: parsed.duplicates,
    };
  }));

  // ---------- Generic / Alibaba 1688 Import ----------
  route('POST', '/api/inbound-parcels/import/preview', ctx => {
    requireView(ctx);
    ensureEnabled();
    const b = ctx.body || {};
    const existingSet = new Set((list('inboundParcels') || []).filter(x => x.trackingNo).map(x => x.trackingNo.toLowerCase()));
    return parseImportTable({
      headers: b.headers || [],
      rows: b.rows || [],
      explicitMapping: b.mapping || null,
      existingTrackingSet: existingSet,
      includeEmptyTracking: !!b.includeEmptyTracking,
    });
  });

  route('POST', '/api/inbound-parcels/import/commit', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const b = ctx.body || {};
    const existingSet = new Set((list('inboundParcels') || []).filter(x => x.trackingNo).map(x => x.trackingNo.toLowerCase()));
    const parsed = parseImportTable({
      headers: b.headers || [],
      rows: b.rows || [],
      explicitMapping: b.mapping || null,
      existingTrackingSet: existingSet,
      includeEmptyTracking: !!b.includeEmptyTracking,
    });
    const addrMap = b.addressRouteMap && typeof b.addressRouteMap === 'object' ? b.addressRouteMap : {};
    const resolveRouteFor = destAddr => {
      if (destAddr && addrMap[destAddr]) return addrMap[destAddr];
      for (const [k, rid] of Object.entries(addrMap)) {
        if (k && destAddr && destAddr.includes(k)) return rid;
      }
      return b.defaultRouteId || '';
    };
    const toCreate = [...parsed.parcels, ...parsed.emptyCandidates];
    if (!toCreate.length) fail('没有可导入的新包裹记录');
    const created = [];
    for (const item of toCreate) {
      const rec = createParcelRecord(ctx, {
        ...item,
        routeId: resolveRouteFor(item.destAddress),
        stationIds: (!resolveRouteFor(item.destAddress) && Array.isArray(b.defaultStationIds)) ? b.defaultStationIds : undefined,
      }, 'excel_import');
      created.push(rec);
    }
    audit(ctx, 'inboundParcel', 'import', `导入包裹：新增 ${created.length}（含空单号待核对 ${parsed.emptyCandidates.length}，去重合并 ${parsed.stats.mergedRowCount} 行，忽略无关列 ${parsed.stats.ignoredColumnCount} 列）`);
    return {
      ok: true,
      createdCount: created.length,
      emptyReviewCount: parsed.emptyCandidates.length,
      stats: parsed.stats,
      ignoredHeaders: parsed.ignoredHeaders,
    };
  }));

  // ---------- Sequential Confirm / Scan Confirm ----------
  const confirmStepInternal = (ctx, p, { stationId, stepIndex, receiver, receivedAt, pieces, note, source = 'manual' }) => {
    const steps = p.routeSteps || [];
    if (!steps.length) fail('该包裹没有有效路线站点');
    let targetIdx = -1;
    if (stepIndex !== undefined && stepIndex !== null && stepIndex !== '') {
      const n = Number(stepIndex);
      if (Number.isInteger(n) && n >= 0 && n < steps.length) targetIdx = n;
    }
    if (targetIdx < 0 && stationId) {
      // Find first unconfirmed matching station, else last confirmed matching station (for idempotent duplicate scan)
      targetIdx = steps.findIndex(st => st.stationId === stationId && st.status !== 'confirmed');
      if (targetIdx < 0) targetIdx = steps.findIndex(st => st.stationId === stationId);
    }
    if (targetIdx < 0) {
      targetIdx = Math.min(p.currentStepIndex || 0, steps.length - 1);
    }

    const target = steps[targetIdx];
    if (!target) fail('目标站点不在此包裹的路线中', 400);

    // Idempotent duplicate scan at already-confirmed station
    if (target.status === 'confirmed') {
      appendLog(p, ctx, 'duplicate_scan', {
        stationId: target.stationId,
        stationName: target.stationName,
        stepIndex: targetIdx,
        source,
        note: `重复扫码/确认站点「${target.stationName}」，已幂等忽略`,
      });
      put('inboundParcels', p);
      return { ok: true, idempotent: true, duplicate: true, message: `站点「${target.stationName}」已签收，重复操作已幂等忽略`, parcel: p };
    }

    // Strict sequential rule: cannot skip earlier unconfirmed station
    const firstPendingIdx = steps.findIndex(st => st.status !== 'confirmed');
    if (targetIdx > firstPendingIdx) {
      const prev = steps[firstPendingIdx];
      fail(`前置站点「${prev.stationName}」（第 ${firstPendingIdx + 1} 站）尚未确认签收，禁止跳站`, 400);
    }

    if (target.status === 'exception') {
      fail(`站点「${target.stationName}」当前处于异常状态，请先解除异常后再确认签收`, 400);
    }

    const effReceiver = asText(receiver, 60) || ctx.user.name || ctx.user.username || '经办人';
    const effAt = asText(receivedAt, 40) || nowIso();
    const pcRaw = Number(pieces);
    const effPieces = Number.isFinite(pcRaw) && pcRaw > 0 ? Math.min(99999, Math.round(pcRaw)) : (p.totalPieces || 1);
    const effNote = asText(note, 240);

    target.status = 'confirmed';
    target.receiver = effReceiver;
    target.receivedAt = effAt;
    target.pieces = effPieces;
    target.note = effNote;
    target.confirmedBy = ctx.user.name || ctx.user.username || '';
    target.exceptionReason = '';

    recomputeParcelStatus(p);
    p.updatedAt = nowIso();
    appendLog(p, ctx, 'confirm_step', {
      stationId: target.stationId,
      stationName: target.stationName,
      stepIndex: targetIdx,
      receiver: effReceiver,
      receivedAt: effAt,
      pieces: effPieces,
      source,
      note: effNote || `确认签收第 ${targetIdx + 1} 站「${target.stationName}」（${effPieces} 件）${p.status === '已完成' ? '，包裹全部站点已完成' : ''}`,
    });
    put('inboundParcels', p);
    audit(ctx, 'inboundParcel', p.id, `逐站签收 ${p.trackingNo || p.id} → ${target.stationName}（${p.status}）`);
    return {
      ok: true,
      idempotent: false,
      duplicate: false,
      completed: p.status === '已完成',
      message: p.status === '已完成' ? `末站「${target.stationName}」已确认，包裹签收完成` : `已确认「${target.stationName}」，待下一站签收`,
      parcel: p,
    };
  };

  route('POST', '/api/inbound-parcels/:id/confirm', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const p = get('inboundParcels', ctx.params.id);
    if (!p) fail('包裹记录不存在', 404);
    return confirmStepInternal(ctx, p, { ...(ctx.body || {}), source: 'manual' });
  }));

  route('POST', '/api/inbound-parcels/scan-confirm', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const b = ctx.body || {};
    const trackingNo = asText(b.trackingNo, 120);
    if (!trackingNo) fail('请扫描或输入运单号');
    const p = (list('inboundParcels') || []).find(x => x.trackingNo && x.trackingNo.toLowerCase() === trackingNo.toLowerCase());
    if (!p) fail(`未找到运单号「${trackingNo}」对应的包裹记录`, 404);
    return confirmStepInternal(ctx, p, { ...b, source: 'scan' });
  }));

  // ---------- Exception & Resolve ----------
  route('POST', '/api/inbound-parcels/:id/exception', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const p = get('inboundParcels', ctx.params.id);
    if (!p) fail('包裹记录不存在', 404);
    const b = ctx.body || {};
    const reason = asText(b.reason, 200);
    if (!reason) fail('请填写异常原因');
    const steps = p.routeSteps || [];
    const idx = (b.stepIndex !== undefined && Number.isInteger(Number(b.stepIndex)) && steps[Number(b.stepIndex)])
      ? Number(b.stepIndex)
      : Math.min(p.currentStepIndex || 0, Math.max(0, steps.length - 1));
    const st = steps[idx];
    if (!st) fail('站点步骤不存在');
    st.status = 'exception';
    st.exceptionReason = reason;
    st.note = asText(b.note, 240) || st.note;
    recomputeParcelStatus(p);
    p.updatedAt = nowIso();
    appendLog(p, ctx, 'mark_exception', {
      stationId: st.stationId,
      stationName: st.stationName,
      stepIndex: idx,
      reason,
      note: `站点「${st.stationName}」标记异常：${reason}`,
    });
    put('inboundParcels', p);
    audit(ctx, 'inboundParcel', p.id, `包裹异常 ${p.trackingNo || p.id}：${reason}`);
    return p;
  }));

  route('POST', '/api/inbound-parcels/:id/resolve-exception', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const p = get('inboundParcels', ctx.params.id);
    if (!p) fail('包裹记录不存在', 404);
    const b = ctx.body || {};
    const steps = p.routeSteps || [];
    const excSteps = steps.filter(st => st.status === 'exception');
    if (!excSteps.length) fail('该包裹当前无异常步骤');
    const note = asText(b.note, 240) || '异常已核实处理，恢复待签收';
    for (const st of excSteps) {
      const prevReason = st.exceptionReason;
      st.status = 'pending';
      st.exceptionReason = '';
      appendLog(p, ctx, 'resolve_exception', {
        stationId: st.stationId,
        stationName: st.stationName,
        stepIndex: st.stepIndex,
        previousReason: prevReason,
        note: `解除站点「${st.stationName}」异常：${note}`,
      });
    }
    recomputeParcelStatus(p);
    p.updatedAt = nowIso();
    put('inboundParcels', p);
    audit(ctx, 'inboundParcel', p.id, `解除包裹异常 ${p.trackingNo || p.id}：${note}`);
    return p;
  }));

  // ---------- LIFO Undo Step with Full Audit Trail ----------
  route('POST', '/api/inbound-parcels/:id/undo-step', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const p = get('inboundParcels', ctx.params.id);
    if (!p) fail('包裹记录不存在', 404);
    const reason = asText(ctx.body?.reason, 240);
    if (!reason) fail('请填写撤销原因（用于留痕审计）');
    const steps = p.routeSteps || [];
    let lastIdx = -1;
    for (let i = steps.length - 1; i >= 0; i--) {
      if (steps[i].status === 'confirmed') { lastIdx = i; break; }
    }
    if (lastIdx < 0) fail('当前没有可撤销的已签收步骤');
    const st = steps[lastIdx];
    const snapshot = {
      previousReceiver: st.receiver,
      previousReceivedAt: st.receivedAt,
      previousPieces: st.pieces,
      previousNote: st.note,
      previousConfirmedBy: st.confirmedBy,
    };
    st.status = 'pending';
    st.receiver = '';
    st.receivedAt = '';
    st.pieces = 0;
    st.note = '';
    st.confirmedBy = '';
    recomputeParcelStatus(p);
    p.finalVerified = false;
    p.updatedAt = nowIso();
    appendLog(p, ctx, 'undo_step', {
      stationId: st.stationId,
      stationName: st.stationName,
      stepIndex: lastIdx,
      reason,
      ...snapshot,
      note: `撤销站点「${st.stationName}」签收记录（原签收人：${snapshot.previousReceiver}，件数：${snapshot.previousPieces}），原因：${reason}`,
    });
    put('inboundParcels', p);
    audit(ctx, 'inboundParcel', p.id, `撤销包裹签收 ${p.trackingNo || p.id} · ${st.stationName}：${reason}`);
    return p;
  }));

  // ---------- Consolidations / Batch / Split / Per-Parcel Final Verify ----------
  route('GET', '/api/inbound-parcels/consolidations', ctx => {
    requireView(ctx);
    ensureEnabled();
    const pMap = new Map((list('inboundParcels') || []).map(p => [p.id, p]));
    return (list('parcelConsolidations') || []).slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))).map(c => {
      const parcels = (c.parcelIds || []).map(pid => pMap.get(pid)).filter(Boolean);
      const verMap = c.verifiedMap || {};
      const verifiedCount = (c.parcelIds || []).filter(pid => verMap[pid] && verMap[pid].verified).length;
      return {
        ...c,
        parcels,
        totalCount: (c.parcelIds || []).length,
        verifiedCount,
      };
    });
  });

  route('POST', '/api/inbound-parcels/consolidations', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const b = ctx.body || {};
    const parcelIds = [...new Set((Array.isArray(b.parcelIds) ? b.parcelIds : []).map(x => str(x, 64)).filter(Boolean))];
    if (!parcelIds.length) fail('请选择至少一张需要合并运输的原始运单');
    const parcels = parcelIds.map(pid => {
      const p = get('inboundParcels', pid);
      if (!p) fail(`原始包裹不存在（ID: ${pid}）`);
      if (p.consolidationId) fail(`运单「${p.trackingNo || p.id}」已关联其他合并运输单，请先拆分`);
      return p;
    });
    let routeSnapshot = { routeId: '', routeName: '', routeSteps: [] };
    if (b.routeId || (Array.isArray(b.stationIds) && b.stationIds.length)) {
      routeSnapshot = buildRouteSteps(b.routeId, b.stationIds);
    }
    const existingCons = list('parcelConsolidations') || [];
    const code = `HB-${today().replace(/-/g, '')}-${String(existingCons.length + 1).padStart(3, '0')}`;
    const cons = {
      id: uid(),
      code,
      masterTrackingNo: asText(b.masterTrackingNo, 120),
      carrier: asText(b.carrier, 80),
      ...routeSnapshot,
      parcelIds,
      verifiedMap: {},
      status: '已合并',
      note: asText(b.note, 240),
      createdAt: nowIso(),
      createdBy: ctx.user.name || ctx.user.username || '',
      logs: [{ id: uid(), action: 'create', operator: ctx.user.name || ctx.user.username || '', at: nowIso(), note: `合并 ${parcelIds.length} 张原始运单` }],
    };
    put('parcelConsolidations', cons);
    for (const p of parcels) {
      p.consolidationId = cons.id;
      p.consolidationCode = cons.code;
      appendLog(p, ctx, 'consolidation_join', { consolidationId: cons.id, consolidationCode: cons.code, note: `关联至合并运输单 ${cons.code}${cons.masterTrackingNo ? '（主单 ' + cons.masterTrackingNo + '）' : ''}，保留原单独立状态与历史` });
      put('inboundParcels', p);
    }
    audit(ctx, 'parcelConsolidation', cons.id, `创建合并运输单 ${cons.code}（${parcelIds.length} 票）`);
    return cons;
  }));

  route('POST', '/api/inbound-parcels/consolidations/:id/add-parcels', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const cons = get('parcelConsolidations', ctx.params.id);
    if (!cons) fail('合并运输单不存在', 404);
    const parcelIds = [...new Set((Array.isArray(ctx.body?.parcelIds) ? ctx.body.parcelIds : []).map(x => str(x, 64)).filter(Boolean))];
    if (!parcelIds.length) fail('请选择要加入的包裹');
    const added = [];
    for (const pid of parcelIds) {
      if ((cons.parcelIds || []).includes(pid)) continue;
      const p = get('inboundParcels', pid);
      if (!p) fail(`包裹不存在（ID: ${pid}）`);
      if (p.consolidationId && p.consolidationId !== cons.id) fail(`运单「${p.trackingNo || p.id}」已在其他合并单中`);
      cons.parcelIds.push(pid);
      p.consolidationId = cons.id;
      p.consolidationCode = cons.code;
      appendLog(p, ctx, 'consolidation_join', { consolidationId: cons.id, consolidationCode: cons.code, note: `追加加入合并运输单 ${cons.code}` });
      put('inboundParcels', p);
      added.push(pid);
    }
    recomputeConsolidationStatus(cons);
    if (!Array.isArray(cons.logs)) cons.logs = [];
    cons.logs.push({ id: uid(), action: 'add_parcels', operator: ctx.user.name || ctx.user.username || '', at: nowIso(), note: `追加加入 ${added.length} 票运单` });
    put('parcelConsolidations', cons);
    return cons;
  }));

  route('POST', '/api/inbound-parcels/consolidations/:id/split', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const cons = get('parcelConsolidations', ctx.params.id);
    if (!cons) fail('合并运输单不存在', 404);
    const b = ctx.body || {};
    const splitIds = [...new Set((Array.isArray(b.parcelIds) ? b.parcelIds : []).map(x => str(x, 64)).filter(Boolean))];
    if (!splitIds.length) fail('请选择需要拆分的运单');
    const splitSet = new Set(splitIds);
    const moving = (cons.parcelIds || []).filter(pid => splitSet.has(pid));
    if (!moving.length) fail('所选运单不在当前合并单中');

    cons.parcelIds = (cons.parcelIds || []).filter(pid => !splitSet.has(pid));
    if (cons.verifiedMap) for (const pid of moving) delete cons.verifiedMap[pid];

    let newCons = null;
    if (b.createNewConsolidation) {
      const existingCons = list('parcelConsolidations') || [];
      const code = `HB-${today().replace(/-/g, '')}-${String(existingCons.length + 1).padStart(3, '0')}`;
      newCons = {
        id: uid(),
        code,
        masterTrackingNo: asText(b.newMasterTrackingNo, 120),
        carrier: asText(b.newCarrier || cons.carrier, 80),
        routeId: cons.routeId || '',
        routeName: cons.routeName || '',
        routeSteps: Array.isArray(cons.routeSteps) ? cons.routeSteps.map(s => ({ ...s })) : [],
        parcelIds: [...moving],
        verifiedMap: {},
        status: '已合并',
        note: asText(b.note || `从 ${cons.code} 拆分`, 240),
        createdAt: nowIso(),
        createdBy: ctx.user.name || ctx.user.username || '',
        logs: [{ id: uid(), action: 'split_from', operator: ctx.user.name || ctx.user.username || '', at: nowIso(), note: `从 ${cons.code} 拆出 ${moving.length} 票` }],
      };
      put('parcelConsolidations', newCons);
    }

    for (const pid of moving) {
      const p = get('inboundParcels', pid);
      if (!p) continue;
      if (newCons) {
        p.consolidationId = newCons.id;
        p.consolidationCode = newCons.code;
        appendLog(p, ctx, 'consolidation_split', { fromConsolidationId: cons.id, toConsolidationId: newCons.id, note: `从 ${cons.code} 拆分至 ${newCons.code}，原单状态与签收历史完整保留` });
      } else {
        p.consolidationId = '';
        p.consolidationCode = '';
        appendLog(p, ctx, 'consolidation_split', { fromConsolidationId: cons.id, note: `从合并运输单 ${cons.code} 拆出独立管理，原单状态与签收历史完整保留` });
      }
      put('inboundParcels', p);
    }
    recomputeConsolidationStatus(cons);
    if (!Array.isArray(cons.logs)) cons.logs = [];
    cons.logs.push({ id: uid(), action: 'split', operator: ctx.user.name || ctx.user.username || '', at: nowIso(), note: `拆出 ${moving.length} 票${newCons ? `至 ${newCons.code}` : '为独立包裹'}` });
    put('parcelConsolidations', cons);
    audit(ctx, 'parcelConsolidation', cons.id, `拆分合并运输单 ${cons.code}：移出 ${moving.length} 票`);
    return { ok: true, consolidation: cons, newConsolidation: newCons };
  }));

  route('POST', '/api/inbound-parcels/consolidations/:id/verify-parcel', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const cons = get('parcelConsolidations', ctx.params.id);
    if (!cons) fail('合并运输单不存在', 404);
    const b = ctx.body || {};
    const parcelId = str(b.parcelId, 64);
    if (!(cons.parcelIds || []).includes(parcelId)) fail('该运单不属于当前合并运输单');
    const p = get('inboundParcels', parcelId);
    if (!p) fail('包裹记录不存在', 404);

    if (b.confirmFinalStep && p.status !== '已完成') {
      confirmStepInternal(ctx, p, {
        stationId: b.stationId,
        receiver: b.receiver,
        receivedAt: b.receivedAt,
        pieces: b.verifiedPieces || p.totalPieces,
        note: b.note || `合并运输 ${cons.code} 逐张最终核对`,
        source: 'consolidation_verify',
      });
    }

    if (!cons.verifiedMap || typeof cons.verifiedMap !== 'object') cons.verifiedMap = {};
    const pcRaw = Number(b.verifiedPieces);
    const verifiedPieces = Number.isFinite(pcRaw) && pcRaw > 0 ? Math.min(99999, Math.round(pcRaw)) : (p.totalPieces || 1);
    cons.verifiedMap[parcelId] = {
      verified: true,
      verifiedPieces,
      verifiedBy: ctx.user.name || ctx.user.username || '',
      verifiedAt: nowIso(),
      note: asText(b.note, 200),
    };
    p.finalVerified = true;
    appendLog(p, ctx, 'consolidation_verify', { consolidationId: cons.id, consolidationCode: cons.code, verifiedPieces, note: `合并运输单 ${cons.code} 最终核对通过（实核 ${verifiedPieces} 件）` });
    put('inboundParcels', p);

    recomputeConsolidationStatus(cons);
    if (!Array.isArray(cons.logs)) cons.logs = [];
    cons.logs.push({ id: uid(), action: 'verify_parcel', operator: ctx.user.name || ctx.user.username || '', at: nowIso(), parcelId, note: `核对运单 ${p.trackingNo || p.id}（实核 ${verifiedPieces} 件）` });
    put('parcelConsolidations', cons);
    audit(ctx, 'parcelConsolidation', cons.id, `合并运输逐张核对 ${cons.code} · ${p.trackingNo || p.id}（${cons.status}）`);
    return { ok: true, consolidation: cons, parcel: p };
  }));

  return { getConfig };
}

module.exports = {
  DEFAULT_PARCEL_CONFIG,
  ALIBABA_HEADER_ALIASES,
  normalizeParcelConfig,
  normalizeHeaderMapping,
  splitTrackingTokens,
  parseBatchText,
  parseImportTable,
  createInboundParcels,
};
