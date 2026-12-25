'use strict';

const crypto = require('crypto');

const SCHEMA_VERSION = 1;
const MAPPING_VERSION = 1;
const METRIC_VERSION = 1;
const MAX_CHUNK_ROWS = 500;
const MAX_CHUNK_BYTES = 2 * 1024 * 1024;
const STAGE_TTL_MS = 24 * 60 * 60 * 1000;

const PERMISSIONS = [
  ['ea.view', '电商订单分析：查看报表与明细', 'reports'],
  ['ea.import', '电商订单分析：导入历史订单', 'reports'],
  ['ea.export', '电商订单分析：导出分析报表', 'reports'],
  ['ea.manage', '电商订单分析：管理店铺授权、处理冲突与撤销批次', 'reports'],
];

const PLATFORMS = ['Shopee', 'TikTok', 'Lazada', '其他'];

// BigSeller Order-SKU-completed 中文列名候选映射
const COLUMN_ALIASES = {
  platform: ['平台', '销售平台', 'Platform'],
  platformShop: ['平台店铺', '店铺名称', 'Shop Name'],
  bigsellerShop: ['BigSeller店铺', 'BS店铺', '店小秘店铺'],
  orderNo: ['订单号', '来源订单号', 'Order ID', 'Order Number'],
  platformOrderNo: ['平台订单号', 'Platform Order ID'],
  orderStatus: ['订单状态', '状态', 'Order Status'],
  currency: ['币种', '货币', 'Currency'],
  shopSku: ['店铺SKU', '店铺 SKU', 'SKU', '商品SKU', 'Seller SKU'],
  platformProductId: ['产品ID', '产品 ID', '商品ID', 'Product ID', 'Item ID'],
  variant: ['规格', '变种', '属性', 'Variation', 'Variant'],
  sourceTitle: ['商品名称', '产品名称', '商品标题', 'Product Name'],
  sourceLineId: ['明细ID', '行ID', 'Order Item ID', 'Item Line ID'],
  category1: ['一级类目', '一级分类', 'Category 1'],
  category2: ['二级类目', '二级分类', 'Category 2'],
  category3: ['三级类目', '三级分类', 'Category 3'],
  qty: ['数量', '购买数量', '商品数量', 'Quantity', 'Qty'],
  unitPrice: ['单价', '成交单价', '商品单价', 'Unit Price'],
  listPrice: ['产品原价', '原价', 'Original Price'],
  productTotal: ['产品总价', '商品总价', '商品小计', 'Product Subtotal', 'Subtotal'],
  orderAmount: ['订单金额', '订单总金额', 'Order Amount', 'Total Amount'],
  buyerFreight: ['买家运费', '运费', 'Shipping Fee'],
  sellerDiscount: ['卖家折扣', '商家折扣', 'Seller Discount'],
  platformDiscount: ['平台折扣', 'Platform Discount'],
  sellerVoucher: ['店铺券', '卖家优惠券', 'Seller Voucher'],
  platformVoucher: ['平台券', '平台优惠券', 'Platform Voucher'],
  orderedAt: ['下单时间', '订单创建时间', 'Order Time', 'Created Time'],
  paidAt: ['支付时间', '付款时间', 'Paid Time'],
  shippedAt: ['发货时间', '出库时间', 'Shipped Time'],
  handoverAt: ['交运时间', '揽收时间', 'Handover Time'],
  completedAt: ['完成时间', '订单完成时间', 'Completed Time'],
  buyerId: ['买家ID', '买家账号ID', 'Buyer ID'],
  buyerName: ['买家名称', '买家账号', 'Buyer Username', 'Buyer Name'],
  paymentType: ['支付方式', '付款方式', 'Payment Method'],
  country: ['国家', '收货国家', 'Country'],
  province: ['省', '省份', '州/省', 'Province', 'State'],
  city: ['城市', '市', 'City'],
  district: ['区', '区县', 'District'],
  parcelNo: ['包裹号', '包裹ID', 'Package ID', 'Parcel No'],
  trackingNo: ['运单号', '物流单号', 'Tracking Number'],
  buyerService: ['买家指定物流', '买家选择物流', 'Shipping Option'],
  logisticsSetting: ['物流设置', '物流渠道', 'Logistics Channel'],
  pickupMode: ['揽货方式', '发货方式', 'Pickup Mode'],
  sourceUpdatedAt: ['更新时间', '状态更新时间', 'Updated Time'],
};

function sha256(val) {
  return crypto.createHash('sha256').update(typeof val === 'string' ? val : JSON.stringify(val)).digest('hex');
}

function normText(v, max = 200) {
  if (v == null) return '';
  return String(v).trim().replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '').slice(0, max);
}

function normPlatform(raw) {
  const s = normText(raw, 40).toLowerCase();
  if (!s) return '';
  if (s.includes('shopee')) return 'Shopee';
  if (s.includes('tiktok')) return 'TikTok';
  if (s.includes('lazada')) return 'Lazada';
  return normText(raw, 40);
}

function normCurrency(raw) {
  const s = normText(raw, 16).toUpperCase();
  if (!s) return '';
  if (s === 'PHP' || s === '₱' || s === 'PESO' || s === '菲律宾比索') return 'PHP';
  return s;
}

function normStatus(raw) {
  const s = normText(raw, 40);
  const lo = s.toLowerCase();
  if (!s) return 'unknown';
  if (/已取消|cancel|关闭|无效|退货退款|已退款|refunded|returned/.test(lo)) return 'cancelled';
  if (/已完成|completed|交易成功|已签收|delivered/.test(lo)) return 'completed';
  if (/已发货|待收货|shipped|in_transit|运输中|to_confirm_receive/.test(lo)) return 'shipped';
  if (/待发货|已付款|to_ship|ready_to_ship|processed/.test(lo)) return 'to_ship';
  if (/待付款|unpaid/.test(lo)) return 'unpaid';
  return 'other';
}

const STATUS_RANK = { unknown: 0, unpaid: 1, to_ship: 2, shipped: 3, completed: 4, cancelled: 5, other: 1 };

function normPayment(raw) {
  const s = normText(raw, 40).toLowerCase();
  if (!s) return 'unknown';
  if (/cod|货到付款|cash\s*on\s*delivery/.test(s)) return 'COD';
  if (/prepaid|预付|在线|online|card|wallet|gcash|maya|shopeepay|bank|已付/.test(s)) return 'Prepaid';
  return 'other';
}

function parseMoneyCents(v) {
  if (v === '' || v == null) return null;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return NaN;
    return Math.round(v * 100);
  }
  const s = String(v).trim().replace(/[₱¥$,\s]/g, '');
  if (!s) return null;
  if (!/^-?\d+(?:\.\d+)?$/.test(s)) return NaN;
  const n = Number(s);
  if (!Number.isFinite(n)) return NaN;
  return Math.round(n * 100);
}

function parseQtyScaled(v) {
  if (v === '' || v == null) return null;
  const s = String(v).trim().replace(/,/g, '');
  if (!s) return null;
  if (!/^-?\d+(?:\.\d+)?$/.test(s)) return NaN;
  const n = Number(s);
  if (!Number.isFinite(n)) return NaN;
  return Math.round(n * 10000);
}

function parseRawDecimal(v) {
  if (v === '' || v == null) return null;
  const s = String(v).trim().replace(/[₱¥$,\s]/g, '');
  if (!s || !/^-?\d+(?:\.\d+)?$/.test(s)) return null;
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

// Parse date/time string or Excel serial number into UTC epoch ms & PH business day (YYYY-MM-DD in Asia/Manila UTC+8)
function parseDateTime(raw, sourceZone = 'Asia/Manila') {
  if (raw === '' || raw == null) return { ms: null, dayPh: '', precision: 'none' };
  const tzOffsetMs = sourceZone === 'UTC' ? 0 : 8 * 3600 * 1000; // Asia/Manila & Asia/Shanghai are both UTC+8 (no DST)
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 20000 && raw < 80000) {
    // Excel serial date (1900 date system)
    const utcMs = Math.round((raw - 25569) * 86400 * 1000) - tzOffsetMs;
    const ph = new Date(utcMs + 8 * 3600 * 1000);
    return { ms: utcMs, dayPh: ph.toISOString().slice(0, 10), precision: 'minute' };
  }
  const s = String(raw).trim();
  if (!s) return { ms: null, dayPh: '', precision: 'none' };
  // ISO with explicit timezone
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const ms = Date.parse(s);
    if (!Number.isFinite(ms)) return { ms: null, dayPh: '', precision: 'invalid' };
    const ph = new Date(ms + 8 * 3600 * 1000);
    return { ms, dayPh: ph.toISOString().slice(0, 10), precision: 'second' };
  }
  const m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/);
  if (!m) return { ms: null, dayPh: '', precision: 'invalid' };
  const [, Y, M, D, h, mi, sec] = m;
  const y = +Y, mo = +M, d = +D, hh = h != null ? +h : 0, mm = mi != null ? +mi : 0, ss = sec != null ? +sec : 0;
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || hh > 23 || mm > 59 || ss > 59) return { ms: null, dayPh: '', precision: 'invalid' };
  const localAsUtc = Date.UTC(y, mo - 1, d, hh, mm, ss);
  const utcMs = localAsUtc - tzOffsetMs;
  const ph = new Date(utcMs + 8 * 3600 * 1000);
  const precision = sec != null ? 'second' : mi != null ? 'minute' : 'day';
  return { ms: utcMs, dayPh: ph.toISOString().slice(0, 10), precision };
}

function addDays(dayStr, delta) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + delta));
  return dt.toISOString().slice(0, 10);
}

function mondayOf(dayStr) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = (dt.getUTCDay() + 6) % 7; // Monday=0 .. Sunday=6
  dt.setUTCDate(dt.getUTCDate() - dow);
  return dt.toISOString().slice(0, 10);
}

function daysBetweenInclusive(a, b) {
  if (!a || !b || b < a) return 0;
  const msA = Date.parse(a + 'T00:00:00Z'), msB = Date.parse(b + 'T00:00:00Z');
  return Math.floor((msB - msA) / 86400000) + 1;
}

// Inclusive linear interpolation percentile (matches section 12.2 & 15.1)
function percentile(sortedNums, p) {
  if (!sortedNums.length) return null;
  if (sortedNums.length === 1) return sortedNums[0];
  const idx = (sortedNums.length - 1) * p;
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  if (lo === hi) return sortedNums[lo];
  return sortedNums[lo] + (sortedNums[hi] - sortedNums[lo]) * (idx - lo);
}

