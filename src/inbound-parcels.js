'use strict';

const DEFAULT_PURCHASE_SOURCES = [
  { id: 'src-ecommerce', name: '电商平台', enabled: true, sortOrder: 10 },
  { id: 'src-wechat', name: '微信采购', enabled: true, sortOrder: 20 },
  { id: 'src-direct', name: '厂家直采', enabled: true, sortOrder: 30 },
];

const DEFAULT_TRANSPORT_MODES = [
  { id: 'mode-courier', name: '快递', supportsCarrierQuery: true, enabled: true, sortOrder: 10 },
  { id: 'mode-city', name: '同城货运', supportsCarrierQuery: false, enabled: true, sortOrder: 20 },
  { id: 'mode-freight', name: '海运/陆运/空运', supportsCarrierQuery: false, enabled: true, sortOrder: 30 },
  { id: 'mode-internal', name: '内部车辆', supportsCarrierQuery: false, enabled: true, sortOrder: 40 },
];

const DEFAULT_DOMESTIC_CARRIERS = ['SF', 'YTO', 'ZTO', 'STO', 'YD', 'JD', 'EMS', 'JTSD', 'DBL', 'HTKY'];
const DEFAULT_INTL_CARRIERS = ['DHL', 'FEDEX', 'UPS', 'TNT', 'EMS_INTL'];

const CARRIER_NAME_TO_CODE = {
  '顺丰': 'SF', '顺丰速运': 'SF', 'sf': 'SF', 'sf express': 'SF',
  '圆通': 'YTO', '圆通速递': 'YTO', 'yto': 'YTO',
  '中通': 'ZTO', '中通快递': 'ZTO', 'zto': 'ZTO',
  '申通': 'STO', '申通快递': 'STO', 'sto': 'STO',
  '韵达': 'YD', '韵达快递': 'YD', 'yd': 'YD',
  '京东': 'JD', '京东物流': 'JD', 'jd': 'JD',
  'ems': 'EMS', '中国邮政': 'EMS', '邮政': 'EMS', '邮政快递包裹': 'YZPY', 'yzpy': 'YZPY',
  '极兔': 'JTSD', '极兔速递': 'JTSD', 'jtsd': 'JTSD', 'j&t': 'JTSD', 'jt': 'JTSD',
  '德邦': 'DBL', '德邦快递': 'DBL', '德邦物流': 'DBL', 'dbl': 'DBL',
  '百世': 'HTKY', '百世快递': 'HTKY', 'htky': 'HTKY',
  'dhl': 'DHL', 'fedex': 'FEDEX', '联邦快递': 'FEDEX', 'ups': 'UPS', 'tnt': 'TNT', 'ems_intl': 'EMS_INTL',
};

const CARRIER_CODE_TO_KD100 = {
  SF: 'shunfeng',
  YTO: 'yuantong',
  ZTO: 'zhongtong',
  STO: 'shentong',
  YD: 'yunda',
  JD: 'jd',
  EMS: 'ems',
  YZPY: 'youzhengguonei',
  JTSD: 'jtexpress',
  DBL: 'debangkuaidi',
  HTKY: 'huitongkuaidi',
  DHL: 'dhl',
  FEDEX: 'fedex',
  UPS: 'ups',
  TNT: 'tnt',
  EMS_INTL: 'emsguoji',
};

const CARRIER_TRACKING_STATUSES = [
  '未配置', '不支持', '未查询', '无轨迹', '未揽收', '运输中', '承运商签收', '查询失败',
];

const DEFAULT_PARCEL_CONFIG = {
  enabled: false,
  supplierShipmentEnabled: false,
  stagnantAlertEnabled: true,
  stagnantHours: 48,
  purchaseSources: DEFAULT_PURCHASE_SOURCES,
  transportModes: DEFAULT_TRANSPORT_MODES,
  trackingQuery: {
    provider: 'manual',
    autoQueryEnabled: false,
    domesticPlanEnabled: true,
    domesticCarriers: DEFAULT_DOMESTIC_CARRIERS,
    internationalPlanEnabled: false,
    internationalCarriers: DEFAULT_INTL_CARRIERS,
    minIntervalMinutes: 60,
    dailyQuota: 200,
    maxFailRetries: 3,
  },
};

const ALIBABA_HEADER_ALIASES = {
  orderNo: ['订单编号', '订单号', '主订单号', '采购单号', '平台单号', 'order no', 'order_no', 'order number', 'orderid'],
  supplierName: ['卖家公司名', '卖家名称', '供应商', '供应商名称', '商家名称', '店铺名称', 'seller', 'supplier', 'vendor'],
  supplierContact: ['供应商联系人', '卖家联系人', '卖家电话', '联系电话', 'supplier contact'],
  purchaseSource: ['采购来源', '订单来源', '平台来源', '采购渠道', 'purchase source'],
  transportMode: ['运输方式', '配送方式', 'transport mode'],
  carrier: ['物流公司', '快递公司', '承运商', '物流商', '快递', 'carrier', 'logistics', 'courier'],
  trackingNo: ['运单号', '物流单号', '快递单号', '运单编号', '快递号', '物流编号', '发货单号', 'tracking no', 'tracking_no', 'tracking number', 'waybill'],
  waybillNo: ['内部单号', '运输单号', '货运单号', '派车单号', 'waybill no', 'waybill_no'],
  plateNo: ['车牌号', '车辆牌照', '车牌', 'plate no', 'plate'],
  driverContact: ['司机电话', '司机联系', '司机联系人', 'driver contact'],
  destAddress: ['收货地址', '收件地址', '目的地址', '配送地址', '收货地点', 'shipping address', 'address', 'destination'],
  pieces: ['件数', '包裹数', '箱数', '总件数', '包裹件数', 'pieces', 'packages', 'parcel count'],
  qty: ['数量', '货品数量', '采购数量', '商品数量', 'qty', 'quantity'],
  itemSummary: ['货品标题', '货品名称', '品名', '货物描述', 'item', 'title', 'goods'],
  sku: ['商品编码', '货品编码', '物料编码', 'sku', 'product code'],
  itemName: ['商品名称', '产品名称', '物料名称', 'product name'],
};

const ALLOWED_MAP_FIELDS = [
  'orderNo', 'supplierName', 'supplierContact', 'purchaseSource', 'transportMode',
  'carrier', 'trackingNo', 'waybillNo', 'plateNo', 'driverContact',
  'destAddress', 'pieces', 'qty', 'itemSummary', 'sku', 'itemName',
];

const CONFIRM_IMPORT_ALIASES = {
  trackingNo: ['运单号', '物流单号', '快递单号', '内部单号', '运输单号', '单号', 'tracking no', 'tracking_no', 'waybill'],
  receiver: ['实际签收人', '签收人', '收货人', 'receiver', 'recipient'],
  receivedAt: ['签收时间', '确认时间', '时间', 'received at', 'time'],
  pieces: ['包裹件数', '实收件数', '件数', '箱数', 'pieces'],
  entryMode: ['签收方式', '录入方式', '方式', 'entry mode', 'mode'],
  note: ['备注', '核实说明', '说明', 'note', 'remark'],
};
const CONFIRM_ALLOWED_FIELDS = ['trackingNo', 'receiver', 'receivedAt', 'pieces', 'entryMode', 'note'];

function asText(v, maxLen = 200) {
  if (v == null) return '';
  if (typeof v === 'object') return '';
  return String(v).replace(/\r\n/g, '\n').replace(/[\u200B-\u200D\uFEFF]/g, '').trim().slice(0, maxLen);
}

function normKey(s) {
  return String(s || '').replace(/\s+/g, '').replace(/[：:()（）_\-\/]/g, '').toLowerCase();
}

function clampInt(val, def, min, max) {
  const n = Number(val);
  if (!Number.isFinite(n)) return def;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function resolveCarrierCode(carrierNameOrCode) {
  const raw = asText(carrierNameOrCode, 60);
  if (!raw) return '';
  const low = raw.toLowerCase();
  if (CARRIER_NAME_TO_CODE[low]) return CARRIER_NAME_TO_CODE[low];
  if (CARRIER_NAME_TO_CODE[raw]) return CARRIER_NAME_TO_CODE[raw];
  const up = raw.toUpperCase();
  if (/^[A-Z0-9_]{2,16}$/.test(up)) return up;
  for (const [k, code] of Object.entries(CARRIER_NAME_TO_CODE)) {
    if (k.length >= 2 && (low.includes(k) || raw.includes(k))) return code;
  }
  return '';
}

function normalizeCarrierList(raw, fallback) {
  if (!Array.isArray(raw)) {
    if (typeof raw === 'string') {
      const parts = raw.split(/[\s,，;；|]+/).map(x => asText(x, 20).toUpperCase()).filter(x => /^[A-Z0-9_]{2,16}$/.test(x));
      return [...new Set(parts)];
    }
    return [...fallback];
  }
  const out = raw.map(x => asText(x, 20).toUpperCase()).filter(x => /^[A-Z0-9_]{2,16}$/.test(x));
  return [...new Set(out)];
}

function normalizePurchaseSources(raw) {
  if (!Array.isArray(raw)) return DEFAULT_PURCHASE_SOURCES.map(x => ({ ...x }));
  const out = [];
  const seenIds = new Set();
  const seenNames = new Set();
  raw.slice(0, 100).forEach((it, idx) => {
    if (!it || typeof it !== 'object') return;
    const name = asText(it.name, 60);
    if (!name || seenNames.has(name)) return;
    let id = asText(it.id, 64) || `src-${idx + 1}`;
    if (seenIds.has(id)) id = `${id}-${idx + 1}`;
    seenIds.add(id);
    seenNames.add(name);
    out.push({
      id,
      name,
      enabled: it.enabled !== false,
      sortOrder: Number.isFinite(Number(it.sortOrder)) ? Number(it.sortOrder) : (idx + 1) * 10,
    });
  });
  return out.sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
}

function normalizeTransportModes(raw) {
  if (!Array.isArray(raw)) return DEFAULT_TRANSPORT_MODES.map(x => ({ ...x }));
  const out = [];
  const seenIds = new Set();
  const seenNames = new Set();
  raw.slice(0, 100).forEach((it, idx) => {
    if (!it || typeof it !== 'object') return;
    const name = asText(it.name, 60);
    if (!name || seenNames.has(name)) return;
    let id = asText(it.id, 64) || `mode-${idx + 1}`;
    if (seenIds.has(id)) id = `${id}-${idx + 1}`;
    seenIds.add(id);
    seenNames.add(name);
    out.push({
      id,
      name,
      supportsCarrierQuery: it.supportsCarrierQuery === true,
      enabled: it.enabled !== false,
      sortOrder: Number.isFinite(Number(it.sortOrder)) ? Number(it.sortOrder) : (idx + 1) * 10,
    });
  });
  return out.sort((a, b) => (a.sortOrder || 0) - (b.sortOrder || 0));
}

function normalizeTrackingQueryConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const rawProv = String(r.provider || '').trim().toLowerCase();
  const provider = rawProv === 'kdn' ? 'kdn' : rawProv === 'kuaidi100' ? 'kuaidi100' : 'manual';
  return {
    provider,
    autoQueryEnabled: r.autoQueryEnabled === true,
    domesticPlanEnabled: r.domesticPlanEnabled !== false,
    domesticCarriers: normalizeCarrierList(r.domesticCarriers, DEFAULT_DOMESTIC_CARRIERS),
    internationalPlanEnabled: r.internationalPlanEnabled === true,
    internationalCarriers: normalizeCarrierList(r.internationalCarriers, DEFAULT_INTL_CARRIERS),
    minIntervalMinutes: clampInt(r.minIntervalMinutes, 60, 5, 1440),
    dailyQuota: clampInt(r.dailyQuota, 200, 1, 10000),
    maxFailRetries: clampInt(r.maxFailRetries, 3, 1, 10),
  };
}

function normalizeParcelConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: r.enabled === true,
    supplierShipmentEnabled: r.supplierShipmentEnabled === true,
    stagnantAlertEnabled: r.stagnantAlertEnabled !== false,
    stagnantHours: clampInt(r.stagnantHours, 48, 1, 720),
    purchaseSources: normalizePurchaseSources(r.purchaseSources),
    transportModes: normalizeTransportModes(r.transportModes),
    trackingQuery: normalizeTrackingQueryConfig(r.trackingQuery),
  };
}

function normalizeEntryMode(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s) return '';
  if (['proxy', '代录', '核实代录', '核实后代录', '代签', '他人代录'].includes(s) || s.includes('代录') || s.includes('proxy')) return 'proxy';
  if (['self', '本人', '本人签收', '自签', '自己签收'].includes(s) || s.includes('本人') || s.includes('self')) return 'self';
  return '';
}