function round2(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function round1(n) { return Math.round((Number(n) || 0) * 10) / 10; }

function maskOrderNo(no) {
  const s = String(no || '');
  if (s.length <= 6) return s;
  return '…' + s.slice(-6);
}

function safeExcelText(v) {
  const s = String(v == null ? '' : v);
  if (!s) return '';
  return /^[=+\-@\t\r]/.test(s) ? "'" + s : s;
}

function create(d) {
  const { db, route, tx, fail, uid, str, audit, getMeta, setMeta } = d;

  // ---------- 1. Schema & Migrations ----------
  db.exec(`
    CREATE TABLE IF NOT EXISTS ea_settings (
      id TEXT PRIMARY KEY,
      schema_version INTEGER NOT NULL DEFAULT 1,
      mapping_version INTEGER NOT NULL DEFAULT 1,
      metric_version INTEGER NOT NULL DEFAULT 1,
      data_revision INTEGER NOT NULL DEFAULT 1,
      default_zone TEXT NOT NULL DEFAULT 'Asia/Manila',
      buyer_key_version INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS ea_shops (
      id TEXT PRIMARY KEY,
      platform TEXT NOT NULL,
      external_shop_key TEXT NOT NULL,
      display_name TEXT NOT NULL,
      source_aliases TEXT NOT NULL DEFAULT '[]',
      erp_shop_id TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(platform, external_shop_key)
    );
    CREATE TABLE IF NOT EXISTS ea_shop_access (
      role_id TEXT NOT NULL,
      shop_id TEXT NOT NULL,
      PRIMARY KEY (role_id, shop_id)
    );
    CREATE TABLE IF NOT EXISTS ea_batches (
      id TEXT PRIMARY KEY,
      request_key TEXT UNIQUE NOT NULL,
      source TEXT NOT NULL DEFAULT 'bigseller_order_sku',
      operator_id TEXT NOT NULL,
      operator_name TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'uploading',
      base_revision INTEGER NOT NULL DEFAULT 1,
      mapping_version INTEGER NOT NULL DEFAULT 1,
      metric_version INTEGER NOT NULL DEFAULT 1,
      preview_digest TEXT NOT NULL DEFAULT '',
      counts_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      committed_at TEXT NOT NULL DEFAULT '',
      revoked_at TEXT NOT NULL DEFAULT '',
      revoked_by TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS ea_files (
      id TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL,
      file_hash TEXT NOT NULL,
      file_label TEXT NOT NULL,
      sheet TEXT NOT NULL DEFAULT '',
      header_row INTEGER NOT NULL DEFAULT 1,
      column_map_json TEXT NOT NULL DEFAULT '{}',
      platform_override TEXT NOT NULL DEFAULT '',
      shop_override TEXT NOT NULL DEFAULT '',
      source_zone TEXT NOT NULL DEFAULT 'Asia/Manila',
      exported_at TEXT NOT NULL DEFAULT '',
      coverage_from TEXT NOT NULL DEFAULT '',
      coverage_to TEXT NOT NULL DEFAULT '',
      status_filter TEXT NOT NULL DEFAULT '',
      coverage_note_json TEXT NOT NULL DEFAULT '{}',
      row_count INTEGER NOT NULL DEFAULT 0,
      UNIQUE(batch_id, file_hash, sheet)
    );
    CREATE TABLE IF NOT EXISTS ea_chunks (
      batch_id TEXT NOT NULL,
      file_id TEXT NOT NULL,
      chunk_no INTEGER NOT NULL,
      row_start INTEGER NOT NULL,
      row_end INTEGER NOT NULL,
      chunk_digest TEXT NOT NULL,
      received_at TEXT NOT NULL,
      PRIMARY KEY (file_id, chunk_no)
    );
    CREATE TABLE IF NOT EXISTS ea_stage (
      id TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL,
      file_id TEXT NOT NULL,
      chunk_no INTEGER NOT NULL,
      source_row INTEGER NOT NULL,
      row_digest TEXT NOT NULL,
      order_key TEXT NOT NULL DEFAULT '',
      clean_fields_json TEXT NOT NULL,
      issue_codes_json TEXT NOT NULL DEFAULT '[]',
      resolution TEXT NOT NULL DEFAULT '',
      UNIQUE(file_id, source_row)
    );
    CREATE TABLE IF NOT EXISTS ea_resolutions (
      batch_id TEXT NOT NULL,
      order_key TEXT NOT NULL,
      decision TEXT NOT NULL,
      decided_by TEXT NOT NULL,
      decided_at TEXT NOT NULL,
      PRIMARY KEY (batch_id, order_key)
    );
    CREATE TABLE IF NOT EXISTS ea_orders (
      id TEXT PRIMARY KEY,
      shop_id TEXT NOT NULL,
      external_order_id TEXT NOT NULL,
      current_version_id TEXT NOT NULL DEFAULT '',
      revision INTEGER NOT NULL DEFAULT 1,
      UNIQUE(shop_id, external_order_id)
    );
    CREATE TABLE IF NOT EXISTS ea_order_versions (
      id TEXT PRIMARY KEY,
      order_id TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      source_status TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'unknown',
      currency TEXT NOT NULL DEFAULT 'PHP',
      ordered_at INTEGER,
      order_day_ph TEXT NOT NULL DEFAULT '',
      paid_at INTEGER,
      shipped_at INTEGER,
      handover_at INTEGER,
      completed_at INTEGER,
      signed_at INTEGER,
      time_source_json TEXT NOT NULL DEFAULT '{}',
      buyer_token TEXT NOT NULL DEFAULT '',
      buyer_scope TEXT NOT NULL DEFAULT '',
      buyer_key_version INTEGER NOT NULL DEFAULT 1,
      payment_type TEXT NOT NULL DEFAULT 'unknown',
      payment_raw TEXT NOT NULL DEFAULT '',
      country TEXT NOT NULL DEFAULT '',
      province TEXT NOT NULL DEFAULT '',
      city TEXT NOT NULL DEFAULT '',
      district TEXT NOT NULL DEFAULT '',
      goods_cents INTEGER NOT NULL DEFAULT 0,
      order_cents INTEGER,
      freight_cents INTEGER,
      seller_discount_cents INTEGER,
      platform_discount_cents INTEGER,
      seller_voucher_cents INTEGER,
      platform_voucher_cents INTEGER,
      quality_flags_json TEXT NOT NULL DEFAULT '[]',
      UNIQUE(order_id, content_hash)
    );
    CREATE TABLE IF NOT EXISTS ea_lines (
      id TEXT PRIMARY KEY,
      version_id TEXT NOT NULL,
      source_line_id TEXT NOT NULL DEFAULT '',
      line_fingerprint TEXT NOT NULL,
      occurrence_no INTEGER NOT NULL DEFAULT 1,
      shop_sku TEXT NOT NULL DEFAULT '',
      platform_product_id TEXT NOT NULL DEFAULT '',
      variant TEXT NOT NULL DEFAULT '',
      source_title TEXT NOT NULL DEFAULT '',
      category_1 TEXT NOT NULL DEFAULT '',
      category_2 TEXT NOT NULL DEFAULT '',
      category_3 TEXT NOT NULL DEFAULT '',
      qty_scaled INTEGER NOT NULL DEFAULT 0,
      unit_price_raw TEXT NOT NULL DEFAULT '',
      list_price_raw TEXT NOT NULL DEFAULT '',
      subtotal_cents INTEGER NOT NULL DEFAULT 0,
      parcel_key TEXT NOT NULL DEFAULT '',
      erp_product_id TEXT NOT NULL DEFAULT '',
      UNIQUE(version_id, line_fingerprint, occurrence_no)
    );
    CREATE TABLE IF NOT EXISTS ea_parcels (
      id TEXT PRIMARY KEY,
      version_id TEXT NOT NULL,
      parcel_key TEXT NOT NULL,
      tracking_token TEXT NOT NULL DEFAULT '',
      buyer_service TEXT NOT NULL DEFAULT '',
      logistics_setting TEXT NOT NULL DEFAULT '',
      pickup_mode TEXT NOT NULL DEFAULT '',
      actual_carrier TEXT NOT NULL DEFAULT '',
      shipped_at INTEGER,
      handover_at INTEGER,
      completed_at INTEGER,
      signed_at INTEGER,
      event_source TEXT NOT NULL DEFAULT '',
      UNIQUE(version_id, parcel_key)
    );
    CREATE TABLE IF NOT EXISTS ea_sources (
      id TEXT PRIMARY KEY,
      batch_id TEXT NOT NULL,
      file_id TEXT NOT NULL,
      order_id TEXT NOT NULL,
      version_id TEXT NOT NULL,
      source_rows_json TEXT NOT NULL DEFAULT '[]',
      source_updated_at INTEGER,
      accepted_seq INTEGER NOT NULL DEFAULT 0,
      decision TEXT NOT NULL DEFAULT 'accepted',
      decided_by TEXT NOT NULL DEFAULT '',
      decided_at TEXT NOT NULL DEFAULT ''
    );
    CREATE TABLE IF NOT EXISTS ea_dictionary (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      platform TEXT NOT NULL DEFAULT '',
      raw_label TEXT NOT NULL,
      normalized_label TEXT NOT NULL,
      version INTEGER NOT NULL DEFAULT 1,
      confirmed_by TEXT NOT NULL DEFAULT '',
      confirmed_at TEXT NOT NULL DEFAULT '',
      UNIQUE(kind, platform, raw_label, version)
    );
    CREATE INDEX IF NOT EXISTS idx_ea_stage_batch ON ea_stage(batch_id, order_key);
    CREATE INDEX IF NOT EXISTS idx_ea_orders_ver ON ea_orders(current_version_id);
    CREATE INDEX IF NOT EXISTS idx_ea_orders_shop ON ea_orders(shop_id, external_order_id);
    CREATE INDEX IF NOT EXISTS idx_ea_orders_shop_ver ON ea_orders(shop_id, current_version_id);
    CREATE INDEX IF NOT EXISTS idx_ea_ver_day ON ea_order_versions(order_day_ph, status, currency);
    CREATE INDEX IF NOT EXISTS idx_ea_ver_filter ON ea_order_versions(currency, status, order_day_ph);
    CREATE INDEX IF NOT EXISTS idx_ea_ver_buyer ON ea_order_versions(buyer_token, order_day_ph);
    CREATE INDEX IF NOT EXISTS idx_ea_lines_ver ON ea_lines(version_id, shop_sku);
    CREATE INDEX IF NOT EXISTS idx_ea_lines_sku ON ea_lines(shop_sku, version_id);
    CREATE INDEX IF NOT EXISTS idx_ea_lines_cat ON ea_lines(version_id, category_1, category_2);
    CREATE INDEX IF NOT EXISTS idx_ea_parcels_ver ON ea_parcels(version_id);
    CREATE INDEX IF NOT EXISTS idx_ea_sources_batch ON ea_sources(batch_id, order_id);
    CREATE INDEX IF NOT EXISTS idx_ea_sources_order ON ea_sources(order_id, accepted_seq);
    CREATE INDEX IF NOT EXISTS idx_ea_dict_kind ON ea_dictionary(kind, version, platform);
  `);

  // Bounded LRU caches keyed by data_revision + metric_version + mapping_version + filter signature
  let cachedRevKey = '';
  const dataCache = new Map();
  const reportCache = new Map();
  const MAX_DATA_CACHE = 4;
  const MAX_REPORT_CACHE = 32;
  function clearAnalyticsCaches() {
    dataCache.clear();
    reportCache.clear();
  }
  function syncCacheRevision(settings) {
    const revKey = `${settings.data_revision}|${settings.metric_version}|${settings.mapping_version}`;
    if (revKey !== cachedRevKey) {
      clearAnalyticsCaches();
      cachedRevKey = revKey;
    }
    return revKey;
  }
  function lruSet(map, key, value, max) {
    if (map.has(key)) map.delete(key);
    map.set(key, value);
    if (map.size > max) {
      const oldest = map.keys().next().value;
      if (oldest !== undefined) map.delete(oldest);
    }
  }
  function lruGet(map, key) {
    if (!map.has(key)) return undefined;
    const v = map.get(key);
    map.delete(key);
    map.set(key, v);
    return v;
  }

  function ensureSettings() {
    let row = db.prepare("SELECT * FROM ea_settings WHERE id = 'default'").get();
    if (!row) {
      const now = new Date().toISOString();
      db.prepare('INSERT INTO ea_settings (id, schema_version, mapping_version, metric_version, data_revision, default_zone, buyer_key_version, updated_at) VALUES (?, ?, ?, ?, 1, ?, 1, ?)')
        .run('default', SCHEMA_VERSION, MAPPING_VERSION, METRIC_VERSION, 'Asia/Manila', now);
      row = db.prepare("SELECT * FROM ea_settings WHERE id = 'default'").get();
    }
    let secret = getMeta('ea_buyer_secret', '');
    if (!secret) {
      secret = crypto.randomBytes(32).toString('hex');
      setMeta('ea_buyer_secret', secret);
    }
    return { ...row, buyerSecret: secret };
  }

  function bumpRevision() {
    clearAnalyticsCaches();
    const now = new Date().toISOString();
    db.prepare("UPDATE ea_settings SET data_revision = data_revision + 1, updated_at = ? WHERE id = 'default'").run(now);
    return db.prepare("SELECT data_revision FROM ea_settings WHERE id = 'default'").get().data_revision;
  }

  function hmacToken(secret, scope, raw) {
    const s = normText(raw, 200);
    if (!s) return '';
    return crypto.createHmac('sha256', secret).update(scope + '|' + s.toLowerCase()).digest('hex').slice(0, 32);
  }

  function cleanupExpiredStages() {
    const now = new Date().toISOString();
    const expired = db.prepare("SELECT id FROM ea_batches WHERE status IN ('uploading','previewed') AND expires_at < ?").all(now);
    if (!expired.length) return;
    tx(() => {
      for (const b of expired) {
        db.prepare('DELETE FROM ea_stage WHERE batch_id = ?').run(b.id);
        db.prepare('DELETE FROM ea_chunks WHERE batch_id = ?').run(b.id);
        db.prepare('DELETE FROM ea_resolutions WHERE batch_id = ?').run(b.id);
        db.prepare("UPDATE ea_batches SET status = 'expired' WHERE id = ?").run(b.id);
      }
    });
  }

  ensureSettings();
  cleanupExpiredStages();

  // ---------- 2. Permission & Shop Access Helpers ----------
  function isAdmin(ctx) {
    return ctx.user && ctx.user.role === 'admin';
  }

  function hasBaseReportAccess(ctx) {
    if (isAdmin(ctx)) return true;
    const enabled = Array.isArray(d.settings().modules) ? d.settings().modules : [];
    if (enabled.length && !enabled.includes('reports')) return false;
    return ctx.perms.has('reports') && ctx.perms.has('reports.all');
  }

  function requirePerm(ctx, perm) {
    if (isAdmin(ctx)) return;
    if (!hasBaseReportAccess(ctx) || !ctx.perms.has(perm)) fail('无权访问电商订单分析（需要报表全量权限及 ' + perm + '）', 403);
  }

  function visibleShops(ctx) {
    const all = db.prepare('SELECT * FROM ea_shops ORDER BY platform, display_name, id').all().map(s => ({
      ...s,
      enabled: !!s.enabled,
      sourceAliases: JSON.parse(s.source_aliases || '[]'),
    }));
    if (isAdmin(ctx)) return all;
    const roleId = ctx.user.role_id || ctx.user.roleId || '';
    if (!roleId) return [];
    const allowed = new Set(db.prepare('SELECT shop_id FROM ea_shop_access WHERE role_id = ?').all(roleId).map(r => r.shop_id));
    return all.filter(s => allowed.has(s.id));
  }

  function visibleShopIdSet(ctx) {
    return new Set(visibleShops(ctx).map(s => s.id));
  }

  // ---------- 3. Shop Matching & Row Normalization ----------
  function resolveShop(shops, platform, platformShop, bigsellerShop, shopOverrideId) {
    if (shopOverrideId) {
      const s = shops.find(x => x.id === shopOverrideId);
      if (!s) return { shop: null, issue: 'shop_override_not_found' };
      if (!s.enabled) return { shop: null, issue: 'shop_disabled' };
      if (platform && s.platform !== platform) return { shop: null, issue: 'shop_platform_mismatch' };
      return { shop: s, issue: null };
    }
    const pName = normText(platformShop, 120);
    const bName = normText(bigsellerShop, 120);
    if (!pName && !bName) return { shop: null, issue: 'missing_shop' };
    const matchByName = nm => {
      if (!nm) return null;
      const lo = nm.toLowerCase();
      return shops.find(s =>
        (!platform || s.platform === platform) && (
          s.display_name.toLowerCase() === lo ||
          s.external_shop_key.toLowerCase() === lo ||
          s.sourceAliases.some(a => String(a).toLowerCase() === lo)
        )
      ) || null;
    };
    const m1 = matchByName(pName), m2 = matchByName(bName);
    if (m1 && m2 && m1.id !== m2.id) return { shop: null, issue: 'shop_column_conflict' };
    const hit = m1 || m2;
    if (!hit) return { shop: null, issue: 'unregistered_shop' };
    if (!hit.enabled) return { shop: null, issue: 'shop_disabled' };
    return { shop: hit, issue: null };
  }

  function cleanStageRow(raw, fileMeta, settings) {
    const issues = [];
    const platform = normPlatform(raw.platform || fileMeta.platform_override || '');
    if (!platform) issues.push('missing_platform');

    const orderNo = normText(raw.orderNo, 80);
    if (!orderNo) issues.push('missing_order_no');
    else if (/^\d+\.\d+E\+\d+$/i.test(orderNo)) issues.push('scientific_order_no');

    const currency = normCurrency(raw.currency || 'PHP');
    if (currency !== 'PHP') issues.push('non_php_currency');

    const qtyScaled = parseQtyScaled(raw.qty);
    if (qtyScaled == null || !Number.isFinite(qtyScaled) || qtyScaled <= 0) issues.push('invalid_qty');

    const subtotalCents = parseMoneyCents(raw.productTotal);
    if (subtotalCents == null || !Number.isFinite(subtotalCents) || subtotalCents < 0) issues.push('invalid_subtotal');

    const unitPriceRaw = parseRawDecimal(raw.unitPrice);
    const listPriceRaw = parseRawDecimal(raw.listPrice);
    if (unitPriceRaw != null && qtyScaled > 0 && subtotalCents != null && Number.isFinite(subtotalCents)) {
      const expected = Math.round(unitPriceRaw * (qtyScaled / 10000) * 100);
      const diff = Math.abs(expected - subtotalCents);
      if (diff > 1) issues.push('subtotal_price_mismatch');
    }

    const orderCents = parseMoneyCents(raw.orderAmount);
    if (orderCents !== null && !Number.isFinite(orderCents)) issues.push('invalid_order_amount');

    const freightCents = parseMoneyCents(raw.buyerFreight);
    const sellerDiscountCents = parseMoneyCents(raw.sellerDiscount);
    const platformDiscountCents = parseMoneyCents(raw.platformDiscount);
    const sellerVoucherCents = parseMoneyCents(raw.sellerVoucher);
    const platformVoucherCents = parseMoneyCents(raw.platformVoucher);

    const tz = fileMeta.source_zone || settings.default_zone || 'Asia/Manila';
    const ordT = parseDateTime(raw.orderedAt, tz);
    const paidT = parseDateTime(raw.paidAt, tz);
    const shipT = parseDateTime(raw.shippedAt, tz);
    const handT = parseDateTime(raw.handoverAt, tz);
    const compT = parseDateTime(raw.completedAt, tz);
    const updT = parseDateTime(raw.sourceUpdatedAt, tz);

    const sourceStatus = normText(raw.orderStatus, 60);
    const status = normStatus(sourceStatus || fileMeta.status_filter || '');

    // Privacy: immediately hash buyer & tracking identifiers; never persist raw buyer name/phone/address/tracking
    const buyerIdRaw = normText(raw.buyerId, 120);
    const buyerNameRaw = normText(raw.buyerName, 120);
    const buyerScope = buyerIdRaw ? 'account_id' : (buyerNameRaw ? 'shop_name_est' : '');
    const buyerToken = buyerIdRaw
      ? hmacToken(settings.buyerSecret, `${platform}|id`, buyerIdRaw)
      : (buyerNameRaw ? hmacToken(settings.buyerSecret, `${platform}|name`, buyerNameRaw) : '');

    const parcelNo = normText(raw.parcelNo, 80);
    const trackingNo = normText(raw.trackingNo, 80);
    const trackingToken = trackingNo ? hmacToken(settings.buyerSecret, `${platform}|track`, trackingNo) : '';
    const parcelKey = parcelNo ? ('P:' + sha256(parcelNo).slice(0, 16)) : (trackingToken ? ('T:' + trackingToken.slice(0, 16)) : '');

    const shopSku = normText(raw.shopSku, 120);
    const platformProductId = normText(raw.platformProductId, 120);
    const variant = normText(raw.variant, 160);
    const sourceTitle = normText(raw.sourceTitle, 200);
    const sourceLineId = normText(raw.sourceLineId, 100);
    const category1 = normText(raw.category1, 80);
    const category2 = normText(raw.category2, 80);
    const category3 = normText(raw.category3, 80);

    const clean = {
      platform,
      platformShop: normText(raw.platformShop, 120),
      bigsellerShop: normText(raw.bigsellerShop, 120),
      orderNo,
      sourceStatus,
      status,
      currency,
      shopSku,
      platformProductId,
      variant,
      sourceTitle,
      sourceLineId,
      category1,
      category2,
      category3,
      qtyScaled: Number.isFinite(qtyScaled) ? qtyScaled : 0,
      unitPriceRaw: unitPriceRaw != null ? String(unitPriceRaw) : '',
      listPriceRaw: listPriceRaw != null ? String(listPriceRaw) : '',
      subtotalCents: Number.isFinite(subtotalCents) ? subtotalCents : 0,
      orderCents: Number.isFinite(orderCents) ? orderCents : null,
      freightCents: Number.isFinite(freightCents) ? freightCents : null,
      sellerDiscountCents: Number.isFinite(sellerDiscountCents) ? sellerDiscountCents : null,
      platformDiscountCents: Number.isFinite(platformDiscountCents) ? platformDiscountCents : null,
      sellerVoucherCents: Number.isFinite(sellerVoucherCents) ? sellerVoucherCents : null,
      platformVoucherCents: Number.isFinite(platformVoucherCents) ? platformVoucherCents : null,
      orderedAt: ordT.ms,
      orderDayPh: ordT.dayPh,
      paidAt: paidT.ms,
      shippedAt: shipT.ms,
      handoverAt: handT.ms,
      completedAt: compT.ms,
      sourceUpdatedAt: updT.ms || compT.ms || shipT.ms || paidT.ms || ordT.ms || null,
      timeSource: { tz, ordered: ordT.precision, shipped: shipT.precision, completed: compT.precision },
      buyerToken,
      buyerScope,
      buyerKeyVersion: settings.buyer_key_version,
      paymentType: normPayment(raw.paymentType),
      paymentRaw: normText(raw.paymentType, 60),
      country: normText(raw.country, 40),
      province: normText(raw.province, 80),
      city: normText(raw.city, 80),
      district: normText(raw.district, 80),
      parcelKey,
      trackingToken,
      buyerService: normText(raw.buyerService, 100),
      logisticsSetting: normText(raw.logisticsSetting, 100),
      pickupMode: normText(raw.pickupMode, 60),
    };
    return { clean, issues };
  }

  // Build normalized complete order snapshot from staged rows of one file + one order
  function buildOrderSnapshot(rows, shop, fileMeta) {
    const blocking = [];
    const warnings = [];
    const sourceRows = rows.map(r => r.source_row).sort((a, b) => a - b);

    // Check row-level blocking issues
    const currencies = new Set();
    const statuses = new Set();
    const orderCentsSet = new Set();
    const freightSet = new Set();
    const buyerSet = new Set();
    const paymentSet = new Set();
    const provinceSet = new Set();

    const rawLines = [];
    const parcelMap = new Map();

    for (const r of rows) {
      const c = r.clean;
      for (const code of r.issues) {
        if (['missing_platform', 'missing_order_no', 'scientific_order_no', 'non_php_currency', 'invalid_qty', 'invalid_subtotal', 'invalid_order_amount'].includes(code)) {
          blocking.push({ row: r.source_row, code });
        } else {
          warnings.push({ row: r.source_row, code });
        }
      }
      if (c.currency) currencies.add(c.currency);
      if (c.status && c.status !== 'unknown') statuses.add(c.status);
      if (c.orderCents != null) orderCentsSet.add(c.orderCents);
      if (c.freightCents != null) freightSet.add(c.freightCents);
      if (c.buyerToken) buyerSet.add(c.buyerToken);
      if (c.paymentType && c.paymentType !== 'unknown') paymentSet.add(c.paymentType);
      if (c.province) provinceSet.add(c.province);

      const fp = sha256([
        c.sourceLineId || '',
        c.shopSku,
        c.platformProductId,
        c.variant,
        c.qtyScaled,
        c.unitPriceRaw,
        c.listPriceRaw,
        c.subtotalCents,
        c.parcelKey,
      ]).slice(0, 24);
      rawLines.push({
        sourceLineId: c.sourceLineId,
        lineFingerprint: fp,
        shopSku: c.shopSku,
        platformProductId: c.platformProductId,
        variant: c.variant,
        sourceTitle: c.sourceTitle,
        category1: c.category1,
        category2: c.category2,
        category3: c.category3,
        qtyScaled: c.qtyScaled,
        unitPriceRaw: c.unitPriceRaw,
        listPriceRaw: c.listPriceRaw,
        subtotalCents: c.subtotalCents,
        parcelKey: c.parcelKey,
      });

      if (c.parcelKey) {
        const prevP = parcelMap.get(c.parcelKey);
        if (!prevP) {
          parcelMap.set(c.parcelKey, {
            parcelKey: c.parcelKey,
            trackingToken: c.trackingToken,
            buyerService: c.buyerService,
            logisticsSetting: c.logisticsSetting,
            pickupMode: c.pickupMode,
            shippedAt: c.shippedAt,
            handoverAt: c.handoverAt,
            completedAt: c.completedAt,
          });
        }
      }
    }

    if (currencies.size > 1) blocking.push({ row: sourceRows[0], code: 'mixed_currency_in_order' });
    if (orderCentsSet.size > 1) warnings.push({ row: sourceRows[0], code: 'order_amount_conflict' });
    if (provinceSet.size > 1) warnings.push({ row: sourceRows[0], code: 'province_conflict' });
    if (buyerSet.size > 1) blocking.push({ row: sourceRows[0], code: 'buyer_conflict_in_order' });

    // Assign deterministic occurrence_no for identical line_fingerprints (preserves legitimate duplicate SKU lines!)
    rawLines.sort((a, b) => a.lineFingerprint.localeCompare(b.lineFingerprint) || a.sourceLineId.localeCompare(b.sourceLineId));
    const fpCount = new Map();
    const lines = rawLines.map(l => {
      const occ = (fpCount.get(l.lineFingerprint) || 0) + 1;
      fpCount.set(l.lineFingerprint, occ);
      return { ...l, occurrenceNo: occ };
    });

    // Check duplicate non-empty sourceLineId
    const seenLineIds = new Set();
    for (const l of lines) {
      if (l.sourceLineId) {
        if (seenLineIds.has(l.sourceLineId)) blocking.push({ row: sourceRows[0], code: 'duplicate_source_line_id' });
        seenLineIds.add(l.sourceLineId);
      }
    }

    const first = rows[0].clean;
    const goodsCents = lines.reduce((s, l) => s + l.subtotalCents, 0);
    const orderedAt = rows.map(r => r.clean.orderedAt).filter(x => x != null).sort((a, b) => a - b)[0] ?? null;
    const paidAt = rows.map(r => r.clean.paidAt).filter(x => x != null).sort((a, b) => a - b)[0] ?? null;
    const shippedAt = rows.map(r => r.clean.shippedAt).filter(x => x != null).sort((a, b) => a - b)[0] ?? null;
    const handoverAt = rows.map(r => r.clean.handoverAt).filter(x => x != null).sort((a, b) => a - b)[0] ?? null;
    const completedAt = rows.map(r => r.clean.completedAt).filter(x => x != null).sort((a, b) => b - a)[0] ?? null;
    const sourceUpdatedAt = rows.map(r => r.clean.sourceUpdatedAt).filter(x => x != null).sort((a, b) => b - a)[0] ?? null;
    const orderDayPh = orderedAt != null ? new Date(orderedAt + 8 * 3600 * 1000).toISOString().slice(0, 10) : '';
    if (!orderDayPh) warnings.push({ row: sourceRows[0], code: 'missing_order_date' });

    // Pick highest status rank if consistent, else first
    const status = [...statuses].sort((a, b) => (STATUS_RANK[b] || 0) - (STATUS_RANK[a] || 0))[0] || first.status || 'unknown';
    const orderCents = orderCentsSet.size === 1 ? [...orderCentsSet][0] : (orderCentsSet.size > 1 ? Math.max(...orderCentsSet) : null);
    const freightCents = freightSet.size === 1 ? [...freightSet][0] : null;
    const paymentType = paymentSet.size === 1 ? [...paymentSet][0] : (paymentSet.size > 1 ? 'other' : 'unknown');
    const parcels = [...parcelMap.values()].sort((a, b) => a.parcelKey.localeCompare(b.parcelKey));

    const snapshotCore = {
      shopId: shop.id,
      externalOrderId: first.orderNo,
      status,
      currency: first.currency || 'PHP',
      orderedAt,
      orderDayPh,
      paidAt,
      shippedAt,
      handoverAt,
      completedAt,
      buyerToken: first.buyerToken,
      buyerScope: first.buyerScope,
      paymentType,
      country: first.country,
      province: provinceSet.size === 1 ? [...provinceSet][0] : '',
      city: first.city,
      district: first.district,
      goodsCents,
      orderCents,
      freightCents,
      sellerDiscountCents: first.sellerDiscountCents,
      platformDiscountCents: first.platformDiscountCents,
      sellerVoucherCents: first.sellerVoucherCents,
      platformVoucherCents: first.platformVoucherCents,
      lines: lines.map(l => ({
        fp: l.lineFingerprint,
        occ: l.occurrenceNo,
        sku: l.shopSku,
        pid: l.platformProductId,
        var: l.variant,
        qty: l.qtyScaled,
        sub: l.subtotalCents,
      })),
      parcels: parcels.map(p => ({ k: p.parcelKey, s: p.buyerService, l: p.logisticsSetting, sh: p.shippedAt, co: p.completedAt })),
    };

    const contentHash = sha256(snapshotCore);

    return {
      shopId: shop.id,
      platform: shop.platform,
      shopName: shop.display_name,
      externalOrderId: first.orderNo,
      orderKey: `${shop.id}|${first.orderNo}`,
      contentHash,
      sourceStatus: first.sourceStatus,
      status,
      currency: first.currency || 'PHP',
      orderedAt,
      orderDayPh,
      paidAt,
      shippedAt,
      handoverAt,
      completedAt,
      timeSource: first.timeSource,
      buyerToken: first.buyerToken,
      buyerScope: first.buyerScope,
      buyerKeyVersion: first.buyerKeyVersion,
      paymentType,
      paymentRaw: first.paymentRaw,
      country: first.country,
      province: provinceSet.size === 1 ? [...provinceSet][0] : '',
      city: first.city,
      district: first.district,
      goodsCents,
      orderCents,
      freightCents,
      sellerDiscountCents: first.sellerDiscountCents,
      platformDiscountCents: first.platformDiscountCents,
      sellerVoucherCents: first.sellerVoucherCents,
      platformVoucherCents: first.platformVoucherCents,
      lines,
      parcels,
      sourceRows,
      sourceUpdatedAt,
      fileId: fileMeta.id,
      fileLabel: fileMeta.file_label,
      blocking,
      warnings,
      qualityFlags: warnings.map(w => w.code),
    };
  }

  // Classify snapshot against existing committed version in DB
  function classifySnapshot(snap, existingOrder, existingVer, existingLines, resolution) {
    if (snap.blocking.length) {
      return { action: 'blocked', reason: snap.blocking[0].code, deltaCents: 0, existingVer: null };
    }
    if (!existingOrder || !existingVer) {
      return { action: 'new', reason: 'new_order', deltaCents: snap.goodsCents, existingVer: null };
    }
    if (existingVer.content_hash === snap.contentHash) {
      return { action: 'duplicate', reason: 'identical_snapshot', deltaCents: 0, existingVer };
    }

    const oldRank = STATUS_RANK[existingVer.status] || 0;
    const newRank = STATUS_RANK[snap.status] || 0;
    const sameLines = existingLines.length === snap.lines.length &&
      existingVer.goods_cents === snap.goodsCents &&
      existingLines.every((el, idx) => el.line_fingerprint === snap.lines[idx].lineFingerprint && el.occurrence_no === snap.lines[idx].occurrenceNo);

    // Prevent older status from overwriting newer status
    if (sameLines && newRank < oldRank) {
      if (resolution === 'accept_new') return { action: 'update', reason: 'manual_accept_new', deltaCents: 0, existingVer };
      return { action: 'skip_older', reason: 'older_status_ignored', deltaCents: 0, existingVer };
    }

    // Safe forward progression: same lines & goods_cents, status progressed or timestamps filled
    if (sameLines && newRank >= oldRank && (newRank > oldRank || (!existingVer.completed_at && snap.completedAt) || (!existingVer.shipped_at && snap.shippedAt))) {
      return { action: 'update', reason: 'status_progressed', deltaCents: 0, existingVer };
    }

    // Conflict: line count reduced/changed, amount changed, etc.
    const conflictReason = snap.lines.length < existingLines.length
      ? 'lines_decreased'
      : existingVer.goods_cents !== snap.goodsCents
        ? 'amount_changed'
        : 'content_conflict';

    if (resolution === 'keep_existing') return { action: 'keep_existing', reason: conflictReason, deltaCents: 0, existingVer };
    if (resolution === 'accept_new') return { action: 'update', reason: conflictReason, deltaCents: snap.goodsCents - existingVer.goods_cents, existingVer };
    if (resolution === 'exclude') return { action: 'excluded', reason: conflictReason, deltaCents: 0, existingVer };
    return { action: 'conflict', reason: conflictReason, deltaCents: snap.goodsCents - existingVer.goods_cents, existingVer };
  }

  function computePreview(ctx, batchId) {
    const batch = db.prepare('SELECT * FROM ea_batches WHERE id = ?').get(batchId) || fail('导入批次不存在', 404);
    if (['committed', 'revoked', 'cancelled', 'expired'].includes(batch.status)) fail('当前批次状态不允许预览：' + batch.status, 409);

    const settings = ensureSettings();
    const shops = visibleShops(ctx);
    const allowedShopIds = new Set(shops.map(s => s.id));
    const files = db.prepare('SELECT * FROM ea_files WHERE batch_id = ? ORDER BY rowid').all(batchId);
    const resolutions = new Map(db.prepare('SELECT order_key, decision FROM ea_resolutions WHERE batch_id = ?').all(batchId).map(r => [r.order_key, r.decision]));

    const allStageRows = db.prepare('SELECT * FROM ea_stage WHERE batch_id = ? ORDER BY file_id, source_row').all(batchId);
    const rowsByFile = new Map();
    for (const r of allStageRows) {
      if (!rowsByFile.has(r.file_id)) rowsByFile.set(r.file_id, []);
      rowsByFile.get(r.file_id).push({
        ...r,
        clean: JSON.parse(r.clean_fields_json),
        issues: JSON.parse(r.issue_codes_json || '[]'),
      });
    }

    const snapshots = [];
    const unresolvedRows = [];
    const skippedFiles = [];

    for (const f of files) {
      const fRows = rowsByFile.get(f.id) || [];
      // Check if exact same file + binding already committed
      const prevSame = db.prepare(`
        SELECT b.id, b.committed_at FROM ea_files ef
        JOIN ea_batches b ON b.id = ef.batch_id
        WHERE b.status = 'committed' AND ef.file_hash = ? AND ef.sheet = ? AND ef.shop_override = ? AND ef.platform_override = ? AND ef.source_zone = ?
        LIMIT 1
      `).get(f.file_hash, f.sheet, f.shop_override, f.platform_override, f.source_zone);

      if (prevSame) {
        skippedFiles.push({ fileId: f.id, fileLabel: f.file_label, previousBatchId: prevSame.id, committedAt: prevSame.committed_at });
      }

      // Group rows within this file by (resolvedShopId, orderNo)
      const groups = new Map();
      for (const r of fRows) {
        const effPlatform = f.platform_override || r.clean.platform;
        const { shop, issue } = resolveShop(shops, effPlatform, r.clean.platformShop, r.clean.bigsellerShop, f.shop_override);
        if (!shop || !allowedShopIds.has(shop.id)) {
          unresolvedRows.push({
            fileId: f.id,
            fileLabel: f.file_label,
            row: r.source_row,
            orderNo: maskOrderNo(r.clean.orderNo),
            platform: effPlatform,
            reason: issue || 'no_shop_permission',
          });
          continue;
        }
        if (!r.clean.orderNo) {
          unresolvedRows.push({
            fileId: f.id,
            fileLabel: f.file_label,
            row: r.source_row,
            orderNo: '',
            platform: shop.platform,
            reason: 'missing_order_no',
          });
          continue;
        }
        const gKey = `${shop.id}|${r.clean.orderNo}`;
        if (!groups.has(gKey)) groups.set(gKey, { shop, rows: [] });
        groups.get(gKey).rows.push(r);
      }

      for (const { shop, rows } of groups.values()) {
        snapshots.push(buildOrderSnapshot(rows, shop, f));
      }
    }

    // Also handle same order appearing in multiple files within the SAME batch
    const batchOrderMap = new Map();
    const items = [];
    const counts = {
      files: files.length,
      rawRows: allStageRows.length,
      orders: 0,
      newOrders: 0,
      duplicateOrders: 0,
      updateOrders: 0,
      skipOlderOrders: 0,
      conflictOrders: 0,
      blockedOrders: 0,
      excludedOrders: 0,
      keepExistingOrders: 0,
      unresolvedRows: unresolvedRows.length,
      netGoodsCents: 0,
      totalGoodsCents: 0,
      totalQtyScaled: 0,
      warningCount: 0,
    };

    const stmtFindOrder = db.prepare('SELECT * FROM ea_orders WHERE shop_id = ? AND external_order_id = ?');
    const stmtFindVer = db.prepare('SELECT * FROM ea_order_versions WHERE id = ?');
    const stmtFindLines = db.prepare('SELECT * FROM ea_lines WHERE version_id = ? ORDER BY line_fingerprint, occurrence_no');

    for (const snap of snapshots) {
      counts.orders++;
      counts.totalGoodsCents += snap.goodsCents;
      counts.totalQtyScaled += snap.lines.reduce((s, l) => s + l.qtyScaled, 0);
      counts.warningCount += snap.warnings.length;

      // Cross-file duplicate within same batch
      if (batchOrderMap.has(snap.orderKey)) {
        const prevSnap = batchOrderMap.get(snap.orderKey);
        if (prevSnap.contentHash === snap.contentHash) {
          counts.duplicateOrders++;
          items.push({ snap, classification: { action: 'duplicate', reason: 'same_batch_duplicate', deltaCents: 0, existingVer: null } });
          continue;
        }
        // Different content for same order in same batch -> conflict unless resolved
        const res = resolutions.get(snap.orderKey);
        const cls = res === 'exclude'
          ? { action: 'excluded', reason: 'same_batch_conflict', deltaCents: 0, existingVer: null }
          : { action: 'conflict', reason: 'same_batch_conflict', deltaCents: 0, existingVer: null };
        if (cls.action === 'excluded') counts.excludedOrders++; else counts.conflictOrders++;
        items.push({ snap, classification: cls });
        continue;
      }
      batchOrderMap.set(snap.orderKey, snap);

      const existingOrder = stmtFindOrder.get(snap.shopId, snap.externalOrderId);
      const existingVer = existingOrder && existingOrder.current_version_id ? stmtFindVer.get(existingOrder.current_version_id) : null;
      const existingLines = existingVer ? stmtFindLines.all(existingVer.id) : [];
      const res = resolutions.get(snap.orderKey) || '';
      const cls = classifySnapshot(snap, existingOrder, existingVer, existingLines, res);

      if (cls.action === 'new') counts.newOrders++;
      else if (cls.action === 'duplicate') counts.duplicateOrders++;
      else if (cls.action === 'update') counts.updateOrders++;
      else if (cls.action === 'skip_older') counts.skipOlderOrders++;
      else if (cls.action === 'conflict') counts.conflictOrders++;
      else if (cls.action === 'blocked') counts.blockedOrders++;
      else if (cls.action === 'excluded') counts.excludedOrders++;
      else if (cls.action === 'keep_existing') counts.keepExistingOrders++;

      if (cls.action === 'new' || cls.action === 'update') counts.netGoodsCents += cls.deltaCents;
      items.push({ snap, classification: cls, existingLinesCount: existingLines.length });
    }

    const canCommit = counts.conflictOrders === 0 && counts.blockedOrders === 0 && counts.unresolvedRows === 0 && counts.orders > 0;
    const digestPayload = {
      batchId,
      baseRevision: settings.data_revision,
      files: files.map(f => [f.id, f.file_hash, f.platform_override, f.shop_override, f.source_zone, f.coverage_from, f.coverage_to, f.status_filter]),
      resolutions: [...resolutions.entries()].sort(),
      items: items.map(x => [x.snap.orderKey, x.snap.contentHash, x.classification.action]),
    };
    const previewDigest = sha256(digestPayload);

    db.prepare("UPDATE ea_batches SET status = 'previewed', base_revision = ?, preview_digest = ?, counts_json = ? WHERE id = ?")
      .run(settings.data_revision, previewDigest, JSON.stringify(counts), batchId);

    return {
      batchId,
      status: 'previewed',
      baseRevision: settings.data_revision,
      previewDigest,
      canCommit,
      counts,
      skippedFiles,
      unresolvedRows: unresolvedRows.slice(0, 200),
      items,
      summaryItems: items
        .filter(x => ['conflict', 'blocked', 'update', 'skip_older'].includes(x.classification.action))
        .slice(0, 200)
        .map(x => ({
          orderKey: x.snap.orderKey,
          fileLabel: x.snap.fileLabel,
          sourceRows: x.snap.sourceRows,
          shopName: x.snap.shopName,
          platform: x.snap.platform,
          orderNoMasked: maskOrderNo(x.snap.externalOrderId),
          action: x.classification.action,
          reason: x.classification.reason,
          oldLines: x.existingLinesCount || 0,
          newLines: x.snap.lines.length,
          oldGoodsPhp: x.classification.existingVer ? round2(x.classification.existingVer.goods_cents / 100) : null,
          newGoodsPhp: round2(x.snap.goodsCents / 100),
          oldStatus: x.classification.existingVer ? x.classification.existingVer.status : null,
          newStatus: x.snap.status,
          resolution: resolutions.get(x.snap.orderKey) || '',
        })),
    };
  }

  // ---------- 4. Shared Report Query Helpers ----------
  function parseFilters(ctx, q) {
    const allowedShops = visibleShops(ctx);
    const allowedMap = new Map(allowedShops.map(s => [s.id, s]));

    const reqShopIds = normText(q.get('shopIds'), 1000).split(',').map(x => x.trim()).filter(Boolean);
    let shopIds;
    if (reqShopIds.length) {
      for (const sid of reqShopIds) {
        if (!allowedMap.has(sid)) fail('包含无权访问的店铺', 403);
      }
      shopIds = reqShopIds;
    } else {
      shopIds = allowedShops.map(s => s.id);
    }

    const platform = normPlatform(q.get('platform') || '');
    if (platform) shopIds = shopIds.filter(sid => allowedMap.get(sid)?.platform === platform);

    const from = normText(q.get('from'), 10);
    const to = normText(q.get('to'), 10);
    const status = normText(q.get('status'), 20) || 'completed'; // default 'completed', supports 'all', 'shipped', 'other'
    const currency = normCurrency(q.get('currency') || 'PHP') || 'PHP';
    const batchId = normText(q.get('batchId'), 80);
    const sku = normText(q.get('sku'), 120);
    const granularity = q.get('granularity') === 'month' ? 'month' : 'week';
    const mode = q.get('mode') === 'normalized' ? 'normalized' : 'raw';
    const dictVersion = q.get('dictVersion') ? Math.max(1, Number(q.get('dictVersion')) || 1) : null;

    return { allowedShops, allowedMap, shopIds, platform, from, to, status, currency, batchId, sku, granularity, mode, dictVersion };
  }

  function buildFilterSql(f) {
    const phShops = f.shopIds.map(() => '?').join(',');
    const conds = ["o.current_version_id != ''", `o.shop_id IN (${phShops})`];
    const params = [...f.shopIds];
    if (f.batchId) {
      conds.push("EXISTS (SELECT 1 FROM ea_sources src JOIN ea_batches b ON b.id = src.batch_id WHERE src.order_id = o.id AND src.version_id = o.current_version_id AND src.batch_id = ? AND b.status = 'committed')");
      params.push(f.batchId);
    }
    const baseWhere = conds.join(' AND ');
    const baseParams = [...params];
    if (f.currency !== 'ALL') { conds.push('v.currency = ?'); params.push(f.currency); }
    if (f.status && f.status !== 'all') {
      if (f.status === 'shipped_or_completed') conds.push("v.status IN ('completed','shipped')");
      else { conds.push('v.status = ?'); params.push(f.status); }
    }
    if (f.from) { conds.push("v.order_day_ph != '' AND v.order_day_ph >= ?"); params.push(f.from); }
    if (f.to) { conds.push("v.order_day_ph != '' AND v.order_day_ph <= ?"); params.push(f.to); }
    return { where: conds.join(' AND '), params, baseWhere, baseParams };
  }

  function indexLines(lines) {
    const linesByVer = new Map();
    const goodsByVer = new Map();
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i];
      const vid = l.version_id;
      let arr = linesByVer.get(vid);
      if (arr) { arr.push(l); goodsByVer.set(vid, goodsByVer.get(vid) + l.subtotal_cents); }
      else { linesByVer.set(vid, [l]); goodsByVer.set(vid, l.subtotal_cents); }
    }
    return { linesByVer, goodsByVer };
  }

  // Fetch filtered unique active order versions + matching lines in single SQL JOIN queries
  function queryFilteredData(f, settings = null) {
    if (!f.shopIds.length) {
      return { orders: [], lines: [], missingDateCount: 0, nonCurrencyCount: 0, skuFiltered: false, linesByVer: new Map(), goodsByVer: new Map(), sqlParts: null };
    }
    const revKey = settings ? syncCacheRevision(settings) : '';
    const dKey = revKey ? `${revKey}|${f.shopIds.join(',')}|${f.from}|${f.to}|${f.status}|${f.currency}|${f.batchId}|${f.sku}` : '';
    if (dKey) {
      const cached = lruGet(dataCache, dKey);
      if (cached) return cached;
    }

    const sqlParts = buildFilterSql(f);
    // Compute excluded counts in one fast SQL aggregate instead of loading rejected orders into JS
    let nonCurrencyCount = 0, missingDateCount = 0;
    const hasDateFilter = !!(f.from || f.to);
    const hasCurFilter = f.currency !== 'ALL';
    if (hasCurFilter || hasDateFilter) {
      const exclParams = [];
      const nonCurExpr = hasCurFilter ? (exclParams.push(f.currency), 'COALESCE(SUM(CASE WHEN v.currency != ? THEN 1 ELSE 0 END), 0)') : '0';
      let missDtExpr = '0';
      if (hasDateFilter) {
        const missConds = ["v.order_day_ph = ''"];
        if (hasCurFilter) { missConds.push('v.currency = ?'); exclParams.push(f.currency); }
        if (f.status && f.status !== 'all') {
          if (f.status === 'shipped_or_completed') missConds.push("v.status IN ('completed','shipped')");
          else { missConds.push('v.status = ?'); exclParams.push(f.status); }
        }
        missDtExpr = `COALESCE(SUM(CASE WHEN (${missConds.join(' AND ')}) THEN 1 ELSE 0 END), 0)`;
      }
      exclParams.push(...sqlParts.baseParams);
      const exclRow = db.prepare(`
        SELECT ${nonCurExpr} AS non_cur, ${missDtExpr} AS miss_dt
        FROM ea_orders o
        JOIN ea_order_versions v ON v.id = o.current_version_id
        WHERE ${sqlParts.baseWhere}
      `).get(...exclParams);
      nonCurrencyCount = exclRow?.non_cur || 0;
      missingDateCount = exclRow?.miss_dt || 0;
    }

    const filteredOrders = db.prepare(`
      SELECT o.id AS order_id, o.shop_id, o.external_order_id, s.platform, s.display_name AS shop_name, v.*
      FROM ea_orders o
      JOIN ea_shops s ON s.id = o.shop_id
      JOIN ea_order_versions v ON v.id = o.current_version_id
      WHERE ${sqlParts.where}
    `).all(...sqlParts.params);

    if (!filteredOrders.length) {
      const empty = { orders: [], lines: [], missingDateCount, nonCurrencyCount, skuFiltered: false, linesByVer: new Map(), goodsByVer: new Map(), sqlParts };
      if (dKey) lruSet(dataCache, dKey, empty, MAX_DATA_CACHE);
      return empty;
    }

    // Single SQL JOIN fetches all matching lines (replaces hundreds of chunked IN queries)
    const lineParams = f.sku ? [...sqlParts.params, f.sku] : sqlParts.params;
    const allLines = db.prepare(`
      SELECT l.*
      FROM ea_lines l
      JOIN ea_orders o ON o.current_version_id = l.version_id
      JOIN ea_order_versions v ON v.id = o.current_version_id
      WHERE ${sqlParts.where}${f.sku ? ' AND l.shop_sku = ?' : ''}
    `).all(...lineParams);

    const { linesByVer, goodsByVer } = indexLines(allLines);
    let finalOrders = filteredOrders;
    let skuFiltered = false;
    if (f.sku) {
      skuFiltered = true;
      finalOrders = filteredOrders.filter(o => linesByVer.has(o.id));
    }

    const result = { orders: finalOrders, lines: allLines, missingDateCount, nonCurrencyCount, skuFiltered, linesByVer, goodsByVer, sqlParts };
    if (dKey) lruSet(dataCache, dKey, result, MAX_DATA_CACHE);
    return result;
  }

  function computeMetrics(orders, lines, skuFiltered = false, preIdx = null) {
    const orderCount = orders.length;
    const lineCount = lines.length;
    let qtyScaled = 0, goodsCents = 0;
    for (let i = 0; i < lineCount; i++) {
      const l = lines[i];
      qtyScaled += l.qty_scaled;
      goodsCents += l.subtotal_cents;
    }
    const qty = round2(qtyScaled / 10000);
    const goodsSales = round2(goodsCents / 100);
    let orderAmountCents = 0;
    let sellerDiscountCents = 0, platformDiscountCents = 0, sellerVoucherCents = 0, platformVoucherCents = 0, freightCents = 0;
    const orderNoSet = new Set();
    const shopSet = new Set();
    const platSet = new Set();

    let linesByVer = preIdx?.linesByVer;
    let goodsByVer = preIdx?.goodsByVer;
    if (!linesByVer || !goodsByVer) {
      const built = indexLines(lines);
      linesByVer = built.linesByVer;
      goodsByVer = built.goodsByVer;
    }

    const perOrderGoods = new Float64Array(orderCount);
    const shipHoursBuf = new Float64Array(orderCount);
    const completeDaysBuf = new Float64Array(orderCount);
    let shipLen = 0, completeLen = 0;
    let shipExcludedMissing = 0, shipExcludedNegative = 0;
    let completeExcludedMissing = 0, completeExcludedNegative = 0;

    let multiSkuOrders = 0, multiLineOrders = 0, multiQtyOrders = 0, unknownSkuOrders = 0;
    let codOrders = 0, prepaidOrders = 0, unknownPayOrders = 0;

    const officialBuyers = new Map();
    const estBuyers = new Map();
    let officialBuyerOrders = 0, estBuyerOrders = 0, noBuyerOrders = 0;

    for (let i = 0; i < orderCount; i++) {
      const o = orders[i];
      orderNoSet.add(o.external_order_id);
      shopSet.add(o.shop_id);
      platSet.add(o.platform);
      orderAmountCents += (o.order_cents != null ? o.order_cents : o.goods_cents);
      sellerDiscountCents += (o.seller_discount_cents || 0);
      platformDiscountCents += (o.platform_discount_cents || 0);
      sellerVoucherCents += (o.seller_voucher_cents || 0);
      platformVoucherCents += (o.platform_voucher_cents || 0);
      freightCents += (o.freight_cents || 0);

      const oGoodsCents = goodsByVer.get(o.id) || 0;
      perOrderGoods[i] = oGoodsCents / 100;

      const ls = linesByVer.get(o.id);
      if (ls && ls.length === 1) {
        if (ls[0].qty_scaled > 10000) multiQtyOrders++;
      } else if (ls && ls.length >= 2) {
        multiLineOrders++;
        let oQty = 0;
        const distinctItems = new Set();
        let hasBlank = false;
        for (let j = 0; j < ls.length; j++) {
          const l = ls[j];
          oQty += l.qty_scaled;
          const key = l.shop_sku ? (l.shop_sku + (l.variant ? '|' + l.variant : '')) : (l.platform_product_id ? ('PID:' + l.platform_product_id + (l.variant ? '|' + l.variant : '')) : '');
          if (!key) hasBlank = true; else distinctItems.add(key);
        }
        if (oQty > 10000) multiQtyOrders++;
        if (distinctItems.size >= 2) multiSkuOrders++;
        else if (hasBlank) unknownSkuOrders++;
      }

      if (o.payment_type === 'COD') codOrders++;
      else if (o.payment_type === 'Prepaid') prepaidOrders++;
      else if (o.payment_type === 'unknown') unknownPayOrders++;

      if (o.ordered_at != null && o.shipped_at != null) {
        if (o.shipped_at < o.ordered_at) shipExcludedNegative++;
        else shipHoursBuf[shipLen++] = (o.shipped_at - o.ordered_at) / 3600000;
      } else shipExcludedMissing++;
      if (o.shipped_at != null && o.completed_at != null) {
        if (o.completed_at < o.shipped_at) completeExcludedNegative++;
        else completeDaysBuf[completeLen++] = (o.completed_at - o.shipped_at) / 86400000;
      } else completeExcludedMissing++;

      if (o.buyer_token && o.buyer_scope === 'account_id') {
        officialBuyerOrders++;
        const k = o.shop_id + '|' + o.buyer_token;
        const b = officialBuyers.get(k);
        if (b) { b.orders++; b.goodsCents += oGoodsCents; }
        else officialBuyers.set(k, { orders: 1, goodsCents: oGoodsCents });
      } else if (o.buyer_token && o.buyer_scope === 'shop_name_est') {
        estBuyerOrders++;
        const k = o.shop_id + '|' + o.buyer_token;
        const b = estBuyers.get(k);
        if (b) { b.orders++; b.goodsCents += oGoodsCents; }
        else estBuyers.set(k, { orders: 1, goodsCents: oGoodsCents });
      } else {
        noBuyerOrders++;
      }
    }

    const orderNoOnlyCount = orderNoSet.size;
    const orderAmount = round2(orderAmountCents / 100);
    if (orderCount > 1) perOrderGoods.sort();
    const medianOrderAmount = orderCount ? round2(percentile(perOrderGoods, 0.5)) : null;
    const aov = orderCount ? round2(goodsSales / orderCount) : null;
    const unitPrice = qty > 0 ? round2(goodsSales / qty) : null;
    const avgQtyPerOrder = orderCount ? round2(qty / orderCount) : null;

    const shipHours = shipHoursBuf.subarray(0, shipLen);
    if (shipLen > 1) shipHours.sort();
    const completeDays = completeDaysBuf.subarray(0, completeLen);
    if (completeLen > 1) completeDays.sort();

    const summarizeBuyers = (map, validOrdCount) => {
      const uniqueBuyers = map.size;
      let repeatBuyers = 0, repeatOrders = 0, repeatCents = 0;
      const freq = { '1': 0, '2': 0, '3': 0, '4+': 0 };
      for (const b of map.values()) {
        if (b.orders >= 2) { repeatBuyers++; repeatOrders += b.orders; repeatCents += b.goodsCents; }
        if (b.orders === 1) freq['1']++;
        else if (b.orders === 2) freq['2']++;
        else if (b.orders === 3) freq['3']++;
        else freq['4+']++;
      }
      return {
        validOrders: validOrdCount,
        coveragePct: orderCount ? round1(validOrdCount / orderCount * 100) : null,
        uniqueBuyers,
        repeatBuyers,
        repeatBuyerRate: uniqueBuyers ? round1(repeatBuyers / uniqueBuyers * 100) : null,
        repeatOrders,
        repeatSales: round2(repeatCents / 100),
        repeatSalesSharePct: goodsCents > 0 ? round1(repeatCents / goodsCents * 100) : null,
        frequency: freq,
      };
    };
    const buyerOfficial = summarizeBuyers(officialBuyers, officialBuyerOrders);
    const buyerEstimate = summarizeBuyers(estBuyers, estBuyerOrders);

    // Phase 2: Discount depth (weighted by valid positive list_price; missing & below-cost separated)
    let listPriceTotalRaw = 0, validDiscountGoodsCents = 0, validListPriceLines = 0;
    let missingListPriceLines = 0, missingListPriceGoodsCents = 0;
    let belowCostListPriceLines = 0, belowCostListPriceGoodsCents = 0;
    let discPctSum = 0, discPctCount = 0;
    for (let i = 0; i < lineCount; i++) {
      const l = lines[i];
      const lp = parseRawDecimal(l.list_price_raw);
      if (lp == null || lp <= 0) {
        missingListPriceLines++;
        missingListPriceGoodsCents += l.subtotal_cents;
        continue;
      }
      const q = l.qty_scaled / 10000;
      const sub = l.subtotal_cents / 100;
      const origLine = lp * q;
      if (origLine < sub - 0.005) {
        belowCostListPriceLines++;
        belowCostListPriceGoodsCents += l.subtotal_cents;
        continue;
      }
      validListPriceLines++;
      listPriceTotalRaw += origLine;
      validDiscountGoodsCents += l.subtotal_cents;
      if (origLine > 0) { discPctSum += (origLine - sub) / origLine; discPctCount++; }
    }
    const listPriceTotal = round2(listPriceTotalRaw);
    const weightedDiscountPct = listPriceTotalRaw > 0 ? round1((listPriceTotalRaw - validDiscountGoodsCents / 100) / listPriceTotalRaw * 100) : null;
    const simpleAvgDiscountPct = discPctCount ? round1(discPctSum / discPctCount * 100) : null;
    const sellerDiscountTotal = round2(sellerDiscountCents / 100);
    const platformDiscountTotal = round2(platformDiscountCents / 100);
    const sellerVoucherTotal = round2(sellerVoucherCents / 100);
    const platformVoucherTotal = round2(platformVoucherCents / 100);
    const freightTotal = round2(freightCents / 100);

    return {
      goodsSales,
      goodsCents,
      orderAmount,
      orderAmountNote: skuFiltered ? '命中订单的整单金额' : '按单汇总订单金额',
      orders: orderCount,
      orderNoOnlyCount,
      crossShopOrderNoCollision: orderCount > orderNoOnlyCount,
      qty,
      lines: lineCount,
      aov,
      medianOrderAmount,
      unitPrice,
      avgQtyPerOrder,
      multiSkuOrders,
      multiSkuRate: orderCount ? round1(multiSkuOrders / orderCount * 100) : null,
      multiLineOrders,
      multiQtyOrders,
      unknownSkuOrders,
      codOrders,
      codRate: orderCount ? round1(codOrders / orderCount * 100) : null,
      prepaidOrders,
      unknownPayOrders,
      activeShops: shopSet.size,
      activePlatforms: platSet.size,
      // Phase 2 lead times
      shipHoursP50: shipHours.length ? round2(percentile(shipHours, 0.5)) : null,
      shipHoursP90: shipHours.length ? round2(percentile(shipHours, 0.9)) : null,
      shipValidOrders: shipHours.length,
      shipExcludedMissing,
      shipExcludedNegative,
      completeDaysP50: completeDays.length ? round2(percentile(completeDays, 0.5)) : null,
      completeDaysP90: completeDays.length ? round2(percentile(completeDays, 0.9)) : null,
      completeValidOrders: completeDays.length,
      completeExcludedMissing,
      completeExcludedNegative,
      // Phase 2 buyers & repeat
      buyer: {
        ...buyerOfficial,
        noBuyerOrders,
        unavailableReason: buyerOfficial.uniqueBuyers ? '' : '缺稳定买家 ID',
        estimate: buyerEstimate,
      },
      // Phase 2 discount depth
      discount: {
        listPriceTotal,
        weightedDiscountPct,
        simpleAvgDiscountPct,
        validListPriceLines,
        missingListPriceLines,
        missingListPriceGoods: round2(missingListPriceGoodsCents / 100),
        belowCostListPriceLines,
        belowCostListPriceGoods: round2(belowCostListPriceGoodsCents / 100),
        sellerDiscountTotal,
        platformDiscountTotal,
        sellerVoucherTotal,
        platformVoucherTotal,
        freightTotal,
      },
    };
  }

  // Confirmed covered date intervals from committed ea_files
  function getCoveredDaysSet(shopIds) {
    if (!shopIds.length) return new Set();
    const files = db.prepare(`
      SELECT ef.coverage_from, ef.coverage_to, ef.coverage_note_json, ef.shop_override
      FROM ea_files ef
      JOIN ea_batches b ON b.id = ef.batch_id
      WHERE b.status = 'committed' AND ef.coverage_from != '' AND ef.coverage_to != ''
    `).all();
    const days = new Set();
    for (const f of files) {
      let note = {};
      try { note = JSON.parse(f.coverage_note_json || '{}'); } catch {}
      if (note.complete === false) continue;
      if (f.shop_override && !shopIds.includes(f.shop_override)) continue;
      const n = daysBetweenInclusive(f.coverage_from, f.coverage_to);
      if (n > 0 && n <= 400) {
        for (let i = 0; i < n; i++) days.add(addDays(f.coverage_from, i));
      }
    }
    return days;
  }

  // ---------- 5. Routes ----------
  const PREFIX = '/api/ecommerce-analytics';

  route('GET', PREFIX + '/options', ctx => {
    requirePerm(ctx, 'ea.view');
    const settings = ensureSettings();
    const shops = visibleShops(ctx);
    const shopIds = shops.map(s => s.id);
    let minDay = '', maxDay = '', totalOrders = 0;
    if (shopIds.length) {
      const ph = shopIds.map(() => '?').join(',');
      const agg = db.prepare(`
        SELECT COUNT(*) AS n, MIN(NULLIF(v.order_day_ph,'')) AS mn, MAX(NULLIF(v.order_day_ph,'')) AS mx
        FROM ea_orders o JOIN ea_order_versions v ON v.id = o.current_version_id
        WHERE o.current_version_id != '' AND o.shop_id IN (${ph})
      `).get(...shopIds);
      totalOrders = agg.n || 0;
      minDay = agg.mn || '';
      maxDay = agg.mx || '';
    }
    const batches = db.prepare("SELECT id, created_at, committed_at, status, operator_name, counts_json FROM ea_batches WHERE status IN ('committed','revoked') ORDER BY created_at DESC LIMIT 50").all()
      .map(b => ({ id: b.id, createdAt: b.created_at, committedAt: b.committed_at, status: b.status, operatorName: b.operator_name, counts: JSON.parse(b.counts_json || '{}') }));
    const roles = isAdmin(ctx) || ctx.perms.has('ea.manage')
      ? db.prepare('SELECT id, name FROM roles ORDER BY sort, name').all()
      : [];
    const shopAccess = isAdmin(ctx) || ctx.perms.has('ea.manage')
      ? db.prepare('SELECT role_id, shop_id FROM ea_shop_access').all()
      : [];
    return {
      schemaVersion: settings.schema_version,
      mappingVersion: settings.mapping_version,
      metricVersion: settings.metric_version,
      dataRevision: settings.data_revision,
      defaultZone: settings.default_zone,
      platforms: [...new Set([...PLATFORMS, ...shops.map(s => s.platform)])],
      shops,
      roles,
      shopAccess,
      dateRange: { min: minDay, max: maxDay },
      totalOrders,
      batches,
      columnAliases: COLUMN_ALIASES,
      perms: {
        canView: true,
        canImport: isAdmin(ctx) || (hasBaseReportAccess(ctx) && ctx.perms.has('ea.import')),
        canExport: isAdmin(ctx) || (hasBaseReportAccess(ctx) && ctx.perms.has('ea.export')),
        canManage: isAdmin(ctx) || (hasBaseReportAccess(ctx) && ctx.perms.has('ea.manage')),
      },
    };
  });

  route('POST', PREFIX + '/shops', ctx => tx(() => {
    requirePerm(ctx, 'ea.manage');
    const b = ctx.body || {};
    const platform = normPlatform(b.platform) || fail('请选择平台（Shopee / TikTok / Lazada）');
    const displayName = normText(b.displayName, 80) || fail('请填写店铺名称');
    const externalShopKey = normText(b.externalShopKey, 80) || ('shop_' + sha256(platform + '|' + displayName).slice(0, 12));
    const sourceAliases = Array.isArray(b.sourceAliases) ? [...new Set(b.sourceAliases.map(x => normText(x, 80)).filter(Boolean))] : [];
    const erpShopId = normText(b.erpShopId, 64);

    // Check alias uniqueness within platform
    const existing = db.prepare('SELECT * FROM ea_shops WHERE platform = ?').all(platform);
    for (const s of existing) {
      if (s.external_shop_key === externalShopKey) fail('该平台下已存在相同的固定店铺键', 409);
      const exAliases = new Set([s.display_name.toLowerCase(), ...JSON.parse(s.source_aliases || '[]').map(a => a.toLowerCase())]);
      if (sourceAliases.some(a => exAliases.has(a.toLowerCase()))) fail(`别名与已有店铺「${s.display_name}」冲突`, 409);
    }

    const id = uid(), now = new Date().toISOString();
    db.prepare('INSERT INTO ea_shops (id, platform, external_shop_key, display_name, source_aliases, erp_shop_id, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)')
      .run(id, platform, externalShopKey, displayName, JSON.stringify(sourceAliases), erpShopId, now, now);
    // If creator is non-admin manager with a roleId, grant their own role access so they can see the shop they created
    const creatorRoleId = ctx.user.role_id || ctx.user.roleId || '';
    if (!isAdmin(ctx) && creatorRoleId) {
      db.prepare('INSERT OR IGNORE INTO ea_shop_access (role_id, shop_id) VALUES (?, ?)').run(creatorRoleId, id);
    }
    audit(ctx, '登记电商分析店铺', `${platform} ${displayName} (${externalShopKey})`);
    return { id, platform, external_shop_key: externalShopKey, display_name: displayName, sourceAliases, erp_shop_id: erpShopId, enabled: true };
  }));

  route('PUT', PREFIX + '/shops/:id', ctx => tx(() => {
    requirePerm(ctx, 'ea.manage');
    const s = db.prepare('SELECT * FROM ea_shops WHERE id = ?').get(ctx.params.id) || fail('店铺不存在', 404);
    const b = ctx.body || {};
    const hasOrders = !!db.prepare('SELECT 1 FROM ea_orders WHERE shop_id = ? LIMIT 1').get(s.id);
    if (hasOrders && ((b.platform && normPlatform(b.platform) !== s.platform) || (b.externalShopKey && normText(b.externalShopKey, 80) !== s.external_shop_key))) {
      fail('已有导入订单的店铺不能更改平台或固定店铺键', 409);
    }
    const displayName = b.displayName != null ? (normText(b.displayName, 80) || fail('店铺名称不能为空')) : s.display_name;
    const sourceAliases = Array.isArray(b.sourceAliases) ? [...new Set(b.sourceAliases.map(x => normText(x, 80)).filter(Boolean))] : JSON.parse(s.source_aliases || '[]');
    const enabled = 'enabled' in b ? (b.enabled ? 1 : 0) : s.enabled;
    const now = new Date().toISOString();
    db.prepare('UPDATE ea_shops SET display_name = ?, source_aliases = ?, enabled = ?, updated_at = ? WHERE id = ?')
      .run(displayName, JSON.stringify(sourceAliases), enabled, now, s.id);
    audit(ctx, '更新电商分析店铺', `${s.platform} ${displayName}`);
    return { id: s.id, platform: s.platform, external_shop_key: s.external_shop_key, display_name: displayName, sourceAliases, enabled: !!enabled };
  }));

  route('PUT', PREFIX + '/shops/:id/access', ctx => tx(() => {
    requirePerm(ctx, 'ea.manage');
    const s = db.prepare('SELECT * FROM ea_shops WHERE id = ?').get(ctx.params.id) || fail('店铺不存在', 404);
    const roleIds = Array.isArray(ctx.body?.roleIds) ? [...new Set(ctx.body.roleIds.map(x => normText(x, 64)).filter(Boolean))] : fail('请传入 roleIds 数组');
    db.prepare('DELETE FROM ea_shop_access WHERE shop_id = ?').run(s.id);
    const ins = db.prepare('INSERT OR IGNORE INTO ea_shop_access (role_id, shop_id) VALUES (?, ?)');
    for (const rid of roleIds) ins.run(rid, s.id);
    bumpRevision();
    audit(ctx, '配置电商分析店铺授权', `${s.display_name} -> ${roleIds.length} 个角色`);
    return { shopId: s.id, roleIds };
  }));

  route('POST', PREFIX + '/batches', ctx => tx(() => {
    requirePerm(ctx, 'ea.import');
    cleanupExpiredStages();
    const b = ctx.body || {};
    const requestKey = normText(b.requestKey, 100);
    if (requestKey.length < 8) fail('需要 8～100 位 requestKey');

    const prev = db.prepare('SELECT * FROM ea_batches WHERE request_key = ?').get(requestKey);
    if (prev) {
      const files = db.prepare('SELECT * FROM ea_files WHERE batch_id = ?').all(prev.id);
      return { batchId: prev.id, status: prev.status, files, chunkLimit: MAX_CHUNK_ROWS, maxChunkBytes: MAX_CHUNK_BYTES, expiresAt: prev.expires_at };
    }

    const rawFiles = Array.isArray(b.files) ? b.files : [];
    if (!rawFiles.length || rawFiles.length > 20) fail('每次批次请上传 1～20 个文件');

    const settings = ensureSettings();
    const batchId = uid();
    const now = new Date();
    const createdAt = now.toISOString();
    const expiresAt = new Date(now.getTime() + STAGE_TTL_MS).toISOString();

    db.prepare(`
      INSERT INTO ea_batches (id, request_key, source, operator_id, operator_name, status, base_revision, mapping_version, metric_version, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, 'uploading', ?, ?, ?, ?, ?)
    `).run(batchId, requestKey, normText(b.source, 40) || 'bigseller_order_sku', ctx.user.id, ctx.user.name, settings.data_revision, MAPPING_VERSION, METRIC_VERSION, createdAt, expiresAt);

    const outFiles = [];
    const insFile = db.prepare(`
      INSERT INTO ea_files (id, batch_id, file_hash, file_label, sheet, header_row, column_map_json, platform_override, shop_override, source_zone, exported_at, coverage_from, coverage_to, status_filter, coverage_note_json, row_count)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const f of rawFiles) {
      const fid = uid();
      const fileHash = normText(f.fileHash, 128) || sha256([fid, f.fileLabel || 'file']);
      const fileLabel = normText(f.fileLabel, 120) || '未命名文件';
      const sheet = normText(f.sheet, 80) || 'Sheet1';
      insFile.run(
        fid, batchId, fileHash, fileLabel, sheet,
        Math.max(1, Number(f.headerRow) || 1),
        JSON.stringify(f.columnMap || {}),
        normPlatform(f.platformOverride || ''),
        normText(f.shopOverride, 64),
        normText(f.sourceZone, 40) || settings.default_zone,
        normText(f.exportedAt, 40),
        normText(f.coverageFrom, 10),
        normText(f.coverageTo, 10),
        normText(f.statusFilter, 40),
        JSON.stringify(f.coverageNote || {}),
        Math.max(0, Number(f.rowCount) || 0)
      );
      outFiles.push({ id: fid, fileHash, fileLabel, sheet });
    }
    return { batchId, status: 'uploading', files: outFiles, chunkLimit: MAX_CHUNK_ROWS, maxChunkBytes: MAX_CHUNK_BYTES, expiresAt };
  }));

  route('PUT', PREFIX + '/batches/:id/files/:file/chunks/:n', ctx => tx(() => {
    requirePerm(ctx, 'ea.import');
    const batch = db.prepare('SELECT * FROM ea_batches WHERE id = ?').get(ctx.params.id) || fail('批次不存在', 404);
    if (batch.status === 'expired' || batch.expires_at < new Date().toISOString()) fail('暂存批次已过期，请重新上传文件', 410);
    if (!['uploading', 'previewed'].includes(batch.status)) fail('该批次不可继续上传分块', 409);

    const fileMeta = db.prepare('SELECT * FROM ea_files WHERE id = ? AND batch_id = ?').get(ctx.params.file, batch.id) || fail('文件不存在', 404);
    const chunkNo = Number(ctx.params.n);
    if (!Number.isInteger(chunkNo) || chunkNo < 1) fail('分块号必须为正整数');

    const bodySize = Buffer.byteLength(JSON.stringify(ctx.body || {}), 'utf8');
    if (bodySize > MAX_CHUNK_BYTES) fail('单个分块超过 2 MiB，请缩小分块后重试', 413);

    const rows = Array.isArray(ctx.body?.rows) ? ctx.body.rows : fail('分块缺少 rows 数组');
    if (!rows.length || rows.length > MAX_CHUNK_ROWS) fail(`每块须为 1～${MAX_CHUNK_ROWS} 行`, rows.length > MAX_CHUNK_ROWS ? 413 : 400);

    const chunkDigest = normText(ctx.body.chunkDigest, 128) || sha256(rows);
    const prevChunk = db.prepare('SELECT * FROM ea_chunks WHERE file_id = ? AND chunk_no = ?').get(fileMeta.id, chunkNo);
    if (prevChunk) {
      if (prevChunk.chunk_digest !== chunkDigest) fail('同一分块号的内容与先前上传不一致', 409);
      return { ok: true, duplicate: true, chunkNo, receivedRows: rows.length };
    }

    const settings = ensureSettings();
    const rowStart = Number(ctx.body.rowStart) || ((chunkNo - 1) * MAX_CHUNK_ROWS + 1);
    const rowEnd = rowStart + rows.length - 1;
    const now = new Date().toISOString();

    db.prepare('INSERT INTO ea_chunks (batch_id, file_id, chunk_no, row_start, row_end, chunk_digest, received_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(batch.id, fileMeta.id, chunkNo, rowStart, rowEnd, chunkDigest, now);

    const insStage = db.prepare(`
      INSERT OR REPLACE INTO ea_stage (id, batch_id, file_id, chunk_no, source_row, row_digest, order_key, clean_fields_json, issue_codes_json, resolution)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '')
    `);
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i] || {};
      const srcRow = Number(r._row) || (rowStart + i);
      const { clean, issues } = cleanStageRow(r, fileMeta, settings);
      const rDigest = sha256(clean);
      insStage.run(uid(), batch.id, fileMeta.id, chunkNo, srcRow, rDigest, clean.orderNo || '', JSON.stringify(clean), JSON.stringify(issues));
    }

    // Any new chunk invalidates previous preview
    if (batch.status === 'previewed') {
      db.prepare("UPDATE ea_batches SET status = 'uploading', preview_digest = '' WHERE id = ?").run(batch.id);
    }
    return { ok: true, chunkNo, rowStart, rowEnd, receivedRows: rows.length };
  }));

  route('POST', PREFIX + '/batches/:id/preview', ctx => tx(() => {
    requirePerm(ctx, 'ea.import');
    const batch = db.prepare('SELECT * FROM ea_batches WHERE id = ?').get(ctx.params.id) || fail('批次不存在', 404);
    if (batch.status === 'expired' || batch.expires_at < new Date().toISOString()) fail('暂存批次已过期，请重新上传文件', 410);

    // Apply optional file-level overrides (platform, shop, timezone, coverage)
    const fileUpdates = Array.isArray(ctx.body?.files) ? ctx.body.files : [];
    const allowedShopIds = visibleShopIdSet(ctx);
    let bindingChanged = false;
    for (const fu of fileUpdates) {
      const f = db.prepare('SELECT * FROM ea_files WHERE id = ? AND batch_id = ?').get(fu.id, batch.id);
      if (!f) continue;
      const nextPlatform = 'platformOverride' in fu ? normPlatform(fu.platformOverride) : f.platform_override;
      const nextShop = 'shopOverride' in fu ? normText(fu.shopOverride, 64) : f.shop_override;
      if (nextShop && !allowedShopIds.has(nextShop)) fail('所选店铺不在当前账号授权范围内', 403);
      const nextZone = 'sourceZone' in fu ? (normText(fu.sourceZone, 40) || 'Asia/Manila') : f.source_zone;
      const nextFrom = 'coverageFrom' in fu ? normText(fu.coverageFrom, 10) : f.coverage_from;
      const nextTo = 'coverageTo' in fu ? normText(fu.coverageTo, 10) : f.coverage_to;
      const nextStatus = 'statusFilter' in fu ? normText(fu.statusFilter, 40) : f.status_filter;
      const nextNote = 'coverageNote' in fu ? JSON.stringify(fu.coverageNote || {}) : f.coverage_note_json;
      if (nextPlatform !== f.platform_override || nextShop !== f.shop_override || nextZone !== f.source_zone) bindingChanged = true;
      db.prepare('UPDATE ea_files SET platform_override = ?, shop_override = ?, source_zone = ?, coverage_from = ?, coverage_to = ?, status_filter = ?, coverage_note_json = ? WHERE id = ?')
        .run(nextPlatform, nextShop, nextZone, nextFrom, nextTo, nextStatus, nextNote, f.id);
    }
    if (bindingChanged) {
      db.prepare('DELETE FROM ea_resolutions WHERE batch_id = ?').run(batch.id);
    }

    const preview = computePreview(ctx, batch.id);
    return {
      batchId: preview.batchId,
      status: preview.status,
      baseRevision: preview.baseRevision,
      previewDigest: preview.previewDigest,
      canCommit: preview.canCommit,
      counts: preview.counts,
      skippedFiles: preview.skippedFiles,
      unresolvedRows: preview.unresolvedRows,
      summaryItems: preview.summaryItems,
    };
  }));

  route('PUT', PREFIX + '/batches/:id/resolutions', ctx => tx(() => {
    requirePerm(ctx, 'ea.import');
    const batch = db.prepare('SELECT * FROM ea_batches WHERE id = ?').get(ctx.params.id) || fail('批次不存在', 404);
    if (!['uploading', 'previewed'].includes(batch.status)) fail('当前批次状态不可修改冲突裁决', 409);

    const listRes = Array.isArray(ctx.body?.resolutions) ? ctx.body.resolutions : fail('请提供 resolutions 数组');
    const now = new Date().toISOString();
    const ins = db.prepare('INSERT OR REPLACE INTO ea_resolutions (batch_id, order_key, decision, decided_by, decided_at) VALUES (?, ?, ?, ?, ?)');
    for (const r of listRes) {
      const ok = normText(r.orderKey, 160);
      const dec = normText(r.decision, 30);
      if (!ok || !['keep_existing', 'accept_new', 'exclude'].includes(dec)) fail('无效的冲突裁决：' + dec);
      if (dec === 'accept_new') requirePerm(ctx, 'ea.manage');
      ins.run(batch.id, ok, dec, ctx.user.name, now);
    }
    const preview = computePreview(ctx, batch.id);
    return {
      batchId: preview.batchId,
      baseRevision: preview.baseRevision,
      previewDigest: preview.previewDigest,
      canCommit: preview.canCommit,
      counts: preview.counts,
      summaryItems: preview.summaryItems,
    };
  }));

  route('POST', PREFIX + '/batches/:id/commit', ctx => tx(() => {
    requirePerm(ctx, 'ea.import');
    const batch = db.prepare('SELECT * FROM ea_batches WHERE id = ?').get(ctx.params.id) || fail('批次不存在', 404);
    if (batch.status === 'committed') {
      return { ok: true, idempotent: true, batchId: batch.id, counts: JSON.parse(batch.counts_json || '{}'), committedAt: batch.committed_at };
    }
    if (batch.status === 'expired' || batch.expires_at < new Date().toISOString()) fail('暂存批次已过期，请重新上传文件', 410);
    if (batch.status !== 'previewed') fail('请先完成预览再确认写入', 409);

    const b = ctx.body || {};
    const settings = ensureSettings();
    if (b.baseRevision != null && Number(b.baseRevision) !== settings.data_revision) {
      fail('数据已被其他操作更新，请重新预览后再确认', 409);
    }

    const preview = computePreview(ctx, batch.id);
    if (b.previewDigest && b.previewDigest !== preview.previewDigest) {
      fail('预览结果已过期，请重新预览后再确认', 409);
    }
    if (!preview.canCommit) {
      fail(`存在未解决项（冲突 ${preview.counts.conflictOrders} 单、阻断 ${preview.counts.blockedOrders} 单、缺归属 ${preview.counts.unresolvedRows} 行），请处理后再确认`, 422);
    }

    const now = new Date().toISOString();
    const maxSeqRow = db.prepare('SELECT COALESCE(MAX(accepted_seq), 0) AS mx FROM ea_sources').get();
    let nextSeq = (maxSeqRow?.mx || 0) + 1;

    const stmtGetOrder = db.prepare('SELECT * FROM ea_orders WHERE shop_id = ? AND external_order_id = ?');
    const stmtInsOrder = db.prepare('INSERT INTO ea_orders (id, shop_id, external_order_id, current_version_id, revision) VALUES (?, ?, ?, ?, 1)');
    const stmtUpdOrder = db.prepare('UPDATE ea_orders SET current_version_id = ?, revision = revision + 1 WHERE id = ?');
    const stmtGetVerByHash = db.prepare('SELECT id FROM ea_order_versions WHERE order_id = ? AND content_hash = ?');
    const stmtInsVer = db.prepare(`
      INSERT INTO ea_order_versions (
        id, order_id, content_hash, source_status, status, currency, ordered_at, order_day_ph,
        paid_at, shipped_at, handover_at, completed_at, signed_at, time_source_json,
        buyer_token, buyer_scope, buyer_key_version, payment_type, payment_raw,
        country, province, city, district, goods_cents, order_cents, freight_cents,
        seller_discount_cents, platform_discount_cents, seller_voucher_cents, platform_voucher_cents, quality_flags_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const stmtInsLine = db.prepare(`
      INSERT INTO ea_lines (
        id, version_id, source_line_id, line_fingerprint, occurrence_no, shop_sku, platform_product_id,
        variant, source_title, category_1, category_2, category_3, qty_scaled, unit_price_raw,
        list_price_raw, subtotal_cents, parcel_key, erp_product_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '')
    `);
    const stmtInsParcel = db.prepare(`
      INSERT OR IGNORE INTO ea_parcels (
        id, version_id, parcel_key, tracking_token, buyer_service, logistics_setting, pickup_mode,
        actual_carrier, shipped_at, handover_at, completed_at, signed_at, event_source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, NULL, 'bigseller_export')
    `);
    const stmtInsSrc = db.prepare(`
      INSERT INTO ea_sources (id, batch_id, file_id, order_id, version_id, source_rows_json, source_updated_at, accepted_seq, decision, decided_by, decided_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const { snap, classification } of preview.items) {
      if (['excluded', 'keep_existing', 'skip_older', 'blocked'].includes(classification.action)) continue;

      let order = stmtGetOrder.get(snap.shopId, snap.externalOrderId);
      let orderId = order ? order.id : uid();
      let verRow = order ? stmtGetVerByHash.get(orderId, snap.contentHash) : null;
      let verId = verRow ? verRow.id : uid();

      if (!verRow) {
        stmtInsVer.run(
          verId, orderId, snap.contentHash, snap.sourceStatus, snap.status, snap.currency,
          snap.orderedAt, snap.orderDayPh, snap.paidAt, snap.shippedAt, snap.handoverAt, snap.completedAt,
          JSON.stringify(snap.timeSource || {}),
          snap.buyerToken, snap.buyerScope, snap.buyerKeyVersion, snap.paymentType, snap.paymentRaw,
          snap.country, snap.province, snap.city, snap.district,
          snap.goodsCents, snap.orderCents, snap.freightCents,
          snap.sellerDiscountCents, snap.platformDiscountCents, snap.sellerVoucherCents, snap.platformVoucherCents,
          JSON.stringify(snap.qualityFlags || [])
        );
        for (const l of snap.lines) {
          stmtInsLine.run(
            uid(), verId, l.sourceLineId, l.lineFingerprint, l.occurrenceNo, l.shopSku, l.platformProductId,
            l.variant, l.sourceTitle, l.category1, l.category2, l.category3, l.qtyScaled, l.unitPriceRaw,
            l.listPriceRaw, l.subtotalCents, l.parcelKey
          );
        }
        for (const p of snap.parcels) {
          stmtInsParcel.run(uid(), verId, p.parcelKey, p.trackingToken, p.buyerService, p.logisticsSetting, p.pickupMode, p.shippedAt, p.handoverAt, p.completedAt);
        }
      }

      if (!order) {
        stmtInsOrder.run(orderId, snap.shopId, snap.externalOrderId, verId);
        stmtInsSrc.run(uid(), batch.id, snap.fileId, orderId, verId, JSON.stringify(snap.sourceRows), snap.sourceUpdatedAt, nextSeq++, 'accepted', ctx.user.name, now);
      } else if (classification.action === 'duplicate') {
        // Duplicate snapshot only adds a support link without elevating priority over newer versions
        const existingSrcSeq = db.prepare('SELECT COALESCE(MIN(accepted_seq), ?) AS s FROM ea_sources WHERE order_id = ? AND version_id = ?').get(nextSeq, orderId, verId).s;
        stmtInsSrc.run(uid(), batch.id, snap.fileId, orderId, verId, JSON.stringify(snap.sourceRows), snap.sourceUpdatedAt, existingSrcSeq, 'duplicate_support', ctx.user.name, now);
      } else if (classification.action === 'new' || classification.action === 'update') {
        stmtUpdOrder.run(verId, orderId);
        stmtInsSrc.run(uid(), batch.id, snap.fileId, orderId, verId, JSON.stringify(snap.sourceRows), snap.sourceUpdatedAt, nextSeq++, 'accepted', ctx.user.name, now);
      }
    }

    // Clear stage immediately on commit
    db.prepare('DELETE FROM ea_stage WHERE batch_id = ?').run(batch.id);
    db.prepare('DELETE FROM ea_chunks WHERE batch_id = ?').run(batch.id);
    db.prepare('DELETE FROM ea_resolutions WHERE batch_id = ?').run(batch.id);

    const newRev = bumpRevision();
    db.prepare("UPDATE ea_batches SET status = 'committed', committed_at = ?, counts_json = ? WHERE id = ?")
      .run(now, JSON.stringify(preview.counts), batch.id);

    audit(ctx, '电商分析导入确认', `批次 ${batch.id} 新增 ${preview.counts.newOrders} 单、更新 ${preview.counts.updateOrders} 单、重复 ${preview.counts.duplicateOrders} 单`);
    return { ok: true, batchId: batch.id, dataRevision: newRev, counts: preview.counts, committedAt: now };
  }));

  route('POST', PREFIX + '/batches/:id/cancel', ctx => tx(() => {
    requirePerm(ctx, 'ea.import');
    const batch = db.prepare('SELECT * FROM ea_batches WHERE id = ?').get(ctx.params.id) || fail('批次不存在', 404);
    if (batch.status === 'cancelled') return { ok: true, batchId: batch.id, status: 'cancelled' };
    if (!['uploading', 'previewed'].includes(batch.status)) fail('已确认或已撤销的批次不能取消', 409);
    db.prepare('DELETE FROM ea_stage WHERE batch_id = ?').run(batch.id);
    db.prepare('DELETE FROM ea_chunks WHERE batch_id = ?').run(batch.id);
    db.prepare('DELETE FROM ea_resolutions WHERE batch_id = ?').run(batch.id);
    db.prepare("UPDATE ea_batches SET status = 'cancelled' WHERE id = ?").run(batch.id);
    audit(ctx, '取消电商分析导入', batch.id);
    return { ok: true, batchId: batch.id, status: 'cancelled' };
  }));

  route('POST', PREFIX + '/batches/:id/revoke', ctx => tx(() => {
    requirePerm(ctx, 'ea.manage');
    const batch = db.prepare('SELECT * FROM ea_batches WHERE id = ?').get(ctx.params.id) || fail('批次不存在', 404);
    const dryRun = !!ctx.body?.dryRun;
    if (batch.status === 'revoked') return { ok: true, idempotent: true, batchId: batch.id, status: 'revoked' };
    if (batch.status !== 'committed') fail('只有已确认的批次可以撤销', 409);

    // Check shop authorization scope for non-admin managers
    const allowedShopIds = visibleShopIdSet(ctx);
    const affectedOrders = db.prepare(`
      SELECT DISTINCT o.id, o.shop_id, o.current_version_id
      FROM ea_sources s JOIN ea_orders o ON o.id = s.order_id
      WHERE s.batch_id = ?
    `).all(batch.id);
    if (!isAdmin(ctx) && affectedOrders.some(o => !allowedShopIds.has(o.shop_id))) {
      fail('该批次包含超出当前账号店铺授权范围的数据，无法撤销', 403);
    }

    let willDisappear = 0, willRevert = 0, stillSupported = 0;
    const plan = [];
    for (const o of affectedOrders) {
      const remaining = db.prepare(`
        SELECT s.version_id, s.accepted_seq
        FROM ea_sources s
        JOIN ea_batches b ON b.id = s.batch_id
        WHERE s.order_id = ? AND s.batch_id != ? AND b.status = 'committed' AND s.decision IN ('accepted','duplicate_support')
        ORDER BY s.accepted_seq DESC
        LIMIT 1
      `).get(o.id, batch.id);
      if (!remaining) {
        willDisappear++;
        plan.push({ orderId: o.id, nextVersionId: '' });
      } else if (remaining.version_id !== o.current_version_id) {
        willRevert++;
        plan.push({ orderId: o.id, nextVersionId: remaining.version_id });
      } else {
        stillSupported++;
      }
    }

    const impact = { batchId: batch.id, affectedOrders: affectedOrders.length, willDisappear, willRevert, stillSupported };
    if (dryRun) return { dryRun: true, impact };

    const reason = normText(ctx.body?.reason, 200);
    if (!reason) fail('撤销批次请填写原因');

    const now = new Date().toISOString();
    const stmtUpd = db.prepare('UPDATE ea_orders SET current_version_id = ?, revision = revision + 1 WHERE id = ?');
    for (const p of plan) stmtUpd.run(p.nextVersionId, p.orderId);
    db.prepare("UPDATE ea_batches SET status = 'revoked', revoked_at = ?, revoked_by = ?, reason = ? WHERE id = ?")
      .run(now, ctx.user.name, reason, batch.id);
    const newRev = bumpRevision();
    audit(ctx, '撤销电商分析批次', `${batch.id} 消失 ${willDisappear} 单、回退 ${willRevert} 单、保留 ${stillSupported} 单：${reason}`);
    return { ok: true, batchId: batch.id, status: 'revoked', dataRevision: newRev, impact };
  }));

  route('GET', PREFIX + '/batches', ctx => {
    requirePerm(ctx, 'ea.view');
    const allowedShopIds = visibleShopIdSet(ctx);
    const rows = db.prepare('SELECT * FROM ea_batches ORDER BY created_at DESC LIMIT 100').all();
    const out = [];
    for (const b of rows) {
      const files = db.prepare('SELECT id, file_label, sheet, platform_override, shop_override, coverage_from, coverage_to, row_count FROM ea_files WHERE batch_id = ?').all(b.id);
      if (!isAdmin(ctx)) {
        const batchShops = db.prepare('SELECT DISTINCT o.shop_id FROM ea_sources s JOIN ea_orders o ON o.id = s.order_id WHERE s.batch_id = ?').all(b.id).map(x => x.shop_id);
        if (batchShops.length && !batchShops.every(sid => allowedShopIds.has(sid))) continue;
      }
      out.push({
        id: b.id, status: b.status, operatorName: b.operator_name,
        createdAt: b.created_at, committedAt: b.committed_at, revokedAt: b.revoked_at, revokedBy: b.revoked_by, reason: b.reason,
        counts: JSON.parse(b.counts_json || '{}'),
        files,
      });
    }
    return { batches: out };
  });

  route('GET', PREFIX + '/batches/:id', ctx => {
    requirePerm(ctx, 'ea.view');
    const b = db.prepare('SELECT * FROM ea_batches WHERE id = ?').get(ctx.params.id) || fail('批次不存在', 404);
    const files = db.prepare('SELECT * FROM ea_files WHERE batch_id = ?').all(b.id);
    const sources = db.prepare(`
      SELECT s.order_id, s.version_id, s.source_rows_json, s.decision, o.shop_id, o.external_order_id, v.status, v.goods_cents, v.order_day_ph
      FROM ea_sources s JOIN ea_orders o ON o.id = s.order_id JOIN ea_order_versions v ON v.id = s.version_id
      WHERE s.batch_id = ? LIMIT 200
    `).all(b.id);
    const allowedShopIds = visibleShopIdSet(ctx);
    if (!isAdmin(ctx) && sources.some(s => !allowedShopIds.has(s.shop_id))) fail('无权查看该批次明细', 403);
    return {
      batch: { ...b, counts: JSON.parse(b.counts_json || '{}') },
      files,
      sources: sources.map(s => ({
        orderId: s.order_id, orderNoMasked: maskOrderNo(s.external_order_id), shopId: s.shop_id,
        status: s.status, orderDayPh: s.order_day_ph, goodsPhp: round2(s.goods_cents / 100),
        decision: s.decision, sourceRows: JSON.parse(s.source_rows_json || '[]'),
      })),
    };
  });

  // ---------- 6. Dictionary & Reports (All 7 Views + Export + Reconcile) ----------
  function loadDictLookup(kind, version) {
    const rows = db.prepare('SELECT platform, raw_label, normalized_label FROM ea_dictionary WHERE kind = ? AND version = ?').all(kind, version);
    const exact = new Map(), anyPlat = new Map();
    for (const r of rows) {
      if (r.platform) exact.set(r.platform + '|' + r.raw_label.toLowerCase(), r.normalized_label);
      else anyPlat.set(r.raw_label.toLowerCase(), r.normalized_label);
    }
    return (platform, raw) => {
      const k = String(raw || '').trim().toLowerCase();
      if (!k) return '';
      return exact.get(platform + '|' + k) || anyPlat.get(k) || String(raw || '').trim();
    };
  }

  function fetchParcelsByVersion(verIds, sqlParts = null) {
    const map = new Map();
    if (sqlParts) {
      const rows = db.prepare(`
        SELECT p.*
        FROM ea_parcels p
        JOIN ea_orders o ON o.current_version_id = p.version_id
        JOIN ea_order_versions v ON v.id = o.current_version_id
        WHERE ${sqlParts.where}
      `).all(...sqlParts.params);
      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        let arr = map.get(r.version_id);
        if (arr) arr.push(r); else map.set(r.version_id, [r]);
      }
      return map;
    }
    for (let i = 0; i < verIds.length; i += 400) {
      const slice = verIds.slice(i, i + 400);
      const ph = slice.map(() => '?').join(',');
      const rows = db.prepare(`SELECT * FROM ea_parcels WHERE version_id IN (${ph})`).all(...slice);
      for (const r of rows) {
        if (!map.has(r.version_id)) map.set(r.version_id, []);
        map.get(r.version_id).push(r);
      }
    }
    return map;
  }

  function buildReportView(page, f, data, settings) {
    const { orders, lines, missingDateCount, nonCurrencyCount, skuFiltered } = data;
    const preIdx = (data.linesByVer && data.goodsByVer) ? data : indexLines(lines);
    const { linesByVer, goodsByVer } = preIdx;
    const dictVer = f.dictVersion || settings.mapping_version || 1;
    const baseMeta = {
      dataRevision: settings.data_revision,
      metricVersion: settings.metric_version,
      mappingVersion: dictVer,
      mode: f.mode || 'raw',
      currency: f.currency,
      status: f.status,
      timeZone: 'Asia/Manila',
      excluded: { missingDate: missingDateCount, nonCurrency: nonCurrencyCount },
    };

    if (page === 'overview') {
      const m = computeMetrics(orders, lines, skuFiltered, preIdx);
      return { page, meta: baseMeta, summary: m };
    }

    if (page === 'platforms') {
      const total = computeMetrics(orders, lines, skuFiltered, preIdx);
      const totalGoodsCents = total.goodsCents;
      const byPlatform = new Map();
      for (let i = 0; i < orders.length; i++) {
        const o = orders[i];
        let pg = byPlatform.get(o.platform);
        if (!pg) { pg = { platform: o.platform, orders: [], lines: [], shops: new Map() }; byPlatform.set(o.platform, pg); }
        const oLines = linesByVer.get(o.id) || [];
        pg.orders.push(o);
        for (let j = 0; j < oLines.length; j++) pg.lines.push(oLines[j]);
        let sg = pg.shops.get(o.shop_id);
        if (!sg) { sg = { shopId: o.shop_id, shopName: o.shop_name, platform: o.platform, orders: [], lines: [] }; pg.shops.set(o.shop_id, sg); }
        sg.orders.push(o);
        for (let j = 0; j < oLines.length; j++) sg.lines.push(oLines[j]);
      }
      const platforms = [...byPlatform.values()].map(pg => {
        const pm = computeMetrics(pg.orders, pg.lines, skuFiltered, preIdx);
        const shops = [...pg.shops.values()].map(sg => {
          const sm = computeMetrics(sg.orders, sg.lines, skuFiltered, preIdx);
          return {
            shopId: sg.shopId,
            shopName: sg.shopName,
            platform: sg.platform,
            ...sm,
            sharePct: totalGoodsCents > 0 ? round1(sm.goodsCents / totalGoodsCents * 100) : null,
            platformSharePct: pm.goodsCents > 0 ? round1(sm.goodsCents / pm.goodsCents * 100) : null,
          };
        }).sort((a, b) => b.goodsCents - a.goodsCents || a.shopName.localeCompare(b.shopName, 'zh'));
        return {
          platform: pg.platform,
          ...pm,
          sharePct: totalGoodsCents > 0 ? round1(pm.goodsCents / totalGoodsCents * 100) : null,
          shops,
        };
      }).sort((a, b) => b.goodsCents - a.goodsCents || a.platform.localeCompare(b.platform));
      return { page, meta: baseMeta, total, platforms };
    }

    if (page === 'trends') {
      const coveredDays = getCoveredDaysSet(f.shopIds);
      const buckets = new Map();
      let noDateOrders = 0, noDateGoodsCents = 0, maxOrderDay = '';
      for (let i = 0; i < orders.length; i++) {
        const o = orders[i];
        const oLines = linesByVer.get(o.id);
        let oGoods = 0, oQtyScaled = 0;
        if (oLines) {
          for (let j = 0; j < oLines.length; j++) {
            oGoods += oLines[j].subtotal_cents;
            oQtyScaled += oLines[j].qty_scaled;
          }
        }
        const day = o.order_day_ph;
        if (!day) {
          noDateOrders++;
          noDateGoodsCents += oGoods;
          continue;
        }
        if (day > maxOrderDay) maxOrderDay = day;
        let key, startDate, endDate;
        if (f.granularity === 'month') {
          key = day.slice(0, 7);
          const [y, m] = key.split('-').map(Number);
          startDate = `${key}-01`;
          const lastD = new Date(Date.UTC(y, m, 0)).getUTCDate();
          endDate = `${key}-${String(lastD).padStart(2, '0')}`;
        } else {
          startDate = mondayOf(day);
          endDate = addDays(startDate, 6);
          key = `${startDate}~${endDate}`;
        }
        let bk = buckets.get(key);
        if (!bk) { bk = { key, startDate, endDate, orders: 0, qtyScaled: 0, goodsCents: 0, activeDaySet: new Set() }; buckets.set(key, bk); }
        bk.orders++;
        bk.qtyScaled += oQtyScaled;
        bk.goodsCents += oGoods;
        bk.activeDaySet.add(day);
      }
      const rows = [...buckets.values()].sort((a, b) => a.startDate.localeCompare(b.startDate)).map((bk, idx, arr) => {
        const goodsSales = round2(bk.goodsCents / 100);
        const qty = round2(bk.qtyScaled / 10000);
        const aov = bk.orders ? round2(goodsSales / bk.orders) : null;
        const totalCalDays = daysBetweenInclusive(bk.startDate, bk.endDate);
        let coveredCount = 0;
        if (coveredDays.size) {
          for (let i = 0; i < totalCalDays; i++) {
            if (coveredDays.has(addDays(bk.startDate, i))) coveredCount++;
          }
        }
        const isLast = idx === arr.length - 1;
        const incomplete = (coveredDays.size > 0 && coveredCount < totalCalDays) || (isLast && maxOrderDay && maxOrderDay < bk.endDate);
        const dailyAvg = coveredCount > 0 ? round2(goodsSales / coveredCount) : null;
        return {
          periodKey: bk.key,
          startDate: bk.startDate,
          endDate: bk.endDate,
          orders: bk.orders,
          qty,
          goodsSales,
          goodsCents: bk.goodsCents,
          aov,
          activeDays: bk.activeDaySet.size,
          coveredDays: coveredCount,
          calendarDays: totalCalDays,
          dailyAvg,
          incomplete,
          cutoffDate: isLast ? maxOrderDay : bk.endDate,
        };
      });
      return { page, meta: baseMeta, granularity: f.granularity, missingDateOrders: noDateOrders, missingDateGoodsSales: round2(noDateGoodsCents / 100), rows };
    }

    if (page === 'top50') {
      const verShopMap = new Map(orders.map(o => [o.id, o.shop_id]));
      const totalGoodsCents = lines.reduce((s, l) => s + l.subtotal_cents, 0);
      const totalQtyScaled = lines.reduce((s, l) => s + l.qty_scaled, 0);
      const skuMap = new Map();
      let blankGoodsCents = 0, blankQtyScaled = 0, blankLines = 0;
      for (const l of lines) {
        if (!l.shop_sku) {
          blankGoodsCents += l.subtotal_cents;
          blankQtyScaled += l.qty_scaled;
          blankLines++;
          continue;
        }
        if (!skuMap.has(l.shop_sku)) {
          skuMap.set(l.shop_sku, {
            sku: l.shop_sku, title: '', goodsCents: 0, qtyScaled: 0, lines: 0,
            shopIds: new Set(), productIds: new Set(), orderIds: new Set(),
          });
        }
        const g = skuMap.get(l.shop_sku);
        g.goodsCents += l.subtotal_cents;
        g.qtyScaled += l.qty_scaled;
        g.lines++;
        if (!g.title && l.source_title) g.title = l.source_title;
        const sid = verShopMap.get(l.version_id);
        if (sid) g.shopIds.add(sid);
        if (l.platform_product_id) g.productIds.add(l.platform_product_id);
        g.orderIds.add(l.version_id);
      }
      const allRanked = [...skuMap.values()].sort((a, b) => b.goodsCents - a.goodsCents || a.sku.localeCompare(b.sku));
      let cumCents = 0, pareto80Count = null;
      const fullList = allRanked.map((g, idx) => {
        cumCents += g.goodsCents;
        const sharePct = totalGoodsCents > 0 ? round1(g.goodsCents / totalGoodsCents * 100) : 0;
        const cumSharePct = totalGoodsCents > 0 ? round1(cumCents / totalGoodsCents * 100) : 0;
        if (pareto80Count === null && totalGoodsCents > 0 && (cumCents / totalGoodsCents) >= 0.8 - 1e-9) pareto80Count = idx + 1;
        return {
          rank: idx + 1, sku: g.sku, title: g.title || g.sku, shopCount: g.shopIds.size,
          orders: g.orderIds.size, qty: round2(g.qtyScaled / 10000), goodsSales: round2(g.goodsCents / 100),
          goodsCents: g.goodsCents, sharePct, cumSharePct,
          multiProductWarning: g.productIds.size > 1, productIdCount: g.productIds.size,
        };
      });
      const top10Cents = fullList.slice(0, 10).reduce((s, r) => s + r.goodsCents, 0);
      const top50 = fullList.slice(0, 50);
      const top50Cents = top50.reduce((s, r) => s + r.goodsCents, 0);
      const restCents = Math.max(0, totalGoodsCents - top50Cents - blankGoodsCents);
      return {
        page, meta: baseMeta,
        summary: {
          totalGoodsSales: round2(totalGoodsCents / 100),
          totalQty: round2(totalQtyScaled / 10000),
          totalSkuCount: fullList.length,
          top10SharePct: totalGoodsCents > 0 ? round1(top10Cents / totalGoodsCents * 100) : null,
          top50SharePct: totalGoodsCents > 0 ? round1(top50Cents / totalGoodsCents * 100) : null,
          pareto80Count,
          pareto80Pct: pareto80Count != null && fullList.length > 0 ? round1(pareto80Count / fullList.length * 100) : null,
          blankSku: { lines: blankLines, qty: round2(blankQtyScaled / 10000), goodsSales: round2(blankGoodsCents / 100), sharePct: totalGoodsCents > 0 ? round1(blankGoodsCents / totalGoodsCents * 100) : null },
          outsideTop50Sales: round2(restCents / 100),
        },
        rows: top50,
      };
    }

    if (page === 'categories') {
      const verPlatMap = new Map(orders.map(o => [o.id, o.platform]));
      const dictCat = f.mode === 'normalized' ? loadDictLookup('category', dictVer) : null;
      const totalGoodsCents = lines.reduce((s, l) => s + l.subtotal_cents, 0);
      const cat1Map = new Map();
      for (const l of lines) {
        const plat = verPlatMap.get(l.version_id) || '';
        const raw1 = (l.category_1 || '').trim();
        const raw2 = (l.category_2 || '').trim();
        const raw3 = (l.category_3 || '').trim();
        const c1 = raw1 ? (dictCat ? dictCat(plat, raw1) : raw1) : '未分类';
        const c2 = raw2 ? (dictCat ? dictCat(plat, raw1 + '>' + raw2) : raw2) : (raw1 ? '未分二级类目' : '未分类');
        const path2 = c1 + ' > ' + c2 + (raw3 ? ' > ' + raw3 : '');
        if (!cat1Map.has(c1)) {
          cat1Map.set(c1, { name: c1, path: c1, lines: 0, qtyScaled: 0, goodsCents: 0, orderIds: new Set(), children: new Map() });
        }
        const g1 = cat1Map.get(c1);
        g1.lines++; g1.qtyScaled += l.qty_scaled; g1.goodsCents += l.subtotal_cents; g1.orderIds.add(l.version_id);
        if (!g1.children.has(path2)) {
          g1.children.set(path2, { name: raw3 ? `${c2} / ${raw3}` : c2, path: path2, lines: 0, qtyScaled: 0, goodsCents: 0, orderIds: new Set() });
        }
        const g2 = g1.children.get(path2);
        g2.lines++; g2.qtyScaled += l.qty_scaled; g2.goodsCents += l.subtotal_cents; g2.orderIds.add(l.version_id);
      }
      const rows = [...cat1Map.values()].sort((a, b) => b.goodsCents - a.goodsCents || a.name.localeCompare(b.name, 'zh')).map(g1 => {
        const children = [...g1.children.values()].sort((a, b) => b.goodsCents - a.goodsCents || a.path.localeCompare(b.path, 'zh')).map(g2 => ({
          name: g2.name,
          path: g2.path,
          lines: g2.lines,
          orders: g2.orderIds.size,
          qty: round2(g2.qtyScaled / 10000),
          goodsSales: round2(g2.goodsCents / 100),
          goodsCents: g2.goodsCents,
          sharePct: totalGoodsCents > 0 ? round1(g2.goodsCents / totalGoodsCents * 100) : null,
          parentSharePct: g1.goodsCents > 0 ? round1(g2.goodsCents / g1.goodsCents * 100) : null,
        }));
        return {
          name: g1.name,
          path: g1.path,
          lines: g1.lines,
          orders: g1.orderIds.size,
          qty: round2(g1.qtyScaled / 10000),
          goodsSales: round2(g1.goodsCents / 100),
          goodsCents: g1.goodsCents,
          sharePct: totalGoodsCents > 0 ? round1(g1.goodsCents / totalGoodsCents * 100) : null,
          children,
        };
      });
      return { page, meta: baseMeta, totalGoodsSales: round2(totalGoodsCents / 100), rows };
    }

    if (page === 'regions') {
      const dictReg = f.mode === 'normalized' ? loadDictLookup('region', dictVer) : null;
      const linesByVer = new Map();
      for (const l of lines) {
        if (!linesByVer.has(l.version_id)) linesByVer.set(l.version_id, []);
        linesByVer.get(l.version_id).push(l);
      }
      const totalGoodsCents = lines.reduce((s, l) => s + l.subtotal_cents, 0);
      const provMap = new Map();
      for (const o of orders) {
        const oLines = linesByVer.get(o.id) || [];
        const oGoodsCents = oLines.reduce((s, l) => s + l.subtotal_cents, 0);
        const oQtyScaled = oLines.reduce((s, l) => s + l.qty_scaled, 0);
        const rawP = (o.province || '').trim();
        const prov = rawP ? (dictReg ? dictReg(o.platform, rawP) : rawP) : '未填写地区';
        const city = (o.city || '').trim() || '未填写城市';
        if (!provMap.has(prov)) provMap.set(prov, { province: prov, orders: 0, qtyScaled: 0, goodsCents: 0, codOrders: 0, cities: new Map() });
        const pg = provMap.get(prov);
        pg.orders++; pg.qtyScaled += oQtyScaled; pg.goodsCents += oGoodsCents;
        if (o.payment_type === 'COD') pg.codOrders++;
        if (!pg.cities.has(city)) pg.cities.set(city, { city, orders: 0, qtyScaled: 0, goodsCents: 0, codOrders: 0 });
        const cg = pg.cities.get(city);
        cg.orders++; cg.qtyScaled += oQtyScaled; cg.goodsCents += oGoodsCents;
        if (o.payment_type === 'COD') cg.codOrders++;
      }
      const rows = [...provMap.values()].sort((a, b) => b.goodsCents - a.goodsCents || a.province.localeCompare(b.province, 'zh')).map(pg => ({
        province: pg.province,
        orders: pg.orders,
        qty: round2(pg.qtyScaled / 10000),
        goodsSales: round2(pg.goodsCents / 100),
        goodsCents: pg.goodsCents,
        sharePct: totalGoodsCents > 0 ? round1(pg.goodsCents / totalGoodsCents * 100) : null,
        aov: pg.orders ? round2((pg.goodsCents / 100) / pg.orders) : null,
        codRate: pg.orders ? round1(pg.codOrders / pg.orders * 100) : null,
        cities: [...pg.cities.values()].sort((a, b) => b.goodsCents - a.goodsCents || a.city.localeCompare(b.city, 'zh')).slice(0, 30).map(cg => ({
          city: cg.city,
          orders: cg.orders,
          qty: round2(cg.qtyScaled / 10000),
          goodsSales: round2(cg.goodsCents / 100),
          sharePct: totalGoodsCents > 0 ? round1(cg.goodsCents / totalGoodsCents * 100) : null,
          aov: cg.orders ? round2((cg.goodsCents / 100) / cg.orders) : null,
          codRate: cg.orders ? round1(cg.codOrders / cg.orders * 100) : null,
        })),
      }));
      return { page, meta: baseMeta, totalGoodsSales: round2(totalGoodsCents / 100), totalOrders: orders.length, rows };
    }

    if (page === 'fulfillment') {
      const dictLog = f.mode === 'normalized' ? loadDictLookup('logistics', dictVer) : null;
      const parcelsByVer = fetchParcelsByVersion(orders.map(o => o.id), data.sqlParts || null);
      const overall = computeMetrics(orders, lines, skuFiltered, preIdx);
      const totalGoodsCents = overall.goodsCents;

      // 1. Platform fulfillment summary
      const byPlat = new Map();
      // 2. Logistics service summary (each order counted ONCE; multi-service -> '混合服务')
      const byService = new Map();
      // 3. Payment summary
      const byPay = new Map();
      // 4. Order value buckets
      const valDefs = [
        { key: '<₱100', min: -Infinity, max: 100 },
        { key: '₱100–299', min: 100, max: 300 },
        { key: '₱300–499', min: 300, max: 500 },
        { key: '₱500–999', min: 500, max: 1000 },
        { key: '₱1,000–1,999', min: 1000, max: 2000 },
        { key: '≥₱2,000', min: 2000, max: Infinity },
      ];
      const valBuckets = valDefs.map(d => ({ range: d.key, orders: 0, goodsCents: 0 }));

      for (const o of orders) {
        const oLines = linesByVer.get(o.id) || [];
        const oGoodsCents = oLines.reduce((s, l) => s + l.subtotal_cents, 0);
        const oGoodsPhp = oGoodsCents / 100;

        if (!byPlat.has(o.platform)) byPlat.set(o.platform, { platform: o.platform, orders: [], lines: [] });
        const pg = byPlat.get(o.platform);
        pg.orders.push(o);
        for (const l of oLines) pg.lines.push(l);

        const ps = parcelsByVer.get(o.id) || [];
        const svcSet = new Set(ps.map(p => (p.buyer_service || p.logistics_setting || '').trim()).filter(Boolean).map(s => dictLog ? dictLog(o.platform, s) : s));
        const svcKey = svcSet.size === 0 ? '未填写物流' : (svcSet.size === 1 ? [...svcSet][0] : '混合服务');
        if (!byService.has(svcKey)) byService.set(svcKey, { service: svcKey, orders: [], lines: [], parcelCount: 0 });
        const sg = byService.get(svcKey);
        sg.orders.push(o);
        sg.parcelCount += Math.max(ps.length, 0);
        for (const l of oLines) sg.lines.push(l);

        const payKey = o.payment_type === 'COD' ? 'COD' : (o.payment_type === 'Prepaid' ? 'Prepaid' : '未知');
        if (!byPay.has(payKey)) byPay.set(payKey, { paymentType: payKey, orders: 0, goodsCents: 0 });
        const py = byPay.get(payKey);
        py.orders++; py.goodsCents += oGoodsCents;

        const bIdx = valDefs.findIndex(d => oGoodsPhp >= d.min && oGoodsPhp < d.max);
        if (bIdx >= 0) { valBuckets[bIdx].orders++; valBuckets[bIdx].goodsCents += oGoodsCents; }
      }

      const platforms = [...byPlat.values()].map(pg => {
        const m = computeMetrics(pg.orders, pg.lines, skuFiltered, preIdx);
        return {
          platform: pg.platform, orders: m.orders, goodsSales: m.goodsSales, codRate: m.codRate,
          shipHoursP50: m.shipHoursP50, shipHoursP90: m.shipHoursP90, shipValidOrders: m.shipValidOrders,
          shipExcludedMissing: m.shipExcludedMissing, shipExcludedNegative: m.shipExcludedNegative,
          completeDaysP50: m.completeDaysP50, completeDaysP90: m.completeDaysP90, completeValidOrders: m.completeValidOrders,
          completeExcludedMissing: m.completeExcludedMissing, completeExcludedNegative: m.completeExcludedNegative,
        };
      }).sort((a, b) => b.orders - a.orders);

      const logistics = [...byService.values()].map(sg => {
        const m = computeMetrics(sg.orders, sg.lines, skuFiltered, preIdx);
        return {
          service: sg.service, orders: m.orders, parcels: sg.parcelCount, goodsSales: m.goodsSales, goodsCents: m.goodsCents,
          orderSharePct: orders.length ? round1(m.orders / orders.length * 100) : null,
          sharePct: totalGoodsCents > 0 ? round1(m.goodsCents / totalGoodsCents * 100) : null,
          shipHoursP50: m.shipHoursP50, shipHoursP90: m.shipHoursP90,
          completeDaysP50: m.completeDaysP50, completeDaysP90: m.completeDaysP90,
        };
      }).sort((a, b) => b.goodsCents - a.goodsCents || a.service.localeCompare(b.service, 'zh'));

      const payments = [...byPay.values()].map(py => ({
        paymentType: py.paymentType,
        orders: py.orders,
        goodsSales: round2(py.goodsCents / 100),
        goodsCents: py.goodsCents,
        orderSharePct: orders.length ? round1(py.orders / orders.length * 100) : null,
        sharePct: totalGoodsCents > 0 ? round1(py.goodsCents / totalGoodsCents * 100) : null,
        aov: py.orders ? round2((py.goodsCents / 100) / py.orders) : null,
      })).sort((a, b) => b.orders - a.orders);

      const orderValueBuckets = valBuckets.map(b => ({
        range: b.range,
        orders: b.orders,
        orderSharePct: orders.length ? round1(b.orders / orders.length * 100) : null,
        goodsSales: round2(b.goodsCents / 100),
        sharePct: totalGoodsCents > 0 ? round1(b.goodsCents / totalGoodsCents * 100) : null,
      }));

      return {
        page, meta: baseMeta,
        summary: {
          orders: overall.orders, goodsSales: overall.goodsSales, codRate: overall.codRate,
          shipHoursP50: overall.shipHoursP50, shipHoursP90: overall.shipHoursP90, shipValidOrders: overall.shipValidOrders,
          shipExcludedMissing: overall.shipExcludedMissing, shipExcludedNegative: overall.shipExcludedNegative,
          completeDaysP50: overall.completeDaysP50, completeDaysP90: overall.completeDaysP90, completeValidOrders: overall.completeValidOrders,
          completeExcludedMissing: overall.completeExcludedMissing, completeExcludedNegative: overall.completeExcludedNegative,
          actualCarrierAvailable: false,
          signedAtAvailable: false,
          dataNotice: '源文件无真实物流签收时间与实际承运商字段，本页仅统计「下单→发货」「发货→平台完成」及「买家指定物流」。',
        },
        platforms,
        logistics,
        payments,
        orderValueBuckets,
      };
    }

    fail('不支持的报表视图：' + page, 404);
  }

  route('GET', PREFIX + '/dictionary', ctx => {
    requirePerm(ctx, 'ea.view');
    const settings = ensureSettings();
    const version = ctx.query.get('version') ? Math.max(1, Number(ctx.query.get('version')) || 1) : settings.mapping_version;
    const entries = db.prepare('SELECT id, kind, platform, raw_label, normalized_label, version, confirmed_by, confirmed_at FROM ea_dictionary WHERE version = ? ORDER BY kind, platform, raw_label').all(version);
    const versions = db.prepare('SELECT DISTINCT version FROM ea_dictionary ORDER BY version DESC').all().map(r => r.version);
    return { currentVersion: settings.mapping_version, version, versions, entries };
  });

  route('PUT', PREFIX + '/dictionary', ctx => tx(() => {
    requirePerm(ctx, 'ea.manage');
    const rawEntries = Array.isArray(ctx.body?.entries) ? ctx.body.entries : fail('请提供 entries 数组');
    const settings = ensureSettings();
    const nextVersion = (settings.mapping_version || 1) + 1;
    const now = new Date().toISOString();
    const validKinds = new Set(['category', 'region', 'logistics', 'payment']);
    const ins = db.prepare('INSERT INTO ea_dictionary (id, kind, platform, raw_label, normalized_label, version, confirmed_by, confirmed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
    const seen = new Set();
    let saved = 0;
    for (const e of rawEntries) {
      const kind = normText(e.kind, 20);
      if (!validKinds.has(kind)) fail('不支持的字典类型：' + kind);
      const platform = e.platform ? normPlatform(e.platform) : '';
      const rawLabel = normText(e.rawLabel, 160);
      const normalizedLabel = normText(e.normalizedLabel, 160);
      if (!rawLabel || !normalizedLabel) fail('字典原值与标准值不能为空');
      const k = `${kind}|${platform}|${rawLabel.toLowerCase()}`;
      if (seen.has(k)) fail('同一版本字典中存在重复原值：' + rawLabel, 409);
      seen.add(k);
      ins.run(uid(), kind, platform, rawLabel, normalizedLabel, nextVersion, ctx.user.name, now);
      saved++;
    }
    db.prepare("UPDATE ea_settings SET mapping_version = ?, updated_at = ? WHERE id = 'default'").run(nextVersion, now);
    const newRev = bumpRevision();
    audit(ctx, '更新电商分析归一字典', `版本 v${nextVersion}（${saved} 条规则）`);
    return { ok: true, mappingVersion: nextVersion, dataRevision: newRev, count: saved };
  }));

  route('GET', PREFIX + '/reports/:page', ctx => {
    requirePerm(ctx, 'ea.view');
    const page = ctx.params.page;
    if (!['overview', 'platforms', 'trends', 'top50', 'categories', 'regions', 'fulfillment'].includes(page)) fail('不支持的报表视图：' + page, 404);
    const settings = ensureSettings();
    const revKey = syncCacheRevision(settings);
    const f = parseFilters(ctx, ctx.query);
    const rKey = `${revKey}|${page}|${f.shopIds.join(',')}|${f.platform}|${f.from}|${f.to}|${f.status}|${f.currency}|${f.batchId}|${f.sku}|${f.granularity}|${f.mode}|${f.dictVersion || ''}`;
    const cached = lruGet(reportCache, rKey);
    if (cached) return cached;
    const data = queryFilteredData(f, settings);
    const out = buildReportView(page, f, data, settings);
    lruSet(reportCache, rKey, out, MAX_REPORT_CACHE);
    return out;
  });

  // ---------- Phase 3: Full Reconciliation ----------
  route('GET', PREFIX + '/reconcile', ctx => {
    requirePerm(ctx, 'ea.view');
    const settings = ensureSettings();
    const f = parseFilters(ctx, ctx.query);
    const data = queryFilteredData(f, settings);

    // 1. DB-level line sum vs order_versions.goods_cents check
    const lineMismatches = db.prepare(`
      SELECT v.id, v.goods_cents, COALESCE(SUM(l.subtotal_cents), 0) AS line_sum
      FROM ea_orders o
      JOIN ea_order_versions v ON v.id = o.current_version_id
      LEFT JOIN ea_lines l ON l.version_id = v.id
      WHERE o.current_version_id != ''
      GROUP BY v.id
      HAVING v.goods_cents != line_sum
      LIMIT 20
    `).all();

    // 2. Cross-view mathematical closure on identical snapshot
    const ov = buildReportView('overview', f, data, settings);
    const pl = buildReportView('platforms', f, data, settings);
    const tr = buildReportView('trends', f, data, settings);
    const top = buildReportView('top50', f, data, settings);
    const cat = buildReportView('categories', f, data, settings);
    const reg = buildReportView('regions', f, data, settings);
    const ful = buildReportView('fulfillment', f, data, settings);

    const ovGoods = ov.summary.goodsSales;
    const plGoods = pl.total.goodsSales;
    const trGoods = round2(tr.rows.reduce((s, r) => s + r.goodsSales, 0) + (tr.missingDateGoodsSales || 0));
    const topRankedGoods = top.rows.reduce((s, r) => s + r.goodsSales, 0);
    const topGoods = round2(topRankedGoods + (top.summary.outsideTop50Sales || 0) + (top.summary.blankSku?.goodsSales || 0));
    const catGoods = round2(cat.rows.reduce((s, r) => s + r.goodsSales, 0));
    const regGoods = round2(reg.rows.reduce((s, r) => s + r.goodsSales, 0));
    const logGoods = round2(ful.logistics.reduce((s, r) => s + r.goodsSales, 0));
    const payGoods = round2(ful.payments.reduce((s, r) => s + r.goodsSales, 0));

    const eq = (a, b) => Math.abs((a || 0) - (b || 0)) < 0.005;
    const checks = [
      { id: 'db_lines_vs_versions', label: '底层明细行小计之和 = 订单版本商品额', ok: lineMismatches.length === 0, detail: lineMismatches.length ? `差异订单 ${lineMismatches.length} 单` : '全部一致' },
      { id: 'platforms_vs_overview', label: '平台与店铺合计 = 总览商品额', ok: eq(plGoods, ovGoods) && pl.total.orders === ov.summary.orders, expected: ovGoods, actual: plGoods },
      { id: 'trends_vs_overview', label: '时间趋势（含缺日期） = 总览商品额', ok: eq(trGoods, ovGoods), expected: ovGoods, actual: trGoods },
      { id: 'top50_vs_overview', label: '商品 TOP50 + 榜外 + 空 SKU = 总览商品额', ok: eq(topGoods, ovGoods), expected: ovGoods, actual: topGoods },
      { id: 'categories_vs_overview', label: '类目结构（含未分类） = 总览商品额', ok: eq(catGoods, ovGoods), expected: ovGoods, actual: catGoods },
      { id: 'regions_vs_overview', label: '地区分布（含未填写） = 总览商品额', ok: eq(regGoods, ovGoods), expected: ovGoods, actual: regGoods },
      { id: 'logistics_vs_overview', label: '物流服务（含混合/未填） = 总览商品额', ok: eq(logGoods, ovGoods), expected: ovGoods, actual: logGoods },
      { id: 'payments_vs_overview', label: '支付方式（含未知） = 总览商品额', ok: eq(payGoods, ovGoods), expected: ovGoods, actual: payGoods },
    ];
    return {
      ok: checks.every(c => c.ok),
      checkedAt: new Date().toISOString(),
      dataRevision: settings.data_revision,
      totals: { orders: ov.summary.orders, lines: ov.summary.lines, qty: ov.summary.qty, goodsSales: ovGoods, orderAmount: ov.summary.orderAmount },
      checks,
    };
  });

  // ---------- Phase 3: 8-Sheet Excel Export Payload ----------
  route('POST', PREFIX + '/export', ctx => {
    requirePerm(ctx, 'ea.export');
    const settings = ensureSettings();
    const b = ctx.body || {};
    if (b.expectedRevision != null && Number(b.expectedRevision) !== settings.data_revision) {
      fail('数据版本已变化，请刷新报表后重新导出', 409);
    }
    const q = new URLSearchParams();
    for (const k of ['from', 'to', 'platform', 'shopIds', 'status', 'currency', 'batchId', 'sku', 'granularity', 'mode', 'dictVersion']) {
      if (b[k] != null && b[k] !== '') q.set(k, String(b[k]));
    }
    const f = parseFilters(ctx, q);
    const data = queryFilteredData(f, settings);

    const ov = buildReportView('overview', f, data, settings);
    const pl = buildReportView('platforms', f, data, settings);
    const tr = buildReportView('trends', f, data, settings);
    const top = buildReportView('top50', f, data, settings);
    const cat = buildReportView('categories', f, data, settings);
    const reg = buildReportView('regions', f, data, settings);
    const ful = buildReportView('fulfillment', f, data, settings);

    const now = new Date().toISOString();
    const s = ov.summary;
    const sheets = [
      {
        name: '说明',
        headers: ['项目', '内容'],
        rows: [
          ['导出时间', now],
          ['数据版本 (data_revision)', settings.data_revision],
          ['指标版本 (metric_version)', settings.metric_version],
          ['字典版本 (mapping_version)', f.dictVersion || settings.mapping_version],
          ['日期范围', (f.from || '不限') + ' ~ ' + (f.to || '不限')],
          ['平台筛选', safeExcelText(f.platform || '全部平台')],
          ['授权店铺数', f.shopIds.length],
          ['状态口径', f.status],
          ['币种口径', f.currency],
          ['SKU 筛选', safeExcelText(f.sku || '全部')],
          ['排除：缺日期订单', ov.meta.excluded.missingDate],
          ['排除：非当前币种订单', ov.meta.excluded.nonCurrency],
          ['隔离声明', '独立历史订单分析通道数据，不含正式 ERP 销售单、不扣库存、不产生应收'],
        ],
      },
      {
        name: '总览',
        headers: ['指标', '数值', '说明'],
        rows: [
          ['商品销售额', s.goodsSales, '主口径：商品小计之和'],
          ['订单金额', s.orderAmount, safeExcelText(s.orderAmountNote)],
          ['有效订单数', s.orders, s.crossShopOrderNoCollision ? `跨店重号：仅按订单号 ${s.orderNoOnlyCount} 单` : '按平台+店铺+订单号去重'],
          ['售出件数', s.qty, ''],
          ['明细行数', s.lines, ''],
          ['客单价 (AOV)', s.aov ?? '', ''],
          ['客单中位数', s.medianOrderAmount ?? '', ''],
          ['件单价', s.unitPrice ?? '', ''],
          ['单均件数', s.avgQtyPerOrder ?? '', ''],
          ['多品订单占比 (%)', s.multiSkuRate ?? '', `${s.multiSkuOrders} 单`],
          ['COD 占比 (%)', s.codRate ?? '', `${s.codOrders} 单`],
          ['加权折扣 (%)', s.discount.weightedDiscountPct ?? '', `原价总额 ${s.discount.listPriceTotal}`],
          ['简单平均折扣 (%)', s.discount.simpleAvgDiscountPct ?? '', `有效行 ${s.discount.validListPriceLines}`],
          ['复购率 (%)', s.buyer.repeatBuyerRate ?? '', s.buyer.unavailableReason || `有效买家 ${s.buyer.uniqueBuyers}，复购 ${s.buyer.repeatBuyers}`],
          ['发货时效 P50 / P90 (小时)', s.shipHoursP50 ?? '', s.shipHoursP90 != null ? `P90=${s.shipHoursP90}，有效 ${s.shipValidOrders} 单` : ''],
          ['发货至完成 P50 / P90 (天)', s.completeDaysP50 ?? '', s.completeDaysP90 != null ? `P90=${s.completeDaysP90}，有效 ${s.completeValidOrders} 单` : ''],
        ],
      },
      {
        name: '平台与店铺',
        headers: ['层级', '平台', '店铺', '订单数', '件数', '商品销售额', '总体占比(%)', '平台内占比(%)', '客单价', '件单价', 'COD占比(%)', '发货P50(小时)', '完成P50(天)'],
        rows: [
          ...pl.platforms.flatMap(p => [
            ['平台合计', safeExcelText(p.platform), '', p.orders, p.qty, p.goodsSales, p.sharePct ?? '', 100, p.aov ?? '', p.unitPrice ?? '', p.codRate ?? '', p.shipHoursP50 ?? '', p.completeDaysP50 ?? ''],
            ...p.shops.map(sh => ['店铺', safeExcelText(p.platform), safeExcelText(sh.shopName), sh.orders, sh.qty, sh.goodsSales, sh.sharePct ?? '', sh.platformSharePct ?? '', sh.aov ?? '', sh.unitPrice ?? '', sh.codRate ?? '', sh.shipHoursP50 ?? '', sh.completeDaysP50 ?? '']),
          ]),
          ['全店重算合计', '', '', pl.total.orders, pl.total.qty, pl.total.goodsSales, 100, '', pl.total.aov ?? '', pl.total.unitPrice ?? '', pl.total.codRate ?? '', pl.total.shipHoursP50 ?? '', pl.total.completeDaysP50 ?? ''],
        ],
      },
      {
        name: '时间趋势',
        headers: ['周期', '开始日', '结束日', '订单数', '件数', '商品销售额', '客单价', '成交天', '覆盖天', '日均销售额', '状态'],
        rows: tr.rows.map(r => [safeExcelText(r.periodKey), r.startDate, r.endDate, r.orders, r.qty, r.goodsSales, r.aov ?? '', r.activeDays, r.coveredDays, r.dailyAvg ?? '', r.incomplete ? '未完整' : '完整']),
      },
      {
        name: '商品TOP50',
        headers: ['排名', '店铺SKU', '商品名称', '成交店铺数', '订单数', '销量', '销售额', '占比(%)', '累计占比(%)', '同码跨产品警示'],
        rows: top.rows.map(r => [r.rank, safeExcelText(String(r.sku)), safeExcelText(r.title), r.shopCount, r.orders, r.qty, r.goodsSales, r.sharePct, r.cumSharePct, r.multiProductWarning ? `跨 ${r.productIdCount} 个产品ID` : '']),
      },
      {
        name: '类目结构',
        headers: ['层级', '类目路径', '明细行数', '订单数', '销量', '销售额', '总体占比(%)', '父类内占比(%)'],
        rows: cat.rows.flatMap(c1 => [
          ['一级类目', safeExcelText(c1.path), c1.lines, c1.orders, c1.qty, c1.goodsSales, c1.sharePct ?? '', 100],
          ...c1.children.map(c2 => ['子类目', safeExcelText(c2.path), c2.lines, c2.orders, c2.qty, c2.goodsSales, c2.sharePct ?? '', c2.parentSharePct ?? '']),
        ]),
      },
      {
        name: '地区分布',
        headers: ['省/州', '订单数', '件数', '商品销售额', '占比(%)', '客单价', 'COD占比(%)'],
        rows: reg.rows.map(r => [safeExcelText(r.province), r.orders, r.qty, r.goodsSales, r.sharePct ?? '', r.aov ?? '', r.codRate ?? '']),
      },
      {
        name: '履约与物流',
        headers: ['维度', '分组', '订单数', '包裹数', '商品销售额', '订单占比(%)', '销售额占比(%)', '发货P50(小时)', '发货P90(小时)', '完成P50(天)', '完成P90(天)'],
        rows: [
          ...ful.logistics.map(l => ['物流服务', safeExcelText(l.service), l.orders, l.parcels, l.goodsSales, l.orderSharePct ?? '', l.sharePct ?? '', l.shipHoursP50 ?? '', l.shipHoursP90 ?? '', l.completeDaysP50 ?? '', l.completeDaysP90 ?? '']),
          ...ful.payments.map(p => ['支付方式', safeExcelText(p.paymentType), p.orders, '', p.goodsSales, p.orderSharePct ?? '', p.sharePct ?? '', '', '', '', '']),
        ],
      },
    ];

    audit(ctx, '导出电商订单分析报表', `版本 r${settings.data_revision}，${s.orders} 单，${s.goodsSales} ${f.currency}`);
    return {
      ok: true,
      exportedAt: now,
      dataRevision: settings.data_revision,
      fileName: `xerp-store-analytics-${now.slice(0, 10)}.xlsx`,
      sheets,
    };
  });

  route('GET', PREFIX + '/orders/:id', ctx => {
    requirePerm(ctx, 'ea.view');
    const o = db.prepare(`
      SELECT o.id, o.shop_id, o.external_order_id, o.current_version_id, s.platform, s.display_name AS shop_name
      FROM ea_orders o JOIN ea_shops s ON s.id = o.shop_id WHERE o.id = ?
    `).get(ctx.params.id) || fail('分析订单不存在', 404);
    const allowedShopIds = visibleShopIdSet(ctx);
    if (!isAdmin(ctx) && !allowedShopIds.has(o.shop_id)) fail('无权查看该店铺订单', 403);
    const ver = o.current_version_id ? db.prepare('SELECT * FROM ea_order_versions WHERE id = ?').get(o.current_version_id) : null;
    const lines = ver ? db.prepare('SELECT * FROM ea_lines WHERE version_id = ?').all(ver.id) : [];
    const sources = db.prepare('SELECT batch_id, file_id, source_rows_json, decision, decided_at FROM ea_sources WHERE order_id = ? ORDER BY accepted_seq DESC').all(o.id);
    return {
      id: o.id,
      platform: o.platform,
      shopId: o.shop_id,
      shopName: o.shop_name,
      orderNoMasked: maskOrderNo(o.external_order_id),
      version: ver ? {
        id: ver.id, status: ver.status, sourceStatus: ver.source_status, currency: ver.currency,
        orderDayPh: ver.order_day_ph, orderedAt: ver.ordered_at, shippedAt: ver.shipped_at, completedAt: ver.completed_at,
        paymentType: ver.payment_type, province: ver.province, city: ver.city,
        goodsSales: round2(ver.goods_cents / 100),
        orderAmount: ver.order_cents != null ? round2(ver.order_cents / 100) : null,
        freight: ver.freight_cents != null ? round2(ver.freight_cents / 100) : null,
      } : null,
      lines: lines.map(l => ({
        sku: l.shop_sku, title: l.source_title, variant: l.variant,
        category1: l.category_1, category2: l.category_2,
        qty: round2(l.qty_scaled / 10000), goodsSales: round2(l.subtotal_cents / 100),
      })),
      sources: sources.map(s => ({ batchId: s.batch_id, decision: s.decision, decidedAt: s.decided_at, sourceRows: JSON.parse(s.source_rows_json || '[]') })),
    };
  });

  // ---------- 7. Backup / Restore / Clear ----------
  function backup() {
    const settings = ensureSettings();
    const { buyerSecret: _omit, ...pubSettings } = settings;
    return {
      schemaVersion: SCHEMA_VERSION,
      settings: pubSettings,
      shops: db.prepare('SELECT * FROM ea_shops').all(),
      shopAccess: db.prepare('SELECT * FROM ea_shop_access').all(),
      batches: db.prepare("SELECT * FROM ea_batches WHERE status IN ('committed','revoked')").all(),
      files: db.prepare("SELECT ef.* FROM ea_files ef JOIN ea_batches b ON b.id = ef.batch_id WHERE b.status IN ('committed','revoked')").all(),
      orders: db.prepare('SELECT * FROM ea_orders').all(),
      orderVersions: db.prepare('SELECT * FROM ea_order_versions').all(),
      lines: db.prepare('SELECT * FROM ea_lines').all(),
      parcels: db.prepare('SELECT * FROM ea_parcels').all(),
      sources: db.prepare('SELECT * FROM ea_sources').all(),
      dictionary: db.prepare('SELECT * FROM ea_dictionary').all(),
    };
  }

  function clearAll() {
    for (const tbl of ['ea_stage', 'ea_chunks', 'ea_resolutions', 'ea_sources', 'ea_parcels', 'ea_lines', 'ea_order_versions', 'ea_orders', 'ea_files', 'ea_batches', 'ea_shop_access', 'ea_shops', 'ea_dictionary']) {
      db.prepare(`DELETE FROM ${tbl}`).run();
    }
    bumpRevision();
  }

  function countConfirmedOrders() {
    return db.prepare("SELECT COUNT(*) AS n FROM ea_orders WHERE current_version_id != ''").get().n || 0;
  }

  function restoreData(eaData, opts = {}) {
    if (!eaData) {
      if (countConfirmedOrders() > 0 && !opts.forceClearAnalytics) {
        fail('旧备份不含电商订单分析数据，当前分析库非空；请先导出完整备份，避免静默清空分析记录', 409);
      }
      return;
    }
    if (typeof eaData !== 'object' || !Array.isArray(eaData.shops) || !Array.isArray(eaData.orders)) {
      fail('备份中的 ecommerceAnalytics 格式不正确');
    }
    clearAll();
    const insTable = (tbl, rows) => {
      if (!Array.isArray(rows) || !rows.length) return;
      const cols = Object.keys(rows[0]);
      const stmt = db.prepare(`INSERT INTO ${tbl} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`);
      for (const r of rows) stmt.run(...cols.map(c => r[c]));
    };
    insTable('ea_shops', eaData.shops);
    // Only restore role access for roles that exist
    const validRoles = new Set(db.prepare('SELECT id FROM roles').all().map(r => r.id));
    const validShops = new Set((eaData.shops || []).map(s => s.id));
    insTable('ea_shop_access', (eaData.shopAccess || []).filter(a => validRoles.has(a.role_id) && validShops.has(a.shop_id)));
    insTable('ea_batches', eaData.batches);
    insTable('ea_files', eaData.files);
    insTable('ea_orders', eaData.orders);
    insTable('ea_order_versions', eaData.orderVersions);
    insTable('ea_lines', eaData.lines);
    insTable('ea_parcels', eaData.parcels);
    insTable('ea_sources', eaData.sources);
    insTable('ea_dictionary', eaData.dictionary);
    if (eaData.settings && eaData.settings.data_revision) {
      db.prepare("UPDATE ea_settings SET data_revision = ?, mapping_version = ?, updated_at = ? WHERE id = 'default'")
        .run(Math.max(1, Number(eaData.settings.data_revision) || 1), Math.max(1, Number(eaData.settings.mapping_version) || 1), new Date().toISOString());
    }
  }

  return { backup, restoreData, clearAll, countConfirmedOrders, cleanupExpiredStages };
}

module.exports = {
  create,
  permissions: PERMISSIONS,
  COLUMN_ALIASES,
  MAX_CHUNK_ROWS,
  MAX_CHUNK_BYTES,
  parseDateTime,
  percentile,
  mondayOf,
};