function normalizeLinkedItems(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const it of raw.slice(0, 100)) {
    if (!it || typeof it !== 'object') continue;
    const sku = asText(it.sku, 80);
    const name = asText(it.name, 160);
    const productId = asText(it.productId, 64);
    if (!sku && !name && !productId) continue;
    const qRaw = Number(it.expectedQty ?? it.qty);
    const expectedQty = Number.isFinite(qRaw) && qRaw > 0 ? Math.min(999999, +qRaw.toFixed(4)) : 1;
    out.push({
      productId,
      sku,
      name,
      unit: asText(it.unit, 20),
      expectedQty,
      ...(Number.isInteger(Number(it.poLineIndex)) ? { poLineIndex: Number(it.poLineIndex) } : {}),
    });
  }
  return out;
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
    let found = hdrs.findIndex((h, i) => !usedIdx.has(i) && normAliases.includes(normKey(h)));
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
    const rowNo = i + 2;
    const orderNo = cell(row, 'orderNo');
    const supplierName = cell(row, 'supplierName');
    const supplierContact = cell(row, 'supplierContact');
    const purchaseSourceName = cell(row, 'purchaseSource'); // never guessed if blank
    const transportModeName = cell(row, 'transportMode');
    const carrier = cell(row, 'carrier');
    const waybillNo = cell(row, 'waybillNo');
    const plateNo = cell(row, 'plateNo');
    const driverContact = cell(row, 'driverContact');
    const destAddress = cell(row, 'destAddress');
    const itemSummary = cell(row, 'itemSummary');
    const sku = cell(row, 'sku');
    const itemName = cell(row, 'itemName') || itemSummary;
    const rawQty = cell(row, 'qty');
    const parsedQty = Number(rawQty);
    const hasLinkedItem = !!(sku || cell(row, 'itemName'));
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
        supplierContact,
        purchaseSourceName,
        transportModeName,
        carrier,
        waybillNo,
        plateNo,
        driverContact,
        destAddress,
        itemSummary,
        totalPieces: pieces,
        linkedItems: hasLinkedItem ? normalizeLinkedItems([{ sku, name: itemName, expectedQty: Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 1 }]) : [],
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
        if (!ex.supplierContact && supplierContact) ex.supplierContact = supplierContact;
        if (!ex.purchaseSourceName && purchaseSourceName) ex.purchaseSourceName = purchaseSourceName;
        if (!ex.transportModeName && transportModeName) ex.transportModeName = transportModeName;
        if (!ex.carrier && carrier) ex.carrier = carrier;
        if (!ex.waybillNo && waybillNo) ex.waybillNo = waybillNo;
        if (!ex.plateNo && plateNo) ex.plateNo = plateNo;
        if (!ex.driverContact && driverContact) ex.driverContact = driverContact;
        if (!ex.destAddress && destAddress) ex.destAddress = destAddress;
        if (itemSummary && ex.itemSummaries.length < 5 && !ex.itemSummaries.includes(itemSummary)) {
          ex.itemSummaries.push(itemSummary);
        }
        if (hasLinkedItem) {
          ex.linkedItems.push(...normalizeLinkedItems([{ sku, name: itemName, expectedQty: Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 1 }]));
        }
        if (rawPieces && parsedPieces > ex.totalPieces) ex.totalPieces = pieces;
      } else {
        byTracking.set(key, {
          trackingNo,
          orderNos: orderNo ? [orderNo] : [],
          supplierName,
          supplierContact,
          purchaseSourceName,
          transportModeName,
          carrier,
          waybillNo,
          plateNo,
          driverContact,
          destAddress,
          totalPieces: pieces,
          itemSummaries: itemSummary ? [itemSummary] : [],
          linkedItems: hasLinkedItem ? normalizeLinkedItems([{ sku, name: itemName, expectedQty: Number.isFinite(parsedQty) && parsedQty > 0 ? parsedQty : 1 }]) : [],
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
    supplierContact: p.supplierContact,
    purchaseSourceName: p.purchaseSourceName,
    transportModeName: p.transportModeName,
    carrier: p.carrier,
    waybillNo: p.waybillNo,
    plateNo: p.plateNo,
    driverContact: p.driverContact,
    destAddress: p.destAddress,
    totalPieces: p.totalPieces,
    itemSummary: p.itemSummaries.join(' / ').slice(0, 300),
    linkedItems: p.linkedItems,
    sourceRowCount: p.sourceRowCount,
    firstRowNo: p.firstRowNo,
    needsTrackingReview: false,
  }));

  const emptyCandidates = includeEmptyTracking
    ? emptyTrackingRows.map(r => ({
        trackingNo: '',
        orderNo: r.orderNo,
        supplierName: r.supplierName,
        supplierContact: r.supplierContact,
        purchaseSourceName: r.purchaseSourceName,
        transportModeName: r.transportModeName,
        carrier: r.carrier,
        waybillNo: r.waybillNo,
        plateNo: r.plateNo,
        driverContact: r.driverContact,
        destAddress: r.destAddress,
        totalPieces: r.totalPieces,
        itemSummary: r.itemSummary,
        linkedItems: r.linkedItems || [],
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

function normalizeConfirmImportMapping(headers, explicitMapping) {
  const hdrs = Array.isArray(headers) ? headers.map(h => String(h ?? '').trim()) : [];
  const mapping = {};
  if (explicitMapping && typeof explicitMapping === 'object') {
    for (const field of CONFIRM_ALLOWED_FIELDS) {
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
  for (const field of CONFIRM_ALLOWED_FIELDS) {
    if (field in mapping) continue;
    const normAliases = (CONFIRM_IMPORT_ALIASES[field] || []).map(normKey);
    let found = hdrs.findIndex((h, i) => !usedIdx.has(i) && normAliases.includes(normKey(h)));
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

function parseConfirmImportTable({ headers, rows, explicitMapping, stationId, stationName, parcels, defaultEntryMode = 'self', defaultReceiver = '', defaultNote = '', operatorName = '' }) {
  const { headers: hdrs, mapping, ignoredHeaders } = normalizeConfirmImportMapping(headers, explicitMapping);
  const srcRows = Array.isArray(rows) ? rows : [];
  const cell = (row, field) => {
    const idx = mapping[field];
    if (idx == null || idx < 0) return '';
    const raw = Array.isArray(row) ? row[idx] : (row && typeof row === 'object' ? row[hdrs[idx]] : '');
    return asText(raw, 300);
  };
  const byCode = new Map();
  for (const p of (parcels || [])) {
    if (p.trackingNo) byCode.set(String(p.trackingNo).toLowerCase(), p);
    if (p.waybillNo && !byCode.has(String(p.waybillNo).toLowerCase())) byCode.set(String(p.waybillNo).toLowerCase(), p);
  }
  const seenBatch = new Set();
  const items = [];
  const summary = { total: 0, ready: 0, duplicate: 0, inBatchDuplicate: 0, skipBlocked: 0, exceptionBlocked: 0, invalidStation: 0, notFound: 0, invalidRow: 0 };

  for (let i = 0; i < srcRows.length; i++) {
    const row = srcRows[i];
    if (!row || (Array.isArray(row) && row.every(v => !asText(v, 50)))) continue;
    summary.total++;
    const rowNo = i + 2;
    const trackingNo = asText(cell(row, 'trackingNo'), 120);
    const rawRec = cell(row, 'receiver');
    const rawAt = cell(row, 'receivedAt');
    const rawPcs = cell(row, 'pieces');
    const rawMode = cell(row, 'entryMode');
    const note = cell(row, 'note') || asText(defaultNote, 240);

    let entryMode = normalizeEntryMode(rawMode) || normalizeEntryMode(defaultEntryMode) || 'self';
    const effRecInput = rawRec || asText(defaultReceiver, 60);
    if (!rawMode && !defaultEntryMode && effRecInput && operatorName && effRecInput !== operatorName) {
      entryMode = 'proxy';
    }
    const resolvedReceiver = entryMode === 'proxy' ? effRecInput : (effRecInput || operatorName);
    const pcNum = Number(rawPcs);

    if (!trackingNo) {
      summary.invalidRow++;
      items.push({ rowNo, trackingNo: '', status: 'invalid_row', reason: '运单号/运输单号为空，无法确认签收', resolvedReceiver, resolvedEntryMode: entryMode, resolvedPieces: 0 });
      continue;
    }
    const key = trackingNo.toLowerCase();
    if (seenBatch.has(key)) {
      summary.inBatchDuplicate++;
      items.push({ rowNo, trackingNo, status: 'in_batch_duplicate', reason: '本批次文件中单号重复，已跳过（防止重复计件）', resolvedReceiver, resolvedEntryMode: entryMode, resolvedPieces: 0 });
      continue;
    }
    seenBatch.add(key);

    const p = byCode.get(key);
    if (!p) {
      summary.notFound++;
      items.push({ rowNo, trackingNo, status: 'not_found', reason: '未登记单号，请先登记后再导入签收确认', resolvedReceiver, resolvedEntryMode: entryMode, resolvedPieces: 0 });
      continue;
    }

    const steps = Array.isArray(p.routeSteps) ? p.routeSteps : [];
    const targetIdx = (() => {
      const pend = steps.findIndex(st => st.stationId === stationId && st.status !== 'confirmed');
      if (pend >= 0) return pend;
      return steps.findIndex(st => st.stationId === stationId);
    })();
    if (targetIdx < 0) {
      summary.invalidStation++;
      items.push({ rowNo, trackingNo, parcelId: p.id, currentStationName: steps[p.currentStepIndex]?.stationName || '已完成', targetStationName: stationName, status: 'invalid_station', reason: `目标站点「${stationName}」不在此包裹路线中`, resolvedReceiver, resolvedEntryMode: entryMode, resolvedPieces: 0 });
      continue;
    }

    const targetStep = steps[targetIdx];
    const resolvedPieces = Number.isFinite(pcNum) && pcNum > 0 ? Math.min(99999, Math.round(pcNum)) : (p.totalPieces || 1);
    if (targetStep.status === 'confirmed') {
      summary.duplicate++;
      items.push({ rowNo, trackingNo, parcelId: p.id, currentStationName: steps[p.currentStepIndex]?.stationName || '已完成', targetStationName: targetStep.stationName, stepLabel: `${targetIdx + 1}/${steps.length}`, status: 'duplicate', reason: `站点「${targetStep.stationName}」已签收（幂等跳过，不重复计件）`, resolvedReceiver: targetStep.receiver || resolvedReceiver, resolvedEntryMode: targetStep.entryMode || entryMode, resolvedPieces: targetStep.pieces || resolvedPieces });
      continue;
    }

    const firstPendingIdx = steps.findIndex(st => st.status !== 'confirmed');
    if (targetIdx > firstPendingIdx) {
      const prev = steps[firstPendingIdx];
      summary.skipBlocked++;
      items.push({ rowNo, trackingNo, parcelId: p.id, currentStationName: prev.stationName, targetStationName: targetStep.stationName, stepLabel: `${targetIdx + 1}/${steps.length}`, status: 'skip_blocked', reason: `前置站点「${prev.stationName}」（第 ${firstPendingIdx + 1} 站）尚未确认，禁止跨站跳确认`, resolvedReceiver, resolvedEntryMode: entryMode, resolvedPieces });
      continue;
    }

    if (targetStep.status === 'exception' || p.status === '异常') {
      summary.exceptionBlocked++;
      items.push({ rowNo, trackingNo, parcelId: p.id, currentStationName: targetStep.stationName, targetStationName: targetStep.stationName, stepLabel: `${targetIdx + 1}/${steps.length}`, status: 'exception_blocked', reason: `当前存在异常（${targetStep.exceptionReason || '请先解除异常'}），暂不可批量确认`, resolvedReceiver, resolvedEntryMode: entryMode, resolvedPieces });
      continue;
    }

    if (entryMode === 'proxy' && !effRecInput) {
      summary.invalidRow++;
      items.push({ rowNo, trackingNo, parcelId: p.id, currentStationName: targetStep.stationName, targetStationName: targetStep.stationName, stepLabel: `${targetIdx + 1}/${steps.length}`, status: 'invalid_row', reason: '核实代录必须填写实际签收人姓名', resolvedReceiver: '', resolvedEntryMode: entryMode, resolvedPieces });
      continue;
    }

    summary.ready++;
    items.push({
      rowNo,
      trackingNo,
      parcelId: p.id,
      currentStationName: targetStep.stationName,
      targetStationName: targetStep.stationName,
      stepIndex: targetIdx,
      stepLabel: `${targetIdx + 1}/${steps.length}`,
      isFinalStep: targetIdx === steps.length - 1,
      status: 'ready',
      reason: targetIdx === steps.length - 1 ? `可确认（末站，确认后标记完成，不自动入库）` : `可确认（仅确认本站，不自动确认后续站）`,
      resolvedReceiver,
      resolvedEntryMode: entryMode,
      resolvedReceivedAt: rawAt,
      resolvedPieces,
      note,
    });
  }

  return {
    stationId,
    stationName,
    headers: hdrs,
    mapping,
    ignoredHeaders,
    summary,
    items,
  };
}

function createInboundParcels(deps) {
  const {
    route, tx, get, list, put, del, getMeta, setMeta, uid, fail, audit, str, today, kdnCall, kdnConf, kd100Call, kd100Conf,
    userStoreScope, assertWhAllowed, DEFAULT_WH = 'w1', cleanSupplyPipelineConfig,
  } = deps;
  const getSupplyCfg = () => {
    const raw = (getMeta('settings', {}) || {}).supplyPipelineConfig;
    if (typeof cleanSupplyPipelineConfig === 'function') return cleanSupplyPipelineConfig(raw);
    return {
      showPipelineTags: raw?.showPipelineTags !== false,
      showPurchaseOpenHint: raw?.showPurchaseOpenHint !== false,
      replenishIncludePendingApproval: raw?.replenishIncludePendingApproval === true,
    };
  };

  const nowIso = () => new Date().toISOString();
  const round4 = n => Math.round((Number(n) || 0) * 10000) / 10000;

  const getConfig = () => normalizeParcelConfig((getMeta('settings', {}) || {}).inboundParcelConfig);
  const ensureEnabled = () => {
    if (!getConfig().enabled) fail('快递签收台账尚未启用，请管理员到「系统设置 → 常规设置」开启', 400);
  };
  const ensureSupplierShipmentEnabled = () => {
    if (!getConfig().supplierShipmentEnabled) fail('供应商发货模块尚未启用，请管理员到「系统设置 → 常规设置」开启', 400);
  };
  const canView = ctx => ctx.user.role === 'admin' || ['inv.view', 'inv.in', 'purchase'].some(p => ctx.perms.has(p));
  const canWrite = ctx => ctx.user.role === 'admin' || ['inv.in', 'purchase'].some(p => ctx.perms.has(p));
  const requireView = ctx => { if (!canView(ctx)) fail('没有权限查看快递签收台账', 403); };
  const requireWrite = ctx => { if (!canWrite(ctx)) fail('没有权限操作快递签收台账', 403); };

  const getKdnConfSafe = () => {
    if (typeof kdnConf === 'function') return kdnConf() || {};
    return (getMeta('settings', {}) || {}).kdn || {};
  };
  const getKd100ConfSafe = () => {
    if (typeof kd100Conf === 'function') return kd100Conf() || {};
    return (getMeta('settings', {}) || {}).kuaidi100 || {};
  };
  const isKdnConfigured = () => {
    const k = getKdnConfSafe();
    return !!(k.ebid && k.key);
  };
  const isKd100Configured = () => {
    const k = getKd100ConfSafe();
    return !!(k.customer && k.key);
  };
  const isProviderConfigured = cfg => {
    const prov = (cfg && cfg.trackingQuery && cfg.trackingQuery.provider) || 'manual';
    if (prov === 'kdn') return isKdnConfigured() && typeof kdnCall === 'function';
    if (prov === 'kuaidi100') return isKd100Configured() && typeof kd100Call === 'function';
    return false;
  };
  const providerLabel = prov => prov === 'kdn' ? '快递鸟' : prov === 'kuaidi100' ? '快递100' : '手动/不查询';
  const sanitizeSecret = (msg) => {
    const k = getKdnConfSafe();
    const k2 = getKd100ConfSafe();
    let out = String(msg || '');
    for (const secret of [k.key, k.ebid, k2.key, k2.customer]) {
      if (secret && String(secret).length >= 4) out = out.split(String(secret)).join('***');
    }
    return out.slice(0, 240);
  };
  const getTrackingUsage = () => {
    const cur = getMeta('parcelTrackingUsage', null);
    const d = today();
    if (!cur || typeof cur !== 'object' || cur.date !== d) return { date: d, used: 0, byProvider: { kdn: 0, kuaidi100: 0 } };
    const bp = cur.byProvider && typeof cur.byProvider === 'object' ? cur.byProvider : {};
    return {
      date: d,
      used: Math.max(0, Math.round(Number(cur.used) || 0)),
      byProvider: {
        kdn: Math.max(0, Math.round(Number(bp.kdn) || 0)),
        kuaidi100: Math.max(0, Math.round(Number(bp.kuaidi100) || 0)),
      },
    };
  };
  const bumpTrackingUsage = (prov = 'kdn') => {
    const u = getTrackingUsage();
    u.used += 1;
    if (prov === 'kdn' || prov === 'kuaidi100') u.byProvider[prov] = (u.byProvider[prov] || 0) + 1;
    setMeta('parcelTrackingUsage', u);
    return u;
  };
  const getAutoPollState = () => {
    const cur = getMeta('parcelAutoPollState', null);
    if (!cur || typeof cur !== 'object') {
      return { lastRunAt: '', lastRunTrigger: '', lastRunQueried: 0, lastRunSkipped: 0, lastRunFailed: 0, lastRunReason: '尚未运行', totalRuns: 0 };
    }
    return {
      lastRunAt: String(cur.lastRunAt || ''),
      lastRunTrigger: String(cur.lastRunTrigger || ''),
      lastRunQueried: Math.max(0, Math.round(Number(cur.lastRunQueried) || 0)),
      lastRunSkipped: Math.max(0, Math.round(Number(cur.lastRunSkipped) || 0)),
      lastRunFailed: Math.max(0, Math.round(Number(cur.lastRunFailed) || 0)),
      lastRunReason: String(cur.lastRunReason || ''),
      totalRuns: Math.max(0, Math.round(Number(cur.totalRuns) || 0)),
    };
  };
  const computeInitialTrackingState = (cfg, { isNonCourier, trackingNo, carrier, carrierCode }) => {
    const prov = cfg.trackingQuery?.provider || 'manual';
    const provReady = isProviderConfigured(cfg);
    if (isNonCourier) {
      return { carrierTrackingStatus: '不支持', carrierTrackingNote: '非快递运输方式不支持承运商轨迹查询（仅记录站内实收签收）' };
    }
    if (!trackingNo) {
      return { carrierTrackingStatus: provReady ? '未查询' : '未配置', carrierTrackingNote: '缺少可查询的快递单号（可补录单号后查询）' };
    }
    if (prov === 'manual') {
      return { carrierTrackingStatus: '未配置', carrierTrackingNote: '当前物流服务商为「手动/不查询」，仅记录实收签收' };
    }
    if (!provReady) {
      return { carrierTrackingStatus: '未配置', carrierTrackingNote: `未配置${providerLabel(prov)}查询凭据，仅记录实收签收（不推断丢失）` };
    }
    if (!carrierCode) {
      return { carrierTrackingStatus: '不支持', carrierTrackingNote: carrier ? `暂不支持自动查询承运商「${carrier}」` : '未指定承运商编码，暂不自动查询' };
    }
    if (prov === 'kuaidi100' && !CARRIER_CODE_TO_KD100[String(carrierCode).toUpperCase()]) {
      return { carrierTrackingStatus: '不支持', carrierTrackingNote: `快递100 暂不支持承运商编码「${carrierCode}」` };
    }
    return { carrierTrackingStatus: '未查询', carrierTrackingNote: `尚未执行${providerLabel(prov)}轨迹查询` };
  };

  const resolvePurchaseSource = (cfg, sourceId, sourceName) => {
    const sources = cfg.purchaseSources || [];
    const sid = str(sourceId, 64);
    const sname = asText(sourceName, 60);
    if (sid) {
      const m = sources.find(s => s.id === sid);
      if (m) return { purchaseSourceId: m.id, purchaseSourceName: m.name };
    }
    if (sname) {
      const m = sources.find(s => s.name === sname);
      if (m) return { purchaseSourceId: m.id, purchaseSourceName: m.name };
      return { purchaseSourceId: '', purchaseSourceName: sname };
    }
    return { purchaseSourceId: '', purchaseSourceName: '' }; // never guessed!
  };

  const resolveTransportMode = (cfg, modeId, modeName) => {
    const modes = cfg.transportModes || [];
    const mid = str(modeId, 64);
    const mname = asText(modeName, 60);
    if (mid) {
      const m = modes.find(x => x.id === mid);
      if (m) return m;
    }
    if (mname) {
      const m = modes.find(x => x.name === mname);
      if (m) return m;
      return { id: '', name: mname, supportsCarrierQuery: false, enabled: true };
    }
    return null;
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
        status: 'pending',
        receiver: '',
        receivedAt: '',
        pieces: 0,
        note: '',
        exceptionReason: '',
        confirmedBy: '',
        entryMode: '',
        confirmChannel: '',
        proxyNote: '',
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

  const recomputeConsolidationStatus = (c, parcelMap) => {
    const pids = Array.isArray(c.parcelIds) ? c.parcelIds : [];
    const verMap = c.verifiedMap && typeof c.verifiedMap === 'object' ? c.verifiedMap : {};
    if (!pids.length) { c.status = '已拆分'; return { verifiedCount: 0, shortageCount: 0, exceptionCount: 0, invalidatedCount: 0 }; }
    const pMap = parcelMap || new Map((list('inboundParcels') || []).map(x => [x.id, x]));
    let verifiedCount = 0, shortageCount = 0, exceptionCount = 0, invalidatedCount = 0, activeProgress = false;
    for (const pid of pids) {
      const p = pMap.get(pid);
      const vm = verMap[pid];
      if (p && p.status === '异常') { exceptionCount++; continue; }
      if (vm && vm.shortage) { shortageCount++; continue; }
      if (vm && vm.invalidated && !vm.verified) { invalidatedCount++; }
      const piecesOk = p ? (Number(vm?.verifiedPieces) || 0) >= (p.totalPieces || 1) : true;
      if (vm && vm.verified && !vm.shortage && p && p.status === '已完成' && piecesOk) {
        verifiedCount++;
        activeProgress = true;
      } else if (p && (p.status === '已完成' || p.status === '在途')) {
        activeProgress = true;
      }
    }
    if (exceptionCount > 0 || shortageCount > 0) c.status = '存在缺件/异常待处理';
    else if (verifiedCount === pids.length) c.status = '已全部核对';
    else if (verifiedCount > 0 || activeProgress) c.status = '部分到达/核对中';
    else c.status = '已合并';
    return { verifiedCount, shortageCount, exceptionCount, invalidatedCount };
  };

  const syncConsolidationForParcel = (p, { invalidate = false, reason = '' } = {}) => {
    if (!p || !p.consolidationId) return;
    const cons = get('parcelConsolidations', p.consolidationId);
    if (!cons) return;
    if (!cons.verifiedMap || typeof cons.verifiedMap !== 'object') cons.verifiedMap = {};
    if (invalidate && cons.verifiedMap[p.id]) {
      const prev = cons.verifiedMap[p.id];
      cons.verifiedMap[p.id] = {
        ...prev,
        verified: false,
        shortage: false,
        invalidated: true,
        invalidatedReason: reason || '运单状态已变更，需重新核对',
        invalidatedAt: nowIso(),
      };
      p.finalVerified = false;
    }
    recomputeConsolidationStatus(cons);
    if (!Array.isArray(cons.logs)) cons.logs = [];
    if (invalidate) {
      cons.logs.push({ id: uid(), action: 'invalidate_verify', operator: '系统同步', at: nowIso(), parcelId: p.id, note: `运单 ${p.trackingNo || p.id} 核对已失效：${reason || '状态变更'}` });
    }
    put('parcelConsolidations', cons);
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

  const resolveLinkedPo = (purchaseOrderId, purchaseOrderNo) => {
    const pid = str(purchaseOrderId, 64);
    if (pid) {
      const po = get('purchases', pid);
      if (!po) fail('所选关联采购单不存在', 400);
      if (po.status === '已作废') fail(`关联采购单「${po.no}」已作废，不能关联`);
      return { purchaseOrderId: po.id, purchaseOrderNo: po.no };
    }
    const pno = asText(purchaseOrderNo, 80);
    if (pno) {
      const po = (list('purchases') || []).find(x => x.no === pno && x.status !== '已作废');
      if (po) return { purchaseOrderId: po.id, purchaseOrderNo: po.no };
    }
    return { purchaseOrderId: '', purchaseOrderNo: pno };
  };

  const buildPoInboundStatus = p => {
    if (!p.purchaseOrderId) return null;
    const po = get('purchases', p.purchaseOrderId);
    if (!po) {
      return { exists: false, poNo: p.purchaseOrderNo || '', poStatus: '已删除', totalOrderedQty: 0, totalReceivedQty: 0, remainingQty: 0, fullyInbounded: false, partiallyInbounded: false, canInboundNow: false, linkedStockDocCount: 0 };
    }
    const poItems = Array.isArray(po.items) ? po.items : [];
    let totalOrderedQty = 0, totalReceivedQty = 0;
    for (const it of poItems) {
      const req = +it.qty || 0;
      const done = it.fulfilledQty != null ? (+it.fulfilledQty || 0) : (po.status === '已入库' && !po.earlyClosed ? req : 0);
      totalOrderedQty += req;
      totalReceivedQty += Math.min(req, done);
    }
    totalOrderedQty = +totalOrderedQty.toFixed(4);
    totalReceivedQty = +totalReceivedQty.toFixed(4);
    const remainingQty = +Math.max(0, totalOrderedQty - totalReceivedQty).toFixed(4);
    const fullyInbounded = po.status === '已入库' || (totalOrderedQty > 0 && remainingQty <= 1e-6);
    const partiallyInbounded = !fullyInbounded && totalReceivedQty > 1e-6;
    const linkedStockDocCount = (list('stockDocs') || []).filter(d => d.status !== '已作废' && (d.srcOrderId === po.id || d.srcOrderNo === po.no || d.ref === po.no)).length;
    return {
      exists: true,
      poId: po.id,
      poNo: po.no,
      poStatus: po.status,
      totalOrderedQty,
      totalReceivedQty,
      remainingQty,
      fullyInbounded,
      partiallyInbounded,
      canInboundNow: !fullyInbounded && !['已作废', '已驳回'].includes(po.status),
      linkedStockDocCount,
    };
  };

  const enrichParcel = (p, cfg) => {
    const steps = Array.isArray(p.routeSteps) ? p.routeSteps : [];
    const lastConfirmed = [...steps].reverse().find(st => st.status === 'confirmed') || null;
    const nextPending = steps.find(st => st.status !== 'confirmed') || null;
    const lastActivityAt = (lastConfirmed && lastConfirmed.receivedAt) || p.createdAt || '';
    const elapsedMs = lastActivityAt ? Math.max(0, Date.now() - (Date.parse(lastActivityAt) || Date.now())) : 0;
    const stagnantHoursElapsed = +(elapsedMs / 36e5).toFixed(1);
    const isStagnant = p.status !== '已完成' && p.status !== '已撤回' && cfg.stagnantAlertEnabled && stagnantHoursElapsed >= cfg.stagnantHours;
    return {
      ...p,
      lastConfirmedStation: lastConfirmed ? lastConfirmed.stationName : '',
      lastConfirmedAt: lastConfirmed ? (lastConfirmed.receivedAt || '') : '',
      nextPendingStation: nextPending ? nextPending.stationName : '',
      lastActivityAt,
      stagnantHoursElapsed,
      isStagnant,
      poInboundStatus: buildPoInboundStatus(p),
    };
  };

  // Original dimensions are immutable. Subsequent measurements append a revision.
  const measurement = a => {
    const [length,width,height,weight]=['length','width','height','kg'].map(k=>{
      if (a[k]==null || String(a[k]).trim()==='' || a[k]==='-') return null;
      if (!/^\d+(?:\.\d{1,6})?$/.test(a[k]) || !(+a[k]>0 && +a[k]<=100000)) fail('请核对箱规');
      return +a[k];
    });
    const average=a.weightKind==='average';
    return {length,width,height,kg:average?null:weight,averageKg:average?weight:null,
      cbm:length&&width&&height?+(length*width*height/1e6).toFixed(9):null};
  };
  function recordBoxes(ctx,p,boxes,leg){
    if(!boxes?.length)return;
    if(!Array.isArray(boxes)||boxes.length>1000||p.boxes?.length||p.consolidationId)fail('请核对箱规');
    const fees=boxes.map(x=>String(x.fee??''));
    if(fees.some(Boolean)){
      if(!leg||leg.amount!==''||fees.some(x=>!/^\d{1,8}(\.\d{1,2})?$/.test(x)))fail('逐箱运费与整票运费不可重复');
      leg.amount=(fees.reduce((s,x)=>s+Math.round(+x*100),0)/100).toFixed(2);
      leg.boxFees=fees;
    }
    p.boxes=boxes.map((a,i)=>({id:uid(),seq:i+1,original:measurement(a),checks:[]}));
    p.totalPieces=boxes.length;
  }
  function supplementBoxes(ctx,p,boxes){
    if(!Array.isArray(boxes)||boxes.length!==p.totalPieces||p.boxes?.length||deps.lockedLeg(p)||p.status==='已撤回'||boxes.some(b=>b.fee))fail('请核对箱规',409);
    const draft={totalPieces:p.totalPieces};
    recordBoxes(ctx,draft,boxes);
    p.boxes=draft.boxes;
    appendLog(p,ctx,'boxes',{note:'补录箱规'});
  }
  route('POST','/api/inbound-parcels/:id/boxes',ctx=>tx(()=>{
    requireWrite(ctx);ensureEnabled();
    const p=get('inboundParcels',ctx.params.id);
    if(!p)fail('包裹记录不存在',404);
    supplementBoxes(ctx,p,ctx.body.boxes);
    put('inboundParcels',p);
    audit(ctx,'补录箱规',p.id);
    return {ok:true};
  }));
  route('POST','/api/inbound-parcels/:id/measure',ctx=>tx(()=>{
    requireWrite(ctx);ensureEnabled();
    const p=get('inboundParcels',ctx.params.id);
    if (p?.status==='已撤回') fail('关联发货已撤回',409);
    const box=p?.boxes?.find(x=>x.id===ctx.body.boxId);
    if(!box||deps.lockedLeg(p))fail('请核对箱规',409);
    const current=box.checks.at(-1)||box.original;
    const next=measurement(ctx.body);
    if(!['length','width','height','kg'].some(k=>next[k]!=null))fail('请核对箱规');
    for(const k of ['length','width','height','kg'])next[k]??=current[k];
    box.checks.push({...measurement(next),at:nowIso(),by:ctx.user.name});
    appendLog(p,ctx,'measure',{note:box.id});
    put('inboundParcels',p);return box;
  }));
  const createParcelRecord = (ctx, payload, importSource = 'manual') => {
    const cfg = getConfig();
    const trackingNo = asText(payload.trackingNo, 120);
    const waybillNo = asText(payload.waybillNo, 120);
    const plateNo = asText(payload.plateNo, 40);
    const driverContact = asText(payload.driverContact, 80);
    const modeObj = resolveTransportMode(cfg, payload.transportModeId, payload.transportModeName);
    const isNonCourier = !!(modeObj && modeObj.supportsCarrierQuery === false);
    const needsTrackingReview = isNonCourier
      ? false
      : (!trackingNo || payload.needsTrackingReview === true);

    if (trackingNo) {
      const dup = (list('inboundParcels') || []).find(x => x.trackingNo && x.trackingNo.toLowerCase() === trackingNo.toLowerCase());
      if (dup) fail(`运单号「${trackingNo}」已存在，请勿重复登记`, 409);
    }
    const { purchaseSourceId, purchaseSourceName } = resolvePurchaseSource(cfg, payload.purchaseSourceId, payload.purchaseSourceName);
    const { routeId, routeName, routeSteps } = buildRouteSteps(payload.routeId, payload.stationIds);
    const { purchaseOrderId, purchaseOrderNo } = resolveLinkedPo(payload.purchaseOrderId, payload.purchaseOrderNo);
    const linkedItems = normalizeLinkedItems(payload.linkedItems);
    const piecesRaw = Number(payload.totalPieces);
    const totalPieces = Number.isFinite(piecesRaw) && piecesRaw > 0 ? Math.min(99999, Math.round(piecesRaw)) : 1;
    const carrier = asText(payload.carrier, 80);
    const explicitCode = asText(payload.carrierCode, 20).toUpperCase();
    const carrierCode = explicitCode || (isNonCourier ? '' : resolveCarrierCode(carrier));

    const initTrack = computeInitialTrackingState(cfg, { isNonCourier, trackingNo, carrier, carrierCode });
    let carrierTrackingStatus = initTrack.carrierTrackingStatus;
    let carrierTrackingNote = isNonCourier
      ? `运输方式「${modeObj.name}」不支持承运商轨迹查询（仅记录站内实收签收）`
      : initTrack.carrierTrackingNote;

    const rec = {
      id: uid(),
      trackingNo,
      waybillNo,
      plateNo,
      driverContact,
      needsTrackingReview,
      purchaseSourceId,
      purchaseSourceName,
      transportModeId: modeObj ? modeObj.id : '',
      transportModeName: modeObj ? modeObj.name : '',
      carrier,
      carrierCode,
      supplierId: str(payload.supplierId, 64),
      supplierName: asText(payload.supplierName, 120),
      supplierContact: asText(payload.supplierContact, 120),
      orderNo: asText(payload.orderNo, 200),
      purchaseOrderId,
      purchaseOrderNo,
      linkedItems,
      destAddress: asText(payload.destAddress, 240),
      itemSummary: asText(payload.itemSummary, 300),
      totalPieces,
      routeId,
      routeName,
      routeSteps,
      currentStepIndex: 0,
      status: '待签收',
      trackingDisabled: payload.trackingDisabled === true,
      carrierTrackingStatus,
      carrierTrackingNote,
      carrierTrackingProvider: '',
      carrierTrackingUpdatedAt: '',
      carrierTraces: [],
      trackingHistory: [],
      carrierFailCount: 0,
      lastCarrierQueryAt: '',
      consolidationId: '',
      supplierShipmentId: str(payload.supplierShipmentId, 64),
      finalVerified: false,
      importSource,
      remark: asText(payload.remark, 300),
      createdDate: today(),
      createdAt: nowIso(),
      createdBy: ctx.user.name || ctx.user.username || '',
      logs: [],
    };
    const idLabel = trackingNo || waybillNo || plateNo || '(待核对空单号)';
    appendLog(rec, ctx, 'create', {
      note: (trackingNo || waybillNo || plateNo)
        ? `登记包裹 ${idLabel}（${routeName}，共 ${routeSteps.length} 站${purchaseOrderNo ? '，关联采购单 ' + purchaseOrderNo : ''}）`
        : '无运单号记录登记，待人工核对补录运单号',
      routeName,
      stepCount: routeSteps.length,
    });
    recordBoxes(ctx,rec,payload.boxes,payload.leg);
    deps.registerLeg(ctx,rec,-1,payload.leg);
    put('inboundParcels', rec);
    return rec;
  };

  // ---------- Config ----------
  const configResponse = cfg => ({
    ...cfg,
    carrierQueryConfigured: isProviderConfigured(cfg),
    carrierQueryInfo: {
      configured: isProviderConfigured(cfg),
      provider: cfg.trackingQuery.provider,
      providerLabel: providerLabel(cfg.trackingQuery.provider),
      kdnConfigured: isKdnConfigured(),
      kd100Configured: isKd100Configured(),
      sandbox: !!getKdnConfSafe().sandbox,
    },
    usage: getTrackingUsage(),
    autoPoll: getAutoPollState(),
  });

  route('GET', '/api/inbound-parcels/config', ctx => {
    requireView(ctx);
    return configResponse(getConfig());
  });
  route('PUT', '/api/inbound-parcels/config', ctx => tx(() => {
    const s = getMeta('settings', {});
    const prev = normalizeParcelConfig(s.inboundParcelConfig);
    const b = ctx.body || {};
    const merged = {
      enabled: b.enabled !== undefined ? b.enabled === true : prev.enabled,
      supplierShipmentEnabled: b.supplierShipmentEnabled !== undefined ? b.supplierShipmentEnabled === true : prev.supplierShipmentEnabled,
      stagnantAlertEnabled: b.stagnantAlertEnabled !== undefined ? b.stagnantAlertEnabled !== false : prev.stagnantAlertEnabled,
      stagnantHours: b.stagnantHours !== undefined ? b.stagnantHours : prev.stagnantHours,
      purchaseSources: b.purchaseSources !== undefined ? b.purchaseSources : prev.purchaseSources,
      transportModes: b.transportModes !== undefined ? b.transportModes : prev.transportModes,
      trackingQuery: b.trackingQuery !== undefined ? { ...prev.trackingQuery, ...(b.trackingQuery || {}) } : prev.trackingQuery,
    };
    const nextCfg = normalizeParcelConfig(merged);
    s.inboundParcelConfig = nextCfg;
    setMeta('settings', s);
    audit(ctx, 'settings', 'inboundParcelConfig', `快递签收台账设置已更新（签收台账：${nextCfg.enabled ? '启用' : '关闭'}，供应商发货：${nextCfg.supplierShipmentEnabled ? '启用' : '关闭'}，服务商：${providerLabel(nextCfg.trackingQuery.provider)}，滞留阈值 ${nextCfg.stagnantHours}h，自动查询 ${nextCfg.trackingQuery.autoQueryEnabled ? '开启' : '关闭'}）`);
    return configResponse(nextCfg);
  }), { admin: true });

  route('GET', '/api/inbound-parcels/tracking-usage', ctx => {
    requireView(ctx);
    const cfg = getConfig();
    return {
      ...getTrackingUsage(),
      dailyQuota: cfg.trackingQuery.dailyQuota,
      minIntervalMinutes: cfg.trackingQuery.minIntervalMinutes,
      maxFailRetries: cfg.trackingQuery.maxFailRetries,
      configured: isProviderConfigured(cfg),
      provider: cfg.trackingQuery.provider,
      providerLabel: providerLabel(cfg.trackingQuery.provider),
      kdnConfigured: isKdnConfigured(),
      kd100Configured: isKd100Configured(),
      autoPoll: getAutoPollState(),
    };
  });

  // ---------- Purchase Sources CRUD ----------
  const sourceReferenced = (srcId, srcName) => (list('inboundParcels') || []).some(p => (srcId && p.purchaseSourceId === srcId) || (srcName && p.purchaseSourceName === srcName));
  route('POST', '/api/inbound-parcels/purchase-sources', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const s = getMeta('settings', {});
    const cfg = normalizeParcelConfig(s.inboundParcelConfig);
    const b = ctx.body || {};
    const name = asText(b.name, 60);
    if (!name) fail('采购来源名称不能为空');
    if (cfg.purchaseSources.some(x => x.name === name)) fail(`采购来源「${name}」已存在`);
    const rec = { id: 'src-' + uid(), name, enabled: b.enabled !== false, sortOrder: Number.isFinite(Number(b.sortOrder)) ? Number(b.sortOrder) : (cfg.purchaseSources.length + 1) * 10 };
    cfg.purchaseSources.push(rec);
    cfg.purchaseSources.sort((a, b2) => (a.sortOrder || 0) - (b2.sortOrder || 0));
    s.inboundParcelConfig = cfg;
    setMeta('settings', s);
    audit(ctx, 'parcelSource', rec.id, `新增采购来源：${rec.name}`);
    return rec;
  }));
  route('PUT', '/api/inbound-parcels/purchase-sources/:id', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const s = getMeta('settings', {});
    const cfg = normalizeParcelConfig(s.inboundParcelConfig);
    const idx = cfg.purchaseSources.findIndex(x => x.id === ctx.params.id);
    if (idx < 0) fail('采购来源不存在', 404);
    const cur = cfg.purchaseSources[idx];
    const b = ctx.body || {};
    const name = b.name !== undefined ? asText(b.name, 60) : cur.name;
    if (!name) fail('采购来源名称不能为空');
    if (cfg.purchaseSources.some((x, i) => i !== idx && x.name === name)) fail(`采购来源「${name}」已存在`);
    const next = {
      ...cur,
      name,
      enabled: b.enabled !== undefined ? !!b.enabled : cur.enabled,
      sortOrder: b.sortOrder !== undefined && Number.isFinite(Number(b.sortOrder)) ? Number(b.sortOrder) : cur.sortOrder,
    };
    cfg.purchaseSources[idx] = next;
    cfg.purchaseSources.sort((a, b2) => (a.sortOrder || 0) - (b2.sortOrder || 0));
    s.inboundParcelConfig = cfg;
    setMeta('settings', s);
    audit(ctx, 'parcelSource', next.id, `更新采购来源：${next.name}（${next.enabled ? '启用' : '停用'}）`);
    return next;
  }));
  route('DELETE', '/api/inbound-parcels/purchase-sources/:id', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const s = getMeta('settings', {});
    const cfg = normalizeParcelConfig(s.inboundParcelConfig);
    const cur = cfg.purchaseSources.find(x => x.id === ctx.params.id);
    if (!cur) fail('采购来源不存在', 404);
    if (sourceReferenced(cur.id, cur.name)) fail(`采购来源「${cur.name}」已被历史包裹引用，请改为停用`, 400);
    cfg.purchaseSources = cfg.purchaseSources.filter(x => x.id !== cur.id);
    s.inboundParcelConfig = cfg;
    setMeta('settings', s);
    audit(ctx, 'parcelSource', cur.id, `删除采购来源：${cur.name}`);
    return { ok: true, id: cur.id };
  }));

  // ---------- Transport Modes CRUD ----------
  const modeReferenced = (modeId, modeName) => (list('inboundParcels') || []).some(p => (modeId && p.transportModeId === modeId) || (modeName && p.transportModeName === modeName));
  route('POST', '/api/inbound-parcels/transport-modes', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const s = getMeta('settings', {});
    const cfg = normalizeParcelConfig(s.inboundParcelConfig);
    const b = ctx.body || {};
    const name = asText(b.name, 60);
    if (!name) fail('运输方式名称不能为空');
    if (cfg.transportModes.some(x => x.name === name)) fail(`运输方式「${name}」已存在`);
    const rec = { id: 'mode-' + uid(), name, supportsCarrierQuery: b.supportsCarrierQuery === true, enabled: b.enabled !== false, sortOrder: Number.isFinite(Number(b.sortOrder)) ? Number(b.sortOrder) : (cfg.transportModes.length + 1) * 10 };
    cfg.transportModes.push(rec);
    cfg.transportModes.sort((a, b2) => (a.sortOrder || 0) - (b2.sortOrder || 0));
    s.inboundParcelConfig = cfg;
    setMeta('settings', s);
    audit(ctx, 'parcelTransportMode', rec.id, `新增运输方式：${rec.name}`);
    return rec;
  }));
  route('PUT', '/api/inbound-parcels/transport-modes/:id', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const s = getMeta('settings', {});
    const cfg = normalizeParcelConfig(s.inboundParcelConfig);
    const idx = cfg.transportModes.findIndex(x => x.id === ctx.params.id);
    if (idx < 0) fail('运输方式不存在', 404);
    const cur = cfg.transportModes[idx];
    const b = ctx.body || {};
    const name = b.name !== undefined ? asText(b.name, 60) : cur.name;
    if (!name) fail('运输方式名称不能为空');
    if (cfg.transportModes.some((x, i) => i !== idx && x.name === name)) fail(`运输方式「${name}」已存在`);
    const next = {
      ...cur,
      name,
      supportsCarrierQuery: b.supportsCarrierQuery !== undefined ? b.supportsCarrierQuery === true : cur.supportsCarrierQuery,
      enabled: b.enabled !== undefined ? !!b.enabled : cur.enabled,
      sortOrder: b.sortOrder !== undefined && Number.isFinite(Number(b.sortOrder)) ? Number(b.sortOrder) : cur.sortOrder,
    };
    cfg.transportModes[idx] = next;
    cfg.transportModes.sort((a, b2) => (a.sortOrder || 0) - (b2.sortOrder || 0));
    s.inboundParcelConfig = cfg;
    setMeta('settings', s);
    audit(ctx, 'parcelTransportMode', next.id, `更新运输方式：${next.name}（${next.enabled ? '启用' : '停用'}）`);
    return next;
  }));
  route('DELETE', '/api/inbound-parcels/transport-modes/:id', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const s = getMeta('settings', {});
    const cfg = normalizeParcelConfig(s.inboundParcelConfig);
    const cur = cfg.transportModes.find(x => x.id === ctx.params.id);
    if (!cur) fail('运输方式不存在', 404);
    if (modeReferenced(cur.id, cur.name)) fail(`运输方式「${cur.name}」已被历史包裹引用，请改为停用`, 400);
    cfg.transportModes = cfg.transportModes.filter(x => x.id !== cur.id);
    s.inboundParcelConfig = cfg;
    setMeta('settings', s);
    audit(ctx, 'parcelTransportMode', cur.id, `删除运输方式：${cur.name}`);
    return { ok: true, id: cur.id };
  }));

  // ---------- Dashboard Summary ----------
  route('GET', '/api/inbound-parcels/summary', ctx => {
    const cfg = getConfig();
    if (!canView(ctx) || !cfg.enabled) {
      return { enabled: false, pendingCount: 0, inTransitCount: 0, exceptionCount: 0, stagnantCount: 0, needsReviewCount: 0, totalActive: 0, carrierQueryConfigured: false };
    }
    const all = (list('inboundParcels') || []).filter(p=>!p.archivedAt).map(p => enrichParcel(p, cfg));
    const pendingCount = all.filter(p => p.status === '待签收').length;
    const inTransitCount = all.filter(p => p.status === '在途').length;
    const exceptionCount = all.filter(p => p.status === '异常').length;
    const stagnantCount = all.filter(p => p.isStagnant).length;
    const needsReviewCount = all.filter(p => p.status !== '已撤回' && p.needsTrackingReview && !p.trackingNo).length;
    return {
      enabled: true,
      total: all.length,
      pendingCount,
      inTransitCount,
      exceptionCount,
      stagnantCount,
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

  const filterParcels = (all, qObj) => {
    const getQ = k => (qObj && qObj.get ? qObj.get(k) : (qObj && qObj[k])) || '';
    const kw = String(getQ('q')).trim().toLowerCase();
    const stationId = String(getQ('stationId')).trim();
    const routeId = String(getQ('routeId')).trim();
    const supplier = String(getQ('supplier')).trim().toLowerCase();
    const carrier = String(getQ('carrier')).trim().toLowerCase();
    const status = String(getQ('status')).trim();
    const purchaseSource = String(getQ('purchaseSource')).trim();
    const transportMode = String(getQ('transportMode')).trim();
    const stagnant = String(getQ('stagnant')).trim();
    const from = String(getQ('from')).trim();
    const to = String(getQ('to')).trim();
    const consolidationId = String(getQ('consolidationId')).trim();
    const needsReview = String(getQ('needsTrackingReview')).trim();
    return all.filter(p => {
      if (kw) {
        const hay = [
          p.trackingNo, p.waybillNo, p.plateNo, p.driverContact,
          p.orderNo, p.purchaseOrderNo, p.supplierName, p.supplierContact,
          p.purchaseSourceName, p.transportModeName, p.carrier, p.carrierCode,
          p.destAddress, p.itemSummary, p.routeName, p.remark,
        ].join(' ').toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      if (stationId && !(p.routeSteps || []).some(st => st.stationId === stationId)) return false;
      if (routeId && p.routeId !== routeId) return false;
      if (supplier && !String(p.supplierName || '').toLowerCase().includes(supplier)) return false;
      if (carrier && !String(p.carrier || '').toLowerCase().includes(carrier)) return false;
      if (status && p.status !== status) return false;
      if (purchaseSource) {
        if (purchaseSource === '__none__') {
          if (p.purchaseSourceId || p.purchaseSourceName) return false;
        } else if (p.purchaseSourceId !== purchaseSource && p.purchaseSourceName !== purchaseSource) {
          return false;
        }
      }
      if (transportMode && p.transportModeId !== transportMode && p.transportModeName !== transportMode) return false;
      if (stagnant === '1' && !p.isStagnant) return false;
      if (from && String(p.createdDate || '').slice(0, 10) < from) return false;
      if (to && String(p.createdDate || '').slice(0, 10) > to) return false;
      if (consolidationId && p.consolidationId !== consolidationId) return false;
      if (needsReview === '1' && !p.needsTrackingReview) return false;
      return true;
    });
  };

  const canArchive = ctx => ctx.user.role === 'admin' || ctx.perms.has('parcel.archive');
  // Build once per request. Order-level dependencies cannot always be attributed to a single parcel.
  function archiveCheck(ctx) {
    const orders = new Map(list('purchases').map(o=>[o.id,o]));
    const receipts = new Set(list('stockDocs').map(d=>d.srcOrderId));
    const payments = new Set(list('finance').map(f=>f.ref));
    const applied = new Set(list('partyPayments').flatMap(r=>(r.appliedOrders||[]).map(a=>a.orderId)));
    const costs = list('landedCostAdjustments');
    const adjusted = new Set(costs.map(a=>a.purchaseId));
    const charged = new Set([...costs.map(a=>a.receiptFreight?.leg?.parcelId), ...list('parcelFees').filter(r=>!r.cancelled).map(r=>r.parcelId)]);
    return p => {
      if (p.status !== '已撤回') return '仅限已撤回运单';
      const po = orders.get(p.purchaseOrderId);
      if (!deps.canViewOrder(ctx,'purchase',po)) return '请核对采购单及查看权限';
      if (p.archivedAt) return ''; // Restoration only returns the row to withdrawn history.
      if (p.finalVerified || p.routeSteps?.some(st=>st.status==='confirmed'||st.receivedAt) || p.logs?.some(l=>l.action==='confirm_step')) return '已有签收历史';
      if (p.consolidationId || charged.has(p.id) || adjusted.has(po.id)) return '已关联运输批次或费用';
      if (receipts.has(po.id) || po.items?.some(i=>i.fulfilledQty>0) || po.status==='已入库') return '采购单已有入库记录';
      if (po.paid || po.paidKeys?.length || payments.has(po.no) || applied.has(po.id)) return '采购单已有付款记录';
      return '';
    };
  }
  route('POST','/api/inbound-parcels/:id/archive',ctx=>tx(()=>{
    requireView(ctx);
    ensureEnabled();
    if (!canArchive(ctx)) fail('无归档权限',403);
    const p = get('inboundParcels',ctx.params.id);
    if (!p) fail('包裹记录不存在',404);
    const action = p.archivedAt ? 'restore' : 'archive';
    if (ctx.body?.action !== action || ctx.body.confirmed !== true) fail('请确认当前归档状态',409);
    const reason = archiveCheck(ctx)(p);
    if (reason) fail(reason,409);
    const note = p.archivedAt ? '恢复至已撤回列表' : '归档已撤回运单';
    appendLog(p,ctx,action,{note});
    p.archivedAt = p.archivedAt ? '' : nowIso();
    put('inboundParcels',p);
    audit(ctx,'inboundParcel',p.id,note+' '+(p.trackingNo||p.id));
    return {ok:true};
  }));

  // ---------- Parcels List & CRUD ----------
  route('GET', '/api/inbound-parcels', ctx => {
    requireView(ctx);
    ensureEnabled();
    const cfg = getConfig();
    const archived = (ctx.query?.get?.('archived') || ctx.query?.archived) === '1';
    if (archived && !canArchive(ctx)) fail('无归档权限',403);
    const allRaw = (list('inboundParcels') || []).filter(p=>!!p.archivedAt===archived).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    const all = allRaw.map(p => enrichParcel(p, cfg));

    const sourceCountMap = new Map();
    for (const s of cfg.purchaseSources) {
      sourceCountMap.set(s.id, { id: s.id, name: s.name, enabled: s.enabled, pendingCount: 0, stagnantCount: 0 });
    }
    const extraSources = new Map();
    let unspecPending = 0, unspecStagnant = 0;
    for (const p of all) {
      if (p.status === '已完成' || p.status === '已撤回') continue;
      if (!p.purchaseSourceId && !p.purchaseSourceName) {
        unspecPending++;
        if (p.isStagnant) unspecStagnant++;
      } else if (p.purchaseSourceId && sourceCountMap.has(p.purchaseSourceId)) {
        const sc = sourceCountMap.get(p.purchaseSourceId);
        sc.pendingCount++;
        if (p.isStagnant) sc.stagnantCount++;
      } else {
        const byName = [...sourceCountMap.values()].find(x => x.name === p.purchaseSourceName);
        if (byName) {
          byName.pendingCount++;
          if (p.isStagnant) byName.stagnantCount++;
        } else {
          const k = p.purchaseSourceName;
          const prev = extraSources.get(k) || { id: k, name: k, enabled: false, pendingCount: 0, stagnantCount: 0 };
          prev.pendingCount++;
          if (p.isStagnant) prev.stagnantCount++;
          extraSources.set(k, prev);
        }
      }
    }
    const sourcePendingCounts = [
      ...sourceCountMap.values(),
      ...extraSources.values(),
      { id: '__none__', name: '未指定来源', enabled: true, pendingCount: unspecPending, stagnantCount: unspecStagnant },
    ];

    const filtered = filterParcels(all, ctx.query || {});
    const withdrawn = filtered.filter(p=>p.status==='已撤回');
    if (withdrawn.length && canArchive(ctx)) {
      const check = archiveCheck(ctx);
      for (const p of withdrawn) p.archiveReason = check(p);
    }

    return {
      items: filtered,
      kpis: {
        total: all.length,
        pending: all.filter(p => p.status === '待签收').length,
        inTransit: all.filter(p => p.status === '在途').length,
        completed: all.filter(p => p.status === '已完成').length,
        exception: all.filter(p => p.status === '异常').length,
        stagnant: all.filter(p => p.isStagnant).length,
        needsReview: all.filter(p => p.status !== '已撤回' && p.needsTrackingReview && !p.trackingNo).length,
      },
      sourcePendingCounts,
      config: configResponse(cfg),
      carrierQueryConfigured: isProviderConfigured(cfg),
    };
  });

  // ---------- Optional Purchase Order Options (Read-only) ----------
  route('GET', '/api/inbound-parcels/po-options', ctx => {
    requireView(ctx);
    ensureEnabled();
    const prods = new Map((list('products') || []).map(p => [p.id, p]));
    const sups = new Map((list('suppliers') || []).map(s => [s.id, s]));
    return (list('purchases') || [])
      .filter(po => po.status !== '已作废' && po.status !== '已驳回')
      .slice()
      .sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')))
      .slice(0, 200)
      .map(po => {
        const sup = sups.get(po.supplierId);
        return {
          id: po.id,
          no: po.no,
          date: po.date || '',
          status: po.status,
          supplierName: sup ? sup.name : '',
          supplierContact: sup ? [sup.contact, sup.phone].filter(Boolean).join(' ') : '',
          items: (po.items || []).map((it, idx) => {
            const pr = prods.get(it.productId) || {};
            const ordered = +it.qty || 0;
            const done = it.fulfilledQty != null ? (+it.fulfilledQty || 0) : (po.status === '已入库' && !po.earlyClosed ? ordered : 0);
            return {
              poLineIndex: idx,
              productId: it.productId || '',
              sku: pr.sku || it.sku || '',
              name: pr.name || it.name || '',
              unit: it.unit || pr.unit || '',
              qty: ordered,
              fulfilledQty: +done.toFixed(4),
              remainingQty: +Math.max(0, ordered - done).toFixed(4),
            };
          }),
        };
      });
  });

  route('POST', '/api/inbound-parcels', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const rec = createParcelRecord(ctx, ctx.body || {}, asText(ctx.body?.importSource || 'manual', 40) || 'manual');
    audit(ctx, 'inboundParcel', rec.id, `登记快递包裹：${rec.trackingNo || rec.waybillNo || rec.plateNo || '(待核对空单号)'}`);
    return enrichParcel(rec, getConfig());
  }));

  route('PUT', '/api/inbound-parcels/:id', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const cfg = getConfig();
    const p = get('inboundParcels', ctx.params.id);
    if (p?.status==='已撤回') fail('关联发货已撤回',409);
    if (!p) fail('包裹记录不存在', 404);
    const b = ctx.body || {};
    if(p.consolidationId&&Number(b.totalPieces||p.totalPieces)!==p.totalPieces)fail('请核对箱规');
    const changes = [];
    const prevTrackSnapshot = {
      trackingNo: p.trackingNo || '',
      carrier: p.carrier || '',
      carrierCode: p.carrierCode || '',
      transportModeId: p.transportModeId || '',
      transportModeName: p.transportModeName || '',
      carrierTrackingProvider: p.carrierTrackingProvider || '',
      carrierTrackingStatus: p.carrierTrackingStatus || '',
      carrierTrackingNote: p.carrierTrackingNote || '',
      carrierTrackingUpdatedAt: p.carrierTrackingUpdatedAt || '',
      carrierTraces: Array.isArray(p.carrierTraces) ? p.carrierTraces.slice() : [],
    };
    let trackingIdentityChanged = false;
    if (b.trackingNo !== undefined) {
      const nextNo = asText(b.trackingNo, 120);
      if (nextNo && nextNo !== p.trackingNo) {
        const dup = (list('inboundParcels') || []).find(x => x.id !== p.id && x.trackingNo && x.trackingNo.toLowerCase() === nextNo.toLowerCase());
        if (dup) fail(`运单号「${nextNo}」已存在，不能重复`, 409);
        changes.push(`运单号：${p.trackingNo || '(空)'} → ${nextNo}`);
        p.trackingNo = nextNo;
        p.needsTrackingReview = false;
        trackingIdentityChanged = true;
      } else if (!nextNo && p.trackingNo) {
        changes.push(`清空运单号（原：${p.trackingNo}）`);
        p.trackingNo = '';
        trackingIdentityChanged = true;
      }
    }
    if (b.waybillNo !== undefined) { p.waybillNo = asText(b.waybillNo, 120); changes.push('更新运输/内部单号'); }
    if (b.plateNo !== undefined) { p.plateNo = asText(b.plateNo, 40); changes.push('更新车牌号'); }
    if (b.driverContact !== undefined) { p.driverContact = asText(b.driverContact, 80); changes.push('更新司机联系'); }
    if (b.carrier !== undefined) {
      const nextCar = asText(b.carrier, 80);
      if (nextCar !== (p.carrier || '')) {
        changes.push(`物流公司：${p.carrier || '(空)'} → ${nextCar || '(空)'}`);
        trackingIdentityChanged = true;
      }
      p.carrier = nextCar;
      if (b.carrierCode === undefined) {
        const nextCode = resolveCarrierCode(p.carrier);
        if (nextCode !== (p.carrierCode || '')) trackingIdentityChanged = true;
        p.carrierCode = nextCode;
      }
    }
    if (b.carrierCode !== undefined) {
      const nextCode = asText(b.carrierCode, 20).toUpperCase();
      if (nextCode !== (p.carrierCode || '').toUpperCase()) {
        changes.push(`承运商编码：${p.carrierCode || '(空)'} → ${nextCode || '(空)'}`);
        trackingIdentityChanged = true;
      }
      p.carrierCode = nextCode;
    }
    if (b.purchaseSourceId !== undefined || b.purchaseSourceName !== undefined) {
      const sr = resolvePurchaseSource(cfg, b.purchaseSourceId, b.purchaseSourceName);
      p.purchaseSourceId = sr.purchaseSourceId;
      p.purchaseSourceName = sr.purchaseSourceName;
      changes.push(`更新采购来源：${sr.purchaseSourceName || '未指定'}`);
    }
    if (b.transportModeId !== undefined || b.transportModeName !== undefined) {
      const tm = resolveTransportMode(cfg, b.transportModeId, b.transportModeName);
      const nextMid = tm ? tm.id : '';
      const nextMname = tm ? tm.name : '';
      if (nextMid !== (p.transportModeId || '') || nextMname !== (p.transportModeName || '')) {
        changes.push(`运输方式：${p.transportModeName || '未指定'} → ${nextMname || '未指定'}`);
        trackingIdentityChanged = true;
      }
      p.transportModeId = nextMid;
      p.transportModeName = nextMname;
      if (tm && tm.supportsCarrierQuery === false && !p.trackingNo) p.needsTrackingReview = false;
    }
    if (b.supplierName !== undefined) { p.supplierName = asText(b.supplierName, 120); changes.push('更新供应商'); }
    if (b.supplierContact !== undefined) { p.supplierContact = asText(b.supplierContact, 120); changes.push('更新供应商联系人'); }
    if (b.orderNo !== undefined) { p.orderNo = asText(b.orderNo, 200); changes.push('更新关联订单号'); }
    if (b.destAddress !== undefined) { p.destAddress = asText(b.destAddress, 240); changes.push('更新收货地址'); }
    if (b.remark !== undefined) { p.remark = asText(b.remark, 300); changes.push('更新备注'); }
    if (b.trackingDisabled !== undefined) {
      p.trackingDisabled = b.trackingDisabled === true;
      changes.push(p.trackingDisabled ? '停用本票承运商查询' : '恢复本票承运商查询');
    }
    if (b.totalPieces !== undefined) {
      const pc = Number(b.totalPieces);
      if (Number.isFinite(pc) && pc > 0) {
        const nextPieces = Math.min(99999, Math.round(pc));
        const maxConfirmedPieces = Math.max(0, ...(p.routeSteps || []).filter(st => st.status === 'confirmed').map(st => Number(st.pieces) || 0));
        if (maxConfirmedPieces > 0 && nextPieces < maxConfirmedPieces) {
          fail(`已有站点实收确认 ${maxConfirmedPieces} 件，包裹总件数不能小于已确认件数`, 409);
        }
        if(b.boxes?.length&&nextPieces!==p.totalPieces)fail('请核对箱规',409);
        p.totalPieces = nextPieces;
        changes.push(`更新包裹件数为 ${p.totalPieces}`);
      }
    }
    if (b.purchaseOrderId !== undefined || b.purchaseOrderNo !== undefined) {
      const res = resolveLinkedPo(b.purchaseOrderId, b.purchaseOrderNo);
      p.purchaseOrderId = res.purchaseOrderId;
      p.purchaseOrderNo = res.purchaseOrderNo;
      changes.push(res.purchaseOrderNo ? `关联采购单 ${res.purchaseOrderNo}` : '解除采购单关联');
    }
    if (b.linkedItems !== undefined) {
      p.linkedItems = normalizeLinkedItems(b.linkedItems);
      changes.push(`更新关联商品明细（${p.linkedItems.length} 项）`);
    }
    // Dot P2: changing waybill/carrier/mode archives old tracking snapshot and resets traces so stale status is never attributed to new waybill
    if (trackingIdentityChanged) {
      const hadTraceData = prevTrackSnapshot.carrierTraces.length > 0 || prevTrackSnapshot.carrierTrackingUpdatedAt || (prevTrackSnapshot.carrierTrackingStatus && !['未查询', '未配置', '不支持'].includes(prevTrackSnapshot.carrierTrackingStatus));
      if (hadTraceData || prevTrackSnapshot.trackingNo || prevTrackSnapshot.carrier) {
        if (!Array.isArray(p.trackingHistory)) p.trackingHistory = [];
        p.trackingHistory.unshift({
          archivedAt: nowIso(),
          archivedBy: ctx.user.name || ctx.user.username || '',
          reason: changes.filter(c => /运单号|物流公司|承运商编码|运输方式/.test(c)).join('；') || '更新承运信息',
          ...prevTrackSnapshot,
        });
        if (p.trackingHistory.length > 20) p.trackingHistory = p.trackingHistory.slice(0, 20);
      }
      const modeObj = resolveTransportMode(cfg, p.transportModeId, p.transportModeName);
      const isNonCourier = !!(modeObj && modeObj.supportsCarrierQuery === false);
      const initTrack = computeInitialTrackingState(cfg, { isNonCourier, trackingNo: p.trackingNo, carrier: p.carrier, carrierCode: p.carrierCode });
      p.carrierTraces = [];
      p.carrierFailCount = 0;
      p.lastCarrierQueryAt = '';
      p.carrierTrackingUpdatedAt = '';
      p.carrierTrackingProvider = '';
      p.carrierTrackingStatus = initTrack.carrierTrackingStatus;
      p.carrierTrackingNote = (hadTraceData ? '运单或承运商已变更，旧轨迹已归档保留，待重新查询。' : '') + initTrack.carrierTrackingNote;
      changes.push('已归档并重置旧轨迹状态（不影响已确认站内签收）');
    }
    if(p.boxes?.length&&p.totalPieces!==p.boxes.length)fail("请核对箱规");
    if(b.boxes?.length){supplementBoxes(ctx,p,b.boxes);changes.push('补录箱规');}
    for(const x of b.legEdits||[])deps.registerLeg(ctx,p,x.index,x);
    if (changes.length) {
      p.updatedAt = nowIso();
      appendLog(p, ctx, 'update_meta', { note: changes.join('；') });
      put('inboundParcels', p);
      audit(ctx, 'inboundParcel', p.id, `修改包裹信息：${p.trackingNo || p.waybillNo || p.id}（${changes.join('；')}）`);
    }
    return enrichParcel(p, cfg);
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
        purchaseSourceId: b.purchaseSourceId || '',
        transportModeId: b.transportModeId || '',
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
        purchaseSourceId: item.purchaseSourceName ? '' : (b.defaultPurchaseSourceId || ''),
        transportModeId: item.transportModeName ? '' : (b.defaultTransportModeId || ''),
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
  const confirmStepInternal = (ctx, p, { stationId, stepIndex, receiver, receivedAt, pieces, note, entryMode: rawEntryMode, proxyNote, source = 'manual' }) => {
    if (p.status==='已撤回') fail('关联发货已撤回',409);
    const steps = p.routeSteps || [];
    if (!steps.length) fail('该包裹没有有效路线站点');
    let targetIdx = -1;
    if (stepIndex !== undefined && stepIndex !== null && stepIndex !== '') {
      const n = Number(stepIndex);
      if (Number.isInteger(n) && n >= 0 && n < steps.length) targetIdx = n;
    }
    if (targetIdx < 0 && stationId) {
      targetIdx = steps.findIndex(st => st.stationId === stationId && st.status !== 'confirmed');
      if (targetIdx < 0) targetIdx = steps.findIndex(st => st.stationId === stationId);
      if (targetIdx < 0) {
        const stObj = get('parcelStations', stationId);
        fail(`目标站点「${stObj ? stObj.name : stationId}」不在此包裹路线中`, 400);
      }
    }
    if (targetIdx < 0) {
      targetIdx = Math.min(p.currentStepIndex || 0, steps.length - 1);
    }

    const target = steps[targetIdx];
    if (!target) fail('目标站点不在此包裹的路线中', 400);

    // Idempotent duplicate scan at already-confirmed station — NEVER advances to next station!
    if (target.status === 'confirmed') {
      appendLog(p, ctx, 'duplicate_scan', {
        stationId: target.stationId,
        stationName: target.stationName,
        stepIndex: targetIdx,
        source,
        confirmChannel: source,
        note: `重复扫码/确认站点「${target.stationName}」，已幂等忽略（未推进下一站）`,
      });
      put('inboundParcels', p);
      return { ok: true, idempotent: true, duplicate: true, message: `站点「${target.stationName}」已签收，重复操作已幂等忽略（未推进下一站）`, parcel: enrichParcel(p, getConfig()) };
    }

    const firstPendingIdx = steps.findIndex(st => st.status !== 'confirmed');
    if (targetIdx > firstPendingIdx) {
      const prev = steps[firstPendingIdx];
      fail(`前置站点「${prev.stationName}」（第 ${firstPendingIdx + 1} 站）尚未确认签收，禁止跳站`, 400);
    }

    if (target.status === 'exception') {
      fail(`站点「${target.stationName}」当前处于异常状态，请先解除异常后再确认签收`, 400);
    }

    const operatorName = ctx.user.name || ctx.user.username || '经办人';
    const rawRec = asText(receiver, 60);
    let entryMode = normalizeEntryMode(rawEntryMode);
    if (entryMode === 'proxy' && !rawRec) {
      fail('代录签收必须填写实际签收人姓名', 400);
    }
    if (!entryMode) {
      entryMode = (rawRec && rawRec !== operatorName) ? 'proxy' : 'self';
    }
    const effReceiver = entryMode === 'proxy' ? rawRec : (rawRec || operatorName);
    const effProxyNote = entryMode === 'proxy' ? (asText(proxyNote, 160) || '核实后代录') : '';
    const effAt = asText(receivedAt, 40) || nowIso();
    const pcRaw = Number(pieces);
    const effPieces = Number.isFinite(pcRaw) && pcRaw > 0 ? Math.min(99999, Math.round(pcRaw)) : (p.totalPieces || 1);
    const effNote = asText(note, 240);
    const confirmChannel = source || 'manual';

    target.status = 'confirmed';
    deps.registerLeg(ctx,p,targetIdx,ctx.body?.leg);
    target.receiver = effReceiver;
    target.receivedAt = effAt;
    target.piecesExplicit = Number.isFinite(pcRaw) && pcRaw>0;
    target.pieces = effPieces;
    target.note = effNote;
    target.confirmedBy = operatorName;
    target.entryMode = entryMode;
    target.confirmChannel = confirmChannel;
    target.proxyNote = effProxyNote;
    target.exceptionReason = '';

    recomputeParcelStatus(p);
    p.updatedAt = nowIso();
    const modeTxt = entryMode === 'proxy' ? `核实代录（操作人：${operatorName}）` : '本人签收';
    const chanTxt = confirmChannel === 'scan' ? '扫码' : confirmChannel === 'batch_import' ? '批量导入' : confirmChannel === 'consolidation_verify' ? '合并核对' : '手输';
    appendLog(p, ctx, 'confirm_step', {
      stationId: target.stationId,
      stationName: target.stationName,
      stepIndex: targetIdx,
      receiver: effReceiver,
      confirmedBy: operatorName,
      entryMode,
      proxyNote: effProxyNote,
      confirmChannel,
      receivedAt: effAt,
      pieces: effPieces,
      source: confirmChannel,
      note: effNote || `确认签收第 ${targetIdx + 1} 站「${target.stationName}」（实际签收人：${effReceiver}，${modeTxt} · ${chanTxt}，包裹 ${effPieces} 件）${p.status === '已完成' ? '，包裹全部站点已完成（不自动入库）' : ''}`,
    });
    put('inboundParcels', p);
    syncConsolidationForParcel(p);
    audit(ctx, 'inboundParcel', p.id, `逐站签收 ${p.trackingNo || p.waybillNo || p.id} → ${target.stationName}（${modeTxt}/${chanTxt}/${p.status}）`);
    return {
      ok: true,
      idempotent: false,
      duplicate: false,
      completed: p.status === '已完成',
      message: p.status === '已完成' ? `末站「${target.stationName}」已确认，包裹签收完成（请人工核对实际商品入库）` : `已确认「${target.stationName}」，待下一站签收`,
      parcel: enrichParcel(p, getConfig()),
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
    const stationId = str(b.stationId, 64);
    if (!stationId) fail('请先明确选择本次扫码确认的站点（禁止省略站点）', 400);
    const st = get('parcelStations', stationId);
    if (!st) fail('所选站点不存在', 400);
    const code = asText(b.trackingNo || b.waybillNo || b.code, 120);
    if (!code) fail('请扫描或输入运单号 / 运输单号');
    const low = code.toLowerCase();
    const all = list('inboundParcels') || [];
    let p = all.find(x => x.trackingNo && x.trackingNo.toLowerCase() === low);
    if (!p) {
      const wbMatches = all.filter(x => x.waybillNo && x.waybillNo.toLowerCase() === low);
      if (wbMatches.length > 1) fail(`运输单号「${code}」匹配到多票包裹，请改用具体运单号或在列表中逐票确认`, 400);
      p = wbMatches[0] || null;
    }
    if (!p) fail(`未找到单号「${code}」对应的包裹记录`, 404);
    return confirmStepInternal(ctx, p, { ...b, stationId, source: 'scan' });
  }));

  // ---------- Per-Station Batch File Import Confirmation ----------
  route('POST', '/api/inbound-parcels/confirm-import/preview', ctx => {
    requireView(ctx);
    ensureEnabled();
    const b = ctx.body || {};
    const stationId = str(b.stationId, 64);
    if (!stationId) fail('请先选择本次批量确认的目标站点');
    const st = get('parcelStations', stationId);
    if (!st) fail('目标站点不存在', 400);
    return parseConfirmImportTable({
      headers: b.headers || [],
      rows: b.rows || [],
      explicitMapping: b.mapping || null,
      stationId: st.id,
      stationName: st.name,
      parcels: list('inboundParcels') || [],
      defaultEntryMode: b.defaultEntryMode || 'self',
      defaultReceiver: b.defaultReceiver || '',
      defaultNote: b.defaultNote || '',
      operatorName: ctx.user.name || ctx.user.username || '',
    });
  });

  route('POST', '/api/inbound-parcels/confirm-import/commit', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const b = ctx.body || {};
    const stationId = str(b.stationId, 64);
    if (!stationId) fail('请先选择本次批量确认的目标站点');
    const st = get('parcelStations', stationId);
    if (!st) fail('目标站点不存在', 400);
    const prev = parseConfirmImportTable({
      headers: b.headers || [],
      rows: b.rows || [],
      explicitMapping: b.mapping || null,
      stationId: st.id,
      stationName: st.name,
      parcels: list('inboundParcels') || [],
      defaultEntryMode: b.defaultEntryMode || 'self',
      defaultReceiver: b.defaultReceiver || '',
      defaultNote: b.defaultNote || '',
      operatorName: ctx.user.name || ctx.user.username || '',
    });
    const results = [];
    let confirmedCount = 0, completedCount = 0, skippedDuplicateCount = 0, blockedCount = 0;
    for (const item of prev.items) {
      if (item.status === 'ready') {
        const p = get('inboundParcels', item.parcelId);
        const r = confirmStepInternal(ctx, p, {
          stationId: st.id,
          stepIndex: item.stepIndex,
          receiver: item.resolvedReceiver,
          receivedAt: item.resolvedReceivedAt || '',
          pieces: item.resolvedPieces,
          entryMode: item.resolvedEntryMode,
          note: item.note,
          source: 'batch_import',
        });
        confirmedCount++;
        if (r.completed) completedCount++;
        results.push({ rowNo: item.rowNo, trackingNo: item.trackingNo, outcome: 'confirmed', completed: !!r.completed, message: r.message });
      } else if (item.status === 'duplicate' || item.status === 'in_batch_duplicate') {
        skippedDuplicateCount++;
        results.push({ rowNo: item.rowNo, trackingNo: item.trackingNo, outcome: 'skipped_duplicate', message: item.reason });
      } else {
        blockedCount++;
        results.push({ rowNo: item.rowNo, trackingNo: item.trackingNo, outcome: 'blocked', status: item.status, message: item.reason });
      }
    }
    audit(ctx, 'inboundParcel', 'confirm_import', `批量导入逐站签收「${st.name}」：确认 ${confirmedCount}，完成 ${completedCount}，重复跳过 ${skippedDuplicateCount}，阻止 ${blockedCount}`);
    return { ok: true, stationName: st.name, confirmedCount, completedCount, skippedDuplicateCount, blockedCount, summary: prev.summary, results };
  }));

  // ---------- Exception & Resolve ----------
  route('POST', '/api/inbound-parcels/:id/exception', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const p = get('inboundParcels', ctx.params.id);
    if (p?.status==='已撤回') fail('关联发货已撤回',409);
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
    p.finalVerified = false;
    p.updatedAt = nowIso();
    appendLog(p, ctx, 'mark_exception', {
      stationId: st.stationId,
      stationName: st.stationName,
      stepIndex: idx,
      reason,
      note: `站点「${st.stationName}」标记异常：${reason}`,
    });
    put('inboundParcels', p);
    syncConsolidationForParcel(p, { invalidate: true, reason: `标记异常：${reason}` });
    audit(ctx, 'inboundParcel', p.id, `包裹异常 ${p.trackingNo || p.waybillNo || p.id}：${reason}`);
    return enrichParcel(p, getConfig());
  }));

  route('POST', '/api/inbound-parcels/:id/resolve-exception', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const p = get('inboundParcels', ctx.params.id);
    if (p?.status==='已撤回') fail('关联发货已撤回',409);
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
    syncConsolidationForParcel(p);
    audit(ctx, 'inboundParcel', p.id, `解除包裹异常 ${p.trackingNo || p.waybillNo || p.id}：${note}`);
    return enrichParcel(p, getConfig());
  }));

  // ---------- LIFO Undo Step with Full Audit Trail ----------
  route('POST', '/api/inbound-parcels/:id/undo-step', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const p = get('inboundParcels', ctx.params.id);
    if (p?.status==='已撤回') fail('关联发货已撤回',409);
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
      previousEntryMode: st.entryMode || '',
      previousConfirmChannel: st.confirmChannel || '',
      previousProxyNote: st.proxyNote || '',
    };
    deps.registerLeg(ctx,p,lastIdx,null,true);
    st.status = 'pending';
    st.receiver = '';
    st.receivedAt = '';
    st.pieces = 0;
    st.note = '';
    st.confirmedBy = '';
    st.entryMode = '';
    st.confirmChannel = '';
    st.proxyNote = '';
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
    syncConsolidationForParcel(p, { invalidate: true, reason: `撤销站点「${st.stationName}」：${reason}` });
    audit(ctx, 'inboundParcel', p.id, `撤销包裹签收 ${p.trackingNo || p.waybillNo || p.id} · ${st.stationName}：${reason}`);
    return enrichParcel(p, getConfig());
  }));

  // ---------- Pluggable Carrier Tracking Query (manual / kdn / kuaidi100) ----------
  const evaluateTrackingEligibility = (p, cfg, { force = false } = {}) => {
    if (p.status === '已完成') return { ok: false, skip: true, status: p.carrierTrackingStatus || '未查询', reason: '包裹已完成全部站内签收，停止查询' };
    if (p.status === '已撤回') return { ok: false, skip: true, status: p.carrierTrackingStatus || '未查询', reason: '关联发货已撤回，停止查询' };
    if (p.trackingDisabled) return { ok: false, skip: true, status: p.carrierTrackingStatus || '未查询', reason: '已手动停用本票承运商查询' };
    if (p.carrierTrackingStatus === '承运商签收') return { ok: false, skip: true, status: '承运商签收', reason: '承运商已显示签收，停止重复查询' };

    const tq = cfg.trackingQuery || {};
    const prov = tq.provider || 'manual';
    if (prov === 'manual') {
      return { ok: false, setStatus: '未配置', reason: '当前物流服务商为「手动/不查询」，不发起外部接口请求' };
    }
    if (prov === 'kdn' && (!isKdnConfigured() || typeof kdnCall !== 'function')) {
      return { ok: false, setStatus: '未配置', reason: '未配置快递鸟查询凭据（不自动切换其他服务商）' };
    }
    if (prov === 'kuaidi100' && (!isKd100Configured() || typeof kd100Call !== 'function')) {
      return { ok: false, setStatus: '未配置', reason: '未配置快递100查询凭据（不自动切换其他服务商）' };
    }
    const modeObj = resolveTransportMode(cfg, p.transportModeId, p.transportModeName);
    if (modeObj && modeObj.supportsCarrierQuery === false) {
      return { ok: false, setStatus: '不支持', reason: `运输方式「${modeObj.name}」不支持承运商轨迹查询（仅做站内实收签收）` };
    }
    if (!p.trackingNo) {
      return { ok: false, setStatus: '不支持', reason: '缺少可查询的快递单号（如仅车牌/内部单号），不支持自动查询' };
    }
    const carrierCode = (p.carrierCode || resolveCarrierCode(p.carrier)).toUpperCase();
    if (!carrierCode) {
      return { ok: false, setStatus: '不支持', reason: p.carrier ? `暂不支持自动查询承运商「${p.carrier}」` : '未指定承运商编码，不支持自动查询' };
    }
    const kd100Com = CARRIER_CODE_TO_KD100[carrierCode] || '';
    if (prov === 'kuaidi100' && !kd100Com) {
      return { ok: false, setStatus: '不支持', reason: `快递100 暂不支持承运商编码「${carrierCode}」` };
    }
    const inIntl = (tq.internationalCarriers || []).includes(carrierCode);
    const inDom = (tq.domesticCarriers || []).includes(carrierCode);
    if (inIntl && !inDom) {
      if (!tq.internationalPlanEnabled) return { ok: false, setStatus: '不支持', reason: `国际/跨境查询套餐未启用，已阻止查询（${carrierCode}）` };
    } else if (inDom) {
      if (!tq.domesticPlanEnabled) return { ok: false, setStatus: '不支持', reason: `国内查询套餐未启用，已阻止查询（${carrierCode}）` };
    } else {
      return { ok: false, setStatus: '不支持', reason: `承运商编码「${carrierCode}」不在已启用的查询范围内` };
    }
    if ((p.carrierFailCount || 0) >= tq.maxFailRetries) {
      return { ok: false, skip: true, status: p.carrierTrackingStatus || '查询失败', reason: `已达到最大失败重试次数（${tq.maxFailRetries} 次），已停止查询` };
    }
    const usage = getTrackingUsage();
    if (usage.used >= tq.dailyQuota) {
      return { ok: false, quotaExceeded: true, reason: `今日查询额度已用尽（${usage.used}/${tq.dailyQuota}）` };
    }
    if (!force && p.lastCarrierQueryAt) {
      const elapsed = Date.now() - (Date.parse(p.lastCarrierQueryAt) || 0);
      if (elapsed < tq.minIntervalMinutes * 60e3) {
        return { ok: false, throttled: true, status: p.carrierTrackingStatus || '未查询', reason: `距上次查询不足 ${tq.minIntervalMinutes} 分钟，已节流跳过` };
      }
    }
    return { ok: true, provider: prov, carrierCode, kd100Com };
  };

  const queryOneParcelTracking = async (ctx, p, cfg, { force = false } = {}) => {
    const elig = evaluateTrackingEligibility(p, cfg, { force });
    if (!elig.ok) {
      if (elig.setStatus) {
        tx(() => {
          const cur = get('inboundParcels', p.id);
          if (!cur) return;
          cur.carrierTrackingStatus = elig.setStatus;
          cur.carrierTrackingNote = elig.reason;
          cur.carrierTrackingUpdatedAt = nowIso();
          put('inboundParcels', cur);
        });
      }
      return {
        ok: false,
        skipped: true,
        quotaExceeded: !!elig.quotaExceeded,
        throttled: !!elig.throttled,
        status: elig.setStatus || elig.status || p.carrierTrackingStatus || '未查询',
        reason: elig.reason,
        parcel: enrichParcel(get('inboundParcels', p.id) || p, cfg),
      };
    }

    bumpTrackingUsage(elig.provider);
    let resp = null, errMsg = '';
    try {
      if (elig.provider === 'kuaidi100') {
        resp = await kd100Call(elig.kd100Com, p.trackingNo, '');
      } else {
        resp = await kdnCall(1002, { ShipperCode: elig.carrierCode, LogisticCode: p.trackingNo });
      }
    } catch (e) {
      errMsg = sanitizeSecret((e && e.message) || '承运商查询请求失败');
    }

    return tx(() => {
      const cur = get('inboundParcels', p.id);
      if (!cur) fail('包裹记录不存在', 404);
      const now = nowIso();
      cur.lastCarrierQueryAt = now;
      cur.carrierTrackingUpdatedAt = now;
      cur.carrierCode = elig.carrierCode;
      cur.carrierTrackingProvider = elig.provider;

      if (elig.provider === 'kuaidi100') {
        const retCode = String(resp?.returnCode || '');
        const isErr = errMsg || !resp || resp.result === false || (retCode && retCode !== '200' && retCode !== '500');
        const msgTxt = sanitizeSecret(asText(resp?.message, 160));
        if (isErr && !(retCode === '500')) {
          const reason = errMsg || msgTxt || '快递100未返回有效结果';
          cur.carrierTrackingStatus = '查询失败';
          cur.carrierTrackingNote = `快递100查询失败：${reason}`;
          cur.carrierFailCount = (cur.carrierFailCount || 0) + 1;
          appendLog(cur, ctx, 'carrier_query_fail', { provider: 'kuaidi100', carrierCode: elig.carrierCode, note: cur.carrierTrackingNote });
          put('inboundParcels', cur);
          return { ok: false, provider: 'kuaidi100', status: '查询失败', reason: cur.carrierTrackingNote, parcel: enrichParcel(cur, cfg), usage: getTrackingUsage() };
        }
        const rawData = Array.isArray(resp.data) ? resp.data : [];
        const traces = rawData.slice(0, 50).reverse().map(t => ({
          time: asText(t.ftime || t.time, 30),
          station: sanitizeSecret(asText(t.context, 260)),
        }));
        const state = String(resp.state ?? '');
        const allText = msgTxt + ' ' + traces.map(t => t.station).join(' ');
        let nextStatus = '无轨迹';
        let nextNote = '';
        if (state === '3') {
          nextStatus = '承运商签收';
          nextNote = '快递100显示已签收（仅作外部参考，不自动完成站内签收、不自动入库）';
        } else if (state === '2' || state === '4' || state === '14') {
          nextStatus = '查询失败';
          const lbl = state === '4' ? '退签' : state === '14' ? '拒签' : '疑难件';
          nextNote = `快递100提示${lbl}：${msgTxt || (traces[traces.length - 1]?.station || '请核实')}（不自动判定丢失）`;
        } else if (['0', '1', '5', '6', '7', '8'].includes(state) && traces.length) {
          nextStatus = '运输中';
          const sMap = { 0: '在途中', 1: '已揽收', 5: '派件中', 6: '退回', 7: '转投', 8: '清关中' };
          nextNote = `快递100状态：${sMap[state] || '在途中'} · ${traces[traces.length - 1].station.slice(0, 80)}`;
        } else if (/未揽收|待揽收|暂未揽收|等待揽收/.test(allText)) {
          nextStatus = '未揽收';
          nextNote = `快递100暂未揽收（${msgTxt || '请勿据此自动判定供应商未发货'}）`;
        } else {
          nextStatus = '无轨迹';
          nextNote = msgTxt && msgTxt !== 'ok' ? `暂无轨迹：${msgTxt}` : '快递100暂无轨迹信息（不自动判定未发货或丢失）';
        }
        cur.carrierTrackingStatus = nextStatus;
        cur.carrierTrackingNote = nextNote;
        cur.carrierTraces = traces;
        cur.carrierFailCount = (state === '2' || state === '4' || state === '14') ? (cur.carrierFailCount || 0) : 0;
        appendLog(cur, ctx, 'carrier_query', { provider: 'kuaidi100', carrierCode: elig.carrierCode, carrierStatus: nextStatus, note: `快递100查询结果：${nextStatus}（不影响站内签收/库存/财务）` });
        put('inboundParcels', cur);
        return { ok: true, provider: 'kuaidi100', status: nextStatus, note: nextNote, tracesCount: traces.length, parcel: enrichParcel(cur, cfg), usage: getTrackingUsage() };
      }

      if (errMsg || !resp || resp.Success === false) {
        const reason = errMsg || sanitizeSecret((resp && resp.Reason) || '承运商未返回有效结果');
        cur.carrierTrackingStatus = '查询失败';
        cur.carrierTrackingNote = `查询失败：${reason}`;
        cur.carrierFailCount = (cur.carrierFailCount || 0) + 1;
        appendLog(cur, ctx, 'carrier_query_fail', { provider: 'kdn', carrierCode: elig.carrierCode, note: cur.carrierTrackingNote });
        put('inboundParcels', cur);
        return { ok: false, provider: 'kdn', status: '查询失败', reason: cur.carrierTrackingNote, parcel: enrichParcel(cur, cfg), usage: getTrackingUsage() };
      }

      const rawTraces = Array.isArray(resp.Traces) ? resp.Traces : [];
      const traces = rawTraces.slice(-50).map(t => ({
        time: asText(t.AcceptTime, 30),
        station: sanitizeSecret(asText(t.AcceptStation, 260)),
      }));
      const state = String(resp.State ?? '0');
      const rawReason = sanitizeSecret(asText(resp.Reason, 160));
      const allText = rawReason + ' ' + traces.map(t => t.station).join(' ');

      let nextStatus = '无轨迹';
      let nextNote = '';
      if (state === '3') {
        nextStatus = '承运商签收';
        nextNote = '承运商显示已签收（仅作外部参考，不自动完成站内签收、不自动入库）';
      } else if (state === '4') {
        nextStatus = '查询失败';
        nextNote = `承运商提示异常/问题件：${rawReason || '请核实'}（不自动判定丢失）`;
      } else if (state === '1' || state === '2' || state === '5' || state === '6') {
        nextStatus = '运输中';
        const stateDesc = state === '1' ? '已揽收' : state === '5' ? '转寄中' : state === '6' ? '清关中' : '在途中';
        nextNote = `承运商状态：${stateDesc}${traces.length ? ' · ' + traces[traces.length - 1].station.slice(0, 80) : ''}`;
      } else {
        if (/未揽收|待揽收|暂未揽收|等待揽收/.test(allText)) {
          nextStatus = '未揽收';
          nextNote = `承运商暂未揽收（${rawReason || '请勿据此自动判定供应商未发货'}）`;
        } else {
          nextStatus = '无轨迹';
          nextNote = rawReason ? `暂无轨迹：${rawReason}` : '承运商暂无轨迹信息（不自动判定未发货或丢失）';
        }
      }

      cur.carrierTrackingStatus = nextStatus;
      cur.carrierTrackingNote = nextNote;
      cur.carrierTraces = traces;
      cur.carrierFailCount = state === '4' ? (cur.carrierFailCount || 0) : 0;
      appendLog(cur, ctx, 'carrier_query', { provider: 'kdn', carrierCode: elig.carrierCode, carrierStatus: nextStatus, note: `承运商查询结果：${nextStatus}（不影响站内签收/库存/财务）` });
      put('inboundParcels', cur);
      return { ok: true, provider: 'kdn', status: nextStatus, note: nextNote, tracesCount: traces.length, parcel: enrichParcel(cur, cfg), usage: getTrackingUsage() };
    });
  };

  route('POST', '/api/inbound-parcels/:id/query-tracking', async ctx => {
    requireWrite(ctx);
    ensureEnabled();
    const cfg = getConfig();
    const p = get('inboundParcels', ctx.params.id);
    if (p?.status==='已撤回') fail('关联发货已撤回',409);
    if (!p) fail('包裹记录不存在', 404);
    const force = ctx.body?.force === true;
    return await queryOneParcelTracking(ctx, p, cfg, { force });
  });

  // Dot P1 #2: Empty-scope batch query MUST NOT query unrelated parcels
  route('POST', '/api/inbound-parcels/query-tracking/batch', async ctx => {
    requireWrite(ctx);
    ensureEnabled();
    const cfg = getConfig();
    const b = ctx.body || {};
    let ids = [];
    if (Array.isArray(b.parcelIds)) {
      ids = [...new Set(b.parcelIds.map(x => str(x, 64)).filter(Boolean))].slice(0, 50);
    } else if (b.filter && typeof b.filter === 'object') {
      const all = (list('inboundParcels') || []).filter(p=>!p.archivedAt).map(p => enrichParcel(p, cfg));
      ids = filterParcels(all, b.filter).filter(x => x.status !== '已完成' && x.status !== '已撤回').slice(0, 50).map(x => x.id);
    }
    if (!ids.length) {
      return {
        ok: true,
        emptyScope: true,
        queried: 0,
        skipped: 0,
        failed: 0,
        message: '未选择任何运单且当前筛选结果为空，未执行查询',
        usage: getTrackingUsage(),
        dailyQuota: cfg.trackingQuery.dailyQuota,
        results: [],
      };
    }
    const results = [];
    let queried = 0, skipped = 0, failed = 0;
    for (const id of ids) {
      const p = get('inboundParcels', id);
      if (!p) continue;
      const r = await queryOneParcelTracking(ctx, p, cfg, { force: b.force === true });
      results.push({ parcelId: id, trackingNo: p.trackingNo, provider: r.provider || cfg.trackingQuery.provider, ok: r.ok, skipped: !!r.skipped, status: r.status, reason: r.reason || r.note || '' });
      if (r.skipped) skipped++;
      else if (r.ok) queried++;
      else failed++;
      if (r.quotaExceeded) break;
    }
    audit(ctx, 'inboundParcel', 'query_batch', `批量查询承运商轨迹（${providerLabel(cfg.trackingQuery.provider)}）：成功 ${queried}，跳过 ${skipped}，失败 ${failed}`);
    return { ok: true, emptyScope: false, provider: cfg.trackingQuery.provider, queried, skipped, failed, usage: getTrackingUsage(), dailyQuota: cfg.trackingQuery.dailyQuota, results };
  });

  // Dot P1 #1: Server-side auto-poll scheduler with persistent state & strict stop conditions
  let _pollTimer = null;
  let _pollRunning = false;
  const runAutoPollCycle = async ({ trigger = 'timer', ctx = null } = {}) => {
    if (_pollRunning) return { ok: false, busy: true, reason: '上一轮自动查询尚未结束' };
    _pollRunning = true;
    const sysCtx = ctx || { user: { id: 'system', name: '自动轮询', username: 'system', role: 'admin' }, perms: new Set(['inv.view', 'inv.in', 'purchase']) };
    try {
      const cfg = getConfig();
      const prev = getAutoPollState();
      const saveState = patch => {
        const next = { ...prev, ...patch, lastRunAt: nowIso(), lastRunTrigger: trigger, totalRuns: (prev.totalRuns || 0) + 1 };
        setMeta('parcelAutoPollState', next);
        return next;
      };
      if (!cfg.enabled) {
        const st = saveState({ lastRunQueried: 0, lastRunSkipped: 0, lastRunFailed: 0, lastRunReason: '签收台账未启用，跳过' });
        return { ok: true, skippedAll: true, reason: st.lastRunReason, state: st };
      }
      if (!cfg.trackingQuery.autoQueryEnabled) {
        const st = saveState({ lastRunQueried: 0, lastRunSkipped: 0, lastRunFailed: 0, lastRunReason: '自动查询未开启（默认关闭），跳过' });
        return { ok: true, skippedAll: true, reason: st.lastRunReason, state: st };
      }
      if (cfg.trackingQuery.provider === 'manual' || !isProviderConfigured(cfg)) {
        const st = saveState({ lastRunQueried: 0, lastRunSkipped: 0, lastRunFailed: 0, lastRunReason: `服务商「${providerLabel(cfg.trackingQuery.provider)}」未配置或为手动模式，跳过` });
        return { ok: true, skippedAll: true, reason: st.lastRunReason, state: st };
      }
      const usage0 = getTrackingUsage();
      if (usage0.used >= cfg.trackingQuery.dailyQuota) {
        const st = saveState({ lastRunQueried: 0, lastRunSkipped: 0, lastRunFailed: 0, lastRunReason: `今日查询额度已用尽（${usage0.used}/${cfg.trackingQuery.dailyQuota}）` });
        return { ok: true, quotaExceeded: true, reason: st.lastRunReason, state: st };
      }
      const candidates = (list('inboundParcels') || [])
        .filter(p => p.status !== '已完成' && p.status !== '已撤回' && !p.trackingDisabled && p.carrierTrackingStatus !== '承运商签收' && p.trackingNo)
        .filter(p => evaluateTrackingEligibility(p, cfg, { force: false }).ok)
        .slice(0, 20);
      let queried = 0, skipped = 0, failed = 0, stopReason = '';
      for (const p of candidates) {
        const r = await queryOneParcelTracking(sysCtx, p, cfg, { force: false });
        if (r.skipped) skipped++;
        else if (r.ok) queried++;
        else failed++;
        if (r.quotaExceeded) { stopReason = '触及每日查询额度上限已停止'; break; }
      }
      const reason = stopReason || (candidates.length ? `已查询 ${queried} 票，跳过 ${skipped} 票，失败 ${failed} 票` : '当前无符合间隔/条件的可查询运单');
      const st = saveState({ lastRunQueried: queried, lastRunSkipped: skipped, lastRunFailed: failed, lastRunReason: reason });
      return { ok: true, queried, skipped, failed, candidates: candidates.length, reason, state: st, usage: getTrackingUsage() };
    } finally {
      _pollRunning = false;
    }
  };
  const startAutoPollScheduler = () => {
    if (_pollTimer) return;
    const tickMs = Math.max(100, Number(process.env.XERP_PARCEL_POLL_TICK_MS) || 60000);
    _pollTimer = setInterval(() => {
      runAutoPollCycle({ trigger: 'timer' }).catch(() => {});
    }, tickMs);
    if (typeof _pollTimer.unref === 'function') _pollTimer.unref();
  };
  const stopAutoPollScheduler = () => {
    if (_pollTimer) { clearInterval(_pollTimer); _pollTimer = null; }
  };

  route('GET', '/api/inbound-parcels/auto-poll/status', ctx => {
    requireView(ctx);
    const cfg = getConfig();
    return {
      enabled: !!(cfg.enabled && cfg.trackingQuery.autoQueryEnabled),
      provider: cfg.trackingQuery.provider,
      providerLabel: providerLabel(cfg.trackingQuery.provider),
      configured: isProviderConfigured(cfg),
      minIntervalMinutes: cfg.trackingQuery.minIntervalMinutes,
      dailyQuota: cfg.trackingQuery.dailyQuota,
      maxFailRetries: cfg.trackingQuery.maxFailRetries,
      tickMs: Math.max(100, Number(process.env.XERP_PARCEL_POLL_TICK_MS) || 60000),
      usage: getTrackingUsage(),
      state: getAutoPollState(),
    };
  });
  route('POST', '/api/inbound-parcels/auto-poll/run', async ctx => {
    requireWrite(ctx);
    ensureEnabled();
    return await runAutoPollCycle({ trigger: 'manual_trigger', ctx });
  });

  // ---------- Consolidations / Batch / Split / Per-Parcel Final Verify ----------
  route('GET', '/api/inbound-parcels/consolidations', ctx => {
    requireView(ctx);
    ensureEnabled();
    const pMap = new Map((list('inboundParcels') || []).map(p => [p.id, p]));
    return (list('parcelConsolidations') || []).slice().sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || ''))).map(c => {
      const liveCopy = { ...c };
      const stats = recomputeConsolidationStatus(liveCopy, pMap);
      const parcels = (c.parcelIds || []).map(pid => pMap.get(pid)).filter(Boolean);
      return {
        ...liveCopy,
        parcels,
        totalCount: (c.parcelIds || []).length,
        verifiedCount: stats.verifiedCount,
        shortageCount: stats.shortageCount,
        exceptionCount: stats.exceptionCount,
        invalidatedCount: stats.invalidatedCount,
      };
    });
  });

  route('POST', '/api/inbound-parcels/consolidations', ctx => tx(() => {
    requireWrite(ctx);
    ensureEnabled();
    const b = ctx.body || {};
    const parcelIds = [...new Set((Array.isArray(b.parcelIds) ? b.parcelIds : []).map(x => str(x, 64)).filter(Boolean))];
    if (!parcelIds.length) fail('请选择至少一张需要合并运输的原始运单');
    // Ledger review is optional for the original consolidation form.
    const review = b.ledgerReview;
    if (review !== undefined && (!Array.isArray(review) || review.length !== parcelIds.length || b.parcelIds.length !== parcelIds.length))
      fail('请核对重复运单',409);
    const parcels = parcelIds.map((pid,index) => {
      const p = get('inboundParcels', pid);
      if (!p) fail(`原始包裹不存在（ID: ${pid}）`);
      if (p.status==='已撤回') fail('关联发货已撤回',409);
      if (p.consolidationId) fail(`运单「${p.trackingNo || p.waybillNo || p.id}」已关联其他合并运输单，请先拆分`);
      if (review && (p.archivedAt || p.status==='已完成' ||
        ['id','createdAt','status','totalPieces','trackingNo','waybillNo','plateNo'].some(k=>review[index]?.[k]!==p[k])))
        fail('运单已变更，请重新选择',409);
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
      mode:asText(b.mode,60),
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
    recomputeConsolidationStatus(cons);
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
    deps.checkBatch(cons);
    const added = [];
    for (const pid of parcelIds) {
      if ((cons.parcelIds || []).includes(pid)) continue;
      const p = get('inboundParcels', pid);
      if (!p) fail(`包裹不存在（ID: ${pid}）`);
      if (p.status==='已撤回') fail('关联发货已撤回',409);
      if (p.consolidationId && p.consolidationId !== cons.id) fail(`运单「${p.trackingNo || p.waybillNo || p.id}」已在其他合并单中`);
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
    deps.checkBatch(cons);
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
      recomputeConsolidationStatus(newCons);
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

    if (p.status === '异常') {
      fail('该运单当前处于异常状态，请先解除异常并完成签收后再进行最终核对', 400);
    }

    const pcRaw = Number(b.verifiedPieces);
    if (!Number.isInteger(pcRaw)||pcRaw<0||pcRaw>99999||!String(b.verifiedPieces??'').trim()||(!pcRaw&&!asText(b.note,200))) {
      fail('请核对件数，全部缺件请填写备注',400);
    }
    const verifiedPieces = Math.min(99999, Math.round(pcRaw));
    const receivedBoxIds=verifiedPieces===0&&p.boxes?.length&&!b.receivedBoxIds?[]:b.receivedBoxIds;
    if(receivedBoxIds!==undefined&&(!Array.isArray(receivedBoxIds)||receivedBoxIds.length!==verifiedPieces||
       new Set(receivedBoxIds).size!==verifiedPieces||receivedBoxIds.some(id=>!p.boxes?.some(box=>box.id===id))))fail('请核对实收箱号');
    const expectedPieces = p.totalPieces || 1;
    const steps = Array.isArray(p.routeSteps) ? p.routeSteps : [];

    if(!verifiedPieces){
      if(steps.slice(0,-1).some(st=>st.status!=='confirmed'))fail('请核对站点');
    } else if (b.confirmFinalStep && p.status !== '已完成') {
      const firstPendingIdx = steps.findIndex(st => st.status !== 'confirmed');
      if (firstPendingIdx < steps.length - 1) {
        const prev = steps[firstPendingIdx];
        fail(`尚有前置站点「${prev?.stationName || ''}」（第 ${firstPendingIdx + 1}/${steps.length} 站）未签收，不能跳过中间站点直接完成最终核对`, 400);
      }
      const finalStep = steps[steps.length - 1];
      if (b.stationId && b.stationId !== finalStep.stationId) {
        fail(`当前最终站为「${finalStep.stationName}」，不能用其他站点完成最终核对`, 400);
      }
      confirmStepInternal(ctx, p, {
        stationId: finalStep.stationId,
        stepIndex: steps.length - 1,
        receiver: b.receiver,
        receivedAt: b.receivedAt,
        entryMode: b.entryMode,
        pieces: verifiedPieces,
        note: b.note || `合并运输 ${cons.code} 最终站核对（实核 ${verifiedPieces}/${expectedPieces} 件）`,
        source: 'consolidation_verify',
      });
    } else if (p.status !== '已完成') {
      fail('该运单尚未完成最终站签收，不能标记最终核对通过', 400);
    }

    if (!cons.verifiedMap || typeof cons.verifiedMap !== 'object') cons.verifiedMap = {};
    const isShortage = verifiedPieces < expectedPieces;
    const freshP = get('inboundParcels', parcelId) || p;
    cons.verifiedMap[parcelId] = {
      verified: !isShortage,
      shortage: isShortage,
      invalidated: false,
      expectedPieces,
      verifiedPieces,receivedBoxIds,
      shortageQty: isShortage ? (expectedPieces - verifiedPieces) : 0,
      verifiedBy: ctx.user.name || ctx.user.username || '',
      verifiedAt: nowIso(),
      note: asText(b.note, 200),
    };
    freshP.finalVerified = !isShortage;
    appendLog(freshP, ctx, isShortage ? 'consolidation_shortage' : 'consolidation_verify', {
      consolidationId: cons.id,
      consolidationCode: cons.code,
      expectedPieces,
      verifiedPieces,receivedBoxIds,
      note: isShortage
        ? `合并运输单 ${cons.code} 核对发现缺件（实核 ${verifiedPieces} / 应收 ${expectedPieces} 件，少 ${expectedPieces - verifiedPieces} 件）`
        : `合并运输单 ${cons.code} 最终核对通过（实核 ${verifiedPieces} 件）`,
    });
    put('inboundParcels', freshP);

    recomputeConsolidationStatus(cons);
    if (!Array.isArray(cons.logs)) cons.logs = [];
    cons.logs.push({
      id: uid(),
      action: isShortage ? 'verify_shortage' : 'verify_parcel',
      operator: ctx.user.name || ctx.user.username || '',
      at: nowIso(),
      parcelId,
      note: isShortage
        ? `核对运单 ${freshP.trackingNo || freshP.waybillNo || freshP.id} 缺件（${verifiedPieces}/${expectedPieces} 件）`
        : `核对运单 ${freshP.trackingNo || freshP.waybillNo || freshP.id} 通过（实核 ${verifiedPieces} 件）`,
    });
    put('parcelConsolidations', cons);
    audit(ctx, 'parcelConsolidation', cons.id, `合并运输逐张核对 ${cons.code} · ${freshP.trackingNo || freshP.waybillNo || freshP.id}（${cons.status}）`);
    return { ok: true, verified: !isShortage, shortage: isShortage, consolidation: cons, parcel: enrichParcel(freshP, getConfig()) };
  }));

  // ---------- Supplier Shipments Module (Optional, decoupled from stock/finance) ----------
  const poLineReceivedQty = (po, it) => (it && it.fulfilledQty != null) ? (+it.fulfilledQty || 0) : (po.status === '已入库' && !po.earlyClosed ? (+it.qty || 0) : 0);
  const poSupplierName = po => {
    if (!po) return '';
    if (po.supplierName) return String(po.supplierName);
    if (po.supplierId) {
      const sup = get('suppliers', po.supplierId);
      if (sup && sup.name) return String(sup.name);
    }
    return '';
  };
  const nextShipmentNo = () => {
    const d = today().replace(/-/g, '');
    const prefix = `SFH${d}`;
    const existing = (list('supplierShipments') || []).filter(x => String(x.no || '').startsWith(prefix));
    let maxSeq = 0;
    for (const x of existing) {
      const n = Number(String(x.no).slice(prefix.length));
      if (Number.isFinite(n) && n > maxSeq) maxSeq = n;
    }
    return `${prefix}${String(maxSeq + 1).padStart(3, '0')}`;
  };
  const detectExistingPoTrackingNos = po => {
    const found = new Set();
    const add = v => { for (const tok of splitTrackingTokens(String(v || ''))) found.add(tok); };
    if (po.trackingNo) add(po.trackingNo);
    if (Array.isArray(po.items)) for (const it of po.items) if (it && it.transportNo) add(it.transportNo);
    if (po.batchId) {
      const bt = get('purchaseBatches', po.batchId);
      if (bt && bt.transportNo) add(bt.transportNo);
    }
    const activeNos = new Set();
    for (const ss of (list('supplierShipments') || [])) {
      if (ss.status === '已撤回' || ss.purchaseOrderId !== po.id) continue;
      for (const pk of (ss.packages || [])) { if (pk.trackingNo) activeNos.add(String(pk.trackingNo).toLowerCase()); }
    }
    return [...found].filter(no => !activeNos.has(no.toLowerCase()));
  };
  const computeLivePriorLineReceived = (po, s) => {
    const poItems = Array.isArray(po?.items) ? po.items : [];
    const activeDocs = (list('stockDocs') || []).filter(d => d && d.srcOrderId === po.id && d.dir === 'in' && d.status === '正常');
    const hasPriorIds = Array.isArray(s?.priorStockDocIds);
    const priorIdSet = hasPriorIds ? new Set(s.priorStockDocIds) : null;
    const sAt = String(s?.createdAt || '');
    const sDate = String(s?.shipDate || sAt).slice(0, 10);
    const priorMap = {};
    const liveIds = [];
    for (const d of activeDocs) {
      let isPrior = false;
      if (hasPriorIds) {
        isPrior = priorIdSet.has(d.id);
      } else {
        const dAt = String(d.createdAt || '');
        if (sAt.includes('T') && dAt.includes('T')) isPrior = dAt < sAt;
        else {
          const dDate = String(d.date || dAt).slice(0, 10);
          if (sDate && dDate) isPrior = dDate < sDate;
        }
      }
      if (!isPrior) continue;
      liveIds.push(d.id);
      for (const di of (d.items || [])) {
        if (!di) continue;
        const rawLineQty = di.bundleProductId ? (+di.bundleQty || 0) : (+di.qty || 0);
        if (rawLineQty <= 1e-6) continue;
        const rawIdx = di.sourceLine != null ? di.sourceLine : di.srcLine;
        let k = di.sourceLineId ? poItems.findIndex(l => l.lineId === di.sourceLineId) : (rawIdx != null && rawIdx !== '' ? Number(rawIdx) : -1);
        if (!(Number.isInteger(k) && k >= 0 && k < poItems.length)) {
          k = poItems.findIndex(l => l && l.productId === (di.bundleProductId || di.productId));
        }
        if (k >= 0) priorMap[k] = round4((priorMap[k] || 0) + rawLineQty);
      }
    }
    return { priorLineReceived: priorMap, priorStockDocIds: liveIds };
  };

  const syncPoShipmentPriorSnapshots = poId => {
    const po = get('purchases', poId);
    if (!po) return 0;
    const ships = (list('supplierShipments') || []).filter(x => x && x.purchaseOrderId === poId && x.status !== '已撤回');
    let updated = 0;
    for (const s of ships) {
      const live = computeLivePriorLineReceived(po, s);
      s.priorLineReceived = live.priorLineReceived;
      s.priorLineReceivedSynced = true;
      put('supplierShipments', s);
      updated++;
    }
    return updated;
  };

  const projectShipmentForClient = (s, po) => {
    if (!s || !po || s.status === '已撤回') return s;
    const live = computeLivePriorLineReceived(po, s);
    return { ...s, priorLineReceived: live.priorLineReceived, priorLineReceivedSynced: true };
  };

  const getParcelCompletedAt = p => {
    if (!p || p.status !== '已完成') return '';
    const steps = Array.isArray(p.routeSteps) ? p.routeSteps : [];
    const lastIdx = steps.length - 1;
    const hist = Array.isArray(p.history) ? p.history : [];
    for (let i = hist.length - 1; i >= 0; i--) {
      const h = hist[i];
      if (!h || h.action !== 'confirm_step') continue;
      if (lastIdx >= 0 && h.stepIndex != null && Number(h.stepIndex) !== lastIdx) continue;
      if (String(h.at || '').includes('T')) return String(h.at);
    }
    const lastRec = lastIdx >= 0 ? String(steps[lastIdx]?.receivedAt || '') : '';
    if (lastRec.includes('T')) return lastRec;
    return '';
  };

  const getParcelBucketAtTime = (sm, docMeta) => {
    const parcels = sm.sParcels || [];
    if (!parcels.length) return { bucket: 'inTransit', tsUncertain: false };
    const docTs = String(docMeta?.approvedAt || docMeta?.createdAt || '');
    const docHasIso = docTs.includes('T');
    let doneCount = 0;
    let tsUncertain = false;
    for (const p of parcels) {
      if (p.status === '已完成') {
        const doneAt = getParcelCompletedAt(p);
        if (doneAt && docHasIso) {
          if (doneAt <= docTs) doneCount++;
        } else {
          tsUncertain = true;
        }
      }
    }
    const bucket = doneCount === parcels.length ? 'arrived' : (doneCount > 0 ? 'partialArrived' : 'inTransit');
    return { bucket, tsUncertain };
  };

  const buildPoShipmentMetricsMap = purchasesList => {
    const map = {};
    if (!Array.isArray(purchasesList) || !purchasesList.length) return map;
    const shipsAll = list('supplierShipments') || [];
    if (!shipsAll.length) return map;
    const shipsByPo = new Map();
    for (const s of shipsAll) {
      if (!s || s.status === '已撤回' || !s.purchaseOrderId) continue;
      if (!shipsByPo.has(s.purchaseOrderId)) shipsByPo.set(s.purchaseOrderId, []);
      shipsByPo.get(s.purchaseOrderId).push(s);
    }
    const pMap = new Map((list('inboundParcels') || []).map(p => [p.id, p]));
    const allDocs = list('stockDocs') || [];
    for (const po of purchasesList) {
      if (!po || !shipsByPo.has(po.id)) continue;
      const m = computePoLineShipmentMetrics(po, shipsByPo.get(po.id), pMap, allDocs);
      map[po.id] = {
        isPendingApproval: m.isPendingApproval,
        poClosed: m.poClosed,
        shipCount: m.ships.length,
        receivedQty: round4(m.lineMetrics.reduce((a, l) => a + (l.receivedQty || 0), 0)),
        attributionUncertain: m.lineMetrics.some(l => !!l.attributionUncertain),
        lineMetrics: m.lineMetrics,
      };
    }
    return map;
  };

  const computePoLineShipmentMetrics = (po, allShipments = null, allParcels = null, allStockDocs = null, cfg = null) => {
    const activeShips = (allShipments || list('supplierShipments') || [])
      .filter(x => x && x.purchaseOrderId === po.id && x.status !== '已撤回')
      .slice()
      .sort((a, b) => String(a.createdAt || a.shipDate || '').localeCompare(String(b.createdAt || b.shipDate || '')) || String(a.id || '').localeCompare(String(b.id || '')));
    const pMap = allParcels instanceof Map ? allParcels : new Map((allParcels || list('inboundParcels') || []).map(p => [p.id, p]));
    const poItems = Array.isArray(po.items) ? po.items : [];
    const poClosed = !!(po.earlyClosed || po.status === '已入库');
    const isPendingApproval = po.status === '待审核';

    const activeDocs = (allStockDocs || list('stockDocs') || [])
      .filter(d => d && d.srcOrderId === po.id && d.dir === 'in' && d.status === '正常')
      .slice()
      .sort((a, b) => String(a.approvedAt || a.createdAt || a.date || '').localeCompare(String(b.approvedAt || b.createdAt || b.date || '')) || String(a.id || '').localeCompare(String(b.id || '')));

    const lineReceipts = poItems.map(() => []);
    const runningDocQty = poItems.map(() => 0);
    for (const d of activeDocs) {
      const docMeta = {
        docId: d.id,
        createdAt: String(d.createdAt || ''),
        approvedAt: String(d.approvedAt || ''),
        date: String(d.date || ''),
        supplierShipmentId: d.supplierShipmentId ? String(d.supplierShipmentId) : '',
        shipmentAttribution: (d.shipmentAttribution && Array.isArray(d.shipmentAttribution.lines)) ? d.shipmentAttribution : null,
      };
      const perLine = new Map();
      const addRec = (k, q) => {
        if (!Number.isInteger(k) || k < 0 || k >= poItems.length || q <= 1e-6) return;
        perLine.set(k, round4((perLine.get(k) || 0) + q));
        runningDocQty[k] = round4(runningDocQty[k] + q);
      };
      const legacy = [];
      for (const di of (d.items || [])) {
        if (!di) continue;
        // di.qty is already stored in base unit by server.js unitQty()
        const rawLineQty = di.bundleProductId ? (+di.bundleQty || 0) : (+di.qty || 0);
        if (rawLineQty <= 1e-6) continue;
        const rawIdx = di.sourceLine != null ? di.sourceLine : di.srcLine;
        const k = di.sourceLineId ? poItems.findIndex(l => l.lineId === di.sourceLineId) : (rawIdx != null && rawIdx !== '' ? Number(rawIdx) : -1);
        if (di.bundleProductId) {
          if (Number.isInteger(k) && k >= 0 && poItems[k]?.productId === di.bundleProductId) addRec(k, rawLineQty);
          continue;
        }
        if (Number.isInteger(k) && k >= 0 && poItems[k]?.productId === di.productId) {
          addRec(k, rawLineQty);
        } else {
          legacy.push({ productId: di.productId, qty: rawLineQty });
        }
      }
      for (const li of legacy) {
        let left = li.qty;
        const idxs = poItems.flatMap((l, k) => l.productId === li.productId ? [k] : []);
        for (const [n, k] of idxs.entries()) {
          const cap = Math.max(0, (+poItems[k].qty || 0) - runningDocQty[k]);
          const take = n === idxs.length - 1 ? left : Math.min(left, cap);
          if (take > 1e-6) {
            addRec(k, take);
            left = round4(left - take);
          }
        }
      }
      for (const [k, q] of perLine.entries()) {
        lineReceipts[k].push({ ...docMeta, qty: q });
      }
    }

    const shipMeta = activeShips.map(s => {
      const sParcels = (s.parcelIds || []).map(pid => pMap.get(pid)).filter(Boolean);
      const completedCount = sParcels.filter(p => p.status === '已完成').length;
      const exceptionCount = sParcels.filter(p => p.status === '异常').length;
      const anyInTransit = sParcels.some(p => p.status === '在途' || p.status === '已完成');
      const anyConfirmedParcelStep = sParcels.some(p => p.status === '已完成' || (p.routeSteps || []).some(st => st.status === 'confirmed'));
      const parcelBucket = (sParcels.length > 0 && completedCount === sParcels.length)
        ? 'arrived'
        : (sParcels.length > 0 && completedCount > 0 ? 'partialArrived' : 'inTransit');
      const hasException = exceptionCount > 0;
      let transportStatus = '已发待签';
      if (hasException) transportStatus = '异常';
      else if (parcelBucket === 'arrived') transportStatus = '终点已签收';
      else if (anyInTransit || !sParcels.length) transportStatus = '在途';
      return { s, sParcels, parcelBucket, hasException, anyConfirmedParcelStep, transportStatus };
    });

    const isShipEligibleForDoc = (sr, doc) => {
      if (Array.isArray(sr.s.priorStockDocIds)) {
        return !sr.s.priorStockDocIds.includes(doc.docId);
      }
      const sAt = String(sr.s.createdAt || '');
      const dAt = String(doc.createdAt || '');
      if (sAt.includes('T') && dAt.includes('T')) return sAt <= dAt;
      const sDate = String(sr.s.shipDate || sAt).slice(0, 10);
      const dDate = String(doc.date || dAt).slice(0, 10);
      if (sDate && dDate) return sDate <= dDate;
      return true;
    };

    const allocFifo = (pool, amount) => {
      let rem = round4(amount);
      for (const phase of ['arrived', 'partialArrived', 'inTransit']) {
        if (rem <= 1e-6) break;
        for (const sr of pool) {
          if (sr.parcelBucket !== phase || sr.remainingQty <= 1e-6 || rem <= 1e-6) continue;
          const take = round4(Math.min(sr.remainingQty, rem));
          sr.remainingQty = round4(sr.remainingQty - take);
          sr.receivedQty = round4(sr.receivedQty + take);
          rem = round4(rem - take);
        }
      }
      return rem;
    };

    const lineMetrics = poItems.map((it, idx) => {
      const orderedQty = round4(+it.qty || 0);
      const receivedQty = round4(poLineReceivedQty(po, it));
      const lineClosed = !!(poClosed || it.lineClosed);
      let shippedQty = 0, confirmedShortQty = 0, confirmedCloseShortQty = 0;
      const lineShips = [];
      for (const sm of shipMeta) {
        let rawQty = 0, shortQty = 0, closeShortQty = 0, netQty = 0;
        for (const ln of (sm.s.items || [])) {
          const sameLine = (ln.poLineIndex === idx) || (ln.poLineIndex === undefined && ln.productId && ln.productId === it.productId);
          if (!sameLine) continue;
          const sq = +ln.shippedQty || 0;
          const cs = +ln.confirmedShortQty || 0;
          const ccs = +ln.confirmedCloseShortQty || 0;
          rawQty += sq;
          shortQty += cs;
          closeShortQty += ccs;
          netQty += Math.max(0, sq - cs - ccs);
        }
        if (rawQty <= 1e-6) continue;
        rawQty = round4(rawQty);
        shortQty = round4(shortQty);
        closeShortQty = round4(closeShortQty);
        netQty = round4(netQty);
        shippedQty = round4(shippedQty + rawQty);
        confirmedShortQty = round4(confirmedShortQty + shortQty);
        confirmedCloseShortQty = round4(confirmedCloseShortQty + closeShortQty);
        const enrichedParcels = cfg ? sm.sParcels.map(p => enrichParcel(p, cfg)) : sm.sParcels;
        lineShips.push({
          id: sm.s.id,
          s: sm.s,
          sParcels: sm.sParcels,
          no: sm.s.no || '',
          shipDate: sm.s.shipDate || '',
          isReship: !!sm.s.isReship,
          rawShippedQty: rawQty,
          confirmedShortQty: shortQty,
          confirmedCloseShortQty: closeShortQty,
          netShippedQty: netQty,
          remainingQty: netQty,
          receivedQty: 0,
          confirmedRemainingQty: netQty,
          confirmedReceivedQty: 0,
          attributionUncertain: false,
          parcelBucket: sm.parcelBucket,
          bucket: sm.parcelBucket === 'arrived' ? 'arrived' : 'inTransit',
          hasException: sm.hasException,
          anyConfirmedParcelStep: sm.anyConfirmedParcelStep,
          transportStatus: sm.transportStatus,
          trackingNos: (sm.s.packages || []).map(pk => pk.trackingNo || pk.waybillNo || pk.plateNo).filter(Boolean),
          lastConfirmedStation: enrichedParcels.map(p => p.lastConfirmedStation || ((p.routeSteps || []).filter(st => st.status === 'confirmed').slice(-1)[0]?.stationName || '')).filter(Boolean).join(' / '),
          nextPendingStation: enrichedParcels.map(p => p.nextPendingStation || ((p.routeSteps || []).find(st => st.status !== 'confirmed')?.stationName || '')).filter(Boolean).join(' / '),
        });
      }

      const takeConfirmed = (sr, amt) => {
        if (!sr || sr.remainingQty <= 1e-6 || amt <= 1e-6) return 0;
        const take = round4(Math.min(sr.remainingQty, amt));
        sr.remainingQty = round4(sr.remainingQty - take);
        sr.receivedQty = round4(sr.receivedQty + take);
        sr.confirmedRemainingQty = round4(Math.max(0, sr.confirmedRemainingQty - take));
        sr.confirmedReceivedQty = round4(sr.confirmedReceivedQty + take);
        return take;
      };
      const allocFifoConfirmed = (pool, amount) => {
        let rem = round4(amount);
        for (const phase of ['arrived', 'partialArrived', 'inTransit']) {
          if (rem <= 1e-6) break;
          for (const sr of pool) {
            if (sr.parcelBucket !== phase || sr.remainingQty <= 1e-6 || rem <= 1e-6) continue;
            rem = round4(rem - takeConfirmed(sr, rem));
          }
        }
        return rem;
      };
      const cappedReceipts = [];
      let replayedTotal = 0;
      for (const r of lineReceipts[idx]) {
        if (replayedTotal >= receivedQty - 1e-6) break;
        const useQty = round4(Math.min(r.qty, receivedQty - replayedTotal));
        if (useQty <= 1e-6) continue;
        cappedReceipts.push({ r, useQty });
        replayedTotal = round4(replayedTotal + useQty);
      }

      let directReceivedQty = 0;
      let attributionUncertain = false;
      const ambiguousDocIds = new Set();
      const deferredAmbiguous = [];
      // Pass 1: apply definite/explicit/reconciled receipts FIRST so ambiguous pending receipts never steal explicit shipment capacity
      for (const { r, useQty } of cappedReceipts) {
        const attrLine = r.shipmentAttribution?.lines?.find(x => x && x.lineIndex === idx) || null;
        if (attrLine) {
          let remLeft = useQty;
          for (const a of (attrLine.allocations || [])) {
            if (remLeft <= 1e-6) break;
            const sr = lineShips.find(x => x.id === a.shipmentId);
            if (!sr || sr.remainingQty <= 1e-6) continue;
            remLeft = round4(remLeft - takeConfirmed(sr, Math.min(remLeft, +a.qty || 0)));
          }
          if (attrLine.mode === 'ambiguous') {
            attributionUncertain = true;
            ambiguousDocIds.add(r.docId);
            const candIds = new Set(Array.isArray(attrLine.candidateShipmentIds) ? attrLine.candidateShipmentIds : []);
            for (const x of lineShips) if (candIds.has(x.id)) x.attributionUncertain = true;
            if (remLeft > 1e-6) deferredAmbiguous.push({ r, qty: remLeft, candIds });
          } else if (attrLine.mode === 'explicit' || attrLine.mode === 'reconciled' || (attrLine.directQty || 0) > 1e-6) {
            directReceivedQty = round4(directReceivedQty + remLeft);
          } else if (remLeft > 1e-6) {
            const eligible = lineShips.filter(sr => isShipEligibleForDoc(sr, r));
            directReceivedQty = round4(directReceivedQty + allocFifoConfirmed(eligible, remLeft));
          }
        } else if (r.supplierShipmentId) {
          const target = lineShips.find(x => x.id === r.supplierShipmentId);
          let remLeft = useQty;
          if (target && target.remainingQty > 1e-6) {
            remLeft = round4(remLeft - takeConfirmed(target, remLeft));
          }
          directReceivedQty = round4(directReceivedQty + remLeft);
        } else {
          // Legacy stockDoc without persisted shipmentAttribution: evaluate parcel completion strictly AT doc time!
          const eligible = lineShips.filter(sr => isShipEligibleForDoc(sr, r) && sr.remainingQty > 1e-6);
          const timed = eligible.map(sr => ({ sr, ...getParcelBucketAtTime(sr, r) }));
          const anyTsUncertain = timed.some(t => t.tsUncertain);
          const totalCap = round4(timed.reduce((a, t) => a + t.sr.remainingQty, 0));
          const parcelTrackedCount = timed.filter(t => t.sr.sParcels.length > 0).length;
          if (anyTsUncertain && parcelTrackedCount >= 2 && useQty < totalCap - 1e-6) {
            attributionUncertain = true;
            ambiguousDocIds.add(r.docId);
            for (const t of timed) if (t.sr.sParcels.length > 0) t.sr.attributionUncertain = true;
            deferredAmbiguous.push({ r, qty: useQty, candIds: new Set(eligible.map(x => x.id)) });
          } else {
            let rem = useQty;
            for (const phase of ['arrived', 'partialArrived', 'inTransit']) {
              if (rem <= 1e-6) break;
              const phasePool = timed.filter(t => t.bucket === phase && t.sr.remainingQty > 1e-6).map(t => t.sr);
              if (!phasePool.length) continue;
              const phaseCap = round4(phasePool.reduce((a, x) => a + x.remainingQty, 0));
              if ((phase === 'arrived' || phase === 'partialArrived') && phasePool.length >= 2 && rem < phaseCap - 1e-6) {
                attributionUncertain = true;
                ambiguousDocIds.add(r.docId);
                for (const x of phasePool) x.attributionUncertain = true;
                deferredAmbiguous.push({ r, qty: rem, candIds: new Set(phasePool.map(x => x.id)) });
                rem = 0;
                break;
              }
              for (const sr of phasePool) {
                if (rem <= 1e-6) break;
                rem = round4(rem - takeConfirmed(sr, rem));
              }
            }
            directReceivedQty = round4(directReceivedQty + rem);
          }
        }
      }
      // Pass 2: replay deferred ambiguous receipts against remaining candidate pool capacity ONLY (never mutating confirmedReceivedQty/confirmedRemainingQty)
      for (const def of deferredAmbiguous) {
        const candPool = lineShips.filter(x => (def.candIds.size ? def.candIds.has(x.id) : isShipEligibleForDoc(x, def.r)) && x.remainingQty > 1e-6);
        const remLeft = candPool.length ? allocFifo(candPool, def.qty) : def.qty;
        directReceivedQty = round4(directReceivedQty + remLeft);
      }

      const untrackedGap = round4(Math.max(0, receivedQty - replayedTotal));
      if (untrackedGap > 1e-6) {
        if (!lineShips.length) {
          directReceivedQty = round4(directReceivedQty + untrackedGap);
        } else {
          let cum = replayedTotal;
          for (let si = 0; si < lineShips.length && cum < receivedQty - 1e-6; si++) {
            const rawPrior = lineShips[si].s.priorLineReceived?.[idx];
            const cp = (rawPrior != null && Number.isFinite(Number(rawPrior))) ? Math.max(0, Number(rawPrior)) : 0;
            if (cp > cum + 1e-6) {
              const sliceAmt = round4(Math.min(receivedQty, cp) - cum);
              if (sliceAmt > 1e-6) {
                const eligibleBefore = lineShips.slice(0, si);
                const leftover = eligibleBefore.length ? allocFifo(eligibleBefore, sliceAmt) : sliceAmt;
                directReceivedQty = round4(directReceivedQty + leftover);
                cum = round4(cum + sliceAmt);
              }
            }
          }
          if (cum < receivedQty - 1e-6) {
            const remGap = round4(receivedQty - cum);
            const leftover = allocFifo(lineShips, remGap);
            directReceivedQty = round4(directReceivedQty + leftover);
          }
        }
      }

      const effectiveShippedQty = round4(lineShips.reduce((a, sr) => a + sr.netShippedQty, 0));
      const shipmentReceivedQty = round4(lineShips.reduce((a, sr) => a + sr.receivedQty, 0));
      directReceivedQty = round4(Math.max(0, receivedQty - shipmentReceivedQty));
      const arrivedShippedQty = round4(lineShips.filter(x => x.parcelBucket === 'arrived').reduce((a, x) => a + x.netShippedQty, 0));
      const arrivedRemainingQty = round4(lineShips.filter(x => x.parcelBucket === 'arrived').reduce((a, x) => a + x.remainingQty, 0));
      const inTransitRemainingQty = round4(lineShips.filter(x => x.parcelBucket !== 'arrived').reduce((a, x) => a + x.remainingQty, 0));
      const excRemainingQty = round4(lineShips.filter(x => x.parcelBucket !== 'arrived' && x.hasException).reduce((a, x) => a + x.remainingQty, 0));
      const shippedUnreceivedQty = round4(arrivedRemainingQty + inTransitRemainingQty);
      const coveredQty = round4(directReceivedQty + effectiveShippedQty);
      const unreceivedQty = (isPendingApproval || lineClosed) ? 0 : round4(Math.max(0, orderedQty - receivedQty - confirmedCloseShortQty));
      const effectiveOrderedOpen = unreceivedQty;
      const overShipQty = round4(Math.max(0, coveredQty - Math.max(0, orderedQty - confirmedCloseShortQty)));
      const unshippedQty = (isPendingApproval || lineClosed) ? 0 : round4(Math.max(0, orderedQty - confirmedCloseShortQty - coveredQty));
      const arrivedPendingStockInQty = round4(Math.min(arrivedRemainingQty, unreceivedQty));
      const inTransitShippedQty = round4(Math.min(inTransitRemainingQty, Math.max(0, unreceivedQty - arrivedPendingStockInQty)));
    const shipDiscrepancyQty = x => {
      if (isPendingApproval || x.remainingQty <= 1e-6) return 0;
      if (lineClosed) return x.remainingQty;
      if (x.hasException) return x.remainingQty;
      if (x.attributionUncertain) return 0;
      if (x.parcelBucket === 'arrived') return x.receivedQty > 1e-6 ? x.remainingQty : 0;
      if (x.anyConfirmedParcelStep) return 0;
      return x.receivedQty > 1e-6 ? x.remainingQty : 0;
    };
    const discrepancyQty = isPendingApproval
      ? 0
      : round4(Math.min(shippedUnreceivedQty, lineShips.reduce((a, x) => a + shipDiscrepancyQty(x), 0)));

      const discAttr = discrepancyQty <= 1e-6 ? 'none' : (activeShips.length === 1 ? 'single_shipment' : 'po_level_unattributed');
      const shipRows = lineShips.map(({ s: _s, sParcels: _sp, anyConfirmedParcelStep: _a, ...pub }) => ({
        ...pub,
        discrepancyAttribution: discAttr,
      }));

      return {
        lineIndex: idx,
        orderedQty,
        receivedQty,
        directReceivedQty,
        shipmentReceivedQty,
        shippedQty,
        confirmedShortQty,
        confirmedCloseShortQty,
        effectiveShippedQty,
        arrivedShippedQty,
        arrivedRemainingQty,
        inTransitShippedQty,
        inTransitRemainingQty,
        arrivedPendingStockInQty,
        shippedUnreceivedQty,
        effectiveOrderedOpen,
        overShipQty,
        unshippedQty,
        unreceivedQty,
        discrepancyQty,
        attributionUncertain,
        ambiguousDocIds: [...ambiguousDocIds],
        lineClosed,
        shipRows,
      };
    });

    return { ships: activeShips, isPendingApproval, poClosed, lineMetrics };
  };

  const attachDocShipmentAttribution = (doc) => {
    if (!doc || doc.dir !== 'in' || doc.srcOrderKind !== 'purchase' || !doc.srcOrderId) return;
    if (doc.shipmentAttribution && Array.isArray(doc.shipmentAttribution.lines)) return;
    const po = get('purchases', doc.srcOrderId);
    if (!po) return;
    const ships = (list('supplierShipments') || [])
      .filter(s => s && s.purchaseOrderId === po.id && s.status !== '已撤回')
      .slice()
      .sort((a, b) => String(a.createdAt || a.shipDate || '').localeCompare(String(b.createdAt || b.shipDate || '')) || String(a.id || '').localeCompare(String(b.id || '')));
    if (!ships.length) return;
    const pMap = new Map((list('inboundParcels') || []).map(p => [p.id, p]));
    const priorDocs = (list('stockDocs') || []).filter(d => d && d.id !== doc.id && d.srcOrderId === po.id && d.dir === 'in' && d.status === '正常');
    const priorMetrics = computePoLineShipmentMetrics(po, ships, pMap, priorDocs);
    const poItems = Array.isArray(po.items) ? po.items : [];
    const runningDocQty = priorMetrics.lineMetrics.map(lm => lm.receivedQty || 0);
    const perLine = new Map();
    const addRec = (k, q) => {
      if (!Number.isInteger(k) || k < 0 || k >= poItems.length || q <= 1e-6) return;
      perLine.set(k, round4((perLine.get(k) || 0) + q));
      runningDocQty[k] = round4(runningDocQty[k] + q);
    };
    const legacy = [];
    for (const di of (doc.items || [])) {
      if (!di) continue;
      const rawLineQty = di.bundleProductId ? (+di.bundleQty || 0) : (+di.qty || 0);
      if (rawLineQty <= 1e-6) continue;
      const rawIdx = di.sourceLine != null ? di.sourceLine : di.srcLine;
      const k = di.sourceLineId ? poItems.findIndex(l => l.lineId === di.sourceLineId) : (rawIdx != null && rawIdx !== '' ? Number(rawIdx) : -1);
      if (di.bundleProductId) {
        if (Number.isInteger(k) && k >= 0 && poItems[k]?.productId === di.bundleProductId) addRec(k, rawLineQty);
        continue;
      }
      if (Number.isInteger(k) && k >= 0 && poItems[k]?.productId === di.productId) addRec(k, rawLineQty);
      else legacy.push({ productId: di.productId, qty: rawLineQty });
    }
    for (const li of legacy) {
      let left = li.qty;
      const idxs = poItems.flatMap((l, k) => l.productId === li.productId ? [k] : []);
      for (const [n, k] of idxs.entries()) {
        const cap = Math.max(0, (+poItems[k].qty || 0) - runningDocQty[k]);
        const take = n === idxs.length - 1 ? left : Math.min(left, cap);
        if (take > 1e-6) { addRec(k, take); left = round4(left - take); }
      }
    }
    const shipById = new Map(ships.map(s => [s.id, s]));
    const docTs = String(doc.approvedAt || doc.createdAt || nowIso());
    const docDate = String(doc.date || docTs).slice(0, 10);
    const isEligNow = s => {
      if (Array.isArray(s.priorStockDocIds) && s.priorStockDocIds.includes(doc.id)) return false;
      const sAt = String(s.createdAt || '');
      if (sAt.includes('T') && docTs.includes('T')) return sAt <= docTs;
      const sDate = String(s.shipDate || sAt).slice(0, 10);
      return !(sDate && docDate) || sDate <= docDate;
    };
    const lines = [];
    for (const [lineIdx, lineQty] of perLine.entries()) {
      const lm = priorMetrics.lineMetrics[lineIdx];
      const candidates = (lm?.shipRows || []).filter(sr => {
        const sObj = shipById.get(sr.id);
        return sObj && isEligNow(sObj) && sr.remainingQty > 1e-6;
      });
      if (doc.supplierShipmentId) {
        const target = (lm?.shipRows || []).find(sr => {
          const sObj = shipById.get(sr.id);
          return sObj && isEligNow(sObj) && sr.id === doc.supplierShipmentId;
        });
        const avail = target ? round4(target.confirmedRemainingQty != null ? target.confirmedRemainingQty : target.remainingQty) : 0;
        const take = target && avail > 1e-6 ? round4(Math.min(avail, lineQty)) : 0;
        lines.push({
          lineIndex: lineIdx,
          mode: 'explicit',
          allocations: take > 1e-6 ? [{ shipmentId: target.id, qty: take }] : [],
          directQty: round4(Math.max(0, lineQty - take)),
        });
        continue;
      }
      let rem = lineQty;
      const allocations = [];
      let ambiguous = null;
      for (const phase of ['arrived', 'partialArrived', 'inTransit']) {
        if (rem <= 1e-6) break;
        const phasePool = candidates.filter(sr => sr.parcelBucket === phase && sr.remainingQty > 1e-6);
        if (!phasePool.length) continue;
        const uncertainPhaseShips = (lm?.shipRows || []).filter(sr => {
          const sObj = shipById.get(sr.id);
          return sObj && isEligNow(sObj) && sr.parcelBucket === phase && sr.attributionUncertain;
        });
        const phaseCap = round4(phasePool.reduce((a, x) => a + x.remainingQty, 0));
        if ((phase === 'arrived' || phase === 'partialArrived') && (
          (phasePool.length >= 2 && rem < phaseCap - 1e-6) ||
          (uncertainPhaseShips.length >= 2 && phasePool.length >= 1)
        )) {
          const candSet = new Set([...phasePool.map(x => x.id), ...uncertainPhaseShips.map(x => x.id)]);
          ambiguous = {
            lineIndex: lineIdx,
            mode: 'ambiguous',
            candidateShipmentIds: [...candSet],
            allocations,
            unattributedQty: rem,
            directQty: 0,
          };
          break;
        }
        for (const sr of phasePool) {
          if (rem <= 1e-6) break;
          const take = round4(Math.min(sr.remainingQty, rem));
          if (take > 1e-6) {
            allocations.push({ shipmentId: sr.id, qty: take });
            rem = round4(rem - take);
          }
        }
      }
      lines.push(ambiguous || {
        lineIndex: lineIdx,
        mode: 'confirmed',
        allocations,
        directQty: rem,
      });
    }
    doc.shipmentAttribution = {
      version: 1,
      recordedAt: docTs,
      lines,
    };
  };

  const computePoShipmentSummary = (po, allShipments = null, allParcels = null, allStockDocs = null) => {
    const poItems = Array.isArray(po.items) ? po.items : [];
    const prodMap = new Map((list('products') || []).map(p => [p.id, p]));
    const { ships, isPendingApproval, poClosed, lineMetrics } = computePoLineShipmentMetrics(po, allShipments, allParcels, allStockDocs);
    const lines = poItems.map((it, idx) => {
      const m = lineMetrics[idx];
      const prod = it.productId ? prodMap.get(it.productId) : null;
      const baseUnit = prod?.unit || it.unit || '';
      const orderUnit = it.unit || baseUnit;
      const orderRate = Number(it.rate) > 0 ? Number(it.rate) : 1;
      const orderUqty = it.uqty != null ? round4(+it.uqty || 0) : round4(orderRate > 0 ? m.orderedQty / orderRate : m.orderedQty);
      return {
        lineIndex: idx,
        productId: it.productId || '',
        sku: it.sku || prod?.sku || '',
        name: it.name || prod?.name || '',
        unit: baseUnit,
        orderUnit,
        orderRate,
        orderUqty,
        targetWh: it.wh || po.wh || po.storeId || DEFAULT_WH,
        orderedQty: m.orderedQty,
        shippedQty: m.shippedQty,
        confirmedShortQty: m.confirmedShortQty,
        confirmedCloseShortQty: m.confirmedCloseShortQty,
        effectiveShippedQty: m.effectiveShippedQty,
        arrivedShippedQty: m.arrivedShippedQty,
        inTransitShippedQty: m.inTransitShippedQty,
        arrivedPendingStockInQty: m.arrivedPendingStockInQty,
        shippedUnreceivedQty: m.shippedUnreceivedQty,
        effectiveOrderedOpen: m.effectiveOrderedOpen,
        overShipQty: m.overShipQty,
        unshippedQty: m.unshippedQty,
        receivedQty: m.receivedQty,
        directReceivedQty: m.directReceivedQty,
        shipmentReceivedQty: m.shipmentReceivedQty,
        unreceivedQty: m.unreceivedQty,
        discrepancyQty: m.discrepancyQty,
        attributionUncertain: !!m.attributionUncertain,
      };
    });
    const orderedQty = round4(lines.reduce((a, b) => a + b.orderedQty, 0));
    const shippedQty = round4(lines.reduce((a, b) => a + b.shippedQty, 0));
    const confirmedShortQty = round4(lines.reduce((a, b) => a + b.confirmedShortQty, 0));
    const confirmedCloseShortQty = round4(lines.reduce((a, b) => a + b.confirmedCloseShortQty, 0));
    const effectiveShippedQty = round4(lines.reduce((a, b) => a + b.effectiveShippedQty, 0));
    const arrivedShippedQty = round4(lines.reduce((a, b) => a + b.arrivedShippedQty, 0));
    const inTransitShippedQty = round4(lines.reduce((a, b) => a + b.inTransitShippedQty, 0));
    const arrivedPendingStockInQty = round4(lines.reduce((a, b) => a + b.arrivedPendingStockInQty, 0));
    const shippedUnreceivedQty = round4(lines.reduce((a, b) => a + b.shippedUnreceivedQty, 0));
    const effectiveOrderedOpen = round4(lines.reduce((a, b) => a + b.effectiveOrderedOpen, 0));
    const overShipQty = round4(lines.reduce((a, b) => a + b.overShipQty, 0));
    const unshippedQty = round4(lines.reduce((a, b) => a + b.unshippedQty, 0));
    const receivedQty = round4(lines.reduce((a, b) => a + b.receivedQty, 0));
    const directReceivedQty = round4(lines.reduce((a, b) => a + b.directReceivedQty, 0));
    const shipmentReceivedQty = round4(lines.reduce((a, b) => a + b.shipmentReceivedQty, 0));
    const unreceivedQty = round4(lines.reduce((a, b) => a + b.unreceivedQty, 0));
    const discrepancyQty = round4(lines.reduce((a, b) => a + b.discrepancyQty, 0));
    let shipStatus = '未发货';
    if (isPendingApproval) shipStatus = '待审核';
    else if (poClosed || (orderedQty > 1e-6 && receivedQty >= orderedQty - confirmedCloseShortQty - 1e-6)) {
      shipStatus = (effectiveShippedQty > 1e-6 && effectiveShippedQty >= orderedQty - confirmedCloseShortQty - 1e-6) ? '已发齐' : '已收齐';
    } else if (effectiveShippedQty > 1e-6 && unshippedQty <= 1e-6) shipStatus = '已发齐';
    else if (effectiveShippedQty > 1e-6) shipStatus = '部分发货';
    else if (receivedQty > 1e-6) shipStatus = '部分已收';
    const hasArrivedUnreceived = arrivedPendingStockInQty > 1e-6;
    return {
      purchaseOrderId: po.id,
      poNo: po.no || '',
      poStatus: po.status || '',
      poDate: po.date || '',
      supplierId: po.supplierId || '',
      supplierName: poSupplierName(po),
      targetWh: po.wh || po.storeId || DEFAULT_WH,
      orderedQty,
      shippedQty,
      confirmedShortQty,
      confirmedCloseShortQty,
      effectiveShippedQty,
      arrivedShippedQty,
      inTransitShippedQty,
      arrivedPendingStockInQty,
      shippedUnreceivedQty,
      effectiveOrderedOpen,
      overShipQty,
      unshippedQty,
      receivedQty,
      directReceivedQty,
      shipmentReceivedQty,
      unreceivedQty,
      discrepancyQty,
      attributionUncertain: lines.some(l => !!l.attributionUncertain),
      hasDiscrepancy: discrepancyQty > 1e-6,
      hasArrivedUnreceived,
      shipStatus,
      shipmentCount: ships.length,
      existingPoTrackingNos: detectExistingPoTrackingNos(po),
      lines,
    };
  };

  const enrichShipment = (s, cfg, pMap = null, poMap = null) => {
    const pm = pMap || new Map((list('inboundParcels') || []).map(p => [p.id, p]));
    const om = poMap || new Map((list('purchases') || []).map(o => [o.id, o]));
    const parcels = (s.parcelIds || []).map(pid => pm.get(pid)).filter(Boolean).map(p => enrichParcel(p, cfg));
    const po = s.purchaseOrderId ? om.get(s.purchaseOrderId) : null;
    const anyConfirmedStep = parcels.some(p => (p.routeSteps || []).some(st => st.status === 'confirmed'));
    const hasException = parcels.some(p => p.status === '异常');
    const isStagnant = parcels.some(p => p.isStagnant);
    const allCompleted = parcels.length > 0 && parcels.every(p => p.status === '已完成');
    const anyInTransit = parcels.some(p => p.status === '在途' || p.status === '已完成');
    let transportStatus = '待发运';
    if (s.status === '已撤回') transportStatus = '已撤回';
    else if (hasException) transportStatus = '异常';
    else if (allCompleted) transportStatus = '终点已签收';
    else if (anyInTransit) transportStatus = '在途';
    else if (parcels.length > 0) transportStatus = '已发待签';
    const lastConfirmedStation = parcels.map(p => p.lastConfirmedStation).filter(Boolean).join(' / ');
    const nextPendingStation = parcels.map(p => p.nextPendingStation).filter(Boolean).join(' / ');
    const totalPieces = (s.packages || []).reduce((a, pk) => a + Math.max(1, Math.round(Number(pk.pieces) || 1)), 0);
    const totalShippedQty = round4((s.items || []).reduce((a, it) => a + (+it.shippedQty || 0), 0));
    const totalConfirmedShortQty = round4((s.items || []).reduce((a, it) => a + (+it.confirmedShortQty || 0), 0));
    const totalConfirmedCloseShortQty = round4((s.items || []).reduce((a, it) => a + (+it.confirmedCloseShortQty || 0), 0));
    const poSummary = po ? computePoShipmentSummary(po) : null;
    const poActiveShipmentCount = poSummary ? poSummary.shipmentCount : 0;
    const poDisc = poSummary ? poSummary.discrepancyQty : 0;
    const discrepancyAttribution = poDisc <= 1e-6
      ? 'none'
      : (poActiveShipmentCount === 1 ? 'single_shipment' : 'po_level_unattributed');
    const shipmentDiscrepancyQty = discrepancyAttribution === 'none'
      ? 0
      : (discrepancyAttribution === 'single_shipment' ? poDisc : null);
    return {
      ...s,
      totalPieces,
      totalShippedQty,
      totalConfirmedShortQty,
      totalConfirmedCloseShortQty,
      transportStatus,
      hasException,
      isStagnant,
      anyConfirmedStep,
      lastConfirmedStation,
      nextPendingStation,
      parcels,
      poStatus: po ? po.status : '已删除',
      poActiveShipmentCount,
      poDiscrepancyQty: poDisc,
      poAttributionUncertain: !!(poSummary && poSummary.attributionUncertain),
      poOverShipQty: poSummary ? poSummary.overShipQty : 0,
      discrepancyAttribution,
      shipmentDiscrepancyQty,
      poReceivedQty: poSummary ? poSummary.receivedQty : 0,
      poOrderedQty: poSummary ? poSummary.orderedQty : 0,
      poUnshippedQty: poSummary ? poSummary.unshippedQty : 0,
      poInTransitQty: poSummary ? poSummary.inTransitShippedQty : 0,
      poArrivedPendingQty: poSummary ? poSummary.arrivedPendingStockInQty : 0,
      poShipStatus: poSummary ? poSummary.shipStatus : '',
    };
  };

  route('GET', '/api/supplier-shipments/po-summary', ctx => {
    requireView(ctx);
    ensureSupplierShipmentEnabled();
    const q = ctx.query || {};
    const getQ = k => (q.get ? q.get(k) : q[k]) || '';
    const supplier = String(getQ('supplier')).trim().toLowerCase();
    const kw = String(getQ('q')).trim().toLowerCase();
    const from = String(getQ('from')).trim();
    const to = String(getQ('to')).trim();
    const shipStatus = String(getQ('shipStatus')).trim();
    const allShips = list('supplierShipments') || [];
    const allParcels = list('inboundParcels') || [];
    const pos = (list('purchases') || []).filter(o => !['已作废', '已驳回', '待审核'].includes(o.status));
    const summaries = pos.map(po => computePoShipmentSummary(po, allShips, allParcels)).filter(sm => {
      if (supplier && !String(sm.supplierName || '').toLowerCase().includes(supplier)) return false;
      if (shipStatus && sm.shipStatus !== shipStatus) return false;
      if (from && String(sm.poDate || '').slice(0, 10) < from) return false;
      if (to && String(sm.poDate || '').slice(0, 10) > to) return false;
      if (kw) {
        const hay = [sm.poNo, sm.supplierName, ...(sm.lines || []).map(l => l.sku + ' ' + l.name)].join(' ').toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    }).sort((a, b) => String(b.poDate || '').localeCompare(String(a.poDate || '')) || String(b.poNo || '').localeCompare(String(a.poNo || '')));
    const byPoId = Object.fromEntries(summaries.map(x => [x.purchaseOrderId, x]));
    const urgeLogs = getMeta('supplierUrgeLogs', []);
    return { items: summaries, byPoId, urgeLogs: Array.isArray(urgeLogs) ? urgeLogs.slice(0, 30) : [] };
  });

  route('GET', '/api/supplier-shipments/po-summary/:poId', ctx => {
    requireView(ctx);
    ensureSupplierShipmentEnabled();
    const po = get('purchases', ctx.params.poId);
    if (!po) fail('采购单不存在', 404);
    return computePoShipmentSummary(po);
  });

  const buildDocPoLineMap = (po, doc) => {
    const poItems = Array.isArray(po.items) ? po.items : [];
    const perLine = new Map();
    const running = poItems.map(() => 0);
    const addRec = (k, q) => {
      if (!Number.isInteger(k) || k < 0 || k >= poItems.length || q <= 1e-6) return;
      perLine.set(k, round4((perLine.get(k) || 0) + q));
      running[k] = round4(running[k] + q);
    };
    const legacy = [];
    for (const di of (doc.items || [])) {
      if (!di) continue;
      const rawLineQty = di.bundleProductId ? (+di.bundleQty || 0) : (+di.qty || 0);
      if (rawLineQty <= 1e-6) continue;
      const rawIdx = di.sourceLine != null ? di.sourceLine : di.srcLine;
      const k = di.sourceLineId ? poItems.findIndex(l => l.lineId === di.sourceLineId) : (rawIdx != null && rawIdx !== '' ? Number(rawIdx) : -1);
      if (di.bundleProductId) {
        if (Number.isInteger(k) && k >= 0 && poItems[k]?.productId === di.bundleProductId) addRec(k, rawLineQty);
        continue;
      }
      if (Number.isInteger(k) && k >= 0 && poItems[k]?.productId === di.productId) addRec(k, rawLineQty);
      else legacy.push({ productId: di.productId, qty: rawLineQty });
    }
    for (const li of legacy) {
      let left = li.qty;
      const idxs = poItems.flatMap((l, k) => l.productId === li.productId ? [k] : []);
      for (const [n, k] of idxs.entries()) {
        const cap = Math.max(0, (+poItems[k].qty || 0) - running[k]);
        const take = n === idxs.length - 1 ? left : Math.min(left, cap);
        if (take > 1e-6) { addRec(k, take); left = round4(left - take); }
      }
    }
    return perLine;
  };

  route('GET', '/api/supplier-shipments/po-attribution/:poId', ctx => {
    requireView(ctx);
    ensureSupplierShipmentEnabled();
    const po = get('purchases', ctx.params.poId);
    if (!po) fail('采购单不存在', 404);
    const cfg = getConfig();
    const prodMap = new Map((list('products') || []).map(p => [p.id, p]));
    const pMap = new Map((list('inboundParcels') || []).map(p => [p.id, p]));
    const activeShips = (list('supplierShipments') || [])
      .filter(s => s && s.purchaseOrderId === po.id && s.status !== '已撤回')
      .slice()
      .sort((a, b) => String(a.createdAt || a.shipDate || '').localeCompare(String(b.createdAt || b.shipDate || '')) || String(a.id || '').localeCompare(String(b.id || '')));
    const activeDocs = (list('stockDocs') || [])
      .filter(d => d && d.srcOrderId === po.id && d.dir === 'in' && d.status === '正常')
      .slice()
      .sort((a, b) => String(a.approvedAt || a.createdAt || a.date || '').localeCompare(String(b.approvedAt || b.createdAt || b.date || '')) || String(a.id || '').localeCompare(String(b.id || '')));
    const metrics = computePoLineShipmentMetrics(po, activeShips, pMap, activeDocs);
    const ambDocSet = new Set();
    for (const lm of metrics.lineMetrics) for (const id of (lm.ambiguousDocIds || [])) ambDocSet.add(id);
    const shipments = activeShips.map(s => {
      const sParcels = (s.parcelIds || []).map(pid => pMap.get(pid)).filter(Boolean);
      const completedCount = sParcels.filter(p => p.status === '已完成').length;
      const exceptionCount = sParcels.filter(p => p.status === '异常').length;
      const anyInTransit = sParcels.some(p => p.status === '在途' || p.status === '已完成');
      let transportStatus = '已发待签';
      if (exceptionCount > 0) transportStatus = '异常';
      else if (sParcels.length > 0 && completedCount === sParcels.length) transportStatus = '终点已签收';
      else if (anyInTransit || !sParcels.length) transportStatus = '在途';
      const lines = [];
      for (const lm of metrics.lineMetrics) {
        const sr = (lm.shipRows || []).find(x => x.id === s.id);
        if (!sr) continue;
        const poIt = po.items?.[lm.lineIndex] || {};
        const prod = poIt.productId ? prodMap.get(poIt.productId) : null;
        lines.push({
          poLineIndex: lm.lineIndex,
          productId: poIt.productId || '',
          sku: poIt.sku || prod?.sku || '',
          name: poIt.name || prod?.name || '',
          unit: prod?.unit || poIt.unit || '',
          netShippedQty: sr.netShippedQty,
          receivedQty: sr.receivedQty,
          remainingQty: sr.remainingQty,
          confirmedReceivedQty: sr.confirmedReceivedQty != null ? sr.confirmedReceivedQty : sr.receivedQty,
          confirmedRemainingQty: sr.confirmedRemainingQty != null ? sr.confirmedRemainingQty : sr.remainingQty,
          attributionUncertain: !!sr.attributionUncertain,
        });
      }
      return {
        id: s.id,
        no: s.no || '',
        shipDate: s.shipDate || '',
        isReship: !!s.isReship,
        transportStatus,
        trackingNos: (s.packages || []).map(pk => pk.trackingNo || pk.waybillNo || pk.plateNo).filter(Boolean),
        lines,
        totalShippedQty: round4(lines.reduce((a, l) => a + l.netShippedQty, 0)),
        totalConfirmedReceivedQty: round4(lines.reduce((a, l) => a + l.confirmedReceivedQty, 0)),
        totalConfirmedRemainingQty: round4(lines.reduce((a, l) => a + l.confirmedRemainingQty, 0)),
      };
    });
    const docs = activeDocs.map(d => {
      const perLine = buildDocPoLineMap(po, d);
      const attrLines = Array.isArray(d.shipmentAttribution?.lines) ? d.shipmentAttribution.lines : [];
      const lines = [];
      for (const [lineIdx, qty] of perLine.entries()) {
        const poIt = po.items?.[lineIdx] || {};
        const prod = poIt.productId ? prodMap.get(poIt.productId) : null;
        const al = attrLines.find(x => x && x.lineIndex === lineIdx) || null;
        const isLineAmb = al ? al.mode === 'ambiguous' : (ambDocSet.has(d.id) && (metrics.lineMetrics[lineIdx]?.ambiguousDocIds || []).includes(d.id));
        lines.push({
          lineIndex: lineIdx,
          productId: poIt.productId || '',
          sku: poIt.sku || prod?.sku || '',
          name: poIt.name || prod?.name || '',
          unit: prod?.unit || poIt.unit || '',
          qty,
          mode: al?.mode || (d.supplierShipmentId ? 'explicit' : (isLineAmb ? 'ambiguous' : 'legacy')),
          isAmbiguous: isLineAmb,
          candidateShipmentIds: Array.isArray(al?.candidateShipmentIds) ? al.candidateShipmentIds : [],
          allocations: Array.isArray(al?.allocations) ? al.allocations : [],
          directQty: al?.directQty != null ? round4(+al.directQty || 0) : 0,
        });
      }
      const isDocAmb = ambDocSet.has(d.id) || lines.some(l => l.isAmbiguous);
      return {
        id: d.id,
        no: d.no || '',
        date: d.date || '',
        wh: d.wh || '',
        createdAt: d.createdAt || '',
        approvedAt: d.approvedAt || '',
        supplierShipmentId: d.supplierShipmentId || '',
        reconciledAt: d.shipmentAttribution?.reconciledAt || '',
        reconciledBy: d.shipmentAttribution?.reconciledBy || '',
        reconciledNote: d.shipmentAttribution?.reconciledNote || '',
        isAmbiguous: isDocAmb,
        lines,
      };
    }).sort((a, b) => (b.isAmbiguous ? 1 : 0) - (a.isAmbiguous ? 1 : 0) || String(a.approvedAt || a.createdAt || a.date || '').localeCompare(String(b.approvedAt || b.createdAt || b.date || '')));
    return {
      po: { id: po.id, no: po.no || '', status: po.status || '', date: po.date || '', supplierName: poSupplierName(po) },
      shipments,
      docs,
      hasAmbiguous: docs.some(d => d.isAmbiguous),
    };
  });

  route('POST', '/api/supplier-shipments/reconcile-attribution', ctx => tx(() => {
    requireWrite(ctx);
    ensureSupplierShipmentEnabled();
    const b = ctx.body || {};
    const docId = str(b.docId, 64);
    const doc = get('stockDocs', docId);
    if (!doc) fail('入库单不存在', 404);
    if (doc.dir !== 'in' || doc.srcOrderKind !== 'purchase' || !doc.srcOrderId || doc.status !== '正常') {
      fail('仅支持对正常生效的采购入库单进行发货归属核对', 400);
    }
    if (typeof assertWhAllowed === 'function') assertWhAllowed(ctx, doc.wh, '入库归属核对');
    const po = get('purchases', doc.srcOrderId);
    if (!po) fail('关联采购单不存在', 404);
    const activeShips = (list('supplierShipments') || [])
      .filter(s => s && s.purchaseOrderId === po.id && s.status !== '已撤回')
      .slice()
      .sort((a, b2) => String(a.createdAt || a.shipDate || '').localeCompare(String(b2.createdAt || b2.shipDate || '')) || String(a.id || '').localeCompare(String(b2.id || '')));
    const shipMap = new Map(activeShips.map(s => [s.id, s]));
    const pMap = new Map((list('inboundParcels') || []).map(p => [p.id, p]));
    const otherDocs = (list('stockDocs') || []).filter(d => d && d.id !== doc.id && d.srcOrderId === po.id && d.dir === 'in' && d.status === '正常');
    const otherMetrics = computePoLineShipmentMetrics(po, activeShips, pMap, otherDocs);
    const perLine = buildDocPoLineMap(po, doc);
    if (!perLine.size) fail('该入库单无关联采购商品明细', 400);

    const mode = str(b.mode, 20) || 'split';
    const note = str(b.note, 300);
    const nextLines = [];
    const usedShipIds = new Set();
    let anyDirect = false;

    if (mode === 'shipment') {
      const targetId = str(b.supplierShipmentId, 64);
      const targetShip = shipMap.get(targetId);
      if (!targetShip) fail('请选择有效的供应商发货单', 400);
      for (const [lineIdx, lineQty] of perLine.entries()) {
        const lm = otherMetrics.lineMetrics[lineIdx];
        const sr = (lm?.shipRows || []).find(x => x.id === targetId);
        if (!sr) fail(`发货单「${targetShip.no}」不包含采购单第 ${lineIdx + 1} 行商品，请使用「按批次拆分归属」`, 400);
        const avail = round4(sr.confirmedRemainingQty != null ? sr.confirmedRemainingQty : sr.remainingQty);
        if (lineQty > avail + 1e-6) {
          fail(`入库单第 ${lineIdx + 1} 行数量 ${lineQty} 超过发货单「${targetShip.no}」当前可归属剩余 ${avail}`, 409);
        }
        nextLines.push({ lineIndex: lineIdx, mode: 'reconciled', allocations: [{ shipmentId: targetId, qty: lineQty }], directQty: 0 });
        usedShipIds.add(targetId);
      }
    } else if (mode === 'direct') {
      for (const [lineIdx, lineQty] of perLine.entries()) {
        nextLines.push({ lineIndex: lineIdx, mode: 'reconciled', allocations: [], directQty: lineQty });
      }
      anyDirect = true;
    } else if (mode === 'split') {
      const rawLines = Array.isArray(b.lines) ? b.lines : [];
      if (!rawLines.length) fail('请填写各批次归属数量', 400);
      for (const [lineIdx, lineQty] of perLine.entries()) {
        const rl = rawLines.find(x => Number(x?.lineIndex) === lineIdx);
        if (!rl) fail(`缺少采购单第 ${lineIdx + 1} 行的归属分配`, 400);
        const directQty = round4(Number(rl.directQty) || 0);
        if (directQty < 0) fail('直收数量不能为负数', 400);
        const seenSh = new Set();
        const allocations = [];
        let allocSum = 0;
        const lm = otherMetrics.lineMetrics[lineIdx];
        for (const a of (Array.isArray(rl.allocations) ? rl.allocations : [])) {
          const sid = str(a?.shipmentId, 64);
          const q = round4(Number(a?.qty) || 0);
          if (q <= 1e-6) continue;
          if (q < 0) fail('归属数量不能为负数', 400);
          if (seenSh.has(sid)) fail(`第 ${lineIdx + 1} 行存在重复发货单分配`, 400);
          seenSh.add(sid);
          const sObj = shipMap.get(sid);
          if (!sObj) fail('包含无效或已撤回的供应商发货单', 400);
          const sr = (lm?.shipRows || []).find(x => x.id === sid);
          if (!sr) fail(`发货单「${sObj.no}」不包含采购单第 ${lineIdx + 1} 行商品`, 400);
          const avail = round4(sr.confirmedRemainingQty != null ? sr.confirmedRemainingQty : sr.remainingQty);
          if (q > avail + 1e-6) {
            fail(`第 ${lineIdx + 1} 行归属发货单「${sObj.no}」的数量 ${q} 超过可归属剩余 ${avail}`, 409);
          }
          allocations.push({ shipmentId: sid, qty: q });
          allocSum = round4(allocSum + q);
          usedShipIds.add(sid);
        }
        const total = round4(allocSum + directQty);
        if (Math.abs(total - lineQty) > 1e-4) {
          fail(`第 ${lineIdx + 1} 行分配合计 ${total} 必须等于入库数量 ${lineQty}`, 400);
        }
        if (directQty > 1e-6) anyDirect = true;
        nextLines.push({ lineIndex: lineIdx, mode: 'reconciled', allocations, directQty });
      }
    } else {
      fail('不支持的归属核对方式', 400);
    }

    const prevAttr = doc.shipmentAttribution ? JSON.parse(JSON.stringify(doc.shipmentAttribution)) : null;
    const prevShipId = doc.supplierShipmentId || '';
    const at = nowIso();
    const by = ctx.user.name || ctx.user.username || '';
    doc.attributionHistory = Array.isArray(doc.attributionHistory) ? doc.attributionHistory.slice(-19) : [];
    doc.attributionHistory.push({ at, by, mode, note, prevSupplierShipmentId: prevShipId, prevAttribution: prevAttr });
    doc.shipmentAttribution = {
      version: 1,
      recordedAt: prevAttr?.recordedAt || at,
      reconciledAt: at,
      reconciledBy: by,
      reconciledNote: note,
      lines: nextLines,
    };
    if (!anyDirect && usedShipIds.size === 1) {
      doc.supplierShipmentId = [...usedShipIds][0];
    } else {
      delete doc.supplierShipmentId;
    }
    put('stockDocs', doc);
    audit(ctx, 'supplierShipment', po.id, `核对入库单 ${doc.no} 发货归属（${mode === 'shipment' ? '指定单批' : mode === 'direct' ? '无发货直收' : '按批拆分'}）${note ? '：' + note : ''}`);
    return {
      ok: true,
      doc: { id: doc.id, no: doc.no, supplierShipmentId: doc.supplierShipmentId || '', shipmentAttribution: doc.shipmentAttribution },
      poSummary: computePoShipmentSummary(po),
    };
  }));

  route('GET', '/api/supplier-shipments', ctx => {
    requireView(ctx);
    ensureSupplierShipmentEnabled();
    const cfg = getConfig();
    const q = ctx.query || {};
    const getQ = k => (q.get ? q.get(k) : q[k]) || '';
    const supplier = String(getQ('supplier')).trim().toLowerCase();
    const orderNo = String(getQ('orderNo')).trim().toLowerCase();
    const poId = String(getQ('purchaseOrderId')).trim();
    const transportStatus = String(getQ('transportStatus')).trim();
    const transportMode = String(getQ('transportMode')).trim();
    const from = String(getQ('from')).trim();
    const to = String(getQ('to')).trim();
    const exceptionOnly = String(getQ('exceptionOnly')).trim() === '1';
    const discrepancyOnly = String(getQ('discrepancyOnly')).trim() === '1';
    const includeWithdrawn = String(getQ('includeWithdrawn')).trim() === '1';
    const lastStation = String(getQ('lastStation')).trim().toLowerCase();
    const nextStation = String(getQ('nextStation')).trim().toLowerCase();
    const kw = String(getQ('q')).trim().toLowerCase();

    const pMap = new Map((list('inboundParcels') || []).map(p => [p.id, p]));
    const poMap = new Map((list('purchases') || []).map(o => [o.id, o]));
    const all = (list('supplierShipments') || [])
      .slice()
      .sort((a, b) => String(b.shipDate || '').localeCompare(String(a.shipDate || '')) || String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
      .map(s => enrichShipment(projectShipmentForClient(s, poMap.get(s.purchaseOrderId)), cfg, pMap, poMap));
    const filtered = all.filter(s => {
      if (!includeWithdrawn && s.status === '已撤回') return false;
      if (supplier && !String(s.supplierName || '').toLowerCase().includes(supplier)) return false;
      if (poId && s.purchaseOrderId !== poId) return false;
      if (orderNo && !String(s.purchaseOrderNo || '').toLowerCase().includes(orderNo)) return false;
      if (transportStatus && s.transportStatus !== transportStatus) return false;
      if (transportMode && !(s.packages || []).some(pk => pk.transportModeId === transportMode || pk.transportModeName === transportMode)) return false;
      if (from && String(s.shipDate || '').slice(0, 10) < from) return false;
      if (to && String(s.shipDate || '').slice(0, 10) > to) return false;
      if (exceptionOnly && !s.hasException) return false;
      if (discrepancyOnly && !(s.poDiscrepancyQty > 1e-6)) return false;
      if (lastStation && !String(s.lastConfirmedStation || '').toLowerCase().includes(lastStation)) return false;
      if (nextStation && !String(s.nextPendingStation || '').toLowerCase().includes(nextStation)) return false;
      if (kw) {
        const hay = [
          s.no, s.purchaseOrderNo, s.supplierName, s.remark,
          ...(s.packages || []).map(pk => [pk.trackingNo, pk.waybillNo, pk.plateNo, pk.carrier].join(' ')),
          ...(s.items || []).map(it => [it.sku, it.name].join(' ')),
        ].join(' ').toLowerCase();
        if (!hay.includes(kw)) return false;
      }
      return true;
    });
    const activeAll = all.filter(s => s.status !== '已撤回');
    const discShipments = activeAll.filter(s => s.poDiscrepancyQty > 1e-6);
    const uniqueDiscPoCount = new Set(discShipments.map(s => s.purchaseOrderId)).size;
    return {
      items: filtered,
      kpis: {
        total: activeAll.length,
        inTransit: activeAll.filter(s => s.transportStatus === '在途').length,
        completed: activeAll.filter(s => s.transportStatus === '终点已签收').length,
        exception: activeAll.filter(s => s.hasException).length,
        stagnant: activeAll.filter(s => s.isStagnant).length,
        discrepancy: uniqueDiscPoCount,
        discrepancyShipments: discShipments.length,
      },
    };
  });

  route('POST', '/api/supplier-shipments', ctx => tx(() => {
    requireWrite(ctx);
    ensureSupplierShipmentEnabled();
    const cfg = getConfig();
    const b = ctx.body || {};
    const po = get('purchases', str(b.purchaseOrderId, 64));
    if (!po) fail('请选择有效的关联采购单', 400);
    if (['已作废', '已驳回'].includes(po.status)) fail(`采购单「${po.no}」状态为「${po.status}」，不能登记发货`, 400);
    if (po.status === '待审核') fail(`采购单「${po.no}」尚未审核通过，不能登记发货`, 400);
    const shipDate = asText(b.shipDate, 20) || today();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(shipDate)) fail('发货日期格式不正确（应为 YYYY-MM-DD）', 400);
    const summary = computePoShipmentSummary(po);
    const isReship = b.isReship === true;
    const rawItems = Array.isArray(b.items) ? b.items : [];
    if (!rawItems.length) fail('请至少填写一项发货商品明细', 400);
    const items = [];
    const seenLineIdx = new Set();
    for (const ri of rawItems) {
      const idx = Number(ri.poLineIndex);
      const lineSum = summary.lines.find(l => l.lineIndex === idx);
      if (!lineSum) fail('发货商品行与原采购单不匹配', 400);
      if (seenLineIdx.has(idx)) fail(`采购单第 ${idx + 1} 行重复提交`, 400);
      seenLineIdx.add(idx);
      const rawQty = round4(Number(ri.shippedQty));
      if (!Number.isFinite(rawQty) || rawQty <= 0) fail(`「${lineSum.name}」发货数量必须大于 0`, 400);
      const prod = lineSum.productId ? get('products', lineSum.productId) : null;
      const shipUnit = asText(ri.shipUnit, 20);
      let qty = rawQty;
      let shipRate = 1;
      if (shipUnit && prod && shipUnit !== prod.unit) {
        const aux = (prod.units || []).find(u => u && u.name === shipUnit && Number(u.rate) > 0);
        if (!aux) fail(`「${lineSum.name}」不支持发货单位「${shipUnit}」`, 400);
        shipRate = Number(aux.rate);
        qty = round4(rawQty * shipRate);
      }
      const allowOver = b.allowOverShip === true;
      const overShipReason = asText(b.overShipReason, 200);
      let overShipped = false;
      if (qty > lineSum.unshippedQty + 1e-6) {
        if (!allowOver) {
          fail(`「${lineSum.name}」本次发货 ${qty} 超过可发数量 ${lineSum.unshippedQty}（订购 ${lineSum.orderedQty}，有效已发 ${lineSum.effectiveShippedQty}）`, 409);
        }
        if (!overShipReason) fail('允许超发时必须填写超发说明', 400);
        overShipped = true;
      }
      items.push({
        poLineIndex: idx,
        productId: lineSum.productId,
        sku: lineSum.sku,
        name: lineSum.name,
        unit: lineSum.unit,
        ...(shipUnit && shipRate !== 1 ? { shipUnit, shipRate, shipUqty: rawQty } : {}),
        orderedQty: lineSum.orderedQty,
        shippedQty: qty,
        confirmedShortQty: 0,
        confirmedCloseShortQty: 0,
        ...(overShipped ? { overShipped: true, overShipReason } : {}),
        discrepancyNotes: [],
        note: asText(ri.note, 200),
      });
    }

    let rawPkgs = Array.isArray(b.packages) && b.packages.length ? b.packages : [{
      trackingNo: b.trackingNo,
      waybillNo: b.waybillNo,
      plateNo: b.plateNo,
      driverContact: b.driverContact,
      carrier: b.carrier,
      carrierCode: b.carrierCode,
      transportModeId: b.transportModeId,
      transportModeName: b.transportModeName,
      pieces: b.pieces || 1,
      routeId: b.routeId,
    }];
    if(rawPkgs.length>1)rawPkgs=rawPkgs.filter(pk=>pk.pendingTracking===true||pk.boxes?.length||pk.leg||Number(pk.pieces)>1||
      [pk.trackingNo,pk.carrier,pk.waybillNo,pk.plateNo,pk.driverContact,pk.remark].some(x=>asText(x,120)));
    if(!rawPkgs.length||rawPkgs.length>50)fail('请核对运单');
    const seenPkgNos = new Set();
    const packages = rawPkgs.slice(0, 50).map((pk, idx) => {
      const modeObj = resolveTransportMode(cfg, pk.transportModeId, pk.transportModeName);
      const trackingNo = asText(pk.trackingNo, 120);
      const waybillNo = asText(pk.waybillNo, 120);
      const plateNo = asText(pk.plateNo, 40);
      if (trackingNo) {
        const key = trackingNo.toLowerCase();
        if (seenPkgNos.has(key)) fail(`本发货单内运单号「${trackingNo}」重复`, 409);
        seenPkgNos.add(key);
      }
      const piecesRaw = Number(pk.pieces);
      const pieces = Number.isFinite(piecesRaw) && piecesRaw > 0 ? Math.min(99999, Math.round(piecesRaw)) : 1;
      const carrier = asText(pk.carrier, 80);
      const isNonCourier = !!(modeObj && modeObj.supportsCarrierQuery === false);
      const carrierCode = asText(pk.carrierCode, 20).toUpperCase() || (isNonCourier ? '' : resolveCarrierCode(carrier));
      return {
        pkgId: uid(),
        trackingNo,
        waybillNo,
        plateNo,
        driverContact: asText(pk.driverContact, 80),
        carrier,
        carrierCode,
        transportModeId: modeObj ? modeObj.id : '',
        transportModeName: modeObj ? modeObj.name : '',
        pieces,
        routeId: str(pk.routeId, 64),
        remark: asText(pk.remark, 200),
      };
    });

    const shipmentId = uid();
    const shipmentNo = nextShipmentNo();
    const parcelIds = [];
    const linkedItemSummary = items.map(it => ({
      productId: it.productId, sku: it.sku, name: it.name, unit: it.unit, expectedQty: it.shippedQty,
    }));
    const itemSummaryStr = items.map(it => `${it.name}×${it.shippedQty}${it.unit || ''}`).join('、').slice(0, 280);

    // Auto-link or create inboundParcels when parcel ledger is enabled (never duplicate PO/parcels!)
    if (cfg.enabled) {
      const existingParcels = list('inboundParcels') || [];
      for (const pk of packages) {
        let matched = null;
        if (pk.trackingNo) {
          matched = existingParcels.find(p => p.trackingNo && p.trackingNo.toLowerCase() === pk.trackingNo.toLowerCase()) || null;
          if (matched) {
            if (matched.purchaseOrderId && matched.purchaseOrderId !== po.id) {
              fail(`运单号「${pk.trackingNo}」已关联其他采购单（${matched.purchaseOrderNo || matched.purchaseOrderId}），不能重复使用`, 409);
            }
            if (matched.supplierShipmentId && matched.supplierShipmentId !== shipmentId) {
              fail(`运单号「${pk.trackingNo}」已归属其他发货记录，请勿重复登记`, 409);
            }
            matched.purchaseOrderId = po.id;
            matched.purchaseOrderNo = po.no;
            matched.supplierShipmentId = shipmentId;
            if (!matched.supplierName) matched.supplierName = poSupplierName(po);
            if (!matched.linkedItems || !matched.linkedItems.length) matched.linkedItems = linkedItemSummary;
            if (!matched.itemSummary) matched.itemSummary = itemSummaryStr;
            appendLog(matched, ctx, 'link_shipment', { note: `关联供应商发货单 ${shipmentNo}（采购单 ${po.no}）` });
            put('inboundParcels', matched);
            parcelIds.push(matched.id);
            continue;
          }
        }
        const stationsExist = (list('parcelStations') || []).some(st => st.enabled !== false);
        if (!stationsExist) continue;
        const createdP = createParcelRecord(ctx, {
          trackingNo: pk.trackingNo,
          waybillNo: pk.waybillNo,
          plateNo: pk.plateNo,
          driverContact: pk.driverContact,
          carrier: pk.carrier,
          carrierCode: pk.carrierCode,
          transportModeId: pk.transportModeId,
          transportModeName: pk.transportModeName,
          supplierId: po.supplierId || '',
          supplierName: poSupplierName(po),
          orderNo: po.no,
          purchaseOrderId: po.id,
          purchaseOrderNo: po.no,
          linkedItems: linkedItemSummary,
          itemSummary: itemSummaryStr,
          totalPieces: pk.pieces,
          routeId: pk.routeId || '',
          supplierShipmentId: shipmentId,
          remark: pk.remark || (isReship ? `补发：${shipmentNo}` : `来源发货单：${shipmentNo}`),
        }, 'supplier_shipment');
        parcelIds.push(createdP.id);
      }
    }

    rawPkgs.forEach((pk,i)=>{
      if(!pk.leg&&!pk.boxes?.length)return;
      if(parcelIds.length!==rawPkgs.length)fail('请核对站点');
      const parcel=get('inboundParcels',parcelIds[i]);
      recordBoxes(ctx,parcel,pk.boxes,pk.leg);
      packages[i].pieces=parcel.totalPieces;
      put('inboundParcels',parcel);
      deps.registerLeg(ctx,parcel,-1,pk.leg);
    });
    const priorStockDocIds = (list('stockDocs') || [])
      .filter(d => d && d.srcOrderId === po.id && d.dir === 'in' && d.status === '正常')
      .map(d => d.id);
    const priorLineReceived = {};
    for (const ls of summary.lines) {
      if (ls.receivedQty > 1e-6) priorLineReceived[ls.lineIndex] = ls.receivedQty;
    }

    const rec = {
      id: shipmentId,
      no: shipmentNo,
      purchaseOrderId: po.id,
      purchaseOrderNo: po.no,
      supplierId: po.supplierId || '',
      supplierName: poSupplierName(po),
      shipDate,
      isReship,
      status: '正常',
      items,
      packages,
      parcelIds,
      priorStockDocIds,
      priorLineReceived,
      priorLineReceivedSynced: true,
      remark: asText(b.remark, 300),
      createdAt: nowIso(),
      createdBy: ctx.user.name || ctx.user.username || '',
      updatedAt: nowIso(),
      logs: [{
        id: uid(),
        action: isReship ? 'reship_create' : 'create',
        operator: ctx.user.name || ctx.user.username || '',
        at: nowIso(),
        note: `${isReship ? '补发登记' : '登记供应商发货'} ${shipmentNo}（采购单 ${po.no}，${items.length} 项商品，${packages.length} 个包裹/运单；不直接修改库存与财务）`,
      }],
    };
    put('supplierShipments', rec);
    audit(ctx, 'supplierShipment', rec.id, `${isReship ? '补发' : '登记'}供应商发货 ${rec.no}（采购单 ${po.no}）`);
    return enrichShipment(rec, cfg);
  }));

  route('PUT', '/api/supplier-shipments/:id', ctx => tx(() => {
    requireWrite(ctx);
    ensureSupplierShipmentEnabled();
    const cfg = getConfig();
    const s = get('supplierShipments', ctx.params.id);
    if (!s) fail('供应商发货记录不存在', 404);
    if (s.status === '已撤回') fail('已撤回的发货记录不能修改，请重新登记', 409);
    const po = get('purchases', s.purchaseOrderId);
    if (!po) fail('关联采购单不存在', 404);
    const b = ctx.body || {};
    const linkedParcels = (s.parcelIds || []).map(pid => get('inboundParcels', pid)).filter(Boolean);
    const anyConfirmedStep = linkedParcels.some(p => (p.routeSteps || []).some(st => st.status === 'confirmed'));
    const hasReceived = (po.items || []).some(it => poLineReceivedQty(po, it) > 1e-6);
    const changes = [];

    if (b.shipDate !== undefined) {
      const d = asText(b.shipDate, 20);
      if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) fail('发货日期格式不正确', 400);
      if (d !== s.shipDate) { changes.push(`发货日期：${s.shipDate} → ${d}`); s.shipDate = d; }
    }
    if (b.remark !== undefined) {
      s.remark = asText(b.remark, 300);
      changes.push('更新备注');
    }
    if (b.items !== undefined) {
      if (anyConfirmedStep) fail('关联包裹已有站点签收确认记录，不能修改发货数量（请通过补发或差异处理留痕）', 409);
      const curSum = computePoShipmentSummary(po);
      const otherShips = (list('supplierShipments') || []).filter(x => x.id !== s.id && x.purchaseOrderId === po.id && x.status !== '已撤回');
      const otherSum = computePoShipmentSummary(po, otherShips);
      const nextItems = [];
      for (const ri of (Array.isArray(b.items) ? b.items : [])) {
        const idx = Number(ri.poLineIndex);
        const lineSum = otherSum.lines.find(l => l.lineIndex === idx);
        const curLine = curSum.lines.find(l => l.lineIndex === idx);
        if (!lineSum) fail('发货商品行与原采购单不匹配', 400);
        const qty = round4(Number(ri.shippedQty));
        if (!Number.isFinite(qty) || qty <= 0) fail(`「${lineSum.name}」发货数量必须大于 0`, 400);
        const minShippedForRec = curLine ? curLine.shipmentReceivedQty : lineSum.receivedQty;
        if (hasReceived && qty + otherSum.lines[idx].effectiveShippedQty + 1e-6 < minShippedForRec) {
          fail(`采购单「${lineSum.name}」关联发货已入库 ${minShippedForRec}，修改后发货总数不能低于已入库数量`, 409);
        }
        if (qty > lineSum.unshippedQty + 1e-6) {
          fail(`「${lineSum.name}」发货数量 ${qty} 超过可发数量 ${lineSum.unshippedQty}`, 409);
        }
        const prevItem = (s.items || []).find(x => x.poLineIndex === idx);
        nextItems.push({
          poLineIndex: idx,
          productId: lineSum.productId, sku: lineSum.sku, name: lineSum.name, unit: lineSum.unit,
          orderedQty: lineSum.orderedQty, shippedQty: qty,
          confirmedShortQty: prevItem ? (+prevItem.confirmedShortQty || 0) : 0,
          confirmedCloseShortQty: prevItem ? (+prevItem.confirmedCloseShortQty || 0) : 0,
          discrepancyNotes: prevItem?.discrepancyNotes || [],
          note: asText(ri.note, 200),
        });
      }
      if (!nextItems.length) fail('发货商品明细不能为空', 400);
      s.items = nextItems;
      changes.push('更新发货商品数量');
    }
    if (Array.isArray(b.packages) && b.packages.length) {
      if (anyConfirmedStep) fail('关联包裹已有站点签收确认记录，不能改写发货包裹明细（如需修正运单请在快递签收台账编辑该包裹并保留历史）', 409);
      if(b.packages.length!==s.packages.length)fail('请核对站点');
      const nextPkgs = [],nextIds=[];
      for (let i = 0; i < b.packages.length; i++) {
        const pk = b.packages[i];
        const prevPk = s.packages[i] || null;
        const modeObj = resolveTransportMode(cfg, pk.transportModeId, pk.transportModeName);
        const trackingNo = asText(pk.trackingNo, 120);
        const piecesRaw = Number(pk.pieces);
        const pieces = Number.isFinite(piecesRaw) && piecesRaw > 0 ? Math.min(99999, Math.round(piecesRaw)) : 1;
        const carrier = asText(pk.carrier, 80);
        const isNonCourier = !!(modeObj && modeObj.supportsCarrierQuery === false);
        const carrierCode = asText(pk.carrierCode, 20).toUpperCase() || (isNonCourier ? '' : resolveCarrierCode(carrier));
        const npk = {
          pkgId: (prevPk && prevPk.pkgId) || uid(),
          trackingNo,
          waybillNo: asText(pk.waybillNo, 120),
          plateNo: asText(pk.plateNo, 40),
          driverContact: asText(pk.driverContact, 80),
          carrier,
          carrierCode,
          transportModeId: modeObj ? modeObj.id : '',
          transportModeName: modeObj ? modeObj.name : '',
          pieces,
          routeId: pk.routeId===undefined?prevPk?.routeId||'':str(pk.routeId,64),
          remark: asText(pk.remark, 200),
        };
        nextPkgs.push(npk);
        // Propagate tracking correction to untouched linked parcel with trace reset
        const linkedP = s.parcelIds[i] ? get('inboundParcels', s.parcelIds[i]) : null;
        if(pk.voidRow&&(hasReceived||po.paid||po.paidKeys?.length||linkedP?.logs?.some(l=>l.action==='confirm_step')||
          list('stockDocs').some(d=>d.supplierShipmentId===s.id)||list('landedCostAdjustments').some(a=>a.purchaseId===po.id)))fail('请核对运单',409);
        if(pk.voidRow && !linkedP){
          if(s.parcelIds?.length||!prevPk.pkgId||prevPk.pkgId!==pk.voidRow)fail('请核对运单',409);
          (s.voidPackages??=[]).push({...prevPk,at:nowIso(),by:ctx.user.name});
          changes.push('作废 '+(prevPk.trackingNo||prevPk.pkgId));
          nextPkgs.pop();continue;
        }
        if(pk.boxes?.length&&!pk.voidRow){
          if(!linkedP||pieces!==linkedP.totalPieces)fail('请核对箱规',409);
          supplementBoxes(ctx,linkedP,pk.boxes);
        }
        if(linkedP&&(linkedP.consolidationId||deps.lockedLeg(linkedP)||hasReceived)&&
          (npk.trackingNo!==prevPk.trackingNo||npk.pieces!==prevPk.pieces||npk.waybillNo!==prevPk.waybillNo))fail('请核对站点',409);
        if(pk.voidRow||npk.routeId!==(prevPk.routeId||'')){
          if(!linkedP||linkedP.consolidationId||hasReceived||linkedP.status==='异常'||deps.lockedLeg(linkedP))fail('请核对站点',409);
          if(pk.voidRow){
            if(pk.voidRow!==linkedP.id)fail('请刷新后核对',409);
            deps.registerLeg(ctx,linkedP,-1,null,true);
            linkedP.status='已撤回';
            appendLog(linkedP,ctx,'withdraw',{note:s.no});
            put('inboundParcels',linkedP);
            (s.voidPackages??=[]).push({...prevPk,parcelId:linkedP.id,at:nowIso()});
            nextPkgs.pop();continue;
          }
          (linkedP.routeHistory??=[]).push({steps:linkedP.routeSteps,at:nowIso(),by:ctx.user.name});
          Object.assign(linkedP,buildRouteSteps(npk.routeId),{currentStepIndex:0});
          recomputeParcelStatus(linkedP);
          appendLog(linkedP,ctx,'route',{note:linkedP.routeName});
        }
        if(linkedP?.boxes?.length&&linkedP.boxes.length!==pieces)fail('请核对箱规');
        if(linkedP)nextIds.push(linkedP.id);
        if(pk.leg&&!linkedP)fail('请核对站点');
        if (linkedP) {
          deps.registerLeg(ctx,linkedP,-1,pk.leg);
          const trackChanged = (npk.trackingNo !== (linkedP.trackingNo || '')) || (npk.carrier !== (linkedP.carrier || '')) || (npk.carrierCode !== (linkedP.carrierCode || ''));
          if (npk.trackingNo && npk.trackingNo !== linkedP.trackingNo) {
            const dup = (list('inboundParcels') || []).find(x => x.id !== linkedP.id && x.trackingNo && x.trackingNo.toLowerCase() === npk.trackingNo.toLowerCase());
            if (dup) fail(`运单号「${npk.trackingNo}」已存在，不能重复`, 409);
          }
          if (trackChanged) {
            if (!Array.isArray(linkedP.trackingHistory)) linkedP.trackingHistory = [];
            linkedP.trackingHistory.unshift({
              archivedAt: nowIso(),
              archivedBy: ctx.user.name || ctx.user.username || '',
              reason: `发货单 ${s.no} 修正运单/承运商`,
              trackingNo: linkedP.trackingNo || '',
              carrier: linkedP.carrier || '',
              carrierCode: linkedP.carrierCode || '',
              carrierTrackingProvider: linkedP.carrierTrackingProvider || '',
              carrierTrackingStatus: linkedP.carrierTrackingStatus || '',
              carrierTrackingNote: linkedP.carrierTrackingNote || '',
              carrierTraces: Array.isArray(linkedP.carrierTraces) ? linkedP.carrierTraces.slice() : [],
            });
            linkedP.trackingNo = npk.trackingNo;
            linkedP.carrier = npk.carrier;
            linkedP.carrierCode = npk.carrierCode;
            linkedP.carrierTraces = [];
            linkedP.carrierFailCount = 0;
            linkedP.lastCarrierQueryAt = '';
            linkedP.carrierTrackingUpdatedAt = '';
            linkedP.carrierTrackingProvider = '';
            const it = computeInitialTrackingState(cfg, { isNonCourier, trackingNo: npk.trackingNo, carrier: npk.carrier, carrierCode: npk.carrierCode });
            linkedP.carrierTrackingStatus = it.carrierTrackingStatus;
            linkedP.carrierTrackingNote = '发货单修正运单/承运商，旧轨迹已归档并重置。' + it.carrierTrackingNote;
          }
          linkedP.waybillNo = npk.waybillNo;
          linkedP.plateNo = npk.plateNo;
          linkedP.driverContact = npk.driverContact;
          linkedP.transportModeId = npk.transportModeId;
          linkedP.transportModeName = npk.transportModeName;
          linkedP.totalPieces = npk.pieces;
          appendLog(linkedP, ctx, 'sync_from_shipment', { note: `从发货单 ${s.no} 同步更新包裹信息` });
          put('inboundParcels', linkedP);
        }
      }
      if(!nextPkgs.length)fail('请核对站点');
      s.parcelIds=nextIds;
      s.packages = nextPkgs;
      changes.push('更新运单/包裹信息');
    }
    if (changes.length) {
      s.updatedAt = nowIso();
      if (!Array.isArray(s.logs)) s.logs = [];
      s.logs.push({ id: uid(), action: 'edit', operator: ctx.user.name || ctx.user.username || '', at: nowIso(), note: changes.join('；') });
      put('supplierShipments', s);
      audit(ctx, 'supplierShipment', s.id, `修改供应商发货 ${s.no}：${changes.join('；')}`);
    }
    return enrichShipment(s, cfg);
  }));

  route('POST', '/api/supplier-shipments/:id/withdraw', ctx => tx(() => {
    requireWrite(ctx);
    ensureSupplierShipmentEnabled();
    const s = get('supplierShipments', ctx.params.id);
    if (!s) fail('供应商发货记录不存在', 404);
    if (s.status === '已撤回') fail('该发货记录已撤回', 409);
    const reason = asText(ctx.body?.reason, 200);
    if (!reason) fail('请填写撤回原因', 400);
    const linkedParcels = (s.parcelIds || []).map(pid => get('inboundParcels', pid)).filter(Boolean);
    if (linkedParcels.some(p => (p.routeSteps || []).some(st => st.status === 'confirmed'))) {
      fail('关联包裹已有站点签收确认记录，不能静默撤回（保留历史记录，请通过差异处理或异常登记核实）', 409);
    }
    const po = get('purchases', s.purchaseOrderId);
    if (po) {
      const curShips = (list('supplierShipments') || []).filter(x => x.purchaseOrderId === po.id && x.status !== '已撤回');
      const curMetrics = computePoLineShipmentMetrics(po, curShips);
      for (const it of (s.items || [])) {
        const m = curMetrics.lineMetrics[it.poLineIndex];
        const thisShipRow = m?.shipRows?.find(r => r.id === s.id);
        if (thisShipRow && thisShipRow.receivedQty > 1e-6) {
          const lineName = po.items?.[it.poLineIndex]?.name || get('products', it.productId)?.name || '';
          fail(`采购单「${lineName}」该发货批次已关联入库 ${thisShipRow.receivedQty}，禁止撤回`, 409);
        }
      }
    }
    s.status = '已撤回';
    s.withdrawnAt = nowIso();
    s.withdrawnBy = ctx.user.name || ctx.user.username || '';
    s.withdrawReason = reason;
    s.updatedAt = nowIso();
    if (!Array.isArray(s.logs)) s.logs = [];
    s.logs.push({ id: uid(), action: 'withdraw', operator: s.withdrawnBy, at: s.withdrawnAt, reason, note: `撤回发货记录，原因：${reason}（保留历史，释放采购单未发数量）` });
    put('supplierShipments', s);
    for (const p of linkedParcels) {
      if(p.consolidationId)fail('请核对站点',409);
      for(const r of list('parcelFees').filter(x=>x.parcelId===p.id&&!x.cancelled))deps.registerLeg(ctx,p,r.index,null,true);
      p.status = '已撤回';
      appendLog(p, ctx, 'shipment_withdrawn', { reason, note: `关联发货单 ${s.no} 已撤回（保留历史，不再计入待签收）：${reason}` });
      put('inboundParcels', p);
    }
    audit(ctx, 'supplierShipment', s.id, `撤回供应商发货 ${s.no}：${reason}`);
    return enrichShipment(s, getConfig());
  }));

  route('POST', '/api/supplier-shipments/:id/discrepancy', ctx => tx(() => {
    requireWrite(ctx);
    ensureSupplierShipmentEnabled();
    const s = get('supplierShipments', ctx.params.id);
    if (!s) fail('供应商发货记录不存在', 404);
    if (s.status === '已撤回') fail('已撤回的发货记录不能登记差异', 409);
    const po = get('purchases', s.purchaseOrderId);
    if (!po) fail('关联采购单不存在', 404);
    const b = ctx.body || {};
    const action = b.action === 'confirm_short_close' ? 'confirm_short_close' : b.action === 'confirm_short_reship' ? 'confirm_short_reship' : '';
    if (!action) fail('请选择差异处理方式（确认少发待补发 / 人工确认差异结案）', 400);
    const reason = asText(b.reason, 200);
    if (!reason) fail('请填写差异说明', 400);
    const lineIndex = Number(b.lineIndex);
    const item = (s.items || []).find(it => it.poLineIndex === lineIndex);
    if (!item) fail('未找到对应的发货商品行', 404);
    const shortQty = round4(Number(b.shortQty));
    if (!Number.isFinite(shortQty) || shortQty <= 0) fail('差异数量必须大于 0', 400);
    const poSum = computePoShipmentSummary(po);
    const lSum = poSum.lines.find(l => l.lineIndex === lineIndex);
    const maxAllowShort = lSum ? Math.max(lSum.discrepancyQty, lSum.arrivedPendingStockInQty || 0) : 0;
    if (!lSum || shortQty > maxAllowShort + 1e-6) {
      fail(`差异数量 ${shortQty} 超过当前待处理差异 ${maxAllowShort}`, 409);
    }
    if (!Array.isArray(item.discrepancyNotes)) item.discrepancyNotes = [];
    const entry = {
      id: uid(),
      action,
      shortQty,
      reason,
      operator: ctx.user.name || ctx.user.username || '',
      at: nowIso(),
    };
    item.discrepancyNotes.push(entry);
    // confirm_short_reship re-opens unshipped qty on PO for follow-up reshipment;
    // confirm_short_close closes the shortage out of pending discrepancy & open pipeline;
    // neither modifies physical stock, finance or PO payment!
    if (action === 'confirm_short_reship') {
      item.confirmedShortQty = round4((+item.confirmedShortQty || 0) + shortQty);
    } else if (action === 'confirm_short_close') {
      item.confirmedCloseShortQty = round4((+item.confirmedCloseShortQty || 0) + shortQty);
    }
    s.updatedAt = nowIso();
    if (!Array.isArray(s.logs)) s.logs = [];
    s.logs.push({
      id: uid(),
      action,
      operator: entry.operator,
      at: entry.at,
      lineIndex,
      shortQty,
      reason,
      note: `${action === 'confirm_short_reship' ? '确认少发待补发' : '人工确认差异留痕'}：${item.name} × ${shortQty}${item.unit || ''}，说明：${reason}（不直接变更库存、财务或付款）`,
    });
    put('supplierShipments', s);
    audit(ctx, 'supplierShipment', s.id, `${action === 'confirm_short_reship' ? '确认待补发' : '确认差异'} ${s.no} · ${item.name} ${shortQty}`);
    return enrichShipment(s, getConfig());
  }));

  route('POST', '/api/supplier-shipments/urge', ctx => tx(() => {
    requireWrite(ctx);
    ensureSupplierShipmentEnabled();
    const b = ctx.body || {};
    const po = get('purchases', str(b.purchaseOrderId, 64));
    if (!po) fail('采购单不存在', 404);
    if (po.status === '待审核') fail(`采购单「${po.no}」尚未审核通过，无需催发货`, 400);
    const sm = computePoShipmentSummary(po);
    if (sm.unshippedQty <= 1e-6) fail('该采购单已发齐或已收齐，无需催发货', 400);
    const note = asText(b.note, 200) || '请确认预计发货日期并提供运单号';
    const pendingDesc = sm.lines.filter(l => l.unshippedQty > 1e-6).map(l => `${l.name}(${l.sku || '-'}) 未发 ${l.unshippedQty}${l.unit || ''}`).join('；');
    const text = `【催发货】采购单 ${po.no}（供应商：${sm.supplierName || '-'}）：${pendingDesc}。${note}`;
    const entry = {
      id: uid(),
      purchaseOrderId: po.id,
      poNo: po.no,
      supplierName: sm.supplierName,
      unshippedQty: sm.unshippedQty,
      note,
      text,
      operator: ctx.user.name || ctx.user.username || '',
      at: nowIso(),
    };
    const logs = Array.isArray(getMeta('supplierUrgeLogs', [])) ? getMeta('supplierUrgeLogs', []) : [];
    logs.unshift(entry);
    setMeta('supplierUrgeLogs', logs.slice(0, 200));
    audit(ctx, 'supplierShipment', po.id, `催供应商发货：${po.no}（未发 ${sm.unshippedQty}）`);
    return { ok: true, entry, text };
  }));

  route('POST', '/api/supplier-shipments/sync-po-tracking', ctx => tx(() => {
    requireWrite(ctx);
    ensureSupplierShipmentEnabled();
    const cfg = getConfig();
    const po = get('purchases', str(ctx.body?.purchaseOrderId, 64));
    if (!po) fail('采购单不存在', 404);
    if (po.status === '待审核') fail(`采购单「${po.no}」尚未审核通过，不能同步物流单号`, 400);
    const sm = computePoShipmentSummary(po);
    const nos = sm.existingPoTrackingNos;
    if (!nos.length) return { ok: true, synced: 0, message: '未发现需要同步的采购单已有物流单号' };
    const shipItems = sm.lines.filter(l => l.unshippedQty > 1e-6).map(l => ({
      poLineIndex: l.lineIndex, productId: l.productId, sku: l.sku, name: l.name, unit: l.unit,
      orderedQty: l.orderedQty, shippedQty: l.unshippedQty, confirmedShortQty: 0, discrepancyNotes: [], note: '同步原采购单已有单号',
    }));
    const trackingNos = Array.isArray(ctx.body?.trackingNos) && ctx.body.trackingNos.length
      ? nos.filter(x => ctx.body.trackingNos.includes(x))
      : nos;
    if (!trackingNos.length) fail('请选择要同步的物流单号', 400);
    const shipmentId = uid();
    const shipmentNo = nextShipmentNo();
    const parcels = trackingNos.map(tno => ({
      pkgId: uid(), trackingNo: tno, waybillNo: '', plateNo: '', driverContact: '',
      carrier: '', carrierCode: '', transportModeId: cfg.transportModes[0]?.id || '', transportModeName: cfg.transportModes[0]?.name || '快递',
      pieces: 1, routeId: '', remark: '从采购单已有物流单号确认同步',
    }));
    const parcelIds = [];
    if (cfg.enabled) {
      const existingParcels = list('inboundParcels') || [];
      const hasStation = (list('parcelStations') || []).some(st => st.enabled !== false);
      for (const pk of parcels) {
        let hit = existingParcels.find(p => p.trackingNo && p.trackingNo.toLowerCase() === pk.trackingNo.toLowerCase());
        if (hit) {
          if (hit.status==='已撤回') fail('关联发货已撤回',409);
          if (hit.purchaseOrderId && hit.purchaseOrderId !== po.id) continue;
          hit.purchaseOrderId = po.id;
          hit.purchaseOrderNo = po.no;
          hit.supplierShipmentId = shipmentId;
          put('inboundParcels', hit);
          parcelIds.push(hit.id);
        } else if (hasStation) {
          const cp = createParcelRecord(ctx, {
            trackingNo: pk.trackingNo, transportModeId: pk.transportModeId, transportModeName: pk.transportModeName,
            supplierId: po.supplierId || '', supplierName: poSupplierName(po),
            orderNo: po.no, purchaseOrderId: po.id, purchaseOrderNo: po.no,
            totalPieces: 1, supplierShipmentId: shipmentId, remark: `同步自采购单 ${po.no}`,
          }, 'po_tracking_sync');
          parcelIds.push(cp.id);
        }
      }
    }
    const rec = {
      id: shipmentId, no: shipmentNo, purchaseOrderId: po.id, purchaseOrderNo: po.no,
      supplierId: po.supplierId || '', supplierName: poSupplierName(po),
      shipDate: po.date || today(), isReship: false, status: '正常',
      items: shipItems, packages: parcels, parcelIds,
      remark: '从原采购单已有物流单号确认同步',
      createdAt: nowIso(), createdBy: ctx.user.name || ctx.user.username || '', updatedAt: nowIso(),
      logs: [{ id: uid(), action: 'sync_po', operator: ctx.user.name || ctx.user.username || '', at: nowIso(), note: `确认同步采购单已有单号：${trackingNos.join('、')}` }],
    };
    put('supplierShipments', rec);
    audit(ctx, 'supplierShipment', rec.id, `同步采购单 ${po.no} 已有单号：${trackingNos.join('、')}`);
    return { ok: true, synced: trackingNos.length, shipment: enrichShipment(rec, cfg) };
  }));

  // ---------- Unified Supply Pipeline (PO + Shipment + Receipt, strictly dynamic & non-mutating) ----------
  const computeSupplyPipelineServer = (ctx, { wh = '', productId = '' } = {}) => {
    const canSeeBase = ctx.user.role === 'admin' || ['inv.view', 'inv.in', 'purchase', 'prod.view'].some(p => ctx.perms.has(p));
    if (!canSeeBase) fail('没有权限查看采购在途与补货管道', 403);
    const cfg = getConfig();
    const supplyCfg = getSupplyCfg();
    const canSeeShips = !!(cfg.supplierShipmentEnabled && (ctx.user.role === 'admin' || ['inv.view', 'inv.in', 'purchase'].some(p => ctx.perms.has(p))));
    const whScope = typeof userStoreScope === 'function' ? userStoreScope(ctx) : null;
    const isWhOk = wid => !whScope || whScope.has(wid || DEFAULT_WH);
    const targetWhFilter = String(wh || '').trim();
    if (targetWhFilter && !isWhOk(targetWhFilter)) fail('无权查看该仓库的采购在途数据', 403);

    const products = (list('products') || []).filter(p => !productId || p.id === productId);
    const prodMap = new Map(products.map(p => [p.id, p]));
    const allPos = (list('purchases') || []).filter(po => !['已作废', '已驳回'].includes(po.status));
    const allShips = canSeeShips ? (list('supplierShipments') || []).filter(s => s.status !== '已撤回') : [];
    const pMap = canSeeShips ? new Map((list('inboundParcels') || []).map(p => [p.id, p])) : new Map();

    const shipsByPo = new Map();
    for (const s of allShips) {
      if (!shipsByPo.has(s.purchaseOrderId)) shipsByPo.set(s.purchaseOrderId, []);
      shipsByPo.get(s.purchaseOrderId).push(s);
    }
    for (const arr of shipsByPo.values()) {
      arr.sort((a, b) => String(a.shipDate || '').localeCompare(String(b.shipDate || '')) || String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    }

    const whStockOf = (p, wid) => {
      if (!wid) {
        if (!whScope) return round4(+p.stock || 0);
        let s = 0;
        for (const [k, v] of Object.entries(p.wh || {})) if (whScope.has(k)) s += (+v || 0);
        return round4(s);
      }
      return round4(+(p.wh && p.wh[wid] != null ? p.wh[wid] : (wid === DEFAULT_WH && !Object.keys(p.wh || {}).length ? p.stock : 0)) || 0);
    };

    const byProductId = {};
    const ensureBucket = pid => {
      if (byProductId[pid]) return byProductId[pid];
      const p = prodMap.get(pid);
      const stock = p ? whStockOf(p, targetWhFilter) : 0;
      const safety = p ? round4(+p.safety || 0) : 0;
      byProductId[pid] = {
        productId: pid,
        sku: p?.sku || '',
        name: p?.name || '',
        unit: p?.unit || '',
        stock,
        safety,
        isLowStock: safety > 0 ? stock <= safety : stock <= 0,
        pendingApprovalQty: 0,
        orderedUnshippedQty: 0,
        inTransitQty: 0,
        arrivedPendingStockInQty: 0,
        shippedUnreceivedQty: 0,
        shipStatusUnknownQty: 0,
        cumulativePendingQty: 0,
        overShipQty: 0,
        pendingOrders: [],
        approvedOrders: [],
      };
      return byProductId[pid];
    };

    for (const p of products) ensureBucket(p.id);

    const allStockDocs = list('stockDocs') || [];

    for (const po of allPos) {
      const poShips = shipsByPo.get(po.id) || [];
      const metricsRes = canSeeShips ? computePoLineShipmentMetrics(po, poShips, pMap, allStockDocs, cfg) : null;
      const poClosed = !!(po.earlyClosed || po.status === '已入库');
      const items = Array.isArray(po.items) ? po.items : [];
      const poActiveCount = poShips.length;
      const supName = poSupplierName(po);

      for (let idx = 0; idx < items.length; idx++) {
        const it = items[idx];
        const pid = it?.productId;
        if (!pid || (productId && pid !== productId) || !prodMap.has(pid)) continue;
        const lineWh = it.wh || po.wh || po.storeId || DEFAULT_WH;
        if (!isWhOk(lineWh)) continue;
        if (targetWhFilter && lineWh !== targetWhFilter) continue;

        const orderedBase = round4(+it.qty || 0);
        const receivedBase = round4(poLineReceivedQty(po, it));
        let closedShortBase = 0;
        for (const s of poShips) {
          for (const ln of (s.items || [])) {
            const sameLine = (ln.poLineIndex === idx) || (ln.poLineIndex === undefined && ln.productId && ln.productId === pid);
            if (sameLine) closedShortBase += (+ln.confirmedCloseShortQty || 0);
          }
        }
        closedShortBase = round4(closedShortBase);
        const lineClosed = !!(poClosed || it.lineClosed);
        const lineOpenBase = lineClosed ? 0 : round4(Math.max(0, orderedBase - receivedBase - closedShortBase));
        const prod = prodMap.get(pid);
        const orderUnit = it.unit || prod?.unit || '';
        const orderRate = Number(it.rate) > 0 ? Number(it.rate) : 1;
        const orderUqty = it.uqty != null ? round4(+it.uqty || 0) : round4(orderRate > 0 ? orderedBase / orderRate : orderedBase);
        const b = ensureBucket(pid);

        if (po.status === '待审核') {
          if (lineOpenBase > 1e-6) {
            b.pendingApprovalQty = round4(b.pendingApprovalQty + lineOpenBase);
            b.pendingOrders.push({
              poId: po.id, poNo: po.no || '', poDate: po.date || '', poStatus: po.status,
              supplierId: po.supplierId || '', supplierName: supName, whId: lineWh,
              orderedBase, orderUnit, orderRate, orderUqty, receivedBase, openBase: lineOpenBase,
            });
          }
          continue;
        }

        if (po.status !== '已审核') continue;

        // Calculate shipment breakdown when shipment module is enabled and visible
        if (!canSeeShips) {
          if (lineOpenBase <= 1e-6) continue;
          b.shipStatusUnknownQty = round4(b.shipStatusUnknownQty + lineOpenBase);
          b.cumulativePendingQty = round4(b.cumulativePendingQty + lineOpenBase);
          b.approvedOrders.push({
            poId: po.id, poNo: po.no || '', poDate: po.date || '', poStatus: po.status,
            supplierId: po.supplierId || '', supplierName: supName, whId: lineWh,
            orderedBase, orderUnit, orderRate, orderUqty, receivedBase, openBase: lineOpenBase,
            orderedUnshipped: 0, inTransit: 0, arrivedPendingStockIn: 0, shipStatusUnknown: lineOpenBase,
            overShip: 0, confirmedShortQty: 0, confirmedCloseShortQty: 0,
            poDiscrepancyQty: 0, shipments: [],
          });
          continue;
        }

        const lm = metricsRes.lineMetrics[idx];
        const overShip = lm.overShipQty;
        if (lineOpenBase <= 1e-6 && overShip <= 1e-6) continue;

        const orderedUnshipped = lm.unshippedQty;
        const poBoundInTransit = lm.inTransitShippedQty;
        const poBoundArrived = lm.arrivedPendingStockInQty;
        const lineDisc = lm.discrepancyQty;

        b.orderedUnshippedQty = round4(b.orderedUnshippedQty + orderedUnshipped);
        b.inTransitQty = round4(b.inTransitQty + poBoundInTransit);
        b.arrivedPendingStockInQty = round4(b.arrivedPendingStockInQty + poBoundArrived);
        b.shippedUnreceivedQty = round4(b.shippedUnreceivedQty + poBoundInTransit + poBoundArrived);
        b.cumulativePendingQty = round4(b.cumulativePendingQty + lineOpenBase);
        b.overShipQty = round4(b.overShipQty + overShip);
        b.approvedOrders.push({
          poId: po.id, poNo: po.no || '', poDate: po.date || '', poStatus: po.status,
          supplierId: po.supplierId || '', supplierName: supName, whId: lineWh,
          orderedBase, orderUnit, orderRate, orderUqty, receivedBase,
          directReceivedBase: lm.directReceivedQty, shipmentReceivedBase: lm.shipmentReceivedQty,
          openBase: lineOpenBase,
          orderedUnshipped, inTransit: poBoundInTransit, arrivedPendingStockIn: poBoundArrived, shipStatusUnknown: 0,
          overShip, confirmedShortQty: lm.confirmedShortQty, confirmedCloseShortQty: lm.confirmedCloseShortQty,
          poDiscrepancyQty: lineDisc,
          attributionUncertain: !!lm.attributionUncertain,
          poActiveShipmentCount: poActiveCount,
          shipments: lm.shipRows,
        });
      }
    }

    for (const b of Object.values(byProductId)) {
      const deduct = supplyCfg.replenishIncludePendingApproval
        ? round4(b.cumulativePendingQty + b.pendingApprovalQty)
        : b.cumulativePendingQty;
      const stillShort = b.safety > 0 && (b.stock + deduct) <= b.safety;
      let coverageTag = '';
      if (b.isLowStock && b.cumulativePendingQty <= 1e-6 && b.pendingApprovalQty <= 1e-6) coverageTag = '未采购';
      else if (b.isLowStock && b.cumulativePendingQty <= 1e-6 && b.pendingApprovalQty > 1e-6) coverageTag = '待审';
      else if (stillShort) coverageTag = '补货仍不足';
      else if (b.arrivedPendingStockInQty > 1e-6) coverageTag = '到货待入库';
      else if (b.inTransitQty > 1e-6) coverageTag = '在途';
      else if (b.orderedUnshippedQty > 1e-6) coverageTag = '已订未发';
      else if (b.shipStatusUnknownQty > 1e-6) coverageTag = '已审未收';
      else if (b.pendingApprovalQty > 1e-6) coverageTag = '待审';
      b.coverageTag = coverageTag;
      b.stillShortOfSafety = stillShort;
    }

    return {
      wh: targetWhFilter,
      supplierShipmentEnabled: canSeeShips,
      config: supplyCfg,
      byProductId,
      items: Object.values(byProductId),
    };
  };

  route('GET', '/api/inventory/supply-pipeline', ctx => {
    const q = ctx.query || {};
    const getQ = k => (q.get ? q.get(k) : q[k]) || '';
    return computeSupplyPipelineServer(ctx, {
      wh: String(getQ('wh')).trim(),
      productId: String(getQ('productId')).trim(),
    });
  });

  return { getConfig, normalizeParcelConfig, startAutoPollScheduler, stopAutoPollScheduler, runAutoPollCycle, computePoShipmentSummary, computeSupplyPipelineServer, computePoLineShipmentMetrics, syncPoShipmentPriorSnapshots, projectShipmentForClient, buildPoShipmentMetricsMap, attachDocShipmentAttribution };
}

module.exports = {
  DEFAULT_PARCEL_CONFIG,
  DEFAULT_PURCHASE_SOURCES,
  DEFAULT_TRANSPORT_MODES,
  DEFAULT_DOMESTIC_CARRIERS,
  DEFAULT_INTL_CARRIERS,
  CARRIER_NAME_TO_CODE,
  CARRIER_CODE_TO_KD100,
  CARRIER_TRACKING_STATUSES,
  ALIBABA_HEADER_ALIASES,
  CONFIRM_IMPORT_ALIASES,
  resolveCarrierCode,
  normalizeParcelConfig,
  normalizePurchaseSources,
  normalizeTransportModes,
  normalizeTrackingQueryConfig,
  normalizeHeaderMapping,
  normalizeConfirmImportMapping,
  normalizeEntryMode,
  normalizeLinkedItems,
  splitTrackingTokens,
  parseBatchText,
  parseImportTable,
  parseConfirmImportTable,
  createInboundParcels,
};
