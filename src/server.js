'use strict';
/**
 * x.erp 服务端
 * - 仅依赖 Node.js 内置模块，数据库使用内置 SQLite（node:sqlite）
 * - 用法：erp-server.exe [--data <数据目录>] [--port <端口>]
 */
const _emitWarning = process.emitWarning;
process.emitWarning = function (w, ...rest) {
  if (/SQLite/i.test(String((w && w.message) || w))) return;
  return _emitWarning.call(process, w, ...rest);
};

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const net = require('net');
const tls = require('tls');
const zlib = require('zlib');
const { DatabaseSync } = require('node:sqlite');

const VERSION = '3.0.1';
const AGRI=require('./agri-grain');
const EA=require('./ecommerce-analytics');
const FX=require('./currency');
const fxSettings=()=>getMeta('settings',{});
const fxConvert=(amount,from,to)=>FX.convert(amount,from,to,fxSettings());
const argv = process.argv.slice(2);
const arg = (name, def) => { const i = argv.indexOf('--' + name); return i >= 0 && argv[i + 1] ? argv[i + 1] : def; };

/* ================= 目录 / 日志 / 配置 ================= */
const DATA_DIR = path.resolve(arg('data', process.env.ERP_DATA || path.join(process.env.ProgramData || os.homedir(), 'XERP')));
const LOG_DIR = path.join(DATA_DIR, 'logs');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
fs.mkdirSync(LOG_DIR, { recursive: true });

function pad(n) { return String(n).padStart(2, '0'); }
function fmtDate(d) { d = new Date(d); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()); }
function today() { return fmtDate(new Date()); }
function log(...msg) {
  const line = new Date().toLocaleString('zh-CN', { hour12: false }) + '  ' + msg.join(' ');
  try { console.log(line); } catch (e) {}
  try { fs.appendFileSync(path.join(LOG_DIR, 'server-' + today().slice(0, 7) + '.log'), line + '\n'); } catch (e) {}
}

const CONFIG_FILE = path.join(DATA_DIR, 'config.json');
const config = { port: 8686, host: '0.0.0.0', sessionDays: 7 };
try { Object.assign(config, JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^﻿/, ''))); }
catch (e) { fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2)); }
if (arg('port')) config.port = +arg('port');
if (arg('host')) config.host = arg('host');
config.cloud = Object.assign({
  device: crypto.randomBytes(16).toString('hex'), token: '', account: null,
  salt: '', key: '', keyCheck: '', auto: false, lastUpload: '',
  tunnelSecret: '', slug: '', remote: false,
}, config.cloud || {});
const saveConfig = () => fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2));

/* ================= 数据库 ================= */
const pmContexts = new (require('node:async_hooks').AsyncLocalStorage)();
let pmReady = false, pmRestoring = false;
const db = new DatabaseSync(path.join(DATA_DIR, 'erp.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS docs (col TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, updated_at TEXT, PRIMARY KEY (col, id));
  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
  CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT, role TEXT NOT NULL DEFAULT 'user',
    salt TEXT, hash TEXT, created_at TEXT, last_login TEXT, disabled INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS audit (id INTEGER PRIMARY KEY AUTOINCREMENT, time TEXT, username TEXT, action TEXT, detail TEXT, ip TEXT);
  CREATE TABLE IF NOT EXISTS images (id TEXT PRIMARY KEY, mime TEXT NOT NULL, data BLOB NOT NULL, updated_at TEXT);
  CREATE TABLE IF NOT EXISTS cost_layers (id TEXT PRIMARY KEY, product_id TEXT NOT NULL, wh TEXT NOT NULL, date TEXT, qty REAL NOT NULL DEFAULT 0,
    unit REAL NOT NULL DEFAULT 0, ref TEXT, created_at TEXT);
  CREATE INDEX IF NOT EXISTS idx_cost_layers_pw ON cost_layers (product_id, wh, date);
  CREATE TABLE IF NOT EXISTS ec_shops (
    id TEXT PRIMARY KEY, platform TEXT NOT NULL CHECK(platform IN ('taobao','jd','pdd','douyin','crmeb','shopee','lazada','tiktok','bigseller')), external_shop_id TEXT NOT NULL,
    name TEXT NOT NULL, customer_id TEXT NOT NULL, warehouse_id TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
    version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE(platform, external_shop_id));
  CREATE TABLE IF NOT EXISTS ec_sku_mappings (
    id TEXT PRIMARY KEY, shop_id TEXT NOT NULL, external_sku_key TEXT NOT NULL, external_sku_id TEXT NOT NULL,
    merchant_sku TEXT NOT NULL, product_id TEXT NOT NULL, unit TEXT NOT NULL, rate REAL NOT NULL,
    version INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE(shop_id, external_sku_key));
  CREATE TABLE IF NOT EXISTS ec_import_batches (
    id TEXT PRIMARY KEY, shop_id TEXT NOT NULL, creator_id TEXT NOT NULL, file_name TEXT NOT NULL, file_hash TEXT NOT NULL,
    template_version TEXT NOT NULL, status TEXT NOT NULL, source_rows TEXT NOT NULL, preview TEXT NOT NULL,
    result TEXT, created_at TEXT NOT NULL, committed_at TEXT);
  CREATE TABLE IF NOT EXISTS ec_orders (
    id TEXT PRIMARY KEY, shop_id TEXT NOT NULL, platform TEXT NOT NULL CHECK(platform IN ('taobao','jd','pdd','douyin','crmeb','shopee','lazada','tiktok','bigseller')),
    external_shop_id TEXT NOT NULL, external_order_id TEXT NOT NULL, source_updated_at TEXT NOT NULL,
    source_hash TEXT NOT NULL, raw_data TEXT NOT NULL, normalized_data TEXT NOT NULL, status TEXT NOT NULL,
    created_at TEXT NOT NULL, UNIQUE(platform, external_shop_id, external_order_id));
  CREATE TABLE IF NOT EXISTS ec_sales_links (
    id TEXT PRIMARY KEY, order_id TEXT NOT NULL, split_key TEXT NOT NULL, sale_id TEXT NOT NULL UNIQUE,
    line_allocations TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(order_id, split_key));
  CREATE INDEX IF NOT EXISTS idx_ec_orders_shop ON ec_orders(shop_id, created_at);
  CREATE INDEX IF NOT EXISTS idx_ec_batches_shop ON ec_import_batches(shop_id, created_at);
`);
// 历史淘宝、四平台文件导入、开放 API 双平台及五平台库的 CHECK 不能通过 ALTER COLUMN 放宽；原子重建两表，保留其余三表及来源身份。
// 不重算来源摘要、不重放销售或库存，启动失败则整个迁移回滚，下次启动可重试。
{
  const legacyCheck = /CHECK\s*\(\s*platform\s*(?:=\s*'taobao'|IN\s*\(\s*'taobao'\s*,\s*(?:'crmeb'|'jd'\s*,\s*'pdd'\s*,\s*'douyin'(?:\s*,\s*'crmeb'(?:\s*,\s*'shopee'\s*,\s*'lazada'\s*,\s*'tiktok')?)?)\s*\))\s*\)/i;
  const legacy = ['ec_shops', 'ec_orders'].map(name => ({ name, sql: db.prepare('SELECT sql FROM sqlite_master WHERE type=? AND name=?').get('table', name).sql }))
    .filter(t => legacyCheck.test(t.sql));
  if (legacy.length) {
    db.exec('BEGIN IMMEDIATE');
    try {
      for (const { name, sql } of legacy) {
        db.exec(`ALTER TABLE ${name} RENAME TO ${name}_taobao_v1`);
        db.exec(sql.replace(legacyCheck, "CHECK(platform IN ('taobao','jd','pdd','douyin','crmeb','shopee','lazada','tiktok','bigseller'))"));
        db.exec(`INSERT INTO ${name} SELECT * FROM ${name}_taobao_v1 ORDER BY rowid; DROP TABLE ${name}_taobao_v1`);
      }
      db.exec('CREATE INDEX IF NOT EXISTS idx_ec_orders_shop ON ec_orders(shop_id, created_at)');
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
}
try { db.exec('ALTER TABLE users ADD COLUMN perms TEXT'); } catch (e) {}  // 细化权限（JSON 数组），NULL 表示旧账号：拥有全部业务权限
let openApi = null, gap = null, businessExtras = null, ecommerceAnalytics = null;
const S = {
  list: db.prepare('SELECT data FROM docs WHERE col = ? ORDER BY rowid DESC'),
  get: db.prepare('SELECT data FROM docs WHERE col = ? AND id = ?'),
  put: db.prepare('INSERT INTO docs (col, id, data, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (col, id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at'),
  del: db.prepare('DELETE FROM docs WHERE col = ? AND id = ?'),
  noExists: db.prepare("SELECT 1 FROM docs WHERE col = ? AND json_extract(data, '$.no') = ?"),
  metaGet: db.prepare('SELECT value FROM meta WHERE key = ?'),
  metaSet: db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value'),
  audit: db.prepare('INSERT INTO audit (time, username, action, detail, ip) VALUES (?, ?, ?, ?, ?)'),
  layerAll: db.prepare("SELECT rowid, qty, unit FROM cost_layers WHERE product_id = ? AND wh = ? AND qty > 0.0000001 ORDER BY COALESCE(date, ''), rowid"),
  layerSum: db.prepare('SELECT COALESCE(SUM(qty), 0) AS q, COALESCE(SUM(qty * unit), 0) AS v FROM cost_layers WHERE product_id = ?'),
  layerIns: db.prepare('INSERT INTO cost_layers (id, product_id, wh, date, qty, unit, ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
  layerUpd: db.prepare('UPDATE cost_layers SET qty = ? WHERE rowid = ?'),
  layerDel: db.prepare('DELETE FROM cost_layers WHERE rowid = ?'),
  layerClear: db.prepare('DELETE FROM cost_layers WHERE product_id = ?'),
  userById: db.prepare('SELECT * FROM users WHERE id = ? AND disabled = 0'),
  userByName: db.prepare('SELECT * FROM users WHERE username = ? AND disabled = 0'),
  adminCount: db.prepare("SELECT COUNT(*) AS n FROM users WHERE role = 'admin' AND disabled = 0")
};
const list = col => S.list.all(col).map(r => JSON.parse(r.data));
const get = (col, id) => { const r = S.get.get(col, String(id)); return r ? JSON.parse(r.data) : null; };
const getParty = (col, id) => get(col, id) || (col === 'suppliers' ? get('customers', id) : null);
const put = (col, obj, opts = null) => {
  if (!pmRestoring) {
    validateFiniteRecord(obj);
    if (['sales','purchases','salesReturns','purchaseReturns','quotations'].includes(col)) safeScaled(orderTotal(obj),100,'单据金额');
    if(col==='repairOrders')repairPayrollGuard(get(col,obj.id),obj);
    if (col === 'attendance') attendancePayrollGuard(get(col,obj.id),obj);
  }
  if (!pmRestoring && ['sales','purchases','salesReturns','purchaseReturns','contractTpls','contracts'].includes(col)) {
    const prevVer = get(col, obj.id)?.version || 0;
    obj.version = opts?.keepVersion && prevVer > 0 ? prevVer : prevVer + 1;
    for (const i of obj.items || []) if (!i.lineId) i.lineId = uid();
  }
  if (col === 'finance' && (!Number.isFinite(obj.amount) || !(obj.amount > 0) || !Number.isSafeInteger(Math.round(obj.amount * 100)))) fail('财务金额必须为有效正数且不能超出安全范围');
  const old = pmReady && !pmRestoring ? get(col, obj.id) : null;
  // Stamp new sources only. Do not backfill old records on edits, reads or restores.
  if(pmReady&&!pmRestoring&&!old&&['sales','salesReturns','quotations','purchases','purchaseReturns','partyPayments','finance','stockDocs'].includes(col)){
    const settings=fxSettings();
    if(settings.currency){
      obj.currency??=['partyPayments','finance'].includes(col)?FX.finance(settings,obj):FX.kind(settings,col==='quotations'?'quotation':col==='stockDocs'?obj.dir:col,obj);
      obj.exchangeRate=settings.currency.cnyToPhp;
    }
  }
  if (pmReady && !pmRestoring) pmBeforeWrite(col, obj, old);
  if (col === 'sales') openApi?.saleChanged(obj);
  const result = S.put.run(col, String(obj.id), JSON.stringify(obj), new Date().toISOString());
  if (pmReady && !pmRestoring) pmAfterWrite(col, obj, old);
  if(!pmRestoring)gap?.accounting?.capture(col,obj);
  openApi?.changed(col, String(obj.id));
  return result;
};
const del = (col, id) => {
  if(!pmRestoring&&col==='repairOrders')repairPayrollGuard(get(col,id),null);
  if (!pmRestoring && col === 'attendance') attendancePayrollGuard(get(col,id),null);
  const gapOld = gap && !pmRestoring ? get(col,id) : null;
  if(!pmRestoring)gap?.accounting?.beforeDelete(col,id);
  if (pmReady && !pmRestoring) pmBeforeDelete(col, id);
  if (col === 'sales') openApi?.saleChanged({ ...get(col, id), status: '已作废' });
  const result = S.del.run(col, String(id));
  openApi?.changed(col, String(id), true);
  if(!pmRestoring)gap?.accounting?.removed(col,gapOld);
  return result;
};
const getMeta = (k, d) => { const r = S.metaGet.get(k); return r ? JSON.parse(r.value) : d; };
const setMeta = (k, v) => S.metaSet.run(k, JSON.stringify(v));
function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const r = fn(); db.exec('COMMIT'); return r; }
  catch (e) { db.exec('ROLLBACK'); throw e; }
}

/* ================= 通用工具 ================= */
const uid = () => Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
const sum = (a, f) => a.reduce((s, x) => s + (f(x) || 0), 0);
const round2 = n => Math.round(n * 100) / 100;
const round3 = n => Math.round(n * 1e3) / 1e3;
const round4 = n => Math.round(n * 1e4) / 1e4;
const round6 = n => Math.round(n * 1e6) / 1e6;
const itemsTotal = o => o.items?.length && o.items.every(i=>i.tax) ? sum(o.items,i=>i.tax.grossCents+(i.tax.discountCents||0))/100 : round2(sum(o.items, i => i.qty * i.price - (i.lineDiscount || 0)));
function settledOrderTotal(o) {
  const effectiveItems = o.items.map(i => {
    if (!i.lineClosed) return i;
    const origQty = +i.qty || 0;
    const actualQty = Math.min(origQty, Math.max(0, +i.fulfilledQty || 0));
    const ratio = origQty > 0 ? actualQty / origQty : 0;
    return {
      ...i,
      qty: actualQty,
      lineDiscount: round2((+i.lineDiscount || 0) * ratio),
      ...(i.tax ? { tax: { ...i.tax, grossCents: Math.round((i.tax.grossCents || 0) * ratio), discountCents: Math.round((i.tax.discountCents || 0) * ratio) } } : {}),
    };
  });
  const origGross = itemsTotal(o);
  const effGross = itemsTotal({ items: effectiveItems });
  const discRatio = origGross > 0 ? Math.min(1, effGross / origGross) : 0;
  const effDiscount = round2((+o.discount || 0) * discRatio);
  return round2(Math.max(0, effGross - effDiscount + (+o.shippingFee || 0)));
}
const orderTotal = o => {
  if (o && Array.isArray(o.items) && o.items.some(i => i.lineClosed)) return settledOrderTotal(o);
  return o.taxSummary ? o.taxSummary.grossCents/100 : round2(itemsTotal(o) - (o.discount || 0) + (o.shippingFee || 0));
};
const isDate = s => typeof s==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(s)&&Number.isFinite(Date.parse(s+'T00:00:00Z'))&&new Date(s+'T00:00:00Z').toISOString().slice(0,10)===s;
const str = (v, max = 200) => String(v ?? '').trim().slice(0, max);
class HttpError extends Error { constructor(msg, status = 400, extra = null) { super(msg); this.status = status; if (extra) this.extra = extra; } }
const fail = (msg, status, extra) => { throw new HttpError(msg, status, extra); };
function safeScaled(n,scale,label) {
  if (!Number.isFinite(n) || !Number.isSafeInteger(Math.round(n*scale))) fail(label+'超出安全范围');
  return n;
}
function validateFiniteRecord(value) {
  if (typeof value === 'number' && !Number.isFinite(value)) fail('数值超出安全范围');
  if (value && typeof value === 'object') for (const x of Object.values(value)) validateFiniteRecord(x);
}
function payrollCoversDate(p, dateStr) {
  if (!p || !dateStr) return false;
  const d = String(dateStr).slice(0, 10);
  const ps = p.periodStart || (p.month ? p.month + '-01' : '');
  const pe = p.periodEnd || (p.month ? p.month + '-31' : '');
  return !!(ps && pe && d >= ps && d <= pe);
}
function repairPayrollGuard(old,next){
  const fact=r=>r&&['已完工','已交付'].includes(r.status)&&(+r.commissionAmount||+r.commissionPct)?[(r.completedAt||r.date||'').slice(0,10),r.technicianId||r.technician,r.commissionAmount??round2(r.totalAmount*r.commissionPct/100)]:null;
  const a=fact(old),b=fact(next);if(JSON.stringify(a)===JSON.stringify(b))return;
  const dates=[a?.[0],b?.[0]].filter(Boolean);
  const affected=list('payrolls').filter(p=>dates.some(d=>payrollCoversDate(p,d)));
  if(affected.some(p=>p.paid))fail('维修提成已发放，请先处理工资冲销',409);
  for(const p of affected){p.needsRegenerate=true;put('payrolls',p);}
}
function attendancePayrollGuard(old,next) {
  const dates=[old?.date,next?.date].filter(Boolean).map(d=>String(d).slice(0,10));
  const empIds=new Set([old?.empId,next?.empId].filter(Boolean));
  const affected=list('payrolls').filter(p=>dates.some(d=>payrollCoversDate(p,d))&&(!empIds.size||!(p.items||[]).length||(p.items||[]).some(it=>empIds.has(it.empId))));
  if(affected.some(p=>p.paid))fail('关联周期工资已发放，不能变更考勤来源',409);
  for(const p of affected){p.needsRegenerate=true;put('payrolls',p);}
}
function audit(ctx, action, detail = '') { S.audit.run(new Date().toISOString(), ctx.user ? ctx.user.name : '-', action, String(detail).slice(0, 300), ctx.ip || ''); }

/* ================= 业务常量 ================= */
const COLS = ['documentFiles','priceRules','kits','contractConfirmations','orderDrafts', 'quotations', 'bankStatements', 'exchanges', 'productFields', 'returnReasons', 'gapRequests', 'purchaseRequests', 'purchaseRequestLinks', 'purchaseBatches', 'glBooks', 'glSubjects', 'glPeriods', 'glVouchers', 'glEvents', 'glMappings', 'products', 'customers', 'suppliers', 'employees', 'sales', 'purchases', 'salesReturns', 'purchaseReturns', 'stockLogs', 'stockDocs', 'checkDocs', 'finance', 'warehouses', 'warehouseBins', 'transferDocs', 'batches', 'serials', 'carriers', 'shipments', 'shipBills', 'shipLabels', 'accounts', 'acctTransfers', 'expenses', 'advances', 'partyPayments', 'projects', 'deliveries', 'invoices', 'grainDocs', 'grainVehicles', 'grainTransports', 'grainReturns', 'grainConfirmations', 'dryingSettlements', 'grainSettlements', 'contracts', 'contractTpls', 'attendance', 'leaves', 'payrolls', 'fixedAssets', 'engJobs', 'fieldPlots', 'farmLogs', 'repairOrders', 'productionOrders', 'productionRequests', 'outsourceOrders', 'schedules', 'todos', 'priceMonitors'];
const DATED = ['sales', 'purchases', 'salesReturns', 'purchaseReturns', 'stockLogs', 'stockDocs', 'checkDocs', 'finance', 'transferDocs', 'shipments', 'shipBills', 'acctTransfers', 'expenses', 'advances', 'partyPayments', 'deliveries', 'invoices', 'grainDocs', 'grainTransports', 'grainReturns', 'grainConfirmations', 'dryingSettlements', 'grainSettlements', 'contracts', 'attendance', 'payrolls', 'fixedAssets', 'engJobs', 'farmLogs', 'repairOrders', 'productionOrders', 'outsourceOrders'];
const CATS = ['电子产品', '办公用品', '家居用品', '食品饮料'];
const LEVELS = ['VIP', 'A级', 'B级', 'C级'];
const METHODS = ['银行转账', '现金', '支付宝', '微信', 'GCash', '承兑汇票'];
const FIN_CATS = { income: ['其他收入', '投资收益', '退款'], expense: ['工资', '房租', '水电', '办公费', '差旅', '营销推广', '快递费', '其他支出'] };
const ORD = {
  sales: { col: 'sales', prefix: 'SO', title: '销售单', party: 'customers', partyKey: 'customerId', partyLabel: '客户', paidKey: 'received', payWord: '收款', statuses: ['待发货', '已发货', '已完成', '已作废'], perm: 'sales', fin: ['income', '销售收款'] },
  purchase: { col: 'purchases', prefix: 'PO', title: '采购单', party: 'suppliers', partyKey: 'supplierId', partyLabel: '供应商', paidKey: 'paid', payWord: '付款', statuses: ['待审核', '已审核', '已入库', '已作废'], perm: 'purchase', fin: ['expense', '采购付款'] },
  // 退货单：可关联原单（限退原单数量减去已退的）；销售退货入库、采购退货出库；退款走现金，或冲抵原单没结清的款
  salesReturn: { col: 'salesReturns', prefix: 'XT', title: '销售退货单', party: 'customers', partyKey: 'customerId', partyLabel: '客户', paidKey: 'refunded', payWord: '退款', statuses: ['待入库', '已入库', '已作废'], perm: 'sales', fin: ['expense', '销售退款'], src: 'sales', srcOk: ['已发货', '已完成'] },
  purchaseReturn: { col: 'purchaseReturns', prefix: 'CT', title: '采购退货单', party: 'suppliers', partyKey: 'supplierId', partyLabel: '供应商', paidKey: 'refunded', payWord: '退款', statuses: ['待出库', '已出库', '已作废'], perm: 'purchase', fin: ['income', '采购退款'], src: 'purchase', srcOk: ['已入库'] }
};
const ENTITY = {
  products: { name: '商品', required: { name: '商品名称' },
    fields: { sku: ['s', '商品编码'], barcode: ['s', '条码'], name: ['s', '商品名称'], spec: ['s'], color: ['s', '颜色'], brand: ['s', '品牌'], category: ['s'], unit: ['s'], buyUnit: ['s', '默认采购单位'], saleUnit: ['s', '默认销售单位'], cost: ['p', '成本价'], price: ['p', '销售价'], stock: ['n', '期初库存'], safety: ['n', '安全库存'],
      batch: ['b'], serial: ['b'], dec: ['b'], isBundle: ['b', '固定套餐'], shelfDays: ['n', '保质期天数'], weight: ['w', '重量'], size: ['z'], defaultBin: ['s', '默认货位'], remark: ['s'],
      udiDi: ['s', 'UDI-DI'], regNo: ['s', '注册证号 / 备案号'], regHolder: ['s', '注册人 / 备案人'], manufacturer: ['s', '生产厂家'], prodLicense: ['s', '生产许可证号'], regExp: ['s', '注册证有效期'], firstStatus: ['s', '首营状态'] } },
  customers: { name: '客户', required: { name: '客户名称' },
    fields: { paymentDays: ['n'], creditLimit: ['n'], name: ['s'], contact: ['s'], phone: ['s'], email: ['s'], level: ['s'], address: ['s'], remark: ['s'], ownerId: ['s', '负责业务员ID'], ownerName: ['s', '负责业务员'],
      openingBalance: ['n', '期初应收'], invoiceTitle: ['s', '开票抬头'], taxId: ['s', '纳税人识别号'], bankName: ['s', '开户银行'], bankAccount: ['s', '银行账号'], regAddress: ['s', '注册地址'], regPhone: ['s', '注册电话'],
      bizLicense: ['s', '营业执照号'], licenseNo: ['s', '经营许可证 / 备案号'], licenseExp: ['s', '许可证有效期'], firstStatus: ['s', '首营状态'] } },
  suppliers: { name: '供应商', required: { name: '供应商名称' },
    fields: { paymentDays: ['n'], name: ['s'], contact: ['s'], phone: ['s'], email: ['s'], category: ['s'], address: ['s'], remark: ['s'],
      openingBalance: ['n', '期初应付'], invoiceTitle: ['s', '开票抬头'], taxId: ['s', '纳税人识别号'], bankName: ['s', '开户银行'], bankAccount: ['s', '银行账号'], regAddress: ['s', '注册地址'], regPhone: ['s', '注册电话'],
      bizLicense: ['s', '营业执照号'], licenseNo: ['s', '经营 / 生产许可证号'], licenseExp: ['s', '许可证有效期'], firstStatus: ['s', '首营状态'] } },
  employees: { name: '员工', required: { name: '姓名' },
    fields: { no: ['s'], name: ['s'], userId: ['s'], gender: ['s'], nationality: ['s', '国籍/地区'], birthday: ['s', '出生日期'], dept: ['s'], position: ['s'], phone: ['s'], idCard: ['s'], bankName: ['s', '开户行'], bankAccount: ['s', '银行卡号'], project: ['s', '关联项目'], payType: ['s', '计薪方式'], payCurrency: ['s', '工资币种'], payCycle: ['s', '发薪周期'], salary: ['n', '月薪'], dailyWage: ['n', '日薪'], commissionPct: ['n', '维修提成比例(%)'], tempRep: ['s', '临工代表'], joinDate: ['s'], status: ['s'] } },
  deliveries: { name: '门店配送 / 临时送货', required: { driver: '司机 / 送货人' },
    fields: { date: ['d', '日期'], mode: ['s'], status: ['s'], driver: ['s'], empId: ['s'], phone: ['s'], party: ['s'], customerId: ['s'], address: ['s'], srcType: ['s'], srcId: ['s'], srcNo: ['s'], amount: ['n', '运费'], paid: ['b'], note: ['s'] } }
};
const DOC_TYPES = { in: ['采购入库', '生产入库', '组装入库', '拆卸入库', '退货入库', '销售退货', '农产品收购', '其他入库'], out: ['领料出库', '组装出库', '销售出库', '拆卸出库', '报损出库', '采购退货', '其他出库'] };
const DOC = { in: { col: 'stockDocs', prefix: 'RK', title: '入库单' }, out: { col: 'stockDocs', prefix: 'CK', title: '出库单' } };
const TRANSFER = { col: 'transferDocs', prefix: 'DB', title: '调拨单' };
const DEFAULT_WH = 'w1';

/* ================= 模块 / 权限 ================= */
const MODULES = { inventory: '库存管理', products: '商品管理', bom: '生产 / BOM', production: '生产制造', projects: '项目管理', dashboard: '工作台', sales: '销售管理', purchase: '采购管理', engineering: '工程结算', repairs: '维修工单', parties: '客户 / 供应商', finance: '财务管理', hr: '人事管理', reports: '统计报表', medical: '医疗器械（GSP）', shipping: '物流运费', agri: '农业 / 粮食收购' };
const DEMO = process.env.XERP_DEMO === '1';  // 在线演示，见 HTTP 服务部分的 DEMO_BLOCK
// 默认只开库存和商品；在线演示默认全开，方便别人看全部功能
const DEFAULT_MODULES = DEMO ? Object.keys(MODULES) : ['inventory', 'products'];
// [权限键, 名称, 所属模块]
const PERMS = [
  ['inv.view', '查看库存、出入库单与流水', 'inventory'], ['inv.in', '开入库单', 'inventory'], ['inv.out', '开出库单', 'inventory'],
  ['inv.check', '盘点录入（新建盘点单、录实盘数）', 'inventory'], ['inv.checkpost', '盘点审核（确认盘盈盘亏、调整库存）', 'inventory'], ['inv.void', '作废出入库单（冲回库存）', 'inventory'],
  ['inv.approve', '审核出入库单（开启审核后，审核通过才改库存）', 'inventory'],
['inv.print', '打印单据 / 盘点表', 'inventory'], ['tpl.edit', '修改打印模板', 'inventory'], ['inv.export', '导出数据', 'inventory'],
  ['inv.cost', '查看成本价（商品成本、库存金额、入库价与订单毛利）', 'inventory'],
  ['inv.price', '查看销售价与出库金额（不勾成本价也能按销售价开单）', 'inventory'],
  ['inv.backdate', '单据日期可选非当天（补录）', 'inventory'],
  ['inv.others', '查看 / 处理他人开的单据', 'inventory'], ['inv.transfer', '开调拨单（仓库之间移库）', 'inventory'],
  ['prod.view', '查看商品档案', 'products'], ['prod.edit', '新增 / 编辑商品', 'products'], ['prod.delete', '删除商品', 'products'],
  ['bom', '设置 BOM 物料清单、生产入库按 BOM 领料', 'bom'],
  ['production.view', '查看生产订单', 'production'], ['production.create', '从 BOM 创建生产订单', 'production'],
  ['production.issue', '生产订单领料', 'production'], ['production.complete', '生产订单完工入库', 'production'],
  ['production.others', '查看 / 处理他人生产订单', 'production'],
  ...['view:查看项目','create:新建项目','edit:维护项目与计划','approve:批准立项与计划','close:结项及重开','all:查看全部项目','task:分派任务','work:更新任务及报工','accept:验收任务','document:查看文档','download:下载原件','upload:上传文档','publish:发布图纸','cost:查看成本与利润','costedit:归集和分摊成本','costapprove:批准成本','export:导出项目报表'].map(x => { const [key, label] = x.split(':'); return ['project.' + key, label, 'projects']; }),
  ['dashboard', '工作台', 'dashboard'], ['sales', '销售管理（开单、编辑、退货）', 'sales'], ['sales.approve', '销售单审核（开启审核后批准/驳回）', 'sales'], ['purchase', '采购管理（开单、编辑、退货）', 'purchase'], ['purchase.approve', '采购单审核 / 反审核', 'purchase'],
  ...['view:查看总账与凭证','edit:维护科目与录入凭证','audit:审核凭证','post:凭证记账','close:会计期间结账'].map(x=>{const [k,n]=x.split(':');return ['gl.'+k,n,'finance'];}),
  ['purchase.request','采购申请（新建与提交）','purchase'], ['purchase.request.approve','采购申请审批（批准 / 驳回）','purchase'],
  ['parties', '客户 / 供应商管理', 'parties'], ['parties.all', '查看 / 管理全部客户（不勾则只看自己负责的客户）', 'parties'], ['finance', '财务管理', 'finance'],
  ['expense', '报销：提交、查看自己的报销单', 'finance'], ['exp.approve', '报销审批（查看全部报销单、批准 / 驳回）', 'finance'], ['exp.flow', '报销审批流程设置（指定各节点审核人与默认抄送人）', 'finance'], ['hr', '人事管理', 'hr'], ['reports', '统计报表', 'reports'], ['reports.all', '查看公司全量统计报表（不勾则只看本人业绩统计）', 'reports'],
  ['ship.view', '查看运单、快递账单与运费统计', 'shipping'], ['ship.edit', '登记运单（快递单号、称重）', 'shipping'],
  ['ship.rate', '维护快递公司与报价', 'shipping'], ['ship.bill', '导入快递账单、对账确认', 'shipping'],
  ...AGRI.permissions.map(([k,n])=>[k,n,'agri']),
  ['agri', '旧版农业权限（兼容原角色；请使用下方分项授权）', 'agri'],
  ...EA.permissions
];
const PERM_KEYS = PERMS.map(p => p[0]);
const PERM_MOD = Object.fromEntries(PERMS.map(p => [p[0], p[2]]));
const PERM_LABEL = Object.fromEntries(PERMS.map(p => [p[0], p[1]]));
const cleanPerms = a => AGRI.expandLegacy([...new Set((Array.isArray(a) ? a : []).filter(k => PERM_KEYS.includes(k)))]);

/* ---------- 角色 ---------- */
// 预置角色：首次启动写入，之后可在「角色管理」里修改、删除，也可新增自定义角色
const DEFAULT_ROLES = [
  ['r_wh_mgr', '仓库主管', '库存全部操作，含审核、作废、盘点审核、调拨、补录和查看金额', ['inv.view', 'inv.in', 'inv.out', 'inv.check', 'inv.checkpost', 'inv.void', 'inv.approve', 'inv.transfer', 'inv.print', 'inv.export', 'inv.cost', 'inv.price', 'inv.backdate', 'inv.others', 'prod.view', 'prod.edit', 'ship.view', 'ship.edit', 'ship.rate', 'ship.bill']],
  ['r_wh', '仓管员', '日常收发货：开入库单、出库单、调拨单并打印', ['inv.view', 'inv.in', 'inv.out', 'inv.transfer', 'inv.print', 'prod.view', 'ship.view', 'ship.edit']],
  ['r_in', '入库员', '只负责收货入库', ['inv.view', 'inv.in', 'inv.print', 'prod.view']],
  ['r_out', '出库员', '只负责发货 / 领料出库', ['inv.view', 'inv.out', 'inv.print', 'prod.view', 'ship.view', 'ship.edit']],
  ['r_check', '盘点员', '新建盘点单、录入实盘数（审核由主管完成）', ['inv.view', 'inv.check', 'inv.print', 'inv.others', 'prod.view']],
  ['r_prod', '商品专员', '维护商品档案（编码、规格、安全库存）', ['inv.view', 'prod.view', 'prod.edit']],
  ['r_acct', '成本会计', '查看全部单据与金额，导出对账', ['inv.view', 'inv.cost', 'inv.price', 'inv.export', 'inv.print', 'inv.others', 'prod.view', 'finance', 'reports', 'ship.view', 'ship.bill']],
  ['r_read', '只读查询', '只能查看和打印，不能改动库存', ['inv.view', 'inv.print', 'inv.export', 'inv.others', 'prod.view']],
  ['r_sales', '销售业务员', '只看自己负责的客户、开销售单与个人业绩报表', ['dashboard', 'sales', 'parties', 'prod.view', 'reports', 'expense']],
  ['r_staff', '业务员', '旧版「业务员」：全部业务功能（不含用户与数据管理）', PERM_KEYS.filter(k => !k.startsWith('ea.'))]
];
db.exec('CREATE TABLE IF NOT EXISTS roles (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, descr TEXT, perms TEXT NOT NULL, builtin INTEGER NOT NULL DEFAULT 0, sort INTEGER NOT NULL DEFAULT 0, created_at TEXT)');
try { db.exec('ALTER TABLE users ADD COLUMN role_id TEXT'); } catch (e) {}
if (!db.prepare('SELECT COUNT(*) AS n FROM roles').get().n) {
  const ins = db.prepare('INSERT INTO roles (id, name, descr, perms, builtin, sort, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)');
  DEFAULT_ROLES.forEach(([id, name, descr, perms], i) => ins.run(id, name, descr, JSON.stringify(perms), i, new Date().toISOString()));
}
if (!getMeta('expPerms', false)) {  // v2.1.4 升级：有「财务管理」权限的角色补上报销提交 / 审批
  for (const r of db.prepare('SELECT id, perms FROM roles').all()) {
    let ps; try { ps = JSON.parse(r.perms); } catch (e) { continue; }
    if (Array.isArray(ps) && ps.includes('finance')) db.prepare('UPDATE roles SET perms = ? WHERE id = ?').run(JSON.stringify([...new Set([...ps, 'expense', 'exp.approve'])]), r.id);
  }
  setMeta('expPerms', true);
}
if (!getMeta('bomPerm', false)) {  // v2.1.6 升级：能编辑商品的角色补上 BOM 权限（模块默认不启用，启用后才生效）
  for (const r of db.prepare('SELECT id, perms FROM roles').all()) {
    let ps; try { ps = JSON.parse(r.perms); } catch (e) { continue; }
    if (Array.isArray(ps) && ps.includes('prod.edit') && !ps.includes('bom')) db.prepare('UPDATE roles SET perms = ? WHERE id = ?').run(JSON.stringify([...ps, 'bom']), r.id);
  }
  setMeta('bomPerm', true);
}
if(!getMeta('agriGranular20261204',false)){
 for(const row of db.prepare('SELECT id,perms FROM roles').all()){let ps;try{ps=JSON.parse(row.perms||'[]');}catch{continue;}db.prepare('UPDATE roles SET perms=? WHERE id=?').run(JSON.stringify(AGRI.expandLegacy(ps)),row.id);}
 for(const row of db.prepare('SELECT id,perms FROM users WHERE perms IS NOT NULL').all()){let ps;try{ps=JSON.parse(row.perms);}catch{continue;}if(Array.isArray(ps))db.prepare('UPDATE users SET perms=? WHERE id=?').run(JSON.stringify(AGRI.expandLegacy(ps)),row.id);}
 setMeta('agriGranular20261204',true);
}
const roleById = db.prepare('SELECT * FROM roles WHERE id = ?');
const rolePerms = r => { try { return cleanPerms(JSON.parse(r.perms)); } catch (e) { return []; } };
// 旧账号迁移到角色：没有逐项权限的 → 业务员；有逐项权限的 → 找权限完全一致的角色，找不到就为其新建一个
for (const u of db.prepare("SELECT * FROM users WHERE role <> 'admin' AND role_id IS NULL").all()) {
  let rid = 'r_staff';
  if (u.perms != null) {
    let own = []; try { own = cleanPerms(JSON.parse(u.perms)); } catch (e) {}
    const key = [...own].sort().join();
    const hit = db.prepare('SELECT * FROM roles').all().find(r => [...rolePerms(r)].sort().join() === key);
    if (hit) rid = hit.id;
    else { rid = 'r' + Date.now().toString(36) + crypto.randomBytes(3).toString('hex'); db.prepare('INSERT INTO roles (id, name, descr, perms, sort, created_at) VALUES (?, ?, ?, ?, 99, ?)').run(rid, (u.name || u.username) + '的权限', '由旧账号权限迁移', JSON.stringify(own), new Date().toISOString()); }
  }
  db.prepare('UPDATE users SET role_id = ? WHERE id = ?').run(rid, u.id);
}
// v1.0.2：盘点拆分为「录入」和「审核」，原来能盘点的角色（预置盘点员除外）补上审核权限
if (getMeta('permsVersion', 1) < 2) {
  for (const r of db.prepare('SELECT * FROM roles').all()) {
    const p = rolePerms(r);
    if (p.includes('inv.check') && !p.includes('inv.checkpost') && r.id !== 'r_check') db.prepare('UPDATE roles SET perms = ? WHERE id = ?').run(JSON.stringify([...p, 'inv.checkpost']), r.id);
  }
  db.prepare("UPDATE roles SET descr = '新建盘点单、录入实盘数（审核由主管完成）' WHERE id = 'r_check'").run();
  setMeta('permsVersion', 2);
}
// v1.0.3：新增调拨权限，能同时开入库单和出库单的角色补上调拨
if (getMeta('permsVersion', 1) < 3) {
  for (const r of db.prepare('SELECT * FROM roles').all()) {
    const p = rolePerms(r);
    if (p.includes('inv.in') && p.includes('inv.out') && !p.includes('inv.transfer')) db.prepare('UPDATE roles SET perms = ? WHERE id = ?').run(JSON.stringify([...p, 'inv.transfer']), r.id);
  }
  setMeta('permsVersion', 3);
}
// v1.0.7：新增出入库单审核权限，能作废出入库单的角色补上审核
if (getMeta('permsVersion', 1) < 4) {
  for (const r of db.prepare('SELECT * FROM roles').all()) {
    const p = rolePerms(r);
    if (p.includes('inv.void') && !p.includes('inv.approve')) db.prepare('UPDATE roles SET perms = ? WHERE id = ?').run(JSON.stringify([...p, 'inv.approve']), r.id);
  }
  db.prepare("UPDATE roles SET descr = '库存全部操作，含审核、作废、盘点审核、调拨、补录和查看金额' WHERE id = 'r_wh_mgr' AND descr = '库存全部操作，含作废、盘点审核、调拨、补录和查看金额'").run();
  setMeta('permsVersion', 4);
}
// v2.0.3：新增物流运费模块，按原有职责补上运费权限（模块默认不启用，启用前这些权限不生效）
if (getMeta('permsVersion', 1) < 5) {
  for (const r of db.prepare('SELECT * FROM roles').all()) {
    const p = rolePerms(r), add = [];
    if (p.includes('inv.void')) add.push('ship.view', 'ship.edit', 'ship.rate', 'ship.bill');
    if (p.includes('inv.out')) add.push('ship.view', 'ship.edit');
    if (p.includes('finance')) add.push('ship.view', 'ship.bill');
    const next = [...new Set([...p, ...add])];
    if (next.length > p.length) db.prepare('UPDATE roles SET perms = ? WHERE id = ?').run(JSON.stringify(next), r.id);
  }
  setMeta('permsVersion', 5);
}
if (getMeta('permsVersion', 1) < 6) {
  for (const r of db.prepare('SELECT * FROM roles').all()) {
    if (r.id === 'r_sales') continue;
    const p = rolePerms(r), add = [];
    if (p.includes('parties') && !p.includes('parties.all')) add.push('parties.all');
    if (p.includes('reports') && !p.includes('reports.all')) add.push('reports.all');
    if ((p.includes('purchase') || p.includes('inv.in')) && !p.includes('agri')) add.push('agri');
    if (add.length) db.prepare('UPDATE roles SET perms = ? WHERE id = ?').run(JSON.stringify([...new Set([...p, ...add])]), r.id);
  }
  if (!db.prepare("SELECT 1 FROM roles WHERE id = 'r_sales'").get()) {
    db.prepare('INSERT OR IGNORE INTO roles (id, name, descr, perms, builtin, sort, created_at) VALUES (?, ?, ?, ?, 1, ?, ?)')
      .run('r_sales', '销售业务员', '只看自己负责的客户、开销售单与个人业绩报表', JSON.stringify(['dashboard', 'sales', 'parties', 'prod.view', 'reports', 'expense']), 8, new Date().toISOString());
  }
  setMeta('permsVersion', 6);
}
if (getMeta('permsVersion', 1) < 7) {
  for (const r of db.prepare('SELECT * FROM roles').all()) {
    const p = rolePerms(r);
    if (p.includes('inv.cost') && !p.includes('inv.price')) db.prepare('UPDATE roles SET perms = ? WHERE id = ?').run(JSON.stringify([...p, 'inv.price']), r.id);
  }
  setMeta('permsVersion', 7);
}
const rawPerms = u => { if (u.role === 'admin') return PERM_KEYS; const r = u.role_id && roleById.get(u.role_id); return r ? rolePerms(r) : []; };
function enabledModules() {
  const s = getMeta('settings', {});
  const m = s.modules;
  if (!Array.isArray(m) || !m.length) return DEFAULT_MODULES;
  if (!s.modulesCustom) {
    const set = new Set(m);
    if (set.has('sales') || set.has('inventory') || set.has('finance')) { set.add('engineering'); set.add('repairs'); }
    return [...set];
  }
  return m;
}
function canNegStock() {
  const s = getMeta('settings', {});
  if (s.allowNegativeStock) return true;
  if (Number(s.overTolerancePct || 0) >= 100) return true;
  if (!enabledModules().includes('inventory')) return true;
  return false;
}
// 实际生效的权限 = 账号权限 ∩ 已启用模块
const seesCost = P => P.has('inv.cost');
const seesSalePrice = P => ['inv.price', 'inv.cost', 'sales', 'purchase', 'finance', 'reports', 'dashboard'].some(k => P.has(k));
const seesPrice = seesSalePrice;
function maskProduct(ctx, p) {
  if (!p || typeof p !== 'object') return p;
  let out = p;
  if (!seesCost(ctx.perms)) {
    const { cost, ...rest } = out;
    out = rest.bom ? { ...rest, bom: rest.bom.map(({ price, ...l }) => l) } : rest;
  }
  if (!seesSalePrice(ctx.perms)) {
    const { price, ...rest } = out;
    out = rest;
  }
  return gap ? gap.maskCustom(ctx, out) : out;
}
function maskOrder(ctx, kind, o) {
  if (!o || !Array.isArray(o.items)) return o;
  const policy = kind === 'sales' && openApi?.fulfillmentPolicy(o);
  if (policy) o = { ...o, fulfillmentPolicy: policy };
  const hideCost = !seesCost(ctx.perms) || (get('projects', o.projectId)?.pmVersion && !pmCost(ctx));
  if ((kind === 'sales' || kind === 'salesReturn') && hideCost) {
    return { ...o, items: o.items.map(({ cost, ...i }) => i) };
  }
  if ((kind === 'purchase' || kind === 'purchaseReturn') && hideCost) {
    const { discount, landedCost, taxSummary, ...rest } = o;
    return {
      ...rest,
      items: o.items.map(({ price, uprice, cost, baseCost, freight, freightUnit, lineDiscount, tax, ...i }) => i),
    };
  }
  return o;
}
function maskStockDoc(ctx, o) {
  if (!o || !Array.isArray(o.items)) return o;
  const hideAllPrice = !!getMeta('settings', {}).hideStockDocPrice && ctx.user.role !== 'admin';
  const hideCost = hideAllPrice || !seesCost(ctx.perms) || (get('projects',o.projectId)?.pmVersion && !pmCost(ctx)), hideSale = hideAllPrice || !seesSalePrice(ctx.perms);
  if (!hideCost && !hideSale) return o;
  return {
    ...o,
    items: o.items.map(i => {
      const it = { ...i };
      if (hideCost) {
        delete it.price; delete it.uprice; delete it.cost; delete it.costCents;
        delete it.baseCost; delete it.freight; delete it.freightUnit;
        if (Array.isArray(it.mats)) it.mats = it.mats.map(({ cost, costCents, price, ...m }) => m);
      }
      if (hideSale) { delete it.sale; delete it.usale; }
      const purchase=['purchase','purchaseReturn'].includes(o.srcOrderKind)||['采购入库','采购退货'].includes(o.type);
      if(it.tax&&(purchase?hideCost:hideSale))delete it.tax;
      return it;
    })
  };
}
function maskTransfer(ctx, o) {
  if (!o || !Array.isArray(o.items) || seesCost(ctx.perms)) return o;
  return { ...o, items: o.items.map(({ cost, ...i }) => i) };
}
function maskCheckDoc(ctx, o) {
  if(o&&ctx.user.role!=='admin'&&o.creatorId!==ctx.user.id&&!ctx.perms.has('inv.others')&&!ctx.perms.has('inv.checkpost'))o={...o,lines:o.lines.filter(l=>!o.assignments?.[l.productId]||o.assignments[l.productId]===ctx.user.id)};
  if(o?.blind&&o.status==='盘点中'&&ctx.user.role!=='admin'&&!ctx.perms.has('inv.checkpost'))return {...o,lines:o.lines.filter(l=>!o.assignments?.[l.productId]||o.assignments[l.productId]===ctx.user.id||o.creatorId===ctx.user.id).map(({book,bookAtPost,cost,diff,reviewedCount,...l})=>l)};
  if (!o || !Array.isArray(o.lines) || seesCost(ctx.perms)) return o;
  return { ...o, lines: o.lines.map(({ cost, ...l }) => l) };
}
function maskEngJob(ctx, o) {
  if (!o || !Array.isArray(o.items) || seesCost(ctx.perms)) return o;
  return { ...o, items: o.items.map(({ cost, ...i }) => i) };
}
const maskCarrier = c => c && c.eo ? { ...c, eo: { ...c.eo, customerPwd: '', pwdSet: !!c.eo.customerPwd } } : c;
// 净化快递鸟返回的电子面单 HTML：剥离脚本、危险嵌入元素、内联事件属性与危险协议
function sanitizeLabelHtml(raw) {
  let s = String(raw || '');
  s = s.replace(/<\s*(script|iframe|object|embed|applet|base|form)\b[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, '');
  s = s.replace(/<\s*(script|iframe|object|embed|applet|base|form)\b[^>]*\/?>/gi, '');
  s = s.replace(/<\s*meta\b[^>]*http-equiv\s*=\s*["']?\s*refresh[^>]*>/gi, '');
  s = s.replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '');
  s = s.replace(/(href|src|action|formaction)\s*=\s*(["'])\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^"']*\2/gi, '$1=""');
  s = s.replace(/(href|src|action|formaction)\s*=\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^\s>]*/gi, '$1=""');
  return s;
}
function sanitizePrintSettings(settings) {
  if (!settings || typeof settings !== 'object') return settings;
  const out = { ...settings };
  if (out.printTpl && typeof out.printTpl === 'object') {
    const cleaned = {};
    for (const [k, v] of Object.entries(out.printTpl)) {
      if (!/^[a-zA-Z0-9_-]{1,32}$/.test(k) || !v || typeof v !== 'object') continue;
      const t = cleanTpl(v);
      if (t) cleaned[k] = t;
    }
    out.printTpl = cleaned;
  }
  if (out.printTplList && typeof out.printTplList === 'object') {
    const cleaned = {};
    for (const [k, arr] of Object.entries(out.printTplList)) {
      if (!/^[a-zA-Z0-9_-]{1,32}$/.test(k) || !Array.isArray(arr)) continue;
      cleaned[k] = arr.slice(0, 10).map(item => {
        if (!item || typeof item !== 'object') return null;
        const t = cleanTpl(item.tpl || item);
        return t ? { id: typeof item.id === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(item.id) ? item.id : uid(), name: str(item.name, 20) || '模板', tpl: t } : null;
      }).filter(Boolean);
    }
    out.printTplList = cleaned;
  }
  if (out.printTplActive && typeof out.printTplActive === 'object') {
    const cleaned = {};
    for (const [k, v] of Object.entries(out.printTplActive)) {
      if (/^[a-zA-Z0-9_-]{1,32}$/.test(k) && typeof v === 'string' && /^[A-Za-z0-9_.:-]{0,64}$/.test(v)) cleaned[k] = v;
    }
    out.printTplActive = cleaned;
  }
  return out;
}
function effectivePerms(u) { const mods = new Set(enabledModules()); return new Set(rawPerms(u).filter(k => mods.has(PERM_MOD[k]))); }
function canApprovePurchaseRequest(username) {
  const u=S.userByName.get(username);if(!u)return false;
  return !u.disabled && effectivePerms(u).has('purchase.request.approve');
}

/* ================= 演示数据 ================= */
function seed() {
  let s = 20261012;
  const rnd = () => { s |= 0; s = s + 0x6D2B79F5 | 0; let t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  const ri = (a, b) => a + Math.floor(rnd() * (b - a + 1));
  const pick = a => a[Math.floor(rnd() * a.length)];
  const phone = () => '1' + pick(['38', '39', '58', '86', '77', '35']) + String(ri(10000000, 99999999));
  const dayAgo = n => { const d = new Date(); d.setDate(d.getDate() - n); return fmtDate(d); };
  const P = [
    ['无线蓝牙耳机', '电子产品', '个', 89, 199], ['机械键盘', '电子产品', '个', 159, 329], ['27寸4K显示器', '电子产品', '台', 899, 1499],
    ['静音无线鼠标', '电子产品', '个', 35, 89], ['USB-C 扩展坞', '电子产品', '个', 120, 259], ['移动电源 20000mAh', '电子产品', '个', 65, 149],
    ['A4 复印纸', '办公用品', '箱', 95, 145], ['中性笔', '办公用品', '盒', 12, 25], ['文件收纳盒', '办公用品', '个', 18, 39],
    ['人体工学办公椅', '办公用品', '把', 420, 899], ['电动升降桌', '办公用品', '张', 980, 1899], ['LED 护眼台灯', '家居用品', '个', 55, 129],
    ['不锈钢保温杯', '家居用品', '个', 38, 89], ['静音加湿器', '家居用品', '台', 79, 179], ['空气净化器', '家居用品', '台', 650, 1299],
    ['精品咖啡豆 1kg', '食品饮料', '袋', 68, 138], ['有机绿茶礼盒', '食品饮料', '盒', 85, 188], ['天然矿泉水', '食品饮料', '箱', 18, 32],
    ['每日坚果礼盒', '食品饮料', '盒', 56, 118], ['进口干红葡萄酒', '食品饮料', '瓶', 120, 268]
  ];
  const W = [0.15, 1.1, 6.5, 0.1, 0.3, 0.45, 12.5, 0.3, 0.5, 18, 35, 0.9, 0.4, 1.6, 8, 1.05, 1.2, 9, 0.9, 1.4];  // 演示重量（kg / 基本单位）
  const products = P.map((p, i) => ({ id: 'p' + (i + 1), sku: 'SKU' + (1001 + i), name: p[0], category: p[1], unit: p[2], cost: p[3], price: p[4], stock: ri(30, 280), safety: ri(20, 40), weight: W[i], remark: '', createdAt: dayAgo(200) }));
  // 演示多单位：鼠标、中性笔、葡萄酒可按箱进出
  Object.assign(products[3], { units: [{ name: '箱', rate: 20 }] }); Object.assign(products[7], { units: [{ name: '箱', rate: 40 }] }); Object.assign(products[19], { units: [{ name: '箱', rate: 6 }] });
  products[2].stock = 8; products[9].stock = 12; products[14].stock = 0; products[19].stock = 15;
  const names = ['星辰科技有限公司', '蓝海贸易有限公司', '远航物流集团', '恒信商贸有限公司', '青松教育科技', '金桥实业有限公司', '云图数据服务', '和美家居连锁', '乐享餐饮管理', '启明管理咨询'];
  const people = ['张伟', '李娜', '王强', '刘洋', '陈静', '杨帆', '赵磊', '黄敏', '周杰', '吴芳', '徐鹏', '孙丽', '马超', '朱婷', '胡斌', '郭琳'];
  const cities = ['北京市朝阳区', '上海市浦东新区', '深圳市南山区', '杭州市西湖区', '广州市天河区', '成都市高新区', '南京市鼓楼区', '武汉市洪山区'];
  const customers = names.map((n, i) => ({ id: 'c' + (i + 1), name: n, contact: people[i], phone: phone(), email: 'contact' + (i + 1) + '@example.com', level: pick(LEVELS), address: pick(cities) + ri(1, 300) + '号', remark: '', createdAt: dayAgo(220) }));
  const suppliers = [['鼎盛电子供应链', '电子产品'], ['华泰办公用品厂', '办公用品'], ['美居家居制造', '家居用品'], ['绿源食品贸易', '食品饮料'], ['迅捷数码配件', '电子产品'], ['优选综合供应商', '综合']]
    .map((x, i) => ({ id: 's' + (i + 1), name: x[0], category: x[1], contact: people[10 + i], phone: phone(), email: 'sales' + (i + 1) + '@example.com', address: pick(cities) + ri(1, 300) + '号', remark: '', createdAt: dayAgo(230) }));
  const emp = [['林晓', '女', '销售部', '销售总监', 18000], ['陈浩', '男', '销售部', '销售经理', 12000], ['王悦', '女', '销售部', '销售专员', 7000], ['赵刚', '男', '采购部', '采购经理', 11000], ['孙倩', '女', '采购部', '采购专员', 6500],
    ['周磊', '男', '仓储部', '仓库主管', 8000], ['吴迪', '男', '仓储部', '仓管员', 5500], ['郑爽', '女', '财务部', '财务经理', 13000], ['冯雪', '女', '财务部', '会计', 7500], ['何平', '男', '行政部', '行政主管', 8500], ['许杰', '男', '技术部', 'IT 工程师', 14000], ['邓佳', '女', '销售部', '销售专员', 6800]];
  const employees = emp.map((e, i) => ({ id: 'e' + (i + 1), no: 'E' + (1001 + i), name: e[0], gender: e[1], dept: e[2], position: e[3], phone: phone(), salary: e[4], joinDate: dayAgo(ri(60, 1500)), status: i === 11 ? '试用期' : '在职' }));
  const sales = [], purchases = [], stockLogs = [], finance = [];
  const items = (priceKey, qmin, qmax) => {
    const n = ri(1, 3), used = new Set(), r = [];
    while (r.length < n) { const p = pick(products); if (used.has(p.id)) continue; used.add(p.id); r.push({ productId: p.id, qty: ri(qmin, qmax), price: p[priceKey], cost: p.cost }); }
    return r;
  };
  const t = () => pad(ri(8, 18)) + ':' + pad(ri(0, 59));
  for (let i = 0; i < 80; i++) {
    const age = ri(0, 178), date = dayAgo(age), its = items('price', 1, 15);
    const status = age > 20 ? (rnd() < .05 ? '已作废' : '已完成') : age > 6 ? pick(['已发货', '已完成']) : pick(['待发货', '待发货', '已发货']);
    const total = sum(its, x => x.qty * x.price);
    let received = status === '已完成' ? total : status === '已发货' ? pick([0, Math.round(total * .5), total]) : 0;
    if (status === '已完成' && age < 45 && rnd() < .3) received = Math.round(total * .4);
    const o = { id: 'so' + i, no: 'SO' + date.replace(/-/g, '') + String(i + 1).padStart(3, '0'), customerId: pick(customers).id, date, items: its, status, received, remark: '', createdAt: date };
    sales.push(o);
    if (received > 0) finance.push({ id: 'fs' + i, date: dayAgo(Math.max(0, age - ri(0, 6))), type: 'income', category: '销售收款', amount: received, method: pick(METHODS), ref: o.no, note: '' });
    if (status === '已发货' || status === '已完成') its.forEach((x, k) => stockLogs.push({ id: 'ls' + i + '_' + k, date: dayAgo(Math.max(0, age - 1)), time: t(), productId: x.productId, kind: '销售出库', qty: -x.qty, ref: o.no, note: '', operator: '周磊' }));
  }
  for (let i = 0; i < 26; i++) {
    const age = ri(0, 180), date = dayAgo(age), its = items('cost', 20, 80);
    const status = age > 10 ? '已入库' : pick(['待审核', '已审核']);
    const total = sum(its, x => x.qty * x.price);
    const paid = status === '已入库' ? (age > 30 ? total : pick([0, Math.round(total * .5), total])) : 0;
    const o = { id: 'po' + i, no: 'PO' + date.replace(/-/g, '') + String(i + 1).padStart(3, '0'), supplierId: pick(suppliers).id, date, items: its, status, paid, remark: '', createdAt: date };
    purchases.push(o);
    if (paid > 0) finance.push({ id: 'fp' + i, date: dayAgo(Math.max(0, age - ri(0, 5))), type: 'expense', category: '采购付款', amount: paid, method: '银行转账', ref: o.no, note: '' });
    if (status === '已入库') its.forEach((x, k) => stockLogs.push({ id: 'lp' + i + '_' + k, date: dayAgo(Math.max(0, age - 2)), time: t(), productId: x.productId, kind: '采购入库', qty: x.qty, ref: o.no, note: '', operator: '吴迪' }));
  }
  const salaryTotal = sum(employees, e => e.salary), now = new Date();
  for (let m = 5; m >= 0; m--) {
    const d0 = new Date(now.getFullYear(), now.getMonth() - m, 1), mk = d0.getFullYear() + '-' + pad(d0.getMonth() + 1);
    [['房租', 18000, 5], ['工资', salaryTotal, 10], ['水电', ri(1800, 3200), 15], ['办公费', ri(800, 2500), 18], ['营销推广', ri(3000, 9000), 20]].forEach(([c, a, d], k) => {
      const date = mk + '-' + pad(d);
      if (date <= today()) finance.push({ id: 'fe' + mk + k, date, type: 'expense', category: c, amount: a, method: '银行转账', ref: '', note: mk + ' ' + c });
    });
  }
  // 演示快递报价：一家按重量段（电商件常见），一家按首重 + 续重
  const zone = (name, provinces, extra) => ({ name, provinces, first: 1, firstFee: 0, addStep: 1, addFee: 0, bands: [], extra: 0, min: 0, ...extra });
  const bands = (...f) => [0.5, 1, 2, 3].map((upTo, i) => ({ upTo, fee: f[i] }));
  const carriers = [
    { id: 'k1', name: '中通快递', code: 'ZTO', enabled: true, step: 0.1, volDiv: 8000, pack: 0.1, insureRate: 0, insureMin: 0, tol: 0.5, remark: '演示报价，请按合同改成自己的价格', createdAt: dayAgo(200), zones: [
      zone('江浙沪', ['上海', '江苏', '浙江'], { bands: bands(2.8, 3.2, 4, 5), addFee: 1 }),
      zone('一区', ['安徽', '福建', '江西', '山东', '河南', '湖北', '湖南', '广东', '北京', '天津', '河北'], { bands: bands(3.2, 3.8, 5.5, 7.5), addFee: 2 }),
      zone('二区（其余省份）', [], { bands: bands(4, 5, 7.5, 10), addFee: 3 }),
      zone('偏远', ['新疆', '西藏'], { firstFee: 15, addFee: 12 })] },
    { id: 'k2', name: '顺丰速运', code: 'SF', enabled: true, step: 0.1, volDiv: 6000, pack: 0.1, insureRate: 0.5, insureMin: 1, tol: 0.5, remark: '演示报价', createdAt: dayAgo(200), zones: [
      zone('江浙沪', ['上海', '江苏', '浙江'], { firstFee: 13, addFee: 2 }),
      zone('其余省份', [], { firstFee: 18, addFee: 6 }),
      zone('偏远', ['新疆', '西藏'], { firstFee: 23, addFee: 15 })] }
  ];
  return { products, customers, suppliers, employees, sales, purchases, stockLogs, finance, carriers };
}
function sanitizeDocRecord(col, rec) {
  const r = { ...rec };
  if (typeof r.id !== 'string' || !/^[A-Za-z0-9_.:-]{1,80}$/.test(r.id)) r.id = uid();
  if (typeof r.no === 'string') r.no = r.no.replace(/[<>"'&]/g, '').slice(0, 64);
  if (typeof r.date === 'string' && r.date && !isDate(r.date)) r.date = '';
  if (col === 'shipLabels' && typeof r.html === 'string') r.html = sanitizeLabelHtml(r.html);
  return r;
}
function writeAll(data) {
  pmRestoring = true;
  openApi?.beginRestore();
  try {
  db.exec('DELETE FROM docs');
  for (const col of COLS) {
    const arr = Array.isArray(data[col]) ? data[col] : [];
    for (let i = arr.length - 1; i >= 0; i--) {
      const r = arr[i];
      if (!r || typeof r !== 'object') continue;
      put(col, sanitizeDocRecord(col, r));
    }
  }
  restoreEcommerce(data.ecommerce);
  ensureWh();
  ensureAccounts();
  ensureOrderFulfillment();
  // FIFO 成本层：清空旧数据，备份里有就恢复
  db.exec('DELETE FROM cost_layers');
  if (Array.isArray(data.costLayers)) {
    for (const cl of data.costLayers) {
      if (!cl || typeof cl.id !== 'string' || typeof cl.product_id !== 'string') continue;
      const qty = Number(cl.qty), unit = Number(cl.unit);
      if (!Number.isFinite(qty) || !Number.isFinite(unit)) continue;
      S.layerIns.run(str(cl.id, 64), str(cl.product_id, 64), str(cl.wh, 64) || DEFAULT_WH, str(cl.date, 20), qty, unit, str(cl.ref, 80), str(cl.created_at, 40) || new Date().toISOString());
    }
  }
  // 商品图片：备份里有就恢复，没有（演示数据、清空、旧版备份）就清掉
  db.exec('DELETE FROM images');
  const ins = db.prepare('INSERT OR REPLACE INTO images (id, mime, data, updated_at) VALUES (?, ?, ?, ?)');
  for (const i of Array.isArray(data.images) ? data.images : []) {
    if (!i || typeof i.id !== 'string' || !IMG_TYPES.includes(i.mime) || typeof i.data !== 'string') continue;
    const buf = Buffer.from(i.data, 'base64');
    if (buf.length && buf.length <= IMG_MAX && imgMime(buf) === i.mime) ins.run(i.id, i.mime, buf, new Date().toISOString());
  }
  if (pmReady) pmRestore(data.projectManagement);
  openApi?.restore(data.openApi);
  if (openApi) validateRestoredReservations();
  gap?.accounting?.validateRestore();
  } finally { pmRestoring = false; openApi?.endRestore(); }
}
// 保证有默认仓库，且每个商品都有分仓库存 p.wh（{仓库id: 数量}，合计等于 p.stock；旧数据全部归入默认仓库）
function ensureWh() {
  if (!get('warehouses', DEFAULT_WH)) put('warehouses', { id: DEFAULT_WH, code: 'W01', name: '主仓库', remark: '', createdAt: today() });
  for (const p of list('products')) {
    const w = p.wh && typeof p.wh === 'object' ? p.wh : null, total = w ? Object.values(w).reduce((s, n) => s + (+n || 0), 0) : null;
    if (w && total === (p.stock || 0)) continue;
    p.wh = w ? { ...w, [DEFAULT_WH]: (w[DEFAULT_WH] || 0) + (p.stock || 0) - total } : { [DEFAULT_WH]: p.stock || 0 };
    put('products', p);
  }
}
/* ---------- 资金账户：{ id, name, kind(方式), no, opening(期初余额), remark, off }；余额 = 期初 + 收入 - 支出 + 转入 - 转出 ---------- */
const ACCT_NAME = { 银行转账: '银行账户' };
const normalizeMethod = v => {
  const s = String(v || '').trim();
  if (!s) return '';
  return METHODS.find(m => m === s || m.toLowerCase() === s.toLowerCase()) || '';
};
function ensureAccounts() {
  const accts = list('accounts');
  const add = kind => { const a = { id: 'a' + uid(), name: ACCT_NAME[kind] || kind, kind, no: '', opening: 0, remark: '', createdAt: today() }; put('accounts', a); accts.push(a); return a; };
  if (!accts.length) {
    ['银行转账', '现金', '微信', '支付宝', 'GCash'].forEach(add);
    setMeta('gcashAcctSeeded', true);
  } else if (!getMeta('gcashAcctSeeded')) {
    if (!accts.some(a => a.kind === 'GCash' || String(a.name || '').trim().toLowerCase() === 'gcash')) add('GCash');
    setMeta('gcashAcctSeeded', true);
  }
  for (const f of list('finance')) {
    if (f.account && accts.some(a => a.id === f.account)) continue;
    const kind = normalizeMethod(f.method) || '银行转账';
    f.account = (accts.find(a => a.kind === kind) || add(kind)).id; f.method = kind;
    put('finance', f);
  }
}
// 收付款选账户：指定了账户就用它（停用的不行，除非是修改时原来的账户）；没指定按方式找第一个同类账户
function pickAccount(b, keep) {
  const accts = list('accounts'), id = str(b.account, 64);
  let a = id ? accts.find(x => x.id === id) || fail('资金账户不存在') : null;
  if (a && a.off && a.id !== keep) fail(`账户「${a.name}」已停用`);
  if (!a) {
    const m = normalizeMethod(b.method) || str(b.method, 30);
    a = (m && (accts.find(x => !x.off && x.name.toLowerCase() === m.toLowerCase()) || accts.find(x => !x.off && x.kind === m))) || accts.find(x => !x.off) || fail('请先在财务管理里添加资金账户');
  }
  return a;
}
const acctBalance = id => {
  const a = get('accounts', id); if (!a) return 0;
  return round2((a.opening || 0) + sum(list('finance').filter(f => f.account === id && !f.nonCash && f.category !== '固定资产折旧'), f => fxConvert(f.type === 'income' ? f.amount : -f.amount,FX.finance(fxSettings(),f),'CNY'))
    + sum(list('acctTransfers').filter(t => t.to === id), t => t.amount) - sum(list('acctTransfers').filter(t => t.from === id), t => t.amount));
};
function saveAccount(ctx, id) {
  const b = ctx.body, name = str(b.name, 30) || fail('请填写账户名称');
  const kind = normalizeMethod(b.kind) || fail('账户类型不正确');
  const opening = round2(Number(b.opening) || 0);
  return tx(() => {
    const all = list('accounts');
    if (all.some(a => a.name === name && a.id !== id)) fail('账户名称已存在');
    let a;
    if (id) {
      a = get('accounts', id) || fail('账户不存在', 404);
      if (b.off && !a.off && !all.some(x => x.id !== id && !x.off)) fail('至少要留一个启用的账户');
      Object.assign(a, { name, kind, no: str(b.no, 40), opening, remark: str(b.remark, 200), off: !!b.off });
    } else a = { id: 'a' + uid(), name, kind, no: str(b.no, 40), opening, remark: str(b.remark, 200), off: false, createdAt: today() };
    put('accounts', a); audit(ctx, (id ? '修改' : '新增') + '资金账户', name);
    return a;
  });
}
function deleteAccount(ctx, id) {
  return tx(() => {
    const a = get('accounts', id) || fail('账户不存在', 404);
    if (list('finance').some(f => f.account === id) || list('acctTransfers').some(t => t.from === id || t.to === id)) fail('该账户已有收支或转账记录，不能删除，可以停用');
    if (!list('accounts').some(x => x.id !== id && !x.off)) fail('至少要留一个启用的账户');
    del('accounts', id); audit(ctx, '删除资金账户', a.name);
  });
}
// 账户互转（取现、存现、提现到银行卡）：不算收入支出，只影响两个账户的余额
function addTransfer(ctx) {
  const b = ctx.body, amount = round2(Number(b.amount));
  if (!(amount > 0)) fail('金额必须大于 0');
  if (!isDate(b.date)) fail('日期格式不正确');
  return tx(() => {
    const from = pickAccount({ account: b.from || '-' }), to = pickAccount({ account: b.to || '-' });
    if (from.id === to.id) fail('转出和转入账户不能相同');
    const t = { id: uid(), date: b.date, from: from.id, to: to.id, amount, note: str(b.note), operator: ctx.user.name };
    put('acctTransfers', t); audit(ctx, '账户转账', `${from.name} → ${to.name} ${amount}`);
    return t;
  });
}
function deleteTransfer(ctx, id) {
  return tx(() => {
    const t = get('acctTransfers', id) || fail('记录不存在', 404);
    del('acctTransfers', id); audit(ctx, '删除转账', `${t.amount}`);
  });
}
/* ---------- 商品图片：前端压缩后以 data URL 上传，校验文件头，商品上记一个版本号 p.img 供前端判断有没有图、刷新缓存 ---------- */
const IMG_MAX = 800 * 1024, IMG_TYPES = ['image/jpeg', 'image/png', 'image/webp'];
function imgMime(b) {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length > 8 && b.readUInt32BE(0) === 0x89504e47 && b.readUInt32BE(4) === 0x0d0a1a0a) return 'image/png';
  if (b.length > 12 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return 'image/webp';
  return '';
}
function cleanPhotos(raw) {
  return (Array.isArray(raw) ? raw : []).slice(0, 4).map(photo => {
    if (typeof photo !== 'string' || photo.length > 800000) fail('照片格式或大小不正确');
    const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(photo);
    if (!m || imgMime(Buffer.from(m[2], 'base64')) !== m[1]) fail('照片必须为有效的 JPG、PNG 或 WebP 图片');
    return photo;
  });
}
function saveProductImage(ctx, id) {
  const m = /^data:image\/[a-z+]+;base64,([A-Za-z0-9+/=]+)$/.exec(String(ctx.body.data || '')) || fail('图片格式不正确');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > IMG_MAX) fail('图片太大（最大 800 KB），请换一张或压缩后再传');
  const mime = imgMime(buf) || fail('只支持 JPG、PNG、WebP 图片');
  return tx(() => {
    const p = get('products', id) || fail('商品不存在', 404);
    writeProductImage(ctx,p,mime,buf);
    return { img: p.img };
  });
}
function writeProductImage(ctx,p,mime,buf) {
  db.prepare('INSERT OR REPLACE INTO images (id, mime, data, updated_at) VALUES (?, ?, ?, ?)').run(p.id, mime, buf, new Date().toISOString());
  p.img = uid();
  delete p.imgSourceBatch;
  put('products', p);
  audit(ctx, '上传商品图片', p.name);
}
function deleteProductImage(ctx, id) {
  return tx(() => {
    const p = get('products', id) || fail('商品不存在', 404);
    db.prepare('DELETE FROM images WHERE id = ?').run(id);
    delete p.img; delete p.imgSourceBatch; put('products', p); audit(ctx, '删除商品图片', p.name);
  });
}
const RAW = Symbol('raw');  // 路由返回 { [RAW]: { type, body } } 时直接输出二进制
function getProductImage(ctx, id) {
  if (!['inv.view', 'prod.view', 'sales', 'purchase', 'dashboard', 'reports'].some(k => ctx.perms.has(k))) fail('没有权限查看商品', 403);
  if (!get('products',id)) fail('商品不存在', 404);
  const r = db.prepare('SELECT mime, data FROM images WHERE id = ?').get(id) || fail('这个商品没有图片', 404);
  return { [RAW]: { type: r.mime, body: Buffer.from(r.data) } };
}
const whName = id => (get('warehouses', id) || {}).name || '已删除仓库';
const whQty = (p, w) => round4((p.wh && p.wh[w]) || 0);
function pickWh(id) {
  id = str(id, 64) || DEFAULT_WH;
  get('warehouses', id) || fail('仓库不存在');
  return id;
}
function activeWh(id) {
  const wh=pickWh(id),w=get('warehouses',wh);
  if(w.archived||w.systemTransit)fail('仓库已停用或为系统在途仓',w.systemTransit?403:400);
  return wh;
}

/* ---------- 批次：{ id, productId, wh, no, prodDate, expDate, qty, inDate, ref } ---------- */
const batchesOf = (pid, wh) => list('batches').filter(b => b.productId === pid && b.wh === wh && b.qty > 0);
// 先到期先出（FEFO）：有效期早的先出，没有有效期的排最后，同有效期按入库先后
const fefo = (a, b) => (a.expDate || '9999-12-31').localeCompare(b.expDate || '9999-12-31') || (a.inDate || '').localeCompare(b.inDate || '') || a.id.localeCompare(b.id);
function addBatch(p, wh, qty, info, ref, date) {
  const no = str(info && info.no, 40) || ref || ('B' + (date || today()).replace(/-/g, ''));
  const prodDate = isDate(info && info.prodDate) ? info.prodDate : '';
  let expDate = isDate(info && info.expDate) ? info.expDate : '';
  if (!expDate && prodDate && p.shelfDays > 0) expDate = fmtDate(new Date(new Date(prodDate).getTime() + p.shelfDays * 864e5));
  const hit = list('batches').find(b => b.productId === p.id && b.wh === wh && b.no === no && (b.expDate || '') === expDate);
  const b = hit || { id: uid(), productId: p.id, wh, no, prodDate, expDate, qty: 0, inDate: date || today(), ref: ref || '' };
  b.qty += qty;
  put('batches', b);
  return { id: b.id, no: b.no, prodDate: b.prodDate, expDate: b.expDate, qty };
}
// 自动分配顺序：未过期的先到期先出 → 无有效期 → 已过期（过期货不应发给客户）；报损出库反过来，先出已过期的
function fefoOrder(list, kind) {
  const t = today(), expired = b => b.expDate && b.expDate < t;
  const ok = list.filter(b => !expired(b)).sort(fefo), bad = list.filter(expired).sort(fefo);
  return kind === '报损出库' ? [...bad, ...ok] : [...ok, ...bad];
}
function takeBatches(p, wh, qty, alloc, kind, prefer) {
  const out = [];
  if (alloc) {  // 冲回指定批次（作废入库单 / 调拨单）
    for (const a of alloc) {
      if (!a.id && a.no === '（无批次）') { out.push(a); continue; }
      const byId = get('batches', a.id);
      const b = byId && byId.productId === p.id && byId.wh === wh ? byId : list('batches').find(x => x.productId === p.id && x.wh === wh && x.no === a.no && (x.expDate || '') === (a.expDate || ''));
      if (!b || round4(b.qty-a.qty)<0) fail(`「${p.name}」批次 ${a.no} 已被领用，无法冲回`);
      b.qty = round4(b.qty-a.qty); b.qty ? put('batches', b) : del('batches', b.id);
      out.push({ ...a, id: b.id });
    }
    return out;
  }
  const allowExpiredSale = getMeta('settings', {}).allowExpiredBatchSale === true;
  const tToday = today();
  const available = batchesOf(p.id, wh);
  if (kind === '销售出库' && !allowExpiredSale && available.filter(b=>!b.expDate || b.expDate >= tToday).reduce((n,b)=>n+b.qty,0) + 1e-8 < qty) fail(`「${p.name}」未过期批次库存不足，不能销售出库`,409);
  if (kind === '销售出库' && !allowExpiredSale && prefer?.id && (get('batches',prefer.id)?.expDate||'9999-12-31') < tToday) fail('不能销售已过期批次',409);
  let left = qty;
  // 手动指定批次：先从这个批次扣，不够的再按先到期先出补
  if (prefer && prefer.id && left > 0) {
    const b = get('batches', prefer.id);
    if (b && b.productId === p.id && b.wh === wh && b.qty > 0) {
      const n = round4(Math.min(left, b.qty));
      b.qty = round4(b.qty - n); left = round4(left - n);
      b.qty > 0.0000001 ? put('batches', b) : del('batches', b.id);
      out.push({ id: b.id, no: b.no, prodDate: b.prodDate || '', expDate: b.expDate || '', qty: n, ...(b.expDate && b.expDate < tToday ? { expired: true } : {}) });
    }
  }
  for (const b of fefoOrder(batchesOf(p.id, wh), kind).filter(b=>kind !== '销售出库' || allowExpiredSale || !b.expDate || b.expDate >= tToday)) {
    if (!left) break;
    const n = Math.min(left, b.qty);
    b.qty -= n; left -= n;
    b.qty ? put('batches', b) : del('batches', b.id);
    out.push({ id: b.id, no: b.no, prodDate: b.prodDate || '', expDate: b.expDate || '', qty: n, ...(b.expDate && b.expDate < tToday ? { expired: true } : {}) });
  }
  if (left) out.push({ id: '', no: '（无批次）', expDate: '', qty: left });  // 批次账与库存不一致时不阻断出库
  const merged = [];
  for (const a of out) {
    const hit = a.id && merged.find(x => x.id === a.id);
    if (hit) hit.qty = round4(hit.qty + a.qty); else merged.push({ ...a });
  }
  return merged;
}
// 开启批次管理：现有各仓库存记为「期初」批次；关闭：清掉该商品的批次记录
/* ---------- 序列号：启用的商品一件一个号，出入库单 / 调拨单逐件登记，可追溯每一件的来龙去脉 ---------- */
// 记录 { id, sn, productId, status: 在库 / 已出库, wh, hist: [{ ref, kind, date, status, wh, party }] }，当前状态 = hist 最后一条
const serialsOf = pid => list('serials').filter(r => r.productId === pid);
function cleanSerials(p, raw, qty) {
  const a = (Array.isArray(raw) ? raw : String(raw || '').split(/[\s,，;；]+/)).map(x => str(x, 64)).filter(Boolean);
  if (new Set(a).size < a.length) fail(`「${p.name}」序列号有重复`);
  if (a.length !== qty) fail(`「${p.name}」数量 ${qty}，需要登记 ${qty} 个序列号（现在 ${a.length} 个）`);
  return a;
}
// 只校验不改动：入库的号不能已经在库，出库的号必须在这个仓库
function checkSerials(p, sns, qty, wh) {
  const map = new Map(serialsOf(p.id).map(r => [r.sn, r]));
  for (const sn of sns) {
    const r = map.get(sn);
    if (qty > 0 && r && r.status === '在库') fail(`「${p.name}」序列号 ${sn} 已在库（${whName(r.wh)}），不能重复入库`);
    if (qty < 0 && (!r || r.status !== '在库' || r.wh !== wh)) fail(`「${p.name}」序列号 ${sn} ${!r ? '不存在' : r.status !== '在库' ? '已出库' : '不在' + whName(wh)}`);
  }
}
function moveSerials(p, qty, wh, { serials, undo, ref, kind, date, party }) {
  if (undo) {  // 作废冲回：撤掉本单写入的那一步
    const hit = serialsOf(p.id).filter(r => { const h = r.hist[r.hist.length - 1]; return h && h.ref === undo && (qty < 0 ? h.status === '在库' && r.wh === wh : h.status === '已出库'); });
    if (hit.length < Math.abs(qty)) fail(`「${p.name}」本单登记的序列号有 ${Math.abs(qty) - hit.length} 个已经变动过（例如已出库），不能作废`);
    for (const r of hit.slice(0, Math.abs(qty))) {
      r.hist.pop();
      const h = r.hist[r.hist.length - 1];
      if (!h) { del('serials', r.id); continue; }
      r.status = h.status; r.wh = h.wh; put('serials', r);
    }
    return;
  }
  if (!serials) fail(`「${p.name}」启用了序列号管理，只能用出入库单或调拨单变动库存，并逐件登记序列号`);
  checkSerials(p, serials, qty, wh);
  const map = new Map(serialsOf(p.id).map(r => [r.sn, r]));
  const status = qty > 0 ? '在库' : '已出库';
  for (const sn of serials) {
    const r = map.get(sn) || { id: uid(), sn, productId: p.id, hist: [] };
    r.hist.push({ ref, kind, date: date || today(), status, wh, party: str(party, 100) });
    r.status = status; r.wh = wh; put('serials', r);
  }
}
function setBatchMode(p, on) {
  if (on) for (const [w, q] of Object.entries(p.wh || {})) { if (q > 0 && !batchesOf(p.id, w).length) addBatch(p, w, q, { no: '期初' }, '', today()); }
  else for (const b of list('batches').filter(b => b.productId === p.id)) del('batches', b.id);
}

/* ================= 用户 / 会话 ================= */
function hashPwd(pwd, salt = crypto.randomBytes(16).toString('hex')) { return { salt, hash: crypto.scryptSync(String(pwd), salt, 64).toString('hex') }; }
function checkPwd(u, pwd) {
  const a = Buffer.from(hashPwd(pwd, u.salt).hash, 'hex'), b = Buffer.from(u.hash || '', 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
const roleName = u => u.role === 'admin' ? '管理员' : ((u.role_id && roleById.get(u.role_id)) || {}).name || '未分配角色';
const publicUser = u => ({ id: u.id, username: u.username, name: u.name, role: u.role, roleId: u.role === 'admin' ? 'admin' : u.role_id, roleName: roleName(u), perms: rawPerms(u), createdAt: u.created_at, lastLogin: u.last_login });
// roleId 为 'admin' 表示管理员，否则为角色 id
function pickRole(roleId) {
  if (roleId === 'admin') return { role: 'admin', roleId: null };
  if (!roleId || !roleById.get(roleId)) fail('请选择有效的角色');
  return { role: 'user', roleId };
}
function createUser({ username, name, roleId, password }) {
  username = str(username, 32);
  if (!/^[A-Za-z0-9_.-]{2,32}$/.test(username)) fail('用户名需为 2-32 位字母、数字或 _ . -');
  if (String(password || '').length < 6) fail('密码至少 6 位');
  if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(username)) fail('用户名已存在');
  const { salt, hash } = hashPwd(password), id = uid();
  const r = pickRole(roleId);
  db.prepare('INSERT INTO users (id, username, name, role, role_id, salt, hash, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(id, username, str(name, 32) || username, r.role, r.roleId, salt, hash, new Date().toISOString());
  return id;
}
function authUser(req) {
  const m = /^Bearer\s+([0-9a-f]{64})$/.exec(req.headers.authorization || '');
  if (!m) return null;
  const s = db.prepare('SELECT * FROM sessions WHERE token = ?').get(m[1]);
  if (!s || s.expires < Date.now()) return null;
  const u = S.userById.get(s.user_id);
  return u ? Object.assign(u, { token: m[1] }) : null;
}
const loginFails = new Map();
function login(ctx, body) {
  const f = loginFails.get(ctx.ip) || { n: 0, t: 0 };
  if (f.n >= 10 && Date.now() - f.t < 10 * 60e3) fail('登录失败次数过多，请 10 分钟后再试', 429);
  const u = S.userByName.get(str(body.username, 32));
  if (!u || !checkPwd(u, body.password)) { loginFails.set(ctx.ip, { n: f.n + 1, t: Date.now() }); fail('用户名或密码错误，请核对账号与大小写，仍无法登录请联系管理员重置密码', 401); }
  loginFails.delete(ctx.ip);
  const token = crypto.randomBytes(32).toString('hex');
  db.prepare('DELETE FROM sessions WHERE expires < ?').run(Date.now());
  db.prepare('INSERT INTO sessions (token, user_id, expires) VALUES (?, ?, ?)').run(token, u.id, Date.now() + config.sessionDays * 864e5);
  db.prepare('UPDATE users SET last_login = ? WHERE id = ?').run(new Date().toISOString(), u.id);
  audit({ user: u, ip: ctx.ip }, '登录');
  return { token, user: publicUser(u) };
}

/* ================= 业务逻辑 ================= */
function addLog(ctx, productId, kind, qty, ref = '', note = '', date = '', extra = {}) {
  const d = new Date();
  put('stockLogs', { id: uid(), date: date || today(), time: pad(d.getHours()) + ':' + pad(d.getMinutes()), productId, kind, qty, ref, note, operator: ctx.user.name, ...(ctx.projectId ? {projectId:ctx.projectId}:{}), ...extra });
}
const fifoOn = () => (getMeta('settings', {}).costMethod || 'avg') === 'fifo';
/* ---------- 先进先出（FIFO）成本层：每个商品、每个仓库各自一队入库成本，出库从最早一层开始结转 ---------- */
function addCostLayer(p, wh, qty, unit, ref = '', date = '') {
  if (!(qty > 0)) return;
  S.layerIns.run(uid(), p.id, wh || DEFAULT_WH, date || today(), round4(qty), unit, str(ref, 60), new Date().toISOString());
}
function takeCostLayers(p, wh, qty, matchUnit, centCost = false) {
  const rows = S.layerAll.all(p.id, wh || DEFAULT_WH).map(r => ({ ...r, left: r.qty }));
  let remain = qty, total = 0; const terms = [];
  const take = r => {
    if (remain <= 1e-9 || r.left <= 1e-9) return;
    const n = Math.min(remain, r.left);
    total += n * r.unit; if (centCost) terms.push([n, r.unit]);
    remain = round4(remain - n);
    r.left = round4(r.left - n);
  };
  if (matchUnit != null && Number.isFinite(+matchUnit)) rows.filter(r => Math.abs(r.unit - +matchUnit) < 1e-6).forEach(take);
  rows.forEach(take);
  rows.forEach(r => {
    if (r.left === r.qty) return;
    if (r.left <= 1e-9) S.layerDel.run(r.rowid); else S.layerUpd.run(r.left, r.rowid);
  });
  if (remain > 1e-9) total += remain * (p.cost || 0);  // 旧数据没有成本层时按当前成本兜底
  if (centCost && remain > 1e-9) terms.push([remain, p.cost || 0]);
  return { total, ...(centCost ? { costCents: productionCents(terms) } : {}) };
}
function refreshFifoCost(p, fallback) {
  const stock = p.stock || 0;
  if (stock <= 0) { p.cost = fallback != null ? fallback : p.cost || 0; return; }
  const { q, v } = S.layerSum.get(p.id);
  const missing = Math.max(0, stock - q);
  p.cost = (v + missing * (fallback != null ? fallback : p.cost || 0)) / stock;
}
function rebuildCostLayers(p) {
  S.layerClear.run(p.id);
  const byWh = {};
  for (const [w, q] of Object.entries(p.wh || {})) if (q > 0) byWh[w] = (byWh[w] || 0) + q;
  const covered = sum(Object.values(byWh), x => x);
  if ((p.stock || 0) > covered) byWh[DEFAULT_WH] = (byWh[DEFAULT_WH] || 0) + (p.stock - covered);
  for (const [w, q] of Object.entries(byWh)) addCostLayer(p, w, q, p.cost || 0, 'FIFO 启用');
}
function rebuildAllCostLayers() { list('products').forEach(rebuildCostLayers); }
/**
 * 所有库存变动的唯一入口，按设置的成本口径核算：
 * - 移动加权平均（默认）：入库带单价 price 时重算加权成本；出库按当前成本计价；冲回入库传 reversePrice 按原价减掉
 * - 先进先出 FIFO：入库记一层成本，出库从最早一层开始结转；reversePrice 优先冲减相同单价的成本层
 * 流水上记录本次计价单价 cost 与变动后的单位成本 costAfter，收发存报表据此计算金额
 * 成本按商品整体核算（不分仓库）；数量同时记到仓库 wh 上；FIFO 成本层按仓库分别记录
 * 启用批次的商品：入库按 batch（{ no, prodDate, expDate }）或 alloc（批次列表，冲回 / 调拨用）入批次；出库按 alloc 冲回指定批次，否则先到期先出
 * 返回 { unit: 计价单价, alloc: 本次涉及的批次 }
 */
function moveStock(ctx, p, qty, kind, ref = '', note = '', { price, reversePrice, date, wh = DEFAULT_WH, batch, alloc, serials, undo, preferBatch, voided, centCost = false, allowNeg = false } = {}) {
  qty = round4(qty);
  const warehouse=get('warehouses',wh);
  if(warehouse?.systemTransit && ctx.uxTransitId!==warehouse.transferId)fail('系统在途仓只能通过对应调拨处理',403);
  safeScaled(qty,10000,'库存数量');
  if (qty < 0) openApi?.guardStock(ctx, p, wh, -qty);
  const before = round4(p.stock || 0), cost0 = p.cost || 0, after = round4(before + qty);
  safeScaled(after,10000,'库存数量');safeScaled(round4(whQty(p,wh)+qty),10000,'仓库数量');
  safeScaled(after*(price??cost0),100,'库存金额');
  if (!p.wh) p.wh = { [DEFAULT_WH]: before };
  if (qty < 0 && !allowNeg && !canNegStock() && round4(whQty(p, wh) + qty) < 0) fail(`「${p.name}」在${whName(wh)}库存不足（需 ${-qty}，现有 ${whQty(p, wh)}）`);
  if (p.serial && qty) moveSerials(p, qty, wh, { serials, undo, ref, kind, date, party: note });
  const fifo = fifoOn();
  let unit = cost0, costCents;
  if (qty > 0) {
    const priced = price != null && Number.isFinite(+price);
    if (priced) unit = +price;
    if (fifo) addCostLayer(p, wh, qty, unit, ref, date);
    // Unit costs can be smaller than 0.0001 yuan. Round money at aggregation boundaries, never here.
    if (priced) p.cost = before <= 0 || after <= 0 ? unit : (before * cost0 + qty * unit) / after;
  } else if (qty < 0) {
    if (fifo) {
      const t = takeCostLayers(p, wh, -qty, reversePrice, centCost);
      if (centCost) costCents = t.costCents;
      unit = t.total / -qty;
    } else if (reversePrice != null) {
      unit = +reversePrice;
      if (after > 0) p.cost = Math.max(0, (before * cost0 + qty * unit) / after);
    }
  }
  p.stock = after;
  p.wh[wh] = round4(whQty(p, wh) + qty);
  if (fifo && qty) refreshFifoCost(p, unit);
  let used;
  if (p.batch && qty) {
    if (qty > 0) used = alloc ? alloc.map(a => addBatch(p, wh, a.qty, a, ref, date)) : [addBatch(p, wh, qty, batch, ref, date)];
    else used = takeBatches(p, wh, -qty, alloc, kind, preferBatch);
  }
  put('products', p);
  if (centCost) costCents ??= productionCents([[Math.abs(qty), unit]]);
  addLog(ctx, p.id, kind, qty, ref, note, date, { ...(centCost ? { costCents } : {}), cost: unit, costAfter: p.cost, wh, ...(used ? { batches: used.map(({ no, expDate, qty }) => ({ no, expDate, qty })) } : {}), ...(p.serial && serials ? { serials } : {}), ...(voided ? { voided: true } : {}) });
  if (qty < 0 && ctx.reservationOwner?.type === 'sale') openApi.consumeReservation(ctx, p, wh, -qty);
  if (qty < 0 && ctx.reservationOwner?.type === 'production') pmConsumeReservations(ctx, p, wh, -qty);
  return { unit, alloc: used, ...(centCost ? { costCents } : {}) };
}
function nextNo(C) {
  const k = C.prefix + today().replace(/-/g, ''), counters = getMeta('counters', {});
  let n = counters[k] || 0, no;
  do { n++; no = k + String(n).padStart(3, '0'); } while (S.noExists.get(C.col, no));
  counters[k] = n; setMeta('counters', counters);
  return no;
}
function autoSku() {
  const prefix = 'P' + today().replace(/-/g, '') + '-';
  const used = new Set(list('products').map(p => p.sku));
  let n = 1;
  while (used.has(prefix + String(n).padStart(3, '0'))) n++;
  return prefix + String(n).padStart(3, '0');
}
function clean(col, body) {
  const v = {};
  for (const [k, [t, label]] of Object.entries(ENTITY[col].fields)) {
    if (!(k in body)) continue;
    if (t === 'n') { const n = Number(body[k]); if (!Number.isFinite(n) || n < 0) fail((label || k) + '必须是非负数字'); v[k] = safeScaled(round2(n),100,label || k); }
    else if (t === 'p') { const n = Number(body[k]); if (!Number.isFinite(n) || n < 0) fail((label || k) + '必须是非负数字'); v[k] = safeScaled(round4(n),10000,label || k); }
    else if (t === 'b') v[k] = body[k] === true || body[k] === 1 || body[k] === '1';
    else if (t === 'd') { const s = str(body[k], 20); if (s && !isDate(s)) fail((label || k) + '格式不正确'); v[k] = s; }
    else if (t === 'w') { const n = Number(body[k] || 0); if (!Number.isFinite(n) || n < 0 || n > 100000) fail((label || k) + '必须是 0 ~ 100000 的数字（kg）'); v[k] = round3(n); }
    else if (t === 'z') { const s = str(body[k], 40), d = parseSize(s); if (s && !d) fail('包装尺寸格式应为 长×宽×高（厘米），例如 30×20×15'); v[k] = d ? d.join('×') : ''; }
    else v[k] = str(body[k], 500);
  }
  return v;
}
const allParties = ctx => ctx.user.role === 'admin' || ctx.perms.has('parties.all');
function actorOwn(ctx,id,name){
  if(id)return id===ctx.user.id;
  if(!name||name!==ctx.user.name)return false;
  return db.prepare('SELECT COUNT(*) n FROM users WHERE name=?').get(name).n===1;
}
function canSeeCustomer(c, ctx) {
  if (!c) return false;
  if (ctx.openApp) return ctx.openCustomerIds.has(c.id);
  if (allParties(ctx)) return true;
  return c.ownerId === ctx.user.id || (!c.ownerId && c.creatorId === ctx.user.id) || (!c.ownerId && !c.creatorId && actorOwn(ctx,null,c.ownerName));
}
function isOwnOrder(o, ctx) {
  if (!o) return false;
  return o.creatorId === ctx.user.id || (!o.creatorId && (actorOwn(ctx,null,o.creator||o.handler)));
}
function userDept(u) {
  if (!u) return '';
  const emps = list('employees');
  const e = emps.find(x => x.userId === u.id)
    || emps.find(x => x.username && x.username === u.username)
    || emps.find(x => x.status !== '离职' && x.name === u.name)
    || emps.find(x => x.name === u.name);
  return (e && e.dept) || '';
}
function resolvePersonUser(userId, nameOrUser) {
  const active = db.prepare('SELECT id, username, name FROM users WHERE disabled = 0').all();
  if (userId) {
    const u = active.find(x => x.id === userId || x.username === userId);
    if (u) return u;
  }
  const q = String(nameOrUser || '').trim();
  if (!q) return null;
  const emp = list('employees').find(e => e.userId && (e.name === q || e.username === q));
  if (emp) {
    const u = active.find(x => x.id === emp.userId);
    if (u) return u;
  }
  return active.find(x => x.username === q) || active.find(x => x.name === q) || null;
}
function canAccessDelivery(rec, ctx) {
  if (allParties(ctx)) return true;
  if (!rec) return false;
  if (rec.creatorId && rec.creatorId === ctx.user.id) return true;
  if (rec.customerId && canSeeCustomer(get('customers', rec.customerId), ctx)) return true;
  return false;
}
function saveEntity(ctx, col, id, noTx = false) {
  const E = ENTITY[col] || fail('接口不存在', 404), v = clean(col, ctx.body);
  if (col === 'products') {
    if('category' in v)v.category=categoryName(v.category,true);
    if (!seesCost(ctx.perms)) delete v.cost;
    else if (!id && ctx.body && ctx.body.costCurrency && ctx.body.costCurrency !== 'CNY') {
      const cur = String(ctx.body.costCurrency).trim().toUpperCase();
      if (cur !== 'PHP') fail('不支持的期初成本币种');
      const rate = Number(getMeta('settings', {}).currency?.cnyToPhp);
      if (!(rate > 0)) fail('请先在系统设置中配置人民币与菲律宾比索汇率后再选 PHP 录入期初成本价');
      if (Number(v.cost) > 0) v.cost = round4(Number(v.cost) / rate);
    }
    if (!seesSalePrice(ctx.perms)) delete v.price;
  }
  const run = () => {
    const rec = id ? (get(col, id) || fail(E.name + '不存在', 404)) : null;
    if (col === 'customers') {
      if (rec && !canSeeCustomer(rec, ctx)) fail('只能查看和修改自己负责的客户', 403);
      if (allParties(ctx)) {
        if ('ownerId' in v) {
          const u = v.ownerId ? S.userById.get(v.ownerId) : null;
          v.ownerName = u ? u.name : str(v.ownerName, 32);
        }
      } else {
        delete v.ownerId; delete v.ownerName;
      }
    }
    if (col === 'deliveries') {
      if (rec && !canAccessDelivery(rec, ctx)) fail('只能修改自己负责的配送记录', 403);
      const nextCustId = 'customerId' in v ? v.customerId : (rec && rec.customerId) || '';
      const customer = nextCustId ? get('customers', nextCustId) || fail('客户不存在', 404) : null;
      if (customer && !canSeeCustomer(customer, ctx)) {
        fail('只能为自己负责的客户登记配送', 403);
      }
    }
    const r = { ...(rec || {}), ...v };
    uxCleanMaster(ctx, col, r, rec);
    if (col === 'products' && gap) r.customValues = gap.cleanCustom(ctx, ctx.body, rec);
    if (col === 'deliveries' && !rec) {
      r.creatorId = ctx.user.id;
      r.creator = ctx.user.name;
    }
    if (col === 'employees') {
      if ('userId' in ctx.body) {
        const wantUid = str(ctx.body.userId, 64);
        if (wantUid) {
          const u = db.prepare('SELECT id, username, name FROM users WHERE id = ? AND disabled = 0').get(wantUid) || fail('所选登录账号不存在或已停用');
          if (list('employees').some(e => e.id !== id && e.userId === u.id)) fail('该登录账号已关联其他员工');
          r.userId = u.id; r.username = u.username; r.name = u.name;
        } else {
          delete r.userId; delete r.username;
        }
      } else if (r.userId) {
        const u = db.prepare('SELECT id, username, name FROM users WHERE id = ? AND disabled = 0').get(r.userId);
        if (u) { r.username = u.username; r.name = u.name; }
      }
    }
    if (col === 'customers' && !rec) {
      r.creatorId = ctx.user.id;
      r.creator = ctx.user.name;
      if (!allParties(ctx)) { r.ownerId = ctx.user.id; r.ownerName = ctx.user.name; }
      else if (r.ownerId && !r.ownerName) { const u = S.userById.get(r.ownerId); if (u) r.ownerName = u.name; }
    }
    for (const [k, l] of Object.entries(E.required)) if (!r[k]) fail('请填写' + l);
    if (r.licenseExp && !isDate(r.licenseExp)) fail('许可证有效期格式应为 YYYY-MM-DD');
    if (col === 'products') {
      if (!r.sku) {
        if (rec) fail('商品编码不能为空');
        r.sku = autoSku();
      }
      const others = list('products').filter(p => p.id !== id);
      if (others.some(p => codesOf(p).some(code=>code.toLowerCase()===r.sku.toLowerCase()))) fail('商品编码已存在');
      if (!rec && ctx.body.unit==null) r.unit=getMeta('settings',{}).defaultUnit||'个';
      if(!r.unit||!String(r.unit).trim())fail('请在商品档案填写基本单位后保存');
      if (rec && rec.unit && r.unit !== rec.unit && productBaseUnitUsed(rec)) fail('基本单位已经使用过，不能修改；如需调整请新建商品');
      if (ctx.body.whBins && typeof ctx.body.whBins === 'object' && !Array.isArray(ctx.body.whBins)) {
        const cleanBins = {};
        for (const [wid, code] of Object.entries(ctx.body.whBins)) {
          const w = str(wid, 64), c = str(code, 80);
          if (w && c) cleanBins[w] = c;
        }
        r.whBins = cleanBins;
      } else if (rec && rec.whBins) {
        r.whBins = rec.whBins;
      }
      r.units = cleanUnits('units' in ctx.body ? ctx.body.units : (rec && rec.units) || [], r.unit || '个');
      const unitNames = new Set([r.unit || '个', ...r.units.map(u => u.name)]);
      for (const [k, label] of [['buyUnit', '默认采购单位'], ['saleUnit', '默认销售单位']]) {
        if (r[k] && !unitNames.has(r[k])) fail(`${label}「${r[k]}」不在该商品的单位设置里`);
      }
      const mine = [r.barcode, ...r.units.map(u => u.barcode)].filter(Boolean), used = new Set(others.flatMap(codesOf));
      if (new Set(mine).size < mine.length) fail('条码重复：商品条码和各单位条码不能相同');
      if (mine.some(c => used.has(c)||others.some(p=>p.sku?.toLowerCase()===c.toLowerCase()))) fail('条码已被其他商品使用');
      r.stock = rec ? rec.stock : r.dec ? round4(r.stock || 0) : Math.round(r.stock || 0);
      r.wh = rec ? rec.wh : undefined;
      r.safety = r.dec ? round4(r.safety || 0) : Math.round(r.safety || 0);
      r.shelfDays = Math.round(r.shelfDays || 0);
      if (r.regExp && !isDate(r.regExp)) fail('注册证有效期格式应为 YYYY-MM-DD');
      if (rec && rec.stock !== 0) r.cost = rec.cost;  // 有库存时成本由成本口径自动计算
      if (rec && !!rec.batch !== !!r.batch) setBatchMode(r, r.batch);
      if (r.serial && !(rec && rec.serial)) {
        if (rec && rec.stock) fail('开启序列号管理需要先把库存清零（例如出库或盘点为 0），之后用入库单逐件登记序列号入库');
        if (!rec && r.stock > 0) fail('启用序列号的商品不能直接填期初库存，请建好后用入库单逐件登记序列号');
      }
      if (rec && rec.serial && !r.serial) serialsOf(r.id).filter(x => x.status === '在库').forEach(x => del('serials', x.id));  // 关闭后不再跟踪在库的号
    }
    if (col === 'employees' && !r.no) {
      const nos = new Set(list('employees').map(e => e.no));
      let n = 1001 + nos.size; while (nos.has('E' + n)) n++;
      r.no = 'E' + n;
    }
    if (col === 'employees') {
      const nat = str(r.nationality, 32) || '中国大陆';
      r.nationality = nat;
      if (r.idCard) {
        const rawId = String(r.idCard).trim();
        if (nat === '中国大陆') {
          if (!/^\d{15}$|^\d{17}[\dX]$/i.test(rawId)) fail('身份证号格式不正确，应为 15 位或 18 位（海外员工请先切换国籍/地区）');
          r.idCard = rawId.toUpperCase();
        } else {
          if (!/^[A-Za-z0-9\-\s]{4,32}$/.test(rawId)) fail('海外证件号格式不正确（支持 4～32 位字母、数字、连字符或空格）');
          r.idCard = rawId.toUpperCase();
        }
      }
      if (r.birthday && !isDate(r.birthday)) fail('出生日期格式应为 YYYY-MM-DD');
      if (r.payType && !['月薪', '日薪'].includes(r.payType)) fail('计薪方式仅支持月薪或日薪');
      if (r.payCycle && !['月结', '周结', '半月结'].includes(r.payCycle)) fail('发薪周期仅支持月结、周结或半月结');
      const cur = str(r.payCurrency, 8).toUpperCase() || (nat === '菲律宾' && fxSettings().currency ? 'PHP' : 'CNY');
      if (!['CNY', 'PHP'].includes(cur)) fail('工资币种仅支持 CNY 或 PHP');
      if (cur === 'PHP' && !fxSettings().currency) fail('使用 PHP 发薪请先在系统设置配置汇率');
      r.payCurrency = cur;
    }
    if (!rec) { r.id = uid(); r.createdAt = today(); }
    if (col === 'employees' && ctx.body.account && ctx.body.account.create) {
      if (ctx.user.role !== 'admin') fail('只有管理员可以在人事管理中联动创建登录账号', 403);
      if (DEMO) fail('在线演示环境不能创建登录账号', 403);
      if (r.userId) fail('该员工已经关联了系统登录账号');
      const ac = ctx.body.account;
      let roleId = str(ac.roleId, 64);
      if (roleId === '__new__' || (ac.newRole && typeof ac.newRole === 'object' && !roleId)) {
        const nr = ac.newRole || {};
        const rName = str(nr.name, 20) || fail('请填写新角色名称');
        if (rName === '管理员') fail('「管理员」是系统保留名称');
        if (db.prepare('SELECT id FROM roles WHERE name = ?').get(rName)) fail('角色名称已存在');
        const perms = cleanPerms(nr.perms);
        if (!perms.length) fail('请至少为新角色勾选一项权限');
        roleId = 'r' + uid();
        db.prepare('INSERT INTO roles (id, name, descr, perms, sort, created_at) VALUES (?, ?, ?, ?, 50, ?)')
          .run(roleId, rName, str(nr.descr, 100), JSON.stringify(perms), new Date().toISOString());
      }
      const userId = createUser({ username: ac.username, name: r.name, roleId, password: ac.password });
      r.userId = userId;
      r.username = str(ac.username, 32);
      audit(ctx, '员工联动开号', `${r.name}（${r.username}）`);
    }
    const init = !rec && col === 'products' ? r.stock : 0;
    if (!rec && col === 'products') { r.stock = 0; r.wh = { [DEFAULT_WH]: 0 }; }
    put(col, r);
    if (init > 0) moveStock(ctx, r, init, '期初库存', '', '新建商品', { price: r.cost || 0, wh: pickWh(ctx.body.wh), batch: { no: '期初' } });
    audit(ctx, (rec ? '修改' : '新增') + E.name, r.name);
    return col === 'products' ? maskProduct(ctx, r) : r;
  };
  return noTx ? run() : tx(run);
}
function deleteEntity(ctx, col, id) {
  const E = ENTITY[col] || fail('接口不存在', 404);
  return tx(() => {
    const rec = get(col, id) || fail(E.name + '不存在', 404);
    if (col === 'customers' && !canSeeCustomer(rec, ctx)) fail('只能删除自己负责的客户', 403);
    if (col === 'deliveries' && !canAccessDelivery(rec, ctx)) fail('只能删除自己负责的配送记录', 403);
    const refs = [];
    if (col === 'products') {
      const add = (label, arr) => arr.forEach(o => refs.push(`${label} ${o.no || o.id}`));
      add('固定套餐',list('kits').filter(o=>o.items?.some(i=>i.productId===id)));
      add('报价单', list('quotations').filter(o=>(o.items||[]).some(i=>i.productId===id)));
      add('采购申请', list('purchaseRequests').filter(o=>(o.items||[]).some(i=>i.productId===id)));
      add('销售单', list('sales').filter(o => (o.items || []).some(i => i.productId === id)));
      add('采购单', list('purchases').filter(o => (o.items || []).some(i => i.productId === id)));
      add('销售退货单', list('salesReturns').filter(o => (o.items || []).some(i => i.productId === id)));
      add('采购退货单', list('purchaseReturns').filter(o => (o.items || []).some(i => i.productId === id)));
      add('出入库单', list('stockDocs').filter(o => (o.items || []).some(i => i.productId === id)));
      add('盘点单', list('checkDocs').filter(o => (o.lines || []).some(l => l.productId === id)));
      add('调拨单', list('transferDocs').filter(o => (o.items || []).some(i => i.productId === id)));
      add('生产订单', list('productionOrders').filter(o => o.productId === id || (o.bomSnapshot || []).some(l => l.productId === id)));
      add('粮食收购单', list('grainDocs').filter(o => o.productId === id));
      add('商品物料表',list('products').filter(p=>p.bom?.some(l=>l.productId===id)));
      add('外协单',list('outsourceOrders').filter(o=>o.productId===id||o.materials?.some(m=>m.productId===id)));
      add('维修配件',list('repairOrders').filter(o=>o.parts?.some(m=>m.productId===id)));
    } else if (col === 'customers') {
      list('quotations').filter(o=>o.customerId===id).forEach(o=>refs.push('报价单 '+o.no));
      list('deliveries').filter(o => o.customerId === id).forEach(o => refs.push('配送记录 ' + (o.no || o.id)));
      list('sales').filter(o => o.customerId === id).forEach(o => refs.push(`销售单 ${o.no || o.id}`));
      list('salesReturns').filter(o => o.customerId === id).forEach(o => refs.push(`销售退货单 ${o.no || o.id}`));
      list('purchases').filter(o => o.supplierId === id).forEach(o => refs.push(`采购单 ${o.no || o.id}`));
      list('purchaseReturns').filter(o => o.supplierId === id).forEach(o => refs.push(`采购退货单 ${o.no || o.id}`));
      db.prepare('SELECT name FROM ec_shops WHERE customer_id=?').all(id).forEach(s => refs.push('电商店铺 ' + s.name));
    } else if (col === 'suppliers') {
      list('purchases').filter(o => o.supplierId === id).forEach(o => refs.push(`采购单 ${o.no || o.id}`));
      list('purchaseReturns').filter(o => o.supplierId === id).forEach(o => refs.push(`采购退货单 ${o.no || o.id}`));
    }
    if(['customers','suppliers'].includes(col)){
      for(const k of ['partyPayments','contracts','grainDocs','engJobs','repairOrders','outsourceOrders','finance','contractConfirmations']){
        for(const o of list(k))if([o.partyId,o.customerId,o.supplierId,o.stationId].includes(id)||o.splits?.some(x=>x.customerId===id))refs.push((o.no||k+' '+o.id));
      }
    }
    if (refs.length) {
      const preview = refs.slice(0, 5).join('、') + (refs.length > 5 ? ` 等共 ${refs.length} 张单据` : '');
      fail(`该${E.name}已被单据引用，无法删除：${preview}`);
    }
    if(col==='products' && (rec.stock||Object.values(rec.wh||{}).some(Boolean)||list('stockLogs').some(l=>l.productId===id)))fail('商品有库存或出入库流水，请到商品管理停用，保留历史记录',409);
    if(col==='employees' && (list('attendance').some(a=>a.empId===id) || list('payrolls').some(p=>p.items?.some(i=>i.empId===id)) || list('leaves').some(l=>l.empId===id) || list('repairOrders').some(r=>r.technicianId===id || !r.technicianId && r.technician===rec.name))) fail('员工已有考勤、工资、请假或维修记录，不能删除，请将状态改为离职',409);
    let delUserName = '';
    if (col === 'employees' && ctx.query && ctx.query.get('delUser') === '1' && rec.userId) {
      if (ctx.user.role !== 'admin') fail('只有管理员可以同步删除关联登录账号', 403);
      if (rec.userId === ctx.user.id) fail('不能删除当前正在登录的账号');
      const u = S.userById.get(rec.userId);
      if (u) {
        if (u.role === 'admin' && S.adminCount.get().n <= 1) fail('系统至少需要保留一个管理员，无法同步删除关联账号');
        db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
        delUserName = u.username;
      }
    }
    del(col, id);
    if (col === 'products') setBatchMode(rec, false);
    audit(ctx, '删除' + E.name, rec.name + (delUserName ? `（同步删除账号 ${delUserName}）` : ''));
  });
}
/* ---------- 订单分批执行：发货 / 入库统一生成关联出入库单，订单只记录已执行数量 ---------- */
function linkedOrderDocs(o, kind, pending = false, excludeDocId = null) {
  const dir = kind === 'sales' ? 'out' : 'in';
  return list('stockDocs').filter(d => d.id !== excludeDocId && d.srcOrderId === o.id && d.dir === dir && (d.status === '正常' || pending && d.status === '待审核'));
}
function orderFulfilledByProduct(o, kind, pending = false, excludeDocId = null) {
  const out = {};
  for (const d of linkedOrderDocs(o, kind, pending, excludeDocId)) for (const i of d.items || []) {
    const pid = i.bundleProductId || i.productId;
    const addQty = i.bundleProductId ? (+i.bundleQty || 0) : (+i.qty || 0);
    if (!(pid in out)) out[pid] = { qty: 0, value: 0, serials: [], batches: [] };
    out[pid].qty = round4(out[pid].qty + addQty);
    const unitCost = Number.isFinite(+i.cost) ? +i.cost : (+i.price || 0);
    out[pid].value += (+i.qty || 0) * unitCost;
    if (i.serials) out[pid].serials.push(...i.serials);
    if (i.batches) out[pid].batches.push(...i.batches);
  }
  return out;
}
function orderRemainingByProduct(o, kind, pending = true) {
  if (!o) return {};
  if (kind === 'sales' && ['已发货', '已完成'].includes(o.status) || kind === 'purchase' && o.status === '已入库') return {};
  const had = {};
  o.items.forEach(i => { had[i.productId] = round4((had[i.productId] || 0) + i.qty); });
  const done = orderFulfilledByProduct(o, kind, pending), out = {};
  for (const [pid, qty] of Object.entries(had)) out[pid] = round4(Math.max(0, qty - ((done[pid] || {}).qty || 0)));
  return out;
}
function orderFulfilledByLine(o, kind, pending = false, excludeDocId = null) {
  const out=o.items.map(()=>({qty:0,value:0,serials:[],batches:[]})),legacy=[];
  const add=(k,i,qty,offset=0,valQty=qty)=>{
    const r=out[k];r.qty=round4(r.qty+qty);r.value+=valQty*(i.cost??i.price??0);
    r.serials.push(...(i.serials||[]).slice(offset,offset+qty));
    let skip=offset,left=qty;for(const b of i.batches||[]){const start=Math.min(skip,b.qty);skip-=start;const take=Math.min(left,b.qty-start);if(take>0){r.batches.push({...b,qty:take});left=round4(left-take);}}
  };
  for(const doc of linkedOrderDocs(o,kind,pending,excludeDocId))for(const i of doc.items||[]){
    const k=i.sourceLineId?o.items.findIndex(l=>l.lineId===i.sourceLineId):i.sourceLine;
    if(i.bundleProductId){
      if(Number.isInteger(k)&&o.items[k]?.productId===i.bundleProductId)add(k,i,+i.bundleQty||0,0,+i.qty||0);
      continue;
    }
    if(Number.isInteger(k)&&o.items[k]?.productId===i.productId)add(k,i,i.qty);else legacy.push(i);
  }
  // Old documents without line references retain their former sequential allocation.
  for(const i of legacy){let left=i.qty;const indexes=o.items.flatMap((l,k)=>l.productId===i.productId?[k]:[]);
    for(const [n,k]of indexes.entries()){const take=n===indexes.length-1?left:Math.min(left,Math.max(0,o.items[k].qty-out[k].qty));if(take>0)add(k,i,take,i.qty-left);left=round4(left-take);}
  }
  return out;
}
function orderLineRemaining(o, kind) {
  if(o.earlyClosed||kind==='sales'&&['已发货','已完成'].includes(o.status)||kind==='purchase'&&o.status==='已入库')return o.items.map(()=>0);
  const done=orderFulfilledByLine(o,kind,true);return o.items.map((i,k)=>i.lineClosed?0:round4(Math.max(0,i.qty-done[k].qty)));
}
function orderTolerancePct(b) {
  const sPct = getMeta('settings', {}).overTolerancePct;
  if (sPct != null && Number.isFinite(Number(sPct))) return Math.max(0, Math.min(100, Number(sPct)));
  return 0;
}
function syncOrderFulfillment(o, kind) {
  const C = ORD[kind];
  if (!o || !C || o.status === '已作废') return;
  const done = orderFulfilledByLine(o, kind, false);
  const withPend = orderFulfilledByLine(o, kind, true);
  const totalDone = Object.values(done).reduce((s, d) => s + (d.qty || 0), 0);
  let all = true, changed = false;
  o.items.forEach((i, idx) => {
    const d = done[idx], take = d.qty;
    const ptake = round4(Math.max(0,withPend[idx].qty-take));
    if (i.fulfilledQty !== take) { i.fulfilledQty = take; changed = true; }
    if (ptake > 0) { if (i.pendingQty !== ptake) { i.pendingQty = ptake; changed = true; } }
    else if ('pendingQty' in i) { delete i.pendingQty; changed = true; }
    if (take > 0 && d.qty > 0) { const c = d.value / d.qty; if (i.cost !== c) { i.cost = c; changed = true; } }
    if (take > 0 && d.serials && d.serials.length) { const sn = [...new Set(d.serials)]; if (JSON.stringify(i.serials || []) !== JSON.stringify(sn)) { i.serials = sn; changed = true; } }
    if (take > 0 && d.batches && d.batches.length) { if (JSON.stringify(i.batches || []) !== JSON.stringify(d.batches)) { i.batches = d.batches; changed = true; } }
    for(const field of ['serials','batches'])if((!take||!d[field]?.length)&&field in i){delete i[field];changed=true;}
    if (!take && i.cost!=null) { i.cost=null; changed=true; }
    if (i.lineClosed && round4(take) <= 1e-6) { delete i.lineClosed; delete i.lineClosedDocId; changed = true; }
    if (ptake > 1e-6) all = false;
    if (!i.lineClosed && round4(take) < round4(i.qty)) all = false;
  });
  if (totalDone <= 1e-6) all = false;
  if (o.earlyClosed) {
    if (totalDone > 0.0001 && !o.items.some(i => (i.pendingQty || 0) > 1e-6)) all = true;
    else if (totalDone <= 0.0001) { delete o.earlyClosed; delete o.earlyClosedAt; delete o.earlyClosedBy; delete o.earlyCloseNote; changed = true; }
  }
  if (kind === 'sales') {
    if (all && (o.status === '待发货' || (!needOrderApprove('sales') && o.status === '待审核'))) { o.status = '已发货'; changed = true; }
    else if (!all && ['已发货', '已完成'].includes(o.status)) { o.status = '待发货'; changed = true; }
  } else {
    if (all && (o.status === '已审核' || (!needOrderApprove('purchase') && o.status === '待审核'))) { o.status = '已入库'; changed = true; }
    else if (!all && o.status === '已入库') { o.status = '已审核'; changed = true; }
  }
  if (changed) put(C.col, o);
}
function syncSourceOrder(ctx, doc) {
  if (!doc || !doc.srcOrderId) return;
  const kind = doc.srcOrderKind || (doc.dir === 'out' ? 'sales' : 'purchase');
  if (kind !== 'sales' && kind !== 'purchase') return;
  const C = ORD[kind], o = C && get(C.col, doc.srcOrderId);
  if (o) {
    syncOrderFulfillment(o, kind);
    if (kind === 'purchase' && doc.status === '正常') {
      const freshPo = get('purchases', o.id) || o;
      notifyLinkedSalesOnPurchaseArrival(ctx, freshPo, doc);
    }
  }
}
function ensureOrderFulfillment() {
  const seen = new Set();
  for (const d of list('stockDocs')) {
    if (!d.srcOrderId) continue;
    const kind = d.srcOrderKind || (d.dir === 'out' ? 'sales' : 'purchase');
    if (kind !== 'sales' && kind !== 'purchase') continue;
    const key = kind + '|' + d.srcOrderId;
    if (seen.has(key)) continue;
    seen.add(key);
    const C = ORD[kind], o = C && get(C.col, d.srcOrderId);
    if (o) syncOrderFulfillment(o, kind);
  }
}
function validateSourceItems(o, kind, items, allowOver = false, excludeDocId = null) {
  const ordered = {};
  (o.items || []).forEach(i => { ordered[i.productId] = round4((ordered[i.productId] || 0) + (+i.qty || 0)); });
  const used = orderFulfilledByProduct(o, kind, true, excludeDocId);
  const external = kind === 'sales' && openApi?.fulfillmentPolicy(o);
  const pct = external ? 0 : orderTolerancePct({ allowOver });
  const rejectExternalOver = () => { if (external) throw new (require('./open-api').ApiError)('EXTERNAL_ORDER_OVER_DELIVERY', '电商订单不允许超量出库', 409); };
  const byLine=orderFulfilledByLine(o,kind,true,excludeDocId),lineNeed=new Map();
  for(const i of items){
    const k=i.sourceLineId?o.items.findIndex(l=>l.lineId===i.sourceLineId):i.sourceLine;
    if(k==null)continue;
    const matchPid = i.bundleProductId || i.productId;
    const matchQty = i.bundleProductId ? (+i.bundleQty || 0) : i.qty;
    if(!Number.isInteger(k)||o.items[k]?.productId!==matchPid)fail('履约来源行不匹配');
    lineNeed.set(k,round4((lineNeed.get(k)||0)+matchQty));
  }
  for(const [k,qty]of lineNeed){const line=o.items[k];if(line.lineClosed&&!excludeDocId)fail(`来源第 ${k+1} 行已差额结案，不能再次${kind==='sales'?'发货':'入库'}`,409);const max=round4(line.qty*(1+pct/100));if(round4(byLine[k].qty+qty)>max){rejectExternalOver();fail(`来源第 ${k+1} 行累计数量超过该行${pct?'容差上限':'未执行数量'}`);}}
  const need = {};
  items.forEach(i => {
    const pid = i.bundleProductId || i.productId;
    const q = i.bundleProductId ? (+i.bundleQty || 0) : (+i.qty || 0);
    need[pid] = round4((need[pid] || 0) + q);
  });
  for (const [pid, q] of Object.entries(need)) {
    const p = get('products', pid), ord = ordered[pid] || 0, did = (used[pid] && used[pid].qty) || 0;
    const maxTotal = pct > 0 ? round4(ord * (1 + pct / 100)) : ord;
    if (round4(did + q) > maxTotal) {
      rejectExternalOver();
      if (pct > 0) fail(`「${p ? p.name : pid}」累计数量 ${round4(did + q)} 超过订单容差上限 ${maxTotal}（允许超${kind === 'sales' ? '发' : '收'} ${pct}%），请先修改订单`);
      fail(`「${p ? p.name : pid}」本次数量 ${round4(q)} 超过订单未执行数量 ${round4(Math.max(0, ord - did))}`);
    }
  }
}
function orderLineEffectiveBasePrice(o, line) {
  if (!line) return 0;
  if (line.tax) return (line.tax.inventoryCents ?? line.tax.grossCents)/100/line.qty;
  const qty = +line.qty || 0;
  if (!(qty > 0)) return +line.price || 0;
  const lineGross = qty * (+line.price || 0) - (+line.lineDiscount || 0);
  const grossTotal = itemsTotal(o);
  const disc = +o.discount || 0;
  const ratio = disc > 0 && grossTotal > 0 ? Math.max(0, (grossTotal - disc) / grossTotal) : 1;
  return round6(Math.max(0, lineGross * ratio) / qty);
}
function createOrderFulfillment(ctx, kind, o, b) {
  const dir = kind === 'sales' ? 'out' : 'in';
  if(!ctx.perms.has('inv.'+dir))fail('订单履约需要'+(dir==='out'?'出库':'入库')+'权限',403);
  if (kind === 'sales' && o.status === '待审核' && !needOrderApprove('sales')) { o.status = '待发货'; put('sales', o); }
  if (kind === 'purchase' && o.status === '待审核' && !needOrderApprove('purchase')) { o.status = '已审核'; put('purchases', o); }
  if (kind === 'sales' && o.status !== '待发货') fail(`销售单当前状态为「${o.status}」，不能发货`);
  if(kind==='purchase'&&o.demandWh&&b.wh&&o.demandWh!==b.wh)fail('请入库到申请指定的需求仓库');
  if (kind === 'purchase' && o.status !== '已审核') fail(`采购单当前状态为「${o.status}」，不能入库`);
  const remLine = orderLineRemaining(o, kind);
  const raw = Array.isArray(b.items) && b.items.length ? b.items : o.items.map((i, k) => {
    if (remLine[k] <= 0) return null;
    const p = get('products', i.productId); if (!p) return null;
    const unit = i.unit || p.unit, rate = unit === p.unit ? 1 : ((p.units || []).find(u => u.name === unit) || {}).rate || 1;
    let qty = remLine[k] / rate, useUnit = unit;
    if (!p.dec && !Number.isInteger(qty)) { qty = remLine[k]; useUnit = p.unit; }
    return { line:k, productId:i.productId, unit:useUnit, qty, serials:(b.serials || {})[k] || [], batchNo:((b.batches || {})[i.productId] || {}).no || '', prodDate:((b.batches || {})[i.productId] || {}).prodDate || '', expDate:((b.batches || {})[i.productId] || {}).expDate || '' };
  }).filter(Boolean);
  if (!raw.length) fail('没有可执行的商品数量');
  const items = raw.map(x => {
    const p = get('products', x.productId) || fail('商品不存在或已删除');
    const sourceIndex = Number.isInteger(x.line) ? x.line : o.items.filter(i=>i.productId===x.productId).length===1 ? o.items.findIndex(i=>i.productId===x.productId) : -1;
    const line = o.items[sourceIndex];
    if (!line || line.productId !== x.productId) fail('履约来源行不匹配');
    const unit = String(x.unit||'').trim() || line && line.unit || p.unit;
    const l = unitQty(p, { qty:x.qty, unit });
    const hasAdj = line && (line.lineDiscount || o.discount || line.tax);
    const baseOrderPrice = hasAdj ? orderLineEffectiveBasePrice(o, line) : (line ? (+line.price || 0) : kind === 'sales' ? (p.price || 0) : (p.cost || 0));
    const unitPrice = round6((!hasAdj && line && unit === line.unit && line.uprice != null ? +line.uprice : baseOrderPrice * (l.rate || 1)));
    return { productId:p.id, sourceLine:sourceIndex, unit, qty:l.uqty || l.qty, ...(l.rate ? { rate:l.rate, uqty:l.uqty } : {}),
      ...(kind === 'sales' ? { sale:unitPrice } : { price:unitPrice }), note:'',
      ...(x.batchNo ? { batchNo:str(x.batchNo, 40), prodDate:isDate(x.prodDate) ? x.prodDate : '', expDate:isDate(x.expDate) ? x.expDate : '' } : {}),
      ...(Array.isArray(x.serials) && x.serials.length ? { serials:x.serials } : {}) };
  });
  validateSourceItems(o, kind, items.map(i => ({ ...i, qty:i.qty * (i.rate || 1) })), !!b.allowOver);
  // #94 固定套餐销售发货自动展开为子商品扣减库存，保持来源行追溯
  const finalItems = kind === 'sales' ? items.flatMap(it => {
    const p = get('products', it.productId);
    if (!p || !p.isBundle || !Array.isArray(p.bom) || !p.bom.length) return [it];
    const bQty = round4(it.qty * (it.rate || 1));
    const bTotalSale = round2(it.qty * (+it.sale || 0));
    const comps = p.bom.map(bm => ({ comp: get('products', bm.productId), bomQty: round4(Number(bm.qty) || 0) })).filter(c => c.comp && c.bomQty > 0);
    if (!comps.length) fail(`固定套餐「${p.name}」未配置有效子商品 BOM`);
    return comps.map((c, idx) => {
      const cq = round4(bQty * c.bomQty);
      return {
        productId: c.comp.id, sourceLine: it.sourceLine, unit: c.comp.unit, qty: cq,
        sale: idx === 0 && cq > 0 ? round6(bTotalSale / cq) : 0,
        bundleProductId: p.id, bundleName: p.name, bundleQty: idx === 0 ? bQty : 0, bundleBomQty: c.bomQty,
        note: `套餐展开：${p.name} × ${bQty}`,
      };
    });
  }) : items;
  const party = (getParty(kind === 'sales' ? 'customers' : 'suppliers', o[kind === 'sales' ? 'customerId' : 'supplierId']) || {}).name || '';
  const extPolicy = kind === 'sales' ? openApi?.fulfillmentPolicy(o) : null;
  return saveStockDoc({ ...ctx, body: { dir, type:kind === 'sales' ? '销售出库' : '采购入库', date:b.date || today(), wh:b.wh || o.demandWh || (extPolicy ? extPolicy.warehouseId : (o.ecommerceOrderId ? o.wh : undefined)), party,
    handler:o.handler, remark:'来源订单 ' + o.no, items: finalItems, srcOrderId:o.id, srcOrderKind:kind, allowOver: !!b.allowOver } }, true);
}
function cleanPaymentMeta(m) {
  if (!m || typeof m !== 'object') return null;
  const out = {};
  if (m.channel) out.channel = str(m.channel, 20);
  if (m.outTradeNo) out.outTradeNo = str(m.outTradeNo, 40);
  if (m.providerTradeNo) out.providerTradeNo = str(m.providerTradeNo, 64);
  if (m.env) out.env = str(m.env, 16);
  if (m.paidAt) out.paidAt = str(m.paidAt, 40);
  if (m.amount != null && Number.isFinite(Number(m.amount))) out.amount = round2(Number(m.amount));
  if (m.outRefundNo) out.outRefundNo = str(m.outRefundNo, 40);
  if (m.providerRefundNo) out.providerRefundNo = str(m.providerRefundNo, 64);
  return Object.keys(out).length ? out : null;
}
function listOrders(ctx, kind) {
  const C = ORD[kind] || fail('接口不存在', 404);
  const q = ctx.query || new URLSearchParams();
  const checkoutId = str(q.get('checkoutId'), 64);
  const refundRequestId = str(q.get('refundRequestId'), 64);
  const no = str(q.get('no'), 64);
  const all = allParties(ctx);
  const sc = userStoreScope(ctx);
  return list(C.col).filter(o => {
    if (sc && !sc.has(o.storeId || o.wh)) return false;
    if(!pmBusinessVisible(ctx,o))return false;
    if ((kind === 'sales' || kind === 'salesReturn') && !all && !isOwnOrder(o, ctx) && !canSeeCustomer(get('customers', o.customerId), ctx)) return false;
    if (checkoutId && o.checkoutId !== checkoutId) return false;
    if (refundRequestId && o.refundRequestId !== refundRequestId) return false;
    if (no && o.no !== no) return false;
    return true;
  }).map(o => maskOrder(ctx, kind, o));
}
function cleanPurchaseSteps(rawSteps) {
  if (!Array.isArray(rawSteps)) return [];
  const out = [];
  for (const st of rawSteps.slice(0, 8)) {
    if (!st || typeof st !== 'object') continue;
    const name = str(st.name, 30) || `第 ${out.length + 1} 级签字`;
    const rawList = Array.isArray(st.approvers) ? st.approvers : String(st.approvers || '').split(/[,，\s]+/);
    const approvers = [...new Set(rawList.map(x => str(x, 32)).filter(u => u && S.userByName.get(u)))].slice(0, 20);
    if (!approvers.length) continue;
    out.push({ name, approvers, mode: st.mode === 'any' ? 'any' : 'all', status: '待审批', acted: [] });
  }
  return out;
}
function cleanPurchaseFlow(raw) {
  if (!raw || typeof raw !== 'object') return { enabled: false, steps: [], cc: [] };
  const steps = cleanPurchaseSteps(raw.steps).map(s => ({ name: s.name, approvers: s.approvers, mode: s.mode }));
  const rawCc = Array.isArray(raw.cc) ? raw.cc : String(raw.cc || '').split(/[,，\s]+/);
  const cc = [...new Set(rawCc.map(x => str(x, 32)).filter(u => u && S.userByName.get(u)))].slice(0, 20);
  return { enabled: !!raw.enabled && steps.length > 0, steps, cc };
}
function buildPurchaseApproval(b, isNew) {
  const flow = getMeta('settings', {}).purchaseFlow || {};
  const rawCc = b.cc != null ? (Array.isArray(b.cc) ? b.cc : String(b.cc || '').split(/[,，\s]+/)) : (Array.isArray(flow.cc) ? flow.cc : []);
  const cc = [...new Set(rawCc.map(x => str(x, 32)).filter(u => u && S.userByName.get(u)))].slice(0, 20);
  if (b.useFlow === false) return { approval: null, cc: [] };
  if (Array.isArray(b.approvalSteps)) {
    const steps = cleanPurchaseSteps(b.approvalSteps);
    if (b.useFlow === true && !steps.length) fail('启用会签流程时请至少配置 1 个有效签字节点');
    return steps.length ? { approval: { steps, current: 0, log: [] }, cc } : { approval: null, cc: [] };
  }
  if (b.useFlow === true || (isNew && flow.enabled && Array.isArray(flow.steps) && flow.steps.length)) {
    const steps = cleanPurchaseSteps(flow.steps);
    if (b.useFlow === true && !steps.length) fail('请先选择会签审批人或在系统设置配置默认采购会签流程');
    return steps.length ? { approval: { steps, current: 0, log: [] }, cc } : { approval: null, cc: [] };
  }
  return null;
}
function saveOrder(ctx, kind, id, noTx = false) {
  const C = ORD[kind] || fail('接口不存在', 404), b = ctx.body;
  const run = () => {
    const rawCheckoutId = kind === 'sales' && b.checkoutId != null ? String(b.checkoutId).trim() : '';
    const rawRefundId = kind === 'salesReturn' && b.refundRequestId != null ? String(b.refundRequestId).trim() : '';
    if (rawCheckoutId.length > 64) fail('外部单号 checkoutId 长度不能超过 64 位');
    if (rawRefundId.length > 64) fail('外部单号 refundRequestId 长度不能超过 64 位');
    const checkoutId = rawCheckoutId;
    const refundRequestId = rawRefundId;
    if (!id && checkoutId) {
      // 外部编号查重包含已作废单据，防止迟到重试在原单作废后重复建单
      const existing = list(C.col).find(x => x.checkoutId === checkoutId);
      if (existing) {
        if ((kind === 'sales' || kind === 'salesReturn') && !allParties(ctx) && !isOwnOrder(existing, ctx) && !canSeeCustomer(get('customers', existing.customerId), ctx)) fail('只能操作自己负责的单据', 403);
        return maskOrder(ctx, kind, existing);
      }
    }
    if (!id && refundRequestId) {
      const existing = list(C.col).find(x => x.refundRequestId === refundRequestId);
      if (existing) {
        if ((kind === 'sales' || kind === 'salesReturn') && !allParties(ctx) && !isOwnOrder(existing, ctx) && !canSeeCustomer(get('customers', existing.customerId), ctx)) fail('只能操作自己负责的单据', 403);
        return maskOrder(ctx, kind, existing);
      }
    }
    if (id && b.version != null) {
      const cur = get(C.col, id);
      if (!cur) fail('单据不存在', 404);
      if ((kind === 'sales' || kind === 'salesReturn') && !allParties(ctx) && !isOwnOrder(cur, ctx) && !canSeeCustomer(get('customers', cur.customerId), ctx)) fail('只能修改自己负责的单据', 403);
      if (b.version !== (cur.version || 0)) {
        const info = orderConflictDetail(C, cur, b);
        fail(info.message, 409, { code: 'ORDER_VERSION_CONFLICT', latest: maskOrder(ctx, kind, cur), latestVersion: cur.version || 0, changes: info.changes, lastAudit: info.lastAudit });
      }
    }
    if (!id && !C.src) for (const line of b.items || []) if (get('products', line.productId)?.archived) fail('商品已停用，请先恢复商品');
    const party = str(b.partyId, 64);
    const partyRec = getParty(C.party, party) || fail('请选择有效的' + C.partyLabel);
    if ((kind === 'sales' || kind === 'salesReturn') && !canSeeCustomer(partyRec, ctx)) fail('只能为自己负责的客户开单', 403);
    if (!isDate(b.date)) fail('日期格式不正确');
    const src = C.src && b.srcId ? returnSrc(C, str(b.srcId, 64), party) : null;
    const prevOrder = id ? get(C.col, id) : null;
    const rawItems = (Array.isArray(b.items) ? b.items : []).filter(i => i && (i.productId || (kind === 'purchase' && i.autoCreateProduct && str(i.productName || i.name, 100))));
    const legacyKeepLineIds = Boolean(prevOrder && rawItems.length && rawItems.every(i => !str(i.lineId, 80)) && prevOrder.items?.length === rawItems.length && rawItems.every((i, k) => i.productId && i.productId === prevOrder.items[k]?.productId));
    const items = rawItems.map((i, k) => {
      const { p, l } = documentLine(ctx, i, k + 1);
      if(typeof i.price==='string'&&!i.price.trim())fail('请填写单价，赠品请填 0');
      const price = Number(i.price==null&&kind==='sales'?businessExtras?.pricing(ctx,p.id,b.partyId,i.qty,i.unit)?.price??(partyRec.prices?.[p.id]!=null?partyRec.prices[p.id]*(l.rate||1):p.units?.find(u=>u.name===l.unit)?.price??p.price*(l.rate||1)):i.price);
      if (!Number.isFinite(price) || price < 0) fail('单价不正确');
      if(i.price==null && kind==='sales')i.price=round6(price);
      safeScaled(price,10000,'单价');safeScaled(l.qty*basePrice(price,l),100,'行金额');
      let baseUnitPrice = basePrice(round4(price), l);
      const lineDiscount = round2(Number(i.lineDiscount) || 0);
      if (b.taxMode!=='exclusive' && i.taxMode!=='exclusive' && lineDiscount > round2(l.qty * baseUnitPrice) + 0.001) fail(`「${p.name}」小计不能小于 0`);
      // 退货的 cost：销售退货按原单发货成本（同商品多行时按加权平均）入库，采购退货按原采购加权净单价冲减库存价值；没关联原单按当前成本
      const matchingLines = src ? (src.items || []).filter(x => x.productId === p.id) : [];
      const hasSrcLine = Number.isInteger(i.srcLine) && src && src.items[i.srcLine] && src.items[i.srcLine].productId === p.id;
      const sl = hasSrcLine ? src.items[i.srcLine] : (matchingLines.length === 1 ? matchingLines[0] : null);
      const srcLineIdx = hasSrcLine ? i.srcLine : (matchingLines.length === 1 && src ? src.items.indexOf(matchingLines[0]) : null);
      if(src && !src.pricingVersion && sl){const cap=orderLineEffectiveBasePrice(src,sl);baseUnitPrice=Math.min(baseUnitPrice,cap);}
      let cost;
      if (!C.src) {
        cost = p.cost;
      } else if (C.src === 'sales') {
        if (sl) cost = sl.cost != null ? sl.cost : p.cost;
        else if (matchingLines.length > 1) {
          const tq = matchingLines.reduce((s, x) => s + (+x.qty || 0), 0);
          const tv = matchingLines.reduce((s, x) => s + (+x.qty || 0) * (x.cost != null ? +x.cost : (p.cost || 0)), 0);
          cost = tq > 0 ? tv / tq : p.cost;
        } else cost = p.cost;
      } else {
        if (sl) cost = orderLineEffectiveBasePrice(src, sl);
        else if (matchingLines.length > 1) {
          const tq = matchingLines.reduce((s, x) => s + (+x.qty || 0), 0);
          const tv = matchingLines.reduce((s, x) => s + (+x.qty || 0) * orderLineEffectiveBasePrice(src, x), 0);
          cost = tq > 0 ? round6(tv / tq) : null;
        } else cost = null;
      }
      return { note: str(i.note, 500), productId: p.id, lineId: str(i.lineId, 80) || (legacyKeepLineIds ? prevOrder.items[k]?.lineId : '') || uid(), ...l, price: baseUnitPrice, ...(l.rate ? { uprice: baseUnitPrice*l.rate } : {}), ...(lineDiscount ? { lineDiscount } : {}), ...(srcLineIdx != null && srcLineIdx >= 0 ? { srcLine: srcLineIdx } : {}), cost };
    });
    if (!items.length) fail('请至少添加一个商品');
    const seenLineIds = new Map();
    items.forEach((it, idx) => {
      if (seenLineIds.has(it.lineId)) {
        fail(`订单行标识重复：第 ${seenLineIds.get(it.lineId) + 1} 行与第 ${idx + 1} 行冲突（${it.lineId}）`);
      }
      seenLineIds.set(it.lineId, idx);
    });
    if(id){const previous=get(C.col,id);items.forEach(i=>{const prior=previous?.items.find(x=>x.lineId===i.lineId);if(prior?.externalLineId&&prior.productId===i.productId)i.externalLineId=prior.externalLineId;if(prior?.sourceSalesLineId&&prior.productId===i.productId)i.sourceSalesLineId=prior.sourceSalesLineId;if(prior?.sourceSalesLine!=null&&prior.productId===i.productId)i.sourceSalesLine=prior.sourceSalesLine;if(prior?.freight!=null&&i.freight==null)i.freight=prior.freight;if(prior&&prior.productId===i.productId&&Math.abs((+prior.qty||0)-(+i.qty||0))<1e-9){for(const f of ['lineClosed','lineClosedDocId','pendingCloseDocId','diffLog','lastDiffReason','fulfilledQty','pendingQty'])if(prior[f]!==undefined)i[f]=prior[f];}});}
    const taxData = gap ? uxLandedCost(ctx,kind,items,id ? get(C.col,id) : null,src) : {};
    if (src) {
      const left = returnable(src, id);
      for (const [pid, q] of Object.entries(qtyByProduct(items))) {
        const p = get('products', pid);
        if (!(pid in left)) fail(`「${p.name}」不在原单 ${src.no} 里`);
        if (q > left[pid] + 1e-9) fail(`「${p.name}」最多还能退 ${left[pid]}（原单 ${src.no}）`);
      }
      // 行级可退数量校验：指定 srcLine 时不能超过该来源行的剩余可退数量
      const prevLineUsed = {};
      for (const ro of list(C.col).filter(r => r.srcId === src.id && r.status !== '已作废' && r.id !== id)) {
        for (const ri of ro.items || []) {
          if (Number.isInteger(ri.srcLine)) prevLineUsed[ri.srcLine] = round4((prevLineUsed[ri.srcLine] || 0) + (+ri.qty || 0));
        }
      }
      const curLineUse = {};
      for (const it of items) {
        if (Number.isInteger(it.srcLine) && src.items[it.srcLine]) {
          curLineUse[it.srcLine] = round4((curLineUse[it.srcLine] || 0) + (+it.qty || 0));
          const executed = linkedOrderDocs(src,C.src).length ? orderFulfilledByLine(src,C.src)[it.srcLine].qty : src.items[it.srcLine].qty;
          const maxLine = round4(Math.max(0, executed - (prevLineUsed[it.srcLine] || 0)));
          if (curLineUse[it.srcLine] > maxLine + 1e-9) {
            const p = get('products', it.productId) || {};
            fail(`「${p.name}」第 ${it.srcLine + 1} 行最多还能退 ${maxLine}（原单 ${src.no}）`);
          }
        }
      }
    }
    const reasonData = C.src && gap ? gap.returnReasons(ctx, kind, items, id ? get(C.col,id) : null) : {};
    const discount = C.src ? 0 : round2(Number(b.discount) || 0);
    if (discount < 0 || discount > itemsTotal({ items }) + 0.001) fail('优惠金额要在 0 到明细合计之间');
    const oldSale = kind === 'sales' && id ? get('sales', id) : null;
    const shippingFee = kind === 'sales' ? ecMoney(b.shippingFee ?? oldSale?.shippingFee ?? 0, '运费') / 100 : 0;
    const deposit = kind === 'sales' ? round2(Math.max(0, Number(b.deposit ?? oldSale?.deposit ?? 0))) : 0;
    if (kind === 'sales' && deposit > orderTotal({ items, discount, shippingFee }) + 0.001) fail('已收定金不能超过订单总额');
    const receiver = kind === 'sales' && b.receiver != null ? ecReceiver(b.receiver) : oldSale?.receiver;
    const paymentLinks = Array.isArray(b.paymentLinks) ? b.paymentLinks.map(cleanPaymentMeta).filter(Boolean).slice(0, 12) : null;
    const poFlowRes = kind === 'purchase' && needOrderApprove('purchase') ? buildPurchaseApproval(b, !id) : null;
    const oldPurchase = kind === 'purchase' && id ? get('purchases', id) : null;
    const batchId = kind === 'purchase' ? ('batchId' in b ? str(b.batchId, 64) : (oldPurchase?.batchId || '')) : '';
    if (kind === 'purchase' && batchId && !get('purchaseBatches', batchId)) fail('所选采购批次不存在', 404);
    if (kind === 'purchase' && oldPurchase && oldPurchase.batchId && oldPurchase.batchId !== batchId) {
      const hasReceipt = oldPurchase.status === '已入库' || list('stockDocs').some(d => d.srcOrderId === oldPurchase.id && ['正常', '待审核'].includes(d.status));
      if (hasReceipt || (oldPurchase.landedCost || 0) > 0) fail('该采购单已入库或已分摊运杂费，不能跨批移动或解绑', 409);
    }
    const supplierBatch = kind === 'purchase' ? ('supplierBatch' in b ? str(b.supplierBatch, 64) : (oldPurchase?.supplierBatch || '')) : '';
    const oldAny = id ? get(C.col, id) : null;
    const storeId = 'storeId' in b ? str(b.storeId, 64) : (oldAny?.storeId || defaultStoreFor(ctx));
    if (storeId && !get('warehouses', storeId)) fail('所选门店 / 仓库不存在', 404);
    assertStoreAllowed(ctx, storeId, C.title);
    if (oldAny) assertStoreAllowed(ctx, oldAny.storeId || oldAny.wh, C.title);
    const data = { ...(!id && fxSettings().currency ? {currency:FX.kind(fxSettings(),kind)} : {}), ...taxData, ...reasonData, [C.partyKey]: party, date: b.date, remark: str(b.remark, 500), handler: str(b.handler, 32) || ctx.user.name, items, ...(storeId ? { storeId } : {}), ...(kind === 'purchase' ? { batchId, supplierBatch, ...(isDate(b.expectedDate) ? { expectedDate: b.expectedDate } : oldPurchase?.expectedDate ? { expectedDate: oldPurchase.expectedDate } : {}) } : {}), ...(kind === 'sales' ? { address: str(b.address, 200), customerOrderNo: str(b.customerOrderNo, 64), ...(deposit > 0 || oldSale?.deposit != null ? { deposit } : {}), ...(shippingFee || oldSale?.shippingFee != null ? { shippingFee } : {}), ...(receiver ? { receiver } : {}) } : {}), ...(C.src ? { srcId: src ? src.id : '', srcNo: src ? src.no : '' } : { discount }), ...(!id && checkoutId ? { checkoutId } : {}), ...(!id && refundRequestId ? { refundRequestId } : {}), ...(paymentLinks ? { paymentLinks } : {}), ...(poFlowRes ? { approval: poFlowRes.approval, cc: poFlowRes.cc } : {}) };
    Object.assign(data, uxOrderTerms(ctx, kind, data, id));
    if (id) {
      const o = get(C.col, id) || fail('单据不存在', 404);
      if ((kind === 'sales' || kind === 'salesReturn') && !allParties(ctx) && !isOwnOrder(o, ctx) && !canSeeCustomer(get('customers', o.customerId), ctx)) fail('只能修改自己负责的单据', 403);
      const linkedDocs = kind === 'sales' || kind === 'purchase' ? list('stockDocs').filter(d => d.srcOrderId === id && ['正常', '待审核'].includes(d.status)) : [];
      if(o.purchaseRequestSources && JSON.stringify(o.items.map(i=>[i.productId,i.qty]))!==JSON.stringify(items.map(i=>[i.productId,i.qty])))fail('申请来源采购不能直接修改数量，请作废后重新转单',409);
      if (linkedDocs.length) {
        if(kind==='sales' && list('salesReturns').some(r=>r.srcId===o.id && r.status!=='已作废') && (items.some((i,k)=>i.price!==o.items[k]?.price || (i.lineDiscount||0)!==(o.items[k]?.lineDiscount||0)) || discount!==(o.discount||0) || shippingFee!==(o.shippingFee||0))) fail('已有退货单，修改金额前请先处理关联退货',409);
        if(o.items.some((i,k)=>i.lineId && i.lineId!==items[k]?.lineId))fail('已履约订单不可重排行标识',409);
        if(o.pricingVersion===1 && (JSON.stringify(o.items.map(i=>i.tax))!==JSON.stringify(items.map(i=>i.tax)) || o.discount!==discount))fail('已履约订单税价不能直接修改，请先处理关联出入库单',409);
        const q0 = qtyByProduct(o.items), q1 = qtyByProduct(items);
        const samePQ = Object.keys(q0).length === Object.keys(q1).length && Object.entries(q0).every(([pid, q]) => Math.abs(q1[pid] - q) < 1e-9);
        if (!samePQ) fail('这张订单已经生成出入库单，不能直接改商品或数量；请先作废对应的出入库单');
        if (kind === 'purchase' && (items.some((it, k) => Math.abs(it.price - o.items[k].price) > 1e-9 || Math.abs((it.lineDiscount || 0) - (o.items[k].lineDiscount || 0)) > 1e-9) || Math.abs(discount - (o.discount || 0)) > 1e-9)) fail('这张采购单已经入库，不能直接改单价、行调整或整单优惠；请先作废入库单');
      }
      // 采购单审核后（入库前）或被驳回后也能改，改完回到待审核重新走审核/会签
      if(kind==='sales'&&needOrderApprove('sales')&&o.status!=='待审核'){
        const terms=x=>JSON.stringify([x.customerId,x.discount||0,x.shippingFee||0,x.deposit||0,x.items.map(l=>[l.productId,l.qty,l.price,l.lineDiscount||0,l.tax])]);
        if(terms(o)!==terms(data)){
          if(linkedDocs.length||o.status==='已发货')fail('请先冲销关联发货后再修改已审核交易条件',409);
          Object.assign(data,{status:'待审核',approver:'',approvedAt:''});
        }
      }
      const reApprove = kind === 'purchase' && (o.status === '已审核' || o.status === '已驳回');
      // 已发货的销售单（完成前）、已入库的采购单也能改：明细变了就把原来的出入库冲回，按新明细重新出入库
      const posted = kind === 'sales' && o.status === '已发货' || kind === 'purchase' && o.status === '已入库';
      if (o.status !== C.statuses[0] && !(kind === 'sales' && o.status === '待审核') && !reApprove && !posted) fail(`单据状态为「${o.status}」，不能编辑${kind === 'sales' && o.status === '已完成' ? '，已完成的订单请用销售退货单' : ''}`);
      if (kind === 'purchase' && o.salesSource?.orderId && !posted && o.status !== '已作废') {
        const srcSale = get('sales', o.salesSource.orderId);
        if (srcSale && ['待审核', '待发货'].includes(srcSale.status) && !srcSale.earlyClosed) {
          const whId = o.salesSource.wh || o.demandWh || o.wh || DEFAULT_WH;
          const shortages = salesShortageDemand({ ...ctx, salesRequestSource: srcSale.id }, srcSale, whId, salesPrCovered(srcSale.id, whId));
          const shortMap = new Map(shortages.map(s => [s.sourceLineId, s.qty]));
          const priorOwnByLine = new Map();
          if (!['已驳回', '已作废'].includes(o.status)) {
            for (const pl of o.items || []) {
              if (!pl.sourceSalesLineId || pl.lineClosed) continue;
              const rec = pl.fulfilledQty ?? (o.status === '已入库' ? pl.qty : 0);
              const outQ = Math.max(0, round4((+pl.qty || 0) - (+rec || 0)));
              priorOwnByLine.set(pl.sourceSalesLineId, round4((priorOwnByLine.get(pl.sourceSalesLineId) || 0) + outQ));
            }
          }
          const newNeedByLine = new Map();
          for (const it of items) {
            if (!it.sourceSalesLineId) continue;
            newNeedByLine.set(it.sourceSalesLineId, round4((newNeedByLine.get(it.sourceSalesLineId) || 0) + (+it.qty || 0)));
          }
          for (const [sLid, wantQty] of newNeedByLine) {
            const maxNeed = round4((shortMap.get(sLid) || 0) + (priorOwnByLine.get(sLid) || 0));
            if (wantQty > maxNeed + 1e-6) {
              fail(`销售关联采购数量（${wantQty}）超过当前销售缺口（${maxNeed}），请调整数量或另建独立采购单`, 409);
            }
          }
        }
      }
      if (reApprove) {
        data.status = needOrderApprove('purchase') ? '待审核' : '已审核'; data.approver = ''; data.rejectReason = '';
        if (!poFlowRes && needOrderApprove('purchase') && o.approval && Array.isArray(o.approval.steps) && o.approval.steps.length) {
          data.approval = { steps: o.approval.steps.map(s => ({ ...s, status: '待审批', acted: [] })), current: 0, log: [] };
        }
      }
      if (!C.src && !posted) items.forEach(it => { const old = o.items.find(x => x.productId === it.productId); if (old && old.cost != null) it.cost = old.cost; });
      if ((o.offset || 0) > 0 && o.srcId !== data.srcId) fail('已冲抵过原单的退货单不能改关联原单');
      if ((o[C.paidKey] || 0) > orderTotal({ items, discount, shippingFee }) + 0.001) fail(`已${C.payWord} ${o[C.paidKey]} 元，修改后的合计不能少于这个数`);
      let note = '';
      if (posted) note = redoPosted(ctx, kind, o, items);
      Object.assign(o, data);
      put(C.col, o); if (linkedDocs.length) {syncOrderFulfillment(o, kind);if(kind==='sales')syncSalesSettlementDocs(o);} audit(ctx, '修改' + C.title, o.no + note);
      return maskOrder(ctx, kind, o);
    }
    const initStatus = kind === 'sales' ? (needOrderApprove('sales') ? '待审核' : C.statuses[0]) : (kind === 'purchase' ? (needOrderApprove('purchase') ? '待审核' : '已审核') : C.statuses[0]);
    const initPaid = kind === 'sales' && deposit > 0 ? deposit : 0;
    const o = { id: uid(), no: nextNo(C), ...data, status: initStatus, [C.paidKey]: initPaid, createdAt: today(), creator: ctx.user.name, creatorId: ctx.user.id };
    put(C.col, o);
    if (initPaid > 0) {
      const acct = pickAccount({ account: b.depositAccount || b.account });
      put('finance', { id: uid(), date: b.date || today(), type: 'income', category: '销售定金', currency: FX.kind(fxSettings(), 'sales', o), amount: initPaid, account: acct.id, method: acct.kind, ref: o.no, ...(o.storeId ? { storeId: o.storeId } : {}), note: `销售订单已收定金 ${o.no}`, operator: ctx.user.name });
    }
    audit(ctx, '新建' + C.title, `${o.no} ${orderTotal(o)}`);
    return maskOrder(ctx, kind, o);
  };
  return noTx ? run() : tx(run);
}
// 改已发货 / 已入库的订单。数量没变（销售单只改单价、优惠，采购单连单价也没变）就不动库存，沿用原来的成本、批次、序列号；
// 否则先冲回原来的出入库（按原成本 / 原进价，批次原路退回），再按新明细出入库，都在同一个事务里，失败整体回滚
function redoPosted(ctx, kind, o, items) {
  const same = items.length === o.items.length && items.every((it, k) => { const x = o.items[k];
    return x.productId === it.productId && x.qty === it.qty && (kind === 'sales' || Math.abs(x.price - it.price) < 1e-9); });
  if (same) {
    items.forEach((it, k) => { const x = o.items[k]; for (const f of ['cost', 'batches', 'serials']) if (x[f] != null) it[f] = x[f]; });
    return '';
  }
  const R = ORD[kind + 'Return'];
  if (list(R.col).some(r => r.srcId === o.id && r.status !== '已作废')) fail(`这张单已经开过${R.title}，不能再改商品、数量${kind === 'purchase' ? '或单价' : ''}，请先作废退货单`);
  const sn = [...o.items, ...items].map(i => get('products', i.productId)).find(p => p && p.serial);
  if (sn) fail(`「${sn.name}」登记了序列号，${kind === 'sales' ? '发货' : '入库'}后不能改商品、数量${kind === 'purchase' ? '或单价' : ''}，请用退货单`);
  const wh = o.wh || DEFAULT_WH, word = kind === 'sales' ? '销售出库' : '采购入库';
  if (kind === 'sales') {
    o.items.forEach(i => { const p = get('products', i.productId); if (!p) return;
      moveStock(ctx, p, i.qty, '改单冲回', o.no, '', { price: i.cost != null ? i.cost : p.cost || 0, wh, alloc: p.batch && i.batches ? i.batches : undefined }); });
    const lack = lackOf(items, wh);
    if (lack.length) fail(lackText(lack, wh));
    items.forEach(i => { const m = moveStock(ctx, get('products', i.productId), -i.qty, word, o.no, '', { wh }); i.cost = m.unit; if (m.alloc) i.batches = m.alloc; });
  } else {
    const lack = lackOf(o.items, wh);
    if (lack.length) fail('这批货已经出库了一部分，无法冲回后重新入库：' + lack.map(x => x.p ? `${x.p.name}（原入库 ${x.q}，${whName(wh)}现有 ${whQty(x.p, wh)}）` : '商品已删除').join('、'));
    const old = {};
    o.items.forEach(i => { const p = get('products', i.productId); if (!p) return;
      if (i.batches && i.batches[0]) old[p.id] = i.batches[0];
      moveStock(ctx, p, -i.qty, '改单冲回', o.no, '', { reversePrice: i.price, wh, alloc: p.batch && i.batches ? i.batches : undefined }); });
    items.forEach(i => { const p = get('products', i.productId), b = old[p.id] || {};
      const m = moveStock(ctx, p, i.qty, word, o.no, '', { price: i.price, wh, batch: { no: b.no || o.no, prodDate: b.prodDate, expDate: b.expDate } });
      if (m.alloc) i.batches = m.alloc; });
  }
  return `（已${kind === 'sales' ? '发货' : '入库'}，库存已按新明细重算）`;
}
// 退货关联的原单：同一往来单位，已发货 / 已入库
function returnSrc(C, srcId, party) {
  const S0 = ORD[C.src], src = get(S0.col, srcId) || fail('原单不存在');
  if (src[S0.partyKey] !== party) fail(`原单 ${src.no} 不是这个${C.partyLabel}的`);
  if (src.status === '已作废' || !C.srcOk.includes(src.status) && !linkedOrderDocs(src,C.src).some(d=>d.items.some(i=>i.qty>0))) fail(`原单 ${src.no} 状态为「${src.status}」，${C.src === 'sales' ? '发货' : '入库'}后才能退货`);
  return src;
}
// 原单每个商品还能退多少（基本单位）= 原单实际已执行数量（旧数据无关联出入库单时回退原单数量）- 其他没作废的退货单已退的
function returnable(src, exceptId) {
  const kind = src.supplierId ? 'purchase' : 'sales';
  const col = src.supplierId ? 'purchaseReturns' : 'salesReturns';
  const okDocs = linkedOrderDocs(src, kind, false);
  const left = {};
  if (okDocs.length) {
    const done = orderFulfilledByProduct(src, kind, false);
    for (const [pid, d] of Object.entries(done)) left[pid] = round4(d.qty || 0);
    for (const i of src.items || []) if (!(i.productId in left)) left[i.productId] = 0;
  } else {
    Object.assign(left, qtyByProduct(src.items));
  }
  list(col).filter(r => r.srcId === src.id && r.id !== exceptId && r.status !== '已作废').forEach(r => r.items.forEach(i => {
    if (i.productId in left) left[i.productId] = round4(left[i.productId] - i.qty);
  }));
  for (const k in left) left[k] = Math.max(0, round4(left[k]));
  return left;
}
// 订单明细第 k 行的序列号：启用序列号的商品必须登记，数量要和这一行一致
function lineSerials(b, p, i, k) {
  if (!p.serial) return undefined;
  return cleanSerials(p, ((b.serials && typeof b.serials === 'object') ? b.serials : {})[k], i.qty);
}
function applyOrderSettlementDiscount(ctx, kind, o, amount) {
  if (o.ecommerceOrderId || openApi?.fulfillmentPolicy(o)) fail('平台订单金额不可直接抹零，请先核对平台金额',409);
  if (list(ORD[kind+'Return'].col).some(r=>r.srcId===o.id && r.status!=='已作废')) fail('已有退货单，请先处理退货再登记优惠',409);
  const docs = linkedOrderDocs(o,kind,true).sort((a,b)=>(a.createdAt||a.id).localeCompare(b.createdAt||b.id));
  if (kind === 'purchase' && docs.length) fail('采购已生成入库单，优惠会改变库存成本，请先处理关联入库单',409);
  o.discount = round2((o.discount || 0) + amount);
  const body = {discount:o.discount,shippingFee:o.shippingFee??(o.shippingTax?.grossCents||0)/100,shippingTaxRate:o.shippingTax?.rateBps==null?undefined:o.shippingTax.rateBps/100,taxMode:'inclusive',items:o.items.map(i=>({lineId:i.lineId,qty:i.uqty??i.qty,price:i.tax?.inputPrice??i.uprice??i.price,unit:i.unit,lineDiscount:i.lineDiscount||0,taxMode:i.tax?.inputMode||'inclusive',taxRate:i.tax?.rateBps==null?undefined:i.tax.rateBps/100,taxCategory:i.tax?.category||'unknown',deductible:i.tax?.deductible||false}))};
  Object.assign(o,gap.priceOrder({...ctx,body},kind,o.items,o,null));
  put(ORD[kind].col,o);
  if(kind==='sales')syncSalesSettlementDocs(o);
}
function syncSalesSettlementDocs(o) {
  const docs=linkedOrderDocs(o,'sales',true).sort((a,b)=>(a.createdAt||a.id).localeCompare(b.createdAt||b.id)), used=o.items.map(()=>0), money=require('./tax-money');
  const gross=o.items.map(i=>i.tax ? i.tax.grossCents+(i.tax.discountCents||0) : money.amount(i.uqty??i.qty,i.uprice??i.price)-money.cents(i.lineDiscount||0));
  const discounts=money.split(money.cents(o.discount||0),gross), net=gross.map((v,k)=>v-discounts[k]);
  const freight=money.split(money.cents(o.shippingFee||0),net.some(Boolean)?net:net.map(()=>1));
  for(const doc of docs){
    for(const item of doc.items){
      let k=item.sourceLineId?o.items.findIndex(i=>i.lineId===item.sourceLineId):item.sourceLine;
      if(!Number.isInteger(k)){const matches=o.items.flatMap((i,n)=>i.productId===item.productId?[n]:[]);if(matches.length===1)k=matches[0];}
      const line=o.items[k];if(!line || line.productId!==item.productId)fail('历史出库单缺少明确来源行，请先核对',409);
      const base=line.tax || {...money.parts(net[k],null),freightGrossCents:freight[k],freightNetCents:null},tax={...base};
      if(line.tax && used[k]+item.qty>line.qty+1e-8)fail('税价订单不能超量履约',409);
      for(const key of ['grossCents','netCents','taxCents','deductibleCents','inventoryCents','freightGrossCents','freightNetCents'])tax[key]=base[key]==null?null:money.portion(base[key],used[k]+item.qty,line.qty)-money.portion(base[key],used[k],line.qty);
      tax.taxCents=tax.netCents==null?null:tax.grossCents-tax.netCents;used[k]+=item.qty;
      item.tax=tax;item.sale=tax.grossCents/100/item.qty;if(item.rate)item.usale=item.sale*item.rate;
    }
    put('stockDocs',doc);
  }
}

function orderAction(ctx, kind, id, action, noTx = false) {
  const C = ORD[kind] || fail('接口不存在', 404), b = ctx.body || {};
  const run = () => {
    const o = get(C.col, id) || fail('单据不存在', 404);
    assertStoreAllowed(ctx, o.storeId || o.wh, C.title);
    ctx.projectId=o.projectId;
    if ((kind === 'sales' || kind === 'salesReturn') && !allParties(ctx) && !isOwnOrder(o, ctx) && !canSeeCustomer(get('customers', o.customerId), ctx)) fail('只能操作自己负责的单据', 403);
    const need = st => { if (o.status !== st) fail(`单据当前状态为「${o.status}」，无法执行此操作`); };
    const idem = !!b.idempotent || !!o.checkoutId || !!o.refundRequestId;
    let lastStockDoc = null;
    if (action === 'ship' && kind === 'sales') {
      const reqShipKey = str(b.shipKey || b.checkoutId, 80);
      const isWholeOrderPosShip = !Array.isArray(b.items) && (!!b.idempotent || !!reqShipKey);
      if (reqShipKey) {
        const dupDoc = linkedOrderDocs(o, 'sales', true).find(d => d.shipKey === reqShipKey);
        if (dupDoc) {
          if((dupDoc.dispatchFingerprint||b.lightTrackNo!==undefined) && dupDoc.dispatchFingerprint!==dispatchFingerprint(b))fail('幂等键内容冲突',409);
          return { ...maskOrder(ctx, kind, o), lastStockDocId: dupDoc.id, lastStockDocStatus: dupDoc.status };
        }
      }
      if (isWholeOrderPosShip && ['已发货', '已完成'].includes(o.status)) {
        return maskOrder(ctx, kind, o);
      }
      if (o.status === '待审核' && !needOrderApprove('sales')) { o.status = '待发货'; put(C.col, o); }
      need('待发货');
      const doc = createOrderFulfillment(ctx, 'sales', o, b);
      if (reqShipKey) { doc.shipKey = reqShipKey; doc.dispatchFingerprint=dispatchFingerprint(b); put('stockDocs', doc); }
      if (b.lightTrackNo !== undefined) {registerSalesDispatch(ctx,o.id,doc.id,b.lightTrackNo);doc.dispatchFingerprint=dispatchFingerprint(b);put('stockDocs',doc);}
      lastStockDoc = doc;
      Object.assign(o, get(C.col, id));
      o.shipDate = doc.date; o.wh = doc.wh;
    } else if (action === 'approve' && kind === 'sales') {
      need('待审核');
      if (ctx.user.role !== 'admin' && !ctx.perms.has('sales.approve') && !ctx.perms.has('inv.approve')) fail('没有销售订单审核权限', 403);
      o.status = '待发货'; o.approver = ctx.user.name; o.approvedAt = new Date().toISOString();
    } else if (action === 'reject' && kind === 'sales') {
      need('待审核');
      if (ctx.user.role !== 'admin' && !ctx.perms.has('sales.approve') && !ctx.perms.has('inv.approve')) fail('没有销售订单审核权限', 403);
      if(o.received>0)fail('已收款，请先退款或冲销后再驳回',409);
      o.status = '已作废'; o.rejectReason = str(b.reason, 200) || '审核驳回';
    } else if (action === 'complete' && kind === 'sales') {
      if (idem && o.status === '已完成') return maskOrder(ctx, kind, o);
      need('已发货');
      o.status = '已完成';
    }
    else if (action === 'approve' && kind === 'purchase') {
      need('待审核');
      const ap = o.approval;
      if (!ap || !Array.isArray(ap.steps) || !ap.steps.length) {
        if (ctx.user.role !== 'admin' && !ctx.perms.has('purchase.approve')) fail('没有采购单审核权限', 403);
        o.status = '已审核'; o.approver = ctx.user.name; o.approvedAt = new Date().toISOString();
      } else {
        const step = ap.steps[ap.current] || fail('审批流程已结束');
        const me = ctx.user.username;
        if (ctx.user.role !== 'admin' && !(step.approvers || []).includes(me)) fail('当前签字节点不是你，不能处理', 403);
        step.acted = Array.isArray(step.acted) ? step.acted : [];
        if (step.acted.some(x => x.by === me)) fail('这一步你已经签字过了');
        const comment = str(b.comment || b.reason, 300);
        step.acted.push({ by: me, name: ctx.user.name, at: new Date().toISOString(), pass: true, comment });
        const passed = step.acted.filter(x => x.pass).length;
        const needCnt = (step.approvers || []).length || 1;
        const done = step.mode === 'any' ? passed >= 1 : passed >= needCnt;
        if (!done) step.status = '审批中';
        else {
          step.status = '已通过'; ap.current++;
          if (ap.current >= ap.steps.length) {
            o.status = '已审核';
            o.approver = ap.steps.map(s => (s.acted || []).filter(x => x.pass).map(x => x.name).join('、')).filter(Boolean).join(' → ');
            o.approvedAt = new Date().toISOString();
          }
        }
      }
    } else if (action === 'reject' && kind === 'purchase') {
      need('待审核');
      const ap = o.approval, step = ap && Array.isArray(ap.steps) ? ap.steps[ap.current] : null;
      if (step && ctx.user.role !== 'admin' && !(step.approvers || []).includes(ctx.user.username)) fail('当前签字节点不是你，不能驳回', 403);
      const reason = str(b.reason || b.comment, 200) || fail('请填写驳回原因');
      if (step) {
        step.acted = Array.isArray(step.acted) ? step.acted : [];
        step.acted.push({ by: ctx.user.username, name: ctx.user.name, at: new Date().toISOString(), pass: false, comment: reason });
        step.status = '已驳回';
      }
      o.status = '已驳回'; o.approver = ctx.user.name; o.approvedAt = new Date().toISOString(); o.rejectReason = reason;
    } else if (action === 'addsigner' && kind === 'purchase') {
      need('待审核');
      const ap = o.approval, step = ap && Array.isArray(ap.steps) ? ap.steps[ap.current] : null;
      if (!step) fail('当前采购单未启用会签流程或流程已结束');
      if (ctx.user.role !== 'admin' && !(step.approvers || []).includes(ctx.user.username)) fail('只有当前签字人可以加签', 403);
      const who = str(b.who, 32) || fail('请选择加签人');
      const u = S.userByName.get(who) || fail('没有这个账号');
      if (who === ctx.user.username) fail('不能加签给自己');
      if ((step.approvers || []).includes(who)) fail('这个人已经在当前节点里了');
      const pos = b.position === 'before' ? 'before' : 'after';
      const ns = { name: '加签 · ' + u.name, approvers: [who], mode: 'all', status: '待审批', acted: [], added: true };
      if (pos === 'before') ap.steps.splice(ap.current, 0, ns);
      else ap.steps.splice(ap.current + 1, 0, ns);
      ap.log = Array.isArray(ap.log) ? ap.log : [];
      ap.log.push({ type: 'addsigner', by: ctx.user.name, to: u.name, position: pos, at: new Date().toISOString() });
    } else if (action === 'transfer' && kind === 'purchase') {
      need('待审核');
      const ap = o.approval, step = ap && Array.isArray(ap.steps) ? ap.steps[ap.current] : null;
      if (!step) fail('当前采购单未启用会签流程或流程已结束');
      const me = ctx.user.username;
      if (ctx.user.role !== 'admin' && !(step.approvers || []).includes(me)) fail('只有当前签字人可以转交', 403);
      const who = str(b.who, 32) || fail('请选择转交人');
      const u = S.userByName.get(who) || fail('没有这个账号');
      if (who === me) fail('不能转交给自己');
      if ((step.approvers || []).includes(who)) fail('这个人已经在当前节点里了');
      if ((step.acted || []).some(x => x.by === who)) fail('这个人已经在当前节点签字过了');
      const idx = (step.approvers || []).indexOf(me);
      if (idx >= 0) step.approvers[idx] = who;
      else if (step.approvers && step.approvers.length) step.approvers[0] = who;
      else step.approvers = [who];
      ap.log = Array.isArray(ap.log) ? ap.log : [];
      ap.log.push({ type: 'transfer', by: ctx.user.name, to: u.name, at: new Date().toISOString() });
    } else if (action === 'unapprove' && kind === 'purchase') {
      if (ctx.user.role !== 'admin' && !ctx.perms.has('purchase.approve')) fail('没有采购单反审核权限', 403);
      need('已审核'); o.status = '待审核'; o.approver = ''; delete o.approvedAt; delete o.rejectReason;
      if (o.approval && Array.isArray(o.approval.steps)) {
        o.approval.current = 0;
        o.approval.steps.forEach(s => { s.status = '待审批'; s.acted = []; });
      }
    }
    else if (action === 'inbound' && kind === 'purchase') {
      if (o.status === '待审核' && !needOrderApprove('purchase')) { o.status = '已审核'; put(C.col, o); }
      need('已审核');
      const doc = createOrderFulfillment(ctx, 'purchase', o, b);
      lastStockDoc = doc;
      Object.assign(o, get(C.col, id));
      o.inDate = doc.date; o.wh = doc.wh;
    } else if (action === 'finish-fulfill' && (kind === 'sales' || kind === 'purchase')) {
      need(kind === 'sales' ? '待发货' : '已审核');
      const okDocs = linkedOrderDocs(o, kind, false);
      const allDocs = linkedOrderDocs(o, kind, true);
      if (!okDocs.length) fail(`还没有已生效的${kind === 'sales' ? '出库单' : '入库单'}，直接作废订单即可`);
      if (allDocs.some(d => d.status === '待审核')) fail('还有待审核的出入库单，请先在库存管理审核或作废后再完结');
      if (b.syncQty === true) {
        if(o.pricingVersion===1)fail('税价订单请保留原金额完结，数量金额调整需先处理关联履约',409);
        const oldItemsTotal = itemsTotal(o);
        const doneLines = orderFulfilledByLine(o, kind, false);
        const items = o.items.map((i, idx) => {
          const p = get('products', i.productId);
          const take = doneLines[idx].qty;
          if (take <= 0) return null;
          if (p && !p.dec && Math.abs(take - Math.round(take)) > 1e-6) fail(`「${p.name}」实${kind === 'sales' ? '发' : '收'}数量 ${take} 带小数，请先开启允许小数或取消同步金额`);
          const rate = i.rate || 1, uqty = round4(take / rate);
          const origQty = i.origQty != null ? i.origQty : i.qty;
          const next = { ...i, origQty, qty: take, ...(i.rate ? { uqty } : {}), fulfilledQty: take };
          if (i.lineDiscount) {
            const scaled = origQty > 0 ? round2(i.lineDiscount * take / origQty) : 0;
            const maxDisc = round2(take * (i.price || 0));
            const ld = Math.min(scaled, maxDisc);
            if (ld) next.lineDiscount = ld; else delete next.lineDiscount;
          }
          return next;
        }).filter(Boolean);
        if (!items.length) fail('实际已执行数量为 0，不能完结');
        const newItemsTotal = itemsTotal({ items });
        let newDiscount = o.discount || 0;
        if (newDiscount > 0) {
          newDiscount = oldItemsTotal > 0 ? Math.min(newItemsTotal, round2(newDiscount * newItemsTotal / oldItemsTotal)) : Math.min(newItemsTotal, newDiscount);
        }
        if ((o[C.paidKey] || 0) > orderTotal({ items, discount: newDiscount, shippingFee: o.shippingFee }) + 0.001) {
          fail(`已${C.payWord} ${o[C.paidKey]} 元，按实${kind === 'sales' ? '发' : '收'}数量调整后的订单合计不能少于这个数`);
        }
        o.items = items;
        if (o.discount) o.discount = newDiscount;
      }
      o.earlyClosed = true;
      o.earlyClosedAt = new Date().toISOString();
      o.earlyClosedBy = ctx.user.name;
      o.earlyCloseNote = str(b.note, 200);
      o.status = kind === 'sales' ? '已发货' : '已入库';
    } else if (action === 'post' && C.src) {
      if (idem && o.status === C.statuses[1]) return maskOrder(ctx, kind, o);
      need(C.statuses[0]);
      if (o.reasonVersion === 1 && o.items.some(i => !i.returnReason)) fail('请先填写每行退货原因');
      if (o.srcId) {
        const src = returnSrc(C, o.srcId, o[C.partyKey]);
        const left = returnable(src, o.id);
        for (const [pid, q] of Object.entries(qtyByProduct(o.items))) {
          const p = get('products', pid);
          if (!(pid in left)) fail(`「${p ? p.name : pid}」不在原单 ${src.no} 里`);
          if (q > left[pid] + 1e-9) fail(`「${p ? p.name : pid}」最多还能退 ${left[pid]}（原单 ${src.no}）`);
        }
      }
      const wh = pickWh(b.wh), bi = b.batches && typeof b.batches === 'object' ? b.batches : {}, pname = (getParty(C.party, o[C.partyKey]) || {}).name || '';
      const approveNote = str(b.note, 200) || fail('请填写审核备注');
      const returnDir = kind === 'salesReturn' ? 'in' : 'out';
      if (!ctx.perms.has('inv.'+returnDir)) fail('退货过账需要库存'+(returnDir==='in'?'入库':'出库')+'权限',403);
      if (needApprove(returnDir) && !ctx.perms.has('inv.approve')) fail('已开启库存审核，退货过账需要审核权限',403);
      if (kind === 'purchaseReturn') { const lack = lackOf(o.items, wh); if (lack.length) fail(lackText(lack, wh)); }
      o.items.forEach((i, k) => {
        const p = get('products', i.productId) || fail('商品不存在或已删除');
        const sn = lineSerials(b, p, i, k);
        const m = kind === 'salesReturn'
          ? moveStock(ctx, p, i.qty, '销售退货', o.no, pname, { price: i.cost != null ? i.cost : p.cost || 0, wh, batch: { no: o.no, ...(bi[p.id] || {}) }, serials: sn })
          : moveStock(ctx, p, -i.qty, '采购退货', o.no, pname, { reversePrice: i.cost != null ? i.cost : undefined, wh, serials: sn });
        i.cost = m.unit;
        if (m.alloc) i.batches = m.alloc;
        if (sn) i.serials = sn;
      });
      o.status = C.statuses[1]; o.postDate = today(); o.wh = wh;
      o.approveNote = approveNote;
      o.approver = ctx.user.name; o.approvedAt = new Date().toISOString();
      const dir = kind === 'salesReturn' ? 'in' : 'out';
      const retDoc = {
        id: uid(), no: nextNo(DOC[dir]), dir, type: kind === 'salesReturn' ? '销售退货' : '采购退货',
        wh, date: today(), time: hhmm(), party: pname, handler: o.handler || ctx.user.name,
        remark: (approveNote ? approveNote + ' · ' : '') + '来源退货单 ' + o.no,
        srcOrderId: o.id, srcOrderNo: o.no, srcOrderKind: kind,
        items: o.items.map(i => ({
          productId: i.productId, ...(i.tax ? {tax:i.tax} : {}), ...(i.returnReason ? {returnReason:i.returnReason} : {}), sourceLineId:i.lineId,
          unit: i.unit || (get('products', i.productId) || {}).unit || '',
          qty: i.qty,
          ...(i.rate ? { rate: i.rate, uqty: i.uqty } : {}),
          price: i.cost != null ? i.cost : 0,
          ...(i.rate ? { uprice: (i.cost || 0) * i.rate } : {}),
          ...(['salesReturn','purchaseReturn'].includes(kind) ? { sale: round6((i.price || 0)-(i.lineDiscount||0)/i.qty), ...(i.rate ? { usale: round6(((i.price || 0)-(i.lineDiscount||0)/i.qty)*i.rate) } : {}) } : {}),
          ...(i.batches ? { batches: i.batches } : {}),
          ...(i.serials ? { serials: i.serials } : {}),
          note: '退货单 ' + o.no
        })),
        status: '正常', creator: ctx.user.name, creatorId: ctx.user.id,
        approver: ctx.user.name, approvedAt: o.approvedAt, createdAt: new Date().toISOString(), printCount: 0
      };
      put('stockDocs', retDoc);
      o.stockDocId = retDoc.id; o.stockDocNo = retDoc.no;
    } else if (action === 'offset' && C.src) {
      // 冲抵：对方原单还有没结清的款，退货款直接抵掉，不走现金
      if (o.status !== C.statuses[1]) fail('退货审核过账后才能冲抵');
      const S0 = ORD[C.src], src = o.srcId && get(S0.col, o.srcId) || fail('这张退货单没有关联原单，不能冲抵');
      const max = round2(Math.min(orderTotal(o) - (o.refunded || 0), orderTotal(src) - (src[S0.paidKey] || 0))), amount = round2(Number(b.amount));
      if (!(amount > 0) || amount > max + 0.001) fail(`冲抵金额需在 0 ~ ${max} 之间`);
      o.refunded = round2((o.refunded || 0) + amount); o.offset = round2((o.offset || 0) + amount);
      src[S0.paidKey] = round2((src[S0.paidKey] || 0) + amount); src.offset = round2((src.offset || 0) + amount);
      put(S0.col, src);
    } else if (action === 'cancel') {
      const ok = C.src ? [C.statuses[0]] : kind === 'sales' ? ['待发货'] : ['待审核', '已驳回', '已审核'];
      if (!ok.includes(o.status)) fail(`单据当前状态为「${o.status}」，不能作废`);
      if ((kind === 'sales' || kind === 'purchase') && list('stockDocs').some(d => d.srcOrderId === id && ['正常', '待审核'].includes(d.status))) fail('这张订单已经生成出入库单，请先作废对应单据');
      if (o[C.paidKey] > 0) fail(`单据已有${C.payWord}记录，不能作废`);
      o.status = '已作废';
    } else if (action === 'pay') {
      if (o.status === '已作废') fail(`已作废单据不能${C.payWord}`);
      const payKey = str(b.payKey, 80);
      const receiptHash = crypto.createHash('sha256').update(JSON.stringify({amount:round2(Number(b.amount)||0),discount:C.src?0:round2(Number(b.discount)||0),date:b.date||'',account:b.account||'',method:b.method||'',note:str(b.note),paymentMeta:cleanPaymentMeta(b.paymentMeta)||null})).digest('hex');
      const priorReceipt=payKey && (o.payReceipts||[]).find(r=>r.key===payKey);
      if(priorReceipt){if(priorReceipt.hash!==receiptHash)fail('同一收付款重试内容已改变，请刷新核对原收款结果',409);return {...maskOrder(ctx,kind,o),...(priorReceipt.financeId?{lastFinanceId:priorReceipt.financeId}:{})};}
      if (payKey && ((Array.isArray(o.paidKeys) && o.paidKeys.includes(payKey)) || list('finance').some(f => f.ref === o.no && f.payKey === payKey))) return maskOrder(ctx,kind,o);
      const unpaid = round2(orderTotal(o) - (o[C.paidKey] || 0));
      const amount = round2(Number(b.amount) || 0);
      const discount = !C.src ? round2(Number(b.discount) || 0) : 0;
      if (amount < 0 || discount < 0) fail(`${C.payWord}金额和优惠不能为负`);
      if (!(amount + discount > 0) || round2(amount + discount) > unpaid + 0.001) fail(`${C.payWord}金额与优惠合计需在 0 ~ ${unpaid} 之间`);
      if (discount > 0) applyOrderSettlementDiscount(ctx,kind,o,discount);
      if (amount > 0) o[C.paidKey] = round2((o[C.paidKey] || 0) + amount);
      if (payKey) o.paidKeys = [...new Set([...(o.paidKeys || []), payKey])];
      const pMeta = cleanPaymentMeta(b.paymentMeta);
      if (pMeta) {
        const links = Array.isArray(o.paymentLinks) ? [...o.paymentLinks] : [];
        const dup = pMeta.outTradeNo && links.some(x => x.outTradeNo === pMeta.outTradeNo);
        if (!dup) links.push({ ...pMeta, amount: pMeta.amount != null ? pMeta.amount : amount });
        o.paymentLinks = links;
      }
      if (amount > 0) {
        const acct = pickAccount(b);
        const finId = uid();
        const noteText = [str(b.note), discount > 0 ? `优惠/抹零 ${FX.format(discount,FX.kind(fxSettings(),kind,o))}` : ''].filter(Boolean).join(' · ');
        put('finance', { id: finId, date: isDate(b.date) ? b.date : today(), type: C.fin[0], category: C.fin[1],
          amount, currency:FX.kind(fxSettings(),kind,o), account: acct.id, method: acct.kind, ref: o.no, ...(o.storeId || o.wh ? { storeId: o.storeId || o.wh } : {}), note: noteText, operator: ctx.user.name,
          ...(payKey ? { payKey } : {}), ...(pMeta ? { paymentMeta: pMeta } : {}) });
        o._lastFinanceId = finId;
      }
      if(payKey)o.payReceipts=[...(o.payReceipts||[]),{key:payKey,hash:receiptHash,financeId:o._lastFinanceId||''}];
    } else fail('不支持的操作', 404);
    const lastFinanceId = o._lastFinanceId;
    delete o._lastFinanceId;
    put(C.col, o, action === 'pay' ? { keepVersion: true } : null);
    audit(ctx, { ship: '发货', complete: '完成订单', approve: '审核采购', reject: '驳回采购', addsigner: '采购加签', transfer: '采购转交', unapprove: '反审核采购', inbound: '采购入库', 'finish-fulfill': kind === 'sales' ? '提前完成发货' : '提前完成收货', post: kind === 'salesReturn' ? '销售退货审核入库' : '采购退货审核出库', offset: '退货冲抵', cancel: '作废单据', pay: C.payWord }[action] || action, o.no + (action === 'pay' || action === 'offset' ? ' ' + b.amount : '') + (action === 'post' && b.note ? ' · ' + str(b.note, 200) : ''));
    const out = maskOrder(ctx, kind, o);
    return { ...out, ...(lastFinanceId ? { lastFinanceId } : {}), ...(lastStockDoc ? { lastStockDocId: lastStockDoc.id, lastStockDocStatus: lastStockDoc.status } : {}) };
  };
  return noTx ? run() : tx(run);
}
// 改 / 删订单上的一笔收付款（退货单上的退款）：同步单据的已收 / 已付，不能超过单据合计
function editPay(ctx, kind, id, fid, remove) {
  const C = ORD[kind] || fail('接口不存在', 404), b = ctx.body || {};
  return tx(() => {
    const o = get(C.col, id) || fail('单据不存在', 404);
    assertStoreAllowed(ctx, o.storeId || o.wh, C.title);
    if ((kind === 'sales' || kind === 'salesReturn') && !allParties(ctx) && !isOwnOrder(o, ctx) && !canSeeCustomer(get('customers', o.customerId), ctx)) fail('只能操作自己负责的单据', 403);
    const f = get('finance', fid);
    if (!f || f.ref !== o.no || !(f.category === C.fin[1] || kind === 'sales' && f.category === '销售定金')) fail(`${C.payWord}记录不存在`, 404);
    if (list('partyPayments').some(pp => pp.financeId === f.id)) fail('该笔流水由往来收付款核销生成，请到往来收付款中修改或删除');
    const rest = round2((o[C.paidKey] || 0) - f.amount);
    if (remove) {
      o[C.paidKey] = Math.max(0, rest); del('finance', f.id);
      if (f.category === '销售定金') o.deposit = round2(sum(list('finance').filter(x => x.ref === o.no && x.category === '销售定金'), x => x.amount));
      put(C.col, o, { keepVersion: true });
      audit(ctx, '删除' + C.payWord + '记录', `${o.no} ${f.amount}`);
      return maskOrder(ctx, kind, o);
    }
    const amount = round2(Number(b.amount)), max = round2(orderTotal(o) - rest);
    if (!(amount > 0) || amount > max + 0.001) fail(`${C.payWord}金额需在 0 ~ ${max} 之间`);
    if (b.date != null && !isDate(b.date)) fail('日期格式不正确');
    const acct = pickAccount(b, f.account);
    Object.assign(f, { amount, ...(f.category === '销售定金' ? { currency: FX.kind(fxSettings(), kind, o) } : {}), date: b.date || f.date, account: acct.id, method: acct.kind, note: str(b.note) });
    put('finance', f);
    o[C.paidKey] = round2(rest + amount);
    if (f.category === '销售定金') o.deposit = round2(sum(list('finance').filter(x => x.ref === o.no && x.category === '销售定金'), x => x.amount));
    put(C.col, o, { keepVersion: true });
    audit(ctx, '修改' + C.payWord + '记录', `${o.no} ${amount}`);
    return maskOrder(ctx, kind, o);
  });
}
function partyPaymentCreate(ctx) {
  const b = ctx.body, type = b.partyType === 'supplier' ? 'supplier' : 'customer';
  const col = type === 'supplier' ? 'suppliers' : 'customers';
  const party = getParty(col, str(b.partyId, 64)) || fail((type === 'supplier' ? '供应商' : '客户') + '不存在', 404);
  const amount = round2(Number(b.amount));
  if (!(amount > 0)) fail('金额必须大于 0');
  const date = isDate(b.date) ? b.date : today();
  if (date > today()) fail('日期不能晚于今天');
  const kind = type === 'supplier' ? 'purchase' : 'sales', C = ORD[kind];
  let order = null;
  if (b.orderId) {
    order = get(C.col, str(b.orderId, 64)) || fail('关联订单不存在', 404);
    assertStoreAllowed(ctx, order.storeId || order.wh, C.title);
    if (order[C.partyKey] !== party.id) fail(`这笔款不是这个${C.partyLabel}的`);
    if (order.status === '已作废') fail('已作废订单不能登记收付款');
    const due = round2(orderTotal(order) - (order[C.paidKey] || 0));
    if (amount > due + 0.001) fail(`订单最多还能${C.payWord} ${due} 元`);
  }
  const storeId = order ? (order.storeId || order.wh || defaultStoreFor(ctx)) : (str(b.storeId, 64) || defaultStoreFor(ctx));
  if (storeId) assertStoreAllowed(ctx, storeId, '往来收付款');
  const acct = pickAccount(b);
  return tx(() => {
    const f = { id: uid(), date, type: type === 'supplier' ? 'expense' : 'income',
      category: order ? C.fin[1] : (type === 'supplier' ? '供应商预付款' : '客户预收款'),
      amount, account: acct.id, method: acct.kind, ref: order ? order.no : '', note: str(b.note, 200),
      partyType: type, partyId: party.id, partyName: party.name, ...(storeId ? { storeId } : {}), operator: ctx.user.name };
    put('finance', f);
    const pp = { id: uid(), partyType: type, partyId: party.id, partyName: party.name, amount, date,
      account: acct.id, method: acct.kind, note: f.note, financeId: f.id, ...(storeId ? { storeId } : {}),
      ...(order ? { appliedOrderId: order.id, appliedOrderNo: order.no } : {}), creator: ctx.user.name, createdAt: new Date().toISOString() };
    if (order) { order[C.paidKey] = round2((order[C.paidKey] || 0) + amount); put(C.col, order, { keepVersion: true }); }
    put('partyPayments', pp);
    audit(ctx, type === 'supplier' ? '供应商付款' : '客户收款', `${party.name} ${amount}${order ? ' ← ' + order.no : '（未核销）'}`);
    return pp;
  });
}
function partyPaymentBatch(ctx) {
  const b = ctx.body, type = b.partyType === 'supplier' ? 'supplier' : 'customer';
  const col = type === 'supplier' ? 'suppliers' : 'customers';
  const party = getParty(col, str(b.partyId, 64)) || fail((type === 'supplier' ? '供应商' : '客户') + '不存在', 404);
  const amount = round2(Number(b.amount));
  if (!(amount > 0)) fail('金额必须大于 0');
  const date = isDate(b.date) ? b.date : today();
  if (date > today()) fail('日期不能晚于今天');
  const ids = Array.isArray(b.orderIds) ? [...new Set(b.orderIds.map(x => String(x || '')).filter(Boolean))] : [];
  if (ids.length < 2) fail('合并收款至少要选两张订单');
  const kind = type === 'supplier' ? 'purchase' : 'sales', C = ORD[kind];
  const acct = pickAccount(b);
  return tx(() => {
    const orders = ids.map(id => get(C.col, id) || fail('订单不存在', 404));
    for (const o of orders) {
      assertStoreAllowed(ctx, o.storeId || o.wh, C.title);
      if (o[C.partyKey] !== party.id) fail(`订单 ${o.no} 不是这个${C.partyLabel}的`);
      if (o.status === '已作废') fail(`订单 ${o.no} 已作废，不能登记收付款`);
    }
    orders.sort((x, y) => (x.date + (x.createdAt || '')).localeCompare(y.date + (y.createdAt || '')));
    const dues = orders.map(o => round2(orderTotal(o) - (o[C.paidKey] || 0)));
    const totalDue = round2(dues.reduce((s, x) => s + x, 0));
    if (amount > totalDue + 0.001) fail(`这些单最多还能${C.payWord} ${totalDue} 元`);
    let chosen=null;
    if(b.allocations!==undefined){
      if(!Array.isArray(b.allocations)||b.allocations.length!==ids.length||new Set(b.allocations.map(a=>a.orderId)).size!==ids.length)fail('逐单核销明细不完整');
      chosen=orders.map((o,i)=>{const a=b.allocations.find(a=>a.orderId===o.id),n=a?gap.money.cents(a.amount):-1;if(n<0||n>gap.money.cents(dues[i]))fail('逐单核销金额超出未结');return n/100;});
      if(gap.money.cents(sum(chosen,n=>n))!==gap.money.cents(amount))fail('逐单核销合计与本次金额不一致');
    }
    let left = amount;
    const allocs = [];
    orders.forEach((o, i) => {
      if (left <= 0.001 || dues[i] <= 0.001) return;
      const take = chosen ? chosen[i] : round2(Math.min(left, dues[i]));
      if(!take)return;
      o[C.paidKey] = round2((o[C.paidKey] || 0) + take);
      put(C.col, o, { keepVersion: true });
      allocs.push({ orderId: o.id, no: o.no, amount: take });
      left = round2(left - take);
    });
    const ref = allocs.map(a => a.no).slice(0, 3).join('、') + (allocs.length > 3 ? `等 ${allocs.length} 张` : '');
    const batchStoreId = orders[0]?.storeId || orders[0]?.wh || defaultStoreFor(ctx);
    const f = {
      id: uid(), date, type: type === 'supplier' ? 'expense' : 'income', category: C.fin[1],
      amount, account: acct.id, method: acct.kind, ref, note: str(b.note, 200),
      partyType: type, partyId: party.id, partyName: party.name, ...(batchStoreId ? { storeId: batchStoreId } : {}), operator: ctx.user.name,
    };
    put('finance', f);
    const pp = {
      id: uid(), partyType: type, partyId: party.id, partyName: party.name, amount, date,
      account: acct.id, method: acct.kind, note: f.note, financeId: f.id, appliedOrders: allocs, ...(batchStoreId ? { storeId: batchStoreId } : {}),
      creator: ctx.user.name, createdAt: new Date().toISOString(),
    };
    if (allocs.length === 1) { pp.appliedOrderId = allocs[0].orderId; pp.appliedOrderNo = allocs[0].no; }
    put('partyPayments', pp);
    audit(ctx, type === 'supplier' ? '供应商合并付款' : '客户合并收款', `${party.name} ${amount}（${allocs.length} 张单）`);
    return pp;
  });
}
function ppAllocs(pp) {
  if (Array.isArray(pp.appliedOrders) && pp.appliedOrders.length) return pp.appliedOrders;
  if (pp.appliedOrderId) return [{ orderId: pp.appliedOrderId, no: pp.appliedOrderNo || '', amount: +pp.amount || 0, date: pp.date }];
  return [];
}
function ppApplied(pp) { return round2(ppAllocs(pp).reduce((s, a) => s + (+a.amount || 0), 0)); }
function ppRemaining(pp) { return round2(Math.max(0, (+pp.amount || 0) - ppApplied(pp))); }
function partyPaymentApply(ctx, id) {
  const b = ctx.body || {}, pp = get('partyPayments', id) || fail('往来款记录不存在', 404);
  if (pp.storeId) assertStoreAllowed(ctx, pp.storeId, '往来收付款');
  const rem = ppRemaining(pp);
  if (rem <= 0.001) fail('这笔往来款已全部核销');
  const kind = pp.partyType === 'supplier' ? 'purchase' : 'sales', C = ORD[kind];
  return tx(() => {
    const order = get(C.col, str(b.orderId, 64)) || fail('关联订单不存在', 404);
    assertStoreAllowed(ctx, order.storeId || order.wh, C.title);
    if (order[C.partyKey] !== pp.partyId) fail(`订单不是这个${C.partyLabel}的`);
    if (order.status === '已作废') fail('已作废订单不能核销');
    const due = round2(orderTotal(order) - (order[C.paidKey] || 0));
    if (due <= 0.001) fail('该订单已结清，无需核销');
    const maxTake = round2(Math.min(rem, due));
    const take = b.amount != null && b.amount !== '' ? round2(Number(b.amount)) : maxTake;
    if (!(take > 0)) fail('核销金额必须大于 0');
    if (take > rem + 0.001) fail(`这笔往来款最多只剩 ${rem} 元可核销`);
    if (take > due + 0.001) fail(`订单最多只能核销 ${due} 元`);
    const allocs = ppAllocs(pp).map(a => ({ ...a }));
    allocs.push({ orderId: order.id, no: order.no, amount: take, date: today() });
    pp.appliedOrders = allocs;
    const left = round2(Math.max(0, (+pp.amount || 0) - allocs.reduce((s, a) => s + (+a.amount || 0), 0)));
    if (allocs.length === 1 && left <= 0.001) {
      pp.appliedOrderId = order.id; pp.appliedOrderNo = order.no;
    } else {
      delete pp.appliedOrderId; delete pp.appliedOrderNo;
    }
    const f = get('finance', pp.financeId) || fail('对应的资金流水不存在');
    const uniqNos = [...new Set(allocs.map(a => a.no).filter(Boolean))];
    f.ref = uniqNos.slice(0, 3).join('、') + (uniqNos.length > 3 ? `等 ${uniqNos.length} 张` : '');
    if (left <= 0.001) f.category = C.fin[1];
    put('finance', f);
    order[C.paidKey] = round2((order[C.paidKey] || 0) + take); put(C.col, order, { keepVersion: true });
    put('partyPayments', pp);
    audit(ctx, '核销往来款', `${pp.partyName} ${take} → ${order.no}${left > 0.001 ? `（剩 ${left}）` : ''}`);
    return { ...pp, appliedOrderNo: order.no, appliedAmount: take, remaining: left };
  });
}
function partyPaymentDelete(ctx, id) {
  return tx(() => {
    const pp = get('partyPayments', id) || fail('往来款记录不存在', 404);
    if (pp.storeId) assertStoreAllowed(ctx, pp.storeId, '往来收付款');
    const kind = pp.partyType === 'supplier' ? 'purchase' : 'sales', C = ORD[kind];
    if ((pp.appliedOrders || []).length) {
      for (const a of pp.appliedOrders) {
        const order = get(C.col, a.orderId);
        if (order) { assertStoreAllowed(ctx, order.storeId || order.wh, C.title); order[C.paidKey] = round2(Math.max(0, (order[C.paidKey] || 0) - a.amount)); put(C.col, order, { keepVersion: true }); }
      }
    } else if (pp.appliedOrderId) {
      const order = get(C.col, pp.appliedOrderId);
      if (order) { assertStoreAllowed(ctx, order.storeId || order.wh, C.title); order[C.paidKey] = round2(Math.max(0, (order[C.paidKey] || 0) - pp.amount)); put(C.col, order, { keepVersion: true }); }
    }
    del('finance', pp.financeId); del('partyPayments', id);
    audit(ctx, '删除往来款', `${pp.partyName} ${pp.amount}`);
  });
}
function saveProject(ctx, id) {
  const b = ctx.body, name = str(b.name, 60);
  if (!name) fail('请填写项目名称');
  const status = ['进行中', '暂停', '已结束'].includes(b.status) ? b.status : '进行中';
  const startDate = b.startDate && !isDate(b.startDate) ? fail('开工日期格式不正确') : (b.startDate || '');
  const endDate = b.endDate && !isDate(b.endDate) ? fail('结束日期格式不正确') : (b.endDate || '');
  if (startDate && endDate && endDate < startDate) fail('结束日期不能早于开工日期');
  return tx(() => {
    if (list('projects').some(p => p.name === name && p.id !== id)) fail('项目名称已存在');
    const old = id ? get('projects', id) || fail('项目不存在', 404) : null;
    const p = { ...(old || { id: uid(), createdAt: new Date().toISOString() }), name, status, startDate, endDate,
      manager: str(b.manager, 32), remark: str(b.remark, 500), creator: old ? old.creator : ctx.user.name };
    if (old && old.name !== name) {
      for (const col of ['stockDocs', 'sales', 'purchases', 'salesReturns', 'purchaseReturns']) {
        for (const r of list(col)) if (r.project === old.name) { r.project = name; put(col, r); }
      }
    }
    put('projects', p);
    audit(ctx, old ? '修改项目' : '新建项目', name);
    return p;
  });
}
function deleteProject(ctx, id) {
  return tx(() => {
    const p = get('projects', id) || fail('项目不存在', 404);
    const used = list('productionOrders').some(o => o.projectId === id) || ['stockDocs', 'sales', 'purchases', 'salesReturns', 'purchaseReturns'].some(col => list(col).some(o => o.project === p.name));
    if (used) fail('这个项目已被单据引用，不能删除');
    del('projects', id);
    audit(ctx, '删除项目', p.name);
  });
}
const PRICE_COL = { customers: { perm: 'sales', name: '客户' }, suppliers: { perm: 'purchase', name: '供应商' } };
function cleanPrices(raw) {
  const out = {};
  for (const [pid, v] of Object.entries(raw && typeof raw === 'object' ? raw : {})) {
    if (v === '' || v == null) continue;
    const p = get('products', pid) || fail('商品不存在或已删除');
    const n = Number(v);
    if (!Number.isFinite(n) || n < 0) fail(`「${p.name}」的专属价不正确`);
    out[pid] = round4(n);
  }
  if (Object.keys(out).length > 5000) fail('专属价最多 5000 个商品');
  return out;
}
function savePrices(ctx, col, id) {
  const P = PRICE_COL[col] || fail('接口不存在', 404);
  return tx(() => {
    const r = get(col, id) || fail(P.name + '不存在', 404);
    if (col === 'customers' && !canSeeCustomer(r, ctx)) fail('只能修改自己负责客户的专属价', 403);
    r.prices = cleanPrices(ctx.body.prices);
    put(col, r); audit(ctx, '设置专属价', `${P.name} ${r.name}：${Object.keys(r.prices).length} 个商品`);
    return r;
  });
}
// 表格导入：每行 往来单位名称 + 商品（编码 / 条码 / 名称）+ 单价；同一单位同一商品以最后一行为准；单价留空 = 删掉这条专属价
function importPrices(ctx, col) {
  const P = PRICE_COL[col] || fail('接口不存在', 404), rows = Array.isArray(ctx.body.rows) ? ctx.body.rows : [];
  if (!rows.length) fail('没有可导入的数据');
  if (rows.length > 20000) fail('一次最多导入 20000 行');
  return tx(() => {
    const parties = list(col), prods = list('products'), errors = [], touched = new Map();
    const byName = new Map(parties.map(x => [x.name, x])), byCode = new Map();
    prods.forEach(p => { for (const c of codesOf(p)) if (!byCode.has(c)) byCode.set(c, p); });
    const byPName = new Map(prods.map(p => [p.name, p]));
    let n = 0;
    rows.forEach((row, k) => {
      const line = k + 2, name = str(row && row.party, 100), code = str(row && row.product, 100), raw = row && row.price;
      if (!name && !code) return;
      const party = touched.get(name) || byName.get(name);
      if (!party) return errors.push(`第 ${line} 行：找不到${P.name}「${name}」`);
      if (col === 'customers' && !canSeeCustomer(party, ctx)) return errors.push(`第 ${line} 行：无权修改客户「${name}」的专属价`);
      const p = byCode.get(code) || byPName.get(code);
      if (!p) return errors.push(`第 ${line} 行：找不到商品「${code}」`);
      party.prices = party.prices || {};
      if (raw === '' || raw == null) delete party.prices[p.id];
      else { const v = Number(raw); if (!Number.isFinite(v) || v < 0) return errors.push(`第 ${line} 行：单价「${raw}」不正确`); party.prices[p.id] = round4(v); }
      touched.set(name, party); n++;
    });
    if (errors.length) fail(errors.slice(0, 10).join('；') + (errors.length > 10 ? `……共 ${errors.length} 处错误` : '') + '。没有导入任何数据，请改好后重新导入');
    touched.forEach(r => put(col, r));
    audit(ctx, '导入专属价', `${P.name} ${touched.size} 个，${n} 行`);
    return { parties: touched.size, rows: n };
  });
}
function deleteOrder(ctx, kind, id) {
  const C = ORD[kind] || fail('接口不存在', 404);
  return tx(() => {
    const o = get(C.col, id) || fail('单据不存在', 404);
    assertStoreAllowed(ctx, o.storeId || o.wh, C.title);
    if ((kind === 'sales' || kind === 'salesReturn') && !allParties(ctx) && !isOwnOrder(o, ctx) && !canSeeCustomer(get('customers', o.customerId), ctx)) fail('只能删除自己负责的单据', 403);
    if (o.status !== '已作废') fail('只能删除已作废的单据');
    if(o[C.paidKey]>0)fail('存在收付款，请先完成冲销',409);
    if(list('invoices').some(x=>x.orderKind===kind&&x.orderId===id)||
       list('contracts').some(x=>x.orderId===id&&x.orderKind===kind||x.sourceLinks?.some(l=>l.id===id&&l.kind===kind))||
       list('documentFiles').some(x=>x.col===C.col&&x.recordId===id))fail('请先核对关联发票、合同或附件，保留来源单据',409);
    del(C.col, id); audit(ctx, '删除' + C.title, o.no);
  });
}
function adjustStock(ctx, id) {
  const { mode, note } = ctx.body, qty = Number(ctx.body.qty);
  if (!Number.isFinite(qty)) fail('数量格式不正确');
  const T = { in: '手工入库', out: '手工出库', check: '盘点调整' }[mode] || fail('不支持的操作');
  const p0 = get('products', id);
  if (!Number.isInteger(qty) && !(p0 && p0.dec)) fail('数量必须为整数（按重量 / 长度卖的商品请在商品档案里打开「允许小数数量」）');
  if (p0 && p0.dec && Math.abs(qty - round4(qty)) > 1e-9) fail('数量最多四位小数');
  if (mode !== 'check' && needApprove(mode)) fail(`已开启${DOC[mode].title}审核，请开${DOC[mode].title}`);
  return tx(() => {
    const p = get('products', id) || fail('商品不存在', 404), wh = activeWh(ctx.body.wh), cur = whQty(p, wh);
    assertStoreAllowed(ctx, wh, '库存调整');
    if(p.archived)fail('商品已停用');
    let d;
    if (mode === 'check') { if (qty < 0) fail('数量不能为负'); d = qty - cur; }
    else { if (qty <= 0) fail('数量必须大于 0'); d = mode === 'in' ? qty : -qty; if (cur + d < 0) fail(`${whName(wh)}库存不足，当前仅 ${cur}`); }
    if (d !== 0) { moveStock(ctx, p, d, T, '', str(note), { wh, batch: { no: T, ...(ctx.body.batch || {}) } }); audit(ctx, T, `${p.name} ${whName(wh)} ${d > 0 ? '+' : ''}${d}`); }
    return { delta: d, stock: whQty(p, wh) };
  });
}
/* ---------- 生产订单：BOM 快照 + 分时领料/完工；金额只保存整数分 ---------- */
const PRODUCTION = { col: 'productionOrders', prefix: 'MO' };
// Decimal -> BigInt: round once per cost line (FIFO sums its consumed layers first).
// Accept the existing yuan prices at the stock boundary without binary float multiplication.
function productionCents(terms) {
  let total = 0n, scale = 0;
  const decimal = v => {
    if (!Number.isFinite(Number(v)) || Number(v) < 0) fail('成本金额不正确');
    const [mantissa, exp = '0'] = String(v).toLowerCase().split('e');
    const [whole, frac = ''] = mantissa.split('.');
    const power = frac.length - Number(exp);
    return power < 0 ? [BigInt(whole + frac) * 10n ** BigInt(-power), 0] : [BigInt(whole + frac), power];
  };
  for (const term of terms) {
    let n = 1n, digits = 0;
    for (const value of term) { const [v, d] = decimal(value); n *= v; digits += d; }
    if (digits > scale) { total *= 10n ** BigInt(digits - scale); scale = digits; }
    total += n * 10n ** BigInt(scale - digits);
  }
  const denominator = 10n ** BigInt(scale), cents = (total * 100n + denominator / 2n) / denominator;
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) fail('成本金额超出安全范围');
  return Number(cents);
}
function productionMoney(n, label) {
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n < 0) fail(label + '必须为非负整数分');
  return n;
}
function productionSum(...values) {
  const n = values.reduce((a, b) => a + BigInt(b), 0n);
  if (n > BigInt(Number.MAX_SAFE_INTEGER)) fail('成本金额超出安全范围');
  return Number(n);
}
function productionGate(ctx, ...perms) {
  for (const perm of ['production.view', ...perms]) if (!ctx.perms.has(perm)) fail('没有权限：' + (PERM_LABEL[perm] || perm), 403);
}
function maskOutsource(ctx,o){
  if(seesCost(ctx.perms))return o;
  const {issueCost,unitCost,unitFee,totalFee,paid,...rest}=o;
  return rest;
}
function outsourceAccess(ctx,o,dir){
  if(!productionOwn(ctx,o))fail('只能处理自己负责的外协单',403);
  if(dir && (!ctx.perms.has('inv.'+dir)||needApprove(dir)&&!ctx.perms.has('inv.approve')))fail('外协过账需要对应出入库及审核权限',403);
}
const productionOwn = (ctx, o) => {
  const sc = userStoreScope(ctx);
  if (sc && !sc.has(o.issueWh) && !sc.has(o.receiptWh)) return false;
  return (o.creatorId === ctx.user.id || ctx.perms.has('production.others')) && (!get('projects', o.projectId)?.pmVersion || pmCanSee(ctx, get('projects', o.projectId)));
};
function productionGet(ctx, id) {
  const o = get(PRODUCTION.col, id) || fail('生产订单不存在', 404);
  if (o.projectId && get('projects', o.projectId)?.pmVersion) pmProject(ctx, o.projectId);
  if (!productionOwn(ctx, o)) fail('只能处理自己的生产订单', 403);
  return o;
}
function maskProduction(ctx, o) {
  if (seesCost(ctx.perms) && (!get('projects',o.projectId)?.pmVersion || pmCost(ctx))) return o;
  const { costs, ...rest } = o;
  return { ...rest, bomSnapshot: o.bomSnapshot.map(({ price, ...l }) => l) };
}
function productionDate(ctx, raw) {
  const date = raw ?? today();
  if (!isDate(date) || fmtDate(new Date(date + 'T12:00:00')) !== date) fail('生产单据日期不正确');
  if (date > today()) fail('单据日期不能晚于今天');
  if (date !== today() && !ctx.perms.has('inv.backdate')) fail('没有补录权限，只能开当天的单据', 403);
  return date;
}
// Key is scoped to account and user, but shared across all production write endpoints.
// Persist both the request hash and response in docs, so backups/restarts preserve retries.
function productionRequest(ctx, action, fn) {
  const key = ctx.body.idempotencyKey;
  if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(key)) fail('请提供 8～100 位 idempotencyKey');
  const canonical = v => Array.isArray(v) ? v.map(canonical) : v && typeof v === 'object'
    ? Object.fromEntries(Object.keys(v).sort().map(k => [k, canonical(v[k])])) : v;
  const hash = crypto.createHash('sha256').update(JSON.stringify([action, canonical(ctx.body)])).digest('hex');
  const id = crypto.createHash('sha256').update(ctx.user.id + ':' + key).digest('hex');
  return tx(() => {
    const old = get('productionRequests', id);
    if (old) {
      if (old.hash !== hash) fail('幂等键已用于不同请求', 409);
      // Recheck ownership on every replay; permissions are checked by the handler.
      for (const o of [].concat(old.result)) productionGet(ctx, o.id);
      return old.result;
    }
    const result = fn();
    put('productionRequests', { id, hash, result, creatorId: ctx.user.id, createdAt: new Date().toISOString() });
    return result;
  });
}
function productionCreate(ctx, b) {
  if (!b || typeof b !== 'object') fail('生产订单格式不正确');
  const p = get('products', str(b.productId, 64)) || fail('成品不存在', 404);
  if (!Number.isSafeInteger(b.qty) || b.qty < 1 || b.qty > 1000000) fail('生产数量必须为 1～1000000 的整数');
  if (p.serial) fail('生产订单 MVP 暂不支持序列号成品');
  const bomSnapshot = cleanBomLines(p, p.bom || []).map(l => {
    if (!l.productId) return l;
    const m = get('products', l.productId);
    return { ...l, name: m.name, sku: m.sku, unit: m.unit, spec: m.spec };
  });
  if (!bomSnapshot.length) fail('成品没有 BOM，请先维护现有商品 BOM');
  for (const l of bomSnapshot) if (l.productId) {
    const m = get('products', l.productId) || fail('BOM 物料已删除');
    if (m.serial) fail('生产订单 MVP 暂不支持序列号物料');
    unitQty(m, { qty: round4(l.qty * b.qty) });
  }
  const project = b.projectId ? get('projects', str(b.projectId, 64)) || fail('项目不存在', 404) : null;
  const issueWh = pickWh(b.issueWh), receiptWh = pickWh(b.receiptWh);
  assertStoreAllowed(ctx, issueWh, '生产订单');
  assertStoreAllowed(ctx, receiptWh, '生产订单');
  const o = { id: uid(), no: nextNo(PRODUCTION), productId: p.id, productName: p.name, unit: p.unit, qty: b.qty,
    bomSnapshot, issueWh, receiptWh, date: productionDate(ctx, b.date),
    ...(project ? { projectId: project.id, project: project.name } : {}), remark: str(b.remark, 500),
    status: '待领料', costs: { materialCents: 0, externalCents: 0, laborCents: 0, overheadCents: 0, totalCents: 0, wipCents: 0, finishedCents: 0 },
    creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString(), ...pmProductionFields(ctx, b, project) };
  put(PRODUCTION.col, o); audit(ctx, '新建生产订单', o.no);
  return o;
}
function productionStockDoc(ctx, o, dir, date, items) {
  const d = { id: uid(), no: nextNo(DOC[dir]), dir, type: dir === 'out' ? '领料出库' : '生产入库',
    productionOrderId: o.id, productionOrderNo: o.no, wh: dir === 'out' ? o.issueWh : o.receiptWh,
    date, time: hhmm(), items, status: '正常', party: '', handler: ctx.user.name, remark: o.remark,
    ...(o.projectId ? { projectId: o.projectId, project: o.project } : {}),
    creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString(), printCount: 0 };
  if (needApprove(dir)) {
    d.approver = ctx.user.name; d.approvedAt = d.createdAt;
    audit(ctx, '审核生产关联' + DOC[dir].title, d.no);
  }
  // Uses the same stock, FIFO/average, batch and log path as existing production receipts.
  // No `bom` flag here: materials have their own issue document and must only move once.
  postStockDoc(ctx, d); put('stockDocs', d);
  return d;
}
function productionCancel(ctx, id) {
  productionGate(ctx);
  if (!ctx.perms.has('inv.void')) fail('撤销生产订单需要库存作废权限', 403);
  const o0 = productionGet(ctx, id);
  assertStoreAllowed(ctx, o0.issueWh, '生产订单');
  assertStoreAllowed(ctx, o0.receiptWh, '生产订单');
  if (o0.projectId && get('projects', o0.projectId)?.pmVersion) fail('项目关联生产订单请到「项目管理」中执行生产撤销', 409);
  if (o0.status === '已取消') fail('生产订单已取消，可直接删除', 409);
  if (o0.status === '待领料') fail('待领料订单尚未领料，直接点击「删除」即可', 409);
  if (!['生产中', '已完成'].includes(o0.status)) fail('当前状态不支持撤销', 409);
  if (o0.issueDocId && !ctx.perms.has('inv.out')) fail('撤销领料需要出库权限', 403);
  if (o0.receiptDocId && !ctx.perms.has('inv.in')) fail('撤销完工入库需要入库权限', 403);
  if ((o0.issueDocId && needApprove('out') || o0.receiptDocId && needApprove('in')) && !ctx.perms.has('inv.approve')) fail('已开启库存审核，撤销生产订单还需要库存审核权限', 403);
  return tx(() => {
    const o = productionGet(ctx, id);
    if (!['生产中', '已完成'].includes(o.status)) fail('生产订单状态已变化，请刷新重试', 409);
    const reason = str(ctx.body?.reason, 500);
    if (o.receiptDocId) {
      const fp = get('products', o.productId);
      const curQty = fp ? whQty(fp, o.receiptWh) : 0;
      if (fp && curQty < o.qty) fail(`成品「${o.productName}」在${whName(o.receiptWh)}当前库存仅 ${curQty}，不足冲回本次完工数量 ${o.qty}（可能已被销售出库或领用），请先退回或作废相关出库单后再撤销`, 409);
    }
    const undoCtx = { ...ctx, body: { reason: reason || '撤销生产订单 ' + o.no }, pmUndoProduction: o.id };
    if (o.receiptDocId) {
      const rd = get('stockDocs', o.receiptDocId);
      if (rd && rd.status !== '已作废') voidStockDoc(undoCtx, o.receiptDocId, true);
    }
    if (o.issueDocId) {
      const idoc = get('stockDocs', o.issueDocId);
      if (idoc && idoc.status !== '已作废') voidStockDoc(undoCtx, o.issueDocId, true);
    }
    if (o.issueDocNo) o.voidedIssueDocNo = o.issueDocNo;
    if (o.receiptDocNo) o.voidedReceiptDocNo = o.receiptDocNo;
    delete o.issueDocId;
    delete o.receiptDocId;
    o.status = '已取消';
    o.cancelReason = reason;
    o.cancelledBy = ctx.user.name;
    o.cancelledAt = new Date().toISOString();
    o.costs = { materialCents: 0, externalCents: 0, laborCents: 0, overheadCents: 0, totalCents: 0, wipCents: 0, finishedCents: 0 };
    put(PRODUCTION.col, o);
    audit(ctx, '撤销生产订单', `${o.no} ${o.productName}${reason ? '；' + reason : ''}`);
    return maskProduction(ctx, o);
  });
}
function productionAction(ctx, id, action) {
  if (action === 'cancel') return productionCancel(ctx, id);
  if (!['issue', 'complete'].includes(action)) fail('接口不存在', 404);
  const dir = action === 'issue' ? 'out' : 'in';
  productionGate(ctx, 'production.' + action, 'inv.' + dir);
  if (needApprove(dir) && !ctx.perms.has('inv.approve')) fail('已开启库存审核，生产过账还需要审核权限', 403);
  productionGet(ctx, id);
  const result = productionRequest(ctx, id + '/' + action, () => {
    const o = productionGet(ctx, id), date = productionDate(ctx, ctx.body.date);
    const project=o.projectId&&get('projects',o.projectId);if(project?.pmVersion&&project.status!=='执行中')fail('项目未执行或已暂停',409);
    ctx.projectId=o.projectId;
    if (action === 'issue') {
      ctx.productionOrderId=o.id;
      if (o.status !== '待领料') fail('只有待领料订单可以领料', 409);
      if (date < o.date) fail('领料日期不能早于订单日期');
      const items = o.bomSnapshot.filter(l => l.productId).map(l => {
        const m = get('products', l.productId) || fail('BOM 物料已删除');
        if (m.serial) fail('物料已启用序列号，不能自动领料');
        return { productId: m.id, ...unitQty(m, { qty: round4(l.qty * o.qty) }), note: o.no };
      });
      const lack = lackOf(items, o.issueWh); if (lack.length) fail(lackText(lack, o.issueWh));
      const d = items.length ? productionStockDoc(ctx, o, 'out', date, items) : null;
      const materialCents = productionSum(...(d ? d.items.map(i => i.costCents) : []));
      const externalCents = productionSum(...o.bomSnapshot.filter(l => !l.productId).map(l => productionCents([[l.qty, o.qty, l.price || 0]])));
      const totalCents = productionSum(materialCents, externalCents);
      Object.assign(o, { status: '生产中', issueDate: date, issuedAt: new Date().toISOString(), issuedBy: ctx.user.name,
        ...(d ? { issueDocId: d.id, issueDocNo: d.no } : {}), costs: { ...o.costs, materialCents, externalCents, totalCents, wipCents: totalCents } });
    } else {
      if (o.status !== '生产中') fail('只有生产中订单可以完工', 409);
      if (date < o.issueDate) fail('完工日期不能早于领料日期');
      const p = get('products', o.productId) || fail('成品已删除');
      if (p.serial) fail('成品已启用序列号，不能自动入库');
      const gathered=pmProductionAmounts(ctx,o);
      const laborCents = productionMoney(gathered?.laborCents ?? ctx.body.laborCents ?? 0, '人工费'), overheadCents = productionMoney(gathered?.overheadCents ?? ctx.body.overheadCents ?? 0, '制造费用');
      if ((laborCents || overheadCents) && !seesCost(ctx.perms)) fail('录入生产费用需要查看成本权限', 403);
      const externalCents=productionSum(o.costs.externalCents,gathered?.externalCents||0);
      const totalCents = productionSum(o.costs.materialCents, externalCents, laborCents, overheadCents);
      // At most two whole-unit lines, each priced in exact cents. Never lose a cent
      // by rounding total/qty to the legacy four-decimal inventory unit price.
      const q = BigInt(o.qty), total = BigInt(totalCents), low = Number(total / q), remainder = Number(total % q);
      const items = [];
      if (o.qty > remainder) items.push({ productId: p.id, qty: o.qty - remainder, price: low / 100, note: o.no });
      if (remainder) items.push({ productId: p.id, qty: remainder, price: (low + 1) / 100, note: o.no });
      const d = productionStockDoc(ctx, o, 'in', date, items);
      if (productionSum(...d.items.map(i => i.costCents)) !== totalCents) fail('成本金额超出现有库存单价的精确表示范围');
      Object.assign(o, { status: '已完成', receiptDocId: d.id, receiptDocNo: d.no, completedDate: date,
        completedAt: new Date().toISOString(), completedBy: ctx.user.name,
        costs: { ...o.costs, externalCents, laborCents, overheadCents, ...(gathered?.expenseCents?{expenseAllocatedCents:gathered.expenseCents}:{}), totalCents, wipCents: 0, finishedCents: totalCents } });
    }
    put(PRODUCTION.col, o); audit(ctx, action === 'issue' ? '生产订单领料' : '生产订单完工', o.no);
    return o;
  });
  return maskProduction(ctx, result);
}

/* ---------- 出入库单 ---------- */
const hhmm = () => { const d = new Date(); return pad(d.getHours()) + ':' + pad(d.getMinutes()); };
function ownDoc(ctx, o) { pmBusinessAccess(ctx,o); if (o.creatorId !== ctx.user.id && !ctx.perms.has('inv.others')) fail('只能处理自己开的单据', 403); }
// 出入库审核：系统设置里按入库 / 出库分别开启；开启后新单据为「待审核」，审核通过才改库存，驳回的单据不影响库存
const needApprove = dir => !!(getMeta('settings', {}).docApprove || {})[dir];
const needOrderApprove = kind => {
  const s = getMeta('settings', {});
  const oa = s.orderApprove && typeof s.orderApprove === 'object' ? s.orderApprove : null;
  if (kind === 'purchase') return oa && typeof oa.purchase === 'boolean' ? oa.purchase : true;
  if (kind === 'sales') return oa && typeof oa.sales === 'boolean' ? oa.sales : !!s.salesApproval;
  return false;
};
function lackOf(items, wh) {
  const allowNeg = canNegStock();
  return Object.entries(qtyByProduct(items)).map(([pid, q]) => ({ p: get('products', pid), q })).filter(x => !x.p || (!allowNeg && whQty(x.p, wh) < x.q));
}
const lackText = (lack, wh) => `${whName(wh)}库存不足：` + lack.map(x => x.p ? `${x.p.name}（需 ${x.q}，现有 ${whQty(x.p, wh)}）` : '商品已删除').join('、');
// 单据入账：逐行改库存，出库行回填成本单价，批次写回明细
function postStockDoc(ctx, o) {
  const source = o.srcOrderKind === 'sales' && get('sales', o.srcOrderId);
  if (source && openApi?.fulfillmentPolicy(source)) {
    openApi.guardFulfillment(source, o.wh || DEFAULT_WH);
    if (source.status !== '待发货' || source.earlyClosed) fail('来源销售订单不能继续出库', 409);
    // A pending document already occupies its quantity; exclude itself before checking its approval.
    validateSourceItems(source, 'sales', o.items, false, o.id);
  }
  if(pmReady&&!pmRestoring)pmBeforeWrite('stockDocs',o,get('stockDocs',o.id));
  ctx={...ctx,projectId:o.projectId||''};
  if (o.srcOrderKind === 'sales') ctx = { ...ctx, reservationOwner: { type: 'sale', id: o.srcOrderId } };
  else if (ctx.productionOrderId) ctx.reservationOwner = { type: 'production', id: ctx.productionOrderId };
  if (o.dir === 'in' && o.bom) bomConsume(ctx, o);
  o.items.forEach(i => {
    const m = moveStock(ctx, get('products', i.productId), o.dir === 'in' ? i.qty : -i.qty, o.type, o.no, i.note || o.party, { price: o.dir === 'in' ? i.price : undefined, date: o.date, wh: o.wh, batch: i.batch, serials: i.serials, preferBatch: i.preferBatch, centCost: !!(o.productionOrderId||o.projectReturnOf) });
    if (o.productionOrderId||o.projectReturnOf) i.costCents = m.costCents;
    if (o.dir === 'out') { i.price = m.unit; if (i.rate) i.uprice = m.unit * i.rate; }
    delete i.batch;
    if (m.alloc) i.batches = m.alloc;
  });
}
function qtyByProduct(items) { const q = {}; items.forEach(i => { q[i.productId] = (q[i.productId] || 0) + i.qty; }); return q; }
/* ---------- 多单位：商品可设辅助单位（如 1 箱 = 12 个），开单可按辅助单位录入；库存、成本一律按基本单位核算 ---------- */
function cleanUnits(raw, base) {
  if (!Array.isArray(raw)) return [];
  if (raw.length > 5) fail('辅助单位最多 5 个');
  const seen = new Set([base]);
  return raw.map(u => {
    const name = str(u && u.name, 10), rate = round4(Number(u && u.rate)), barcode = str(u && u.barcode, 64);
    const hasPrice = u && u.price !== '' && u.price != null, price = Number(u && u.price);
    if (!name) fail('辅助单位名称不能为空');
    if (seen.has(name)) fail(`单位「${name}」重复（不能和基本单位相同）`);
    if (!Number.isFinite(rate) || rate < 0.0001 || rate > 100000 || Math.abs(rate - 1) < 1e-6) fail(`「1 ${name} = ? ${base}」的换算数需在 0.0001 ~ 100000 之间且不能为 1`);
    if (hasPrice && (!Number.isFinite(price) || price < 0)) fail(`「${name}」的销售价不正确`);
    seen.add(name);
    return { name, rate, ...(barcode ? { barcode } : {}), ...(hasPrice ? { price: round4(price) } : {}) };
  });
}
function productBaseUnitUsed(p) {
  if (!p) return false;
  return p.stock !== 0 || (p.units || []).length || list('stockLogs').some(l => l.productId === p.id)
    || list('productionOrders').some(o => o.productId === p.id || o.bomSnapshot.some(l => l.productId === p.id))
    || ['sales', 'purchases', 'salesReturns', 'purchaseReturns'].some(col => list(col).some(o => (o.items || []).some(i => i.productId === p.id)));
}
const codesOf = p => [p.sku, p.barcode, ...(p.units || []).map(u => u.barcode)].filter(Boolean);
// 「箱=12/条码；盒=0.5」→ [{ name, rate, barcode }]，和商品档案里的写法一致
function parseUnitsText(t) {
  return String(t || '').split(/[;；,，\n]+/).map(x => x.trim()).filter(Boolean).map(x => {
    const m = /^1?\s*([^=＝\s\/／\d@＠][^=＝\s\/／@＠]*)\s*[=＝]\s*([\d.]+)\s*[^\d\/／@＠]*?(?:[\/／]\s*([^@＠]+?))?(?:[@＠]\s*([\d.]+))?$/.exec(x);
    if (!m) fail('辅助单位格式不对：「' + x + '」，应写成 箱=12 或 包=0.5');
    return { name: m[1], rate: +m[2], barcode: (m[3] || '').trim(), ...(m[4] != null ? { price: +m[4] } : {}) };
  });
}
// 明细数量按所选单位录入，换算成基本单位：返回 { qty: 基本单位数量, unit, rate, uqty: 录入数量 }
function unitQty(p, i, rowNo) {
  let n = Number(i.qty), name = String(i.unit||'').trim();
  if (!Number.isFinite(n) || n <= 0) fail(`「${p.name}」数量必须大于 0`);
  if (p.serial && !Number.isInteger(n)) fail(`「${p.name}」启用了序列号，数量必须为整数`);
  if (p.dec) {
    const r = round4(n);
    if (Math.abs(n - r) > 1e-9) fail(`「${p.name}」数量最多四位小数`);
    n = r;
  } else if (!Number.isInteger(n)) fail(`「${p.name}」数量必须为正整数（按重量 / 长度卖的商品请在商品档案里打开「允许小数数量」）`);
  safeScaled(n,10000,'数量');
  if (!name || name === p.unit) return { qty: n };
  const u = (p.units || []).find(x => x.name === name);
  if (!u) {
    const at = rowNo ? `第 ${rowNo} 行` : '';
    if (!p.unit) fail(`${at}「${p.name}」缺少基本单位。请到商品管理 → 编辑 → 基本单位，补齐后重新选择商品。`);
    fail(`${at}「${p.name}」没有单位「${name}」，基本单位为「${p.unit}」。请重新选择商品，核对单位、数量和单价后再保存。确需按包装开单时，请到商品管理 → 编辑 → 包装规格与条码 → 添加包装单位，填写实际换算数。`);
  }
  const baseQty = safeScaled(round4(n * u.rate),10000,'换算数量');
  if(!(baseQty>0))fail('换算后的基本数量不能为零');
  if (p.serial && Math.abs(baseQty - Math.round(baseQty)) > 1e-6) fail(`「${p.name}」启用了序列号，换算后的基本单位数量必须为整数`);
  return { qty: baseQty, unit: u.name, rate: u.rate, uqty: n };
}
// 录入的是所选单位的单价，按基本单位保存且不取整，保证 数量 × 单价 等于录入金额
const basePrice = (price, l) => (l.rate ? price / l.rate : price);
/* ---------- BOM（物料清单）：每个商品可挂一份；用量按成品 1 个基本单位计；
   物料可以是商品档案里的商品（成本取商品当前成本），也可以是档案外的物料（手填单价）；
   「生产入库」勾选按 BOM 领料时：按用量扣原料库存，成品入库成本 = 原料实际出库成本 + 档案外物料单价，逐项累加 ---------- */
const BOM_BUILTIN = ['sku', 'name', 'spec', 'unit', 'qty', 'price', 'amount', 'note'];
function bomCols() {
  const c = getMeta('settings', {}).bomCols || {};
  return { show: Array.isArray(c.show) ? c.show : BOM_BUILTIN, custom: Array.isArray(c.custom) ? c.custom : [] };
}
function cleanBomLines(p, raw) {
  if (!Array.isArray(raw)) fail('BOM 格式不正确');
  if (raw.length > 300) fail('一个商品的 BOM 最多 300 行');
  const custom = bomCols().custom, seen = new Set();
  return raw.filter(l => l && (l.productId || str(l.name, 100))).map((l, n) => {
    const at = `第 ${n + 1} 行`, qty = Number(l.qty);
    if (!Number.isFinite(qty) || qty <= 0 || qty > 1e6) fail(`${at}用量需大于 0`);
    const x = {};
    for (const k of custom) { const v = str(l.x && l.x[k], 100); if (v) x[k] = v; }
    const base = { qty: round4(qty), note: str(l.note, 100), ...(Object.keys(x).length ? { x } : {}) };
    if (l.productId) {
      const m = get('products', str(l.productId, 64)) || fail(`${at}的物料不在商品档案里（可能已删除）`);
      if (m.id === p.id) fail(`${at}：BOM 里不能包含商品自己`);
      if (seen.has(m.id)) fail(`${at}：「${m.name}」重复了，同一物料请合并成一行`);
      seen.add(m.id);
      return { productId: m.id, ...base };
    }
    const price = l.price === '' || l.price == null ? 0 : Number(l.price);
    if (!Number.isFinite(price) || price < 0) fail(`${at}单价不正确`);
    const sku = str(l.sku, 40);
    return { ...(sku ? { sku } : {}), name: str(l.name, 100), spec: str(l.spec, 60), unit: String(l.unit||'').trim(), price: round4(price), ...base };
  });
}
// BOM 成本：每个基本单位成品需要的物料成本合计
const bomCost = lines => round4(sum(lines || [], l => l.qty * (l.productId ? ((get('products', l.productId) || {}).cost || 0) : l.price || 0)));
function saveBom(ctx, id) {
  return tx(() => {
    const p = get('products', id) || fail('商品不存在', 404);
    const lines = cleanBomLines(p, ctx.body.lines);
    if (lines.length) p.bom = lines; else delete p.bom;
    // 按 BOM 成本更新成本价：只在没有库存时可以（有库存时成本按移动加权平均，生产入库会按 BOM 自动算）
    if (ctx.body.applyCost) {
      if (!seesCost(ctx.perms)) fail('没有查看成本价的权限', 403);
      if (p.stock) fail(`「${p.name}」还有库存 ${p.stock}，成本价由入库自动计算；请用「生产入库」按 BOM 领料入库，入库成本会按 BOM 自动累加`);
      p.cost = bomCost(lines);
    }
    put('products', p); audit(ctx, '修改 BOM', `${p.name} ${lines.length} 项`);
    return maskProduct(ctx, p);
  });
}
// 批量导入：{ boms: [{ productId, lines }] }，列出的商品整份替换；任何一行出错整批不导入
function importBoms(ctx) {
  const boms = Array.isArray(ctx.body.boms) ? ctx.body.boms : fail('没有可导入的数据');
  if (!boms.length) fail('没有可导入的数据');
  return tx(() => {
    let n = 0;
    for (const b of boms) {
      const p = get('products', str(b && b.productId, 64)) || fail('成品不在商品档案里');
      try { const lines = cleanBomLines(p, b.lines); if (lines.length) p.bom = lines; else delete p.bom; n += lines.length; }
      catch (e) { fail(`「${p.name}」${e.message}`); }
      put('products', p);
    }
    audit(ctx, '导入 BOM', `${boms.length} 个商品 ${n} 行`);
    return { products: boms.length, rows: n };
  });
}
function saveBomCols(ctx) {
  const b = ctx.body, show = (Array.isArray(b.show) ? b.show : BOM_BUILTIN).filter(k => BOM_BUILTIN.includes(k));
  for (const k of ['name', 'qty']) if (!show.includes(k)) show.push(k);
  const custom = [...new Set((Array.isArray(b.custom) ? b.custom : []).map(c => str(c, 12)).filter(Boolean))];
  if (custom.length > 8) fail('自定义列最多 8 个');
  const clash = custom.find(c => ['物料编码', '编码', '物料名称', '名称', '规格', '单位', '用量', '单价', '金额', '备注'].includes(c));
  if (clash) fail(`「${clash}」和内置列重名，换个名字`);
  const s = getMeta('settings', {}); s.bomCols = { show: BOM_BUILTIN.filter(k => show.includes(k)), custom }; setMeta('settings', s);
  audit(ctx, '修改 BOM 表头', custom.join('、'));
  return s.bomCols;
}
// 生产入库按 BOM 领料：在成品入库前调用，扣原料、算出成品单价写回明细；领料记录存在 i.mats，作废时原路退回
function bomConsume(ctx, o) {
  const wh = o.wh || DEFAULT_WH;
  const plan = o.items.map(i => { const p = get('products', i.productId) || fail('单据里有商品已被删除'); return { i, p, lines: p.bom || [] }; });
  const noBom = plan.filter(x => !x.lines.length).map(x => x.p.name);
  if (noBom.length) fail(`「${noBom.join('、')}」没有设置 BOM，不能按 BOM 领料（可以先在商品管理里设置 BOM，或取消「按 BOM 领料」）`);
  // 先汇总检查库存，一次说清缺哪些
  const need = {};
  for (const { i, p, lines } of plan) for (const l of lines) if (l.productId) {
    const q = round4(l.qty * i.qty);
    if (Math.abs(q - Math.round(q)) > 1e-6) fail(`「${p.name}」生产 ${i.qty} 需要「${(get('products', l.productId) || {}).name}」${q}，库存按整数计，请调整 BOM 用量或生产数量`);
    need[l.productId] = (need[l.productId] || 0) + Math.round(q);
  }
  const lack = Object.entries(need).map(([pid, q]) => ({ m: get('products', pid), q })).filter(x => !x.m || whQty(x.m, wh) < x.q);
  if (lack.length) fail('原料不足，不能生产入库：' + lack.map(x => x.m ? `${x.m.name}（需 ${x.q}，${whName(wh)}现有 ${whQty(x.m, wh)}）` : '有物料已被删除').join('、'));
  const serial = Object.keys(need).map(pid => get('products', pid)).find(m => m.serial);
  if (serial) fail(`原料「${serial.name}」启用了序列号，不能自动领料，请先用出库单登记序列号领料`);
  for (const { i, p, lines } of plan) {
    let total = 0; i.mats = [];
    for (const l of lines) {
      if (!l.productId) { total += l.qty * i.qty * (l.price || 0); continue; }
      const m = get('products', l.productId), q = Math.round(l.qty * i.qty);
      const r = moveStock(ctx, m, -q, '生产领料', o.no, p.name, { date: o.date, wh });
      total += q * r.unit;
      i.mats.push({ productId: m.id, qty: q, cost: r.unit, ...(r.alloc ? { batches: r.alloc.map(({ no, expDate, qty }) => ({ no, expDate, qty })) } : {}) });
    }
    i.price = total / i.qty;
    if (i.rate) i.uprice = i.price * i.rate;
  }
}
function bomReturn(ctx, o, reason) {
  const wh = o.wh || DEFAULT_WH;
  o.items.forEach(i => (i.mats || []).forEach(x => {
    const m = get('products', x.productId); if (!m) return;
    moveStock(ctx, m, x.qty, '作废冲回', o.no, reason || '生产入库作废，原料退回', { price: x.cost, wh, alloc: m.batch && x.batches ? x.batches : undefined, undo: o.no, voided: true });
  }));
}
/* ---------- BOM 自动组装 / 拆卸：一次操作生成成对的两张出入库单，物料和成品同时变动 ----------
   组装：按 BOM 领料出库（组装出库），成品按物料实际成本入库（组装入库）
   拆卸：成品按当前成本出库（拆卸出库），成本按各物料 BOM 金额比例分摊回物料入库（拆卸入库） */
function bomTransform(ctx, mode) {
  return tx(() => {
    const b = ctx.body || {};
    const p = get('products', str(b.productId, 40)) || fail('商品不存在或已删除', 404);
    const qty = Number(b.qty);
    if (!Number.isInteger(qty) || qty <= 0) fail('数量必须是正整数');
    if (p.serial) fail(`「${p.name}」启用了序列号，暂不支持自动组装 / 拆卸，请用出入库单逐号登记`);
    const date = isDate(b.date) ? b.date : today();
    if (date > today()) fail('单据日期不能晚于今天');
    if (date !== today() && !ctx.perms.has('inv.backdate')) fail('没有补录权限，只能开当天的单据', 403);
    if (!ctx.perms.has('inv.out') || !ctx.perms.has('inv.in')) fail('组装 / 拆卸需要同时具备入库和出库权限', 403);
    if (needApprove('out') || needApprove('in')) fail('已开启出入库审核，不能直接执行自动组装 / 拆卸，请通过出入库单提交审核');
    const wh = pickWh(b.wh), remark = str(b.remark, 500);
    const lines = p.bom || [];
    if (!lines.length) fail(`「${p.name}」还没有设置 BOM，请先在商品档案里设置`);
    const plan = lines.filter(l => l.productId).map(l => {
      const m = get('products', l.productId) || fail('BOM 里的物料已被删除，请先修改 BOM');
      const need = round4(l.qty * qty);
      if (Math.abs(need - Math.round(need)) > 1e-6) fail(`「${p.name}」${qty} ${p.unit}需要「${m.name}」${need}，库存按整数计，请调整 BOM 用量或数量`);
      return { m, need: Math.round(need) };
    });
    if (!plan.length) fail('BOM 里没有商品档案内的物料，不能自动组装 / 拆卸');
    const base = { wh, date, time: hhmm(), party: '', handler: '', remark, status: '正常', creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString(), printCount: 0 };
    const group = uid();
    const external = round4(sum(lines.filter(l => !l.productId), l => (+l.qty || 0) * qty * (+l.price || 0)));
    let out, into;
    if (mode === 'assemble') {
      const lack = plan.filter(x => whQty(x.m, wh) < x.need);
      if (lack.length) fail('物料不足，不能组装：' + lack.map(x => `${x.m.name}（需 ${x.need}，${whName(wh)}现有 ${whQty(x.m, wh)}）`).join('、'));
      const noOut = nextNo(DOC.out), noIn = nextNo(DOC.in);
      out = { id: uid(), no: noOut, dir: 'out', type: '组装出库', ...base,
        items: plan.map(x => ({ productId: x.m.id, qty: x.need, note: `${p.name} 组装领料` })),
        bomGroup: group, bomMode: mode, bomProduct: p.id };
      postStockDoc(ctx, out);
      const total = sum(out.items, i => i.price * i.qty) + external;
      into = { id: uid(), no: noIn, dir: 'in', type: '组装入库', ...base,
        items: [{ productId: p.id, qty, price: total / qty, note: external ? '含 BOM 档案外物料成本' : '' }],
        bomGroup: group, bomMode: mode, bomProduct: p.id };
      postStockDoc(ctx, into);
      put('stockDocs', out); put('stockDocs', into);
      audit(ctx, 'BOM 组装', `${p.name} × ${qty}，${noOut} / ${noIn}`);
    } else {
      const have = whQty(p, wh);
      if (have < qty) fail(`成品不足，不能拆卸：${p.name}（需 ${qty}，${whName(wh)}现有 ${have}）`);
      const noOut = nextNo(DOC.out), noIn = nextNo(DOC.in);
      out = { id: uid(), no: noOut, dir: 'out', type: '拆卸出库', ...base,
        items: [{ productId: p.id, qty, note: `${p.name} 拆卸` }],
        bomGroup: group, bomMode: mode, bomProduct: p.id };
      postStockDoc(ctx, out);
      const total = out.items[0].price * qty;
      const weights = plan.map(x => x.need * ((x.m.cost || 0)));
      const wsum = sum(weights, x => x), qsum = sum(plan, x => x.need);
      into = { id: uid(), no: noIn, dir: 'in', type: '拆卸入库', ...base,
        items: plan.map((x, i) => {
          const amount = wsum > 0 ? total * weights[i] / wsum : (qsum > 0 ? total * x.need / qsum : 0);
          return { productId: x.m.id, qty: x.need, price: amount / x.need, note: `${p.name} 拆卸入库` };
        }),
        bomGroup: group, bomMode: mode, bomProduct: p.id };
      postStockDoc(ctx, into);
      put('stockDocs', out); put('stockDocs', into);
      audit(ctx, 'BOM 拆卸', `${p.name} × ${qty}，${noOut} / ${noIn}`);
    }
    const showCost = ctx.perms.has('inv.cost');
    const view = d => ({ id: d.id, no: d.no, type: d.type, items: showCost ? d.items : d.items.map(i => ({ productId: i.productId, qty: i.qty })) });
    return { mode, product: p.name, productId: p.id, qty, wh, date,
      ...(showCost ? { unitCost: mode === 'assemble' ? into.items[0].price : out.items[0].price } : {}),
      out: view(out), in: view(into) };
  });
}
// 待建档行的单位是新商品的基本单位建议值，并非用户选中的包装。
// 若保存时已存在唯一匹配的档案，即使建议值碰巧是其包装，也按基本单位入账。
function documentLine(ctx, i, rowNo) {
  const p = i.productId ? (get('products', i.productId) || fail('商品不存在或已删除')) : autoCreateInboundProduct(ctx, i);
  if (!i.productId && !p.unit) fail(`第 ${rowNo} 行「${p.name}」缺少基本单位。请到商品管理 → 编辑 → 基本单位，补齐后重新选择商品。`);
  const l = unitQty(p, i.productId ? i : { qty:i.qty }, rowNo);
  return { p, l };
}
function autoCreateInboundProduct(ctx, i) {
  const name = str(i.productName || i.name, 100);
  if (!name) fail('自动新建商品缺少商品名称');
  if (!ctx.perms.has('prod.edit') && ctx.user.role !== 'admin') fail('没有编辑商品权限，无法自动新建商品', 403);
  const spec = str(i.spec, 80);
  const matches = list('products').filter(p => !p.archived && p.name === name && (!spec || (p.spec || '') === spec));
  if (matches.length > 1) fail('有多个同名商品，请选择具体商品或规格', 409);
  if (matches.length === 1) return matches[0];
  const s = getMeta('settings', {});
  const defUnit = (s && s.defaultUnit && String(s.defaultUnit).trim()) || '个';
  const unit = str(i.unit, 20) || defUnit;
  const cost = Number.isFinite(Number(i.price)) && Number(i.price) >= 0 ? round2(Number(i.price)) : 0;
  const usedSkus = new Set(list('products').map(p => p.sku));
  const prefix = 'P' + today().replace(/-/g, '') + '-';
  let seq = 1;
  while (usedSkus.has(prefix + String(seq).padStart(3, '0'))) seq++;
  const sku = str(i.sku, 40) && !usedSkus.has(str(i.sku, 40)) ? str(i.sku, 40) : (prefix + String(seq).padStart(3, '0'));
  const np = {
    id: uid(), sku, name, spec, category: str(i.category, 60), unit, cost, price: 0, stock: 0, safety: 0,
    wh: {}, remark: '入库/采购单自动新建', createdAt: new Date().toISOString()
  };
  put('products', np);
  audit(ctx, '入库自动新建商品', `${np.sku} ${np.name}`);
  return np;
}
function prepareStockDoc(ctx, dir, b, excludeDocId = null) {
  const D = DOC[dir];
  if (!DOC_TYPES[dir].includes(b.type)) fail('请选择' + D.title.slice(0, 2) + '类型');
  const date = isDate(b.date) ? b.date : today();
  if (date > today()) fail('单据日期不能晚于今天');
  if (date !== today() && !ctx.perms.has('inv.backdate')) fail('没有补录权限，只能开当天的单据', 403);
  const srcKind = b.srcOrderId ? (b.srcOrderKind === 'purchase' || (!b.srcOrderKind && dir === 'in') ? 'purchase' : 'sales') : '';
  const srcOrder = srcKind ? get(srcKind === 'sales' ? 'sales' : 'purchases', str(b.srcOrderId, 64)) : null;
  if (b.srcOrderId && !srcOrder) fail('来源订单不存在');
  const canInPrice = seesCost(ctx.perms);
  const canOutSale = seesSalePrice(ctx.perms) || (srcKind === 'sales' && !!srcOrder);
  const wh = pickWh(b.wh);
  const currentTaxQty=new Map();
  const items = (Array.isArray(b.items) ? b.items : []).filter(i => i && (i.productId || (dir === 'in' && i.autoCreateProduct && str(i.productName || i.name, 100)))).map((i, k) => {
    const { p, l } = documentLine(ctx, i, k + 1);
    // 出库按设置的成本口径计价；入库可填单价（所选单位的单价；看不到成本价的账号按当前成本，来源采购订单按订单净单价）
    const sourceLine=i.sourceLineId?srcOrder?.items.findIndex(x=>x.lineId===i.sourceLineId):Number.isInteger(i.sourceLine)?i.sourceLine:srcOrder?.items.filter(x=>x.productId===p.id).length===1?srcOrder.items.findIndex(x=>x.productId===p.id):-1;
    const source=srcOrder?.items[sourceLine];
    if(srcOrder&&(!source||source.productId!==p.id))fail('履约来源行不匹配；同商品多行请从来源订单带入明细');
    if(get('warehouses',wh)?.archived||get('warehouses',wh)?.systemTransit)fail('不能向停用或系统在途仓开单');
    const poLine=srcKind==='purchase'?source:null;
    const poUnitPrice = poLine ? round6(orderLineEffectiveBasePrice(srcOrder, poLine) * (l.rate || 1)) : null;
    const price = dir === 'in' && canInPrice
      ? (i.price !== undefined && i.price !== '' ? Number(i.price) : (poUnitPrice != null ? poUnitPrice : (p.cost || 0) * (l.rate || 1)))
      : (dir === 'in' && poUnitPrice != null ? poUnitPrice : (p.cost || 0) * (l.rate || 1));
    if (!Number.isFinite(price) || price < 0) fail(`「${p.name}」单价不正确`);
    const lineTax = gap && srcOrder ? gap.taxPortion(srcOrder,source,l.qty,srcKind,excludeDocId,currentTaxQty.get(sourceLine)||0) : null;
    if(lineTax)currentTaxQty.set(sourceLine,round4((currentTaxQty.get(sourceLine)||0)+l.qty));
    const lineBinExplicit = !!str(i.bin, 80);
    const lineBin = str(i.bin, 80) || productBinInWh(p, wh);
    const it = { ...(source ? {sourceLine,sourceLineId:source.lineId} : {}), ...(i.bundleProductId ? { bundleProductId: str(i.bundleProductId, 64), bundleName: str(i.bundleName, 100), bundleQty: round4(Number(i.bundleQty) || 0), bundleBomQty: round4(Number(i.bundleBomQty) || 0) } : {}), ...(lineTax ? {tax:lineTax} : {}), productId: p.id, ...l, ...(lineBin ? { bin: lineBin, ...(lineBinExplicit ? { binExplicit: true } : {}) } : {}), price: dir === 'in' ? basePrice(round6(price), l) : 0, ...(dir === 'in' && l.rate ? { uprice: round6(price) } : {}), ...(dir === 'in' && Number(i.freight) > 0 ? { freight: round2(Number(i.freight)), freightUnit: round4(Number(i.freightUnit || (Number(i.freight) / l.qty))), baseCost: round4(Number(i.baseCost ?? price)) } : {}), note: str(i.note, 100) };
    if (lineTax && dir==='in') { it.price=lineTax.inventoryCents/100/l.qty; if(l.rate)it.uprice=it.price*l.rate; }
    // 出库单价（销售价）：有查看销售价权限或关联销售订单发货时允许记录；库存成本照旧按设置的成本口径
    if (dir === 'out' && canOutSale && i.sale !== undefined && i.sale !== '' && i.sale !== null) {
      const sp = Number(i.sale);
      if (!Number.isFinite(sp) || sp < 0) fail(`「${p.name}」出库单价不正确`);
      it.sale = basePrice(round6(sp), l); if (l.rate) it.usale = round6(sp);
    }
    if (p.serial) it.serials = cleanSerials(p, i.serials, l.qty);
    if (dir === 'in' && p.batch) {
      it.batch = { no: str(i.batchNo, 40), prodDate: isDate(i.prodDate) ? i.prodDate : '', expDate: isDate(i.expDate) ? i.expDate : '' };
      if (it.batch.expDate && it.batch.prodDate && it.batch.expDate < it.batch.prodDate) fail(`「${p.name}」有效期早于生产日期`);
    }
    const preferId = i.preferBatch && typeof i.preferBatch === 'object' ? i.preferBatch.id : i.preferBatch;
    if (dir === 'out' && p.batch && preferId) {
      const bt = get('batches', str(preferId, 64)) || fail(`「${p.name}」所选批次不存在，请重新选择`);
      if (bt.productId !== p.id || bt.wh !== wh) fail(`「${p.name}」所选批次不在当前仓库`);
      it.preferBatch = { id: bt.id, no: bt.no, expDate: bt.expDate || '' };
    }
    return it;
  });
  if (!items.length) fail('请至少添加一个商品');
  let party = str(b.party, 100);
  if (srcOrder) {
    if (srcKind === 'sales' && (dir !== 'out' || b.type !== '销售出库' || srcOrder.status !== '待发货')) fail('只有待发货的销售订单可以生成销售出库单');
    if (srcKind === 'purchase' && (dir !== 'in' || b.type !== '采购入库' || srcOrder.status !== '已审核')) fail('只有已审核的采购订单可以生成采购入库单');
    if (srcKind === 'purchase' && srcOrder.demandWh && wh !== srcOrder.demandWh) fail('请入库到申请指定的需求仓库', 409);
    if (srcKind === 'sales') openApi?.guardFulfillment(srcOrder, wh);
    validateSourceItems(srcOrder, srcKind, items, !!b.allowOver, excludeDocId);
    if (!party) party = (get(srcKind === 'sales' ? 'customers' : 'suppliers', srcOrder[srcKind === 'sales' ? 'customerId' : 'supplierId']) || {}).name || '';
  }
  if (dir === 'out') { const lack = lackOf(items, wh); if (lack.length) fail(lackText(lack, wh)); }
  const sn = items.flatMap(i => i.serials || []);
  if (new Set(sn).size < sn.length) fail('同一张单据里序列号有重复');
  items.forEach(i => { if (i.serials) checkSerials(get('products', i.productId), i.serials, dir === 'in' ? 1 : -1, wh); });
  const useBom = dir === 'in' && b.type === '生产入库' && !!b.bom;
  if (useBom && !ctx.perms.has('bom')) fail('没有权限：' + PERM_LABEL.bom + (enabledModules().includes('bom') ? '' : '（「生产 / BOM」模块未启用）'), 403);
  if (useBom && items.some(i => i.serials)) fail('按 BOM 领料的生产入库暂不支持序列号成品，请取消「按 BOM 领料」');
  return { wh, date, items, srcKind, srcOrder, party, useBom };
}
function productBinInWh(p, whId) {
  if (!p) return '';
  if (whId && p.whBins && typeof p.whBins === 'object' && p.whBins[whId]) return String(p.whBins[whId]);
  if (!whId || whId === DEFAULT_WH) return String(p.defaultBin || '');
  return '';
}
function syncProductBinOnInbound(p, whId, binCode) {
  const code = str(binCode, 80);
  if (!p || !code) return;
  const wid = whId || DEFAULT_WH;
  const whBins = { ...(p.whBins && typeof p.whBins === 'object' ? p.whBins : {}) };
  let changed = false;
  if (whBins[wid] !== code) { whBins[wid] = code; changed = true; }
  const nextDef = wid === DEFAULT_WH ? code : p.defaultBin;
  if (nextDef !== p.defaultBin) changed = true;
  if (changed) put('products', { ...p, whBins, defaultBin: nextDef });
}
function saveStockDoc(ctx, noTx = false) {
  const b = ctx.body, dir = b.dir === 'out' ? 'out' : 'in', D = DOC[dir];
  const run = () => {
    const { wh, date, items, srcKind, srcOrder, party, useBom } = prepareStockDoc(ctx, dir, b, null);
    assertStoreAllowed(ctx, wh, D.title);
    const pending = needApprove(dir);
    let autoSale = null;
    if (dir === 'out' && b.type === '销售出库' && !srcOrder && b.autoCreateSale) {
      if (!ctx.perms.has('sales')) fail('没有权限：销售管理（同步生成销售订单需要销售权限）', 403);
      const cust = b.customerId ? get('customers', str(b.customerId, 64)) : (party ? list('customers').find(c => c.name === party) : null);
      if (!cust) fail('同步生成销售订单需要选择或匹配已建档客户');
      if (!allParties(ctx) && !canSeeCustomer(cust, ctx)) fail('只能为自己负责的客户创建销售订单', 403);
  if(needOrderApprove('sales')&&!ctx.perms.has('sales.approve'))fail('已开启销售审核，请先走销售订单审批或由销售审核人补录',403);
      autoSale = {
        id: uid(), no: nextNo(ORD.sales), customerId: cust.id, date,
        remark: str(b.remark, 500) || '由销售出库单同步生成', handler: str(b.handler, 32) || ctx.user.name,
        ...(str(b.address, 200) ? { address: str(b.address, 200) } : {}),
        discount: 0,
        items: items.map(i => {
          const p = get('products', i.productId) || {};
          const uPrice = i.sale != null && i.sale !== '' ? round4(Number(i.sale)) : round4(Number(p.price || 0));
          return { productId: i.productId, unit: i.unit || p.unit || '个', rate: i.rate || 1, uqty: i.uqty || i.qty, qty: i.qty, price: uPrice, lineDiscount: 0, ...(i.serials ? { serials: i.serials } : {}) };
        }),
        status: pending ? '待发货' : '已完成', received: 0, wh,
        creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString()
      };
  if(needOrderApprove('sales'))Object.assign(autoSale,{approver:ctx.user.name,approvedAt:new Date().toISOString(),approvalSource:'库存补录'});
      Object.assign(autoSale,uxOrderTerms(ctx,'sales',autoSale,null));
      put('sales', autoSale);
      audit(ctx, '新建销售单', `${autoSale.no}（由销售出库同步生成）`);
    }
    const useSrcOrder = srcOrder || autoSale;
    const useSrcKind = srcOrder ? srcKind : (autoSale ? 'sales' : '');
    const custId = str(b.customerId, 64) || (autoSale ? autoSale.customerId : (srcOrder && srcKind === 'sales' ? srcOrder.customerId : ''));
    const o = { id: uid(), no: nextNo(D), dir, type: b.type, ...(useBom ? { bom: true } : {}), wh, date, time: hhmm(), party: party || (autoSale ? (get('customers', autoSale.customerId) || {}).name || '' : ''), handler: str(b.handler, 32), remark: str(b.remark, 500),
      ...(custId ? { customerId: custId } : {}),
      ...(useSrcOrder ? { srcOrderId: useSrcOrder.id, srcOrderNo: useSrcOrder.no, srcOrderKind: useSrcKind } : {}),
      ...(str(b.project, 60) ? { project: str(b.project, 60) } : {}),
      ...(dir === 'out' && (str(b.address, 200) || useSrcOrder?.address) ? { address: str(b.address, 200) || useSrcOrder.address } : {}),
      ...(dir === 'out' && useSrcOrder?.receiver ? { receiver: useSrcOrder.receiver } : {}), ...(dir === 'in' && b.syncBin === false ? { syncBin: false } : {}), items, status: pending ? '待审核' : '正常', creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString(), printCount: 0 };
    if (!pending) {
      postStockDoc(ctx, o);
      if (dir === 'in' && b.syncBin !== false) {
        (b.items || []).forEach((rawIt, idx) => {
          const explicitBin = str(rawIt?.bin, 80);
          if (explicitBin && items[idx]) {
            const prod = get('products', items[idx].productId);
            if (prod) syncProductBinOnInbound(prod, wh, explicitBin);
          }
        });
      }
    }
    put('stockDocs', o);
    if (useSrcOrder) syncSourceOrder(ctx, o);
    audit(ctx, (pending ? '提交' : '新建') + D.title, `${o.no} ${o.type} ${items.length} 项`);
    return noTx ? o : maskStockDoc(ctx, o);
  };
  return noTx ? run() : tx(run);
}
function updateStockDoc(ctx, id) {
  return tx(() => {
    const o = get('stockDocs', id) || fail('单据不存在', 404);
    assertStoreAllowed(ctx, o.wh || o.storeId, DOC[o.dir]?.title || '出入库单');
    if(o.srcOrderKind === 'grain') fail('粮食关联单据请到粮食过磅单修改',409);
    if(o.projectReturnOf)fail('项目退料单不能单独修改，请作废后重新退料',409);
    if (o.productionOrderId) fail('生产订单关联单据不能单独修改、删除或作废', 409);
    ownDoc(ctx, o);
    const dir = o.dir === 'out' ? 'out' : 'in';
    const needPerm = dir === 'out' ? 'inv.out' : 'inv.in';
    if (!ctx.perms.has(needPerm)) fail('没有权限：' + PERM_LABEL[needPerm], 403);
    if (o.status !== '待审核' && o.status !== '已驳回') fail('只有待审核或已驳回的单据可以直接修改；已生效单据请先作废');
    const b = ctx.body || {};
    const { wh, date, items, srcKind, srcOrder, party, useBom } = prepareStockDoc(ctx, dir, b, o.id);
    const prevSrc = o.srcOrderId ? { id: o.srcOrderId, kind: o.srcOrderKind } : null;
    o.type = b.type;
    if (useBom) o.bom = true; else delete o.bom;
    o.wh = wh; o.date = date; o.party = party; o.handler = str(b.handler, 32); o.remark = str(b.remark, 500);
    if (str(b.project, 60)) o.project = str(b.project, 60); else delete o.project;
    if (dir === 'out' && str(b.address, 200)) o.address = str(b.address, 200); else delete o.address;
    if (srcOrder) { o.srcOrderId = srcOrder.id; o.srcOrderNo = srcOrder.no; o.srcOrderKind = srcKind; }
    else { delete o.srcOrderId; delete o.srcOrderNo; delete o.srcOrderKind; }
    o.items = items;
    o.status = '待审核';
    o.editor = ctx.user.name; o.editedAt = new Date().toISOString();
    delete o.rejectReason; delete o.approver; delete o.approvedAt;
    put('stockDocs', o);
    if (prevSrc && (!srcOrder || prevSrc.id !== srcOrder.id)) syncSourceOrder(ctx, { dir, srcOrderId: prevSrc.id, srcOrderKind: prevSrc.kind });
    if (srcOrder) syncSourceOrder(ctx, o);
    audit(ctx, '修改待审' + DOC[dir].title, `${o.no} ${o.type} ${items.length} 项`);
    return maskStockDoc(ctx, o);
  });
}
function deleteStockDoc(ctx, id) {
  return tx(() => {
    const o = get('stockDocs', id) || fail('单据不存在', 404);
    assertStoreAllowed(ctx, o.wh || o.storeId, DOC[o.dir]?.title || '出入库单');
    if(o.srcOrderKind === 'grain') fail('粮食关联单据请在粮食过磅单作废',409);
    if (o.productionOrderId) fail('生产订单关联单据不能单独修改、删除或作废', 409);
    ownDoc(ctx, o);
    if (o.status === '正常') fail('已生效的出入库单不能直接删除，请先作废');
    if (o.status === '已作废') {
      if (!ctx.perms.has('inv.void') && ctx.user.role !== 'admin') fail('没有权限：' + PERM_LABEL['inv.void'], 403);
      del('stockDocs', id);
      list('stockLogs').filter(l => l.ref === o.no).forEach(l => del('stockLogs', l.id));
      syncSourceOrder(ctx, o);
      audit(ctx, '删除作废单据', o.no);
      return { ok: true };
    }
    if (!ctx.perms.has('inv.void') && o.creatorId !== ctx.user.id) fail('没有权限：' + PERM_LABEL['inv.void'], 403);
    del('stockDocs', id);
    syncSourceOrder(ctx, o);
    audit(ctx, '删除未审核' + DOC[o.dir].title, o.no);
    return { ok: true };
  });
}
function importStockDocs(ctx) {
  const rows = Array.isArray(ctx.body.rows) ? ctx.body.rows : fail('没有可导入的单据数据');
  if (rows.length > 5000) fail('一次最多导入 5000 行');
  const groups = new Map(), products = list('products'), warehouses = list('warehouses'), customers = list('customers'), suppliers = list('suppliers');
  const dirOf = v => {
    const x = String(v || '').trim().toLowerCase();
    if (['in', '入库', '入库单'].includes(x)) return 'in';
    if (['out', '出库', '出库单'].includes(x)) return 'out';
    if (['sales', '销售', '销售单'].includes(x)) return 'sales';
    if (['purchase', '采购', '采购单'].includes(x)) return 'purchase';
    return fail(`方向「${v || ''}」不正确，请填入库、出库、销售或采购`);
  };
  let prev = null;
  rows.forEach((raw0, i) => {
    const line = Number.isInteger(raw0._row) ? raw0._row : i + 2;
    const blank = v => v === undefined || v === null || String(v).trim() === '';
    if (i === 0) {
      const missing = [];
      if (blank(raw0.doc) && rows.length > 1) missing.push('单据编号');
      if (blank(raw0.dir)) missing.push('方向');
      if (missing.length) fail(`第 ${line} 行：第一行缺少必填项（${missing.join('、')}）`);
    }
    const raw = { ...raw0 };
    if (prev) {
      const sameDoc = blank(raw.doc);
      if (sameDoc) raw.doc = prev.doc;
      if (blank(raw.date)) raw.date = prev.date;
      if (blank(raw.dir)) raw.dir = prev.dir;
      if (blank(raw.party)) raw.party = prev.party;
      if (sameDoc && blank(raw.type)) raw.type = prev.type;
      if (sameDoc && blank(raw.wh)) raw.wh = prev.wh;
    }
    const key = str(raw.doc, 40) || `第${line}行`;
    const dir = dirOf(raw.dir), date = String(raw.date || '').trim().replace(/\//g, '-') || today();
    if (!isDate(date)) fail(`第 ${line} 行：日期格式应为 YYYY-MM-DD`);
    if (date > today()) fail(`第 ${line} 行：单据日期不能晚于今天`);
    const rawType = String(raw.type || '').trim();
    const type = dir === 'in' || dir === 'out' ? (DOC_TYPES[dir].includes(rawType) ? rawType : (dir === 'in' ? '其他入库' : '其他出库')) : (dir === 'sales' ? '销售单' : '采购单');
    const whText = String(raw.wh || '').trim();
    const wh = whText ? (warehouses.find(w => w.name === whText || w.id === whText) || fail(`第 ${line} 行：仓库「${whText}」不存在`)).id : DEFAULT_WH;
    prev = { doc: key, date, dir: raw.dir, party: str(raw.party, 100), type: rawType, wh: whText };
    const code = String(raw.sku || raw.barcode || raw.name || '').trim();
    const exact = products.find(x => x.sku === code) || products.find(x => x.barcode === code);
    const names = exact ? [] : products.filter(x => x.name === code);
    if (names.length > 1) fail(`第 ${line} 行：商品「${code}」存在多个同名规格，请填写唯一编码或条码`);
    const p = exact || names[0];
    if (!p) fail(`第 ${line} 行：商品「${code || '空'}」不存在`);
    if (p.serial && !raw.serials) fail(`第 ${line} 行：请填写序列号，每个号以换行或分号分隔`);
    if (p.batch && dir === 'in' && !raw.batchNo) fail(`第 ${line} 行：请填写入库批号`);
    const qty = Number(raw.qty);
    let uq;
    try { uq = unitQty(p, { qty, unit: String(raw.unit || p.unit).trim() || p.unit }); }
    catch (e) { fail(`第 ${line} 行：${e.message}`); }
    const uRate = uq.rate || 1;
    let price = raw.price === '' || raw.price == null ? undefined : Number(raw.price);
    if (price !== undefined && (!Number.isFinite(price) || price < 0)) fail(`第 ${line} 行：单价不正确`);
    if ((dir === 'sales' || dir === 'purchase') && price === undefined) price = round6((dir === 'sales' ? (p.price || 0) : (p.cost || 0)) * uRate);
    const rawFreight = raw.freight === '' || raw.freight == null ? 0 : Number(raw.freight);
    const rawUnitFreight = raw.unitFreight === '' || raw.unitFreight == null ? 0 : Number(raw.unitFreight);
    if (!Number.isFinite(rawFreight) || rawFreight < 0 || !Number.isFinite(rawUnitFreight) || rawUnitFreight < 0) fail(`第 ${line} 行：运费金额不能为负数`);
    const lineFreight = (dir === 'in' || dir === 'purchase') ? (rawUnitFreight > 0 ? round2(rawUnitFreight * qty) : round2(rawFreight)) : 0;
    const freightUnit = lineFreight > 0 ? round4(lineFreight / qty) : 0;
    const baseCostVal = dir === 'in' ? (price !== undefined ? price : round6((p.cost || 0) * uRate)) : price;
    const effectivePrice = dir === 'in' && lineFreight > 0 ? round4((baseCostVal || 0) + freightUnit) : price;
    const item = { note: str(raw.note,500), ...(raw.serials ? {serials:Array.isArray(raw.serials)?raw.serials:String(raw.serials).split(/[;；\r\n]+/).map(x=>x.trim()).filter(Boolean)} : {}), ...(raw.batchNo ? {batchNo:str(raw.batchNo,40),prodDate:raw.prodDate||'',expDate:raw.expDate||''} : {}), ...(raw.taxMode ? {taxMode:raw.taxMode} : {}), ...(raw.taxRate!=='' && raw.taxRate!=null ? {taxRate:raw.taxRate} : {}),deductible:['true','是','1',true].includes(raw.deductible), productId: p.id, unit: String(raw.unit || p.unit).trim() || p.unit, qty, ...(dir === 'out' ? { sale: price } : { price: effectivePrice }), ...(lineFreight > 0 ? { baseCost: round4(baseCostVal || 0), freight: lineFreight, freightUnit } : {}) };
    const partyText = str(raw.party, 100);
    const party = dir === 'sales' ? customers.find(x => x.name === partyText || x.id === partyText) : dir === 'purchase' ? (suppliers.find(x => x.name === partyText || x.id === partyText) || customers.find(x => x.name === partyText || x.id === partyText)) : null;
    if ((dir === 'sales' || dir === 'purchase') && !party) fail(`第 ${line} 行：${dir === 'sales' ? '客户' : '供应商'}「${partyText || '空'}」不存在`);
    const g = groups.get(key) || { key, dir, type, date, wh, party: partyText, partyId: party ? party.id : '', address: str(raw.address, 200), handler: str(raw.handler, 32), project: str(raw.project, 60), remark: str(raw.remark, 500), landedCost: 0, items: [] };
    for (const [k, v] of Object.entries({ dir, type, date, wh, partyId: party ? party.id : '' })) if (g[k] !== v) fail(`第 ${line} 行：同一单据编号「${key}」的${k === 'dir' ? '方向' : k === 'type' ? '业务类型' : k === 'date' ? '日期' : k === 'wh' ? '仓库' : '往来单位'}不一致`);
    if (dir === 'purchase' && lineFreight > 0) g.landedCost = round2((g.landedCost || 0) + lineFreight);
    g.items.push(item); groups.set(key, g);
  });
  return tx(() => {
    const created = [];
    for (const g of groups.values()) {
      if (g.dir === 'in' && !ctx.perms.has('inv.in')) fail('没有权限批量导入入库单');
      if (g.dir === 'out' && !ctx.perms.has('inv.out')) fail('没有权限批量导入出库单');
      if (g.dir === 'sales' && !ctx.perms.has('sales')) fail('没有权限批量导入销售单');
      if (g.dir === 'purchase' && !ctx.perms.has('purchase')) fail('没有权限批量导入采购单');
      assertStoreAllowed(ctx, g.wh, g.dir === 'sales' ? '销售单' : g.dir === 'purchase' ? '采购单' : DOC[g.dir].title);
      // Save the source identity with the actual document, inside the same transaction.
      // Explicit source numbers may not be silently reused for changed contents.
      const fingerprint = crypto.createHash('sha256').update(JSON.stringify(g)).digest('hex');
      const sourceKey = JSON.stringify([g.dir, g.partyId, /^第\d+行$/.test(g.key) ? fingerprint : g.key]);
      const col = g.dir === 'sales' ? 'sales' : g.dir === 'purchase' ? 'purchases' : 'stockDocs';
      const existing = list(col).find(o => o.importSource?.key === sourceKey);
      if (existing) {
        assertStoreAllowed(ctx, existing.storeId || existing.wh, g.dir === 'sales' ? '销售单' : g.dir === 'purchase' ? '采购单' : DOC[g.dir].title);
        if (g.dir === 'sales' && !allParties(ctx) && !isOwnOrder(existing, ctx) && !canSeeCustomer(get('customers', existing.customerId), ctx)) fail('只能操作自己负责的单据', 403);
        if (existing.importSource.fingerprint !== fingerprint) fail(`来源单号「${g.key}」已导入且内容不同，请核对原单`, 409);
        if ((g.dir === 'in' || g.dir === 'out') && existing.status === '已作废') fail(`来源单号「${g.key}」对应单据已作废，请核对原单`, 409);
        if ((g.dir === 'sales' || g.dir === 'purchase') && existing.status === '已作废') fail(`来源单号「${g.key}」对应订单已作废，请核对原单`, 409);
        created.push(existing); continue;
      }
      if (g.dir === 'sales' || g.dir === 'purchase') {
        const ord = saveOrder({ ...ctx, body: { partyId: g.partyId, date: g.date, storeId: g.wh, address: g.address, handler: g.handler, remark: g.remark, ...(g.dir === 'purchase' && g.landedCost > 0 ? { landedCost: g.landedCost, landedMethod: 'line' } : {}), items: g.items } }, g.dir, null, true);
        if (g.dir === 'purchase' && g.landedCost > 0) {
          const savedPo = get('purchases', ord.id);
          if (savedPo && savedPo.items) {
            savedPo.items.forEach((it, idx) => {
              const srcIt = g.items[idx];
              if (srcIt && srcIt.freight > 0) {
                it.baseCost = srcIt.baseCost;
                it.freight = srcIt.freight;
                it.freightUnit = srcIt.freightUnit;
              }
            });
            savedPo.landedCost = g.landedCost;
            put('purchases', savedPo);
          }
        }
        created.push(ord);
      } else {
        created.push(saveStockDoc({ ...ctx, body: { dir: g.dir, type: g.type, date: g.date, wh: g.wh, party: g.party, handler: g.handler, project: g.project, remark: g.remark, items: g.items } }, true));
      }
      const saved = get(col, created[created.length - 1].id);
      put(col, { ...saved, importSource: { key: sourceKey, fingerprint } });
    }
    audit(ctx, '批量导入单据', `${created.length} 张，${rows.length} 行`);
    return { docs: created.length, rows, numbers: created.map(o => o.no) };
  });
}
function approveStockDoc(ctx, id, pass, noTx=false) {
  const run=() => {
    const o = get('stockDocs', id) || fail('单据不存在', 404);
    assertStoreAllowed(ctx, o.wh || o.storeId, DOC[o.dir]?.title || '出入库单');
    if (o.status !== '待审核') fail(`单据当前状态为「${o.status}」，不能审核`);
    const grain=o.srcOrderKind==='grain'?get('grainDocs',o.srcOrderId):null;if(grain?.approval?.state==='pending'&&!ctx.agBusinessConfirm)fail('请从粮食模块独立审批，不能绕过业务确认',409);
    const wh = o.wh || DEFAULT_WH, now = new Date().toISOString();
    if (pass) {
      if(o.srcOrderKind==='purchase'){
        const po=get('purchases',o.srcOrderId);
        if(!po||po.status!=='已审核'||po.earlyClosed)fail('采购来源已失效，不能入库',409);
        if(po.demandWh && wh !== po.demandWh) fail('请入库到申请指定的需求仓库', 409);
        validateSourceItems(po,'purchase',o.items,true,o.id);
      }
      if (o.items.some(i => !get('products', i.productId))) fail('单据里有商品已被删除，不能审核通过，请驳回');
      if (o.dir === 'out') { const lack = lackOf(o.items, wh); if (lack.length) fail(lackText(lack, wh)); }
      postStockDoc(ctx, o);
      if (o.dir === 'in' && o.syncBin !== false) {
        for (const it of o.items || []) {
          if (it.bin && it.binExplicit) {
            const prod = get('products', it.productId);
            if (prod) syncProductBinOnInbound(prod, wh, it.bin);
          }
        }
      }
      Object.assign(o, { status: '正常', approver: ctx.user.name, approvedAt: now });
    } else Object.assign(o, { status: '已驳回', approver: ctx.user.name, approvedAt: now, rejectReason: str(ctx.body.reason, 200) || fail('请填写驳回原因') });
    put('stockDocs', o);
    if (o.srcOrderKind === 'grain' && o.srcOrderId) {
      const gd = get('grainDocs', o.srcOrderId);
      if (gd) {
        if (pass && o.dir === 'out' && o.items && o.items[0] && o.items[0].price != null) {
          gd.unitCost = o.items[0].price;
          put('grainDocs', gd);
        } else if (!pass && gd.status === '正常') {
          gd.status = '已驳回';
          gd.rejectReason = o.rejectReason;
          put('grainDocs', gd);
        }
      }
    }
    if (o.srcOrderKind === 'purchase' && o.srcOrderId) {
      const po = get('purchases', o.srcOrderId);
      if (po) {
        let poDirty = false;
        if (pass) {
          const doneAfter = orderFulfilledByLine(po, 'purchase', false);
          const projected = {
            ...po,
            items: po.items.map((ln, k) => ln.pendingCloseDocId === o.id ? { ...ln, lineClosed: true, fulfilledQty: doneAfter[k]?.qty || 0 } : { ...ln, fulfilledQty: doneAfter[k]?.qty || 0 }),
          };
          if (po.items.some(ln => ln.pendingCloseDocId === o.id) && (po.paid || 0) > orderTotal(projected) + 0.001) {
            fail(`采购单已付款 ${po.paid} 元超过差额结案后的应付金额 ${orderTotal(projected)} 元，请先处理退款/冲抵后再审核`, 409);
          }
          po.items.forEach(ln => {
            if (ln.pendingCloseDocId === o.id) {
              ln.lineClosed = true;
              ln.lineClosedDocId = o.id;
              delete ln.pendingCloseDocId;
              poDirty = true;
            }
          });
        } else {
          po.items.forEach(ln => {
            if (ln.pendingCloseDocId === o.id) { delete ln.pendingCloseDocId; poDirty = true; }
            if (ln.lineClosedDocId === o.id) { delete ln.lineClosed; delete ln.lineClosedDocId; poDirty = true; }
          });
        }
        if (poDirty) put('purchases', po, { keepVersion: true });
      }
    }
    syncSourceOrder(ctx, o);
    audit(ctx, (pass ? '审核' : '驳回') + DOC[o.dir].title, o.no + (pass ? '' : ' ' + o.rejectReason));
    return maskStockDoc(ctx, o);
  };return noTx?run():tx(run);
}
function voidStockDoc(ctx, id, inBomTransaction = false) {
  const run = () => {
    const o = get('stockDocs', id) || fail('单据不存在', 404);
    assertStoreAllowed(ctx, o.wh || o.storeId, DOC[o.dir]?.title || '出入库单');
    if (o.productionOrderId && ctx.pmUndoProduction !== o.productionOrderId) fail('生产订单关联单据不能单独修改、删除或作废', 409);
    ownDoc(ctx, o);
    if (o.bomGroup && !inBomTransaction) {
      const pair = list('stockDocs').filter(d => d.bomGroup === o.bomGroup);
      if (pair.length !== 2 || !pair.some(d => d.dir === 'in') || !pair.some(d => d.dir === 'out')) fail('BOM 配对单据不完整，不能作废', 409);
      if (!ctx.perms.has('inv.void')) fail('没有权限：' + PERM_LABEL['inv.void'], 403);
      pair.forEach(d => { ownDoc(ctx, d); if (d.status !== '正常') fail('BOM 配对单据状态不一致，不能作废', 409); });
      // Remove the generated goods first, then restore consumed goods, in one transaction.
      pair.sort((a, b) => (a.dir === 'in' ? -1 : 1) - (b.dir === 'in' ? -1 : 1))
        .forEach(d => voidStockDoc(ctx, d.id, true));
      return maskStockDoc(ctx, get('stockDocs', id));
    }
    if(['grainReturn','grainConfirm','outsource'].includes(o.srcOrderKind))fail('业务关联库存单不能单独作废',409);
    if (o.srcOrderKind === 'grain') fail('粮食关联单据请在粮食过磅单作废');
    if (o.status === '已作废') fail('单据已作废');
    if (o.status === '待审核' || o.status === '已驳回') {  // 还没改过库存，作废只改状态；制单人可以作废自己的
      if (!ctx.perms.has('inv.void') && o.creatorId !== ctx.user.id) fail('没有权限：' + PERM_LABEL['inv.void'], 403);
      Object.assign(o, { status: '已作废', voidBy: ctx.user.name, voidAt: new Date().toISOString(), voidReason: str(ctx.body.reason, 200) });
      put('stockDocs', o);
      if (o.srcOrderKind === 'purchase' && o.srcOrderId) {
        const po = get('purchases', o.srcOrderId);
        if (po) {
          let poDirty = false;
          po.items.forEach(ln => {
            if (ln.pendingCloseDocId === o.id) { delete ln.pendingCloseDocId; poDirty = true; }
            if (ln.lineClosedDocId === o.id) { delete ln.lineClosed; delete ln.lineClosedDocId; poDirty = true; }
          });
          if (poDirty) put('purchases', po, { keepVersion: true });
        }
      }
      syncSourceOrder(ctx, o);
      voidShipmentsOf('out', o.id);
      audit(ctx, '作废' + DOC[o.dir].title, o.no + (o.voidReason ? ' ' + o.voidReason : ''));
      return maskStockDoc(ctx, o);
    }
    if (!ctx.perms.has('inv.void')) fail('没有权限：' + PERM_LABEL['inv.void'], 403);
    if (o.srcOrderKind === 'grain') fail('粮食收购生成的入库单请在「粮食收购」页面作废');
    if (o.srcOrderKind === 'eng') fail('工程单生成的出库单请在「工程结算」页面作废');
    if (o.srcOrderKind === 'repair') fail('维修领料单请在「维修工单」页面作废');
    if (o.srcOrderId && ['sales', 'purchase'].includes(o.srcOrderKind || (o.dir === 'out' ? 'sales' : 'purchase'))) {
      const returns = o.dir === 'out' ? 'salesReturns' : 'purchaseReturns';
      if (list(returns).some(r => r.srcId === o.srcOrderId && r.status !== '已作废')) fail('来源订单已有退货单，请先作废退货单再作废出入库单', 409);
    }
    const isRetDoc = o.srcOrderKind === 'salesReturn' || o.srcOrderKind === 'purchaseReturn';
    const retOrd = isRetDoc && o.srcOrderId ? get(ORD[o.srcOrderKind].col, o.srcOrderId) : null;
    if (retOrd && (retOrd.refunded || 0) > 0) fail('关联退货单已有退款或冲抵记录，不能作废此出入库单');
    const need = qtyByProduct(o.items), wh = o.wh || DEFAULT_WH;
    if (o.dir === 'in') {  // 入库单作废要把货扣回来
      const lack = Object.entries(need).map(([pid, q]) => ({ p: get('products', pid), q })).filter(x => x.p && whQty(x.p, wh) < x.q);
      if (lack.length) fail('库存已被领用，无法作废：' + lack.map(x => `${x.p.name}（需扣回 ${x.q}，${whName(wh)}现有 ${whQty(x.p, wh)}）`).join('、'));
    }
    const reason = str(ctx.body.reason, 200);
    const undoRef = retOrd ? retOrd.no : o.no;
    // 保留现有流水并标记 voided，避免作废单据计入统计
    list('stockLogs').filter(l => (l.ref === o.no || (retOrd && l.ref === retOrd.no)) && !l.voided)
      .forEach(l => put('stockLogs', { ...l, voided: true }));
    // 入库单作废：按原入库单价冲减；出库单作废：按原出库成本退回；批次原路冲回
    o.items.forEach(i => {
      const p = get('products', i.productId); if (!p) return;
      const alloc = p.batch && i.batches ? i.batches : undefined;
      moveStock(ctx, p, o.dir === 'in' ? -i.qty : i.qty, '作废冲回', o.no, reason, o.dir === 'in' ? { reversePrice: i.price, wh, alloc, undo: undoRef, voided: true } : { price: i.price, wh, alloc, undo: undoRef, voided: true });
    });
    if (o.dir === 'in' && o.bom) bomReturn(ctx, o, reason);  // 生产入库：领用的原料退回
    if (retOrd && retOrd.status !== '已作废') {
      retOrd.status = ORD[o.srcOrderKind].statuses[0];
      delete retOrd.stockDocId; delete retOrd.stockDocNo; delete retOrd.postDate; delete retOrd.approver; delete retOrd.approvedAt; delete retOrd.approveNote;
      put(ORD[o.srcOrderKind].col, retOrd);
    }
    Object.assign(o, { status: '已作废', voidBy: ctx.user.name, voidAt: new Date().toISOString(), voidReason: reason });
    put('stockDocs', o);
    if (o.dir === 'in' && o.srcOrderKind === 'purchase' && o.srcOrderId) {
      const po = get('purchases', o.srcOrderId);
      if (po) {
        let poDirty = false;
        po.items.forEach(ln => {
          if (ln.pendingCloseDocId === o.id) { delete ln.pendingCloseDocId; poDirty = true; }
          if (ln.lineClosedDocId === o.id) { delete ln.lineClosed; delete ln.lineClosedDocId; poDirty = true; }
        });
        if (poDirty) put('purchases', po, { keepVersion: true });
      }
    }
    syncSourceOrder(ctx, o);
    if (o.dir === 'in' && o.srcOrderKind === 'purchase') revokeLinkedSalesArrivalNotice(ctx, o);
    voidShipmentsOf('out', o.id);
    audit(ctx, '作废' + DOC[o.dir].title, o.no + (reason ? ' ' + reason : ''));
    return maskStockDoc(ctx, o);
  };
  return inBomTransaction ? run() : tx(run);
}
function markPrinted(ctx, id) {
  return tx(() => {
    const o = get('stockDocs', id) || fail('单据不存在', 404);
    ownDoc(ctx, o);
    o.printCount = (o.printCount || 0) + 1; put('stockDocs', o);
    audit(ctx, '打印' + DOC[o.dir].title, `${o.no} 第 ${o.printCount} 次`);
    return { printCount: o.printCount };
  });
}
/* ---------- 盘点单：新建（快照账面）→ 录入实盘 → 审核（按审核时的账面生成盘盈 / 盘亏） ---------- */
const CHECK = { col: 'checkDocs', prefix: 'PD', title: '盘点单' };
function applyCounts(o, lines) {
  const wh = o.wh || DEFAULT_WH;
  const byId = new Map(o.lines.map(l => [l.productId, l]));
  for (const x of Array.isArray(lines) ? lines : []) {
    if (!x || !x.productId) continue;
    const p = get('products', x.productId);
    let l = byId.get(x.productId);
    if (!l && x.add && p) {
      l = { productId: p.id, book: whQty(p, wh), counted: null };
      o.lines.push(l);
      byId.set(p.id, l);
    }
    if (!l) continue;
    if (x.counted === null || x.counted === '' || x.counted === undefined) { l.counted = null; continue; }
    const n = Number(x.counted);
    if (p && p.dec) {
      const r = round4(n);
      if (!Number.isFinite(n) || n < 0 || Math.abs(n - r) > 1e-9) fail('实盘数量必须是非负数字（最多四位小数）');
      l.counted = r;
    } else {
      if (!Number.isInteger(n) || n < 0) fail('实盘数量必须是非负整数');
      l.counted = n;
    }
  }
}
function createCheck(ctx) {
  const b = ctx.body, cat = categoryName(b.category??'',true), empty = !!b.empty;
  const wh = activeWh(b.wh);
  assertStoreAllowed(ctx, wh, '盘点单');
  const binRoom = str(b.binRoom, 40), binShelf = str(b.binShelf, 40), binLayer = str(b.binLayer, 40), binCode = str(b.binCode, 80);
  const hasBinFilter = !!(binRoom || binShelf || binLayer || binCode);
  const whBinRecords = hasBinFilter ? list('warehouseBins').filter(x => x.whId === wh) : [];
  const allowedBinCodes = hasBinFilter ? new Set(whBinRecords.filter(x =>
    (!binRoom || x.room === binRoom) &&
    (!binShelf || x.shelf === binShelf) &&
    (!binLayer || x.layer === binLayer) &&
    (!binCode || x.code === binCode)
  ).map(x => x.code)) : null;
  let ps = empty ? [] : list('products').filter(p=>!p.archived);
  if (!empty) {
    if (cat) ps = ps.filter(p => categoryMatch(p.category,cat));
    if (hasBinFilter) {
      ps = ps.filter(p => {
        const pb = productBinInWh(p, wh);
        if (!pb) return false;
        if (allowedBinCodes && allowedBinCodes.has(pb)) return true;
        if (binCode && pb === binCode) return true;
        if (binRoom && !binShelf && !binLayer && !binCode && (pb === binRoom || pb.startsWith(binRoom + '-'))) return true;
        if (binRoom && binShelf && !binLayer && !binCode && (pb === binRoom + '-' + binShelf || pb.startsWith(binRoom + '-' + binShelf + '-'))) return true;
        return false;
      });
    }
    if (Array.isArray(b.productIds) && b.productIds.length) { const s = new Set(b.productIds); ps = ps.filter(p => s.has(p.id)); }
    if (!ps.length) fail('没有符合条件的商品');
    ps.sort((x, y) => {
      const bx = productBinInWh(x, wh), by = productBinInWh(y, wh);
      if (bx !== by) { if (!bx) return 1; if (!by) return -1; return bx.localeCompare(by, 'zh-CN', { numeric: true }); }
      return String(x.sku).localeCompare(String(y.sku));
    });
  }
  const binLabel = [binRoom, binShelf, binLayer, binCode].filter(Boolean).join('/');
  const scope = empty ? (str(b.scope, 60) || '扫码自由盘点') : (hasBinFilter ? '货位：' + binLabel : cat ? '分类：' + cat : b.productIds && b.productIds.length ? `指定 ${ps.length} 个商品` : '全部商品');
  return tx(() => {
    const o = { id: uid(), no: nextNo(CHECK), wh, date: today(), time: hhmm(), scope,
      remark: str(b.remark, 500), lines: ps.map(p => ({ productId: p.id, ...(productBinInWh(p, wh) ? { bin: productBinInWh(p, wh) } : {}), book: whQty(p, wh), counted: null })), status: '盘点中',
      creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString(), version:1, blind:!!b.blind, reviewRequired:!!b.reviewRequired, assignments:b.assignments||{}, allowAdd:empty };
    if(typeof o.assignments!=='object'||Array.isArray(o.assignments))fail('盘点分工格式错误');
    for(const [pid,userId] of Object.entries(o.assignments)){const u=S.userById.get(userId);if(!o.lines.some(l=>l.productId===pid)||!u||!effectivePerms(u).has('inv.check'))fail('盘点商品或分配人员不正确');}
    put('checkDocs', o); audit(ctx, '新建盘点单', `${o.no} ${o.scope} ${o.lines.length} 项`);
    return maskCheckDoc(ctx,o);
  });
}
function editCheck(ctx, id, fn) {
  return tx(() => {
    const o = get('checkDocs', id) || fail('盘点单不存在', 404);
    assertStoreAllowed(ctx, o.wh || o.storeId, '盘点单');
    if(!uxCheckVisible(ctx,o))fail('无权访问盘点单',403);
    pmBusinessAccess(ctx,o);
    if (o.status !== '盘点中') fail(`盘点单已${o.status === '已完成' ? '审核' : '作废'}，不能再修改`);
    return fn(o);
  });
}
const saveCheck = (ctx, id) => editCheck(ctx, id, o => {
  if(ctx.body.version!=null&&ctx.body.version!==(o.version||0))fail('盘点单已变化',409);
  uxCountInput(ctx,o,ctx.body.lines);
  if ('remark' in ctx.body) o.remark = str(ctx.body.remark, 500);
  put('checkDocs', o); audit(ctx, '保存盘点单', `${o.no} 已录 ${o.lines.filter(l => l.counted != null).length}/${o.lines.length}`);
  return maskCheckDoc(ctx, o);
});
const postCheck = (ctx, id) => editCheck(ctx, id, o => {
  if(ctx.body.version!=null&&ctx.body.version!==(o.version||0))fail('盘点任务已变化，请刷新后审核',409);
  if (ctx.body.lines !== undefined) {
    if (!ctx.perms.has('inv.check')) fail('没有实盘录入权限，审核时不能修改实盘数量', 403);
    uxCountInput(ctx,o,ctx.body.lines);
  }
  const counted = o.lines.filter(l => l.counted != null);
  if (!counted.length) fail('还没有录入任何实盘数量');
  if(o.reviewRequired&&counted.some(l=>!l.reviewedBy||l.reviewedBy===l.countedBy||l.reviewedCount!==l.counted))fail('请由其他人员复盘确认后再审核');
  let gain = 0, loss = 0;
  const wh = o.wh || DEFAULT_WH;
  for (const l of counted) {
    const p = get('products', l.productId); if (!p) continue;
    const book = whQty(p, wh);
    if(ctx.body.books && ctx.body.books[p.id]!==book)fail(`「${p.name}」库存已变动，请刷新盘点单并复核实盘数量后审核`,409);
    if(p.serial && l.counted!==book)fail(`「${p.name}」请先按序列号办理出入库调整，再复盘`,409);
    l.bookAtPost = book; l.diff = round4(l.counted - book); l.cost = p.cost || 0;
    if (l.diff > 0) gain = round4(gain + l.diff); else loss = round4(loss - l.diff);
    if (l.diff) moveStock(ctx, p, l.diff, l.diff > 0 ? '盘盈' : '盘亏', o.no, '', { wh, batch: { no: '盘盈' + o.no } });
  }
  Object.assign(o, { status: '已完成', poster: ctx.user.name, postedAt: new Date().toISOString(), postDate: today() });
  put('checkDocs', o);
  audit(ctx, '审核盘点单', `${o.no} 盘盈 ${gain} 盘亏 ${loss}`);
  return maskCheckDoc(ctx, o);
});
const voidCheck = (ctx, id) => editCheck(ctx, id, o => {
  ownDoc(ctx,o);
  Object.assign(o, { status: '已作废', voidBy: ctx.user.name, voidAt: new Date().toISOString() });
  put('checkDocs', o); audit(ctx, '作废盘点单', o.no);
  return maskCheckDoc(ctx, o);
});

/* ---------- #58 多门店权限范围与仓库/门店管理 ---------- */
function userStoreScope(ctx) {
  if (!ctx?.user || ctx.user.role === 'admin') return null;
  const sc = getMeta('settings', {}).storeScopes || {};
  const uIds = sc.users && Array.isArray(sc.users[ctx.user.id]) && sc.users[ctx.user.id].length ? sc.users[ctx.user.id] : null;
  const rid = ctx.user.role_id || ctx.user.role;
  const rIds = sc.roles && Array.isArray(sc.roles[rid]) && sc.roles[rid].length ? sc.roles[rid] : null;
  const ids = uIds || rIds;
  return ids ? new Set(ids) : null;
}
function defaultStoreFor(ctx) {
  const scope = userStoreScope(ctx);
  return scope ? [...scope][0] : '';
}
function assertStoreAllowed(ctx, storeId, label = '单据') {
  const scope = userStoreScope(ctx);
  if (!scope) return;
  if (!storeId || !scope.has(storeId)) fail(`无权操作其他门店的${label}`, 403);
}
/* ---------- 仓库 / 门店 ---------- */
function saveWarehouse(ctx, id) {
  const b = ctx.body, name = str(b.name, 30) || fail('请填写仓库名称'), code = str(b.code, 20);
  const kind = b.kind === 'store' ? 'store' : 'warehouse';
  const extra = { kind, address: str(b.address, 200), phone: str(b.phone, 40), defaultAccount: str(b.defaultAccount, 64) };
  return tx(() => {
    const all = list('warehouses');
    if (all.some(w => w.name === name && w.id !== id)) fail('仓库名称已存在');
    if (code && all.some(w => w.code === code && w.id !== id)) fail('仓库编码已存在');
    let w;
    if (id) { w = get('warehouses', id) || fail('仓库不存在', 404);if(w.systemTransit)fail('系统在途仓随调拨维护，不能编辑');if(w.id===DEFAULT_WH&&b.archived)fail('默认仓库不能停用'); Object.assign(w, { name, code, remark: str(b.remark, 200), archived: b.archived === undefined ? !!w.archived : !!b.archived, ...extra }); }
    else { w = { id: 'w' + uid(), code: code || 'W' + String(all.length + 1).padStart(2, '0'), name, remark: str(b.remark, 200), ...extra, createdAt: today() }; }
    put('warehouses', w); audit(ctx, (id ? '修改' : '新增') + (kind === 'store' ? '门店' : '仓库'), name);
    return w;
  });
}
function deleteWarehouse(ctx, id) {
  return tx(() => {
    const w = get('warehouses', id) || fail('仓库不存在', 404);
    if (id === DEFAULT_WH) fail('默认仓库不能删除，可以改名');
    if (db.prepare('SELECT 1 FROM ec_shops WHERE warehouse_id=?').get(id)) fail('该仓库已关联电商店铺，请先修改店铺默认仓库');
    const left = list('products').filter(p => whQty(p, id) !== 0);
    if (left.length) fail(`仓库里还有 ${left.length} 个商品有库存，请先调拨或出库清空`);
    if (list('productionOrders').some(o => o.issueWh === id || o.receiptWh === id)) fail('该仓库已被生产订单引用，不能删除');
    if (list('stockDocs').some(o => o.wh === id) || list('transferDocs').some(o => o.from === id || o.to === id) || list('checkDocs').some(o => o.wh === id)) fail('该仓库已有单据记录，不能删除，可以改名停用');
    for (const p of list('products')) if (p.wh && id in p.wh) { delete p.wh[id]; put('products', p); }
    del('warehouses', id); audit(ctx, '删除仓库', w.name);
  });
}
/* ---------- 调拨单：从一个仓库移到另一个仓库，总库存与成本不变，批次跟着走 ---------- */
function saveTransfer(ctx, noTx = false) {
  const b = ctx.body, from = activeWh(b.from), to = activeWh(b.to);
  assertStoreAllowed(ctx, from, '调拨单');
  if (from === to) fail('调出仓库和调入仓库不能相同');
  const date = isDate(b.date) ? b.date : today();
  if (date > today()) fail('单据日期不能晚于今天');
  if (date !== today() && !ctx.perms.has('inv.backdate')) fail('没有补录权限，只能开当天的单据', 403);
  const run = () => {
    const items = (Array.isArray(b.items) ? b.items : []).filter(i => i && i.productId).map(i => {
      const p = get('products', i.productId) || fail('商品不存在或已删除');
      if(p.archived)fail('商品已停用');
      const l = unitQty(p, i);
      return { productId: p.id, ...l, note: str(i.note, 100), ...(p.serial ? { serials: cleanSerials(p, i.serials, l.qty) } : {}) };
    });
    if (!items.length) fail('请至少添加一个商品');
    const lack = Object.entries(qtyByProduct(items)).map(([pid, q]) => ({ p: get('products', pid), q })).filter(x => whQty(x.p, from) < x.q);
    if (lack.length) fail(`${whName(from)}库存不足：` + lack.map(x => `${x.p.name}（需 ${x.q}，现有 ${whQty(x.p, from)}）`).join('、'));
    const o = { id: uid(), no: nextNo(TRANSFER), from, to, date, time: hhmm(), handler: str(b.handler, 32), remark: str(b.remark, 500), items, status: '正常',
      creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString(), printCount: 0 };
    items.forEach(i => {
      const out = moveStock(ctx, get('products', i.productId), -i.qty, '调拨出库', o.no, '调往' + whName(to), { date, wh: from, serials: i.serials });
      moveStock(ctx, get('products', i.productId), i.qty, '调拨入库', o.no, '来自' + whName(from), { date, wh: to, price: out.unit, alloc: out.alloc, serials: i.serials });
      i.cost = out.unit;
      if (out.alloc) i.batches = out.alloc;
    });
    put('transferDocs', o);
    audit(ctx, '新建调拨单', `${o.no} ${whName(from)} → ${whName(to)} ${items.length} 项`);
    return maskTransfer(ctx, o);
  };
  return noTx ? run() : tx(run);
}
function voidTransfer(ctx, id) {
  return tx(() => {
    const o = get('transferDocs', id) || fail('调拨单不存在', 404);
    assertStoreAllowed(ctx, o.from, '调拨单');
    ownDoc(ctx, o);
    if(o.mode==='staged')fail('在途调拨请使用其收货、退回或差异处理流程');
    if (o.status === '已作废') fail('单据已作废');
    const lack = Object.entries(qtyByProduct(o.items)).map(([pid, q]) => ({ p: get('products', pid), q })).filter(x => x.p && whQty(x.p, o.to) < x.q);
    if (lack.length) fail(`调入的货已被领用，无法作废：` + lack.map(x => `${x.p.name}（需退回 ${x.q}，${whName(o.to)}现有 ${whQty(x.p, o.to)}）`).join('、'));
    const reason = str(ctx.body.reason, 200);
    list('stockLogs').filter(l => l.ref === o.no && !l.voided).forEach(l => put('stockLogs', { ...l, voided: true }));
    o.items.forEach(i => {
      const p = get('products', i.productId); if (!p) return;
      const alloc = p.batch && i.batches ? i.batches : undefined;
      const back = moveStock(ctx, p, -i.qty, '作废冲回', o.no, reason, { wh: o.to, alloc, undo: o.no, voided: true });
      moveStock(ctx, get('products', i.productId), i.qty, '作废冲回', o.no, reason, { wh: o.from, price: back.unit, alloc: back.alloc, undo: o.no, voided: true });
    });
    Object.assign(o, { status: '已作废', voidBy: ctx.user.name, voidAt: new Date().toISOString(), voidReason: reason });
    put('transferDocs', o); audit(ctx, '作废调拨单', o.no + (reason ? ' ' + reason : ''));
    return maskTransfer(ctx, o);
  });
}

/* ================= 物流运费：快递报价、运费估算、运单登记、快递账单对账 ================= */
const PROVINCES = ['北京', '天津', '河北', '山西', '内蒙古', '辽宁', '吉林', '黑龙江', '上海', '江苏', '浙江', '安徽', '福建', '江西', '山东', '河南', '湖北', '湖南',
  '广东', '广西', '海南', '重庆', '四川', '贵州', '云南', '西藏', '陕西', '甘肃', '青海', '宁夏', '新疆', '台湾', '香港', '澳门'];
// 报价表里常用的省份分组，前端选省份时一键勾选
const REGIONS = { 江浙沪: ['上海', '江苏', '浙江'], 华东: ['安徽', '福建', '江西', '山东'], 华南: ['广东', '广西', '海南'], 华北: ['北京', '天津', '河北', '山西', '内蒙古'],
  华中: ['河南', '湖北', '湖南'], 西南: ['重庆', '四川', '贵州', '云南'], 西北: ['陕西', '甘肃', '青海', '宁夏'], 东北: ['辽宁', '吉林', '黑龙江'], 偏远: ['新疆', '西藏'], 港澳台: ['香港', '澳门', '台湾'] };
// 地级市（含常见县级市）→ 省份：地址没写省份时按城市识别
const CITIES = {
  河北: '石家庄 唐山 秦皇岛 邯郸 邢台 保定 张家口 承德 沧州 廊坊 衡水 雄安', 山西: '太原 大同 阳泉 长治 晋城 朔州 晋中 运城 忻州 临汾 吕梁',
  内蒙古: '呼和浩特 包头 乌海 赤峰 通辽 鄂尔多斯 呼伦贝尔 巴彦淖尔 乌兰察布 兴安盟 锡林郭勒 阿拉善', 辽宁: '沈阳 大连 鞍山 抚顺 本溪 丹东 锦州 营口 阜新 辽阳 盘锦 铁岭 朝阳 葫芦岛',
  吉林: '长春 吉林 四平 辽源 通化 白山 松原 白城 延边', 黑龙江: '哈尔滨 齐齐哈尔 鸡西 鹤岗 双鸭山 大庆 伊春 佳木斯 七台河 牡丹江 黑河 绥化 大兴安岭',
  江苏: '南京 无锡 徐州 常州 苏州 南通 连云港 淮安 盐城 扬州 镇江 泰州 宿迁 昆山 江阴 张家港 常熟', 浙江: '杭州 宁波 温州 嘉兴 湖州 绍兴 金华 衢州 舟山 台州 丽水 义乌 慈溪 余姚 乐清 瑞安',
  安徽: '合肥 芜湖 蚌埠 淮南 马鞍山 淮北 铜陵 安庆 黄山 滁州 阜阳 宿州 六安 亳州 池州 宣城', 福建: '福州 厦门 莆田 三明 泉州 漳州 南平 龙岩 宁德 晋江 石狮',
  江西: '南昌 景德镇 萍乡 九江 新余 鹰潭 赣州 吉安 宜春 抚州 上饶', 山东: '济南 青岛 淄博 枣庄 东营 烟台 潍坊 济宁 泰安 威海 日照 临沂 德州 聊城 滨州 菏泽',
  河南: '郑州 开封 洛阳 平顶山 安阳 鹤壁 新乡 焦作 濮阳 许昌 漯河 三门峡 南阳 商丘 信阳 周口 驻马店 济源', 湖北: '武汉 黄石 十堰 宜昌 襄阳 鄂州 荆门 孝感 荆州 黄冈 咸宁 随州 恩施 仙桃 潜江 天门 神农架',
  湖南: '长沙 株洲 湘潭 衡阳 邵阳 岳阳 常德 张家界 益阳 郴州 永州 怀化 娄底 湘西', 广东: '广州 韶关 深圳 珠海 汕头 佛山 江门 湛江 茂名 肇庆 惠州 梅州 汕尾 河源 阳江 清远 东莞 中山 潮州 揭阳 云浮',
  广西: '南宁 柳州 桂林 梧州 北海 防城港 钦州 贵港 玉林 百色 贺州 河池 来宾 崇左', 海南: '海口 三亚 三沙 儋州 琼海 万宁 文昌 五指山',
  四川: '成都 自贡 攀枝花 泸州 德阳 绵阳 广元 遂宁 内江 乐山 南充 眉山 宜宾 广安 达州 雅安 巴中 资阳 阿坝 甘孜 凉山', 贵州: '贵阳 六盘水 遵义 安顺 毕节 铜仁 黔西南 黔东南 黔南',
  云南: '昆明 曲靖 玉溪 保山 昭通 丽江 普洱 临沧 楚雄 红河 文山 西双版纳 大理 德宏 怒江 迪庆', 西藏: '拉萨 日喀则 昌都 林芝 山南 那曲 阿里',
  陕西: '西安 铜川 宝鸡 咸阳 渭南 延安 汉中 榆林 安康 商洛', 甘肃: '兰州 嘉峪关 金昌 白银 天水 武威 张掖 平凉 酒泉 庆阳 定西 陇南 临夏 甘南',
  青海: '西宁 海东 海北 黄南 海南藏族自治州 海南州 果洛 玉树 海西', 宁夏: '银川 石嘴山 吴忠 固原 中卫',
  新疆: '乌鲁木齐 克拉玛依 吐鲁番 哈密 昌吉 博尔塔拉 巴音郭楞 阿克苏 克孜勒苏 喀什 和田 伊犁 塔城 阿勒泰 石河子'
};
const CITY_PROV = new Map(Object.entries(CITIES).flatMap(([p, t]) => t.split(' ').map(c => [c, p])));
// 城市名后面紧跟这些字时其实是区县 / 路名（如「北京朝阳区」「上海南京路」），不当城市
const NOT_CITY = /^[区县路街道镇乡村巷里弄大]/;
function cityAt(s, i) {
  let best = '';
  for (const c of CITY_PROV.keys()) if (c.length > best.length && s.startsWith(c, i) && !NOT_CITY.test(s.slice(i + c.length))) best = c;
  return best;
}
// 从地址里识别省份和城市：先看开头的省份 / 城市，再找地址中间的「X省」「X市」
function parseAddr(addr) {
  const s = String(addr || '').replace(/[\s,，、]+/g, '').replace(/^(中华人民共和国|中国)/, '');
  if (!s) return { province: '', city: '' };
  const p = PROVINCES.find(x => s.startsWith(x)), c0 = cityAt(s, 0);
  if (p && !(c0 && c0.length > p.length)) {
    const rest = s.slice(p.length).replace(/^(省|市|壮族自治区|回族自治区|维吾尔自治区|自治区|特别行政区)/, ''), c = cityAt(s, s.length - rest.length);
    return { province: p, city: c && CITY_PROV.get(c) === p ? c : '' };
  }
  if (c0) return { province: CITY_PROV.get(c0), city: c0 };
  let hit = null;
  const take = (i, province, city) => { if (i >= 0 && (!hit || i < hit.i)) hit = { i, province, city }; };
  for (const x of PROVINCES) for (const suf of ['省', '市', '自治区', '壮族', '回族', '维吾尔']) take(s.indexOf(x + suf), x, '');
  for (const [c, x] of CITY_PROV) take(s.indexOf(c + '市'), x, c);
  return hit ? { province: hit.province, city: hit.city } : { province: '', city: '' };
}
const normProv = x => { x = str(x, 30); return PROVINCES.includes(x) ? x : parseAddr(x).province; };
function parseSize(t) {
  const m = /^(\d+(?:\.\d+)?)\s*[x×*Xｘ✕]\s*(\d+(?:\.\d+)?)\s*[x×*Xｘ✕]\s*(\d+(?:\.\d+)?)$/.exec(String(t || '').trim().replace(/(cm|厘米)$/i, ''));
  return m && +m[1] > 0 && +m[2] > 0 && +m[3] > 0 ? [+m[1], +m[2], +m[3]] : null;
}
// 按商品重量 / 包装尺寸估算一票货：weight 实重 kg（不含包材），vol 体积 cm³；没填重量的商品列在 missing
function itemsWeight(items) {
  let weight = 0, vol = 0; const missing = new Set();
  for (const i of items) {
    const p = get('products', i.productId); if (!p) continue;
    if (!(p.weight > 0)) missing.add(p.name);
    weight += i.qty * (p.weight || 0);
    const d = parseSize(p.size); if (d) vol += i.qty * d[0] * d[1] * d[2];
  }
  return { weight: round3(weight), vol: Math.round(vol), missing: [...missing] };
}
const ceilTo = (x, step) => step > 0 ? round3(Math.ceil(round4(x / step) - 1e-9) * step) : round3(x);
const zoneOf = (c, prov) => (c.zones || []).find(z => z.provinces.includes(prov)) || (c.zones || []).find(z => !z.provinces.length);
// 分区运费：有重量段先按段取价，超过最高一段按续重加价；没有重量段按首重 + 续重
function zoneFee(z, cw) {
  const steps = over => Math.ceil(round4(over / (z.addStep || 1)) - 1e-9);
  if (z.bands.length) {
    const b = z.bands.find(x => cw <= x.upTo + 1e-9); if (b) return b.fee;
    const last = z.bands[z.bands.length - 1];
    return z.addFee > 0 ? last.fee + steps(cw - last.upTo) * z.addFee : null;
  }
  return cw <= z.first + 1e-9 ? z.firstFee : z.firstFee + steps(cw - z.first) * z.addFee;
}
/**
 * 一家快递发往某省的运费
 * - weight：实重 kg；packed 为真表示已经含包材（称重得到的），否则加上快递公司设置的包材重量
 * - vol：体积 cm³，按抛比折算体积重，计费重 = max(实重, 体积重) 按进位规则取整
 * - charge：直接指定计费重量（对账时按账单重量反算用）
 */
function quoteCarrier(c, prov, { weight = 0, vol = 0, declared = 0, packed = false, charge } = {}) {
  const head = { carrierId: c.id, name: c.name };
  const z = prov && zoneOf(c, prov);
  if (!z) return { ...head, error: prov ? `没有发往${prov}的报价` : '缺少收件省份' };
  const real = round3(weight + (packed ? 0 : c.pack || 0)), volWeight = c.volDiv > 0 && vol > 0 ? round3(vol / c.volDiv) : 0;
  const chargeWeight = charge != null ? round3(charge) : ceilTo(Math.max(real, volWeight), c.step);
  const base = zoneFee(z, chargeWeight);
  if (base == null) return { ...head, error: `超出报价表最高重量 ${z.bands[z.bands.length - 1].upTo}kg，且没有设续重价` };
  const insure = declared > 0 && c.insureRate > 0 ? Math.max(c.insureMin || 0, declared * c.insureRate / 100) : 0;
  return { ...head, zone: z.name, weight: real, volWeight, chargeWeight, base: round2(base), extra: z.extra || 0, insure: round2(insure), fee: round2(Math.max(base + (z.extra || 0), z.min || 0) + insure) };
}

/* ---------- 快递公司与报价 ---------- */
function cleanZones(raw) {
  if (!Array.isArray(raw) || !raw.length) fail('请至少设置一个分区的报价');
  if (raw.length > 40) fail('分区最多 40 个');
  const used = new Map(); let rest = 0;
  return raw.map((z, n) => {
    z = z && typeof z === 'object' ? z : {};
    const name = str(z.name, 20) || `分区${n + 1}`;
    const provinces = [...new Set((Array.isArray(z.provinces) ? z.provinces : []).map(normProv).filter(Boolean))];
    for (const p of provinces) { if (used.has(p)) fail(`「${p}」同时在「${used.get(p)}」和「${name}」两个分区里`); used.set(p, name); }
    if (!provinces.length && ++rest > 1) fail('只能有一个不选省份的分区（表示「其余省份」）');
    const nn = (v, label, d = 0) => { if (v === '' || v == null) return d; const x = Number(v); if (!Number.isFinite(x) || x < 0 || x > 1e6) fail(`「${name}」${label}不正确`); return round4(x); };
    const bands = (Array.isArray(z.bands) ? z.bands : []).map(b => ({ upTo: nn(b && b.upTo, '重量段'), fee: nn(b && b.fee, '重量段价格') })).filter(b => b.upTo > 0).sort((a, b) => a.upTo - b.upTo);
    if (bands.length > 50) fail(`「${name}」重量段最多 50 个`);
    if (bands.some((b, i) => i && b.upTo === bands[i - 1].upTo)) fail(`「${name}」有重复的重量段`);
    const r = { name, provinces, first: nn(z.first, '首重', 1), firstFee: nn(z.firstFee, '首重价'), addStep: nn(z.addStep, '续重步长', 1) || 1, addFee: nn(z.addFee, '续重价'), bands, extra: nn(z.extra, '附加费'), min: nn(z.min, '最低收费') };
    if (!bands.length && !(r.first > 0)) fail(`「${name}」首重必须大于 0`);
    if (!bands.length && !(r.firstFee > 0)) fail(`「${name}」请填写首重价格，或者填写重量段价格`);
    return r;
  });
}
function saveCarrier(ctx, id) {
  const b = ctx.body, name = str(b.name, 20) || fail('请填写快递公司名称');
  const nn = (v, label, d, max) => { if (v === '' || v == null) return d; const x = Number(v); if (!Number.isFinite(x) || x < 0 || x > max) fail(label + '不正确'); return round4(x); };
  return tx(() => {
    if (list('carriers').some(c => c.name === name && c.id !== id)) fail('快递公司名称已存在');
    const old = id ? get('carriers', id) || fail('快递公司不存在', 404) : null;
    const c = { ...(old || { id: uid(), createdAt: today() }), name, code: str(b.code, 20), enabled: b.enabled !== false, remark: str(b.remark, 200),
      step: nn(b.step, '计费重量进位', 0.1, 10), volDiv: nn(b.volDiv, '抛比', 0, 100000), pack: nn(b.pack, '包材重量', 0, 100),
      insureRate: nn(b.insureRate, '保价费率', 0, 100), insureMin: nn(b.insureMin, '最低保价费', 0, 10000), tol: nn(b.tol, '对账容差', 0.5, 1000), zones: cleanZones(b.zones), eo: cleanEo(b.eo, old && old.eo) };
    put('carriers', c); audit(ctx, (old ? '修改' : '新增') + '快递公司', `${name}（${c.zones.length} 个分区）`);
    return maskCarrier(c);
  });
}
function deleteCarrier(ctx, id) {
  return tx(() => {
    const c = get('carriers', id) || fail('快递公司不存在', 404);
    if (list('shipments').some(s => s.carrierId === id) || list('shipBills').some(x => x.carrierId === id)) fail('这家快递已有运单或账单，不能删除，可以停用');
    del('carriers', id); audit(ctx, '删除快递公司', c.name);
  });
}

/* ---------- 运单：一个包裹一条，记估算运费；对账后写入账单运费 ---------- */
const SHIP = { col: 'shipments', prefix: 'YD', title: '运单' };
const BILL = { col: 'shipBills', prefix: 'ZD', title: '快递账单' };
const normTrack = v => str(v, 60).replace(/\s+/g, '').toUpperCase().slice(0, 40);
const findShipment = (trackNo, except) => list('shipments').find(s => s.trackNo === trackNo && s.status !== '已作废' && s.id !== except && (!s.lightweight || ['正常','待审核'].includes(get('stockDocs',s.stockDocId)?.status)));
const carrierName = id => (get('carriers', id) || {}).name || '已删除快递';
function shipSource(type, id) {
  if (!type) return null;
  if (type === 'out') {
    const o = get('stockDocs', id);
    if (!o || o.dir !== 'out') fail('出库单不存在');
    if (o.status === '已作废') fail('出库单已作废');
    const c = o.party ? (list('customers').find(x => x.name === o.party) || {}) : {};
    return { type, id: o.id, no: o.no, storeId: o.storeId || o.wh || '', party: o.receiver?.name || o.party || '', customerId: o.customerId || c.id || '', address: o.address || c.address || '', mobile: o.receiver?.phone || c.phone || '', items: o.items };
  }
  if (type === 'sales') {
    const o = get('sales', id) || fail('销售单不存在');
    if (o.status === '已作废') fail('销售单已作废');
    const c = get('customers', o.customerId) || {};
    return { type, id: o.id, no: o.no, storeId: o.storeId || o.wh || '', party: o.receiver?.name || c.name || '', customerId: o.customerId || '', address: o.address || c.address || '', mobile: o.receiver?.phone || c.phone || '', items: o.items };
  }
  fail('来源单据类型不正确');
}
const cleanSubTracks = (raw, master) => {
  const arr = Array.isArray(raw) ? raw : String(raw || '').split(/[\s,，;；]+/);
  return [...new Set(arr.map(normTrack).filter(t => t && t !== master))].slice(0, 50);
};
function pickProv(province, address) {
  const p = str(province, 10);
  if (p) return PROVINCES.includes(p) ? p : fail('省份不正确');
  return parseAddr(address).province || fail('识别不出收件省份，请在地址前写上省份，或者手动选择省份');
}
const optNum = (v, label, max = 1e6) => { if (v === '' || v == null) return null; const x = Number(v); if (!Number.isFinite(x) || x < 0 || x > max) fail(label + '不正确'); return x; };
function shipQuote(ctx) {
  const b = ctx.body, src = shipSource(str(b.srcType, 10), str(b.srcId, 64));
  const items = src ? src.items : (Array.isArray(b.items) ? b.items : []).filter(i => i && i.productId).slice(0, 500).map(i => {
    const p = get('products', i.productId); if (!p) return null;
    try { return { productId: p.id, qty: unitQty(p, i).qty }; } catch (e) { return null; }
  }).filter(Boolean);
  const address = str(b.address, 200) || (src ? src.address : ''), pa = parseAddr(address);
  const province = PROVINCES.includes(b.province) ? b.province : pa.province;
  const est = itemsWeight(items), w = optNum(b.weight, '重量', 10000), declared = optNum(b.declared, '保价金额') || 0;
  const opt = w ? { weight: w, packed: true, vol: est.vol, declared } : { weight: est.weight, vol: est.vol, declared };
  const quotes = list('carriers').filter(c => c.enabled).map(c => quoteCarrier(c, province, opt)).sort((x, y) => !!x.error - !!y.error || (x.fee || 0) - (y.fee || 0));
  return { province, city: pa.city, detected: pa.province, address, weight: est.weight, vol: est.vol, missing: est.missing, items: items.length, quotes };
}
// Lightweight sales dispatch records share shipment IDs and tracking-number uniqueness,
// but never enter carrier quotation, tracking or freight reconciliation.
const dispatchFingerprint=b=>crypto.createHash('sha256').update(JSON.stringify({wh:b.wh,items:b.items,trackNo:normTrack(b.lightTrackNo)})).digest('hex');
function dispatchStatus(s, doc) {
  if (s.status === '已作废' || !doc || doc.status === '已作废') return '已作废';
  return doc.status === '待审核' ? '待审核' : doc.status === '已驳回' ? '已驳回' : '已发货';
}
function registerSalesDispatch(ctx, saleId, docId, raw) {
  const sale = get('sales', saleId) || fail('销售单不存在', 404);
  const doc = get('stockDocs', docId) || fail('请选择关联出库单');
  pmBusinessAccess(ctx, sale); pmBusinessAccess(ctx, doc);
  const seller = ctx.perms.has('sales') && uxSaleVisible(ctx, sale);
  const warehouse = ctx.perms.has('inv.out') && (doc.creatorId === ctx.user.id || ctx.perms.has('inv.others'));
  if (!seller && !warehouse) fail('无权登记该销售单的快递单号', 403);
  if (sale.status === '已作废' || doc.dir !== 'out' || doc.srcOrderId !== sale.id || doc.srcOrderKind !== 'sales' || !['正常','待审核'].includes(doc.status)) fail('只能为有效的关联销售出库单登记单号', 409);
  if(ctx.body.replaceTrackNo && ctx.params?.id===saleId && !ctx.body.items){
    const old=findShipment(normTrack(ctx.body.replaceTrackNo));
    if(!old?.lightweight||old.srcId!==sale.id||old.stockDocId!==doc.id)fail('只可更正该次出库的有效轻量单号',409);
    old.status='已作废';old.voidBy=ctx.user.name;old.voidAt=new Date().toISOString();
    put('shipments',old);audit(ctx,'撤销快递单号',sale.no+' / '+old.trackNo);
    if(!raw)return {status:'已作废'};
  }
  if (typeof raw !== 'string' || raw.length > 60 || /[\x00-\x1f\x7f]/.test(raw) || raw.replace(/\s/g,'').length > 40) fail('快递单号须为 1～40 位，不能含控制字符');
  const trackNo = normTrack(raw) || fail('请填写快递单号');
  const existing = findShipment(trackNo);
  if (existing) {
    if (existing.lightweight && existing.srcId === sale.id && existing.stockDocId === doc.id) return { trackNo, date:existing.date, status:dispatchStatus(existing,doc) };
    fail('快递单号已经登记过', 409);
  }
  const record = { id:uid(), no:nextNo(SHIP), lightweight:true, trackNo, srcType:'sales', srcId:sale.id, srcNo:sale.no, stockDocId:doc.id,
    date:doc.date, status:'已登记', creatorId:ctx.user.id, creator:ctx.user.name, createdAt:new Date().toISOString() };
  put('shipments', record); audit(ctx,'登记销售快递单号',sale.no+' / '+doc.no+' / '+trackNo);
  return { trackNo, date:record.date, status:dispatchStatus(record,doc) };
}
function dispatchIndex(){
  const bySale=new Map(),byId=new Map(),bySource=new Map();
  const add=(map,k,x)=>{if(!map.has(k))map.set(k,[]);map.get(k).push(x);};
  for(const doc of list('stockDocs'))if(doc.dir==='out'){byId.set(doc.id,doc);add(bySale,doc.srcOrderId,doc);}
  let rank=0;const ranks=new Map();
  for(const x of list('shipments')){add(bySource,x.srcType+':'+x.srcId,x);ranks.set(x.id,rank++);}
  return {bySale,byId,bySource,ranks};
}
function salesDispatchSummary(ctx,sale,index=dispatchIndex()){
  const {bySale,byId,bySource,ranks}=index;
  const matching=new Set(bySale.get(sale.id)||[]);
  if(byId.has(sale.stockDocId))matching.add(byId.get(sale.stockDocId));
  const docs=[...matching].filter(d=>pmBusinessVisible(ctx,d));
  const shipments=[...(bySource.get('sales:'+sale.id)||[]),...docs.flatMap(d=>bySource.get('out:'+d.id)||[])].sort((a,b)=>ranks.get(a.id)-ranks.get(b.id));
  return { docs:docs.map(({id,no,date,status})=>({id,no,date,status})), shipments:shipments.map(s=>{
    const doc=docs.find(d=>d.id===(s.stockDocId || (s.srcType==='out'?s.srcId:'')));
    return {trackNo:s.trackNo,date:s.date,status:s.lightweight?dispatchStatus(s,doc):(s.status==='已作废'?'已作废':'已登记'),stockDocId:doc?.id||''};
  }) };
}
function salesShortageDemand(ctx, sale, warehouseId, covered = {}) {
  pmBusinessAccess(ctx, sale);
  if (ctx.salesRequestSource!==sale.id && !(ctx.perms.has('sales') && uxSaleVisible(ctx,sale)) && !(ctx.perms.has('inv.out') && sale.status==='待发货')) fail('无权查看该销售单缺货',403);
  if (!['待审核','待发货'].includes(sale.status) || sale.earlyClosed || openApi?.fulfillmentPolicy(sale)?.frozen) fail('该销售单不能生成缺货申请',409);
  const wh=get('warehouses',warehouseId)||fail('请选择需求仓库');
  if(wh.archived||wh.systemTransit)fail('需求仓库已停用或为系统在途仓');
  const policy=openApi?.fulfillmentPolicy(sale);if(policy&&policy.warehouseId!==wh.id)fail('电商订单须使用预占仓库',409);
  const left=orderLineRemaining(sale,'sales'), available=new Map();
  const pending=list('stockDocs').filter(d=>d.dir==='out'&&d.status==='待审核'&&(d.wh||DEFAULT_WH)===wh.id);
  return sale.items.map((line,k)=>{
    const p=get('products',line.productId)||fail('销售商品已删除');if(p.archived)fail('销售商品已停用');
    if(!available.has(p.id)){
      const reserved=openApi?.reserved(p.id,wh.id,{type:'sale',id:sale.id})||0;
      // A pending external/production dispatch can already be included in reservations.
      // Count that physical commitment once, excluding this sale's own reservation.
      const groups=new Map();let held=0;
      for(const doc of pending){
        const qty=sum(doc.items.filter(i=>i.productId===p.id),i=>i.qty);
        const owner=doc.srcOrderKind==='sales'?{type:'sale',id:doc.srcOrderId}:doc.productionOrderId?{type:'production',id:doc.productionOrderId}:null;
        if(!owner||owner.type==='sale'&&owner.id===sale.id){held+=qty;continue;}
        const key=owner.type+':'+owner.id,group=groups.get(key)||{owner,qty:0};group.qty+=qty;groups.set(key,group);
      }
      const total=openApi?.reserved(p.id,wh.id)||0;
      for(const group of groups.values()){const ownerHeld=Math.max(0,total-(openApi?.reserved(p.id,wh.id,group.owner)||0));held+=Math.max(0,group.qty-ownerHeld);}

      const usable=p.batch&&!getMeta('settings',{}).allowExpiredBatchSale
        ? Math.min(whQty(p,wh.id),sum(batchesOf(p.id,wh.id).filter(b=>!b.expDate||b.expDate>=today()),b=>b.qty)) : whQty(p,wh.id);
      available.set(p.id,Math.max(0,round4(usable-reserved-held)));
    }
    const directCovered = ctx._skipDirectPoCover ? {} : salesDirectPurchaseCovered(sale.id, wh.id);
    const sourceLineId=line.lineId||'legacy:'+k, demand=Math.max(0,round4(left[k]-(covered[sourceLineId]||0)-(directCovered[sourceLineId]||0)));
    const taken=Math.min(available.get(p.id),demand);available.set(p.id,round4(available.get(p.id)-taken));
    return {productId:p.id,sourceLineId,sourceLine:k,unit:p.unit,qty:round4(demand-taken)};
  }).filter(i=>i.qty>0.00001);
}
function salesDirectPurchaseCovered(saleId, whId) {
  const cov = {};
  for (const po of list('purchases')) {
    if (['已作废', '已驳回'].includes(po.status) || po.earlyClosed || po.salesSource?.orderId !== saleId) continue;
    const poWh = po.salesSource?.wh || po.demandWh || po.wh || DEFAULT_WH;
    if (whId && poWh !== whId) continue;
    for (const l of (po.items || [])) {
      if (!l.sourceSalesLineId || l.lineClosed) continue;
      const rec = l.fulfilledQty ?? (po.status === '已入库' ? l.qty : 0);
      const out = Math.max(0, round4((+l.qty || 0) - (+rec || 0)));
      if (out > 0.00001) cov[l.sourceSalesLineId] = round4((cov[l.sourceSalesLineId] || 0) + out);
    }
  }
  return cov;
}
function salesPrCovered(saleId, whId) {
  const cov = {};
  const linksAll = list('purchaseRequestLinks');
  for (const pr of list('purchaseRequests')) {
    if (pr.salesSource?.orderId !== saleId || (whId && pr.salesSource.wh !== whId) || ['取消', '驳回'].includes(pr.status)) continue;
    for (const i of (pr.items || [])) {
      const links = linksAll.filter(l => l.requestId === pr.id && l.requestLineId === i.lineId);
      let allocated = 0, received = 0;
      for (const l of links) {
        const po = get('purchases', l.purchaseId), line = po?.items?.find(x => x.lineId === l.purchaseLineId);
        if (!po || po.status === '已作废' || !line) continue;
        allocated += l.qty;
        received += Math.min(l.qty, line.fulfilledQty ?? (po.status === '已入库' ? line.qty : 0));
      }
      const qty = pr.closed ? allocated : i.qty;
      cov[i.sourceLineId] = round4((cov[i.sourceLineId] || 0) + Math.max(0, qty - received));
    }
  }
  return cov;
}
function buildSalesPurchaseIndex() {
  const prs = list('purchaseRequests');
  const links = list('purchaseRequestLinks');
  const pos = list('purchases');
  const prById = new Map(prs.map(p => [p.id, p]));
  const poById = new Map(pos.map(p => [p.id, p]));
  const salePrs = new Map();
  for (const pr of prs) {
    if (!pr.salesSource?.orderId || ['取消', '驳回'].includes(pr.status)) continue;
    const arr = salePrs.get(pr.salesSource.orderId) || [];
    arr.push(pr);
    salePrs.set(pr.salesSource.orderId, arr);
  }
  const salePoEntries = new Map(); // saleId -> Map<poId, { po, via, orderedQty, receivedQty }>
  const addEntry = (saleId, po, via, ordQ, recQ) => {
    if (!saleId || !po || ['已作废', '已驳回'].includes(po.status)) return;
    let m = salePoEntries.get(saleId);
    if (!m) { m = new Map(); salePoEntries.set(saleId, m); }
    const cur = m.get(po.id) || { po, via, orderedQty: 0, receivedQty: 0 };
    cur.orderedQty = round4(cur.orderedQty + ordQ);
    cur.receivedQty = round4(cur.receivedQty + recQ);
    if (via === 'direct') cur.via = 'direct';
    m.set(po.id, cur);
  };
  for (const po of pos) {
    if (['已作废', '已驳回'].includes(po.status) || !po.salesSource?.orderId) continue;
    let ordQ = 0, recQ = 0;
    for (const l of (po.items || [])) {
      if (!l.sourceSalesLineId) continue;
      const q = +l.qty || 0;
      const r = Math.min(q, l.fulfilledQty ?? (po.status === '已入库' && !l.lineClosed && !po.earlyClosed ? q : 0));
      ordQ += (l.lineClosed || po.earlyClosed) ? r : q;
      recQ += r;
    }
    if (ordQ > 0) addEntry(po.salesSource.orderId, po, 'direct', ordQ, recQ);
  }
  for (const l of links) {
    const pr = prById.get(l.requestId), po = poById.get(l.purchaseId);
    if (!pr || !pr.salesSource?.orderId || ['取消', '驳回'].includes(pr.status) || !po || ['已作废', '已驳回'].includes(po.status)) continue;
    const line = (po.items || []).find(x => x.lineId === l.purchaseLineId);
    const q = +l.qty || 0;
    const r = line ? Math.min(q, line.fulfilledQty ?? (po.status === '已入库' && !line.lineClosed && !po.earlyClosed ? line.qty : 0)) : 0;
    addEntry(pr.salesSource.orderId, po, 'pr', (line && (line.lineClosed || po.earlyClosed)) ? r : q, r);
  }
  const pendingOutDocs = list('stockDocs').filter(d => d.dir === 'out' && d.status === '待审核');
  return { salePrs, salePoEntries, pendingOutDocs };
}
function summarizeSalesPurchase(sale, idx) {
  const prs = idx.salePrs.get(sale.id) || [];
  const poMap = idx.salePoEntries.get(sale.id);
  const entries = poMap ? [...poMap.values()] : [];
  let orderedQty = 0, receivedQty = 0;
  let demandWh = '';
  for (const e of entries) {
    orderedQty += e.orderedQty; receivedQty += e.receivedQty;
    if (!demandWh && (e.po.demandWh || e.po.salesSource?.wh || e.po.wh)) demandWh = e.po.demandWh || e.po.salesSource?.wh || e.po.wh;
  }
  orderedQty = round4(orderedQty); receivedQty = round4(receivedQty);
  const arrivalPct = orderedQty > 0 ? Math.min(100, Math.round(receivedQty / orderedQty * 100)) : 0;
  let status = 'none';
  if (['待审核', '待发货'].includes(sale.status) && !sale.earlyClosed && entries.length > 0) {
    // Check whether actual warehouse stock covers all remaining unshipped lines of this sales order
    const whId = demandWh || sale.fulfillmentPolicy?.warehouseId || sale.wh || DEFAULT_WH;
    const left = orderLineRemaining(sale, 'sales');
    const needByProd = new Map();
    (sale.items || []).forEach((line, k) => {
      const rem = +left[k] || 0;
      if (rem > 0.00001) needByProd.set(line.productId, round4((needByProd.get(line.productId) || 0) + rem));
    });
    let stockCoversAll = needByProd.size > 0;
    const pendOutByProd = new Map();
    const pendingOutDocs = idx.pendingOutDocs || list('stockDocs').filter(d => d.dir === 'out' && d.status === '待审核');
    for (const d of pendingOutDocs) {
      if ((d.wh || DEFAULT_WH) !== whId) continue;
      if (d.srcOrderKind === 'sales' && d.srcOrderId === sale.id) continue;
      for (const it of d.items || []) pendOutByProd.set(it.productId, round4((pendOutByProd.get(it.productId) || 0) + (+it.qty || 0)));
    }
    for (const [pid, need] of needByProd) {
      const p = get('products', pid);
      const avail = p ? round4(whQty(p, whId) - (pendOutByProd.get(pid) || 0)) : 0;
      if (!p || avail + 1e-6 < need) { stockCoversAll = false; break; }
    }
    if (orderedQty > 0 && receivedQty >= orderedQty - 1e-6 && stockCoversAll) status = 'arrived_ready';
    else if (receivedQty > 1e-6) status = 'partial_arrived';
    else status = 'purchasing';
  }
  return { status, prCount: prs.length, poCount: entries.length, orderedQty, receivedQty, arrivalPct };
}
function notifyLinkedSalesOnPurchaseArrival(ctx, po, doc) {
  if (!po || !doc || doc.status !== '正常') return;
  const saleIds = new Set();
  if (po.salesSource?.orderId && (po.items || []).some(l => l.sourceSalesLineId)) saleIds.add(po.salesSource.orderId);
  for (const l of list('purchaseRequestLinks')) {
    if (l.purchaseId !== po.id) continue;
    const pr = get('purchaseRequests', l.requestId);
    if (pr?.salesSource?.orderId) saleIds.add(pr.salesSource.orderId);
  }
  if (!saleIds.size) return;
  const idx = buildSalesPurchaseIndex();
  const s = getMeta('settings', {});
  const webhook = s.notify && s.notify.enabled && (s.notify.webhook ? (s.notify.webhook.enabled && s.notify.webhook.url) : s.notify.url)
    ? (s.notify.webhook ? s.notify.webhook.url : s.notify.url) : '';
  for (const sid of saleIds) {
    const sale = get('sales', sid);
    if (!sale || !['待审核', '待发货'].includes(sale.status) || sale.earlyClosed) continue;
    const existing = Array.isArray(sale.arrivalNotices) ? sale.arrivalNotices : [];
    if (existing.some(n => n.docId === doc.id)) continue;
    const summary = summarizeSalesPurchase(sale, idx);
    const readyToShip = summary.status === 'arrived_ready';
    const custName = (get('customers', sale.customerId) || {}).name || '';
    const msg = readyToShip
      ? `采购单 ${po.no}（入库单 ${doc.no}）已全部到货入库，关联销售单 ${sale.no}${custName ? `（${custName}）` : ''}货已到齐，可安排发货`
      : `采购单 ${po.no}（入库单 ${doc.no}）已部分入库（累计到货 ${summary.arrivalPct}%），关联销售单 ${sale.no}${custName ? `（${custName}）` : ''}可跟进发货`;
    const notice = {
      id: uid(), at: new Date().toISOString(), poId: po.id, poNo: po.no,
      docId: doc.id, docNo: doc.no, wh: doc.wh || po.demandWh || po.wh || DEFAULT_WH,
      readyToShip, arrivalPct: summary.arrivalPct, message: msg,
    };
    sale.arrivalNotice = notice;
    sale.arrivalNotices = [...existing.slice(-9), notice];
    put('sales', sale, { keepVersion: true });
    if (readyToShip) {
      const refKey = `arrival:${sale.id}:${doc.id}`;
      if (!list('todos').some(t => t.ref === refKey)) {
        put('todos', {
          id: uid(), title: `到货待发：${sale.no}${custName ? ' · ' + custName : ''}`,
          note: msg, dueDate: today(), priority: 'high', scope: 'team', done: false, ref: refKey,
          storeId: sale.storeId || sale.wh || doc.wh || DEFAULT_WH,
          creatorId: ctx?.user?.id || 'system', creator: ctx?.user?.name || '系统',
          createdAt: new Date().toISOString(),
        });
      }
    }
    if (ctx) audit(ctx, '采购到货提醒发货', `${po.no} → ${sale.no}${readyToShip ? '（已到齐）' : `（${summary.arrivalPct}%）`}`);
    if (webhook) sendNotify(webhook, `【x.erp 到货提醒发货】\n${msg}`).catch(() => {});
  }
}
function revokeLinkedSalesArrivalNotice(ctx, doc) {
  if (!doc || !doc.id) return;
  const idx = buildSalesPurchaseIndex();
  const linkedSaleIds = new Set();
  if (doc.srcOrderKind === 'purchase' && doc.srcOrderId) {
    const po = get('purchases', doc.srcOrderId);
    if (po?.salesSource?.orderId) linkedSaleIds.add(po.salesSource.orderId);
    for (const l of list('purchaseRequestLinks')) {
      if (l.purchaseId !== doc.srcOrderId) continue;
      const pr = get('purchaseRequests', l.requestId);
      if (pr?.salesSource?.orderId) linkedSaleIds.add(pr.salesSource.orderId);
    }
  }
  for (const sale of list('sales')) {
    const notices = Array.isArray(sale.arrivalNotices) ? sale.arrivalNotices : [];
    const hadNotice = notices.some(n => n.docId === doc.id) || sale.arrivalNotice?.docId === doc.id;
    if (!hadNotice && !linkedSaleIds.has(sale.id)) continue;
    const nextNotices = notices.filter(n => n.docId !== doc.id);
    const summary = summarizeSalesPurchase(sale, idx);
    const readyToShip = summary.status === 'arrived_ready';
    if (nextNotices.length) {
      const latest = { ...nextNotices[nextNotices.length - 1] };
      latest.arrivalPct = summary.arrivalPct;
      latest.readyToShip = readyToShip;
      const custName = (get('customers', sale.customerId) || {}).name || '';
      latest.message = readyToShip
        ? `采购单 ${latest.poNo}（入库单 ${latest.docNo}）已全部到货入库，关联销售单 ${sale.no}${custName ? `（${custName}）` : ''}货已到齐，可安排发货`
        : `采购单 ${latest.poNo}（入库单 ${latest.docNo}）当前累计到货 ${summary.arrivalPct}%，关联销售单 ${sale.no}${custName ? `（${custName}）` : ''}可跟进发货`;
      nextNotices[nextNotices.length - 1] = latest;
      sale.arrivalNotice = latest;
    } else {
      sale.arrivalNotice = null;
    }
    sale.arrivalNotices = nextNotices;
    put('sales', sale, { keepVersion: true });
    const refKey = `arrival:${sale.id}:${doc.id}`;
    const refPrefix = `arrival:${sale.id}:`;
    for (const t of list('todos')) {
      if (!t.done && (t.ref === refKey || (!readyToShip && typeof t.ref === 'string' && t.ref.startsWith(refPrefix)))) del('todos', t.id);
    }
  }
}
function salesDirectPurchase(ctx, saleId) {
  const work = () => {
    const sale = get('sales', saleId) || fail('销售单不存在', 404);
    assertStoreAllowed(ctx, sale.storeId || sale.wh, '销售单');
    pmBusinessAccess(ctx, sale);
    if (!['待审核', '待发货'].includes(sale.status) || sale.earlyClosed || openApi?.fulfillmentPolicy(sale)?.frozen) {
      fail('该销售单当前状态不能直接转采购单', 409);
    }
    const b = ctx.body || {};
    const wh = str(b.wh, 80) || sale.fulfillmentPolicy?.warehouseId || sale.wh || DEFAULT_WH;
    assertStoreAllowed(ctx, wh, '需求仓库');
    const supplier = get('suppliers', b.supplierId) || get('customers', b.supplierId) || fail('请选择供应商');
    const covered = salesPrCovered(sale.id, wh);
    const shortages = salesShortageDemand(ctx, sale, wh, covered);
    if (!shortages.length) fail('当前没有未覆盖的销售缺口，可能已有采购申请、关联采购单或库存已补足', 409);
    const rawItems = Array.isArray(b.items) && b.items.length ? b.items : shortages;
    const seen = new Set(), poItems = [];
    for (const row of rawItems) {
      const sourceLineId = str(row.sourceLineId, 80);
      const cur = sourceLineId
        ? shortages.find(x => x.sourceLineId === sourceLineId && (!row.productId || x.productId === row.productId))
        : shortages.find(x => x.productId === row.productId && !seen.has(x.sourceLineId));
      if (!cur || seen.has(cur.sourceLineId)) fail('来源行已变化、重复或缺口已被覆盖，请重新核对', 409);
      seen.add(cur.sourceLineId);
      const p = get('products', cur.productId) || fail('商品不存在');
      const u = unitQty(p, { unit: row.unit || cur.unit || p.unit, qty: row.qty ?? cur.qty });
      if (u.qty <= 0 || u.qty > cur.qty + 1e-8) fail(`商品「${p.name}」采购数量超过当前净缺口（${cur.qty} ${p.unit || ''}）`, 409);
      const price = row.price != null && row.price !== '' && Number.isFinite(Number(row.price)) && Number(row.price) >= 0
        ? Number(row.price)
        : (p.cost != null ? round4(p.cost * (u.rate || 1)) : 0);
      poItems.push({ productId: p.id, unit: u.unit, qty: u.uqty || u.qty, price, note: str(row.note, 200), _sourceSalesLineId: cur.sourceLineId, _sourceSalesLine: cur.sourceLine });
    }
    if (!poItems.length) fail('请至少保留一行有效缺口商品');
    const remark = str(b.remark, 500) || `来源销售单 ${sale.no} 缺货直转采购`;
    const po = saveOrder({
      ...ctx,
      body: {
        partyId: supplier.id,
        date: isDate(b.date) ? b.date : today(),
        expectedDate: isDate(b.expectedDate) ? b.expectedDate : '',
        wh,
        storeId: wh || sale.storeId || '',
        remark,
        items: poItems.map(({ _sourceSalesLineId, _sourceSalesLine, ...it }) => it),
      },
    }, 'purchase', null, true);
    const full = get('purchases', po.id);
    full.demandWh = wh;
    full.salesSource = { orderId: sale.id, orderNo: sale.no, wh };
    full.items.forEach((it, idx) => {
      if (poItems[idx]) {
        it.sourceSalesLineId = poItems[idx]._sourceSalesLineId;
        it.sourceSalesLine = poItems[idx]._sourceSalesLine;
      }
    });
    put('purchases', full, { keepVersion: true });
    audit(ctx, '销售单直转采购单', `${sale.no} → ${full.no}`);
    return maskOrder(ctx, 'purchase', full);
  };
  return ctx.body?.idempotencyKey && gap ? gap.request(ctx, `sales-direct-po:${saleId}`, work) : tx(work);
}
function getOrderLinks(ctx, kind, id) {
  if (!['sales', 'purchase'].includes(kind)) fail('不支持的订单类型', 400);
  const C = ORD[kind], o = get(C.col, id) || fail(`${C.title}不存在`, 404);
  assertStoreAllowed(ctx, o.storeId || o.wh, C.title);
  pmBusinessAccess(ctx, o);
  if (kind === 'sales' && !(ctx.perms.has('sales') && uxSaleVisible(ctx, o)) && !(ctx.perms.has('inv.out') && o.status === '待发货')) fail('无权查看该销售单', 403);
  const canPo = ctx.perms.has('purchase');
  const canSo = ctx.perms.has('sales');
  const canPr = ctx.perms.has('purchase') || ctx.perms.has('purchase.request') || ctx.perms.has('purchase.request.approve');
  const scope = userStoreScope(ctx);
  const inScope = r => !scope || scope.has(r.storeId || r.wh || r.demandWh || r.salesSource?.wh);
  const prsAll = list('purchaseRequests');
  const linksAll = list('purchaseRequestLinks');
  const posAll = list('purchases');
  if (kind === 'sales') {
    const idx = buildSalesPurchaseIndex();
    const summary = summarizeSalesPurchase(o, idx);
    const prs = canPr ? prsAll.filter(pr => pr.salesSource?.orderId === o.id && inScope(pr)).map(pr => ({
      id: pr.id, no: pr.no, status: pr.status, closed: !!pr.closed, date: pr.date, needDate: pr.needDate || '',
      wh: pr.salesSource?.wh || pr.wh || '', clickable: true,
    })) : [];
    const poMap = idx.salePoEntries.get(o.id);
    const purchases = poMap ? [...poMap.values()].filter(({ po }) => inScope(po)).map(({ po, via, orderedQty, receivedQty }) => {
      const sup = canPo ? (get('suppliers', po.supplierId) || get('customers', po.supplierId) || {}) : {};
      const arrivalPct = orderedQty > 0 ? Math.min(100, Math.round(receivedQty / orderedQty * 100)) : 0;
      return {
        id: canPo ? po.id : '', no: canPo ? po.no : '关联采购单', status: po.status, date: po.date, expectedDate: po.expectedDate || '',
        supplierName: canPo ? (sup.name || '-') : '（无采购权限已脱敏）', demandWh: po.demandWh || po.wh || '', via,
        orderedQty, receivedQty, arrivalPct, clickable: canPo,
      };
    }) : [];
    return { kind, id: o.id, no: o.no, summary, arrivalNotice: o.arrivalNotice || null, requests: prs, purchases };
  }
  const prIds = new Set();
  for (const l of linksAll) if (l.purchaseId === o.id) prIds.add(l.requestId);
  for (const l of (o.purchaseRequestSources || [])) if (l.requestId) prIds.add(l.requestId);
  const requests = canPr ? [...prIds].map(pid => get('purchaseRequests', pid)).filter(pr => pr && inScope(pr)).map(pr => ({
    id: pr.id, no: pr.no, status: pr.status, date: pr.date, wh: pr.salesSource?.wh || pr.wh || '', clickable: true,
  })) : [];
  const saleIds = new Set();
  if (o.salesSource?.orderId) saleIds.add(o.salesSource.orderId);
  for (const pid of prIds) {
    const pr = get('purchaseRequests', pid);
    if (pr?.salesSource?.orderId) saleIds.add(pr.salesSource.orderId);
  }
  const sales = canSo ? [...saleIds].map(sid => get('sales', sid)).filter(so => so && uxSaleVisible(ctx, so) && inScope(so)).map(so => {
    const cust = get('customers', so.customerId) || {};
    return {
      id: so.id, no: so.no, status: so.status, date: so.date, customerName: cust.name || '-',
      wh: o.salesSource?.wh || o.demandWh || so.wh || '',
      via: o.salesSource?.orderId === so.id ? 'direct' : 'pr',
      clickable: true,
    };
  }) : [];
  return { kind, id: o.id, no: o.no, demandWh: o.demandWh || '', requests, sales };
}
function shipmentStoreId(s) {
  if (!s) return '';
  if (s.storeId) return s.storeId;
  if (s.srcType && s.srcId) {
    const col = s.srcType === 'out' ? 'stockDocs' : s.srcType === 'sales' ? 'sales' : '';
    const src = col ? get(col, s.srcId) : null;
    if (src) return src.storeId || src.wh || '';
  }
  return '';
}
function createShipments(ctx, b, extra = {}) {
  const src = shipSource(str(b.srcType, 10), str(b.srcId, 64));
  const storeId = src ? (src.storeId || defaultStoreFor(ctx)) : (str(b.storeId, 64) || defaultStoreFor(ctx));
  if (src) assertStoreAllowed(ctx, src.storeId, '运单');
  else if (storeId) assertStoreAllowed(ctx, storeId, '运单');
  const c = get('carriers', str(b.carrierId, 64)) || fail('请选择快递公司');
  if (!c.enabled) fail(`「${c.name}」已停用`);
  const address = str(b.address, 200) || (src ? src.address : ''), province = pickProv(b.province, address);
  const pk = (Array.isArray(b.packages) ? b.packages : []).filter(x => x && (str(x.trackNo, 60) || (x.weight !== '' && x.weight != null)));
  if (!pk.length) fail('请填写快递单号');
  if (pk.length > 50) fail('一次最多登记 50 个包裹');
  const est = src ? itemsWeight(src.items) : { weight: 0, vol: 0 };
  const declared = optNum(b.declared, '保价金额') || 0, date = isDate(b.date) ? b.date : today(), seen = new Set();
  return tx(() => {
    const out = pk.map((x, n) => {
      const trackNo = normTrack(x.trackNo) || fail(`第 ${n + 1} 个包裹没有填快递单号`);
      if (seen.has(trackNo)) fail(`快递单号 ${trackNo} 重复`);
      seen.add(trackNo);
      if (findShipment(trackNo)) fail(`快递单号 ${trackNo} 已经登记过`);
      const w = optNum(x.weight, `快递单号 ${trackNo} 的重量`, 10000);
      if (!w && (pk.length > 1 || !(est.weight > 0))) fail(`请填写快递单号 ${trackNo} 的包裹重量（kg）`);
      const first = n === 0, vol = pk.length === 1 ? est.vol : 0;
      const q = quoteCarrier(c, province, w ? { weight: w, packed: true, vol, declared: first ? declared : 0 } : { weight: est.weight, vol, declared });
      if (q.error) fail(`${c.name}：${q.error}`);
      const customerId = str(b.customerId, 64) || (src && src.customerId) || '';
      const custRec = customerId ? get('customers', customerId) : null;
      const subTracks = cleanSubTracks(x.subTracks != null ? x.subTracks : (first ? b.subTracks : []), trackNo);
      const s = { id: uid(), no: nextNo(SHIP), date, carrierId: c.id, trackNo, ...(subTracks.length ? { subTracks } : {}), srcType: src ? src.type : '', srcId: src ? src.id : '', srcNo: src ? src.no : '', ...(storeId ? { storeId } : {}),
        customerId: custRec ? custRec.id : '', party: str(b.party, 100) || (src ? src.party : '') || (custRec ? custRec.name : ''), mobile: str(b.mobile, 30) || (src ? src.mobile : '') || (custRec ? custRec.phone || '' : ''), address, province, weight: q.weight, weighed: !!w, vol, volWeight: q.volWeight, chargeWeight: q.chargeWeight,
        declared: first ? declared : 0, zone: q.zone, estFee: q.fee, status: '待对账', note: str(b.note, 200), creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString(),
        ...(extra.eorder && first ? { eorder: extra.eorder } : {}) };
      put('shipments', s);
      return s;
    });
    if (src && src.type === 'out' && !src.address && address) { const o = get('stockDocs', src.id); o.address = address; put('stockDocs', o); }
    audit(ctx, '登记运单', `${c.name} ${out.map(s => s.trackNo).join('、')}${src ? ' ← ' + src.no : ''}`);
    return out;
  });
}
function editShipment(ctx, id) {
  const b = ctx.body;
  return tx(() => {
    const s = get('shipments', id) || fail('运单不存在', 404);
    assertStoreAllowed(ctx, shipmentStoreId(s), '运单');
    if (s.lightweight) fail('轻量单号不参与运费处理');
    if (s.status !== '待对账') fail(`运单状态为「${s.status}」，不能修改`);
    const c = get('carriers', str(b.carrierId, 64) || s.carrierId) || fail('快递公司不存在');
    const trackNo = 'trackNo' in b ? normTrack(b.trackNo) || fail('请填写快递单号') : s.trackNo;
    if (findShipment(trackNo, s.id)) fail(`快递单号 ${trackNo} 已经登记过`);
    const address = 'address' in b ? str(b.address, 200) : s.address;
    const province = 'province' in b || 'address' in b ? pickProv(b.province, address) : s.province;
    const w = 'weight' in b ? optNum(b.weight, '重量', 10000) : s.weight;
    if (!w) fail('请填写包裹重量（kg）');
    const declared = 'declared' in b ? optNum(b.declared, '保价金额') || 0 : s.declared || 0;
    const q = quoteCarrier(c, province, { weight: w, packed: true, vol: s.vol || 0, declared });
    if (q.error) fail(`${c.name}：${q.error}`);
    const customerId = 'customerId' in b ? str(b.customerId, 64) : (s.customerId || '');
    const custRec = customerId ? get('customers', customerId) : null;
    const subTracks = 'subTracks' in b ? cleanSubTracks(b.subTracks, trackNo) : (s.subTracks || []);
    Object.assign(s, { carrierId: c.id, trackNo, subTracks, customerId: custRec ? custRec.id : '', party: 'party' in b ? str(b.party, 100) : s.party, address, province, weight: q.weight, weighed: s.weighed || w !== s.weight, volWeight: q.volWeight, chargeWeight: q.chargeWeight,
      declared, zone: q.zone, estFee: q.fee, date: isDate(b.date) ? b.date : s.date, note: 'note' in b ? str(b.note, 200) : s.note, mobile: 'mobile' in b ? str(b.mobile, 30) : s.mobile || '' });
    put('shipments', s); audit(ctx, '修改运单', `${s.trackNo} ¥${s.estFee}`);
    return s;
  });
}
function voidShipment(ctx, id) {
  return tx(() => {
    const s = get('shipments', id) || fail('运单不存在', 404);
    assertStoreAllowed(ctx, shipmentStoreId(s), '运单');
    if (s.lightweight) fail('轻量单号不参与运费处理');
    if (s.status !== '待对账') fail(`运单状态为「${s.status}」，不能作废`);
    s.status = '已作废'; s.voidBy = ctx.user.name; s.voidAt = new Date().toISOString();
    put('shipments', s); audit(ctx, '作废运单', s.trackNo);
    return s;
  });
}
// 出库单作废时，它名下还没对账的运单一起作废（已对账的是实际发生的运费，保留）
function voidShipmentsOf(type, id) {
  for (const s of list('shipments')) if (s.srcType === type && s.srcId === id && s.status === '待对账') { s.status = '已作废'; s.voidAt = new Date().toISOString(); put('shipments', s); }
}
const shipFinanceOn = () => enabledModules().includes('finance');
const shipExpense = (ctx, amount, ref, note) => { const a = pickAccount({ method: '银行转账' }); put('finance', { id: uid(), date: today(), type: 'expense', category: '快递费', amount: round2(amount), account: a.id, method: a.kind, ref, note, operator: ctx.user.name }); };
// 申诉处理完：按最终金额结算
function resolveShipment(ctx, id) {
  const fee = optNum(ctx.body.fee, '最终运费');
  if (fee == null) fail('请填写最终运费');
  return tx(() => {
    const s = get('shipments', id) || fail('运单不存在', 404);
    if (s.status !== '申诉中') fail('只有申诉中的运单需要处理');
    const bill = get('shipBills', s.billId);
    Object.assign(s, { status: '已对账', billFee: round2(fee), resolveNote: str(ctx.body.note, 200), resolvedBy: ctx.user.name, resolvedAt: new Date().toISOString() });
    put('shipments', s);
    if (bill) {
      const rows = bill.rows || [];
      const targetRow = rows.find(r => r.shipId === s.id && r.act === 'dispute')
        || rows.find(r => r.shipId === s.id)
        || rows.find(r => r.trackNo === s.trackNo && r.act === 'dispute');
      if (targetRow) {
        if (targetRow.origFee == null) targetRow.origFee = targetRow.fee;
        targetRow.act = 'ok';
        targetRow.decision = 'ok';
        targetRow.finalFee = round2(fee);
        targetRow.fee = round2(fee);
        targetRow.resolvedAt = s.resolvedAt;
        bill.disputed = rows.filter(r => r.act === 'dispute').length;
        bill.payable = round2(rows.filter(r => r.act === 'ok').reduce((sum, r) => sum + (+r.fee || 0), 0));
        put('shipBills', bill);
      }
    }
    if (bill && bill.toFinance && shipFinanceOn() && fee > 0) shipExpense(ctx, fee, bill.no, `申诉结算 ${s.trackNo}`);
    audit(ctx, '处理运费申诉', `${s.trackNo} 最终 ¥${s.billFee}`);
    return s;
  });
}

/* ---------- 快递账单：导入 → 按快递单号匹配 → 差异诊断 → 确认（认可 / 申诉） ---------- */
const BILL_CATS = { ok: '一致', diff: '金额差异', extra: '账单有、系统无', dup: '重复计费' };
function matchBill(bill, c) {
  const ships = list('shipments').filter(s => !s.lightweight && s.status !== '已作废'), byTrack = new Map(ships.map(s => [s.trackNo, s]));
  const seen = new Map(), tol = c.tol ?? 0.5;
  for (const r of bill.rows) {
    Object.assign(r, { cat: '', shipId: '', est: null, diff: null, reason: '' });
    if (seen.has(r.trackNo)) { r.cat = 'dup'; r.reason = `和表格第 ${seen.get(r.trackNo)} 行是同一个快递单号`; continue; }
    seen.set(r.trackNo, r.line);
    const s = byTrack.get(r.trackNo);
    if (!s) { r.cat = 'extra'; r.reason = '系统里没有登记这个快递单号（漏登记，或不是我们发的件）'; continue; }
    r.shipId = s.id; r.est = s.estFee; r.diff = round2(r.fee - s.estFee);
    if (s.billId && s.billId !== bill.id) { r.cat = 'dup'; r.reason = `已经在账单 ${s.billNo || ''} 里结算过`; continue; }
    const why = [], prov = PROVINCES.includes(r.province) ? r.province : s.province;
    if (s.carrierId !== c.id) why.push(`系统登记的快递是「${carrierName(s.carrierId)}」`);
    if (Math.abs(r.diff) <= tol + 1e-9 && !why.length) { r.cat = 'ok'; continue; }
    r.cat = 'diff';
    const wDiff = r.weight != null && Math.abs(r.weight - s.chargeWeight) > 0.0005, pDiff = prov !== s.province;
    if (pDiff) why.push(`省份不符：系统 ${s.province}，账单 ${prov}`);
    if (wDiff) why.push(`计费重量：系统 ${s.chargeWeight}kg，账单 ${r.weight}kg（${r.weight > s.chargeWeight ? '多' : '少'} ${round3(Math.abs(r.weight - s.chargeWeight))}kg）`);
    if (Math.abs(r.diff) > tol + 1e-9) {
      // 用账单上的重量和省份套我们的报价重算：算得一致说明价格没问题，差异出在重量 / 省份；不一致说明没按报价收费
      const q = quoteCarrier(c, prov, { charge: r.weight != null ? r.weight : s.chargeWeight, declared: s.declared || 0 });
      if (q.error) why.push('按账单重量重算失败：' + q.error);
      else if (Math.abs(q.fee - r.fee) <= tol + 1e-9) why.push(`按账单的重量和省份套报价是 ¥${q.fee}，和账单一致 → 价格没问题，差异来自${[wDiff && '称重', pDiff && '省份'].filter(Boolean).join('和') || '估算口径（体积重 / 包材 / 保价）'}`);
      else why.push(`按账单的重量和省份套报价应为 ¥${q.fee}，账单收 ¥${r.fee} → 没按约定报价收费，或者报价表需要更新`);
    }
    r.reason = why.join('；');
  }
  const inBill = new Set(bill.rows.map(r => r.shipId).filter(Boolean));
  bill.missing = bill.period ? ships.filter(s => s.carrierId === c.id && String(s.date).startsWith(bill.period) && !s.billId && !inBill.has(s.id)).map(s => s.id) : [];
  bill.counts = Object.fromEntries(Object.keys(BILL_CATS).map(k => [k, bill.rows.filter(r => r.cat === k).length]));
  bill.counts.missing = bill.missing.length;
  bill.total = round2(sum(bill.rows, r => r.fee));
  bill.estTotal = round2(sum(bill.rows.filter(r => r.est != null && r.cat !== 'dup'), r => r.est));
}
const cleanMap = m => Object.fromEntries(Object.entries(m && typeof m === 'object' ? m : {}).slice(0, 10).map(([k, v]) => [str(k, 20), str(v, 40)]));
function importBill(ctx) {
  const b = ctx.body, raw = Array.isArray(b.rows) ? b.rows : fail('账单里没有数据');
  if (!raw.length) fail('账单里没有数据');
  if (raw.length > 20000) fail('一个账单最多 20000 行，请按月拆开导入');
  const c = get('carriers', str(b.carrierId, 64)) || fail('请选择快递公司');
  const period = /^\d{4}-\d{2}$/.test(b.period) ? b.period : '', errors = [];
  const rows = raw.map((r, i) => {
    r = r && typeof r === 'object' ? r : {};
    const line = Number.isInteger(r._row) ? r._row : i + 2, err = m => { errors.push(`第 ${line} 行：${m}`); return null; };
    const trackNo = normTrack(r.trackNo); if (!trackNo) return err('快递单号为空');
    const fee = Number(r.fee); if (r.fee === '' || r.fee == null || !Number.isFinite(fee) || fee < 0) return err(`金额「${str(r.fee, 20)}」不正确`);
    const weight = r.weight === '' || r.weight == null ? null : Number(r.weight);
    if (weight != null && !(Number.isFinite(weight) && weight >= 0 && weight < 1e5)) return err(`重量「${str(r.weight, 20)}」不正确`);
    return { line, trackNo, date: isDate(r.date) ? r.date : '', province: r.province ? normProv(r.province) || str(r.province, 20) : '', weight: weight == null ? null : round3(weight), fee: round2(fee) };
  });
  if (errors.length) fail('账单有错误，没有导入：\n' + errors.slice(0, 20).join('\n') + (errors.length > 20 ? `\n……共 ${errors.length} 处错误` : ''));
  return tx(() => {
    const bill = { id: uid(), no: nextNo(BILL), date: today(), carrierId: c.id, period, fileName: str(b.fileName, 100), map: cleanMap(b.map), rows, status: '草稿',
      creator: ctx.user.name, createdAt: new Date().toISOString() };
    matchBill(bill, c);
    put('shipBills', bill);
    audit(ctx, '导入快递账单', `${bill.no} ${c.name} ${period} ${rows.length} 行 ¥${bill.total}`);
    return bill;
  });
}
// 打开账单：草稿每次都重新匹配（期间可能补录了运单）
function getBill(ctx, id) {
  return tx(() => {
    const bill = get('shipBills', id) || fail('账单不存在', 404);
    if (bill.status === '草稿') { matchBill(bill, get('carriers', bill.carrierId) || { id: bill.carrierId, name: '已删除快递', zones: [] }); put('shipBills', bill); }
    return bill;
  });
}
// 确认账单：一致的自动认可；其余按前端传来的 acts（行序号 → ok / dispute）处理，没传的算申诉
function confirmBill(ctx, id) {
  const b = ctx.body || {}, acts = b.acts && typeof b.acts === 'object' ? b.acts : {}, notes = b.notes && typeof b.notes === 'object' ? b.notes : {};
  return tx(() => {
    const bill = get('shipBills', id) || fail('账单不存在', 404);
    if (bill.status !== '草稿') fail('账单已经确认过');
    const c = get('carriers', bill.carrierId) || fail('快递公司已删除，不能确认');
    matchBill(bill, c);
    let pay = 0, disputed = 0;
    bill.rows.forEach((r, i) => {
      r.act = r.cat === 'ok' || acts[i] === 'ok' ? 'ok' : 'dispute';
      r.note = r.act === 'dispute' ? str(notes[i], 200) : '';
      if (r.act === 'ok') pay += r.fee; else disputed++;
      const s = r.shipId && r.cat !== 'dup' && get('shipments', r.shipId);
      if (!s) return;
      Object.assign(s, { billId: bill.id, billNo: bill.no, billFee: r.fee, billWeight: r.weight, billProvince: r.province, diffReason: r.reason,
        status: r.act === 'ok' ? '已对账' : '申诉中', disputeNote: r.note });
      put('shipments', s);
    });
    Object.assign(bill, { status: '已确认', payable: round2(pay), disputed, toFinance: !!b.finance && shipFinanceOn(), confirmedBy: ctx.user.name, confirmedAt: new Date().toISOString() });
    if (bill.toFinance && pay > 0) shipExpense(ctx, pay, bill.no, `${c.name}${bill.period ? ' ' + bill.period : ''} 快递账单`);
    put('shipBills', bill);
    audit(ctx, '确认快递账单', `${bill.no} 应付 ¥${bill.payable}，申诉 ${disputed} 条`);
    return bill;
  });
}
// 撤销确认：运单退回待对账，删掉这张账单生成的财务支出
function undoBill(ctx, id) {
  return tx(() => {
    const bill = get('shipBills', id) || fail('账单不存在', 404);
    if (bill.status !== '已确认') fail('账单还没确认');
    for (const s of list('shipments').filter(s => s.billId === bill.id)) {
      ['billId', 'billNo', 'billFee', 'billWeight', 'billProvince', 'diffReason', 'disputeNote', 'resolveNote', 'resolvedBy', 'resolvedAt'].forEach(k => delete s[k]);
      s.status = '待对账'; put('shipments', s);
    }
    for (const f of list('finance').filter(f => f.ref === bill.no)) del('finance', f.id);
    bill.rows.forEach(r => { delete r.act; delete r.note; });
    ['payable', 'disputed', 'toFinance', 'confirmedBy', 'confirmedAt'].forEach(k => delete bill[k]);
    bill.status = '草稿'; put('shipBills', bill);
    audit(ctx, '撤销确认快递账单', bill.no);
    return bill;
  });
}
function deleteBill(ctx, id) {
  return tx(() => {
    const bill = get('shipBills', id) || fail('账单不存在', 404);
    if (bill.status !== '草稿') fail('已确认的账单不能删除，请先撤销确认');
    del('shipBills', id); audit(ctx, '删除快递账单', bill.no);
  });
}

/* ================= 快递鸟：电子面单（1007 下单 / 1147 取消）、物流轨迹（1002 即时查询）。需要服务器能连外网 ================= */
const KDN_URL = { eorder: 'https://api.kdniao.com/api/EOrderService', track: 'https://api.kdniao.com/Ebusiness/EbusinessOrderHandle.aspx',
  sandbox: 'http://sandboxapi.kdniao.com:8080/kdniaosandbox/gateway/exterfaceInvoke.json' };
const KDN_TEST_BASE = process.env.XERP_KDN_BASE || '';  // 自动化测试用：指向本机模拟的快递鸟服务
const KDN_STATE = { 0: '暂无轨迹', 1: '已揽收', 2: '在途中', 3: '已签收', 4: '问题件', 5: '转寄', 6: '清关' };
const kdnConf = () => getMeta('settings', {}).kdn || {};
const kdnSenderOk = k => { const s = k.sender || {}; return !!(s.name && (s.mobile || s.tel) && s.province && s.city && s.area && s.address); };
function cleanEo(b, old) {
  if (!b || typeof b !== 'object') return old;
  const pay = Number(b.payType);
  return { customerName: str(b.customerName, 60), customerPwd: str(b.customerPwd, 60) || (old && old.customerPwd) || '', monthCode: str(b.monthCode, 60), sendSite: str(b.sendSite, 60),
    payType: [1, 2, 3, 4].includes(pay) ? pay : 1, expType: str(b.expType, 10) || '1', templateSize: str(b.templateSize, 20) };
}
async function kdnCall(type, data) {
  const k = kdnConf();
  if (!k.ebid || !k.key) fail('请先在 系统设置 → 快递鸟 里填写商户 ID 和 AppKey');
  const json = JSON.stringify(data);
  // 签名：(请求内容 + AppKey) 取 MD5（32 位小写）→ Base64；表单提交时再做一次 URL 编码
  const sign = Buffer.from(crypto.createHash('md5').update(json + k.key, 'utf8').digest('hex')).toString('base64');
  const url = KDN_TEST_BASE ? `${KDN_TEST_BASE}/${type}` : k.sandbox ? KDN_URL.sandbox : type === 1002 ? KDN_URL.track : KDN_URL.eorder;
  let r;
  try {
    r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
      body: new URLSearchParams({ RequestData: json, EBusinessID: k.ebid, RequestType: String(type), DataSign: sign, DataType: '2' }).toString(), signal: AbortSignal.timeout(15000) });
  } catch (e) { fail('连不上快递鸟（' + (e.cause && e.cause.code || e.message) + '），请检查服务器能否上外网'); }
  const t = await r.text();
  let j; try { j = JSON.parse(t); } catch (e) { fail(`快递鸟返回了无法识别的内容（HTTP ${r.status}）：${t.slice(0, 120)}`); }
  return j;
}
// 地址拆成快递鸟要的 省 / 市 / 区县 / 详细地址
const PROV_FULL = p => ['北京', '天津', '上海', '重庆'].includes(p) ? p + '市' : { 内蒙古: '内蒙古自治区', 西藏: '西藏自治区', 广西: '广西壮族自治区', 宁夏: '宁夏回族自治区', 新疆: '新疆维吾尔自治区', 香港: '香港特别行政区', 澳门: '澳门特别行政区' }[p] || p + '省';
function splitAddr(addr, prov) {
  let s = String(addr || '').replace(/[\s,，]+/g, '').replace(/^(中华人民共和国|中国)/, '');
  const p = prov || parseAddr(s).province;
  if (!p) fail('识别不出收件省份');
  if (s.startsWith(p)) s = s.slice(p.length).replace(/^(省|市|壮族自治区|回族自治区|维吾尔自治区|自治区|特别行政区)/, '');
  let city = '';
  if (['北京', '天津', '上海', '重庆'].includes(p)) city = PROV_FULL(p);
  else {
    const m = /^(.{2,}?(?:市|自治州|地区|盟))/.exec(s), c = cityAt(s, 0);
    if (m && !(c && c.length >= m[1].length)) { city = m[1]; s = s.slice(city.length); }
    else if (c) { city = /(自治州|盟|地区)$/.test(c) || c === '海南州' ? c : c + '市'; s = s.slice(c.length).replace(/^(市|地区)/, ''); }
  }
  const a = /^(.{1,}?(?:区|县|旗|市))/.exec(s), area = a ? a[1] : '';
  if (area) s = s.slice(area.length);
  if (!city || !area || !s) fail('收件地址要写到区县和详细地址，例如：浙江省杭州市西湖区文三路 100 号');
  return { ProvinceName: PROV_FULL(p), CityName: city, ExpAreaName: area, Address: s };
}
// 电子面单下单：先调快递鸟取号，成功后在本地登记运单并保存面单 HTML
async function eorderCreate(ctx) {
  const b = ctx.body, k = kdnConf();
  const src = shipSource(str(b.srcType, 10), str(b.srcId, 64));
  if (src) assertStoreAllowed(ctx, src.storeId, '电子面单');
  const c = get('carriers', str(b.carrierId, 64)) || fail('请选择快递公司');
  if (!c.enabled) fail(`「${c.name}」已停用`);
  if (!c.code) fail(`「${c.name}」没有填快递鸟编码（如 ZTO、SF、YTO），请在快递报价里补上`);
  if (!kdnSenderOk(k)) fail('请先在 系统设置 → 快递鸟 里填好寄件人姓名、电话和地址（写到区县）');
  const name = str(b.party, 50) || (src ? src.party : '') || fail('请填写收件人');
  const mobile = str(b.mobile, 30) || src?.mobile || fail('电子面单需要收件人电话');
  const address = str(b.address, 200) || (src ? src.address : ''), province = pickProv(b.province, address);
  const recv = splitAddr(address, province);
  const est = src ? itemsWeight(src.items) : { weight: 0, vol: 0 };
  const w = optNum(b.weight, '包裹重量', 10000);
  if (!w && !(est.weight > 0)) fail('请填写包裹重量（kg）');
  const declared = optNum(b.declared, '保价金额') || 0;
  const q = quoteCarrier(c, province, w ? { weight: w, packed: true, vol: est.vol, declared } : { weight: est.weight, vol: est.vol, declared });
  if (q.error) fail(`${c.name}：${q.error}`);
  const goods = str(b.goods, 100) || (src ? [...new Set(src.items.map(i => (get('products', i.productId) || {}).name).filter(Boolean))].join('、').slice(0, 100) : '') || '商品';
  const s0 = k.sender, eo = c.eo || {}, orderCode = 'XE' + Date.now().toString(36).toUpperCase() + crypto.randomBytes(2).toString('hex').toUpperCase();
  const tplSize = str(b.templateSize, 20) || eo.templateSize || '';
  const req = { OrderCode: orderCode, ShipperCode: c.code, PayType: eo.payType || 1, ExpType: eo.expType || '1', Quantity: 1, Weight: q.weight, IsReturnPrintTemplate: '1',
    ...(eo.customerName ? { CustomerName: eo.customerName } : {}), ...(eo.customerPwd ? { CustomerPwd: eo.customerPwd } : {}), ...(eo.monthCode ? { MonthCode: eo.monthCode } : {}),
    ...(eo.sendSite ? { SendSite: eo.sendSite } : {}), ...(tplSize ? { TemplateSize: tplSize } : {}),
    Sender: { Company: s0.company || '', Name: s0.name, Mobile: s0.mobile || '', Tel: s0.tel || '', ProvinceName: s0.province, CityName: s0.city, ExpAreaName: s0.area, Address: s0.address, ...(s0.postCode ? { PostCode: s0.postCode } : {}) },
    Receiver: { Name: name, Mobile: mobile, ...recv }, Commodity: [{ GoodsName: goods }], Remark: str(b.remark, 60) };
  const r = await kdnCall(1007, req);
  const trackNo = r && r.Success && r.Order && normTrack(r.Order.LogisticCode);
  if (!trackNo) fail('快递鸟下单失败：' + ((r && (r.Reason || r.ResultCode)) || '没有返回快递单号'));
  // 取号成功后先暂存电子面单模板，若本地登记失败保留孤立面单并把运单号返回提示，防止重复下单丢失面单
  const labelHtml = sanitizeLabelHtml(r.PrintTemplate || '');
  let out;
  try {
    out = createShipments(ctx, { ...b, party: name, mobile, address, province, packages: [{ trackNo, weight: w || '' }] }, { eorder: { orderCode, at: new Date().toISOString() } });
  } catch (localErr) {
    try {
      tx(() => {
        put('shipLabels', { id: 'orphan_' + orderCode, orphan: true, orderCode, trackNo, carrierId: c.id, payload: { ...b, party: name, mobile, address, province, packages: [{ trackNo, weight: w || '' }] }, error: localErr.message, html: labelHtml, at: new Date().toISOString() });
        audit(ctx, '电子面单异常暂存', `${c.name} ${trackNo}（${localErr.message}）`);
      });
    } catch (e2) {}
    fail(`快递鸟已取号（单号 ${trackNo}，面单已暂存），但本地运单登记失败：${localErr.message}`);
  }
  tx(() => { put('shipLabels', { id: out[0].id, html: labelHtml, at: new Date().toISOString() }); audit(ctx, '电子面单下单', `${c.name} ${trackNo}`); });
  return { ...out[0], hasLabel: !!r.PrintTemplate };
}
async function eorderCancel(ctx, id) {
  const s = get('shipments', id) || fail('运单不存在', 404);
  assertStoreAllowed(ctx, shipmentStoreId(s), '电子面单');
  if (!s.eorder) fail('这个运单不是电子面单下的单');
  if (s.status !== '待对账') fail(`运单状态为「${s.status}」，不能取消`);
  const c = get('carriers', s.carrierId) || fail('快递公司已删除'), eo = c.eo || {};
  const r = await kdnCall(1147, { ShipperCode: c.code, OrderCode: s.eorder.orderCode, ExpNo: s.trackNo, ...(eo.customerName ? { CustomerName: eo.customerName } : {}), ...(eo.customerPwd ? { CustomerPwd: eo.customerPwd } : {}) });
  if (!r || !r.Success) fail('快递鸟取消失败：' + ((r && (r.Reason || r.ResultCode)) || '未知原因'));
  return tx(() => {
    const x = get('shipments', id);
    Object.assign(x, { status: '已作废', voidBy: ctx.user.name, voidAt: new Date().toISOString(), eorder: { ...x.eorder, canceled: true } });
    put('shipments', x); audit(ctx, '取消电子面单', x.trackNo);
    return x;
  });
}
// 查一单的轨迹并保存到运单上：track = { state, stateText, traces: [{ time, station }], at }
async function trackOne(id) {
  const s = get('shipments', id) || fail('运单不存在', 404);
  if (s.lightweight) fail('轻量单号不提供物流查询');
  const c = get('carriers', s.carrierId) || {};
  if (!c.code) fail(`「${c.name || '该快递'}」没有填快递鸟编码，查不了轨迹`);
  const req = { ShipperCode: c.code, LogisticCode: s.trackNo, ...(s.eorder ? { OrderCode: s.eorder.orderCode } : {}),
    ...(/^SF|^ZTO$/.test(c.code) && s.mobile ? { CustomerName: String(s.mobile).replace(/\D/g, '').slice(-4) } : {}) };  // 顺丰、中通要收件人手机后四位
  const r = await kdnCall(1002, req);
  if (!r || !r.Success) fail('查询失败：' + ((r && r.Reason) || '快递鸟没有返回结果'));
  const traces = (Array.isArray(r.Traces) ? r.Traces : []).map(t => ({ time: str(t.AcceptTime, 30), station: str(t.AcceptStation, 300) })).slice(-100);
  const state = String(r.State ?? '0');
  return tx(() => {
    const x = get('shipments', id);
    x.track = { state, stateText: KDN_STATE[state] || '状态 ' + state, traces, reason: str(r.Reason, 200), at: new Date().toISOString() };
    put('shipments', x);
    return x;
  });
}
// 批量刷新：最近 30 天、还没签收的运单，每次最多 50 单（即时查询每天限 500 次）
let trackBusy = false;
async function trackAll() {
  if (trackBusy) fail('正在刷新，请稍后');
  trackBusy = true;
  const since = fmtDate(Date.now() - 30 * 864e5), res = { total: 0, done: 0, signed: 0, problem: 0, failed: 0 };
  try {
    const todo = list('shipments').filter(s => s.status !== '已作废' && s.date >= since && !(s.track && s.track.state === '3') && (get('carriers', s.carrierId) || {}).code)
      .sort((a, b) => ((a.track && a.track.at) || '').localeCompare((b.track && b.track.at) || '')).slice(0, 50);
    res.total = todo.length;
    for (const s of todo) {
      try { const x = await trackOne(s.id); res.done++; if (x.track.state === '3') res.signed++; if (x.track.state === '4') res.problem++; }
      catch (e) { res.failed++; if (/商户 ID|连不上/.test(e.message)) throw e; }
    }
    setMeta('trackLast', new Date().toISOString());
    return res;
  } finally { trackBusy = false; }
}
// 自动跟踪：开启后白天每 4 小时刷新一次
async function trackTick() {
  const k = kdnConf(), h = new Date().getHours();
  if (!k.autoTrack || !k.ebid || !k.key || !enabledModules().includes('shipping') || h < 8 || h > 21 || trackBusy) return;
  if (Date.now() - new Date(getMeta('trackLast', 0)).getTime() < 4 * 3600e3) return;
  try { const r = await trackAll(); log(`自动刷新物流轨迹：${r.done} 单，签收 ${r.signed}，问题件 ${r.problem}，失败 ${r.failed}`); }
  catch (e) { setMeta('trackLast', new Date().toISOString()); log('自动刷新物流轨迹失败：' + e.message); }
}
function saveKdn(ctx) {
  const b = ctx.body, s = getMeta('settings', {}), old = s.kdn || {}, sd = b.sender && typeof b.sender === 'object' ? b.sender : {};
  const sender = Object.fromEntries(['name', 'mobile', 'tel', 'company', 'province', 'city', 'area', 'address', 'postCode'].map(k => [k, str(sd[k], k === 'address' ? 200 : 50)]));
  s.kdn = { ebid: str(b.ebid, 40), key: str(b.key, 100) || old.key || '', sandbox: !!b.sandbox, autoTrack: !!b.autoTrack, sender };
  setMeta('settings', s); audit(ctx, '修改设置', '快递鸟接口' + (s.kdn.sandbox ? '（沙箱）' : ''));
}

/* ---------- 导入商品与期初库存 ---------- */
function importProducts(ctx) {
  const rows = Array.isArray(ctx.body.rows) ? ctx.body.rows : fail('没有可导入的数据');
  if (rows.length > 5000) fail('一次最多导入 5000 行');
  const update = ctx.body.update !== false, canC = seesCost(ctx.perms), canP = seesSalePrice(ctx.perms);
  return tx(() => {
    const bySku = new Map(list('products').map(p => [p.sku, p])), seen = new Set(), errors = [];
    const codeOwner = new Map(list('products').flatMap(p => codesOf(p).filter(c => c !== p.sku).map(c => [c, p.sku])));
    let created = 0, updated = 0, skipped = 0;
    rows.forEach((raw, i) => {
      const line = Number.isInteger(raw._row) ? raw._row : i + 2, sku = str(raw.sku, 64), name = str(raw.name, 200);
      const err = m => errors.push(`第 ${line} 行：${m}`);
      if (!sku) return err('商品编码为空');
      if (seen.has(sku)) return err(`商品编码 ${sku} 在表格中重复`);
      seen.add(sku);
      const num = (k, label, int) => {
        if (raw[k] === undefined || raw[k] === null || raw[k] === '') return undefined;
        const n = Number(raw[k]);
        if (!Number.isFinite(n) || n < 0 || (int && !Number.isInteger(n))) { err(`${label}「${raw[k]}」不正确`); return null; }
        return round4(n);
      };
      const cost = num('cost', '成本价'), price = num('price', '销售价'), stock = num('stock', '期初库存'), safety = num('safety', '安全库存'), weight = num('weight', '重量');
      if ([cost, price, stock, safety, weight].includes(null)) return;
      const fields = {};
      for (const k of ['name', 'spec', 'brand', 'category', 'unit', 'buyUnit', 'saleUnit', 'remark']) if (raw[k] !== undefined && raw[k] !== null && String(raw[k]).trim() !== '') fields[k] = str(raw[k], k === 'remark' ? 500 : 200);
      if(fields.category!==undefined){try{fields.category=categoryName(fields.category,true);}catch(e){return err(e.message);}}
      const old = bySku.get(sku);
      if (old && fields.unit && fields.unit !== old.unit && productBaseUnitUsed(old)) return err('基本单位已经使用过，不能修改');
      if (raw.barcode !== undefined && raw.barcode !== null && String(raw.barcode).trim() !== '') fields.barcode = str(raw.barcode, 64);
      if (raw.units !== undefined && raw.units !== null && String(raw.units).trim() !== '') {
        try { fields.units = cleanUnits(parseUnitsText(raw.units), fields.unit || (old && old.unit) || '个'); } catch (e) { return err(e.message); }
      }
      const unitNames = new Set([fields.unit || (old && old.unit) || '个', ...((fields.units || (old && old.units) || []).map(u => u.name))]);
      for (const [k, label] of [['buyUnit', '默认采购单位'], ['saleUnit', '默认销售单位']]) {
        const name = fields[k] || (old && old[k]);
        if (name && !unitNames.has(name)) return err(`${label}「${name}」不在该商品的单位设置里`);
      }
      // 条码（含辅助单位条码）不能和别的商品重复
      const mine = [fields.barcode ?? (old && old.barcode), ...(fields.units || (old && old.units) || []).map(u => u.barcode)].filter(Boolean);
      if (new Set(mine).size < mine.length) return err('条码重复：商品条码和各单位条码不能相同');
      const clash = mine.find(c => codeOwner.has(c) && codeOwner.get(c) !== sku);
      if (clash) return err(`条码 ${clash} 已被商品 ${codeOwner.get(clash)} 使用`);
      mine.forEach(c => codeOwner.set(c, sku));
      if (safety !== undefined) fields.safety = safety;
      if (raw.dec !== undefined && raw.dec !== null && String(raw.dec).trim() !== '') {
        const dv = String(raw.dec).trim().toLowerCase();
        if (['true', '是', '1', 'yes', 'y'].includes(dv)) fields.dec = true;
        else if (['false', '否', '0', 'no', 'n'].includes(dv)) fields.dec = false;
      }
      if ((stock !== undefined && !Number.isInteger(stock)) || (safety !== undefined && !Number.isInteger(safety))) fields.dec = true;
      if (weight !== undefined) fields.weight = round3(weight);
      if (raw.defaultBin !== undefined && String(raw.defaultBin).trim()) fields.defaultBin = str(raw.defaultBin, 80);
      if (canP && price !== undefined) fields.price = round4(price);
      try { if (gap) fields.customValues = gap.cleanCustom(ctx, raw, old); } catch (e) { return err(e.message); }
      const p = bySku.get(sku);
      if (p) {
        if (!update) { skipped++; return; }
        Object.assign(p, fields);
        if (canC && cost !== undefined && p.stock === 0) p.cost = cost;  // 有库存时成本由成本口径决定，不覆盖
        put('products', p); updated++;
        return;
      }
      if (!name) return err('新商品必须填写商品名称');
      const np = { id: uid(), sku, name, spec: '', color: '', brand: '', category: '', unit: '个', price: 0, safety: 0, remark: '', ...fields, cost: canC && cost !== undefined ? cost : 0, stock: 0, createdAt: today() };
      put('products', np); bySku.set(sku, np); created++;
      if (stock > 0) moveStock(ctx, np, stock, '期初库存', '', 'Excel 导入', { price: np.cost });
    });
    if (errors.length) fail('导入失败，数据未做任何改动：\n' + errors.slice(0, 20).join('\n') + (errors.length > 20 ? `\n……共 ${errors.length} 处错误` : ''));
    audit(ctx, '导入商品', `新增 ${created}，更新 ${updated}，跳过 ${skipped}`);
    return { created, updated, skipped };
  });
}

/* ================= 电商文件导入：共用预览/销售/库存管线，平台仅适配来源数据 ================= */
const EC_TABLES = {
  ec_shops: 'id platform external_shop_id name customer_id warehouse_id enabled version created_at updated_at',
  ec_sku_mappings: 'id shop_id external_sku_key external_sku_id merchant_sku product_id unit rate version created_at updated_at',
  ec_import_batches: 'id shop_id creator_id file_name file_hash template_version status source_rows preview result created_at committed_at',
  ec_orders: 'id shop_id platform external_shop_id external_order_id source_updated_at source_hash raw_data normalized_data status created_at',
  ec_sales_links: 'id order_id split_key sale_id line_allocations created_at',
};
function ecommerceBackup() {
  return Object.fromEntries(Object.keys(EC_TABLES).map(t => [t, db.prepare(`SELECT * FROM ${t} ORDER BY rowid`).all()]));
}
function restoreEcommerce(data) {
  if (data != null && (typeof data !== 'object' || Array.isArray(data))) fail('电商备份格式不正确');
  // 此函数只由 writeAll 的事务调用；旧备份不含电商数据时同样清空五张表。
  for (const t of Object.keys(EC_TABLES).reverse()) db.exec(`DELETE FROM ${t}`);
  for (const [t, columns] of Object.entries(EC_TABLES)) {
    const rows = data?.[t] ?? [];
    if (!Array.isArray(rows)) fail('电商备份格式不正确：' + t);
    const cols = columns.split(' '), ins = db.prepare(`INSERT INTO ${t} (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`);
    for (const row of rows) {
      if (!row || typeof row !== 'object' || !row.id) fail('电商备份记录不正确：' + t);
      try { ins.run(...cols.map(k => row[k] ?? null)); }
      catch (e) { fail('电商备份记录或唯一约束不正确：' + t); }
    }
  }
  // 不重放预览或库存；恢复时的 SQL 唯一约束也不能绕过。
  for (const s of db.prepare('SELECT * FROM ec_shops').all()) {
    if (!get('customers', s.customer_id) || !get('warehouses', s.warehouse_id)) fail('电商备份店铺关联的客户或仓库不存在');
  }
  for (const t of ['ec_sku_mappings', 'ec_import_batches', 'ec_orders']) {
    if (db.prepare(`SELECT 1 FROM ${t} x LEFT JOIN ec_shops s ON s.id = x.shop_id WHERE s.id IS NULL LIMIT 1`).get()) fail('电商备份店铺关联不完整');
  }
  for (const link of db.prepare('SELECT * FROM ec_sales_links').all()) {
    // 销售单允许按现有流程删除；外部订单与关联是防重复开单的保留记录，不能因此拒绝恢复。
    if (!db.prepare('SELECT 1 FROM ec_orders WHERE id = ?').get(link.order_id)) fail('电商备份销售关联不完整');
  }
}
function ecText(v, label, max = 128, required = false) {
  if (typeof v === 'number' && (!Number.isSafeInteger(v) || String(v).length > 15)) fail(label + '已丢失精度，请将 Excel 列设为文本后重新导出');
  if (v != null && !['string', 'number'].includes(typeof v)) fail(label + '格式不正确');
  const s = String(v ?? '').trim();
  if (s.length > max || (required && !s)) fail(label + (s ? `不能超过 ${max} 字符` : '不能为空'));
  return s;
}
function ecMoney(v, label, required = false) {
  const s = String(v ?? '').trim().replace(/^[¥￥]\s*/, '');
  if (!s && !required) return 0;
  if (!/^(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d{1,2})?$/.test(s)) fail(label + '必须是非负金额，最多两位小数');
  const [whole, dec = ''] = s.replace(/,/g, '').split('.');
  const cents = Number(whole) * 100 + Number(dec.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents) || cents > 1e12) fail(label + '超出范围');
  return cents;
}
function ecReceiver(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('收货信息格式不正确');
  return Object.fromEntries([['name', 100], ['phone', 40], ['province', 40], ['city', 40], ['district', 40], ['address', 200]]
    .map(([k, n]) => [k, ecText(raw[k], '收货信息 ' + k, n)]));
}
const ecHash = v => crypto.createHash('sha256').update(JSON.stringify(v)).digest('base64url');
const ecKey = r => r.externalSkuId ? 'sku:' + r.externalSkuId : r.merchantSku ? 'code:' + r.merchantSku : '';
const ecCheckout = (shop, orderId) => 'ec:' + ecHash([shop.platform, shop.external_shop_id, orderId]);
function ecShop(ctx, id, active = true) {
  const s = db.prepare('SELECT * FROM ec_shops WHERE id = ?').get(ecText(id, '店铺', 64, true)) || fail('店铺不存在', 404);
  const c = get('customers', s.customer_id);
  if (!c || !canSeeCustomer(c, ctx)) fail('没有权限访问店铺客户', 403);
  if (active && !s.enabled) fail('店铺已停用');
  return s;
}
function ecShops(ctx) {
  return db.prepare('SELECT * FROM ec_shops ORDER BY created_at, id').all().filter(s => {
    const c = get('customers', s.customer_id); return c && canSeeCustomer(c, ctx);
  });
}
function ecSaveShop(ctx) {
  const b = ctx.body, old = b.id ? ecShop(ctx, b.id, false) : null;
  const platform = ecText(b.platform ?? old?.platform ?? 'taobao', '平台', 20, true);
  if (platform !== 'crmeb') ecAdapter(platform);
  const externalId = ecText(b.externalShopId ?? old?.external_shop_id, '外部店铺 ID', 128, true);
  if (old && (old.platform !== platform || old.external_shop_id !== externalId)) fail('店铺外部身份不能修改');
  const name = ecText(b.name ?? old?.name, '店铺名称', 100, true);
  if (old && old.platform !== 'crmeb' && b.version !== old.version) fail('店铺已变化，请刷新后再编辑', 409);
  const enabled = b.enabled == null ? old?.enabled ?? 1 : b.enabled === false || b.enabled === 0 ? 0 : 1;
  const wh = (enabled ? activeWh : pickWh)(b.warehouseId ?? old?.warehouse_id), now = new Date().toISOString();
  return tx(() => {
    let customerId;
    if (b.newCustomer != null) {
      if (b.customerId || old || platform === 'crmeb') fail('请选择绑定已有客户或新建客户');
      if (!ctx.perms.has('parties')) fail('请联系有往来单位权限的人员建立客户', 403);
      const customerName = ecText(b.newCustomer.name, '客户名称', 80, true);
      if (list('customers').some(c => canSeeCustomer(c,ctx) && c.name === customerName))
        fail('已有同名客户，请搜索后选择或换一个名称',409);
      customerId = saveEntity({...ctx,body:{name:customerName}}, 'customers', null, true).id;
    } else {
      customerId = ecText(b.customerId ?? old?.customer_id, '默认客户', 64, true);
    }
    const c = get('customers', customerId) || fail('请选择已建档的电商客户');
    if (!canSeeCustomer(c, ctx)) fail('只能选择自己有权限的客户', 403);
    const dup = db.prepare('SELECT id FROM ec_shops WHERE platform = ? AND external_shop_id = ?').get(platform, externalId);
    if (dup && dup.id !== old?.id) fail('此平台店铺已存在', 409);
    const id = old?.id || uid();
    if (old) db.prepare('UPDATE ec_shops SET name=?, customer_id=?, warehouse_id=?, enabled=?, version=version+1, updated_at=? WHERE id=?').run(name, customerId, wh, enabled, now, id);
    else db.prepare('INSERT INTO ec_shops (id,platform,external_shop_id,name,customer_id,warehouse_id,enabled,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)').run(id, platform, externalId, name, customerId, wh, enabled, now, now);
    audit(ctx, '维护电商店铺', name);
    return db.prepare('SELECT * FROM ec_shops WHERE id=?').get(id);
  });
}
function ecMappings(ctx) {
  const shop = ecShop(ctx, ctx.query.get('shopId'), false);
  return db.prepare('SELECT * FROM ec_sku_mappings WHERE shop_id=? ORDER BY external_sku_key').all(shop.id);
}
function ecSaveMapping(ctx) {
  const b = ctx.body, shop = ecShop(ctx, b.shopId);
  const externalSkuId = ecText(b.externalSkuId, '外部 SKU', 128), merchantSku = ecText(b.merchantSku, '商家编码', 128);
  const key = ecKey({ externalSkuId, merchantSku });
  if (!key) fail('外部 SKU 或商家编码至少填一项');
  const p = get('products', ecText(b.productId, 'ERP 商品', 64, true)) || fail('商品不存在');
  if (p.archived) fail('商品已停用，请启用商品或重新维护映射');
  if (p.batch || p.serial) fail('首版暂不支持批次或序列号商品');
  const unit = ecText(b.unit || p.unit, '单位', 20, true), rate = unitQty(p, { qty: 1, unit }).rate || 1;
  return tx(() => {
    const old = db.prepare('SELECT * FROM ec_sku_mappings WHERE shop_id=? AND external_sku_key=?').get(shop.id, key);
    if (shop.platform !== 'crmeb' && ((old && b.version !== old.version) || (!old && b.version != null)))
      fail('映射已变化，请刷新后再编辑',409);
    if (b.rate != null && b.rate !== rate) fail('商品单位换算已变化，请重新维护映射',409);
    const id = old?.id || uid(), now = new Date().toISOString();
    db.prepare(`INSERT INTO ec_sku_mappings (id,shop_id,external_sku_key,external_sku_id,merchant_sku,product_id,unit,rate,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(shop_id,external_sku_key) DO UPDATE SET external_sku_id=excluded.external_sku_id,
      merchant_sku=excluded.merchant_sku,product_id=excluded.product_id,unit=excluded.unit,rate=excluded.rate,version=ec_sku_mappings.version+1,updated_at=excluded.updated_at`)
      .run(id, shop.id, key, externalSkuId, merchantSku, p.id, unit, rate, now, now);
    audit(ctx, '维护电商商品映射', shop.name + ' ' + key);
    return db.prepare('SELECT * FROM ec_sku_mappings WHERE id=?').get(id);
  });
}
// 只接受明细导出；汇总订单缺少稳定明细标识时要求转换统一模板，不猜测商品和数量。
const EC_COLUMNS = {
  orderId: ['外部订单号', '主订单编号', '订单编号', '订单号'], lineId: ['明细标识', '子订单编号', '子订单号', '订单明细编号'],
  externalSkuId: ['外部SKU', '平台SKU', 'SKU ID', 'SKU编号'], merchantSku: ['商家SKU', '商家编码', '商家货号', '外部商家编码'],
  title: ['商品名称', '宝贝标题', '商品标题'], spec: ['规格', '商品属性', '销售属性', 'SKU属性'], qty: ['数量', '购买数量', '商品数量'],
  unit: ['单位', '销售单位'], price: ['单价', '商品单价', '宝贝单价'], lineDiscount: ['行优惠', '明细优惠金额'],
  discount: ['整单优惠', '订单优惠金额'], shippingFee: ['运费', '买家支付运费', '买家应付邮费', '邮费'],
  paidAmount: ['订单实付金额', '买家实际支付金额', '买家实付金额'], status: ['订单状态', '交易状态'], paidAt: ['付款时间', '支付时间'],
  afterSale: ['售后状态', '退款状态'], receiverName: ['收货人', '收货人姓名'], receiverPhone: ['手机号', '收货人手机号', '收货人手机', '联系手机'],
  province: ['省', '省份', '收货省'], city: ['市', '城市', '收货市'], district: ['区', '区县', '收货区'], address: ['详细地址', '收货地址'],
  imageUrl: ['图片链接'], paymentStatus: ['付款状态','支付状态'], currency: ['币种','货币'], externalShopId: ['外部店铺ID','店铺ID'],
  buyerRemark: ['买家备注', '买家留言'], sellerRemark: ['商家备注', '卖家备注', '卖家订单备注'], sourceUpdatedAt: ['源更新时间', '订单更新时间'],
};
const ecHeader = s => String(s).replace(/[\s*＊()（）]/g, '').toLowerCase();
// 新平台尚无经过核实的卖家中心真实明细样表，只接受统一模板及规范字段，不套用淘宝别名或猜导出列。
const EC_UNIFIED_COLUMNS = Object.fromEntries(Object.entries(EC_COLUMNS).map(([k, names]) => [k, [names[0]]]));
const EC_UNIFIED_REQUIRED = ['status', 'paidAt', 'paidAmount', 'receiverName', 'receiverPhone', 'address', 'afterSale'];
const EC_SCHEMA = {
  fields: ['orderId','lineId','status','paidAt','merchantSku','externalSkuId','title','spec','qty','unit','price','lineDiscount',
    'discount','shippingFee','paidAmount','receiverName','receiverPhone','province','city','district','address','buyerRemark','sellerRemark','afterSale'],
  optional: ['paymentStatus','currency','externalShopId','imageUrl'],
  perLine: ['orderId','lineId','qty','price'], perOrder: EC_UNIFIED_REQUIRED, sku: ['merchantSku','externalSkuId'],
  labels: Object.fromEntries(Object.entries(EC_COLUMNS).map(([k,names])=>[k,names[0]]))
};
const EC_ADAPTERS = {
  taobao: { name: '淘宝', columns: EC_COLUMNS, required: EC_UNIFIED_REQUIRED,
    statuses: ['待发货', '已付款待发货', '等待卖家发货', '买家已付款，等待卖家发货', '买家已付款,等待卖家发货', 'WAIT_SELLER_SEND_GOODS'],
    afterSale: ['无', '无售后', '无退款', '未申请退款', '没有申请退款', 'NO_REFUND'] },
  jd: { name: '京东', columns: EC_UNIFIED_COLUMNS, required: EC_UNIFIED_REQUIRED, statuses: ['待发货'], afterSale: ['无售后'] },
  pdd: { name: '拼多多', columns: EC_UNIFIED_COLUMNS, required: EC_UNIFIED_REQUIRED, statuses: ['待发货'], afterSale: ['无售后'] },
  douyin: { name: '抖音小店', columns: EC_UNIFIED_COLUMNS, required: EC_UNIFIED_REQUIRED, statuses: ['待发货'], afterSale: ['无售后'] },
  bigseller: { name: 'BigSeller', columns: EC_UNIFIED_COLUMNS, required: EC_UNIFIED_REQUIRED, statuses: ['待发货'], afterSale: ['无售后'] },
  shopee: { name: 'Shopee', columns: EC_UNIFIED_COLUMNS, required: EC_UNIFIED_REQUIRED, statuses: ['待发货'], afterSale: ['无售后'] },
  lazada: { name: 'Lazada', columns: EC_UNIFIED_COLUMNS, required: EC_UNIFIED_REQUIRED, statuses: ['待发货'], afterSale: ['无售后'] },
  tiktok: { name: 'TikTok', columns: EC_UNIFIED_COLUMNS, required: EC_UNIFIED_REQUIRED, statuses: ['待发货'], afterSale: ['无售后'] },
};
for (const adapter of Object.values(EC_ADAPTERS)) {
  adapter.aliases = new Map(Object.entries(adapter.columns).flatMap(([k, aliases]) => [k, ...aliases].map(a => [ecHeader(a), k])));
}
function ecAdapter(platform) {
  if (!Object.hasOwn(EC_ADAPTERS, platform)) fail('不支持的电商平台');
  return EC_ADAPTERS[platform];
}
// Do not silently drop store, payment or currency checks from mixed-format files.
const EC_GUARDS = new Map([['店铺id','externalShopId'],['支付状态','paymentStatus'],['货币','currency']]);
function ecRow(raw, platform = 'taobao') {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('数据行格式不正确');
  const out = {}, aliases = ecAdapter(platform).aliases;
  for (const [name, value] of Object.entries(raw)) {
    const normalized=ecHeader(name), k=aliases.get(normalized) || EC_GUARDS.get(normalized);
    if (!k || value == null || value === '') continue;
    // SheetJS 的金额单元格是 number；只有身份字段需要拒绝不安全整数，正常的小数金额交给 ecMoney 校验。
    if(k==='imageUrl'){
      out.imageUrl ||= typeof value==='string'?value.trim():String(value);
      continue;
    }
    const monetary = ['price', 'lineDiscount', 'discount', 'shippingFee', 'paidAmount'].includes(k);
    const val = ecText(monetary && typeof value === 'number' ? String(value) : value, name, ['buyerRemark', 'sellerRemark'].includes(k) ? 2000 : 200);
    if (['orderId', 'lineId', 'externalSkuId', 'merchantSku', 'externalShopId'].includes(k) && /^\d+(?:\.\d+)?e[+-]?\d+$/i.test(val)) fail(name + '不能是科学计数法，请用文本订单号/SKU 重新导出');
    if (out[k] != null && out[k] !== val) fail(`列「${name}」与同义列的值不一致`);
    out[k] = val;
  }
  return out;
}
function ecPaidDate(s) {
  if (!/^\d{4}-\d{2}-\d{2}(?:[ T](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})?)?$/.test(s)) fail('付款时间格式应为 YYYY-MM-DD HH:mm:ss');
  const date = s.slice(0, 10), d = new Date(date + 'T00:00:00Z');
  if (!Number.isFinite(+d) || d.toISOString().slice(0, 10) !== date || date > today()) fail('付款日期无效或晚于今天');
  if (s.length > 10 && !Number.isFinite(Date.parse(s.replace(' ', 'T')))) fail('付款时间无效');
  return date;
}
function ecBuildPreview(ctx, shop, rows) {
  if (!Array.isArray(rows) || !rows.length || rows.length > 5000) fail('一次需导入 1 到 5000 行');
  const adapter = ecAdapter(shop.platform);
  activeWh(shop.warehouse_id);
  const currency = FX.sales(fxSettings());
  const groups = new Map(), products = list('products');
  const productsById = new Map(products.map(p => [p.id, p])), productsBySku = new Map();
  for (const p of products) { const ps = productsBySku.get(p.sku) || []; ps.push(p); productsBySku.set(p.sku, ps); }
  const salesByCheckout = new Map(list('sales').filter(s => s.checkoutId).map(s => [s.checkoutId, s]));
  const maps = new Map(db.prepare('SELECT * FROM ec_sku_mappings WHERE shop_id=?').all(shop.id).map(m => [m.external_sku_key, m]));
  const pairedCodes = new Map();
  for(const m of maps.values())if(m.external_sku_id && m.merchant_sku){
    const bucket = pairedCodes.get(m.merchant_sku) || [];
    bucket.push(m); pairedCodes.set(m.merchant_sku,bucket);
  }
  const lineFields = new Set(['imageUrl', 'lineId', 'externalSkuId', 'merchantSku', 'title', 'spec', 'qty', 'unit', 'price', 'lineDiscount']);
  rows.forEach((raw, idx) => {
    const rowNo = Number.isInteger(raw?._row) ? raw._row : idx + 2;
    let r, id;
    try { r = ecRow(raw, shop.platform); id = ecText(r.orderId, '外部订单号', 128, true); }
    catch (e) { groups.set(Symbol('invalid'), { orderId: '', headers: {}, lines: new Map(), errors: [`第 ${rowNo} 行：${e.message}`], rowNos: [rowNo] }); return; }
    const g = groups.get(id) || { orderId: id, headers: {}, images: new Map(), lines: new Map(), errors: [], rowNos: [] };
    groups.set(id, g); g.rowNos.push(rowNo);
    try {
      for (const [k, v] of Object.entries(r)) {
        if (k === 'orderId' || lineFields.has(k) || !v) continue;
        let val = v;
        if (['discount', 'shippingFee', 'paidAmount'].includes(k)) val = ecMoney(v, k, true);
        if (k === 'paidAt' || k === 'sourceUpdatedAt') val = v.replace(/\//g, '-');
        if (g.headers[k] != null && g.headers[k] !== val) fail(`同一订单的「${k}」不一致`);
        g.headers[k] = val;
      }
      if (/^(?:[-—]+|null|n\/a)$/i.test(id)) fail('请提供稳定的外部订单号');
      if (r.externalShopId && r.externalShopId !== shop.external_shop_id) fail('文件店铺与所选店铺不一致，请重新选店');
      if (r.currency && r.currency.toUpperCase() !== currency) fail('文件币种与销售币种不一致，请核对原文件');
      if (r.paymentStatus && !['已付款','已支付','PAID'].includes(r.paymentStatus.toUpperCase())) fail('请核对付款状态，仅支持已付款订单');
      if (currency !== 'CNY' && ['price','paidAmount','discount','shippingFee','lineDiscount'].some(k => /^[¥￥]/.test(r[k] || ''))) fail('文件币种与销售币种不一致，请核对原文件');
      if ([r.receiverName,r.receiverPhone,r.address].some(v=>/[*＊•]{2,}/.test(v||''))) fail('收货资料已脱敏，请补充合法可用的收货资料');
      const lineId = ecText(r.lineId, '明细标识', 128, true), qty = Number(r.qty);
      if (!Number.isSafeInteger(qty) || qty <= 0 || qty > 1e6) fail('数量必须是 1 到 1000000 的整数');
      if (/^(?:[-—]+|null|n\/a)$/i.test(lineId)) fail('请提供稳定的明细标识');
      const externalSkuId = ecText(r.externalSkuId, '外部 SKU', 128), merchantSku = ecText(r.merchantSku, '商家编码', 128);
      if (!externalSkuId && !merchantSku) fail('外部 SKU 或商家编码至少填一项');
      if ([externalSkuId, merchantSku].some(v=>/^(?:[-—]+|null|n\/a)$/i.test(v))) fail('请核对原文件 SKU');
      const priceCents = ecMoney(r.price, '单价', true), lineDiscountCents = ecMoney(r.lineDiscount, '行优惠');
      if (!Number.isSafeInteger(qty * priceCents) || qty * priceCents > 1e12 || lineDiscountCents > qty * priceCents) fail('明细金额超出范围或优惠超过商品金额');
      const line = { lineId, externalSkuId, merchantSku, title: r.title || '', spec: r.spec || '', qty, unit: r.unit || '', priceCents, lineDiscountCents };
      if (g.lines.has(lineId) && ecHash(g.lines.get(lineId)) !== ecHash(line)) fail('重复明细标识的内容冲突：' + lineId);
      // Expiring URLs must not affect the order hash or duplicate line checks.
      if(r.imageUrl&&!g.images.has(lineId))g.images.set(lineId,{imageUrl:r.imageUrl,imageRow:rowNo,imageIndex:idx});
      g.lines.set(lineId, line); // 完全相同的重复行只计一次。
    } catch (e) { g.errors.push(`第 ${rowNo} 行：${e.message}`); }
  });
  const orders = [];
  for (const g of groups.values()) {
    const h = g.headers, errors = [...g.errors], warnings = [], sourceLines = [...g.lines.values()].sort((a, b) => a.lineId.localeCompare(b.lineId));
    let normalized, sourceHash = '', resolved = [], totalCents = 0;
    try {
      for (const k of adapter.required) if (h[k] == null || h[k] === '') fail('统一模板必填字段缺失：' + adapter.columns[k][0]);
      if (!adapter.statuses.includes(h.status)) fail('首版只导入已付款、未发货订单，请核对订单状态' + (shop.platform === 'taobao' ? '' : '；请整理为统一模板，订单状态填「待发货」'));
      if (!adapter.afterSale.includes(h.afterSale)) fail('首版不处理售后/退款中的订单');
      const date = ecPaidDate(h.paidAt || '');
      const receiver = ecReceiver({ name: h.receiverName, phone: h.receiverPhone, province: h.province, city: h.city, district: h.district, address: h.address });
      if (!receiver.name || !receiver.phone || !receiver.address) fail('收货人、手机号、收货地址不能为空');
      const fullAddress = [receiver.province, receiver.city, receiver.district, receiver.address].filter(Boolean).join(' ');
      if (fullAddress.length > 200) fail('完整收货地址超过销售单的 200 字符限制');
      if (!sourceLines.length) fail('订单没有有效明细');
      const discountCents = h.discount ?? 0, shippingFeeCents = h.shippingFee ?? 0;
      const itemsCents = sourceLines.reduce((n, l) => n + l.qty * l.priceCents - l.lineDiscountCents, 0);
      if (!Number.isSafeInteger(itemsCents) || itemsCents > 1e12 || discountCents > itemsCents) fail('整单金额超出范围或优惠超过商品金额');
      totalCents = itemsCents - discountCents + shippingFeeCents;
      if (h.paidAmount == null || h.paidAmount !== totalCents) fail(`订单实付金额与明细/优惠/运费不符：应为 ${(totalCents / 100).toFixed(2)} ${currency}；请检查明细是否完整`);
      normalized = { orderId: g.orderId, status: 'WAIT_SELLER_SEND_GOODS', paidAt: h.paidAt, date, receiver, fullAddress,
        buyerRemark: h.buyerRemark || '', sellerRemark: h.sellerRemark || '', sourceUpdatedAt: h.sourceUpdatedAt || '',
        items: sourceLines, itemsCents, discountCents, shippingFeeCents, totalCents };
      sourceHash = ecHash(normalized);
    } catch (e) { errors.push(e.message); }
    let missing = false;
    for (const l of sourceLines) {
      const key = ecKey(l), m = maps.get(key);
      const code = l.merchantSku && maps.get('code:' + l.merchantSku);
      const paired = pairedCodes.get(l.merchantSku);
      const line = { ...l, ...g.images?.get(l.lineId), mappingKey: key, productId: '', productName: '', mappedUnit: '', rate: 1 };
      const candidates = m ? [productsById.get(m.product_id)].filter(Boolean) : (l.merchantSku && productsBySku.get(l.merchantSku)) || [];
      if (!m && !code && paired?.length) {
        missing = true;
        line.error = '该商家编码已关联外部 SKU，请确认映射';
        if(paired.length===1){
          line.suggestedProductId=paired[0].product_id;
          line.suggestedUnit=paired[0].unit;
        }
      } else if (m && l.merchantSku && m.merchant_sku && m.merchant_sku !== l.merchantSku) {
        line.error = '商家编码与已保存的外部 SKU 不一致，请核对映射';
        errors.push(l.lineId + ' ' + line.error);
      } else if (l.externalSkuId && code && !m) {
        missing = true;
        line.error = '已有商家编码映射，请确认外部 SKU 对应商品和单位';
        line.suggestedProductId = code.product_id;
        line.suggestedUnit = code.unit;
      } else if (m && code && (m.product_id !== code.product_id || m.unit !== code.unit || m.rate !== code.rate)) {
        line.error = '外部 SKU 和商家编码映射冲突，请核对两条映射';
        errors.push(l.lineId + ' ' + line.error);
      } else if (candidates.length !== 1) {
        missing = true;
        line.error = candidates.length ? '商品编码不唯一，请维护映射' : '待匹配 ERP 商品';
      } else {
        const p = candidates[0], unit = m?.unit || l.unit || p.unit;
        try {
          if(p.archived)fail('商品已停用，请启用商品或重新维护映射');
          if (p.serial || p.batch) fail('首版暂不支持批次或序列号商品');
          if (m && l.unit && l.unit !== m.unit) fail('文件单位与已维护映射不一致');
          const u = unitQty(p, { qty: l.qty, unit }), rate = u.rate || 1;
          if (m && m.rate !== rate) fail('商品单位换算已变化，请重新维护映射');
          if (Math.abs(u.qty / rate - l.qty) > 1e-8) fail('单位换算精度不足，请使用基本单位');
          Object.assign(line, { productId: p.id, productName: p.name, mappedUnit: unit, rate, mappingVersion: m?.version || 0, codeVersion: code?.version || 0 });
        } catch (e) { errors.push(`${l.lineId}：${e.message}`); line.error = e.message; }
      }
      resolved.push(line);
    }
    let status = errors.length ? 'conflict' : missing ? 'unmatched' : 'ready', saleId = '', saleNo = '';
    const existing = db.prepare('SELECT * FROM ec_orders WHERE platform=? AND external_shop_id=? AND external_order_id=?').get(shop.platform, shop.external_shop_id, g.orderId);
    const oldSale = existing ? null : salesByCheckout.get(ecCheckout(shop, g.orderId));
    if (existing || oldSale) {
      const link = existing && db.prepare('SELECT * FROM ec_sales_links WHERE order_id=? AND split_key=?').get(existing.id, 'main');
      const sale = oldSale || link && get('sales', link.sale_id);
      saleId = sale?.id || link?.sale_id || ''; saleNo = sale?.no || '';
      if (!errors.length && sourceHash === (existing?.source_hash || oldSale?.ecommerceSourceHash)) status = 'existing';
      else { status = 'conflict'; errors.push('此外部订单已处理，内容发生变化，不能覆盖原销售单'); }
      if (!sale || sale.status === '已作废') warnings.push('关联销售单已删除或作废，外部身份仍保留，不会重新开单');
    }
    // 同商品多行先汇总库存预警，但不把缺货当作接单失败。
    const needs = new Map();
    for (const l of resolved.filter(l => l.productId)) needs.set(l.productId, (needs.get(l.productId) || 0) + l.qty * l.rate);
    for (const [pid, qty] of needs) { const p = productsById.get(pid); if (whQty(p, shop.warehouse_id) < qty) warnings.push(`${p.name}：默认仓库库存不足，发货时需补货或选择其他仓库`); }
    const resolutionHash = ecHash({ shopVersion: shop.version, customer: shop.customer_id, wh: shop.warehouse_id, sourceHash,
      items: resolved.map(l => [l.lineId, l.productId, l.mappedUnit, l.rate, l.mappingVersion, l.codeVersion]) });
    orders.push({ orderId: g.orderId, currencyMissing: !h.currency, status, rowNos: g.rowNos, errors, warnings, lines: resolved, totalCents, sourceHash, resolutionHash, normalized, saleId, saleNo });
  }
  const counts = Object.fromEntries(['ready', 'existing', 'unmatched', 'conflict'].map(s => [s, orders.filter(o => o.status === s).length]));
  return { shopId: shop.id, platform: shop.platform, currency, approval: !!needOrderApprove('sales'), confirmCurrency: orders.some(o=>o.status==='ready'&&o.currencyMissing), templateVersion: shop.platform + '-v2', orders, counts, canCommit: !counts.unmatched && !counts.conflict };
}
function ecPreview(ctx) {
  const shop = ecShop(ctx, ctx.body.shopId), rows = ctx.body.rows;
  if (ctx.body.platform != null && ctx.body.platform !== shop.platform) fail('所选平台与店铺不一致，请重新选择文件并预览');
  if (shop.platform === 'crmeb') fail('CRMEB 请使用开放 API');
  if (ctx.body.shopVersion != null && ctx.body.shopVersion !== shop.version) fail('店铺已变化，请刷新后再编辑',409);
  const preview = ecBuildPreview(ctx, shop, rows), id = uid(), now = new Date().toISOString();
  db.prepare(`INSERT INTO ec_import_batches (id,shop_id,creator_id,file_name,file_hash,template_version,status,source_rows,preview,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(id, shop.id, ctx.user.id, ecText(ctx.body.fileName, '文件名', 200), ecHash(rows), preview.templateVersion, 'preview', JSON.stringify(rows), JSON.stringify(preview), now);
  audit(ctx, '预览电商订单', `${shop.name} ${rows.length} 行`);
  return { id, status: 'preview', ...preview };
}
function ecBatch(ctx) {
  const b = db.prepare('SELECT * FROM ec_import_batches WHERE id=?').get(ecText(ctx.params.id, '批次', 64, true)) || fail('导入批次不存在', 404);
  if (b.creator_id !== ctx.user.id && ctx.user.role !== 'admin') fail('只能访问自己的导入批次', 403);
  ecShop(ctx, b.shop_id, false);
  return b;
}
// Pin the checked public IPv4 address at connection time, including each redirect.
const ecImageTasks=new Map(), ecImageBlocked=new net.BlockList();
for(const [ip,bits] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],
  ['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.88.99.0',24],
  ['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',3]])
  ecImageBlocked.addSubnet(ip,bits);
function ecImageLookup(host,options,cb){
  require('node:dns').lookup(host,{family:4,all:true},(error,records)=>{
    if(error||!records?.length)return cb(new Error('dns'));
    let local;
    try{local=new Set(Object.values(os.networkInterfaces()).flat().map(i=>i.address));}
    catch{return cb(new Error('network'));}
    if(records.some(r=>!net.isIPv4(r.address)||ecImageBlocked.check(r.address)||local.has(r.address)))
      return cb(new Error('blocked'));
    if(options.all)return cb(null,records);
    cb(null,records[0].address,4);
  });
}
function ecImageUrl(raw){
  if(raw.length>4096||!/^(https?):\/\/[^\s\\]+$/i.test(raw))return null;
  let u;
  try{u=new URL(raw);}catch{return null;}
  if(!['https:','http:'].includes(u.protocol)||u.username||u.password||u.port||
    net.isIP(u.hostname)||!u.hostname.includes('.')||/(^|\.)(localhost|local|internal)\.?$/i.test(u.hostname))return null;
  return u;
}
async function ecDownloadImage(url){
  const signal=AbortSignal.timeout(7000);
  for(let hop=0;hop<=2;hop++){
    const transport=url.protocol==='https:'?require('node:https'):http;
    const res=await new Promise((resolve,reject)=>{
      const request=transport.get(url,{agent:false,lookup:ecImageLookup,family:4,signal,headers:{Accept:IMG_TYPES.join(', ')}},resolve);
      request.on('error',reject);
    });
    try{
      if([301,302,303,307,308].includes(res.statusCode)&&res.headers.location){
        const next=ecImageUrl(new URL(res.headers.location,url).href);
        if(!next||(url.protocol==='https:'&&next.protocol!=='https:'))return {error:'图片重定向地址不安全'};
        url=next;
        continue;
      }
      if(res.statusCode!==200)return {error:'图片下载失败，HTTP '+res.statusCode};
      if(Number(res.headers['content-length'])>IMG_MAX)return {error:'图片超过 800 KB'};
      const chunks=[];
      let size=0;
      for await(const chunk of res){
        size+=chunk.length;
        if(size>IMG_MAX)return {error:'图片超过 800 KB'};
        chunks.push(chunk);
      }
      const buf=Buffer.concat(chunks),mime=imgMime(buf);
      if(!mime)return {error:'只支持 JPG、PNG、WebP 图片'};
      return {buf,mime};
    }finally{res.destroy();}
  }
  return {error:'图片重定向次数过多'};
}
function ecImageResult(result){
  const active=ecImageTasks.get(result.id);
  if(active)return active;
  for(const item of result.images||[])if(item.status==='pending'){
    item.status='failed';item.reason='图片处理已中断，请重新导入';
  }
  return result;
}
function ecImageJobs(ctx,current,old){
  const jobs=new Map(),before=new Map(old.orders.map(o=>[o.orderId,o]));
  const sources=current.orders.flatMap(order=>order.lines.filter(l=>l.imageUrl).map(l=>({order,l})));
  for(const {order,l} of sources.sort((a,b)=>a.l.imageIndex-b.l.imageIndex)){
    const id=l.productId,key=id||JSON.stringify([order.orderId,l.lineId]);
    if(jobs.has(key))continue;
    const sale=order.status==='existing'&&get('sales',order.saleId);
    const p=id&&get('products',id),url=ecImageUrl(l.imageUrl);
    const report={row:l.imageRow,sku:l.merchantSku||l.externalSkuId,productId:id,productName:l.productName,
      url:l.imageUrl,status:'pending',reason:''};
    const skip=reason=>Object.assign(report,{status:'skipped',reason});
    if(DEMO||!ctx.perms.has('prod.edit'))skip(DEMO?'演示模式不支持上传':'需要商品编辑权限');
    else if(!p||before.get(order.orderId)?.resolutionHash!==order.resolutionHash||
      (order.status==='existing'&&(!sale||sale.status==='已作废'||!sale.items?.some(i=>i.externalLineId===l.lineId&&i.productId===id))))
      skip('原销售单或商品映射已变化，请核对');
    else if(ctx.body.updateImages!==true&&(p.img||db.prepare('SELECT 1 FROM images WHERE id=?').get(id)))skip('已有图片，未勾选更新');
    else if(!url)Object.assign(report,{status:'failed',reason:'图片链接无效或不安全'});
    jobs.set(key,{url,version:p?.img,report});
  }
  return [...jobs.values()];
}
async function ecRunImages(ctx,result,jobs){
  const pending=jobs.filter(j=>j.report.status==='pending');
  let cursor=0;
  const worker=async()=>{
    while(cursor<pending.length){
      const {report,url,version}=pending[cursor++];
      let file;
      try{file=await ecDownloadImage(url);}
      catch{file={error:'图片下载失败，请核对公网地址、有效期和网络'};}
      try{
        tx(()=>{
          const p=get('products',report.productId),user=S.userById.get(ctx.user.id);
          if(!p||p.archived||p.img!==version||!user||!effectivePerms(user).has('prod.edit')||
            !db.prepare("SELECT 1 FROM ec_import_batches WHERE id=? AND status='committed'").get(result.id)){
            Object.assign(report,{status:'skipped',reason:'商品、图片或权限已变化，请重新核对'});
            return;
          }
          if(file.error){
            // Keep signed URLs out of the shared product catalog.
            p.imgSourceBatch=result.id;
            put('products',p);
            Object.assign(report,{status:'failed',reason:file.error});
          }else{
            writeProductImage(ctx,p,file.mime,file.buf);
            report.status='saved';
          }
        });
      }catch{Object.assign(report,{status:'failed',reason:'图片保存失败，请检查存储空间'});}
    }
  };
  await Promise.all(Array.from({length:Math.min(4,pending.length)},worker));
  try{
    db.prepare("UPDATE ec_import_batches SET result=? WHERE id=? AND status='committed'").run(JSON.stringify(result),result.id);
  }catch{log('图片导入结果写入失败',result.id);}
}
function ecBatchView(ctx) {
  const b = ecBatch(ctx);
  const result=b.result?ecImageResult(JSON.parse(b.result)):null;
  if(ctx.query.get('resultOnly')==='1')return {result};
  return { id: b.id, status: b.status, fileName: b.file_name, createdAt: b.created_at, ...JSON.parse(b.preview), result };
}
async function ecCommit(ctx) {
  let jobs;
  const result=tx(() => {
    const b = ecBatch(ctx);
    if (b.status === 'committed') return JSON.parse(b.result);
    const shop = ecShop(ctx, b.shop_id), old = JSON.parse(b.preview);
    if (!old.canCommit) fail('预览有待匹配或冲突订单，请处理后重新预览；整批未生成销售单');
    const rows = JSON.parse(b.source_rows), current = ecBuildPreview(ctx, shop, rows);
    if (old.currency !== current.currency || old.approval !== current.approval) fail('销售币种或导入规则已变更，请重新预览',409);
    if (current.confirmCurrency && ctx.body?.confirmedCurrency !== current.currency)
      fail('请核实原文件金额并确认销售币种');
    if (!current.canCommit) fail('订单或映射校验失败，请重新预览；整批未生成销售单');
    for (const o of current.orders.filter(o => o.status === 'ready')) {
      const before = old.orders.find(x => x.orderId === o.orderId);
      if (before?.status !== 'ready' || before.resolutionHash !== o.resolutionHash) fail('店铺或商品映射已变化，请重新预览；整批未生成销售单');
    }
    let created = 0, skipped = 0;
    const rawGroups = new Map();
    for (const raw of rows) { const id = ecRow(raw, shop.platform).orderId, group = rawGroups.get(id) || []; group.push(raw); rawGroups.set(id, group); }
    const resultOrders = [];
    for (const o of current.orders) {
      if (o.status === 'existing') { skipped++; resultOrders.push({ orderId: o.orderId, saleId: o.saleId, saleNo: o.saleNo, existing: true }); continue; }
      const n = o.normalized;
      const sale = saveOrder({ ...ctx, body: { partyId: shop.customer_id, date: n.date, address: n.fullAddress, receiver: n.receiver,
        shippingFee: n.shippingFeeCents / 100, discount: n.discountCents / 100, checkoutId: ecCheckout(shop, o.orderId),
        remark: [ecAdapter(shop.platform).name + ' ' + shop.name + ' / ' + o.orderId, n.buyerRemark && '买家：' + n.buyerRemark, n.sellerRemark && '商家：' + n.sellerRemark].filter(Boolean).join('\n'),
        items: o.lines.map(l => ({ productId: l.productId, qty: l.qty, unit: l.mappedUnit, price: l.priceCents / 100, lineDiscount: l.lineDiscountCents / 100 })) } }, 'sales', null, true);
      const fullSale = get('sales', sale.id);
      if (Math.round(orderTotal(fullSale) * 100) !== n.totalCents) fail('销售单金额与导入金额不一致，整批已回滚');
      const id = uid(), now = new Date().toISOString();
      fullSale.wh = shop.warehouse_id; fullSale.ecommerceOrderId = id; fullSale.ecommerceSourceHash = o.sourceHash;
      fullSale.ecommerceSource = { platform: shop.platform, shopId: shop.id, externalShopId: shop.external_shop_id, orderId: o.orderId, paidAt: n.paidAt };
      fullSale.items.forEach((l, i) => { l.externalLineId = o.lines[i].lineId; });
      put('sales', fullSale);
      db.prepare(`INSERT INTO ec_orders (id,shop_id,platform,external_shop_id,external_order_id,source_updated_at,source_hash,raw_data,normalized_data,status,created_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(id, shop.id, shop.platform, shop.external_shop_id, o.orderId, n.sourceUpdatedAt, o.sourceHash,
          JSON.stringify(rawGroups.get(o.orderId)), JSON.stringify(n), 'imported', now);
      db.prepare('INSERT INTO ec_sales_links (id,order_id,split_key,sale_id,line_allocations,created_at) VALUES (?,?,?,?,?,?)')
        .run(uid(), id, 'main', sale.id, JSON.stringify(o.lines.map((l, i) => ({ externalLineId: l.lineId, saleLine: i, qty: l.qty, baseQty: fullSale.items[i].qty }))), now);
      created++; resultOrders.push({ orderId: o.orderId, saleId: sale.id, saleNo: sale.no, existing: false });
    }
    const result = { id: b.id, status: 'committed', created, skipped, orders: resultOrders };
    jobs=ecImageJobs(ctx,current,old);
    if(jobs.length)result.images=jobs.map(j=>j.report);
    db.prepare('UPDATE ec_import_batches SET status=?,result=?,committed_at=? WHERE id=?').run('committed', JSON.stringify(result), new Date().toISOString(), b.id);
    audit(ctx, '导入电商订单', `${shop.name} 新增 ${created}，已存在 ${skipped}`);
    return result;
  });
  if(!jobs||!jobs.some(j=>j.report.status==='pending'))return ecImageResult(result);
  const task=ecRunImages(ctx,result,jobs);
  ecImageTasks.set(result.id,result);
  const done=task.finally(()=>ecImageTasks.delete(result.id));
  // Return short batches directly. The UI polls for long imports.
  let timer;
  try{await Promise.race([done,new Promise(resolve=>{timer=setTimeout(resolve,4000);})]);}
  finally{clearTimeout(timer);}
  return result;
}
function ecOrders(ctx) {
  const shop = ecShop(ctx, ctx.query.get('shopId'), false);
  const page = Number(ctx.query.get('page') || 1), limit = 100;
  if (!Number.isSafeInteger(page) || page < 1 || page > 1e7) fail('页码不正确');
  return { total: db.prepare('SELECT COUNT(*) n FROM ec_orders WHERE shop_id=?').get(shop.id).n, page,
    orders: db.prepare(`SELECT o.id,o.external_order_id,o.status,o.created_at,l.sale_id FROM ec_orders o LEFT JOIN ec_sales_links l ON l.order_id=o.id AND l.split_key='main'
      WHERE o.shop_id=? ORDER BY o.created_at DESC,o.id DESC LIMIT ? OFFSET ?`).all(shop.id, limit, (page - 1) * limit).map(o => {
        const sale = get('sales', o.sale_id); return { ...o, saleNo: sale?.no || '', saleStatus: sale?.status || '已删除' };
      }) };
}

// 按权限裁剪下发给前端的数据
function visibleData(ctx) {
  const P = ctx.perms, any = (...k) => k.some(x => P.has(x));
  const want = {
    productFields: true, returnReasons: true,
    products: any('inv.in','inv.out','inv.check','inv.checkpost','purchase.request', 'production.create', 'inv.view', 'prod.view', 'sales', 'purchase', 'grain.view','grain.create','farm.edit', 'dashboard', 'reports'),
    stockLogs: any('inv.view', 'dashboard'), stockDocs: any('inv.view', 'inv.in', 'inv.out'), checkDocs: any('inv.view','inv.check','inv.checkpost'),
    sales: any('sales', 'sales.approve', 'dashboard', 'reports', 'parties'), purchases: any('purchase', 'purchase.approve', 'dashboard', 'reports', 'parties'),
    purchaseBatches: any('purchase', 'purchase.approve', 'reports'),
    salesReturns: any('sales', 'dashboard', 'reports', 'parties'), purchaseReturns: any('purchase', 'dashboard', 'reports', 'parties'),
    customers: any('sales', 'parties', 'dashboard', 'reports','grain.view','grain.contract'), suppliers: any('purchase', 'parties','grain.view','grain.contract'),
    finance: any('finance', 'sales', 'purchase', 'reports', 'grain.view','grain.pay'), partyPayments: any('finance', 'parties', 'sales', 'purchase'), projects: P.has('inv.view') || any('sales', 'purchase', 'production.view', 'project.view'), employees: P.has('hr'),
    warehouses: true, warehouseBins: true, transferDocs: P.has('inv.view'), batches: any('inv.view', 'inv.in', 'inv.out', 'prod.view'), serials: any('inv.view', 'inv.in', 'inv.out'),
    carriers: any('ship.view', 'ship.edit', 'ship.rate'), shipments: any('ship.view', 'ship.edit'), shipBills: P.has('ship.view'), shipLabels: false,
    accounts: any('finance', 'sales', 'purchase', 'ship.bill', 'expense', 'grain.pay'), acctTransfers: P.has('finance'), expenses: enabledModules().includes('finance'),
    advances: enabledModules().includes('finance'),
    deliveries: any('ship.view', 'ship.edit', 'sales'),
    invoices: P.has('finance'),
    grainDocs: any('grain.view','grain.approve', 'finance', 'reports'),
    grainVehicles: any('grain.view', 'grain.create', 'grain.pay', 'finance'),
    grainTransports: any('grain.view', 'grain.create', 'grain.approve', 'grain.pay', 'finance'),
    grainReturns: any('grain.view', 'grain.create', 'grain.approve', 'finance'),
    grainConfirmations: any('grain.view', 'grain.create', 'grain.approve', 'grain.pay', 'finance'),
    dryingSettlements: any('grain.view', 'grain.approve', 'grain.pay', 'finance'),
    grainSettlements: any('grain.view', 'grain.approve', 'grain.pay', 'finance'),
    contracts: any('sales', 'purchase', 'grain.contract', 'finance'),
    contractTpls: any('sales', 'purchase', 'grain.contract', 'finance'),
    attendance: any('hr', 'finance'),
    leaves: true,
    payrolls: any('hr', 'finance'),
    fixedAssets: P.has('finance'),
    engJobs: any('sales', 'inv.out', 'finance'),
    repairOrders: any('sales', 'inv.out', 'finance'),
    fieldPlots: any('field.view','field.edit'),
    farmLogs: any('farm.view','farm.edit','farm.approve'),
    glVouchers:any('gl.view','finance'),
    productionOrders: P.has('production.view'),
    outsourceOrders: P.has('production.view'),
    schedules: true,
    todos: true
  };
  const byDate = (a, b) => ((b.date || '') + (b.time || '')).localeCompare((a.date || '') + (a.time || ''));
  const data = {};
  COLS.forEach(c => { data[c] = want[c] ? list(c) : []; if (DATED.includes(c)) data[c].sort(byDate); });
  data.schedules = data.schedules.filter(x => x.scope === 'team' || x.creatorId === ctx.user.id);
  data.todos = data.todos.filter(x => x.scope === 'team' || x.creatorId === ctx.user.id);
  const storeScope = userStoreScope(ctx);
  if (storeScope) {
    data.todos = data.todos.filter(t => {
      if (t.storeId) return storeScope.has(t.storeId);
      if (typeof t.ref === 'string' && t.ref.startsWith('arrival:')) {
        const sid = t.ref.split(':')[1];
        const s = sid ? get('sales', sid) : null;
        return s ? storeScope.has(s.storeId || s.wh) : false;
      }
      return true;
    });
    data.warehouses = data.warehouses.filter(w => storeScope.has(w.id));
    data.warehouseBins = data.warehouseBins.filter(b => storeScope.has(b.whId));
    for (const col of ['sales', 'salesReturns', 'purchases', 'purchaseReturns']) {
      data[col] = data[col].filter(o => storeScope.has(o.storeId || o.wh));
    }
    for (const col of ['stockDocs', 'checkDocs', 'stockLogs']) {
      data[col] = data[col].filter(o => storeScope.has(o.storeId || o.wh));
    }
    data.transferDocs = data.transferDocs.filter(o => storeScope.has(o.from) || storeScope.has(o.to));
    data.repairOrders = data.repairOrders.filter(o => storeScope.has(o.storeId || o.wh || DEFAULT_WH));
    data.finance = data.finance.filter(f => (f.storeId && storeScope.has(f.storeId)) || (!f.storeId && f.operator === ctx.user.name));
    data.shipments = data.shipments.filter(s => { const sid = shipmentStoreId(s); return sid ? storeScope.has(sid) : s.creatorId === ctx.user.id; });
    data.partyPayments = data.partyPayments.filter(pp => {
      if (pp.storeId) return storeScope.has(pp.storeId);
      const allocs = ppAllocs(pp);
      if (allocs.length) {
        const col = pp.partyType === 'supplier' ? 'purchases' : 'sales';
        return allocs.every(a => { const o = get(col, a.orderId); return o && storeScope.has(o.storeId || o.wh); });
      }
      return pp.creator === ctx.user.name;
    });
    data.invoices = data.invoices.filter(inv => {
      if (inv.orderId && inv.orderKind && ORD[inv.orderKind]) {
        const o = get(ORD[inv.orderKind].col, inv.orderId);
        if (o) return storeScope.has(o.storeId || o.wh);
      }
      if (inv.storeId) return storeScope.has(inv.storeId);
      return inv.creatorId === ctx.user.id || inv.creator === ctx.user.name;
    });
    data.products = data.products.map(p => {
      const whMap = {};
      const whBinsMap = {};
      let scopedStock = 0;
      for (const wid of storeScope) {
        const q = whQty(p, wid);
        if (q) whMap[wid] = q;
        scopedStock = round4(scopedStock + q);
        if (p.whBins && typeof p.whBins === 'object' && p.whBins[wid]) whBinsMap[wid] = p.whBins[wid];
      }
      const allowedBins = Object.values(whBinsMap);
      const scopedDefBin = storeScope.has(DEFAULT_WH) ? (p.defaultBin || '') : (allowedBins[0] || '');
      return { ...p, wh: whMap, stock: scopedStock, whBins: whBinsMap, defaultBin: scopedDefBin };
    });
  }
  for(const col of ['sales','purchases','salesReturns','purchaseReturns','stockDocs','stockLogs','contracts'])data[col]=data[col].filter(o=>pmBusinessVisible(ctx,o));
  data.repairTechnicians=any('sales','inv.out','finance')?list('employees').map(({id,name,no,status})=>({id,name,no,status})):[];
  data.leaves = data.leaves.filter(l=>P.has('hr') || l.creatorId===ctx.user.id);
  data.projects = data.projects.filter(p => !p.pmVersion || pmCanSee(ctx, p)).map(p => pmMaskProject(ctx, p));
  data.outsourceOrders=data.outsourceOrders.filter(o=>productionOwn(ctx,o)).map(o=>maskOutsource(ctx,o));
  data.productionOrders = data.productionOrders.filter(o => productionOwn(ctx, o)).map(o => maskProduction(ctx, o));
  if (!want.purchases && ctx.user) {
    const me = ctx.user.username;
    const assigned = list('purchases').filter(o => (o.cc || []).includes(me) || ((o.approval && o.approval.steps) || []).some(s => (s.approvers || []).includes(me)));
    if (assigned.length) { assigned.sort(byDate); data.purchases = assigned; }
  }
  if (!P.has('hr')) data.payrolls = data.payrolls.map(p => visiblePayroll(ctx, p));
  if (data.employees.length) {
    const activeUsers = db.prepare('SELECT id, username, name FROM users WHERE disabled = 0').all();
    const uById = new Map(activeUsers.map(u => [u.id, u]));
    // Safe default (#66): never auto-link unbound employees by matching name alone; only sync explicitly bound userId
    data.employees = data.employees.map(e => {
      const u = e.userId ? uById.get(e.userId) : null;
      return u ? { ...e, userId: u.id, name: u.name, username: u.username } : e;
    });
  }
  if (!seesCost(P)) {
    data.products = data.products.map(({ cost, ...p }) => p.bom ? { ...p, bom: p.bom.map(({ price, ...l }) => l) } : p);
    data.sales = data.sales.map(o => ({ ...o, items: (o.items || []).map(({ cost, ...i }) => i) }));
    data.salesReturns = data.salesReturns.map(o => ({ ...o, items: (o.items || []).map(({ cost, ...i }) => i) }));
    data.stockDocs = data.stockDocs.map(o => maskStockDoc(ctx, o));
    data.transferDocs = data.transferDocs.map(o => ({ ...o, items: o.items.map(({ cost, ...i }) => i) }));
    data.stockLogs = data.stockLogs.map(({ cost, costAfter, costCents, ...l }) => l);
    data.checkDocs = data.checkDocs.map(o => ({ ...o, lines: o.lines.map(({ cost, ...l }) => l) }));
    data.engJobs = data.engJobs.map(o => ({ ...o, items: (o.items || []).map(({ cost, ...i }) => i) }));
    data.repairOrders = data.repairOrders.map(o => ({ ...o, parts: (o.parts || []).map(({ cost, ...i }) => i) }));
    data.grainDocs = data.grainDocs.map(({ unitCost, ...g }) => g);
  }
  if (!seesSalePrice(P)) {
    data.products = data.products.map(({ price, ...p }) => p);
    for (const c of ['customers', 'suppliers']) data[c] = data[c].map(({ prices, openingBalance, ...r }) => r);
    data.stockDocs = data.stockDocs.map(d => ({ ...d, items: d.items.map(({ sale, usale, ...i }) => i) }));
  }
  const invByOrder = new Map();
  for (const inv of list('invoices')) {
    if (!inv || !inv.orderId || !inv.orderKind) continue;
    if (!['已开具', '已收票'].includes(inv.status)) continue;
    const key = `${inv.orderKind}|${inv.orderId}`;
    if (!invByOrder.has(key)) invByOrder.set(key, []);
    invByOrder.get(key).push(inv);
  }
  const withInvSummary = (kind, o) => {
    const active = invByOrder.get(`${kind}|${o.id}`) || [];
    const isPurchase = kind === 'purchase' || kind === 'purchaseReturn';
    const invNos = [...new Set(active.map(i => String(i.invNo || '').trim()).filter(Boolean))];
    const count = active.length;
    const latestDate = active.map(i => String(i.date || '').slice(0, 10)).filter(Boolean).sort().pop() || '';
    const invoicedAmount = round2(sum(active, i => +i.amount || 0));
    const orderAmount = round2(Math.max(0, Number(orderTotal(o)) || 0));
    const state = !count ? 'none' : (orderAmount > 0 && invoicedAmount + 0.01 < orderAmount ? 'partial' : 'full');
    const label = isPurchase
      ? (state === 'full' ? '已收票' : state === 'partial' ? '部分收票' : '未收票')
      : (state === 'full' ? '已开票' : state === 'partial' ? '部分开票' : '未开票');
    const showMoney = isPurchase ? seesCost(P) : seesSalePrice(P);
    const invoiceSummary = { state, label, count, invNos, latestDate, ...(showMoney ? { invoicedAmount, orderAmount } : {}) };
    return { ...o, invoiceSummary };
  };
  data.sales=data.sales.map(o=>maskOrder(ctx,'sales',withInvSummary('sales',o)));
  data.salesReturns=data.salesReturns.map(o=>maskOrder(ctx,'salesReturn',withInvSummary('salesReturn',o)));
  data.purchases=data.purchases.map(o=>maskOrder(ctx,'purchase',withInvSummary('purchase',o)));
  data.purchaseReturns=data.purchaseReturns.map(o=>maskOrder(ctx,'purchaseReturn',withInvSummary('purchaseReturn',o)));
  data.stockDocs=data.stockDocs.map(o=>maskStockDoc(ctx,o));
  data.stockLogs=data.stockLogs.map(o=>{
    if(!get('projects',o.projectId)?.pmVersion||pmCost(ctx))return o;
    const {cost,costAfter,costCents,...visible}=o;return visible;
  });
  if (!P.has('bom')) data.products = data.products.map(({ bom, ...p }) => p);
  if (!expAll(P)) data.expenses = data.expenses.filter(o => expCanView(o, ctx));
  if (!expAll(P)) data.advances = data.advances.filter(a => advIsOwner(a, ctx));
  data.shipBills = data.shipBills.map(({ rows, ...b }) => b);  // 账单明细可能上万行，打开账单时再单独取
  // 电子面单密码不下发，只告诉前端有没有设置
  data.carriers = data.carriers.map(c => c.eo ? { ...c, eo: { ...c.eo, customerPwd: '', pwdSet: !!c.eo.customerPwd } } : c);
  // 有审核权限的账号即使不能看他人单据，也能看到待审核的出入库单；退货单自动生成的出入库单对仓储人员可见
  if (!P.has('inv.others')) for (const c of ['stockDocs', 'checkDocs', 'transferDocs']) data[c] = data[c].filter(o => o.creatorId === ctx.user.id || (c==='checkDocs'&&uxCheckVisible(ctx,o)) || (c === 'stockDocs' && ((o.status === '待审核' && P.has('inv.approve')) || ['salesReturn', 'purchaseReturn'].includes(o.srcOrderKind))));
  // 客户归属与业务员客户隔离（#128）
  if (!allParties(ctx)) {
    const visCustIds = new Set(data.customers.filter(c => canSeeCustomer(c, ctx)).map(c => c.id));
    data.customers = data.customers.filter(c => visCustIds.has(c.id));
    data.sales = data.sales.filter(o => visCustIds.has(o.customerId) || isOwnOrder(o, ctx));
    data.salesReturns = data.salesReturns.filter(o => visCustIds.has(o.customerId) || isOwnOrder(o, ctx));
    data.deliveries = data.deliveries.filter(o => canAccessDelivery(o, ctx));
    data.engJobs = data.engJobs.filter(o => (o.customerId && visCustIds.has(o.customerId)) || actorOwn(ctx,o.creatorId,o.creator));
    data.repairOrders = data.repairOrders.filter(o => (o.customerId && visCustIds.has(o.customerId)) || actorOwn(ctx,o.creatorId,o.creator));
  }
  if (data.contracts.length) {
    data.contracts = data.contracts.filter(o => canSeeContract(o, ctx));
  }
  // 统计报表个人数据隔离（#130：无 reports.all 时只看个人相关，不暴露公司经营支出、采购成本或他人收款）
  if (ctx.user.role !== 'admin' && !P.has('reports.all')) {
    const visCustIds = new Set(data.customers.filter(c => canSeeCustomer(c, ctx)).map(c => c.id));
    if (allParties(ctx) && !P.has('sales')) data.customers = data.customers.filter(c => visCustIds.has(c.id));
    if (!P.has('sales')) {
      data.sales = data.sales.filter(o => isOwnOrder(o, ctx));
      data.salesReturns = data.salesReturns.filter(o => isOwnOrder(o, ctx));
    }
    if (!P.has('purchase')) {
      const me = ctx.user && ctx.user.username;
      data.purchases = data.purchases.filter(o => isOwnOrder(o, ctx) || (me && ((o.cc || []).includes(me) || ((o.approval && o.approval.steps) || []).some(s => (s.approvers || []).includes(me)))));
      data.purchaseReturns = data.purchaseReturns.filter(o => isOwnOrder(o, ctx));
    }
    if (!any('grain.view','grain.approve','grain.pay','grain.contract')) {
      data.grainDocs = data.grainDocs.filter(o => o.creatorId === ctx.user.id);
    }
    if (!P.has('finance')) {
      const visOrderNos = new Set([...data.sales, ...data.salesReturns, ...data.purchases, ...data.purchaseReturns, ...data.grainDocs, ...data.repairOrders].map(o => o.no));
      data.partyPayments = data.partyPayments.filter(pp => actorOwn(ctx,pp.creatorId,pp.operator) || (pp.partyType === 'customer' && visCustIds.has(pp.partyId)));
      const visPpNos = new Set(data.partyPayments.map(pp => pp.no));
      data.finance = data.finance.filter(f => (f.ref && (visOrderNos.has(f.ref) || visPpNos.has(f.ref))) || (['销售收款', '销售退款', '销售收款(核销)'].includes(f.category) && actorOwn(ctx,f.creatorId||f.operatorId,f.operator)));
    }
  }
  // 仓管出库/入库最小权限关联：有 inv.out / inv.in 时无需开销售/报表/客户管理权限，也能看到待发货销售单 / 待入库采购单（价格与客户隐私自动脱敏）
  const hideDocP = !!getMeta('settings', {}).hideStockDocPrice && ctx.user.role !== 'admin';
  const stripOrderPrice = o => ({
    ...o, discount: 0, shippingFee: 0, received: 0, paid: 0, taxSummary: undefined,
    items: (o.items || []).map(({ price, uprice, cost, lineDiscount, tax, ...it }) => it)
  });
  if (P.has('inv.out') && !P.has('sales')) {
    const canP = seesSalePrice(P) && !hideDocP;
    const existingIds = new Set(data.sales.map(o => o.id));
    const pendingSales = list('sales').filter(o => o.status === '待发货' && !existingIds.has(o.id) && pmBusinessVisible(ctx, o) && (!storeScope || storeScope.has(o.storeId || o.wh))).map(o => maskOrder(ctx, 'sales', canP ? o : stripOrderPrice(o)));
    if (pendingSales.length) {
      data.sales = [...data.sales, ...pendingSales].sort(byDate);
      const existingCust = new Set(data.customers.map(c => c.id));
      const needCust = new Set(pendingSales.map(o => o.customerId).filter(id => id && !existingCust.has(id)));
      if (needCust.size) data.customers = [...data.customers, ...list('customers').filter(c => needCust.has(c.id)).map(({ id, name, address }) => ({ id, name, address: address || '' }))];
    }
  }
  if(P.has('purchase')){const seen=new Set(data.customers.map(c=>c.id));data.purchaseParties=list('customers').filter(c=>!seen.has(c.id)).map(({id,name})=>({id,name}));}
  // Only return already visible customer records. Existing purchase documents
  // can still show their counterparty name without the customer contact book.
  if(any('purchase','purchase.approve','inv.in')){
    const ids=new Set(data.purchases.map(o=>o.supplierId));
    const known=new Set([...data.customers,...data.suppliers].map(x=>x.id));
    for(const id of ids)if(!known.has(id)){const c=get('customers',id);if(c)data.suppliers.push({id,name:c.name,_fromCustomer:true});}
  }
  if (P.has('inv.in') && !P.has('purchase')) {
    const canC = seesCost(P) && !hideDocP;
    const existingIds = new Set(data.purchases.map(o => o.id));
    const pendingPo = list('purchases').filter(o => o.status === '已审核' && !existingIds.has(o.id) && pmBusinessVisible(ctx, o) && (!storeScope || storeScope.has(o.storeId || o.wh))).map(o => canC ? o : stripOrderPrice(o));
    if (pendingPo.length) {
      data.purchases = [...data.purchases, ...pendingPo].sort(byDate);
      const existingSup = new Set(data.suppliers.map(s => s.id));
      const needSup = new Set(pendingPo.map(o => o.supplierId).filter(id => id && !existingSup.has(id)));
      if (needSup.size) {
        const foundSups = list('suppliers').filter(s => needSup.has(s.id)).map(({ id, name }) => ({ id, name }));
        const foundIds = new Set(foundSups.map(s => s.id));
        const foundCusts = list('customers').filter(c => needSup.has(c.id) && !foundIds.has(c.id)).map(({ id, name }) => ({ id, name }));
        data.suppliers = [...data.suppliers, ...foundSups, ...foundCusts];
      }
    }
  }
  if (gap) { data.contracts=data.contracts.map(c=>gap.maskContract(ctx,c)); data.products = data.products.map(p => gap.maskCustom(ctx, p)); data.returnReasons = gap.reasons(); data.productFields = data.productFields.filter(f => !f.readPerm || ctx.perms.has(f.readPerm)); }
  if(!any('inv.view','prod.view','sales','purchase','reports','dashboard','production.view')&&any('inv.check','inv.checkpost'))data.products=data.products.map(({stock,wh,cost,...p})=>p);
  data.checkDocs=data.checkDocs.filter(o=>uxCheckVisible(ctx,o)).map(o=>maskCheckDoc(ctx,o));
  data.orderDrafts = list('orderDrafts').filter(o=>o.creatorId===ctx.user.id && P.has(o.kind));
  data.quotations = list('quotations').filter(o=>P.has('sales') && uxQuoteVisible(ctx,o));
  data.bankStatements = P.has('finance') ? list('bankStatements').map(uxStatementView) : [];
  data.shipments = data.shipments.filter(s=>!s.lightweight);
  if(any('sales','inv.out')&&data.sales.length){
    const index=dispatchIndex(), pIdx=buildSalesPurchaseIndex();
    data.sales=data.sales.map(o=>{
      const pls = summarizeSalesPurchase(o, pIdx);
      const nextNotice = o.arrivalNotice ? { ...o.arrivalNotice, readyToShip: pls.status === 'arrived_ready', arrivalPct: pls.orderedQty > 0 ? pls.arrivalPct : o.arrivalNotice.arrivalPct } : o.arrivalNotice;
      return { ...o, ...(o.arrivalNotice ? { arrivalNotice: nextNotice } : {}), dispatchSummary:salesDispatchSummary(ctx,o,index), purchaseLinkSummary:pls };
    });
  }
  const visSaleMap = new Map(data.sales.map(o => [o.id, o]));
  const canSeePurchaseNo = ctx.user.role === 'admin' || P.has('purchase') || P.has('purchase.approve');
  data.todos = data.todos.filter(t => {
    if (typeof t.ref === 'string' && t.ref.startsWith('arrival:')) {
      const sid = t.ref.split(':')[1];
      const sObj = visSaleMap.get(sid);
      if (ctx.user.role !== 'admin' && (!P.has('sales') || !sObj)) return false;
      if (sObj && sObj.purchaseLinkSummary && sObj.purchaseLinkSummary.status !== 'arrived_ready' && !t.done) return false;
    }
    return true;
  }).map(t => {
    if (!canSeePurchaseNo && typeof t.ref === 'string' && t.ref.startsWith('arrival:') && typeof t.note === 'string') {
      return { ...t, note: t.note.replace(/采购单\s+\S+/g, '关联采购单') };
    }
    return t;
  });
  if (!canSeePurchaseNo && data.sales.length) {
    const maskNotice = n => !n ? n : { ...n, poNo: undefined, poId: undefined, message: typeof n.message === 'string' ? n.message.replace(/采购单\s+\S+/g, '关联采购单') : n.message };
    data.sales = data.sales.map(o => (o.arrivalNotice || o.arrivalNotices) ? {
      ...o,
      ...(o.arrivalNotice ? { arrivalNotice: maskNotice(o.arrivalNotice) } : {}),
      ...(Array.isArray(o.arrivalNotices) ? { arrivalNotices: o.arrivalNotices.map(maskNotice) } : {}),
    } : o);
  }
  data.exchanges = P.has('sales') ? list('exchanges').filter(o=>uxSaleVisible(ctx,get('sales',o.saleId))) : [];
  return data;
}

const AUTO_CATS = [...Object.values(ORD).map(C => C.fin[1]), '农产品收购'];  // 单据自动生成的科目，手工不能记
function cleanFinance(b, keep, previousCurrency = 'CNY') {
  const type = b.type === 'income' ? 'income' : b.type === 'expense' ? 'expense' : fail('收支类型不正确');
  const category = str(b.category, 20) || fail('请填写科目');
  if (AUTO_CATS.includes(category)) fail(`「${category}」由单据自动生成，请到对应单据里登记`);
  const amount = round2(Number(b.amount));
  if (!Number.isFinite(amount) || !(amount > 0) || !Number.isSafeInteger(Math.round(amount * 100))) fail('金额必须大于 0 且不能超出安全范围');
  if (!isDate(b.date)) fail('日期格式不正确');
  const cur = b.currency === undefined ? previousCurrency : str(b.currency, 8).toUpperCase();
  const activeSalesCur = getMeta('settings', {}).currency?.sales || '';
  const allowedCurs = ['CNY', ...(activeSalesCur && activeSalesCur !== 'CNY' ? [activeSalesCur] : ['PHP'])];
  if (!allowedCurs.includes(cur)) fail(`暂仅支持 ${allowedCurs.join(' / ')} 币种`);
  if (cur !== 'CNY' && !((getMeta('settings', {}).currency?.rate ?? getMeta('settings', {}).currency?.cnyToPhp) > 0 && activeSalesCur === cur)) fail(`请先在系统设置中开启多币种并配置人民币与 ${cur} 汇率`);
  const a = pickAccount(b, keep);
  return { date: b.date, type, category, amount, currency: cur, account: a.id, method: a.kind, note: str(b.note) };
}
function addFinance(ctx) {
  return tx(() => {
    const storeId = 'storeId' in (ctx.body || {}) ? str(ctx.body.storeId, 64) : defaultStoreFor(ctx);
    if (storeId && !get('warehouses', storeId)) fail('所选门店不存在', 404);
    assertStoreAllowed(ctx, storeId, '财务流水');
    const r = { id: uid(), ...cleanFinance(ctx.body), ...(storeId ? { storeId } : {}), ref: '', operator: ctx.user.name }; put('finance', r); audit(ctx, '记账', `${r.type === 'income' ? '收入' : '支出'} ${r.category} ${r.amount}`);
    return r;
  });
}
function editFinance(ctx, id) {
  return tx(() => {
    const f = get('finance', id) || fail('记录不存在', 404);
    assertStoreAllowed(ctx, f.storeId, '财务流水');
    if (f.ref || list('partyPayments').some(pp => pp.financeId === f.id)) fail('单据或往来收付款生成的流水不能在这里修改，请到对应单据里处理');
    const storeId = 'storeId' in (ctx.body || {}) ? str(ctx.body.storeId, 64) : (f.storeId || '');
    if (storeId && !get('warehouses', storeId)) fail('所选门店不存在', 404);
    if (storeId) assertStoreAllowed(ctx, storeId, '财务流水');
    Object.assign(f, cleanFinance(ctx.body, f.account, FX.finance(fxSettings(), f)), ...(storeId ? [{ storeId }] : []), { editor: ctx.user.name });
    put('finance', f); audit(ctx, '修改记账', `${f.type === 'income' ? '收入' : '支出'} ${f.category} ${f.amount}`);
    return f;
  });
}
function deleteFinance(ctx, id) {
  return tx(() => {
    const f = get('finance', id) || fail('记录不存在', 404);
    assertStoreAllowed(ctx, f.storeId, '财务流水');
    if (f.ref || list('partyPayments').some(pp => pp.financeId === f.id)) fail('由单据或往来收付款生成的记录不能直接删除');
    del('finance', id); audit(ctx, '删除流水', `${f.category} ${f.amount}`);
  });
}

/* ---------- 发票管理（销项 / 进项发票，#131） ---------- */
const INV = { col: 'invoices', prefix: 'FP', title: '发票' };
const INV_STATUSES = ['待开具', '已开具', '待收票', '已收票', '已作废'];
function saveInvoice(ctx, id) {
  return tx(() => {
    const b = ctx.body || {};
    const existing = id ? (get('invoices', id) || fail('发票记录不存在', 404)) : null;
    if (existing && existing.orderId && existing.orderKind && ORD[existing.orderKind]) {
      const oldOrd = get(ORD[existing.orderKind].col, existing.orderId);
      if (oldOrd) assertStoreAllowed(ctx, oldOrd.storeId || oldOrd.wh, '修改发票');
    }
    const dir = b.dir === 'in' ? 'in' : b.dir === 'out' ? 'out' : (existing ? existing.dir : fail('请选择发票类型（销项/进项）'));
    const date = isDate(b.date) ? b.date : (existing ? existing.date : today());
    const amount = round2(Number(b.amount));
    if (!Number.isFinite(amount) || !(amount > 0)) fail('含税金额必须大于 0');
    const taxRate = round2(Number(b.taxRate ?? (existing ? existing.taxRate : 0)));
    if (!Number.isFinite(taxRate) || taxRate < 0 || taxRate > 100) fail('税率需在 0 ~ 100 之间');
    const netAmount = round2(amount / (1 + taxRate / 100));
    const taxAmount = round2(amount - netAmount);
    const partyId = str(b.partyId, 64);
    let pt = partyId ? get(dir === 'out' ? 'customers' : 'suppliers', partyId)||fail('往来单位不存在或与发票方向不一致') : null;
    const partyName = str(b.partyName, 100) || (pt ? pt.name : '') || fail('请填写开票 / 收票单位名称');
    const taxId = str(b.taxId || (pt && pt.taxId) || '', 40);
    let orderKind = str(b.orderKind, 30), orderId = str(b.orderId, 64), orderNo = '';
    if (orderId && orderKind) {
      const col = orderKind === 'grain' ? 'grainDocs' : (ORD[orderKind] && ORD[orderKind].col);
      if (!col) fail('关联单据类型不正确');
      const ord = get(col, orderId) || fail('关联订单不存在', 404);
      if (ORD[orderKind]) assertStoreAllowed(ctx, ord.storeId || ord.wh, '登记发票');
      const validKind=orderKind==='grain'?(ord.dir||'in')===dir:(dir==='out'?['sales','salesReturn']:['purchase','purchaseReturn']).includes(orderKind);
      if(!validKind)fail('发票方向与关联单据不一致');
      if(ord.status==='已作废')fail('不能关联已作废单据');
      const sourceId=orderKind==='grain'?ord.partyId:ord[ORD[orderKind].partyKey];
      if(sourceId&&pt&&sourceId!==pt.id)fail('发票往来单位与关联单据不一致');
      if(sourceId&&!pt){const source=get(dir==='out'?'customers':'suppliers',sourceId);if(!source||![source.name,source.invoiceTitle].filter(Boolean).includes(partyName))fail('发票往来单位与关联单据不一致');pt=source;}
      if(!sourceId&&orderKind==='grain'&&ord.farmerName!==partyName)fail('发票单位与粮食单往来单位不一致');
      orderNo = ord.no;
    } else { orderKind = ''; orderId = ''; }
    const defaultStatus = dir === 'out' ? '待开具' : '待收票';
    const status = b.status ? (INV_STATUSES.includes(b.status) ? b.status : fail('发票状态不正确')) : (existing ? existing.status : defaultStatus);
    if(dir==='out'&&['待收票','已收票'].includes(status)||dir==='in'&&['待开具','已开具'].includes(status))fail('进销项方向与登记状态不一致');
    if(existing?.status==='已作废'&&status!=='已作废')fail('作废发票不能恢复，请重新登记');
    const invNo=str(b.invNo??existing?.invNo,60),invCode=str(b.invCode??existing?.invCode,40);
    if(['已开具','已收票'].includes(status)&&!invNo)fail('登记为已开具／已收票时必须填写发票号码');
    if(invNo&&list('invoices').some(i=>i.id!==id&&i.dir===dir&&i.invNo===invNo&&(i.invCode||'')===invCode))fail('发票号码已登记',409);
    if(existing&&b.version!=null&&b.version!==(existing.version||0))fail('发票台账已变化，请刷新',409);
    const invType = str(b.invType, 30) || (existing && existing.invType) || '增值税普通发票';
    const rec = {
      id: existing ? existing.id : uid(),
      no: existing ? existing.no : nextNo(INV),
      dir, invType,
      invNo, invCode, version:(existing?.version||0)+1,
      history:[...(existing?.history||[]),...(existing?[{at:new Date().toISOString(),by:ctx.user.id,invNo:existing.invNo,taxRate:existing.taxRate,status:existing.status,amount:existing.amount}]:[])],
      date,
      partyType: dir === 'out' ? 'customer' : 'supplier',
      partyId: pt ? pt.id : '',
      partyName,
      taxId,
      orderKind, orderId, orderNo,
      title: str(b.title, 120),
      taxRate, amount, netAmount, taxAmount, status,
      note: str(b.note, 300),
      creator: existing ? existing.creator : ctx.user.name,
      creatorId: existing ? existing.creatorId : ctx.user.id,
      createdAt: existing ? existing.createdAt : new Date().toISOString(),
      ...(existing ? { editor: ctx.user.name, editedAt: new Date().toISOString() } : {})
    };
    put('invoices', rec);
    for(const link of [rec,existing]){
      if(!link?.orderId||!['sales','purchase'].includes(link.orderKind))continue;
      const order=get(ORD[link.orderKind].col,link.orderId);
      const group=list('invoices').filter(i=>i.orderId===link.orderId&&i.orderKind===link.orderKind);
      const related=group.filter(i=>['已开具','已收票'].includes(i.status));
      const gross=round2(sum(related,i=>i.amount)),tax=round2(sum(related,i=>i.taxAmount));const expected=order?.taxSummary;const check={status:!expected||expected.taxCents==null?'unknown':gross*100>expected.grossCents+0.1||Math.abs(gross*100-expected.grossCents)<0.1&&Math.abs(tax*100-expected.taxCents)>0.1?'difference':Math.abs(gross*100-expected.grossCents)<0.1?'matched':'partial',orderGrossCents:expected?.grossCents??null,orderTaxCents:expected?.taxCents??null,invoicedCents:Math.round(gross*100),invoicedTaxCents:Math.round(tax*100)};
      for(const row of group){
        row.orderTaxCheck=check;
        if(row.id===rec.id)rec.orderTaxCheck=check;
        put('invoices',row);
      }
    }
    audit(ctx, (existing ? '修改' : '登记') + (dir === 'out' ? '销项发票' : '进项发票'), `${rec.no} ${rec.partyName} ¥${rec.amount.toFixed(2)}`);
    return rec;
  });
}
function deleteInvoice(ctx, id) {
  return tx(() => {
    const r = get('invoices', id) || fail('发票记录不存在', 404);
    if (r.orderId && r.orderKind && ORD[r.orderKind]) {
      const ord = get(ORD[r.orderKind].col, r.orderId);
      if (ord) assertStoreAllowed(ctx, ord.storeId || ord.wh, '删除发票');
    }
    if (r.status === '已开具' || r.status === '已收票') fail('已生效发票请先改为「已作废」后再删除');
    del('invoices', id);
    audit(ctx, '删除发票', r.no);
    return { ok: true };
  });
}

/* ---------- 农业 / 粮食购销过磅（#135 + #141/#147/#148/#155） ---------- */
const GRAIN = { col: 'grainDocs', prefix: 'SL', title: '收粮单' };
const GRAIN_OUT = { col: 'grainDocs', prefix: 'GL', title: '售粮单' };
const grainKg = unit => ({kg:1,'公斤':1,'千克':1,'斤':0.5,'吨':1000}[unit]);
function grainQuantity(p, weight, unit, explicit = false) {
  const from = grainKg(unit), to = grainKg(p.unit);
  if (explicit && (!from || !to)) fail('粮食商品基本单位须为 kg、公斤、千克、斤或吨');
  const qty = round4(weight * (from && to ? from / to : 1));
  if (!Number.isFinite(qty) || qty <= 0) fail('换算后的粮食库存数量过小或不正确');
  return qty;
}
function grainUndo(ctx, o, sd) {
  if (o.stockDocId && !sd) fail('关联粮食库存单缺失，需先核对库存，不能自动冲回',409);
  if (sd && sd.status !== '正常') return;
  const items = sd?.items || [{productId:o.productId,qty:o.stockQty ?? o.netWeight,price:o.unitCost ?? o.unitPrice}];
  for (const i of items) {
    const p = get('products',i.productId) || fail('粮食品种已删除');
    let alloc = i.batches;
    if (p.batch && !alloc?.length) {
      alloc = list('stockLogs').filter(l=>l.productId===p.id && [o.no,sd?.no].includes(l.ref) && !l.voided && (o.dir==='out'?l.qty<0:l.qty>0)).flatMap(l=>l.batches||[]);
      if (Math.abs(sum(alloc,a=>a.qty)-i.qty)>0.0001) fail('历史粮食单缺少完整批次记录，不能盲目冲回',409);
    }
    moveStock(ctx,p,o.dir==='out'?i.qty:-i.qty,'作废冲回',o.no,'粮食单冲回',{wh:o.wh||DEFAULT_WH,...(o.dir==='out'?{price:i.price}:{reversePrice:i.price}),...(p.batch?{alloc}:{}),voided:true});
  }
  list('stockLogs').filter(l=>[o.no,sd?.no].includes(l.ref)&&!l.voided).forEach(l=>put('stockLogs',{...l,voided:true}));
}
function createGrainDoc(ctx, noTx) {
  const run = () => {
    const b = ctx.body || {};
    const dir = b.dir === 'out' ? 'out' : 'in';
    const date = isDate(b.date) ? b.date : today();
    if (date > today()) fail((dir === 'out' ? '出库' : '收购') + '日期不能晚于今天');
    const partyType = b.partyType === 'supplier' || b.partyType === 'customer' ? b.partyType : '';
    const partyId = str(b.partyId, 64);
    const primaryCol = partyType === 'supplier' ? 'suppliers' : partyType === 'customer' ? 'customers' : (dir === 'out' ? 'customers' : 'suppliers');
    const altCol = primaryCol === 'customers' ? 'suppliers' : 'customers';
    const partyPrimary = partyId ? get(primaryCol, partyId) : null;
    const partyAlt = !partyPrimary && partyId ? get(altCol, partyId) : null;
    const partyRec = partyPrimary || partyAlt || null;
    const resolvedPartyType = partyPrimary ? (primaryCol === 'customers' ? 'customer' : 'supplier') : partyAlt ? (altCol === 'customers' ? 'customer' : 'supplier') : '';
    const mixedFirst = dir === 'out' && b.saleMode === 'mixed' && Array.isArray(b.splits) ? str((b.splits.find(x => x && str(x.customerName, 60)) || {}).customerName, 60) : '';
    const farmerName = str(b.farmerName, 60) || (partyRec ? partyRec.name : '') || mixedFirst || (dir === 'out' && b.saleMode === 'mixed' ? '混合出库' : '') || fail(dir === 'out' ? '请填写客户 / 购粮单位' : '请填写农户 / 供应商姓名');
    const farmerPhone = str(b.farmerPhone, 30) || (partyRec ? partyRec.phone || '' : '');
    const farmerIdCard = str(b.farmerIdCard, 30);
    const category = ['自产', '外购', '烘干', '代售'].includes(b.category) ? b.category : '';
    const plateNo = str(b.plateNo, 20);
    const driverName = str(b.driverName, 40);
    const driverPhone = str(b.driverPhone, 30);
    const p = get('products', str(b.productId, 64)) || fail('请选择粮食品种');
    if (p.serial) fail(`「${p.name}」启用了序列号管理，不能用于粮食过磅`);
    if(p.archived)fail('粮食品种已停用');
    const wh = activeWh(b.wh);
    const grossWeight = round3(Number(b.grossWeight || 0));
    const tareWeight = round3(Number(b.tareWeight || 0));
    let rawNet = 0;
    if (grossWeight > 0) {
      if (!Number.isFinite(tareWeight) || tareWeight < 0 || tareWeight >= grossWeight) fail('皮重不能为负且必须小于毛重');
      rawNet = round3(grossWeight - tareWeight);
    } else {
      rawNet = round3(Number(b.rawWeight || b.qty || 0));
    }
    if (!Number.isFinite(rawNet) || !(rawNet > 0)) fail('毛重减皮重（或毛净重）必须大于 0');
    const moisture = round2(Number(b.moisture || 0));
    const stdMoisture = round2(Number(b.stdMoisture ?? 14));
    const impurity = round2(Number(b.impurity || 0));
    if (!Number.isFinite(moisture) || moisture < 0 || moisture >= 100) fail('实测水份需在 0 ~ 99.99% 之间');
    if (!Number.isFinite(stdMoisture) || stdMoisture < 0 || stdMoisture >= 100) fail('标准水份需在 0 ~ 99.99% 之间');
    if (!Number.isFinite(impurity) || impurity < 0 || impurity >= 100) fail('杂质比例需在 0 ~ 99.99% 之间');
    const extraDeduct = round3(Number(b.extraDeduct || 0));
    if (!Number.isFinite(extraDeduct) || extraDeduct < 0) fail('其他扣重不能为负');
    const calcMode = ['deduct', 'dry', 'price'].includes(b.calcMode) ? b.calcMode : 'deduct';
    const deviation = dir === 'out' && Number.isFinite(Number(b.deviation)) ? round3(Number(b.deviation)) : 0;
    const moisturePricePerPt = round4(Math.max(0, Number(b.moisturePricePerPt || 0)));
    const impurityPricePerPt = round4(Math.max(0, Number(b.impurityPricePerPt || 0)));
    const moistureDiff = Math.max(0, round2(moisture - stdMoisture));
    const estDryWeight = round3(rawNet * (1 - moisture / 100) / (1 - stdMoisture / 100));
    let deductWeight = 0, netWeight = 0;
    if (calcMode === 'dry') {
      // #155 干粮折算公式：干粮重 = 潮粮重 × (1 - 实际水分) ÷ (1 - 标准水分)
      const dryW = round3(rawNet * (1 - moisture / 100) / (1 - stdMoisture / 100));
      const impW = round3(dryW * impurity / 100);
      netWeight = round3(dryW - impW - extraDeduct + deviation);
      deductWeight = round3(Math.max(0, rawNet - netWeight));
    } else if (calcMode === 'price') {
      // #141 按点扣价：重量仅扣手工其他扣重（加出库偏差），水分/杂质折算进单价
      deductWeight = b.deductWeight != null && b.deductWeight !== '' ? round3(Number(b.deductWeight)) : extraDeduct;
      netWeight = round3(rawNet - deductWeight + deviation);
    } else {
      const pctDeduct = round3(rawNet * (moistureDiff + impurity) / 100);
      deductWeight = b.deductWeight != null && b.deductWeight !== '' ? round3(Number(b.deductWeight)) : round3(pctDeduct + extraDeduct);
      if (!Number.isFinite(deductWeight) || deductWeight < 0 || deductWeight >= rawNet) fail('总扣重不能为负或大于等于毛净重');
      netWeight = round3(rawNet - deductWeight + deviation);
    }
    if (!(netWeight > 0)) fail('结算净重必须大于 0');
    const baseUnitPrice = round4(Number(b.unitPrice));
    if (!Number.isFinite(baseUnitPrice) || baseUnitPrice < 0) fail('请填写单价');
    let unitPrice = calcMode === 'price'
      ? round4(Math.max(0, baseUnitPrice - moistureDiff * moisturePricePerPt - impurity * impurityPricePerPt))
      : baseUnitPrice;
    const terms=AGRI.grainTerms(b,rawNet,p,fail);if(terms){netWeight=terms.settlementWeight;unitPrice=terms.settlementPrice;deductWeight=round3(Math.max(0,rawNet-netWeight));}
    const freightFee = round2(Math.max(0, Number(b.freightFee || 0)));
    const freightPayer = ['公司垫付', '客户自付', '公司支付', '无需运费', 'self', 'customer'].includes(b.freightPayer) ? b.freightPayer : '';
    const grossAmount = round2(netWeight * unitPrice);
    const totalAmount = freightPayer === 'self' && freightFee > 0 ? round2(Math.max(0, grossAmount - freightFee)) : grossAmount;

    // #147/#196 混售/储备粮按自称过磅比例分摊结算重量/金额（支持关联入库单或出库单）
    let splits = [];
    if (Array.isArray(b.splits) && b.splits.length) {
      const rawSplits = b.splits.map(x => {
        const gw = round3(Math.max(0, Number(x.grossWeight || 0))), tw = round3(Math.max(0, Number(x.tareWeight || 0)));
        const sw = round3(Number(x.selfWeight || 0)) || (gw > tw ? round3(gw - tw) : 0);
        const rawCid = str(x.customerId, 64);
        const spRec = rawCid ? (get('customers', rawCid) || get('suppliers', rawCid) || null) : null;
        return {
          customerId: spRec ? spRec.id : '',
          customerName: str(x.customerName, 60) || (spRec ? spRec.name : ''),
          refDocId: str(x.refDocId, 64),
          refDocNo: str(x.refDocNo, 40),
          grossWeight: gw, tareWeight: tw,
          selfWeight: sw,
          deferredQty: !!x.deferredQty || (b.saleMode === 'mixed' && sw === 0),
          freightFee: round2(Math.max(0, Number(x.freightFee || 0))),
          freightPayer: ['self', 'customer'].includes(x.freightPayer) ? x.freightPayer : ''
        };
      }).filter(x => x.customerName && (x.selfWeight > 0 || x.deferredQty));
      const sumSelf = rawSplits.reduce((n, x) => n + x.selfWeight, 0);
      if (sumSelf > 0) {
        const stationWeight = round3(Number(b.stationWeight || 0)) || netWeight;
        const stationAmount = round2(Number(b.stationAmount || 0)) || grossAmount;
        let remW = stationWeight, remA = stationAmount;
        splits = rawSplits.map((x, idx) => {
          if (x.deferredQty && x.selfWeight === 0) return { ...x, ratio: 0, allocWeight: 0, allocAmount: 0, settleAmount: 0 };
          const isLast = idx === rawSplits.length - 1;
          const ratio = round4(x.selfWeight / sumSelf);
          const allocWeight = isLast ? round3(Math.max(0, remW)) : round3(stationWeight * x.selfWeight / sumSelf);
          const allocAmount = isLast ? round2(Math.max(0, remA)) : round2(stationAmount * x.selfWeight / sumSelf);
          remW = round3(remW - allocWeight);
          remA = round2(remA - allocAmount);
          const settleAmount = x.freightPayer === 'self' && x.freightFee > 0 ? round2(Math.max(0, allocAmount - x.freightFee)) : allocAmount;
          return { ...x, ratio, allocWeight, allocAmount, settleAmount };
        });
      } else if (rawSplits.length) {
        splits = rawSplits.map(x => ({ ...x, ratio: 0, allocWeight: 0, allocAmount: 0, settleAmount: 0 }));
      }
    }
    // #141 过磅照片（最多 4 张，单张 ≤ 800KB）
    const photos = cleanPhotos(b.photos);

    const payNow = round2(Number(b.payNow || 0));
    if (!Number.isFinite(payNow) || payNow < 0 || payNow > totalAmount + 0.001) fail('实付/实收结算金额必须在 0 ~ 结算总额之间');
    const weightUnit = b.weightUnit || p.unit || 'kg';
    const stockQty = grainQuantity(p,terms?.stockWeight??netWeight,weightUnit,!!b.weightUnit);
    const stockPrice = netWeight * unitPrice / stockQty;
    if (dir === 'out' && !canNegStock() && whQty(p, wh) < stockQty - 1e-6) fail(`库存不足（需出库 ${netWeight}，${whName(wh)}现有 ${whQty(p, wh)}）`);

    const id = uid(), no = nextNo(dir === 'out' ? GRAIN_OUT : GRAIN);
    const stockType = dir === 'out' ? '销售出库' : '农产品收购';
    const businessPending=AGRI.approvalEnabled(getMeta('settings',{}),'grain');
    const pendingApp = businessPending||needApprove(dir);if(pendingApp&&!businessPending&&payNow>0)fail('库存待审核，请审核后再登记结算',409);
    if(payNow>0&&!ctx.perms.has('grain.pay'))fail('预登记收付款需要粮食结算权限',403);
    const deferredAccount=payNow>0?pickAccount(b):null;
    let unitCost = dir === 'out' ? (p.cost || 0) : stockPrice, grainAlloc;
    if (!pendingApp) {
      const moved = moveStock(ctx, p, dir === 'out' ? -stockQty : stockQty, stockType, no, farmerName + (plateNo ? ' · ' + plateNo : ''), { price: stockPrice, wh, date });
      grainAlloc = moved.alloc;
      unitCost = dir === 'out' ? moved.unit : stockPrice;
    }
    const stockDoc = {
      id: uid(), no: nextNo(DOC[dir]), dir, type: stockType, wh, date, time: hhmm(),
      party: farmerName, plateNo: plateNo || '', plateStoredSeparately:true, handler: str(b.handler, 32) || ctx.user.name,
      remark: `${dir === 'out' ? '售粮单' : '收购单'} ${no}${category ? ' · ' + category : ''}${plateNo ? ' · 车牌 ' + plateNo : ''} · 净重 ${netWeight}${p.unit || ''}`,
      srcOrderId: id, srcOrderNo: no, srcOrderKind: 'grain',
      items: [{ productId: p.id, unit: p.unit || '', qty: stockQty, price: unitCost, ...(grainAlloc ? {batches:grainAlloc} : {}), ...(dir === 'out' ? { sale: stockPrice } : {}), note: `水分${moisture}% 杂质${impurity}%` }],
      status: pendingApp ? '待审核' : '正常', creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString(), printCount: 0
    };
    put('stockDocs', stockDoc);

    let paid = 0;
    if (payNow > 0 && !businessPending) {
      const acct = pickAccount(b);
      paid = payNow;
      put('finance', {
        id: uid(), date, type: dir === 'out' ? 'income' : 'expense', category: dir === 'out' ? '粮食销售' : '农产品收购',
        amount: payNow, account: acct.id, method: acct.kind, ref: no,
        note: `${dir === 'out' ? '售粮收款' : '收粮结算'} · ${farmerName}` + (plateNo ? ` · ${plateNo}` : ''), operator: ctx.user.name
      });
    }

    const priceUnit = ['元/kg', '元/吨', '元/斤'].includes(b.priceUnit) ? b.priceUnit : ('元/' + weightUnit);
    const sigArr = b.signature ? cleanPhotos([b.signature]) : [];
    const linkedInDocIds = dir === 'out' && Array.isArray(b.linkedInDocIds)
      ? [...new Set(b.linkedInDocIds.map(x => str(x, 64)).filter(Boolean))].filter(x => get('grainDocs', x))
      : [];
    const vehicleId = str(b.vehicleId, 64);
    const categories = Array.isArray(b.categories) ? [...new Set(b.categories.map(x => str(x, 20)).filter(x => ['自产', '外购', '烘干', '代售'].includes(x)))] : (category ? [category] : []);
    const catStr = categories.length ? categories.join('、') : category;
    const rawStationId = dir === 'out' ? str(b.stationId, 64) : '';
    const stationRec = rawStationId ? get('customers', rawStationId) : null;
    const stationId = stationRec ? stationRec.id : '';
    const stationName = dir === 'out' ? (str(b.stationName, 60) || stationRec?.name || '') : '';
    const saleMode = dir === 'out' ? (b.saleMode === 'mixed' || splits.length > 0 ? 'mixed' : 'single') : '';
    const doc = {
      id, no, dir, category: catStr, ...(categories.length ? { categories } : {}), date, time: hhmm(),version:1,...(terms||{}),
      ...(businessPending?{approval:{state:'pending',submittedBy:ctx.user.id},deferredPayment:{amount:payNow,account:deferredAccount?.id||'',date}}:{}),
      partyType: partyRec ? (resolvedPartyType || (dir === 'out' ? 'customer' : 'supplier')) : '',
      partyId: partyRec ? partyRec.id : '',
      ...(stationId ? { stationId } : {}), ...(stationName ? { stationName } : {}), ...(saleMode ? { saleMode } : {}),
      ...(dir === 'in' && b.blendEnabled ? { blendEnabled: true, blendTargetName: str(b.blendTargetName, 60), blendTargetId: str(b.blendTargetId, 64), blendTargetQty: round3(Math.max(0, Number(b.blendTargetQty || 0))) } : {}),
      farmerName, farmerPhone, farmerIdCard, plateNo, driverName, driverPhone,
      ...(vehicleId ? { vehicleId } : {}),
      ...(linkedInDocIds.length ? { linkedInDocIds } : {}),
      productId: p.id, productName: p.name, unit: weightUnit, weightUnit, priceUnit, wh,
      stockQty, stockUnit:p.unit, grossWeight, tareWeight, rawNet, calcMode, deviation,
      moisture, stdMoisture, impurity, extraDeduct, deductWeight, netWeight, estDryWeight,
      baseUnitPrice, moisturePricePerPt, impurityPricePerPt, unitPrice, unitCost,
      grossAmount, freightFee, freightPayer, totalAmount, paid,
      ...(splits.length ? { splits } : {}),
      ...(photos.length ? { photos } : {}),
      ...(sigArr.length ? { signature: sigArr[0], signedAt: new Date().toISOString(), signedBy: ctx.user.name } : {}),
      stockDocId: stockDoc.id, stockDocNo: stockDoc.no,
      handler: str(b.handler, 32) || ctx.user.name,
      note: str(b.note, 300),
      status: businessPending?'待确认':'正常', creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString()
    };
    put('grainDocs', doc);
    if (b.autoSaveVehicle && plateNo && !list('grainVehicles').some(v => v.plateNo === plateNo)) {
      put('grainVehicles', { id: uid(), plateNo, driver: driverName, phone: driverPhone, idCard: '', feeMode: '按趟', tareWeight, unitFee: 0, taxFee: 0, otherFee: 0, attachments: [], note: '过磅自动新增', createdAt: new Date().toISOString() });
    }
    if (b.autoTransport && plateNo && freightPayer !== '无需运费') {
      const tr = {
        id: uid(), no: nextNo({ col: 'grainTransports', prefix: 'YS' }), status: '待审核', paid: 0,
        date, docKind: dir === 'out' ? 'out' : 'in', docId: doc.id, docNo: doc.no,
        vehicleId: vehicleId || '', plateNo, driver: driverName, phone: driverPhone,
        grossWeight, tareWeight, weight: rawNet || netWeight,
        feeMode: '按吨', unitFee: 0, baseFee: 0, otherFees: [], otherFeeTotal: 0, invoiceFee: 0, totalFee: 0,
        freightPayer: ['公司垫付', '客户自付', '公司支付', '无需运费'].includes(freightPayer) ? freightPayer : '公司垫付',
        attachments: [], note: `由 ${doc.no} 自动生成`,
        creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString()
      };
      put('grainTransports', tr); syncTransportToDoc(tr);
      doc.transportId = tr.id; doc.transportNo = tr.no; doc.transportStatus = tr.status;
    }
    audit(ctx, dir === 'out' ? '粮食销售出库' : '粮食收购', `${no} ${farmerName} ${p.name} 净重${netWeight} ¥${totalAmount.toFixed(2)}`);
    if (!seesCost(ctx.perms)) { const { unitCost: _uc, ...pubDoc } = doc; return pubDoc; }
    return doc;
  };
  return noTx ? run() : tx(run);
}
const maskGrainDoc = (ctx, doc) => {
  if (!doc || seesCost(ctx.perms)) return doc;
  const { unitCost: _uc, ...pubDoc } = doc;
  return pubDoc;
};
function activeGrain(id) {
  const d=get('grainDocs',id);
  if(!d || d.status!=='正常' || (d.approval?.state && d.approval.state!=='approved') ||
     (d.stockDocId && get('stockDocs',d.stockDocId)?.status!=='正常')) fail('过磅单未生效或已作废，请核对来源',409);
  return d;
}
function grainReturnLimit(d,qty,exclude){
  activeGrain(d.id);
  const prior=list('grainReturns').filter(x=>x.outDocId===d.id&&x.id!==exclude&&x.status!=='已作废');
  if(round3(sum(prior,x=>x.returnWeight)+qty)>d.netWeight)fail('退货数量超过剩余出库重量（含待审）',409);
}
function grainPayment(o,amount,total){
  const left=round2(total-(o.paid||0)), amt=round2(Number(amount??left));
  if(!Number.isFinite(amt)||!(amt>0&&amt<=left))fail('实际收付金额必须大于零且不超过余额 '+left);
  o.paid=round2((o.paid||0)+amt);
  o.remainingAmount=round2(left-amt);
  o.status=o.remainingAmount?'部分结算':'已结算';
  return amt;
}
function grainSourceCheck(o) {
  const docs=o.docIds.map(activeGrain), confs=(o.confirmationIds||[]).map(id=>get('grainConfirmations',id));
  if(!docs.length||confs.some(c=>c?.status!=='已审核'||!o.docIds.includes(c.outDocId)||(c.confirmType==='customer'?'in':'out')!==o.dir)
    ||docs.some(d=>d.dir!==(confs.length?'out':o.dir)))fail('来源方向不一致或确认单失效，请分开结算',409);
  if(list('grainSettlements').some(x=>x.id!==o.id&&x.dir===o.dir&&x.status!=='已作废'&&x.docIds?.some(id=>o.docIds.includes(id))))fail('来源已被其他同方向结算单占用',409);
  const links=new Map(confs.map(c=>[c.id,c.outDocId]));
  for(const a of o.allocations||[]){
    if(links.size?(!links.has(a.confirmId)||a.outDocId&&links.get(a.confirmId)!==a.outDocId):(a.confirmId||a.outDocId&&!o.docIds.includes(a.outDocId)))fail('分摊与来源不符',409);
  }
  const paid=round2(sum(docs,d=>d.dir===o.dir?Number(d.paid||0):0));
  if(paid!==round2(o.prepaidAmount+(o.appliedAmount||0)))fail('来源已收付金额发生变化，请重新核对',409);
  return docs;
}
function grainPriceRows(rows,payer,weight){
  if(!rows.length)return;
  if(Math.abs(round3(sum(rows,a=>a.allocWeight)-weight))>0.001)fail('分摊重量与结算重量不符，请重新分摊');
  for(const a of rows){
    const p=payer||get('grainConfirmations',a.confirmId)?.freightPayer;
    if(p)a.freightPayer=p;
    const freight=p==='客户自付'?a.freightFee:['公司支付','无需运费'].includes(p)?0:-a.freightFee;
    a.settleAmount=round2(Math.max(0,round2(a.allocWeight*a.unitPrice)+freight-a.otherFee));
    if(!Number.isFinite(a.settleAmount))fail('分摊金额无效');
  }
}
function payGrainDoc(ctx, id, noTx=false) {
  const run=() => {
    const o = get('grainDocs', id) || fail('粮食单据不存在', 404);
    if (o.status === '已作废') fail('已作废单据不能结算');
    if((get('stockDocs',o.stockDocId)?.status!=='正常'||o.approval?.state&&o.approval.state!=='approved')&&!ctx.agBusinessConfirm)fail('须先由其他审批人员确认粮食单据',409);
  if(list('grainSettlements').some(x=>x.dir===o.dir&&x.docIds?.includes(id)&&x.status!=='已作废'))fail('已纳入汇总结算，请从结算单收付',409);
    const b = ctx.body || {};
    const unpaid = round2(o.totalAmount - (o.paid || 0));
    const amount = round2(Number(b.amount));
    if (!(amount > 0) || amount > unpaid + 0.001) fail(`结算金额需在 0 ~ ${unpaid} 之间`);
    const acct = pickAccount(b);
    o.paid = round2((o.paid || 0) + amount);
    const isOut = o.dir === 'out';
    const f = {
      id: uid(), date: isDate(b.date) ? b.date : today(), type: isOut ? 'income' : 'expense', category: isOut ? '粮食销售' : '农产品收购',
      amount, account: acct.id, method: acct.kind, ref: o.no,
      note: str(b.note, 200) || `${isOut ? '售粮收款' : '收粮结算'} · ${o.farmerName}`, operator: ctx.user.name
    };
    put('finance', f);
    put('grainDocs', o);
    audit(ctx, isOut ? '售粮结算收款' : '收粮结算付款', `${o.no} ¥${amount.toFixed(2)}`);
    return maskGrainDoc(ctx, o);
  };return noTx?run():tx(run);
}
function delGrainPay(ctx, id, fid) {
  return tx(() => {
    const o = get('grainDocs', id) || fail('粮食单据不存在', 404);
    const f = get('finance', fid) || fail('结算记录不存在', 404);
    if(list('grainSettlements').some(x=>x.dir===o.dir&&x.docIds?.includes(id)&&x.status!=='已作废'))fail('已纳入汇总结算，请从结算单收付',409);
    const expectCat = o.dir === 'out' ? '粮食销售' : '农产品收购';
    if (f.ref !== o.no || f.category !== expectCat) fail('记录不属于这张粮食单据', 400);
    o.paid = round2(Math.max(0, (o.paid || 0) - f.amount));
    del('finance', fid);
    put('grainDocs', o);
    audit(ctx, '删除粮食结算记录', `${o.no} ¥${f.amount.toFixed(2)}`);
    return maskGrainDoc(ctx, o);
  });
}
function voidGrainDoc(ctx, id) {
  return tx(() => {
    const o = get('grainDocs', id) || fail('粮食单据不存在', 404);
    if (o.status === '已作废') fail('单据已作废');
    if ((o.paid || 0) > 0) fail('已有结算记录，请先删除结算记录后再作废');
    if(['grainReturns','grainConfirmations','grainTransports','dryingSettlements','grainSettlements'].some(col=>list(col).some(x=>x.status!=='已作废'&&(x.outDocId===o.id||x.docId===o.id||x.docIds?.includes(o.id)))))fail('存在关联退货、运输、确认或结算单，不能作废',409);
    const reason = str((ctx.body || {}).reason, 200), isOut = o.dir === 'out';
    const sd = o.stockDocId ? get('stockDocs',o.stockDocId) : null;
    grainUndo(ctx,o,sd);
    if (sd && sd.status !== '已作废') {
      Object.assign(sd, { status: '已作废', voidBy: ctx.user.name, voidAt: new Date().toISOString(), voidReason: reason || ('关联粮食单 ' + o.no + ' 作废') });
      put('stockDocs', sd);
    }
    Object.assign(o, { status: '已作废', version:(o.version||0)+1, voidBy: ctx.user.name, voidAt: new Date().toISOString(), voidReason: reason });delete o.deferredPayment;if(o.approval)o.approval.state='void';
    put('grainDocs', o);
    audit(ctx, isOut ? '作废售粮单' : '作废收粮单', o.no + (reason ? ' ' + reason : ''));
    return maskGrainDoc(ctx, o);
  });
}
function deleteGrainDoc(ctx, id) {
  return tx(() => {
    const o = get('grainDocs', id) || fail('粮食单据不存在', 404);
    if (o.status !== '已作废') fail('只有已作废的粮食单据才能删除，请先作废', 409);
    if ((o.paid || 0) > 0) fail('该单据存在结算记录，不能删除', 409);
    if (['grainReturns', 'grainConfirmations', 'grainTransports', 'dryingSettlements', 'grainSettlements'].some(col => list(col).some(x => x.status !== '已作废' && (x.outDocId === o.id || x.docId === o.id || x.docIds?.includes(o.id))))) {
      fail('存在关联的退货、运输、确认或结算单，不能删除', 409);
    }
    if (list('grainDocs').some(x=>x.id!==id && (x.linkedInDocIds?.includes(id) || x.splits?.some(a=>a.refDocId===id))))
      fail('存在其他过磅单引用，不能删除',409);
    if (list('invoices').some(x=>x.orderKind==='grain' && x.orderId===id)) fail('已关联发票，不能删除',409);
    const sd = o.stockDocId && get('stockDocs',o.stockDocId);
    if (sd && (sd.status!=='已作废' || sd.srcOrderId!==id || sd.srcOrderKind!=='grain'))
      fail('关联库存单状态或来源异常，请先核对',409);
    const references = r => (r.kind==='grain' && r.id===id) || (r.kind==='stock' && sd && r.id===sd.id);
    if (list('contracts').some(c=>c.sourceLinks?.some(references)) || list('contractConfirmations').some(c=>c.sources?.some(references)))
      fail('已关联合同或业务确认单，不能删除',409);
    const files = list('documentFiles').filter(f=>
      (f.col==='grainDocs' && f.recordId===id) || (sd && f.col==='stockDocs' && f.recordId===sd.id));
    const removeImage = db.prepare('DELETE FROM images WHERE id=?');
    for (const f of files) {
      del('documentFiles',f.id);
      removeImage.run('doc_'+f.id);
    }
    if (sd) del('stockDocs',sd.id);
    del('grainDocs', id);
    audit(ctx, '删除作废粮食单', `${o.no} 库存单 ${sd?.no||'-'} 附件 ${files.length} 份 原作废原因 ${o.voidReason||'-'}`);
    return { ok: true };
  });
}
/* ---------- 报销：员工提交 → 审批（批准 / 驳回）→ 财务付款（按类别记支出流水，从资金账户扣）；付款可撤销 ---------- */
const EXP = { col: 'expenses', prefix: 'BX', title: '报销单' };
const ADV = { col: 'advances', prefix: 'JY', title: '备用金' };
const EXP_CATS = ['差旅', '交通费', '餐费', '住宿费', '办公费', '招待费', '通讯费', '其他支出'];
const EXP_IMG_MAX = 9;
const expAll = P => P.has('finance') || P.has('exp.approve');  // 能看全部报销单
const expPerm = ctx => ['expense', 'exp.approve', 'finance'].find(k => ctx.perms.has(k)) || 'expense';
const expIsApprover = (o, username) => !!(o && o.approval && Array.isArray(o.approval.steps) && o.approval.steps.some(s => (s.approvers || []).includes(username)));
const expCanView = (o, ctx) => !!(o && (expAll(ctx.perms) || o.creatorId === ctx.user.id || (Array.isArray(o.cc) && o.cc.includes(ctx.user.username)) || expIsApprover(o, ctx.user.username)));
function expStepPerm(ctx) {
  if (!enabledModules().includes('finance')) return 'exp.approve';
  if (ctx.perms.has('exp.approve')) return 'exp.approve';
  const o = get('expenses', ctx.params.id), step = o ? currentApprovalStep(o) : null;
  if (step && (step.approvers || []).includes(ctx.user.username)) return null;
  return 'exp.approve';
}
function expViewPerm(ctx) {
  if (!enabledModules().includes('finance')) return 'expense';
  if (ctx.perms.has('expense') || ctx.perms.has('exp.approve') || ctx.perms.has('finance')) return null;
  const o = get('expenses', ctx.params.id);
  if (expCanView(o, ctx)) return null;
  return 'expense';
}
function expGet(ctx, id) {
  const o = get('expenses', id) || fail('报销单不存在', 404);
  if (!expCanView(o, ctx)) fail('只能查看自己提交或与自己相关的报销单', 403);
  return o;
}
function cleanExpense(b) {
  const lines = (Array.isArray(b.lines) ? b.lines : []).filter(l => l && (str(l.category, 20) || Number(l.amount))).map((l, n) => {
    const category = str(l.category, 20) || fail(`第 ${n + 1} 行请填写报销类别`);
    if (AUTO_CATS.includes(category)) fail(`「${category}」是单据自动生成的科目，换一个类别`);
    const amount = round2(Number(l.amount));
    if (!(amount > 0) || amount > 1e8) fail(`第 ${n + 1} 行金额需大于 0`);
    return { category, amount, note: str(l.note, 100) };
  });
  if (!lines.length) fail('请至少填写一行报销明细');
  if (lines.length > 30) fail('报销明细最多 30 行');
  const date = isDate(b.date) ? b.date : today();
  if (date > today()) fail('报销日期不能晚于今天');
  const amount = round2(sum(lines, l => l.amount));
  const applicant = str(b.applicant, 32) || fail('请填写报销人');
  const expUser = resolvePersonUser('', applicant);
  const dept = str(b.dept, 32) || (expUser ? userDept(expUser) : ((list('employees').find(e => e.name === applicant) || {}).dept || ''));
  const advanceId = str(b.advanceId, 64);
  let advanceOffset = 0;
  if (advanceId) {
    const a = get('advances', advanceId) || fail('备用金单不存在', 404);
    if (!['已发放', '部分核销'].includes(a.status)) fail('这张备用金还没有发放或已经核销完');
    const samePerson = a.applicant === applicant || (expUser && ((a.applicantUserId && a.applicantUserId === expUser.id) || (a.applicantUsername && a.applicantUsername === expUser.username)));
    if (a.applicant && !samePerson) fail('备用金领用人和报销人不一致');
    advanceOffset = round2(Number(b.advanceOffset || 0));
    if (!(advanceOffset > 0)) fail('请填写冲抵备用金的金额');
    if (advanceOffset > amount + 0.001) fail('冲抵金额不能超过报销金额');
    if (advanceOffset > advRemaining(a) + 0.001) fail(`这张备用金只剩 ${advRemaining(a).toFixed(2)} 可冲抵`);
  }
  const flow = getMeta('settings', {}).expenseFlow || {};
  const defCc = Array.isArray(flow.cc) ? flow.cc : [];
  const allowCustomCc = flow.allowCustomCc !== false;
  const userCc = (Array.isArray(b.cc) ? b.cc : String(b.cc || '').split(/[,，\s]+/)).map(x => String(x).trim()).filter(Boolean);
  const cc = [...new Set(allowCustomCc ? [...defCc, ...userCc] : defCc)].slice(0, 20);
  return { date, applicant, dept, project: str(b.project, 80), reason: str(b.reason, 300) || fail('请填写报销事由'),
    lines, amount, advanceId: advanceId || '', advanceOffset, cc };
}
function buildExpenseApproval(v, user) {
  const flow = getMeta('settings', {}).expenseFlow || {};
  const namesOf = x => (Array.isArray(x) ? x : String(x || '').split(/[,，\s]+/)).map(s => String(s).trim()).filter(Boolean);
  const modes = flow.modes || {};
  const step = (name, who, modeKey) => {
    const names = [...new Set(namesOf(who))].filter(n => n !== user.username);
    return names.length ? { name, approvers: names, mode: modes[modeKey] === 'any' ? 'any' : 'all', status: '待审批', acted: [] } : null;
  };
  const steps = [];
  const head = step('部门负责人', flow.deptHeads && flow.deptHeads[v.dept], 'dept');
  if (head) steps.push(head);
  const fin = step('财务', flow.finance, 'finance');
  if (fin) steps.push(fin);
  const threshold = Number(flow.gmThreshold) || 0;
  if (!threshold || v.amount >= threshold) {
    const gm = step('总经理', flow.gm, 'gm');
    if (gm) steps.push(gm);
  }
  if (!steps.length) return { steps: [{ name: '审批', approvers: [], mode: 'any', status: '待审批', acted: [] }], current: 0, fallback: true };
  return { steps, current: 0 };
}
function createExpense(ctx) {
  return tx(() => {
    const v = cleanExpense(ctx.body);
    const o = { id: uid(), no: nextNo(EXP), ...v, status: '待审批', imgs: [], payImgs: [], approval: buildExpenseApproval(v, ctx.user),
      creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString(), time: hhmm() };
    put('expenses', o); audit(ctx, '提交报销', `${o.no} ${o.applicant} ${o.amount}`);
    return o;
  });
}
function saveExpense(ctx, id) {
  return tx(() => {
    const o = expGet(ctx, id);
    if (!['待审批', '已驳回', '已撤回'].includes(o.status)) fail(`报销单已${o.status.replace('已', '')}，不能再修改${o.status === '已批准' ? '（可以请审批人驳回后再改）' : ''}`);
    if (o.creatorId !== ctx.user.id && !ctx.perms.has('finance')) fail('只能修改自己提交的报销单', 403);
    const v = cleanExpense(ctx.body);
    Object.assign(o, v, { status: '待审批', approval: buildExpenseApproval(v, ctx.user), payImgs: [], editor: ctx.user.name, editedAt: new Date().toISOString() });
    delete o.approver; delete o.approvedAt; delete o.rejectReason; delete o.withdrawnAt; delete o.withdrawnBy;
    put('expenses', o); audit(ctx, '修改报销', `${o.no} ${o.amount}`);
    return o;
  });
}
function approveExpense(ctx, id, pass) {
  return tx(() => {
    const o = get('expenses', id) || fail('报销单不存在', 404);
    if (o.creatorId === ctx.user.id && ctx.user.role !== 'admin') fail('不能审批自己提交的报销单，请由其他审批人处理', 403);
    if (o.status !== '待审批') fail(`报销单当前状态为「${o.status}」，不能审批`);
    const ap = o.approval;
    if (!ap || !Array.isArray(ap.steps) || !ap.steps.length) {
      if (pass) Object.assign(o, { status: '已批准', approver: ctx.user.name, approvedAt: new Date().toISOString() });
      else Object.assign(o, { status: '已驳回', approver: ctx.user.name, approvedAt: new Date().toISOString(), rejectReason: str(ctx.body.reason, 200) || fail('请填写驳回原因') });
      put('expenses', o); audit(ctx, pass ? '批准报销' : '驳回报销', o.no + (pass ? '' : ' ' + o.rejectReason));
      return o;
    }
    const step = ap.steps[ap.current] || fail('审批流程已结束');
    const me = ctx.user.username;
    const allowed = ctx.user.role === 'admin' || (step.approvers || []).includes(me) || (!(step.approvers || []).length && ctx.perms.has('exp.approve'));
    if (!allowed) fail('当前审批节点不是你，不能处理', 403);
    step.acted = Array.isArray(step.acted) ? step.acted : [];
    if (step.acted.some(x => x.by === me)) fail('这一步你已经处理过了');
    const comment = str(ctx.body.comment || ctx.body.reason, 300);
    step.acted.push({ by: me, name: ctx.user.name, at: new Date().toISOString(), pass: !!pass, comment });
    if (!pass) {
      Object.assign(o, { status: '已驳回', approver: ctx.user.name, approvedAt: new Date().toISOString(),
        rejectReason: comment || fail('请填写驳回原因') });
      step.status = '已驳回';
    } else {
      const passed = step.acted.filter(x => x.pass).length;
      const need = (step.approvers || []).length || 1;
      const done = step.mode === 'any' ? passed >= 1 : passed >= need;
      if (!done) step.status = '审批中';
      else {
        step.status = '已通过'; ap.current++;
        if (ap.current >= ap.steps.length) {
          o.status = '已批准';
          o.approver = ap.steps.map(s => (s.acted || []).filter(x => x.pass).map(x => x.name).join('、')).filter(Boolean).join(' → ');
          o.approvedAt = new Date().toISOString();
        }
      }
    }
    put('expenses', o); audit(ctx, pass ? '批准报销' : '驳回报销', o.no + (pass ? '' : ' ' + o.rejectReason));
    return o;
  });
}
/* ---------- 审批增强：加签 / 转交 / 催办 / 抄送 / 撤回（仿钉钉会签） ---------- */
function currentApprovalStep(o) {
  const ap = o.approval;
  return ap && Array.isArray(ap.steps) && ap.steps.length ? ap.steps[ap.current] || null : null;
}
function canApproveStep(ctx, step) {
  const me = ctx.user.username;
  return ctx.user.role === 'admin' || (step.approvers || []).includes(me) || (!(step.approvers || []).length && ctx.perms.has('exp.approve'));
}
function addExpenseSigner(ctx, id) {
  return tx(() => {
    const o = get('expenses', id) || fail('报销单不存在', 404);
    if (o.status !== '待审批') fail(`报销单当前状态为「${o.status}」，不能加签`);
    const ap = o.approval, step = currentApprovalStep(o) || fail('审批流程已结束');
    if (!canApproveStep(ctx, step)) fail('只有当前审批人可以加签', 403);
    const who = str(ctx.body.who, 32) || fail('请选择加签人');
    const u = S.userByName.get(who) || fail('没有这个账号');
    if (who === ctx.user.username) fail('不能加签给自己');
    if ((step.approvers || []).includes(who)) fail('这个人已经在当前节点里了');
    const pos = ctx.body.position === 'before' ? 'before' : 'after';
    const ns = { name: '加签 · ' + u.name, approvers: [who], mode: 'all', status: '待审批', acted: [], added: true };
    if (pos === 'before') ap.steps.splice(ap.current, 0, ns);
    else ap.steps.splice(ap.current + 1, 0, ns);
    (ap.log = ap.log || []).push({ type: 'addsigner', by: ctx.user.name, to: u.name, position: pos, at: new Date().toISOString() });
    put('expenses', o);
    audit(ctx, '审批加签', `${o.no} → ${u.name}（${pos === 'before' ? '前加签' : '后加签'}）`);
    return o;
  });
}
function transferExpense(ctx, id) {
  return tx(() => {
    const o = get('expenses', id) || fail('报销单不存在', 404);
    if (o.status !== '待审批') fail(`报销单当前状态为「${o.status}」，不能转交`);
    const ap = o.approval, step = currentApprovalStep(o) || fail('审批流程已结束');
    if (!canApproveStep(ctx, step)) fail('只有当前审批人可以转交', 403);
    const me = ctx.user.username;
    if (!(step.approvers || []).includes(me)) fail('当前节点里没有你，不能转交（管理员代审请直接同意/驳回）');
    if ((step.acted || []).some(x => x.by === me)) fail('这一步你已经处理过了，不能再转交');
    const to = str(ctx.body.to, 32) || fail('请选择转交人');
    const u = S.userByName.get(to) || fail('没有这个账号');
    if (to === me) fail('不能转交给自己');
    if ((step.approvers || []).includes(to)) fail('这个人已经在当前审批节点里了，不能重复转交');
    if ((step.acted || []).some(x => x.by === to)) fail('这个人已经审批过当前节点，不能再转交给他');
    step.approvers = [...new Set((step.approvers || []).filter(x => x !== me).concat(to))];
    (ap.log = ap.log || []).push({ type: 'transfer', by: ctx.user.name, to: u.name, at: new Date().toISOString() });
    put('expenses', o);
    audit(ctx, '审批转交', `${o.no} → ${u.name}`);
    return o;
  });
}
function urgeExpense(ctx, id) {
  return tx(() => {
    const o = get('expenses', id) || fail('报销单不存在', 404);
    if (o.status !== '待审批') fail('只有审批中的单据可以催办');
    if (o.creatorId !== ctx.user.id && ctx.user.role !== 'admin') fail('只有提交人可以催办', 403);
    const ap = o.approval || {};
    const last = (ap.urges || []).filter(x => x.by === ctx.user.username).pop();
    if (last && Date.now() - new Date(last.at).getTime() < 10 * 60e3) fail('10 分钟内已经催过了，请稍后再试');
    (ap.urges = ap.urges || []).push({ by: ctx.user.username, name: ctx.user.name, at: new Date().toISOString() });
    o.approval = ap;
    put('expenses', o);
    audit(ctx, '催办审批', o.no);
    return o;
  });
}
function withdrawExpense(ctx, id) {
  return tx(() => {
    const o = get('expenses', id) || fail('报销单不存在', 404);
    if (o.creatorId !== ctx.user.id && ctx.user.role !== 'admin') fail('只有提交人可以撤回', 403);
    if (o.status !== '待审批') fail(`报销单当前状态为「${o.status}」，不能撤回`);
    Object.assign(o, { status: '已撤回', withdrawnAt: new Date().toISOString(), withdrawnBy: ctx.user.name });
    put('expenses', o);
    audit(ctx, '撤回报销', o.no);
    return o;
  });
}
const advRemaining = a => round2((a.amount || 0) - (a.used || 0) - (a.returned || 0));
function advIsOwner(a, ctx) {
  if (!a || !ctx || !ctx.user) return false;
  if (a.creatorId === ctx.user.id) return true;
  if (a.applicantUserId && a.applicantUserId === ctx.user.id) return true;
  if (a.applicantUsername && a.applicantUsername === ctx.user.username) return true;
  if (!a.applicantUserId && a.applicant) {
    if (a.applicant === ctx.user.name || a.applicant === ctx.user.username) return true;
    const emp = list('employees').find(e => e.userId === ctx.user.id);
    if (emp && emp.name === a.applicant) return true;
  }
  return false;
}
function advGet(ctx, id) {
  const a = get('advances', id) || fail('备用金单不存在', 404);
  if (!expAll(ctx.perms) && !advIsOwner(a, ctx)) fail('只能查看自己的备用金', 403);
  return a;
}
function cleanAdvance(b) {
  const date = isDate(b.date) ? b.date : today();
  if (date > today()) fail('领用日期不能晚于今天');
  const amount = round2(Number(b.amount));
  if (!(amount > 0)) fail('备用金金额需大于 0');
  const rawUid = str(b.applicantUserId, 64);
  let applicant = str(b.applicant, 32);
  const u = resolvePersonUser(rawUid, applicant);
  if (rawUid && u) applicant = u.name;
  else if (!applicant && u) applicant = u.name;
  if (!applicant) fail('请填写领用人');
  const dept = str(b.dept, 32) || (u ? userDept(u) : ((list('employees').find(e => e.name === applicant) || {}).dept || ''));
  return { date, applicant, applicantUserId: u ? u.id : '', applicantUsername: u ? u.username : '', dept,
    amount, purpose: str(b.purpose, 300) || fail('请填写用途'), note: str(b.note, 300) };
}
function createAdvance(ctx) {
  return tx(() => {
    const v = cleanAdvance(ctx.body);
    const a = { id: uid(), no: nextNo(ADV), ...v, status: '待审批', used: 0, returned: 0, expenseIds: [],
      creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString(), time: hhmm() };
    put('advances', a); audit(ctx, '申请备用金', `${a.no} ${a.applicant} ${a.amount}`);
    return a;
  });
}
function saveAdvance(ctx, id) {
  return tx(() => {
    const a = advGet(ctx, id);
    if (!['待审批', '已驳回'].includes(a.status)) fail(`备用金当前状态为「${a.status}」，不能修改`);
    if (a.creatorId !== ctx.user.id && !ctx.perms.has('finance')) fail('只能修改自己提交的备用金', 403);
    Object.assign(a, cleanAdvance(ctx.body), { status: '待审批' });
    delete a.approver; delete a.approvedAt; delete a.rejectReason;
    put('advances', a); audit(ctx, '修改备用金', `${a.no} ${a.amount}`);
    return a;
  });
}
function approveAdvance(ctx, id, pass) {
  return tx(() => {
    const a = get('advances', id) || fail('备用金单不存在', 404);
    if (a.status !== '待审批') fail(`备用金当前状态为「${a.status}」，不能审批`);
    if (pass) Object.assign(a, { status: '已批准', approver: ctx.user.name, approvedAt: new Date().toISOString() });
    else Object.assign(a, { status: '已驳回', approver: ctx.user.name, approvedAt: new Date().toISOString(), rejectReason: str(ctx.body.reason, 200) || fail('请填写驳回原因') });
    put('advances', a); audit(ctx, pass ? '批准备用金' : '驳回备用金', a.no);
    return a;
  });
}
function payAdvance(ctx, id) {
  return tx(() => {
    const a = get('advances', id) || fail('备用金单不存在', 404), b = ctx.body;
    if (a.status !== '已批准') fail(`备用金当前状态为「${a.status}」，不能发放`);
    const date = isDate(b.date) ? b.date : today();
    if (date > today()) fail('发放日期不能晚于今天');
    const acc = pickAccount(b);
    const finId = uid();
    // 备用金发放属内部资金移动：扣减资金账户，但不计入经营费用报表（nonExpense: true）
    put('finance', { id: finId, date, type: 'expense', category: '备用金发放', nonExpense: true, amount: a.amount, account: acc.id, method: acc.kind, ref: a.no, note: str(`备用金发放 · ${a.applicant}：${a.purpose || ''}`, 200), operator: ctx.user.name });
    Object.assign(a, { status: '已发放', payer: ctx.user.name, paidAt: new Date().toISOString(), payDate: date, account: acc.id, payFinanceId: finId });
    put('advances', a); audit(ctx, '发放备用金', `${a.no} ${a.amount} ${acc.name}`);
    return a;
  });
}
function returnAdvance(ctx, id) {
  return tx(() => {
    const a = get('advances', id) || fail('备用金单不存在', 404);
    if (!['已发放', '部分核销'].includes(a.status)) fail(`备用金当前状态为「${a.status}」，不能退回`);
    const amount = round2(Number(ctx.body.amount));
    if (!(amount > 0)) fail('退回金额需大于 0');
    if (amount > advRemaining(a) + 0.001) fail('退回金额不能超过未核销余额');
    const acc = pickAccount(ctx.body.account ? ctx.body : { account: a.account });
    put('finance', { id: uid(), date: isDate(ctx.body.date) ? ctx.body.date : today(), type: 'income', category: '备用金退回', nonExpense: true, amount, account: acc.id, method: acc.kind, ref: a.no, note: str(`备用金退回 · ${a.applicant}`, 200), operator: ctx.user.name });
    a.returned = round2((a.returned || 0) + amount);
    a.status = advRemaining(a) <= 0.001 ? '已核销' : '部分核销';
    a.returnedAt = new Date().toISOString();
    put('advances', a); audit(ctx, '退回备用金', `${a.no} ${amount}`);
    return a;
  });
}
function voidAdvance(ctx, id) {
  return tx(() => {
    const a = advGet(ctx, id);
    if (a.creatorId !== ctx.user.id && !ctx.perms.has('finance') && !ctx.perms.has('exp.approve')) fail('只能作废自己提交的备用金', 403);
    if (a.status === '已作废') fail('备用金单已作废');
    if (['已发放', '部分核销', '已核销'].includes(a.status)) fail('已发放的备用金不能作废');
    a.status = '已作废'; a.voidBy = ctx.user.name; a.voidAt = new Date().toISOString();
    put('advances', a); audit(ctx, '作废备用金', a.no);
    return a;
  });
}
// 付款：同一类别合并成一笔支出流水（科目 = 报销类别），关联单号 = 报销单号；有审批权限的可以从「待审批」直接批准并付款
function payExpense(ctx, id) {
  return tx(() => {
    const o = get('expenses', id) || fail('报销单不存在', 404), b = ctx.body;
    if (o.status === '待审批' && ctx.perms.has('exp.approve') && (!o.approval || !o.approval.steps || !o.approval.steps.length || o.approval.fallback)) {
      if (o.creatorId === ctx.user.id && ctx.user.role !== 'admin') fail('不能审批自己提交的报销单，请先由其他审批人批准', 403);
      Object.assign(o, { approver: ctx.user.name, approvedAt: new Date().toISOString() });
    }
    else if (o.status !== '已批准') fail(o.status === '待审批' ? '报销单还没审批，审批通过后才能付款' : `报销单当前状态为「${o.status}」，不能付款`);
    const date = isDate(b.date) ? b.date : today();
    if (date > today()) fail('付款日期不能晚于今天');
    const a = pickAccount(b), cats = {};
    o.lines.forEach(l => { cats[l.category] = round2((cats[l.category] || 0) + l.amount); });
    const advRec = (o.advanceId && o.advanceOffset > 0) ? (get('advances', o.advanceId) || fail('备用金单不存在，不能冲抵')) : null;
    // 兼容历史旧版备用金：只有发放时已扣过资金账户（有 payFinanceId 或关联发放流水）的备用金才把冲抵部分记为 nonCash
    const advPaidCash = !!(advRec && (advRec.payFinanceId || list('finance').some(f => f.ref === advRec.no && f.category === '备用金发放')));
    const offsetAmt = (advRec && advPaidCash) ? round2(Math.min(o.amount, o.advanceOffset)) : 0;
    const cashPay = round2(Math.max(0, o.amount - offsetAmt));
    const entries = Object.entries(cats);
    if (offsetAmt <= 0) {
      for (const [category, amount] of entries)
        put('finance', { id: uid(), date, type: 'expense', category, amount, account: a.id, method: a.kind, note: str(`报销 ${o.applicant}：${o.reason}`, 200), ref: o.no, exp: o.id, operator: ctx.user.name });
    } else {
      // 冲抵备用金部分记为 nonCash 费用（备用金发放时已扣资金账户），仅实际补付差额扣减本次所选资金账户
      let cashLeft = cashPay;
      entries.forEach(([category, amount], idx) => {
        const cAmt = idx === entries.length - 1 ? round2(Math.max(0, cashLeft)) : round2(Math.min(cashLeft, amount * (cashPay / (o.amount || 1))));
        cashLeft = round2(cashLeft - cAmt);
        const ncAmt = round2(Math.max(0, amount - cAmt));
        if (cAmt > 0) put('finance', { id: uid(), date, type: 'expense', category, amount: cAmt, account: a.id, method: a.kind, note: str(`报销 ${o.applicant}：${o.reason}（实付）`, 200), ref: o.no, exp: o.id, operator: ctx.user.name });
        if (ncAmt > 0) put('finance', { id: uid(), date, type: 'expense', category, amount: ncAmt, account: a.id, method: a.kind, nonCash: true, note: str(`报销 ${o.applicant}：${o.reason}（备用金冲抵）`, 200), ref: o.no, exp: o.id, operator: ctx.user.name });
      });
    }
    if (o.advanceId && o.advanceOffset > 0) {
      const adv = get('advances', o.advanceId) || fail('备用金单不存在，不能冲抵');
      if (!['已发放', '部分核销'].includes(adv.status)) fail('备用金已核销或状态不正确，不能冲抵');
      if (o.advanceOffset > advRemaining(adv) + 0.001) fail('备用金余额不足，不能冲抵');
      adv.used = round2((adv.used || 0) + o.advanceOffset);
      adv.expenseIds = [...new Set([...(adv.expenseIds || []), o.id])];
      adv.status = advRemaining(adv) <= 0.001 ? '已核销' : '部分核销';
      put('advances', adv);
      o.advanceApplied = true;
    }
    Object.assign(o, { status: '已付款', payer: ctx.user.name, paidAt: new Date().toISOString(), payDate: date, account: a.id });
    put('expenses', o); audit(ctx, '报销付款', `${o.no} ${o.amount} ${a.name}`);
    return o;
  });
}
function unpayExpense(ctx, id) {
  return tx(() => {
    const o = get('expenses', id) || fail('报销单不存在', 404);
    if (o.status !== '已付款') fail('报销单还没付款');
    list('finance').filter(f => f.exp === o.id).forEach(f => del('finance', f.id));
    if (o.advanceId && o.advanceApplied) {
      const adv = get('advances', o.advanceId);
      if (adv) {
        adv.used = round2(Math.max(0, (adv.used || 0) - (o.advanceOffset || 0)));
        adv.expenseIds = (adv.expenseIds || []).filter(x => x !== o.id);
        adv.status = advRemaining(adv) <= 0.001 ? '已核销' : (adv.used > 0 || adv.returned > 0 ? '部分核销' : '已发放');
        put('advances', adv);
      }
    }
    Object.assign(o, { status: '已批准' }); delete o.payer; delete o.paidAt; delete o.payDate; delete o.account;
    delete o.advanceApplied;
    put('expenses', o); audit(ctx, '撤销报销付款', `${o.no} ${o.amount}`);
    return o;
  });
}
function voidExpense(ctx, id) {
  return tx(() => {
    const o = expGet(ctx, id);
    if (o.status === '已作废') fail('报销单已作废');
    if (o.status === '已付款') fail('已付款的报销单要先「撤销付款」才能作废');
    const mine = o.creatorId === ctx.user.id && ['待审批', '已驳回'].includes(o.status);
    if (!mine && !expAll(ctx.perms)) fail('已批准的报销单只有审批人或财务能作废', 403);
    Object.assign(o, { status: '已作废', voidBy: ctx.user.name, voidAt: new Date().toISOString(), voidReason: str(ctx.body.reason, 200) });
    put('expenses', o); audit(ctx, '作废报销', o.no);
    return o;
  });
}
// 附件（发票、小票照片）：存在 images 表，id = bx_报销单id_序号，随备份一起走
function addExpenseImage(ctx, id) {
  const m = /^data:image\/[a-z+]+;base64,([A-Za-z0-9+/=]+)$/.exec(String(ctx.body.data || '')) || fail('图片格式不正确');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > IMG_MAX) fail('图片太大（最大 800 KB），请换一张或压缩后再传');
  const mime = imgMime(buf) || fail('只支持 JPG、PNG、WebP 图片');
  return tx(() => {
    const o = expGet(ctx, id);
    if (o.creatorId !== ctx.user.id && !expAll(ctx.perms)) fail('只能修改自己提交的报销单附件', 403);
    if (o.status === '已作废' || o.status === '已付款') fail(`报销单已${o.status.replace('已', '')}，不能再加附件`);
    const imgs = o.imgs || [];
    if (imgs.length >= EXP_IMG_MAX) fail(`每张报销单最多 ${EXP_IMG_MAX} 张附件`);
    const k = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    db.prepare('INSERT OR REPLACE INTO images (id, mime, data, updated_at) VALUES (?, ?, ?, ?)').run(`bx_${o.id}_${k}`, mime, buf, new Date().toISOString());
    o.imgs = [...imgs, k]; put('expenses', o);
    return { imgs: o.imgs };
  });
}
function delExpenseImage(ctx, id, k) {
  return tx(() => {
    const o = expGet(ctx, id);
    if (o.creatorId !== ctx.user.id && !expAll(ctx.perms)) fail('只能修改自己提交的报销单附件', 403);
    if (o.status === '已作废' || o.status === '已付款') fail(`报销单已${o.status.replace('已', '')}，不能再删附件`);
    if (!(o.imgs || []).includes(k)) fail('附件不存在', 404);
    db.prepare('DELETE FROM images WHERE id = ?').run(`bx_${o.id}_${k}`);
    o.imgs = o.imgs.filter(x => x !== k); put('expenses', o);
    return { imgs: o.imgs };
  });
}
function getExpenseImage(ctx, id, k) {
  const o = expGet(ctx, id);
  if (!(o.imgs || []).includes(k)) fail('附件不存在', 404);
  const r = db.prepare('SELECT mime, data FROM images WHERE id = ?').get(`bx_${o.id}_${k}`) || fail('附件不存在', 404);
  return { [RAW]: { type: r.mime, body: Buffer.from(r.data) } };
}
// 付款回单：付款后由财务上传，和发票 / 小票附件分开，打印时单独带出
function addExpensePayImage(ctx, id) {
  const m = /^data:image\/[a-z+]+;base64,([A-Za-z0-9+/=]+)$/.exec(String(ctx.body.data || '')) || fail('图片格式不正确');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > IMG_MAX) fail('图片太大（最大 800 KB），请换一张或压缩后再传');
  const mime = imgMime(buf) || fail('只支持 JPG、PNG、WebP 图片');
  return tx(() => {
    const o = expGet(ctx, id);
    if (o.status !== '已付款') fail('付款后才能上传付款回单');
    const imgs = o.payImgs || [];
    if (imgs.length >= EXP_IMG_MAX) fail(`每张报销单最多 ${EXP_IMG_MAX} 张付款回单`);
    const k = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    db.prepare('INSERT OR REPLACE INTO images (id, mime, data, updated_at) VALUES (?, ?, ?, ?)').run(`py_${o.id}_${k}`, mime, buf, new Date().toISOString());
    o.payImgs = [...imgs, k]; put('expenses', o);
    return { payImgs: o.payImgs };
  });
}
function delExpensePayImage(ctx, id, k) {
  return tx(() => {
    const o = expGet(ctx, id);
    if (!(o.payImgs || []).includes(k)) fail('付款回单不存在', 404);
    db.prepare('DELETE FROM images WHERE id = ?').run(`py_${o.id}_${k}`);
    o.payImgs = o.payImgs.filter(x => x !== k); put('expenses', o);
    return { payImgs: o.payImgs };
  });
}
function getExpensePayImage(ctx, id, k) {
  const o = expGet(ctx, id);
  if (!(o.payImgs || []).includes(k)) fail('付款回单不存在', 404);
  const r = db.prepare('SELECT mime, data FROM images WHERE id = ?').get(`py_${o.id}_${k}`) || fail('付款回单不存在', 404);
  return { [RAW]: { type: r.mime, body: Buffer.from(r.data) } };
}
function backup() {
  const data = {};
  COLS.forEach(c => { data[c] = list(c); });
  data.images = db.prepare('SELECT id, mime, data FROM images').all().map(r => ({ id: r.id, mime: r.mime, data: Buffer.from(r.data).toString('base64') }));
  data.costLayers = db.prepare('SELECT id, product_id, wh, date, qty, unit, ref, created_at FROM cost_layers').all();
  data.ecommerce = ecommerceBackup();
  data.projectManagement = pmBackup();
  data.openApi = openApi?.backup();
  data.ecommerceAnalytics = ecommerceAnalytics?.backup();
  const roles = db.prepare('SELECT id, name, perms, created_at FROM roles').all();
  return { app: 'XERP', version: VERSION, legacyCategories: [...new Set([...(getMeta('settings',{}).categories||[]),...data.products.map(p=>p.category)].filter(v=>{if(!v||typeof v!=='string'||v.length>500)return false;try{categoryName(v);return false;}catch{return true;}}))], exportedAt: new Date().toISOString(), settings: getMeta('settings', {}), counters: getMeta('counters', {}), roles, data };
}
function restore(ctx) {
  const b = ctx.body || {};
  const src = b.data && typeof b.data === 'object' && !Array.isArray(b.data) ? b.data : b;  // 同时兼容单机版备份
  if (!Array.isArray(src.products) || !Array.isArray(src.sales)) fail('备份文件格式不正确');
  const required=b.version===VERSION?COLS:['products','sales','purchases','stockDocs','customers','suppliers','finance','warehouses'];
  const missing=required.filter(k=>!Array.isArray(src[k]));
  if(missing.length)fail('备份缺少数据表：'+missing.join('、')+'，请使用原版本完整备份');
  for(const k of COLS){
    if(!Array.isArray(src[k])){if(S.list.all(k).length)fail('旧备份未覆盖当前数据：'+k);continue;}
    if(src[k].some(r=>!r||typeof r!=='object'||!r.id)||new Set(src[k].map(r=>String(r.id))).size!==src[k].length)fail('备份记录缺失或重复：'+k);
  }
  const legacy=new Set(b.legacyCategories||[]);
  fs.mkdirSync(BACKUP_DIR,{recursive:true});
  const rollback=path.join(BACKUP_DIR,'pre-restore-'+Date.now()+'.db');
  db.prepare('VACUUM INTO ?').run(rollback);pmSnapshotFiles(rollback);
  tx(() => {
    for(const p of src.products)if(p.category!=null&&!legacy.has(p.category))p.category=categoryName(p.category,true);
    writeAll(src);
    if (b.settings && typeof b.settings === 'object' && !Array.isArray(b.settings)) {
      const cur = getMeta('settings', {}), inc = sanitizePrintSettings(b.settings), next = { ...cur };
      if (typeof inc.company === 'string' && inc.company.trim()) next.company = str(inc.company, 100);
      if (Array.isArray(inc.modules)) next.modules = inc.modules.filter(m => typeof m === 'string' && /^[a-z0-9_.-]{1,32}$/i.test(m));
      if (inc.docApprove && typeof inc.docApprove === 'object') next.docApprove = { in: !!inc.docApprove.in, out: !!inc.docApprove.out };
      if (inc.orderApprove && typeof inc.orderApprove === 'object') {
        const pOn = 'purchase' in inc.orderApprove ? !!inc.orderApprove.purchase : true;
        const sOn = 'sales' in inc.orderApprove ? !!inc.orderApprove.sales : !!inc.salesApproval;
        next.orderApprove = { purchase: pOn, sales: sOn };
        next.salesApproval = sOn;
      } else if ('salesApproval' in inc) {
        next.salesApproval = !!inc.salesApproval;
      }
      if (inc.costMethod === 'avg' || inc.costMethod === 'fifo') next.costMethod = inc.costMethod;
      const tol = inc.overTolerancePct != null ? inc.overTolerancePct : (inc.overTolerance != null ? inc.overTolerance : inc.overTol);
      if (Number.isFinite(+tol) && +tol >= 0 && +tol <= 100) {
        next.overTolerancePct = round2(+tol);
        if (inc.overTolerance !== undefined) next.overTolerance = next.overTolerancePct;
      }
      if (inc.printTpl && typeof inc.printTpl === 'object') next.printTpl = inc.printTpl;
      if (inc.printTplList && typeof inc.printTplList === 'object') next.printTplList = inc.printTplList;
      if (inc.printTplActive && typeof inc.printTplActive === 'object') next.printTplActive = inc.printTplActive;
      if (Array.isArray(inc.categories)) next.categories = categoryPaths(inc.categories,legacy);
      if(next.categories?.length>1000)fail('商品分类最多 1000 个（含父级）');
      if (Array.isArray(inc.departments)) next.departments = inc.departments.map(x => str(x, 40)).filter(Boolean).slice(0, 200);
      if (Array.isArray(inc.expCats)) next.expCats = inc.expCats.map(x => str(x, 40)).filter(Boolean).slice(0, 100);
      const eflow = inc.expenseFlow || inc.expFlow;
      if (eflow && typeof eflow === 'object') next.expenseFlow = eflow;
      if (inc.purchaseFlow && typeof inc.purchaseFlow === 'object') next.purchaseFlow = cleanPurchaseFlow(inc.purchaseFlow);
      if (inc.bomCols && typeof inc.bomCols === 'object') next.bomCols = inc.bomCols;
      if (typeof inc.tiandituKey === 'string') next.tiandituKey = str(inc.tiandituKey, 128);
      if(inc.currency){try{next.currency=FX.clean(inc.currency);}catch(e){fail(e.message);}}else delete next.currency;
      next.legacySalesPHP=!!next.currency&&inc.legacySalesPHP===true;
      next.agriApproval={farm:inc.agriApproval?.farm!==false,grain:inc.agriApproval?.grain!==false};
      next.purchaseRequestFlow=cleanPurchaseSteps(inc.purchaseRequestFlow||[]);
      next.hideStockDocPrice=!!inc.hideStockDocPrice;
      next.allowExpiredBatchSale = inc.allowExpiredBatchSale === true;
      for(const k of ['allowNegativeStock','defaultUnit','defaultWh','inventoryMode','pricePrecision','stockWarning','printSettings'])if(Object.hasOwn(inc,k)&&['string','number','boolean'].includes(typeof inc[k]))next[k]=inc[k];
      setMeta('settings', next);
    }
    if (fifoOn() && !Array.isArray(src.costLayers)) {
      for (const p of list('products')) rebuildCostLayers(p);
    }
    if (Array.isArray(b.roles)) {
      const insRole = db.prepare('INSERT OR REPLACE INTO roles (id, name, perms, created_at) VALUES (?, ?, ?, ?)');
      for (const r of b.roles) {
        if (!r || typeof r.id !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(r.id)) continue;
        const name = str(r.name, 40); if (!name) continue;
        const perms = typeof r.perms === 'string' ? r.perms : JSON.stringify(Array.isArray(r.perms) ? r.perms : []);
        insRole.run(r.id, name, perms, str(r.created_at, 40) || new Date().toISOString());
      }
    }
    ecommerceAnalytics?.restoreData(src.ecommerceAnalytics, { forceClearAnalytics: !!b.forceClearAnalytics });
    setMeta('counters', b.counters && typeof b.counters === 'object' && !Array.isArray(b.counters) ? b.counters : {});
    audit(ctx, '导入备份', `商品 ${src.products.length}，销售单 ${src.sales.length}`);
  });
}
// Read metadata from the frozen database, never from a later live state.
function snapshotWorker() {
  const {workerData:{file,source,folder,maxBytes}}=require('node:worker_threads');
  const fs=require('node:fs'),crypto=require('node:crypto'),path=require('node:path');
  const {DatabaseSync}=require('node:sqlite');
  const live=new DatabaseSync(source,{readOnly:true});
  try {
    live.exec('PRAGMA busy_timeout=5000');
    live.prepare('VACUUM INTO ?').run(file);
  } finally {live.close();}
  const snap=new DatabaseSync(file);
  try {
    const files=snap.prepare('SELECT data FROM project_file_objects').all().map(row=>JSON.parse(row.data));
    if(maxBytes&&fs.statSync(file).size+files.reduce((n,f)=>n+f.size,0)>maxBytes)throw Error('含图纸的云备份超过云端单包限制，请导出本地完整备份');
    snap.exec('BEGIN; CREATE TABLE IF NOT EXISTS project_backup_files (sha256 TEXT PRIMARY KEY, data BLOB NOT NULL)');
    const insert=snap.prepare('INSERT OR REPLACE INTO project_backup_files VALUES(?,?)');
    for(const f of files){
      if(!/^[a-f0-9]{64}$/.test(f.sha256))throw Error('文件标识不正确');
      const data=fs.readFileSync(path.join(folder,f.sha256));
      if(data.length!==f.size||crypto.createHash('sha256').update(data).digest('hex')!==f.sha256)throw Error('附件丢失或损坏');
      insert.run(f.sha256,data);
    }
    snap.exec('COMMIT');
    if(snap.prepare('PRAGMA quick_check').get().quick_check!=='ok')throw Error('备份校验失败');
  } finally {snap.close();}
}
async function completeSnapshot(target,maxBytes=0){
  const file=target+'.'+uid()+'.part';
  try{
    await new Promise((resolve,reject)=>{
      const worker=new (require('node:worker_threads').Worker)('('+snapshotWorker.toString()+')()',{
        eval:true,workerData:{file,source:path.join(DATA_DIR,'erp.db'),folder:PM_FILE_DIR,maxBytes}
      });
      worker.once('error',reject);
      worker.once('exit',code=>code?reject(Error('备份校验失败')):resolve());
    });
    fs.renameSync(file,target);
    return target;
  }finally{for(const ext of ['','-wal','-shm','-journal'])fs.rmSync(file+ext,{force:true});}
}
let dailyBackup;
async function autoBackup(manual=false) {
  try {
    fs.mkdirSync(BACKUP_DIR,{recursive:true});
    const f=path.join(BACKUP_DIR,'erp-'+today().replace(/-/g,'')+'.db');
    if(!fs.existsSync(f)){
      dailyBackup??=completeSnapshot(f).finally(()=>{dailyBackup=null;});
      await dailyBackup;
      log('自动备份完成：'+f);
    }
    fs.readdirSync(BACKUP_DIR).filter(n=>/^erp-\d{8}\.db$/.test(n)).sort().slice(0,-30).forEach(n=>fs.unlinkSync(path.join(BACKUP_DIR,n)));
    const wd = webdavConf();
    if (!manual && wd.autoDaily && wd.url && wd.lastPushDate !== today()) {
      pushWebdavBackup(null).catch(e => log('WebDAV 自动备份失败：' + e.message));
    }
  }catch(e){log('自动备份失败：'+e.message);if(manual)throw e;}
}

/* ================= 云备份（付费云服务；数据在本机加密后上传） ================= */
/* ================= 项目管理：同库事务、稳定 ID、持久化幂等 ================= */
const PM_TABLES = [
  'members',
  'tasks',
  'dependencies',
  'baselines',
  'links',
  'approvals',
  'requests',
  'worklogs',
  'allocations',
  'cost_events',
  'cost_entries',
  'documents',
  'document_versions',
  'file_objects',
  'reservations',
  'conversion_jobs',
  'uploads',
  'resources',
  'business_allocations',
];
for (const name of PM_TABLES)
  db.exec(
    `CREATE TABLE IF NOT EXISTS project_${name} (id TEXT PRIMARY KEY, project_id TEXT NOT NULL, data TEXT NOT NULL); CREATE INDEX IF NOT EXISTS idx_project_${name}_scope ON project_${name}(project_id)`,
  );
db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_project_number ON docs(json_extract(data,'$.no')) WHERE col='projects' AND json_extract(data,'$.no') IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_project_member ON project_members(project_id,json_extract(data,'$.userId'));
CREATE UNIQUE INDEX IF NOT EXISTS idx_project_event_source ON project_cost_events(json_extract(data,'$.eventKey'));
CREATE UNIQUE INDEX IF NOT EXISTS idx_project_document_revision ON project_document_versions(json_extract(data,'$.documentId'),json_extract(data,'$.revision'));`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_project_reserved_stock ON project_reservations(json_extract(data,'$.productId'),json_extract(data,'$.wh'),json_extract(data,'$.status'));
CREATE INDEX IF NOT EXISTS idx_project_cost_date ON project_cost_entries(project_id,json_extract(data,'$.date'));
CREATE INDEX IF NOT EXISTS idx_project_source_allocation ON project_business_allocations(json_extract(data,'$.sourceType'),json_extract(data,'$.sourceId'));
CREATE INDEX IF NOT EXISTS idx_project_worklog_date ON project_worklogs(json_extract(data,'$.workerId'),json_extract(data,'$.date'));`);
function pmRows(kind, projectId) {
  return (
    projectId == null
      ? db.prepare(`SELECT data FROM project_${kind}`).all()
      : db.prepare(`SELECT data FROM project_${kind} WHERE project_id=?`).all(projectId)
  ).map((r) => JSON.parse(r.data));
}
function pmGet(kind, id) {
  const r = db.prepare(`SELECT data FROM project_${kind} WHERE id=?`).get(String(id || ''));
  return r && JSON.parse(r.data);
}
function pmPut(kind, o) {
  db.prepare(
    `INSERT INTO project_${kind}(id,project_id,data) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id,data=excluded.data`,
  ).run(o.id, o.projectId || '', JSON.stringify(o));
  if (kind === 'reservations' && !pmRestoring) openApi?.changed('inventory', o.productId);
  return o;
}
function pmPerm(ctx, perm) {
  if (!ctx.perms.has('project.' + perm)) fail('没有项目权限：' + perm, 403);
}
function pmCanSee(ctx, p) {
  return (
    !!p &&
    ctx.perms.has('project.view') &&
    (ctx.perms.has('project.all') ||
      p.creatorId === ctx.user.id ||
      p.managerId === ctx.user.id ||
      pmRows('members', p.id).some((m) => m.userId === ctx.user.id))
  );
}
function pmProject(ctx, id, editable = false) {
  const p = get('projects', id) || fail('项目不存在', 404);
  if (!pmCanSee(ctx, p)) fail('无权访问项目', 403);
  if (editable && ['已完结', '已取消', '历史结束'].includes(p.status))
    fail('项目已关闭，请先按流程重开', 409);
  return p;
}
function pmCost(ctx) {
  return ctx.perms.has('project.cost') && seesCost(ctx.perms);
}
function pmMaskProject(ctx, p) {
  if (pmCost(ctx)) return p;
  const { budgetCents, revenueBudgetCents, ...rest } = p;
  return rest;
}
function pmDate(v, optional = true) {
  if (!v && optional) return '';
  if (!isDate(v) || fmtDate(new Date(v + 'T12:00:00')) !== v) fail('日期不正确');
  return v;
}
function pmInt(v, label, max = Number.MAX_SAFE_INTEGER) {
  if (!Number.isSafeInteger(v) || v < 0 || v > max) fail(label + '必须为范围内非负整数');
  return v;
}
function pmCents(v, label = '金额') {
  return pmInt(v, label);
}
function pmSum(values) {
  const n = values.reduce((a, b) => a + BigInt(b), 0n);
  if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < -BigInt(Number.MAX_SAFE_INTEGER)) fail('金额超出安全范围');
  return Number(n);
}
function pmVersion(o, b) {
  if (o.version !== b.version) fail('数据已变更，请刷新后重试', 409);
}
function pmRequest(ctx, projectId, action, fn) {
  const key = ctx.body.idempotencyKey;
  if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{8,100}$/.test(key)) fail('需要 8～100 位 idempotencyKey');
  const canon = (v) =>
    Array.isArray(v)
      ? v.map(canon)
      : v && typeof v === 'object'
        ? Object.fromEntries(
            Object.keys(v)
              .sort()
              .map((k) => [k, canon(v[k])]),
          )
        : v;
  const hash = crypto
    .createHash('sha256')
    .update(JSON.stringify([projectId, action, canon(ctx.body)]))
    .digest('hex');
  const id = crypto
    .createHash('sha256')
    .update(ctx.user.id + ':' + key)
    .digest('hex');
  return tx(() => {
    const old = pmGet('requests', id);
    if (old) {
      if (old.hash !== hash) fail('幂等键内容冲突', 409);
      if (old.projectId) pmProject(ctx, old.projectId);
      return old.result;
    }
    const result = fn();
    pmPut('requests', {
      id,
      projectId: projectId || result.projectId || result.id,
      hash,
      result,
      creatorId: ctx.user.id,
    });
    audit(ctx, '项目 ' + action, projectId || result.id);
    return result;
  });
}
function pmSaveProject(ctx, id) {
  pmPerm(ctx, id ? 'edit' : 'create');
  if (id) pmProject(ctx, id, true);
  const result = pmRequest(ctx, id, 'save-project', () => {
    const b = ctx.body,
      old = id ? get('projects', id) : null;
    if (old?.pmVersion) pmVersion(old, b);
    if (old && !['草稿', '进行中', '暂停'].includes(old.status)) fail('请通过计划变更修改已批准档案', 409);
    const name = str(b.name, 100);
    if (!name) fail('项目名称不能为空');
    if (list('projects').some((p) => p.name === name && p.id !== id)) fail('项目名称重复', 409);
    const managerId = str(b.managerId, 64) || old?.managerId || ctx.user.id;
    const manager = S.userById.get(managerId);
    if (!manager || manager.disabled) fail('负责人不存在');
    const customerId = str(b.customerId, 64);
    if (customerId && !canSeeCustomer(get('customers', customerId), ctx)) fail('无权关联客户', 403);
    const startDate = pmDate(b.startDate),
      endDate = pmDate(b.endDate);
    if (startDate && endDate && endDate < startDate) fail('结束日期早于开始日期');
    const p = {
      ...old,
      id: id || uid(),
      pmVersion: 1,
      no: old?.no || nextNo({ col: 'projects', prefix: 'PRJ' }),
      name,
      managerId,
      manager: manager.name,
      customerId,
      startDate,
      endDate,
      status: old?.pmVersion ? old.status : '草稿',
      version: (old?.version || 0) + 1,
      creatorId: old?.creatorId || ctx.user.id,
      creator: old?.creator || ctx.user.name,
      createdAt: old?.createdAt || new Date().toISOString(),
      remark: str(b.remark, 1000),
      priority: ['低', '普通', '高', '紧急'].includes(b.priority) ? b.priority : '普通',
      contact: str(b.contact, 100),
      address: str(b.address, 300),
      category: str(b.category, 60),
    };
    put('projects', p);
    return p;
  });
  return pmMaskProject(ctx, result);
}
function pmDeleteProject(ctx) {
  pmPerm(ctx, 'edit');
  const p = pmProject(ctx, ctx.params.id);
  return pmRequest(ctx, p.id, 'delete-project', () => {
    if (
      !['草稿', '已取消'].includes(p.status) ||
      PM_TABLES.filter((k) => !['requests', 'members'].includes(k)).some((k) => pmRows(k, p.id).length) ||
      list('productionOrders').some((o) => o.projectId === p.id)
    )
      fail('仅可删除未发生业务的草稿或已取消项目', 409);
    del('projects', p.id);
    for (const k of ['members']) db.prepare(`DELETE FROM project_${k} WHERE project_id=?`).run(p.id);
    return { id: p.id, deleted: true };
  });
}
function pmOpenItems(p) {
  return [
    ...pmRows('links', p.id)
      .filter((l) => l.type === 'expenses')
      .filter((l) => {
        const e = get('expenses', l.sourceId);
        return (
          e &&
          e.status !== '已作废' &&
          productionCents([[e.amount || 0]]) >
            pmSum(
              pmRows('allocations')
                .filter((a) => a.sourceId === e.id && a.status === '已批准')
                .map((a) => a.amountCents),
            )
        );
      })
      .map((l) => '费用尚未完整归集：' + (l.no || l.sourceId)),
    ...pmRows('tasks', p.id)
      .filter((t) => !['已完成', '已取消'].includes(t.status))
      .map((t) => '任务未完成：' + t.name),
    ...list('productionOrders')
      .filter((o) => o.projectId === p.id && !['已完成', '已取消'].includes(o.status))
      .map((o) => '生产未完成：' + o.no),
    ...pmRows('worklogs', p.id)
      .filter((o) => o.status === '待审批')
      .map((o) => '工时待审批：' + o.id),
    ...pmRows('allocations', p.id)
      .filter((o) => o.status === '待审批')
      .map((o) => '费用待审批：' + o.id),
    ...['sales', 'purchases'].flatMap((col) =>
      list(col)
        .filter(
          (o) =>
            o.projectId === p.id &&
            !['已作废', ...(col === 'sales' ? ['已发货', '已完成'] : ['已入库'])].includes(o.status),
        )
        .map((o) => '业务单据未结：' + o.no),
    ),
    ...list('stockDocs')
      .filter((o) => o.projectId === p.id && o.status === '待审核')
      .map((o) => '库存单待审核：' + o.no),
    ...pmRows('document_versions', p.id)
      .filter((v) => v.status === '待审核')
      .map((v) => '图纸待审核：' + v.revision),
    ...pmRows('baselines', p.id)
      .filter((v) => v.status === '待审批')
      .map((v) => '计划／预算待审批：' + v.id),
    ...pmRows('reservations', p.id)
      .filter((o) => o.status === '有效')
      .map((o) => '物料仍有预留：' + o.id),
  ];
}
function pmProjectAction(ctx) {
  const p = pmProject(ctx, ctx.params.id),
    action = ctx.params.action,
    b = ctx.body;
  const permissions = {
    submit: 'edit',
    reject: 'approve',
    approve: 'approve',
    pause: 'edit',
    resume: 'edit',
    accept: 'accept',
    close: 'close',
    reopen: 'close',
    cancel: 'close',
    baseline: 'approve',
  };
  if (!permissions[action]) fail('操作不存在', 404);
  pmPerm(ctx, permissions[action]);
  return pmMaskProject(
    ctx,
    pmRequest(ctx, p.id, action, () => {
      const o = get('projects', p.id);
      pmVersion(o, b);
      const reason = str(b.reason, 1000);
      if (action === 'reject' && !reason) fail('驳回需填写原因');
      const transitions = {
        reject: ['待批准', '草稿'],
        submit: ['草稿', '待批准'],
        approve: ['待批准', '执行中'],
        pause: ['执行中', '暂停'],
        resume: ['暂停', '执行中'],
        accept: ['执行中', '待验收'],
        close: ['待验收', '已完结'],
      };
      if (action === 'baseline') {
        if (!['执行中', '暂停'].includes(o.status) || !reason) fail('计划变更需在执行中／暂停并填写原因');
      } else if (action === 'reopen') {
        if (!['已完结', '已取消', '历史结束'].includes(o.status) || !reason) fail('重开需要关闭状态和原因');
        o.status = '执行中';
      } else if (action === 'cancel') {
        if (['已完结', '已取消'].includes(o.status) || !reason) fail('取消需要有效项目和原因');
        const open = pmOpenItems(o);
        if (open.length) fail('请先处理未结事项：' + open.join('；'), 409);
        o.status = '已取消';
      } else {
        const [from, to] = transitions[action];
        if (o.status !== from) fail('项目状态不允许此操作', 409);
        if (action === 'approve' && ctx.user.id === o.submittedBy) fail('不能批准本人提交的立项', 403);
        if (['accept', 'close'].includes(action)) {
          const open = pmOpenItems(o);
          if (open.length) fail(open.join('；'), 409);
        }
        o.status = to;
        if (action === 'submit') o.submittedBy = ctx.user.id;
        if (action === 'approve') o.actualStartDate = today();
        if (action === 'close') o.actualEndDate = today();
      }
      o.version++;
      put('projects', o);
      pmPut('approvals', {
        id: uid(),
        projectId: o.id,
        action,
        reason,
        by: ctx.user.id,
        at: new Date().toISOString(),
      });
      if (['approve', 'baseline'].includes(action))
        pmPut('baselines', {
          id: uid(),
          projectId: o.id,
          type: 'plan',
          tasks: pmRows('tasks', o.id),
          project: pmMaskProject({ perms: new Set() }, o),
          reason,
          by: ctx.user.id,
          at: new Date().toISOString(),
        });
      return o;
    }),
  );
}
function pmMember(ctx) {
  pmPerm(ctx, 'edit');
  const p = pmProject(ctx, ctx.params.id, true),
    b = ctx.body;
  return pmRequest(ctx, p.id, 'members', () => {
    const u = S.userById.get(str(b.userId, 64));
    if (!u || u.disabled) fail('成员不存在');
    const old = pmRows('members', p.id).find((m) => m.userId === u.id);
    return pmPut('members', {
      id: old?.id || uid(),
      projectId: p.id,
      userId: u.id,
      name: u.name,
      role: str(b.role, 60) || '协作',
    });
  });
}
function pmTask(ctx) {
  pmPerm(ctx, 'task');
  const p = pmProject(ctx, ctx.params.id, true),
    b = ctx.body;
  return pmRequest(ctx, p.id, 'task-save', () => {
    const old = b.id ? pmGet('tasks', b.id) : null;
    if (b.id && (!old || old.projectId !== p.id)) fail('任务不存在', 404);
    if (old) pmVersion(old, b);
    if (p.status !== '草稿') fail('已批准任务计划必须走计划变更审批', 409);
    if (['待批准', '待验收'].includes(p.status)) fail('当前状态不允许修改任务计划', 409);
    const name = str(b.name, 100);
    if (!old && pmRows('tasks', p.id).length >= 2000) fail('单项目任务上限2000项');
    if (!name) fail('任务名称必填');
    const assigneeId = str(b.assigneeId, 64) || ctx.user.id;
    if (
      !S.userById.get(assigneeId) ||
      ![p.creatorId, p.managerId, ...pmRows('members', p.id).map((m) => m.userId)].includes(assigneeId)
    )
      fail('任务负责人必须是项目成员');
    const parentId = str(b.parentId, 64);
    if (parentId) {
      let t = pmGet('tasks', parentId),
        seen = new Set([old?.id]);
      if (!t || t.projectId !== p.id) fail('父任务不存在');
      while (t) {
        if (seen.has(t.id)) fail('任务层级存在循环');
        if (seen.size >= 100) fail('任务层级不能超过100层');
        seen.add(t.id);
        t = pmGet('tasks', t.parentId);
      }
    }
    const startDate = pmDate(b.startDate),
      endDate = pmDate(b.endDate);
    if (startDate && endDate && endDate < startDate) fail('任务日期不正确');
    const t = {
      ...old,
      id: old?.id || uid(),
      projectId: p.id,
      name,
      assigneeId,
      parentId,
      startDate,
      endDate,
      weight: pmInt(b.weight ?? 1, '权重', 100000),
      plannedMinutes: pmInt(b.plannedMinutes ?? 0, '计划分钟', 1e7),
      resourceId: str(b.resourceId, 64),
      kind: ['普通任务', '生产工序', '里程碑'].includes(b.kind) ? b.kind : '普通任务',
      productId: str(b.productId, 64),
      status: old?.status || '未开始',
      progress: old?.progress || 0,
      version: (old?.version || 0) + 1,
      creatorId: old?.creatorId || ctx.user.id,
    };
    if (t.resourceId && pmGet('resources', t.resourceId)?.projectId !== p.id) fail('资源不属于项目');
    if (t.productId && !get('products', t.productId)) fail('商品不存在');
    return pmPut('tasks', t);
  });
}
function pmDependency(ctx) {
  pmPerm(ctx, 'task');
  const p = pmProject(ctx, ctx.params.id, true),
    b = ctx.body;
  return pmRequest(ctx, p.id, 'dependency', () => {
    if (p.status !== '草稿') fail('依赖变更必须走计划变更审批', 409);
    const a = pmGet('tasks', b.beforeId),
      z = pmGet('tasks', b.afterId);
    if (!a || !z || a.projectId !== p.id || z.projectId !== p.id || a.id === z.id) fail('任务依赖不正确');
    const edges = pmRows('dependencies', p.id);
    if (edges.some((e) => e.beforeId === a.id && e.afterId === z.id))
      return edges.find((e) => e.beforeId === a.id && e.afterId === z.id);
    const visit = (id, seen = new Set()) => {
      if (id === a.id) return true;
      if (seen.has(id)) return false;
      seen.add(id);
      return edges.filter((e) => e.beforeId === id).some((e) => visit(e.afterId, seen));
    };
    if (visit(z.id)) fail('任务依赖存在循环');
    return pmPut('dependencies', { id: uid(), projectId: p.id, beforeId: a.id, afterId: z.id });
  });
}
function pmTaskAction(ctx) {
  const p = pmProject(ctx, ctx.params.id, true),
    b = ctx.body,
    t = pmGet('tasks', ctx.params.taskId);
  if (!t || t.projectId !== p.id) fail('任务不存在', 404);
  const accept = b.status === '已完成';
  pmPerm(ctx, accept ? 'accept' : 'work');
  if (!accept && t.assigneeId !== ctx.user.id && !ctx.perms.has('project.task'))
    fail('只能更新本人任务', 403);
  return pmRequest(ctx, p.id, 'task-status', () => {
    pmVersion(t, b);
    if (p.status !== '执行中') fail('项目未执行或已暂停', 409);
    if (!['进行中', '阻塞', '待验收', '已完成', '已取消'].includes(b.status)) fail('任务状态不正确');
    if (['已完成', '已取消'].includes(t.status)) fail('任务已终结', 409);
    if (b.status === '已完成' && (t.status !== '待验收' || t.submittedBy === ctx.user.id))
      fail('需待验收且不能验收本人提交任务', 403);
    if (b.status === '已取消') fail('取消任务需要计划变更', 409);
    if (
      pmRows('dependencies', p.id)
        .filter((e) => e.afterId === t.id)
        .some((e) => pmGet('tasks', e.beforeId)?.status !== '已完成')
    )
      fail('前置任务尚未完成', 409);
    if (
      b.status === '已完成' &&
      pmRows('tasks', p.id).some((c) => c.parentId === t.id && !['已完成','已取消'].includes(c.status))
    )
      fail('子任务未完成', 409);
    if (
      b.status === '已完成' &&
      list('productionOrders').some((o) => o.taskId === t.id && !['已完成','已取消'].includes(o.status))
    )
      fail('关联生产订单未完成', 409);
    if (!str(b.note, 1000)) fail('请填写进度依据或验收说明');
    pmPut('approvals', {
      id: uid(),
      projectId: p.id,
      action: 'task-status',
      taskId: t.id,
      previousStatus: t.status,
      status: b.status,
      previousProgress: t.progress,
      progress: b.progress ?? t.progress,
      note: str(b.note, 1000),
      by: ctx.user.id,
      at: new Date().toISOString(),
    });
    t.status = b.status;
    t.progress = b.status === '已完成' ? 100 : Math.min(99, pmInt(b.progress ?? t.progress, '进度', 100));
    t.note = str(b.note, 1000);
    if (b.status === '待验收') t.submittedBy = ctx.user.id;
    t.version++;
    return pmPut('tasks', t);
  });
}
function pmProgress(p) {
  const tasks = pmRows('tasks', p.id),
    roots = tasks.filter((t) => !t.parentId),
    children = (id) => tasks.filter((t) => t.parentId === id);
  const calc = (t) => {
    const cs = children(t.id);
    if (!cs.length) return t.status === '已完成' ? 100 : t.status === '已取消' ? 0 : t.progress;
    const w = cs.reduce((n, c) => n + c.weight, 0);
    return w ? cs.reduce((n, c) => n + calc(c) * c.weight, 0) / w : 0;
  };
  const weight = roots.reduce((n, t) => n + t.weight, 0);
  return {
    percent: weight
      ? Math.round((roots.reduce((n, t) => n + calc(t) * t.weight, 0) / weight) * 100) / 100
      : 0,
    tasks: tasks.length,
    completed: tasks.filter((t) => t.status === '已完成').length,
    overdue: tasks.filter((t) => t.endDate && t.endDate < today() && !['已完成', '已取消'].includes(t.status))
      .length,
  };
}
function pmSource(ctx, type, id) {
  const conf = {
      sales: ['sales', 'sales'],
      purchases: ['purchases', 'purchase'],
      stockDocs: ['stockDocs', 'inv.view'],
      expenses: ['expenses', 'expense'],
      productionOrders: ['productionOrders', 'production.view'],
      contracts: ['contracts', 'sales'],
    },
    c = conf[type];
  if (!c) fail('关联来源不支持');
  if (!ctx.perms.has(c[1]) && !(type === 'expenses' && ctx.perms.has('finance')))
    fail('没有来源单据权限', 403);
  const o = get(c[0], id) || fail('来源单据不存在', 404);
  pmBusinessAccess(ctx, o);
  if (
    type === 'sales' &&
    !allParties(ctx) &&
    !isOwnOrder(o, ctx) &&
    !canSeeCustomer(get('customers', o.customerId), ctx)
  )
    fail('无权访问销售单', 403);
  if (type === 'stockDocs') ownDoc(ctx, o);
  if (type === 'productionOrders') productionGet(ctx, id);
  if (type === 'expenses' && !expCanView(o, ctx)) fail('无权访问报销', 403);
  return o;
}
function pmLink(ctx) {
  pmPerm(ctx, 'edit');
  const p = pmProject(ctx, ctx.params.id, true),
    b = ctx.body;
  return pmRequest(ctx, p.id, 'link', () => {
    const o = pmSource(ctx, b.type, b.sourceId);
    if (o.status === '已作废') fail('来源已作废');
    if (o.projectId && o.projectId !== p.id) fail('单据已归属其他项目');
    if (p.customerId && o.customerId && p.customerId !== o.customerId) fail('客户与项目不一致');
    const existing = pmRows('links', p.id).find((l) => l.type === b.type && l.sourceId === o.id);
    if (existing) return existing;
    // Only draft/unposted legacy documents may acquire a new accounting dimension.
    if (
      (b.type === 'productionOrders' && o.status !== '待领料') ||
      (b.type === 'stockDocs' && o.status === '正常') ||
      (b.type === 'sales' && linkedOrderDocs(o, 'sales', false).length) ||
      (b.type === 'purchases' && linkedOrderDocs(o, 'purchase', false).length)
    )
      fail('已过账来源不可直接修改归属', 409);
    o.projectId = p.id;
    o.project = p.name;
    put(b.type, o);
    return pmPut('links', { id: uid(), projectId: p.id, type: b.type, sourceId: o.id, no: o.no });
  });
}
function pmProductionFields(ctx, b, p) {
  if (!p?.pmVersion) return {};
  pmProject(ctx, p.id, true);
  if (p.status !== '执行中') fail('项目未批准执行', 409);
  const taskId = str(b.taskId, 64);
  if (taskId) {
    const t = pmGet('tasks', taskId);
    if (!t || t.projectId !== p.id || ['已完成', '已取消'].includes(t.status)) fail('关联任务不正确');
  }
  return { taskId, documentVersionIds: pmCheckVersions(ctx, p.id, b.documentVersionIds || []) };
}
function pmCheckVersions(ctx, projectId, ids) {
  if (ids?.length) pmPerm(ctx, 'document');
  if (!Array.isArray(ids) || ids.length > 100) fail('图纸引用不正确');
  return ids.map((id) => {
    const v = pmGet('document_versions', id);
    if (!v || v.projectId !== projectId || v.status !== '已发布') fail('只能引用本项目已发布图纸');
    return id;
  });
}
function pmBeforeWrite(col, o, old) {
  pmCostSourceGuard(col, o, old);
  if (
    ![
      'productionOrders',
      'stockDocs',
      'sales',
      'purchases',
      'salesReturns',
      'purchaseReturns',
      'contracts',
    ].includes(col)
  )
    return;
  const ctx0 = pmContexts.getStore();
  if (!o.projectId && ctx0?.body?.projectId && ['sales', 'purchases', 'stockDocs'].includes(col))
    o.projectId = ctx0.body.projectId;
  if (!o.projectId && o.srcOrderId) {
    const type = {
      sales: 'sales',
      purchase: 'purchases',
      salesReturn: 'salesReturns',
      purchaseReturn: 'purchaseReturns',
    }[o.srcOrderKind];
    const source = type && get(type, o.srcOrderId);
    if (source?.projectId) o.projectId = source.projectId;
  }
  if (!o.projectId && o.srcId) {
    const source = get(col === 'salesReturns' ? 'sales' : 'purchases', o.srcId);
    if (source?.projectId) o.projectId = source.projectId;
  }
  if (!o.projectId && o.project) {
    const p = list('projects').find((p) => p.name === o.project && p.pmVersion);
    if (p) o.projectId = p.id;
  }
  if (old?.projectId && get('projects', old.projectId)?.pmVersion && !o.projectId)
    o.projectId = old.projectId;
  if (old?.projectId && get('projects', old.projectId)?.pmVersion && old.projectId !== o.projectId)
    fail('不能直接转移项目归属', 409);
  const p = get('projects', o.projectId);
  if (!p?.pmVersion) return;
  const ctx = pmContexts.getStore();
  if (ctx) {
    pmProject(ctx, p.id);
    if (['已完结', '已取消', '历史结束'].includes(p.status)) fail('项目已关闭', 409);
  }
  if (old?.projectId && old.projectId !== o.projectId) fail('已关联业务不能直接转移项目', 409);
  if (o.customerId && p.customerId && o.customerId !== p.customerId) fail('项目客户不一致');
  o.project = p.name;
  if (col === 'stockDocs' && ctx0?.body?.items)
    for (let i = 0; i < o.items.length; i++)
      if (Number.isInteger(ctx0.body.items[i]?.sourceLine ?? ctx0.body.items[i]?.line))
        o.items[i].sourceLine = ctx0.body.items[i].sourceLine ?? ctx0.body.items[i].line;
}
function pmAfterWrite(col, o, old) {
  pmCostDocument(col, o, old);
}

/* ---------- 项目预算、报工、来源分摊和不可变成本事件 ---------- */
function pmBudget(ctx) {
  pmPerm(ctx, 'costedit');
  if (!pmCost(ctx)) fail('需要成本权限', 403);
  const p = pmProject(ctx, ctx.params.id, true),
    b = ctx.body;
  return pmRequest(ctx, p.id, 'budget', () => {
    const budget = {};
    for (const k of ['material', 'labor', 'external', 'overhead', 'expense'])
      budget[k] = pmCents(b[k] ?? 0, k);
    return pmPut('baselines', {
      id: uid(),
      projectId: p.id,
      type: 'budget',
      budget,
      revenueCents: pmCents(b.revenueCents ?? 0),
      remainingCents: pmCents(b.remainingCents ?? 0),
      reason: str(b.reason, 1000),
      status: '待审批',
      creatorId: ctx.user.id,
      at: new Date().toISOString(),
    });
  });
}
function pmBudgetApprove(ctx) {
  pmPerm(ctx, 'costapprove');
  if (!pmCost(ctx)) fail('需要成本权限', 403);
  const p = pmProject(ctx, ctx.params.id, true);
  return pmRequest(ctx, p.id, 'budget-approve', () => {
    const b = pmGet('baselines', ctx.params.budgetId);
    if (!b || b.projectId !== p.id || b.type !== 'budget' || b.status !== '待审批')
      fail('预算不存在或状态不正确');
    if (b.creatorId === ctx.user.id) fail('不能审批本人预算', 403);
    b.status = '已批准';
    b.approvedBy = ctx.user.id;
    b.approvedAt = new Date().toISOString();
    return pmPut('baselines', b);
  });
}
function pmFrozenOrder(id, pid) {
  if (!id) return null;
  const o = get('productionOrders', id);
  if (!o || o.projectId !== pid) fail('生产订单不属于项目');
  if (o.status === '已完成') fail('生产成本已冻结，不能修改已完工订单', 409);
  return o;
}
function pmWorklog(ctx) {
  pmPerm(ctx, 'work');
  const p = pmProject(ctx, ctx.params.id, true),
    b = ctx.body;
  return pmRequest(ctx, p.id, 'worklog', () => {
    if (p.status !== '执行中') fail('项目未执行');
    const task = pmGet('tasks', b.taskId);
    if (!task || task.projectId !== p.id) fail('需要项目任务');
    const workerId = str(b.workerId, 64) || ctx.user.id;
    if (workerId !== ctx.user.id && !ctx.perms.has('project.task')) fail('无代报权限', 403);
    if (![p.creatorId, p.managerId, ...pmRows('members', p.id).map((m) => m.userId)].includes(workerId))
      fail('报工人不是项目成员');
    const date = pmDate(b.date, false);
    if (date > today()) fail('不能报未来工时');
    const minutes = pmInt(b.minutes, '分钟', 1440);
    if (!minutes) fail('工时不能为空');
    if (
      pmRows('worklogs')
        .filter((w) => w.workerId === workerId && w.date === date && !['已驳回', '已冲回'].includes(w.status))
        .reduce((n, w) => n + w.minutes, 0) +
        minutes >
      1440
    )
      fail('当日工时超过24小时');
    const productionOrderId = str(b.productionOrderId, 64);
    pmFrozenOrder(productionOrderId, p.id);
    return pmPut('worklogs', {
      id: uid(),
      projectId: p.id,
      taskId: task.id,
      productionOrderId,
      workerId,
      date,
      minutes,
      note: str(b.note, 1000),
      creatorId: ctx.user.id,
      status: '待审批',
    });
  });
}
function pmWorklogApprove(ctx) {
  pmPerm(ctx, 'costapprove');
  if (!pmCost(ctx)) fail('需要成本权限', 403);
  const p = pmProject(ctx, ctx.params.id, true),
    b = ctx.body;
  return pmRequest(ctx, p.id, 'worklog-approve', () => {
    const w = pmGet('worklogs', ctx.params.worklogId);
    if (!w || w.projectId !== p.id || w.status !== '待审批') fail('工时不存在或已处理');
    if (w.creatorId === ctx.user.id || w.workerId === ctx.user.id) fail('不能审批本人或本人代报工时', 403);
    pmFrozenOrder(w.productionOrderId, p.id);
    const rate = pmCents(b.hourlyRateCents, '小时费率');
    const value = (BigInt(rate) * BigInt(w.minutes) + 30n) / 60n;
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) fail('工时金额超限');
    w.rateCents = rate;
    w.amountCents = Number(value);
    w.status = '已批准';
    w.approvedBy = ctx.user.id;
    w.approvedAt = new Date().toISOString();
    pmPut('worklogs', w);
    pmSyncWork(w);
    return w;
  });
}
function pmSplit(total, weights) {
  const sum = weights.reduce((a, b) => a + BigInt(b), 0n);
  if (!sum) fail('分摊基数不能为空');
  const values = weights.map((w) => Number((BigInt(total) * BigInt(w)) / sum));
  let rest = total - pmSum(values);
  const rank = weights
    .map((w, i) => ({ i, r: (BigInt(total) * BigInt(w)) % sum }))
    .sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
  for (let i = 0; i < rest; i++) values[rank[i].i]++;
  return values;
}
function pmAllocation(ctx) {
  pmPerm(ctx, 'costedit');
  if (!pmCost(ctx)) fail('需要成本权限', 403);
  const p = pmProject(ctx, ctx.params.id, true),
    b = ctx.body;
  return pmRequest(ctx, p.id, 'allocation', () => {
    const source = pmSource(ctx, 'expenses', b.sourceId);
    if (!['已批准', '部分付款', '已付款'].includes(source.status)) fail('只能分摊已批准报销');
    const line = pmInt(b.sourceLine, '来源行', 10000);
    if (!source.lines?.[line]) fail('报销明细不存在');
    const category = b.category;
    if (!['external', 'overhead', 'expense'].includes(category)) fail('费用分类不正确');
    const sourceCents = productionCents([[source.lines[line].amount]]),
      amountCents = pmCents(b.amountCents);
    if (!amountCents) fail('分配金额不能为空');
    const used = pmSum(
      pmRows('allocations')
        .filter(
          (a) =>
            a.sourceType === 'expenses' &&
            a.sourceId === source.id &&
            a.sourceLine === line &&
            !['已驳回', '已冲回'].includes(a.status),
        )
        .map((a) => a.amountCents),
    );
    if (used + amountCents > sourceCents) fail('累计分配超过来源金额', 409);
    const productionOrderId = str(b.productionOrderId, 64);
    const mo = pmFrozenOrder(productionOrderId, p.id);
    if (mo && category === 'expense') fail('项目直接费用不能资本化到生产订单');
    if (mo && category === 'external' && mo.bomSnapshot.some((l) => !l.productId))
      fail('BOM已有档案外费用，请先明确费用来源，不能叠加外协费');
    return pmPut('allocations', {
      id: uid(),
      projectId: p.id,
      sourceType: 'expenses',
      sourceId: source.id,
      sourceNo: source.no,
      sourceLine: line,
      sourceCents,
      amountCents,
      category,
      productionOrderId,
      basis: str(b.basis, 300),
      status: '待审批',
      creatorId: ctx.user.id,
    });
  });
}
function pmAllocationApprove(ctx) {
  pmPerm(ctx, 'costapprove');
  if (!pmCost(ctx)) fail('需要成本权限', 403);
  const p = pmProject(ctx, ctx.params.id, true);
  return pmRequest(ctx, p.id, 'allocation-approve', () => {
    const a = pmGet('allocations', ctx.params.allocationId);
    if (!a || a.projectId !== p.id || a.status !== '待审批') fail('费用分配不存在或已处理');
    if (a.creatorId === ctx.user.id) fail('不能审批本人费用分配', 403);
    const src = pmSource(ctx, 'expenses', a.sourceId);
    if (
      !['已批准', '部分付款', '已付款'].includes(src.status) ||
      productionCents([[src.lines?.[a.sourceLine]?.amount || 0]]) !== a.sourceCents
    )
      fail('费用来源已变更', 409);
    pmFrozenOrder(a.productionOrderId, p.id);
    a.status = '已批准';
    a.approvedBy = ctx.user.id;
    pmPut('allocations', a);
    pmSyncAllocation(a);
    return a;
  });
}
function pmReverseCost(ctx) {
  pmPerm(ctx, 'costapprove');
  if (!pmCost(ctx)) fail('需要成本权限', 403);
  const p = pmProject(ctx, ctx.params.id, true),
    b = ctx.body;
  return pmRequest(ctx, p.id, 'cost-reverse', () => {
    if (!str(b.reason, 1000)) fail('冲回原因必填');
    const kind =
        b.type === 'worklog' ? 'worklogs' : b.type === 'allocation' ? 'allocations' : fail('来源类型不正确'),
      o = pmGet(kind, b.id);
    if (!o || o.projectId !== p.id || o.status !== '已批准') fail('来源已处理');
    pmFrozenOrder(o.productionOrderId, p.id);
    o.status = '已冲回';
    o.reverseReason = str(b.reason, 1000);
    o.reversedBy = ctx.user.id;
    o.reversedDate = today();
    pmPut(kind, o);
    if (kind === 'worklogs') pmSyncWork(o);
    else pmSyncAllocation(o);
    return o;
  });
}
function pmProductionAmounts(ctx, o) {
  if (!get('projects', o.projectId)?.pmVersion) return null;
  const allWork = pmRows('worklogs', o.projectId).filter((w) => w.productionOrderId === o.id),
    allCosts = pmRows('allocations', o.projectId).filter((w) => w.productionOrderId === o.id);
  if ([...allWork, ...allCosts].some((w) => w.status === '待审批')) fail('生产订单存在待批准工时或费用', 409);
  if (!allWork.length && !allCosts.length) return null;
  if ((ctx.body.laborCents ?? 0) || (ctx.body.overheadCents ?? 0))
    fail('已启用明细归集，不能再手工汇总人工或制造费', 409);
  const approved = allCosts.filter((a) => a.status === '已批准');
  if (approved.some((a) => !['已批准', '部分付款', '已付款'].includes(get('expenses', a.sourceId)?.status)))
    fail('费用来源已失效，请先冲回分配', 409);
  return {
    laborCents: pmSum(allWork.filter((w) => w.status === '已批准').map((w) => w.amountCents)),
    expenseCents: pmSum(approved.map(a=>a.amountCents)),
    overheadCents: pmSum(approved.filter((a) => a.category === 'overhead').map((a) => a.amountCents)),
    externalCents: pmSum(approved.filter((a) => a.category === 'external').map((a) => a.amountCents)),
  };
}
function pmSync(sourceKey, projectId, desired, source, date) {
  if (!get('projects', projectId)?.pmVersion) return;
  const snapshots = pmRows('cost_events', projectId)
      .filter((e) => e.sourceKey === sourceKey)
      .sort((a, b) => b.revision - a.revision),
    old = snapshots[0],
    before = old?.snapshot || {};
  const clean = Object.fromEntries(
    Object.entries(desired)
      .filter(([, n]) => n !== 0)
      .sort(([a], [b]) => a.localeCompare(b)),
  );
  if (
    JSON.stringify(clean) === JSON.stringify(before) &&
    JSON.stringify(old?.source) === JSON.stringify(source)
  )
    return;
  const e = {
    id: uid(),
    projectId,
    sourceKey,
    eventKey: sourceKey + ':' + projectId + ':' + ((old?.revision || 0) + 1),
    revision: (old?.revision || 0) + 1,
    previousEventId: old?.id || '',
    snapshot: clean,
    source,
    date: date || today(),
    at: new Date().toISOString(),
  };
  pmPut('cost_events', e);
  for (const bucket of new Set([...Object.keys(before), ...Object.keys(clean)])) {
    const amountCents = pmSum([clean[bucket] || 0, -(before[bucket] || 0)]);
    if (amountCents)
      pmPut('cost_entries', {
        id: uid(),
        projectId,
        eventId: e.id,
        bucket,
        amountCents,
        date: e.date,
        source,
        sourceKey,
      });
  }
}
function pmSyncWork(w) {
  const mo = w.productionOrderId && get('productionOrders', w.productionOrderId),
    active = w.status === '已批准';
  const desired = active
    ? mo
      ? mo.status === '已完成'
        ? {}
        : mo.status === '已取消'
          ? { directLabor: w.amountCents }
          : { wipLabor: w.amountCents }
      : { directLabor: w.amountCents }
    : {};
  pmSync(
    'worklog:' + w.id,
    w.projectId,
    desired,
    { type: 'worklogs', id: w.id, productionOrderId: w.productionOrderId },
    w.reversedDate || w.date,
  );
}
function pmSyncAllocation(a) {
  const source = get('expenses', a.sourceId),
    active = a.status === '已批准' && source && ['已批准', '部分付款', '已付款'].includes(source.status),
    mo = a.productionOrderId && get('productionOrders', a.productionOrderId);
  const desired = active
    ? mo
      ? mo.status === '已完成'
        ? {}
        : mo.status === '已取消'
          ? { ['direct_' + a.category]: a.amountCents }
          : { wipOverhead: a.amountCents }
      : { ['direct_' + a.category]: a.amountCents }
    : {};
  pmSync(
    'allocation:' + a.id,
    a.projectId,
    desired,
    { type: 'allocations', id: a.id, documentType: 'expenses', documentId: a.sourceId, line: a.sourceLine },
    a.reversedDate || source?.date,
  );
}

function pmSalesSync(o, dateOverride) {
  const allocations = pmRows('business_allocations').filter(
      (a) => a.sourceType === 'sales' && a.sourceId === o.id,
    ),
    pids = new Set([o.projectId, ...allocations.map((a) => a.projectId)].filter(Boolean));
  if (!pids.size) return;
  const docs = linkedOrderDocs(o, 'sales', false),
    rows = (o.items || []).map(() => ({ qty: 0, cost: 0 }));
  for (const item of docs.flatMap((d) => d.items || [])) {
    const indices = Number.isInteger(item.sourceLine)
      ? [item.sourceLine]
      : (o.items || []).map((l, i) => (l.productId === item.productId ? i : -1)).filter((i) => i >= 0);
    let left = item.qty;
    const portions = [];
    for (const i of indices) {
      const take = Math.min(left, Math.max(0, o.items[i].qty - rows[i].qty));
      if (take > 0) {
        portions.push({ i, qty: take });
        rows[i].qty += take;
        left = round4(left - take);
      }
    }
    if (left > 0.0001) fail('项目销售出库无法匹配来源明细，禁止超发或歧义归集', 409);
    const costs = pmSplit(
      item.costCents ?? productionCents([[item.qty, item.price || 0]]),
      portions.map((x) => pmQty(x.qty)),
    );
    portions.forEach((x, i) => (rows[x.i].cost = pmSum([rows[x.i].cost, costs[i]])));
  }
  const productCosts = Object.fromEntries([...pids].map((id) => [id, {}]));
  const totals = Object.fromEntries([...pids].map((id) => [id, { revenue: 0, cogs: 0 }]));
  const fullLines = o.items.map((l) => l.tax?.netCents ?? productionCents([[l.qty, orderLineEffectiveBasePrice(o, l)]]));
  const shipShares = fullLines.some(Boolean)
    ? pmSplit(o.shippingTax?.netCents ?? productionCents([[o.shippingFee || 0]]), fullLines)
    : fullLines.map(() => 0);
  rows.forEach((row, line) => {
    const source = o.items[line],
      den = pmQty(source.qty),
      shares = allocations.filter((a) => a.sourceLine === line).sort((a, b) => a.id.localeCompare(b.id));
    if (o.projectId) shares.push({ projectId: o.projectId, qtyUnits: den });
    if (!shares.length) return;
    const allocated = pmSum(shares.map((a) => a.qtyUnits));
    if (allocated > den) fail('项目明细累计分配超额', 409);
    const weights = shares.map((a) => a.qtyUnits).concat(den - allocated);
    const freight = Number(
      (BigInt(shipShares[line]) * BigInt(pmQty(row.qty)) + BigInt(den) / 2n) / BigInt(den),
    );
    const revenue = pmSum([source.tax?.netCents != null ? gap.money.portion(source.tax.netCents,row.qty,source.qty) : productionCents([[row.qty, orderLineEffectiveBasePrice(o, source)]]), freight]);
    const revs = pmSplit(revenue, weights),
      costs = pmSplit(row.cost, weights);
    shares.forEach((a, i) => {
      totals[a.projectId].revenue = pmSum([totals[a.projectId].revenue, revs[i]]);
      totals[a.projectId].cogs = pmSum([totals[a.projectId].cogs, costs[i]]);
      const pid = source.productId;
      productCosts[a.projectId][pid] = pmSum([productCosts[a.projectId][pid] || 0, costs[i]]);
    });
  });
  for (const pid of pids)
    pmSync(
      'sales:' + o.id,
      pid,
      o.status === '已作废' ? {} : totals[pid],
      { type: 'sales', id: o.id, no: o.no, productCosts: o.status === '已作废' ? {} : productCosts[pid] },
      dateOverride || o.date,
    );
}
function pmCostSourceGuard(col, o, old) {
  if (col === 'stockDocs' && old) {
    if (
      o.status === '已作废' &&
      list('stockDocs').some((d) => d.projectReturnOf === o.id && ['正常', '待审核'].includes(d.status))
    )
      fail('请先作废关联项目退料单', 409);
    if (
      old.projectReturnOf &&
      (JSON.stringify((old.items || []).map((i) => [i.productId, i.qty, i.price])) !==
        JSON.stringify((o.items || []).map((i) => [i.productId, i.qty, i.price])) ||
        old.projectReturnOf !== o.projectReturnOf)
    )
      fail('项目退料单明细和成本不能直接修改', 409);
  }
  if (
    ['sales', 'purchases'].includes(col) &&
    old &&
    pmRows('business_allocations').some((a) => a.sourceType === col && a.sourceId === o.id) &&
    (o.projectId !== old.projectId ||
      JSON.stringify((o.items || []).map((i) => [i.productId, i.qty, i.price, i.lineDiscount])) !==
        JSON.stringify((old.items || []).map((i) => [i.productId, i.qty, i.price, i.lineDiscount])) ||
      o.discount !== old.discount ||
      o.shippingFee !== old.shippingFee)
  )
    fail('已分配项目的业务明细不可直接修改，请先撤销分配', 409);
  if (col === 'expenses' && old) {
    const pending = pmRows('allocations').filter(
      (a) => a.sourceId === o.id && ['待审批', '已批准'].includes(a.status),
    );
    if (
      pending.length &&
      (!['已批准', '部分付款', '已付款'].includes(o.status) ||
        JSON.stringify(o.lines) !== JSON.stringify(old.lines))
    )
      fail('报销已分摊，请先冲回或驳回项目费用分配', 409);
    const refs = pmRows('allocations').filter((a) => a.sourceId === o.id && a.status === '已批准');
    if (
      refs.some(
        (a) => a.productionOrderId && get('productionOrders', a.productionOrderId)?.status === '已完成',
      ) &&
      (!['已批准', '部分付款', '已付款'].includes(o.status) ||
        JSON.stringify(o.lines) !== JSON.stringify(old.lines))
    )
      fail('费用已计入完工成本，不能修改或作废来源', 409);
  }
}
function pmCostDocument(col, o, old) {
  if (col === 'productionOrders' && o.projectId) {
    const c = o.costs || {},
      active = o.status !== '已取消',
      completed = o.status === '已完成';
    pmSync(
      'production:' + o.id,
      o.projectId,
      active
        ? {
            material: c.materialCents || 0,
            external: c.externalCents || 0,
            labor: c.laborCents || 0,
            overhead: c.overheadCents || 0,
            wip: completed ? 0 : c.wipCents || 0,
            manufactured: completed ? c.totalCents || 0 : 0,
          }
        : {},
      { type: col, id: o.id, no: o.no, productId: o.productId },
      o.status === '已取消' ? today() : o.completedDate || o.issueDate || o.date,
    );
    for (const w of pmRows('worklogs', o.projectId).filter((w) => w.productionOrderId === o.id))
      pmSyncWork(w);
    for (const a of pmRows('allocations', o.projectId).filter((a) => a.productionOrderId === o.id))
      pmSyncAllocation(a);
  }
  if (col === 'stockDocs' && o.srcOrderKind === 'sales') {
    const sale = get('sales', o.srcOrderId);
    if (sale) pmSalesSync(sale, o.status === '已作废' ? today() : o.date);
  }
  if (col === 'sales') pmSalesSync(o);
  if (col === 'stockDocs' && o.projectReturnOf)
    pmSync(
      'materialReturn:' + o.id,
      o.projectId,
      o.status === '正常'
        ? {
            direct_material: -pmSum(
              o.items.map((i) => i.costCents ?? productionCents([[i.qty, i.price || 0]])),
            ),
          }
        : {},
      { type: 'stockDocs', id: o.id, no: o.no, originalId: o.projectReturnOf },
      o.status === '已作废' ? today() : o.date,
    );
  if (col === 'stockDocs' && o.srcOrderKind === 'salesReturn') pmReturnSync(o);
  if (col === 'stockDocs' && o.projectId && !o.productionOrderId && !o.srcOrderId && o.dir === 'out')
    pmSync(
      'directMaterial:' + o.id,
      o.projectId,
      o.status === '正常'
        ? {
            direct_material: pmSum(
              o.items.map((i) => i.costCents ?? productionCents([[i.qty, i.price || 0]])),
            ),
          }
        : {},
      { type: col, id: o.id, no: o.no },
      o.date,
    );
  if (col === 'purchases') pmPurchaseSync(o);
  if (col === 'expenses')
    for (const a of pmRows('allocations').filter((a) => a.sourceId === o.id)) pmSyncAllocation(a);
}
function pmReport(ctx) {
  const p = pmProject(ctx, ctx.params.id),
    result = { projectId: p.id, progress: pmProgress(p), openItems: pmOpenItems(p) };
  if (!pmCost(ctx)) return result;
  const from = ctx.query.get('from') ? pmDate(ctx.query.get('from'), false) : '',
    to = ctx.query.get('to') ? pmDate(ctx.query.get('to'), false) : '';
  if (from && to && to < from) fail('报表日期不正确');
  const entries = pmRows('cost_entries', p.id),
    period = entries.filter((e) => (!from || e.date >= from) && (!to || e.date <= to)),
    totals = {};
  for (const e of period) totals[e.bucket] = pmSum([totals[e.bucket] || 0, e.bucket==='revenue' ? FX.convertCents(e.amountCents,FX.sales(fxSettings()),'CNY',fxSettings()) : e.amountCents]);
  const direct = pmSum(
      ['directLabor', 'direct_external', 'direct_overhead', 'direct_expense', 'direct_material'].map(
        (k) => totals[k] || 0,
      ),
    ),
    incurred = pmSum(
      ['material', 'external', 'labor', 'overhead', 'wipLabor', 'wipOverhead']
        .map((k) => totals[k] || 0)
        .concat(direct),
    );
  const balance = {};
  for (const e of entries.filter((e) => !to || e.date <= to))
    balance[e.bucket] = pmSum([balance[e.bucket] || 0, e.amountCents]);
  const budgets = pmRows('baselines', p.id)
      .filter((b) => b.type === 'budget' && b.status === '已批准')
      .sort((a, b) => (b.approvedAt || '').localeCompare(a.approvedAt || '')),
    budget = budgets[0];
  const latest = new Map();
  for (const e of pmRows('cost_events', p.id).filter((e) => !to || e.date <= to)) {
    const old = latest.get(e.sourceKey);
    if (!old || old.revision < e.revision) latest.set(e.sourceKey, e);
  }
  const made = {},
    sold = {};
  for (const e of latest.values()) {
    if (e.source.type === 'productionOrders' && e.source.productId)
      made[e.source.productId] = pmSum([made[e.source.productId] || 0, e.snapshot.manufactured || 0]);
    for (const [pid, cents] of Object.entries(e.source.productCosts || {}))
      sold[pid] = pmSum([sold[pid] || 0, cents]);
  }
  const manufacturedRemainders = Object.entries(made).map(([pid, cents]) => ({
    productId: pid,
    remainingCents: pmSum([cents, -(sold[pid] || 0)]),
  }));
  const finishedBalanceCents = pmSum(manufacturedRemainders.map((r) => Math.max(0, r.remainingCents))),
    manufacturingVarianceCents = pmSum(manufacturedRemainders.map((r) => Math.min(0, r.remainingCents)));
  const revenue = totals.revenue || 0,
    cogs = totals.cogs || 0;
  return {
    ...result,
    from,
    to,
    totals,
    currency:'CNY',exchangeRate:fxSettings().currency?.cnyToPhp??null,
    entries: period.map(e=>e.bucket==='revenue'?{...e,originalCurrency:FX.sales(fxSettings()),originalAmountCents:e.amountCents,amountCents:FX.convertCents(e.amountCents,FX.sales(fxSettings()),'CNY',fxSettings())}:e),
    actualIncurredCents: incurred,
    revenueCents: revenue,
    cogsCents: cogs,
    directExpenseCents: direct,
    profitCents: pmSum([revenue, -cogs, -direct]),
    wipCents: pmSum([balance.wip || 0, balance.wipLabor || 0, balance.wipOverhead || 0]),
    manufacturedCents: balance.manufactured || 0,
    finishedBalanceCents,
    manufacturingVarianceCents,
    manufacturedRemainders,
    finishedBalanceBasis: '按制造成品分别核对未结转成本；共用库存成本差异单列，库存数量仍以库存台账为准',
    committedCents: balance.committed || 0,
    budget: budget || null,
    forecastProfitCents: budget
      ? pmSum([
          budget.revenueCents,
          -pmSum(
            [
              'material',
              'external',
              'labor',
              'overhead',
              'wipLabor',
              'wipOverhead',
              'directLabor',
              'direct_external',
              'direct_overhead',
              'direct_expense',
              'direct_material',
            ].map((k) => balance[k] || 0),
          ),
          -budget.remainingCents,
        ])
      : null,
  };
}
function pmCostData(ctx) {
  const p = pmProject(ctx, ctx.params.id);
  const can = pmCost(ctx);
  const strip = (o) => {
    if (can) return o;
    const { rateCents, amountCents, sourceCents, ...r } = o;
    return r;
  };
  return {
    worklogs: pmRows('worklogs', p.id)
      .filter((w) => can || w.workerId === ctx.user.id)
      .map(strip),
    allocations: can ? pmRows('allocations', p.id) : [],
    budgets: can ? pmRows('baselines', p.id).filter((b) => b.type === 'budget') : [],
  };
}
function pmExport(ctx) {
  pmPerm(ctx, 'export');
  if (!pmCost(ctx)) fail('需要成本权限', 403);
  const r = pmReport(ctx);
  const cell = (v) => {
    let s = String(v ?? '');
    if (/^[\s\x00-\x1f]*[=+@-]/.test(s) && !/^[-+]?\d+(\.\d+)?$/.test(s)) s = "'" + s;
    return '"' + s.replace(/"/g, '""') + '"';
  };
  const rows = [
    ['日期', '来源类型', '来源ID', '来源单号', '科目', '金额(分)', '事件ID'],
    ...r.entries.map((e) => [
      e.date,
      e.source.type,
      e.source.id,
      e.source.no || '',
      e.bucket,
      e.amountCents,
      e.eventId,
    ]),
  ];
  return {
    [RAW]: {
      type: 'text/csv; charset=utf-8',
      body: Buffer.from('\uFEFF' + rows.map((r) => r.map(cell).join(',')).join('\r\n')),
      headers: {
        'Cache-Control': 'no-store',
        'Content-Disposition': 'attachment; filename="project-costs.csv"',
      },
    },
  };
}

/* ---------- 项目计划优化、共享资源、物料预留与转换队列 ---------- */

function pmCancelProduction(ctx) {
  pmPerm(ctx, 'edit');
  const p = pmProject(ctx, ctx.params.id, true);
  productionGate(ctx, 'production.issue', 'production.complete', 'inv.in', 'inv.out');
  if (!ctx.perms.has('inv.void')) fail('生产撤销需要库存作废权限', 403);
  return pmRequest(ctx, p.id, 'production-cancel', () => {
    const o = productionGet(ctx, ctx.params.orderId);
    if (o.projectId !== p.id || o.status === '已取消') fail('生产订单不属于项目或已取消');
    if (!str(ctx.body.reason, 500)) fail('撤销原因必填');
    if (needApprove('in') || needApprove('out'))
      if (!ctx.perms.has('inv.approve')) fail('需要库存审核权限', 403);
    if (o.receiptDocId) {
      const receipt = get('stockDocs', o.receiptDocId);
      const logs = list('stockLogs').filter(
        (l) => l.productId === o.productId && (l.wh || DEFAULT_WH) === o.receiptWh,
      );
      const receiptIndex = logs.findIndex((l) => l.ref === receipt.no);
      if (receiptIndex < 0 || logs.slice(0, receiptIndex).some((l) => l.qty < 0))
        fail('完工品已有后续出库或无法确认来源，禁止直接撤销', 409);
    }
    ctx.pmUndoProduction = o.id;
    try {
      if (o.receiptDocId) voidStockDoc(ctx, o.receiptDocId, true);
      if (o.issueDocId) voidStockDoc(ctx, o.issueDocId, true);
    } finally {
      delete ctx.pmUndoProduction;
    }
    if (o.issueDocNo) o.voidedIssueDocNo = o.issueDocNo;
    if (o.receiptDocNo) o.voidedReceiptDocNo = o.receiptDocNo;
    delete o.issueDocId;
    delete o.receiptDocId;
    o.status = '已取消';
    o.cancelReason = str(ctx.body.reason, 500);
    o.cancelledBy = ctx.user.id;
    o.cancelledAt = new Date().toISOString();
    put('productionOrders', o);
    for (const r of pmRows('reservations', p.id).filter(
      (r) => r.productionOrderId === o.id && r.status === '有效',
    )) {
      r.status = '已释放';
      r.reason = '生产撤销';
      pmPut('reservations', r);
    }
    // Labor/services actually incurred survive a cancellation as direct project costs.
    for (const w of pmRows('worklogs', p.id).filter((w) => w.productionOrderId === o.id)) {
      pmSyncWork(w);
    }
    for (const a of pmRows('allocations', p.id).filter((a) => a.productionOrderId === o.id)) {
      pmSyncAllocation(a);
    }
    return maskProduction(ctx, o);
  });
}
function pmPurchaseSync(o) {
  const allocations = pmRows('business_allocations').filter(
    (a) => a.sourceType === 'purchases' && a.sourceId === o.id,
  );
  const sums = {};
  if (o.projectId)
    sums[o.projectId] =
      o.status === '已作废'
        ? 0
        : pmSum(
            (o.items || []).map((i) =>
              productionCents([
                [Math.max(0, i.qty - (i.fulfilledQty || 0)), orderLineEffectiveBasePrice(o, i)],
              ]),
            ),
          );
  for (const a of allocations) {
    const line = o.items[a.sourceLine];
    if (!line) fail('已分配采购明细不允许删除');
    const portion = Math.max(0, line.qty - (line.fulfilledQty || 0)) / line.qty;
    const total = productionCents([[a.qtyUnits / 10000, portion, orderLineEffectiveBasePrice(o, line)]]);
    sums[a.projectId] = pmSum([sums[a.projectId] || 0, o.status === '已作废' ? 0 : total]);
  }
  for (const [pid, committed] of Object.entries(sums))
    pmSync('purchase:' + o.id, pid, { committed }, { type: 'purchases', id: o.id, no: o.no }, o.date);
}
function pmReturnSync(d) {
  const ret = get('salesReturns', d.srcOrderId);
  if (!ret) return;
  const origin = get('sales', ret.srcId),
    allocs = origin
      ? pmRows('business_allocations').filter((a) => a.sourceType === 'sales' && a.sourceId === origin.id)
      : [],
    pids = new Set([d.projectId, ret.projectId, ...allocs.map((a) => a.projectId)].filter(Boolean));
  const productCosts = Object.fromEntries([...pids].map((id) => [id, {}]));
  const totals = Object.fromEntries([...pids].map((p) => [p, { revenue: 0, cogs: 0 }]));
  const lineRevenues = (ret.items || []).map((i) =>
      i.tax?.netCents ?? productionCents([[i.qty, orderLineEffectiveBasePrice(ret, i)]]),
    ),
    freight = lineRevenues.some(Boolean)
      ? pmSplit(productionCents([[ret.shippingFee || 0]]), lineRevenues)
      : lineRevenues.map(() => 0);
  for (let k = 0; k < (ret.items || []).length; k++) {
    const line = ret.items[k],
      sourceLine = Number.isInteger(line.srcLine)
        ? line.srcLine
        : origin?.items.findIndex((i) => i.productId === line.productId),
      source = origin?.items[sourceLine],
      shares = allocs.filter((a) => a.sourceLine === sourceLine).sort((a, b) => a.id.localeCompare(b.id));
    const pid = d.projectId || ret.projectId;
    if (pid) shares.push({ projectId: pid, qtyUnits: pmQty(source?.qty || line.qty) });
    if (!shares.length) continue;
    const den = pmQty(source?.qty || line.qty),
      used = pmSum(shares.map((a) => a.qtyUnits));
    const weights = shares.map((a) => a.qtyUnits).concat(Math.max(0, den - used));
    const revs = pmSplit(pmSum([lineRevenues[k], freight[k]]), weights),
      costs = pmSplit(productionCents([[line.qty, d.items[k]?.price ?? line.cost ?? 0]]), weights);
    shares.forEach((a, i) => {
      totals[a.projectId].revenue -= revs[i];
      totals[a.projectId].cogs -= costs[i];
      productCosts[a.projectId][line.productId] = pmSum([
        productCosts[a.projectId][line.productId] || 0,
        -costs[i],
      ]);
    });
  }
  for (const [pid, values] of Object.entries(totals))
    pmSync(
      'salesReturn:' + d.id,
      pid,
      d.status === '正常' ? values : {},
      {
        type: 'salesReturns',
        id: ret.id,
        no: ret.no,
        stockDocId: d.id,
        productCosts: d.status === '正常' ? productCosts[pid] : {},
      },
      d.status === '已作废' ? today() : d.date,
    );
}

function pmBeforeDelete(col, id) {
  if (['sales', 'purchases', 'salesReturns', 'purchaseReturns', 'stockDocs', 'expenses'].includes(col)) {
    const o = get(col, id);
    if (o?.projectId && get('projects', o.projectId)?.pmVersion)
      fail('项目业务单据保留审计链路，不允许物理删除', 409);
    if (
      pmRows('links').some((l) => l.type === col && l.sourceId === id) ||
      pmRows('business_allocations').some((l) => l.sourceType === col && l.sourceId === id) ||
      pmRows('allocations').some((l) => l.sourceType === col && l.sourceId === id)
    )
      fail('单据被项目引用，不允许物理删除', 409);
  }
  if (col === 'products' && pmRows('tasks').some((t) => t.productId === id))
    fail('商品被项目任务引用，不能删除', 409);
}
function pmMigrateProjects() {
  if (
    !enabledModules().includes('projects') ||
    (getMeta('projectManagementMigration', false) && !list('projects').some((p) => !p.pmVersion))
  )
    return;
  tx(() => {
    pmRestoring = true;
    try {
      const users = db.prepare('SELECT id,name FROM users').all(),
        find = (name) => {
          const matches = users.filter((u) => u.name === name);
          return matches.length === 1 ? matches[0].id : '';
        };
      for (const p of list('projects').filter((p) => !p.pmVersion)) {
        p.pmVersion = 1;
        p.version = 1;
        p.no ||= nextNo({ col: 'projects', prefix: 'PRJ' });
        p.creatorId ||= find(p.creator);
        p.managerId ||= find(p.manager);
        p.legacyStatus = p.status;
        p.status = p.status === '已结束' ? '历史结束' : p.status === '暂停' ? '暂停' : '执行中';
        put('projects', p);
        pmPut('baselines', {
          id: uid(),
          projectId: p.id,
          type: 'legacy_import',
          reason: '保留原项目ID与历史状态，不补造审批或结项记录',
          at: new Date().toISOString(),
        });
      }
      for (const col of [
        'sales',
        'purchases',
        'salesReturns',
        'purchaseReturns',
        'stockDocs',
        'productionOrders',
      ])
        for (const o of list(col)) {
          const p = o.projectId
            ? get('projects', o.projectId)
            : list('projects').find((p) => p.name === o.project);
          if (p?.pmVersion) {
            o.projectId = p.id;
            o.project = p.name;
            put(col, o);
          }
        }
    } finally {
      pmRestoring = false;
    }
    for (const col of ['productionOrders', 'sales', 'purchases', 'stockDocs'])
      for (const o of list(col)) pmCostDocument(col, o, null);
    setMeta('projectManagementMigration', true);
  });
}

function pmMaterialReturn(ctx) {
  pmPerm(ctx, 'edit');
  if (!ctx.perms.has('inv.in')) fail('需要入库权限', 403);
  const p = pmProject(ctx, ctx.params.id, true),
    b = ctx.body;
  return pmRequest(ctx, p.id, 'material-return', () => {
    const source = pmSource(ctx, 'stockDocs', b.sourceId);
    if (
      source.projectId !== p.id ||
      source.dir !== 'out' ||
      source.status !== '正常' ||
      source.productionOrderId ||
      source.srcOrderId
    )
      fail('只能退回本项目直接领料出库；生产领料请走生产撤销流程', 409);
    const line = pmInt(b.sourceLine, '来源明细', 10000),
      original = source.items[line];
    if (!original) fail('来源明细不存在');
    const product = get('products', original.productId);
    if (!product || product.serial) fail('序列号物料请通过原单作废处理');
    const quantity = pmQty(b.qty);
    unitQty(product, { qty: b.qty });
    if (!quantity) fail('退料数量不能为空');
    const previous = list('stockDocs')
        .filter((d) => d.projectReturnOf === source.id && ['正常', '待审核'].includes(d.status))
        .flatMap((d) => d.projectReturnMap || [])
        .filter((r) => r.line === line),
      used = pmSum(previous.map((r) => r.units)),
      full = pmQty(original.qty);
    if (used + quantity > full) fail('累计退料超过原领料数量', 409);
    const total = original.costCents ?? productionCents([[original.qty, original.price || 0]]),
      proportional = (u) => Number((BigInt(total) * BigInt(u) + BigInt(full) / 2n) / BigInt(full)),
      amount = proportional(used + quantity) - proportional(used),
      wh = source.wh || DEFAULT_WH;
    const batches = product.batch ? original.batches || [] : [{ qty: original.qty }];
    if (product.batch && !batches.length) fail('原领料缺少批次分配，不能盲目退料', 409);
    let left = quantity;
    const parts = [];
    for (let i = 0; i < batches.length && left; i++) {
      const batch = batches[i],
        returned = pmSum(previous.filter((r) => r.batchIndex === i).map((r) => r.units)),
        take = Math.min(left, pmQty(batch.qty) - returned);
      if (take > 0) {
        parts.push({ line, units: take, batchIndex: i, batch });
        left -= take;
      }
    }
    if (left) fail('来源批次可退数量不足', 409);
    const costs = pmSplit(
      amount,
      parts.map((r) => r.units),
    );
    const items = parts.map((r, i) => {
      const q = r.units / 10000;
      const batch = product.batch
        ? list('batches').find(
            (v) =>
              v.productId === product.id &&
              (v.wh || DEFAULT_WH) === wh &&
              v.no === r.batch.no &&
              (!r.batch.expDate || v.expDate === r.batch.expDate),
          )
        : null;
      return {
        productId: product.id,
        qty: q,
        price: costs[i] / 100 / q,
        costCents: costs[i],
        note: '项目退料，来源 ' + source.no,
        ...(product.batch
          ? {
              batch: {
                no: r.batch.no || batch?.no,
                prodDate: batch?.prodDate || '',
                expDate: r.batch.expDate || batch?.expDate || '',
              },
            }
          : {}),
      };
    });
    const pending = needApprove('in'),
      d = {
        id: uid(),
        no: nextNo(DOC.in),
        projectId: p.id,
        project: p.name,
        projectReturnOf: source.id,
        projectReturnMap: parts.map(({ batch, ...r }) => r),
        dir: 'in',
        type: '其他入库',
        wh,
        date: productionDate(ctx, b.date),
        time: hhmm(),
        items,
        status: pending ? '待审核' : '正常',
        creator: ctx.user.name,
        creatorId: ctx.user.id,
        createdAt: new Date().toISOString(),
        remark: str(b.reason, 500) || '按原领料成本退料',
      };
    if (!pending) postStockDoc(ctx, d);
    put('stockDocs', d);
    return maskStockDoc(ctx, d);
  });
}

function pmBusinessVisible(ctx, o) {
  const p = o?.projectId && get('projects', o.projectId);
  return !p?.pmVersion || pmCanSee(ctx, p);
}
function pmBusinessAccess(ctx, o) {
  if (!pmBusinessVisible(ctx, o)) fail('没有来源项目访问权限', 403);
}
function pmRouteAccess(ctx, url) {
  let m = /^\/api\/orders\/(sales|purchase|salesReturn|purchaseReturn)\/([^/]+)/.exec(url);
  if (m) {
    const col = {
        sales: 'sales',
        purchase: 'purchases',
        salesReturn: 'salesReturns',
        purchaseReturn: 'purchaseReturns',
      }[m[1]],
      o = get(col, m[2]);
    if (o) pmBusinessAccess(ctx, o);
  }
  m = /^\/api\/stockdocs\/([^/]+)/.exec(url);
  if (m) {
    const o = get('stockDocs', m[1]);
    if (o) pmBusinessAccess(ctx, o);
  }
}
function pmQty(q) {
  if (!Number.isFinite(q) || q < 0 || q > 1e9 || Math.abs(q - round4(q)) > 1e-8)
    fail('数量必须为最多4位小数的非负数');
  return Math.round(q * 10000);
}

function pmPlan(ctx) {
  pmPerm(ctx, 'edit');
  const p = pmProject(ctx, ctx.params.id, true),
    b = ctx.body;
  return pmRequest(ctx, p.id, 'plan-change', () => {
    if (!['执行中', '暂停'].includes(p.status) || !str(b.reason, 1000))
      fail('计划变更需执行／暂停状态和原因');
    const tasks = Array.isArray(b.tasks) ? b.tasks : [],
      dependencies = Array.isArray(b.dependencies) ? b.dependencies : [];
    if ((!tasks.length && !dependencies.length) || tasks.length > 500 || dependencies.length > 1000)
      fail('变更任务或依赖不正确');
    const clean = tasks.map((patch) => {
      const old = patch.id && pmGet('tasks', patch.id);
      if (patch.id && (!old || old.projectId !== p.id)) fail('变更任务不属于项目');
      if (!old && !str(patch.name, 100)) fail('新任务名称必填');
      if (patch.cancel && list('productionOrders').some((o) => o.taskId === old?.id && o.status !== '已取消'))
        fail('任务还有未取消生产订单');
      const r = { id: old?.id || uid(), isNew: !old };
      for (const k of ['startDate', 'endDate']) if (patch[k] != null) r[k] = pmDate(patch[k]);
      for (const k of ['weight', 'plannedMinutes'])
        if (patch[k] != null) r[k] = pmInt(patch[k], k, k === 'weight' ? 100000 : 1e7);
      if (patch.resourceId) {
        if (pmGet('resources', patch.resourceId)?.projectId !== p.id) fail('资源不属于项目');
        r.resourceId = patch.resourceId;
      } else if (patch.resourceId === '') r.resourceId = '';
      if (patch.assigneeId) {
        if (
          ![p.creatorId, p.managerId, ...pmRows('members', p.id).map((m) => m.userId)].includes(
            patch.assigneeId,
          )
        )
          fail('负责人不是项目成员');
        r.assigneeId = patch.assigneeId;
      }
      if (!old) {
        r.name = str(patch.name, 100);
        r.kind = ['普通任务', '生产工序', '里程碑'].includes(patch.kind) ? patch.kind : '普通任务';
        r.assigneeId ||= ctx.user.id;
      }
      r.cancel = !!patch.cancel;
      return r;
    });
    const allIds = new Set([...pmRows('tasks', p.id).map((t) => t.id), ...clean.map((t) => t.id)]);
    for (const e of dependencies)
      if (!allIds.has(e.beforeId) || !allIds.has(e.afterId) || e.beforeId === e.afterId)
        fail('变更依赖不正确');
    return pmPut('baselines', {
      id: uid(),
      projectId: p.id,
      type: 'plan_change',
      status: '待审批',
      tasks: clean,
      dependencies,
      baseHash: pmHash(Buffer.from(JSON.stringify([pmRows('tasks', p.id), pmRows('dependencies', p.id)]))),
      reason: str(b.reason, 1000),
      creatorId: ctx.user.id,
    });
  });
}
function pmPlanApprove(ctx) {
  pmPerm(ctx, 'approve');
  const p = pmProject(ctx, ctx.params.id, true);
  return pmRequest(ctx, p.id, 'plan-change-approve', () => {
    const c = pmGet('baselines', ctx.params.changeId);
    if (!c || c.projectId !== p.id || c.status !== '待审批' || c.type !== 'plan_change')
      fail('计划变更不存在');
    if (c.creatorId === ctx.user.id) fail('不能审批本人变更', 403);
    if (
      c.baseHash !==
      pmHash(Buffer.from(JSON.stringify([pmRows('tasks', p.id), pmRows('dependencies', p.id)])))
    )
      fail('任务已变更，请重新申请', 409);
    for (const patch of c.tasks) {
      const t = patch.isNew
        ? {
            id: patch.id,
            projectId: p.id,
            name: patch.name,
            kind: patch.kind,
            parentId: '',
            status: '未开始',
            progress: 0,
            weight: 1,
            plannedMinutes: 0,
            assigneeId: patch.assigneeId,
            creatorId: c.creatorId,
            version: 0,
          }
        : pmGet('tasks', patch.id);
      if (!patch.isNew && ['已完成', '已取消'].includes(t.status)) fail('已终结任务不可更改');
      for (const k of ['startDate', 'endDate', 'resourceId', 'assigneeId', 'weight', 'plannedMinutes'])
        if (patch[k] != null) t[k] = patch[k];
      if (t.startDate && t.endDate && t.endDate < t.startDate) fail('任务结束早于开始');
      if (patch.cancel) {
        if (
          pmRows('tasks', p.id).some(
            (ch) => ch.parentId === t.id && !['已取消', '已完成'].includes(ch.status),
          )
        )
          fail('请先处理子任务');
        if (list('productionOrders').some((o) => o.taskId === t.id && o.status !== '已取消'))
          fail('仍有生产订单');
        t.status = '已取消';
        t.weight = 0;
        for (const e of pmRows('dependencies', p.id).filter((e) => e.beforeId === t.id || e.afterId === t.id))
          db.prepare('DELETE FROM project_dependencies WHERE id=?').run(e.id);
      }
      t.version++;
      pmPut('tasks', t);
    }
    for (const e of c.dependencies || []) {
      const old = pmRows('dependencies', p.id).find(
        (x) => x.beforeId === e.beforeId && x.afterId === e.afterId,
      );
      if (e.remove) {
        if (old) db.prepare('DELETE FROM project_dependencies WHERE id=?').run(old.id);
      } else if (!old)
        pmPut('dependencies', { id: uid(), projectId: p.id, beforeId: e.beforeId, afterId: e.afterId });
    }
    const edges = pmRows('dependencies', p.id),
      visit = (id, path = new Set()) => {
        if (path.has(id)) fail('任务依赖循环');
        path = new Set(path).add(id);
        for (const e of edges.filter((x) => x.beforeId === id)) visit(e.afterId, path);
      };
    for (const t of pmRows('tasks', p.id)) visit(t.id);
    c.status = '已批准';
    c.approvedBy = ctx.user.id;
    c.approvedAt = new Date().toISOString();
    c.result = pmRows('tasks', p.id);
    return pmPut('baselines', c);
  });
}
function pmReject(ctx) {
  const p = pmProject(ctx, ctx.params.id, true),
    b = ctx.body,
    kind = { worklog: 'worklogs', allocation: 'allocations', budget: 'baselines', plan: 'baselines' }[b.type];
  if (!kind) fail('审批类型不正确');
  pmPerm(ctx, b.type === 'plan' ? 'approve' : 'costapprove');
  return pmRequest(ctx, p.id, 'reject', () => {
    const o = pmGet(kind, b.id);
    if (!o || o.projectId !== p.id || o.status !== '待审批' || !str(b.reason, 1000))
      fail('待审批记录或驳回原因不正确');
    o.status = '已驳回';
    o.rejectReason = str(b.reason, 1000);
    o.rejectedBy = ctx.user.id;
    pmPut('approvals', {
      id: uid(),
      projectId: p.id,
      action: 'reject-' + b.type,
      sourceId: o.id,
      reason: o.rejectReason,
      by: ctx.user.id,
      at: new Date().toISOString(),
    });
    return pmPut(kind, o);
  });
}
function pmRemoveMember(ctx) {
  pmPerm(ctx, 'edit');
  const p = pmProject(ctx, ctx.params.id, true);
  return pmRequest(ctx, p.id, 'remove-member', () => {
    const m = pmGet('members', ctx.params.memberId);
    if (!m || m.projectId !== p.id) fail('成员不存在', 404);
    if (
      [p.creatorId, p.managerId].includes(m.userId) ||
      pmRows('tasks', p.id).some((t) => t.assigneeId === m.userId && !['已完成', '已取消'].includes(t.status))
    )
      fail('负责人或仍有任务的成员不能移除');
    db.prepare('DELETE FROM project_members WHERE id=?').run(m.id);
    return { id: m.id, removed: true };
  });
}
function pmResource(ctx) {
  pmPerm(ctx, 'task');
  const p = pmProject(ctx, ctx.params.id, true),
    b = ctx.body;
  return pmRequest(ctx, p.id, 'resource', () => {
    const kind = ['人员', '设备'].includes(b.kind) ? b.kind : '人员',
      userId = kind === '人员' ? str(b.userId, 64) : '';
    if (kind === '人员' && !userId) fail('请选择对应人员');
    if (userId && !S.userById.get(userId)) fail('人员不存在');
    const name = str(b.name, 100);
    if (!name) fail('资源名称必填');
    return pmPut('resources', {
      id: uid(),
      projectId: p.id,
      kind,
      userId,
      name,
      capacityMinutes: pmInt(b.capacityMinutes ?? 480, '日容量', 1440),
      code: str(b.code, 64) || userId || uid(),
    });
  });
}
function pmSchedule(ctx) {
  const p = pmProject(ctx, ctx.params.id),
    tasks = pmRows('tasks', p.id),
    dependencies = pmRows('dependencies', p.id),
    resources = pmRows('resources', p.id),
    visible = list('projects').filter((p) => pmCanSee(ctx, p)),
    days = {};
  const workdays = (start, end) => {
    const a = new Date(start + 'T12:00:00'),
      b = new Date(end + 'T12:00:00'),
      out = [];
    for (let i = 0; a <= b && i < 3660; i++, a.setDate(a.getDate() + 1))
      if (![0, 6].includes(a.getDay())) out.push(fmtDate(a));
    return out;
  };
  for (const project of visible)
    for (const t of pmRows('tasks', project.id)) {
      if (['已取消', '已完成'].includes(t.status) || !t.startDate || !t.endDate) continue;
      const r = pmGet('resources', t.resourceId),
        code = r
          ? r.kind === '人员'
            ? 'person:' + r.userId
            : 'machine:' + r.code
          : 'person:' + t.assigneeId,
        capacity = r?.capacityMinutes ?? 480,
        dates = workdays(t.startDate, t.endDate);
      if (!dates.length) continue;
      const shares = pmSplit(
        t.plannedMinutes,
        dates.map(() => 1),
      );
      dates.forEach((date, i) => {
        const key = code + '|' + date,
          cell =
            days[key] ||
            (days[key] = {
              resource: code,
              name: r?.name || S.userById.get(t.assigneeId)?.name || t.assigneeId,
              date,
              minutes: 0,
              capacity,
              projectIds: [],
            });
        cell.minutes += shares[i];
        cell.capacity = Math.min(cell.capacity, capacity);
        if (!cell.projectIds.includes(project.id)) cell.projectIds.push(project.id);
      });
    }
  return {
    projectId: p.id,
    tasks,
    dependencies,
    resources,
    load: Object.values(days)
      .filter((x) => x.projectIds.includes(p.id))
      .map((x) => ({ ...x, overloaded: x.minutes > x.capacity })),
    limitedScope: !ctx.perms.has('project.all'),
  };
}
function pmReservation(ctx) {
  pmPerm(ctx, 'edit');
  if (!ctx.perms.has('inv.view')) fail('需要库存查看权限', 403);
  const p = pmProject(ctx, ctx.params.id, true),
    b = ctx.body;
  return pmRequest(ctx, p.id, 'reserve', () => {
    if (p.status !== '执行中') fail('只有执行中项目可预留');
    const mo = get('productionOrders', b.productionOrderId);
    if (!mo || mo.projectId !== p.id || mo.status !== '待领料') fail('只能为待领料生产订单预留');
    productionGet(ctx, mo.id);
    const rows = mo.bomSnapshot
      .filter((l) => l.productId)
      .map((l) => ({ productId: l.productId, units: pmQty(round4(l.qty * mo.qty)) }));
    if (!rows.length) fail('没有需要预留的物料');
    if (pmRows('reservations', p.id).some((r) => r.productionOrderId === mo.id && r.status === '有效'))
      fail('订单已有有效预留', 409);
    const needs = new Map();
    for (const row of rows) needs.set(row.productId, pmSum([needs.get(row.productId) || 0, row.units]));
    for (const [productId, units] of needs) {
      const prod = get('products', productId);
      if (pmQty(openApi.stockAvailability(prod, mo.issueWh).available) < units)
        fail('可用库存不足，预留整批回滚', 409);
    }
    return rows.map((row) =>
      pmPut('reservations', {
        id: uid(),
        projectId: p.id,
        productionOrderId: mo.id,
        productId: row.productId,
        wh: mo.issueWh,
        units: row.units,
        remainingUnits: row.units,
        status: '有效',
      }),
    );
  });
}
function pmReleaseReservation(ctx) {
  pmPerm(ctx, 'edit');
  const p = pmProject(ctx, ctx.params.id, true);
  return pmRequest(ctx, p.id, 'release-reservation', () => {
    const r = pmGet('reservations', ctx.params.reservationId);
    if (!r || r.projectId !== p.id || r.status !== '有效') fail('预留不存在或已处理');
    r.status = '已释放';
    r.reason = str(ctx.body.reason, 300) || '主动释放';
    return pmPut('reservations', r);
  });
}
// Project rows store ten-thousandths of a base unit. The shared stock interface uses base units.
function pmReservedQuantity(productId, wh, owner) {
  const rows = db.prepare(`SELECT data FROM project_reservations
    WHERE json_extract(data,'$.productId')=? AND json_extract(data,'$.wh')=?
    AND json_extract(data,'$.status')='有效'`).all(productId, wh);
  const units = rows.map(row => JSON.parse(row.data)).filter(r =>
    !(owner?.type === 'production' && owner.id === r.productionOrderId) &&
    !(owner?.type === 'project' && owner.id === r.projectId)
  ).map(r => r.remainingUnits);
  return pmSum(units) / 10000;
}
function validateRestoredReservations() {
  const balances = db.prepare(`SELECT product_id, warehouse_id FROM open_reservations WHERE status='active'
    UNION SELECT json_extract(data,'$.productId'), json_extract(data,'$.wh') FROM project_reservations
    WHERE json_extract(data,'$.status')='有效'`).all();
  for (const { product_id, warehouse_id } of balances) {
    const p = get('products', product_id);
    if (!p || !get('warehouses', warehouse_id) || openApi.reserved(product_id, warehouse_id) > whQty(p, warehouse_id))
      fail('备份中销售及项目的有效预留超过仓库现存量或引用无效', 422);
  }
}
function pmConsumeReservations(ctx, p, wh, qty) {
  if (!ctx.productionOrderId || ctx.pmUndoProduction) return;
  let left = pmQty(qty);
  for (const r of pmRows('reservations').filter(
    (r) =>
      r.status === '有效' &&
      r.productionOrderId === ctx.productionOrderId &&
      r.productId === p.id &&
      r.wh === wh,
  )) {
    const take = Math.min(left, r.remainingUnits);
    r.remainingUnits -= take;
    left -= take;
    if (!r.remainingUnits) r.status = '已领用';
    pmPut('reservations', r);
  }
}
function pmShortages(ctx) {
  const p = pmProject(ctx, ctx.params.id);
  if (!ctx.perms.has('inv.view') || !ctx.perms.has('production.view')) fail('需要库存及生产查看权限', 403);
  const needs = {};
  for (const o of list('productionOrders').filter(
    (o) => o.projectId === p.id && o.status === '待领料' && productionOwn(ctx, o),
  ))
    for (const l of o.bomSnapshot.filter((l) => l.productId)) {
      const key = l.productId + '|' + o.issueWh;
      needs[key] ??= { productId: l.productId, wh: o.issueWh, needUnits: 0 };
      needs[key].needUnits += pmQty(round4(l.qty * o.qty));
    }
  return Object.values(needs).map((r) => {
    const p = get('products', r.productId),
      available = pmQty(openApi.stockAvailability(p, r.wh, { type: 'project', id: ctx.params.id }).available);
    return {
      ...r,
      name: p.name,
      unit: p.unit,
      need: r.needUnits / 10000,
      available: available / 10000,
      shortage: Math.max(0, r.needUnits - available) / 10000,
    };
  });
}
function pmPurchaseSuggestion(ctx) {
  pmPerm(ctx, 'edit');
  if (!ctx.perms.has('purchase')) fail('需要采购权限', 403);
  const p = pmProject(ctx, ctx.params.id, true);
  return pmRequest(ctx, p.id, 'purchase-suggestion', () => {
    const rows = pmShortages(ctx).filter((r) => r.shortage > 0);
    if (!rows.length) fail('没有缺料');
    const supplier = get('suppliers', ctx.body.supplierId);
    if (!supplier) fail('供应商不存在');
    const b = {
      partyId: supplier.id,
      date: today(),
      project: p.name,
      projectId: p.id,
      items: rows.map((r) => ({
        productId: r.productId,
        qty: r.shortage,
        price: get('products', r.productId).cost || 0,
      })),
      remark: '项目缺料建议 ' + p.no,
    };
    return maskOrder(ctx, 'purchase', saveOrder({ ...ctx, body: b }, 'purchase', null, true));
  });
}
function pmBusinessAllocation(ctx) {
  pmPerm(ctx, 'edit');
  const p = pmProject(ctx, ctx.params.id, true),
    b = ctx.body;
  return pmRequest(ctx, p.id, 'business-allocation', () => {
    if (!['sales', 'purchases'].includes(b.sourceType)) fail('仅支持销售或采购明细分配');
    const o = pmSource(ctx, b.sourceType, b.sourceId);
    if (o.projectId) fail('来源已整单归属项目，请勿重复分配');
    if (linkedOrderDocs(o, b.sourceType === 'sales' ? 'sales' : 'purchase', true).length)
      fail('过账后不能更改项目分配', 409);
    const line = pmInt(b.sourceLine, '明细行', 10000),
      item = o.items?.[line];
    if (!item) fail('来源行不存在');
    if (p.customerId && o.customerId && p.customerId !== o.customerId) fail('项目客户不一致');
    const units = pmQty(b.qty);
    if (!units) fail('分配数量不能为空');
    const used = pmSum(
      pmRows('business_allocations')
        .filter((a) => a.sourceId === o.id && a.sourceLine === line)
        .map((a) => a.qtyUnits),
    );
    if (used + units > pmQty(item.qty)) fail('来源明细分配超额', 409);
    const a = pmPut('business_allocations', {
      id: uid(),
      projectId: p.id,
      sourceType: b.sourceType,
      sourceId: o.id,
      sourceLine: line,
      qtyUnits: units,
      creatorId: ctx.user.id,
    });
    pmCostDocument(b.sourceType, o, o);
    return a;
  });
}
function pmBatchAllocation(ctx) {
  pmPerm(ctx, 'costedit');
  if (!pmCost(ctx)) fail('需要成本权限', 403);
  const p = pmProject(ctx, ctx.params.id, true),
    b = ctx.body;
  return pmRequest(ctx, p.id, 'cost-batch-allocation', () => {
    const ex = pmSource(ctx, 'expenses', b.sourceId);
    if (!['已批准', '部分付款', '已付款'].includes(ex.status)) fail('报销尚未批准');
    const line = pmInt(b.sourceLine, '来源行', 10000);
    if (!ex.lines?.[line]) fail('来源行不存在');
    const total = pmCents(b.amountCents),
      rows = Array.isArray(b.targets) ? b.targets : [];
    if (!rows.length || rows.length > 100) fail('分摊目标不正确');
    const used = pmSum(
      pmRows('allocations')
        .filter(
          (a) => a.sourceId === ex.id && a.sourceLine === line && !['已冲回', '已驳回'].includes(a.status),
        )
        .map((a) => a.amountCents),
    );
    const sourceCents = productionCents([[ex.lines[line].amount]]);
    if (total + used > sourceCents) fail('累计分摊超额', 409);
    const shares = pmSplit(
      total,
      rows.map((r) => pmInt(r.weight, '分摊基数', 1e9)),
    );
    return rows.map((r, i) => {
      const target = pmProject(ctx, r.projectId, true);
      return pmPut('allocations', {
        id: uid(),
        projectId: target.id,
        sourceType: 'expenses',
        sourceId: ex.id,
        sourceNo: ex.no,
        sourceLine: line,
        sourceCents,
        amountCents: shares[i],
        category: 'expense',
        productionOrderId: '',
        basis: str(b.basis, 300) || '按基数分摊',
        status: '待审批',
        creatorId: ctx.user.id,
      });
    });
  });
}
function pmSummary(ctx) {
  const rows = list('projects').filter((p) => pmCanSee(ctx, p));
  return rows.map((p) => {
    const sub = { ...ctx, params: { ...ctx.params, id: p.id } };
    return { ...pmMaskProject(ctx, p), report: pmReport(sub) };
  });
}
function pmConversion(ctx) {
  pmPerm(ctx, 'upload');
  const p = pmProject(ctx, ctx.params.id, true),
    v = pmGet('document_versions', ctx.params.versionId);
  if (!v || v.projectId !== p.id) fail('文档不存在');
  return pmRequest(ctx, p.id, 'conversion', () => {
    const existing = pmRows('conversion_jobs', p.id).find(
      (j) => j.versionId === v.id && ['排队中', '转换中'].includes(j.status),
    );
    if (existing) return existing;
    return pmPut('conversion_jobs', {
      id: uid(),
      projectId: p.id,
      versionId: v.id,
      status: '排队中',
      creatorId: ctx.user.id,
      createdAt: Date.now(),
    });
  });
}
function pmSTLToGLB(buf) {
  let values = [];
  if (buf.length >= 84 && 84 + buf.readUInt32LE(80) * 50 === buf.length) {
    const n = buf.readUInt32LE(80);
    if (n > 500000) throw Error('STL 超过50万三角形');
    for (let i = 0; i < n; i++)
      for (let k = 0; k < 9; k++) values.push(buf.readFloatLE(84 + i * 50 + 12 + k * 4));
  } else {
    for (const m of buf.toString().matchAll(/vertex\s+([+\-\d.eE]+)\s+([+\-\d.eE]+)\s+([+\-\d.eE]+)/g))
      values.push(+m[1], +m[2], +m[3]);
  }
  if (!values.length || values.length % 9 || values.length > 4500000 || !values.every(Number.isFinite))
    throw Error('STL 无有效网格');
  const bin = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => bin.writeFloatLE(v, i * 4));
  const min = [Infinity, Infinity, Infinity],
    max = [-Infinity, -Infinity, -Infinity];
  values.forEach((v, i) => {
    min[i % 3] = Math.min(min[i % 3], v);
    max[i % 3] = Math.max(max[i % 3], v);
  });
  let json = Buffer.from(
    JSON.stringify({
      asset: { version: '2.0' },
      buffers: [{ byteLength: bin.length }],
      bufferViews: [{ buffer: 0, byteOffset: 0, byteLength: bin.length }],
      accessors: [{ bufferView: 0, componentType: 5126, count: values.length / 3, type: 'VEC3', min, max }],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      nodes: [{ mesh: 0 }],
      scenes: [{ nodes: [0] }],
      scene: 0,
    }),
  );
  json = Buffer.concat([json, Buffer.alloc((4 - (json.length % 4)) % 4, 32)]);
  const out = Buffer.alloc(12 + 8 + json.length + 8 + bin.length);
  out.write('glTF');
  out.writeUInt32LE(2, 4);
  out.writeUInt32LE(out.length, 8);
  out.writeUInt32LE(json.length, 12);
  out.writeUInt32LE(0x4e4f534a, 16);
  json.copy(out, 20);
  out.writeUInt32LE(bin.length, 20 + json.length);
  out.writeUInt32LE(0x004e4942, 24 + json.length);
  bin.copy(out, 28 + json.length);
  return out;
}
let pmConversionBusy = false;
async function pmConvertTick() {
  if (pmConversionBusy) return;
  const job = pmRows('conversion_jobs').find((j) => j.status === '排队中');
  if (!job) return;
  pmConversionBusy = true;
  let work = '';
  try {
    job.status = '转换中';
    pmPut('conversion_jobs', job);
    const v = pmGet('document_versions', job.versionId),
      f = v && pmGet('file_objects', v.fileId);
    if (!f) throw Error('原文件不存在');
    let output;
    if (['glb', 'gltf'].includes(f.ext)) {
      output = pmReadFile(f);
    } else if (f.ext === 'stl') {
      output = pmSTLToGLB(pmReadFile(f));
    } else {
      if (!process.env.XERP_CAD_CONVERTER)
        throw Error('此格式需配置 XERP_CAD_CONVERTER 转换程序；原文件仍可下载');
      const spawn = require('node:child_process').spawn;
      work = fs.mkdtempSync(path.join(PM_UPLOAD_DIR, 'convert-'));
      const input = path.join(work, 'input.' + f.ext),
        dest = path.join(work, 'preview.glb');
      fs.writeFileSync(input, pmReadFile(f), { mode: 0o600 });
      await new Promise((resolve, reject) => {
        const child = spawn(process.env.XERP_CAD_CONVERTER, [input, dest], {
          shell: false,
          cwd: work,
          env: { PATH: process.env.PATH || '' },
          stdio: 'ignore',
        });
        const sizeGuard = setInterval(() => {
          try {
            if (fs.statSync(dest).size > PM_FILE_MAX) child.kill('SIGKILL');
          } catch {}
        }, 250);
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(Error('转换超过60秒'));
        }, 60000);
        child.on('error', (e) => {
          clearTimeout(timer);
          clearInterval(sizeGuard);
          reject(e);
        });
        child.on('exit', (code) => {
          clearTimeout(timer);
          clearInterval(sizeGuard);
          code === 0 ? resolve() : reject(Error('转换失败 ' + code));
        });
      });
      if (fs.statSync(dest).size > PM_FILE_MAX) throw Error('预览模型超限');
      output = fs.readFileSync(dest);
    }
    const ext = f.ext === 'gltf' ? 'gltf' : 'glb';
    pmValidateFile(output, ext);
    const hash = pmHash(output);
    pmStoreFile(output, hash);
    tx(() => {
      const current = pmGet('document_versions', job.versionId);
      if (!current || current.fileId !== f.id) fail('文档已变化', 409);
      const file = pmPut('file_objects', {
        id: uid(),
        projectId: job.projectId,
        name: 'preview.' + ext,
        ext,
        mime: PM_FORMATS[ext],
        sha256: hash,
        size: output.length,
        derived: true,
      });
      current.previewFileId = file.id;
      pmPut('document_versions', current);
      job.status = '已完成';
      job.fileId = file.id;
      job.finishedAt = Date.now();
      pmPut('conversion_jobs', job);
    });
  } catch (e) {
    job.status = '失败';
    job.error = String(e.message || e).slice(0, 500);
    job.finishedAt = Date.now();
    pmPut('conversion_jobs', job);
  } finally {
    if (work) fs.rmSync(work, { recursive: true, force: true });
    pmConversionBusy = false;
  }
}
function pmConversionData(ctx) {
  pmPerm(ctx, 'document');
  const p = pmProject(ctx, ctx.params.id);
  return pmRows('conversion_jobs', p.id);
}

async function pmReadArchive(req) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const file = path.join(BACKUP_DIR, 'incoming-' + uid() + '.db');
  const fd = fs.openSync(file, 'wx', 0o600);
  let size = 0;
  try {
    for await (const chunk of req) {
      size += chunk.length;
      if (size > 2 * 1024 * 1024 * 1024) fail('归档超过2GB上限', 413);
      fs.writeSync(fd, chunk);
    }
    if (size < 100) fail('数据库归档不完整');
    const reader = fs.openSync(file, 'r'),
      header = Buffer.alloc(16);
    try {
      fs.readSync(reader, header, 0, 16, 0);
    } finally {
      fs.closeSync(reader);
    }
    if (!header.equals(Buffer.from('SQLite format 3\0'))) fail('不是有效 SQLite 归档');
    return file;
  } catch (e) {
    try {
      fs.unlinkSync(file);
    } catch {}
    throw e;
  } finally {
    fs.closeSync(fd);
  }
}
async function pmArchiveBackup(ctx) {
  const file = await cloudSnapshot();
  if (fs.statSync(file).size > 2 * 1024 * 1024 * 1024) {
    fs.unlinkSync(file);
    fail('完整归档超过2GB，请使用服务器离线迁移方式', 413);
  }
  audit(ctx, '导出完整数据库归档', '包含项目图纸原件与预览');
  return {
    [RAW]: {
      type: 'application/octet-stream',
      file,
      temporary: true,
      headers: {
        'Cache-Control': 'no-store',
        'Content-Length': fs.statSync(file).size,
        'Content-Disposition': 'attachment; filename="xerp-full-' + today() + '.db"',
      },
    },
  };
}

const PM_FILE_DIR = path.join(DATA_DIR, 'project-files');
const PM_UPLOAD_DIR = path.join(DATA_DIR, 'project-uploads');
fs.mkdirSync(PM_FILE_DIR, { recursive: true });
fs.mkdirSync(PM_UPLOAD_DIR, { recursive: true });
const PM_FILE_MAX = 100 * 1024 * 1024,
  PM_FILE_QUOTA = 1024 * 1024 * 1024;
const PM_FORMATS = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  glb: 'model/gltf-binary',
  gltf: 'model/gltf+json',
  stl: 'model/stl',
  step: 'application/octet-stream',
  stp: 'application/octet-stream',
  iges: 'application/octet-stream',
  igs: 'application/octet-stream',
  dwg: 'application/octet-stream',
  dxf: 'application/octet-stream',
  docx: 'application/octet-stream',
  xlsx: 'application/octet-stream',
  txt: 'text/plain',
};
function pmHash(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function pmFilePath(hash) {
  if (!/^[a-f0-9]{64}$/.test(hash)) fail('文件标识不正确');
  return path.join(PM_FILE_DIR, hash);
}
function pmStoreFile(buf, hash) {
  if (pmHash(buf) !== hash) fail('文件摘要不一致');
  const dest = pmFilePath(hash);
  if (!fs.existsSync(dest) || pmHash(fs.readFileSync(dest)) !== hash) {
    const tmp = path.join(PM_FILE_DIR, hash + '.' + uid() + '.tmp');
    fs.writeFileSync(tmp, buf, { mode: 0o600, flag: 'wx' });
    fs.renameSync(tmp, dest);
  }
  return dest;
}
function pmReadFile(file) {
  const buf = fs.readFileSync(pmFilePath(file.sha256));
  if (buf.length !== file.size || pmHash(buf) !== file.sha256) fail('附件丢失或损坏', 409);
  return buf;
}
function pmValidateFile(buf, ext) {
  if (!Object.hasOwn(PM_FORMATS, ext)) fail('不支持的文件格式');
  if (ext === 'pdf' && buf.subarray(0, 5).toString() !== '%PDF-') fail('PDF 格式不正确');
  if (['png', 'jpg', 'jpeg', 'webp'].includes(ext) && imgMime(buf) !== PM_FORMATS[ext])
    fail('图片格式不正确');
  if (
    ext === 'glb' &&
    (buf.length < 20 ||
      buf.toString('ascii', 0, 4) !== 'glTF' ||
      buf.readUInt32LE(4) !== 2 ||
      buf.readUInt32LE(8) !== buf.length)
  )
    fail('GLB 格式不正确');
  if (ext === 'gltf' || ext === 'glb') {
    let data;
    try {
      data =
        ext === 'gltf'
          ? JSON.parse(buf.toString())
          : JSON.parse(buf.toString('utf8', 20, 20 + buf.readUInt32LE(12)).trim());
    } catch {
      fail('3D 模型 JSON 不正确');
    }
    if (data.asset?.version !== '2.0') fail('仅支持 glTF 2.0');
    for (const v of [...(data.buffers || []), ...(data.images || [])])
      if (
        v.uri &&
        !/^data:(application\/octet-stream|application\/gltf-buffer|image\/(png|jpeg));base64,[A-Za-z0-9+/=]+$/.test(
          v.uri,
        )
      )
        fail('模型不能引用外部地址或路径，请打包成 GLB');
  }
  if (
    ext === 'stl' &&
    !(buf.length >= 84 && 84 + buf.readUInt32LE(80) * 50 === buf.length) &&
    !/^\s*solid\b/i.test(buf.toString('utf8', 0, 100))
  )
    fail('STL 格式不正确');
}
function pmUpload(ctx) {
  pmPerm(ctx, 'upload');
  const p = pmProject(ctx, ctx.params.id, true),
    b = ctx.body;
  return pmRequest(ctx, p.id, 'upload-start', () => {
    const name = str(b.name, 180),
      ext = name.split('.').pop().toLowerCase();
    if (!Object.hasOwn(PM_FORMATS, ext) || /[\x00-\x1f/\\]/.test(name)) fail('不支持的文件名或格式');
    const size = pmInt(b.size, '文件大小', PM_FILE_MAX);
    if (!size) fail('文件为空');
    if (!/^[a-f0-9]{64}$/.test(b.sha256 || '')) fail('需要完整 SHA256');
    const used = pmSum(pmRows('file_objects').map((f) => f.size)),
      pending = pmSum(
        pmRows('uploads')
          .filter((u) => u.status === '上传中')
          .map((u) => u.size),
      );
    if (used + pending + size > PM_FILE_QUOTA) fail('附件容量超出 1GB 限额', 413);
    const id = uid();
    return pmPut('uploads', {
      id,
      projectId: p.id,
      creatorId: ctx.user.id,
      name,
      ext,
      size,
      sha256: b.sha256,
      status: '上传中',
      parts: [],
      createdAt: Date.now(),
      expires: Date.now() + 86400000,
    });
  });
}
function pmUploadGet(ctx) {
  pmPerm(ctx, 'upload');
  const p = pmProject(ctx, ctx.params.id, true),
    u = pmGet('uploads', ctx.params.uploadId);
  if (!u || u.projectId !== p.id || u.creatorId !== ctx.user.id) fail('上传任务不存在', 404);
  if (u.expires < Date.now()) fail('上传已过期', 409);
  return u;
}
function pmUploadChunk(ctx) {
  const u = pmUploadGet(ctx),
    b = ctx.body;
  return pmRequest(ctx, u.projectId, 'upload-chunk', () => {
    if (u.status !== '上传中') fail('上传已结束', 409);
    const seq = pmInt(b.seq, '分片编号', 100),
      buf = Buffer.from(String(b.data || ''), 'base64');
    if (!buf.length || buf.length > 1024 * 1024 || buf.toString('base64') !== b.data)
      fail('分片格式或大小不正确');
    const hash = pmHash(buf),
      old = u.parts.find((x) => x.seq === seq);
    if (old) {
      if (old.hash !== hash) fail('同一分片内容冲突', 409);
      return { id: u.id, seq, received: true };
    }
    if (u.parts.reduce((n, x) => n + x.size, 0) + buf.length > u.size) fail('上传内容超过声明大小');
    fs.writeFileSync(path.join(PM_UPLOAD_DIR, u.id + '-' + seq), buf, { mode: 0o600 });
    u.parts.push({ seq, size: buf.length, hash });
    pmPut('uploads', u);
    return { id: u.id, seq, received: true };
  });
}
function pmUploadComplete(ctx) {
  const u = pmUploadGet(ctx),
    b = ctx.body;
  return pmRequest(ctx, u.projectId, 'upload-complete', () => {
    if (u.status !== '上传中') fail('上传已结束', 409);
    u.parts.sort((a, b) => a.seq - b.seq);
    if (
      !u.parts.length ||
      u.parts.some((x, i) => x.seq !== i) ||
      u.parts.reduce((n, x) => n + x.size, 0) !== u.size
    )
      fail('上传分片不完整');
    const buf = Buffer.concat(
      u.parts.map((x) => {
        const v = fs.readFileSync(path.join(PM_UPLOAD_DIR, u.id + '-' + x.seq));
        if (pmHash(v) !== x.hash) fail('分片损坏');
        return v;
      }),
    );
    pmValidateFile(buf, u.ext);
    pmStoreFile(buf, u.sha256);
    const file = {
      id: uid(),
      projectId: u.projectId,
      sha256: u.sha256,
      size: u.size,
      name: u.name,
      ext: u.ext,
      mime: PM_FORMATS[u.ext], creatorId:ctx.user.id,
    };
    pmPut('file_objects', file);
    u.status = '已完成';
    u.fileId = file.id;
    pmPut('uploads', u);
    return file;
  });
}
function pmUploadCleanup() {
  for (const u of pmRows('uploads'))
    if (u.status !== '上传中' || u.expires < Date.now()) {
      for (const part of u.parts || [])
        try {
          fs.unlinkSync(path.join(PM_UPLOAD_DIR, u.id + '-' + part.seq));
        } catch {}
      if (u.status === '上传中') {
        u.status = '已过期';
        pmPut('uploads', u);
      }
    }
}
function pmDocument(ctx) {
  pmPerm(ctx, 'upload');
  const p = pmProject(ctx, ctx.params.id, true),
    b = ctx.body;
  return pmRequest(ctx, p.id, 'document-version', () => {
    const file = pmGet('file_objects', b.fileId);
    if (!file || file.projectId !== p.id) fail('文件不属于该项目');
    let doc = b.documentId ? pmGet('documents', b.documentId) : null;
    if (b.documentId && (!doc || doc.projectId !== p.id)) fail('文档不存在');
    if (!doc) {
      if (!str(b.title, 100)) fail('文档标题必填');
      doc = pmPut('documents', {
        id: uid(),
        projectId: p.id,
        no: nextNo({ col: 'projectDocuments', prefix: 'DWG' }),
        title: str(b.title, 100),
        category: str(b.category, 60),
        creatorId: ctx.user.id,
        confidential: !!b.confidential,
        currentVersionId: '',
      });
    }
    const revision = str(b.revision, 30);
    if (
      !revision ||
      pmRows('document_versions', p.id).some((v) => v.documentId === doc.id && v.revision === revision)
    )
      fail('版本号为空或重复', 409);
    return pmPut('document_versions', {
      id: uid(),
      projectId: p.id,
      documentId: doc.id,
      revision,
      fileId: file.id,
      status: '草稿',
      changeNote: str(b.changeNote, 1000),
      creatorId: ctx.user.id,
      createdAt: new Date().toISOString(),
    });
  });
}
function pmDocumentAction(ctx) {
  const p = pmProject(ctx, ctx.params.id, true),
    v = pmGet('document_versions', ctx.params.versionId),
    b = ctx.body;
  if (!v || v.projectId !== p.id) fail('文档版本不存在', 404);
  const action = ctx.params.action;
  pmPerm(ctx, ['submit','revise'].includes(action) ? 'upload' : 'publish');
  return pmRequest(ctx, p.id, 'document-' + action, () => {
    if (action === 'revise') {
      if(v.status!=='已驳回' || v.creatorId!==ctx.user.id)fail('只能更正本人被驳回版本',403);
      const file=pmGet('file_objects',str(b.fileId,64));
      if(!file || file.projectId!==p.id || file.creatorId!==ctx.user.id)fail('请选择本人上传的项目文件',403);
      v.previousFiles=[...(v.previousFiles||[]),{fileId:v.fileId,rejectReason:v.rejectReason,at:new Date().toISOString()}];
      v.fileId=file.id;v.status='草稿';v.changeNote=str(b.changeNote,1000);delete v.rejectReason;
    } else if (action === 'submit') {
      if (v.status !== '草稿' || v.creatorId !== ctx.user.id) fail('只能提交本人草稿', 403);
      v.status = '待审核';
    } else if (action === 'publish') {
      if (v.status !== '待审核' || v.creatorId === ctx.user.id)
        fail('需独立审核后发布，不能发布本人版本', 403);
      v.status = '已发布';
      v.publishedBy = ctx.user.id;
      v.publishedAt = new Date().toISOString();
      const doc = pmGet('documents', v.documentId);
      const affected = list('productionOrders').filter(
        (o) =>
          o.projectId === p.id &&
          !['已完成', '已取消'].includes(o.status) &&
          (o.documentVersionIds || []).includes(doc.currentVersionId),
      );
      if (affected.length && !str(b.reason, 1000)) fail('请确认旧版生产订单的处理方案并填写发布说明', 409);
      v.impactDecision = str(b.reason, 1000);
      v.affectedOrderIds = affected.map((o) => o.id);
      doc.currentVersionId = v.id;
      pmPut('documents', doc);
    } else if (action === 'reject') {
      if (v.status !== '待审核' || !str(b.reason, 1000)) fail('仅可驳回待审核版本并填写原因');
      v.status = '已驳回';
      v.rejectReason = str(b.reason, 1000);
    } else if (action === 'void') {
      if (v.status !== '已发布' || !str(b.reason, 1000)) fail('作废需已发布状态和原因');
      if (
        list('productionOrders').some(
          (o) =>
            o.projectId === p.id &&
            !['已完成', '已取消'].includes(o.status) &&
            (o.documentVersionIds || []).includes(v.id),
        )
      )
        fail('该版本仍被未结束生产订单引用，请先处理生产变更', 409);
      v.status = '已作废';
      v.voidReason = str(b.reason, 1000);
      const doc = pmGet('documents', v.documentId);
      if (doc.currentVersionId === v.id) {
        doc.currentVersionId = '';
        pmPut('documents', doc);
      }
    } else fail('文档操作不存在', 404);
    pmPut('approvals', {
      id: uid(),
      projectId: p.id,
      action: 'document-' + action,
      versionId: v.id,
      by: ctx.user.id,
      reason: str(b.reason, 1000),
      at: new Date().toISOString(),
    });
    return pmPut('document_versions', v);
  });
}
function pmDocuments(ctx) {
  pmPerm(ctx, 'document');
  const p = pmProject(ctx, ctx.params.id),
    docs = pmRows('documents', p.id).filter((d) => !d.confidential || ctx.perms.has('project.download'));
  return {
    hasCadConverter: Boolean(process.env.XERP_CAD_CONVERTER),
    documents: docs,
    versions: pmRows('document_versions', p.id).filter((v) => docs.some((d) => d.id === v.documentId)),
    files: pmRows('file_objects', p.id).filter((f) =>
      pmRows('document_versions', p.id).some(
        (v) => v.fileId === f.id && docs.some((d) => d.id === v.documentId),
      ),
    ),
  };
}
function pmVersionFile(ctx) {
  pmPerm(ctx, 'document');
  const p = pmProject(ctx, ctx.params.id),
    v = pmGet('document_versions', ctx.params.versionId);
  if (!v || v.projectId !== p.id) fail('文档不存在', 404);
  const doc = pmGet('documents', v.documentId);
  if (doc.confidential) pmPerm(ctx, 'download');
  if (
    v.status !== '已发布' &&
    v.creatorId !== ctx.user.id &&
    !ctx.perms.has('project.publish') &&
    !ctx.perms.has('project.download')
  )
    fail('只能查看已发布版本', 403);
  const preview = ctx.query.get('preview') === '1',
    file = pmGet('file_objects', preview && v.previewFileId ? v.previewFileId : v.fileId);
  if (!file) fail('附件不存在', 404);
  if (!preview) pmPerm(ctx, 'download');
  if (preview && !['pdf', 'png', 'jpg', 'jpeg', 'webp', 'glb', 'gltf', 'stl'].includes(file.ext))
    fail('该格式需下载或提交预览转换', 415);
  return {
    [RAW]: {
      type: preview ? file.mime : 'application/octet-stream',
      body: pmReadFile(file),
      headers: {
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "sandbox; default-src 'none'",
        'Content-Disposition':
          (preview ? 'inline' : 'attachment') + "; filename*=UTF-8''" + encodeURIComponent(file.name),
      },
    },
  };
}
function pmDocumentImpact(ctx) {
  pmPerm(ctx, 'document');
  const p = pmProject(ctx, ctx.params.id),
    v = pmGet('document_versions', ctx.params.versionId);
  if (!v || v.projectId !== p.id) fail('版本不存在', 404);
  return list('productionOrders')
    .filter(
      (o) => o.projectId === p.id && productionOwn(ctx, o) && (o.documentVersionIds || []).includes(v.id),
    )
    .map((o) => ({ id: o.id, no: o.no, status: o.status }));
}
function pmBackup() {
  if (pmSum(pmRows('file_objects').map((f) => f.size)) > 100 * 1024 * 1024)
    fail('图纸较多，请使用完整数据库归档导出／恢复（/api/backup/archive）', 413);
  return {
    version: 2,
    tables: Object.fromEntries(PM_TABLES.map((k) => [k, k === 'uploads' ? [] : pmRows(k)])),
    files: pmRows('file_objects').map((f) => ({ sha256: f.sha256, data: pmReadFile(f).toString('base64') })),
  };
}
function pmRestore(data) {
  const files = new Map((data?.files || []).map((f) => [f.sha256, f.data]));
  for (const f of data?.tables?.file_objects || []) {
    const encoded = files.get(f.sha256);
    if (typeof encoded !== 'string') fail('项目备份缺少附件');
    const buf = Buffer.from(encoded, 'base64');
    if (buf.length !== f.size || buf.length > PM_FILE_MAX) fail('项目备份附件大小不正确');
    pmValidateFile(buf, f.ext);
    pmStoreFile(buf, f.sha256);
  }
  for (const k of PM_TABLES) {
    db.exec(`DELETE FROM project_${k}`);
    for (const o of data?.tables?.[k] || []) {
      if (!o || typeof o.id !== 'string' || typeof o.projectId !== 'string') fail('项目备份格式不正确');
      pmPut(k, o);
    }
  }
}
function pmSnapshotFiles(snapshot) {
  const d = new DatabaseSync(snapshot);
  try {
    d.exec('CREATE TABLE IF NOT EXISTS project_backup_files (sha256 TEXT PRIMARY KEY, data BLOB NOT NULL)');
    const insert = d.prepare('INSERT OR IGNORE INTO project_backup_files VALUES(?,?)');
    for (const f of pmRows('file_objects')) insert.run(f.sha256, pmReadFile(f));
  } finally {
    d.close();
  }
}
function pmCloudRestoreFiles(src) {
  const exists = src.prepare("SELECT 1 FROM sqlite_master WHERE name='project_file_objects'").get();
  if (!exists) return;
  for (const row of src.prepare('SELECT data FROM project_file_objects').all()) {
    const f = JSON.parse(row.data);
    let b;
    try {
      b = src.prepare('SELECT data FROM project_backup_files WHERE sha256=?').get(f.sha256)?.data;
    } catch {}
    if (!b || b.length !== f.size) fail('云备份缺少图纸文件');
    pmValidateFile(Buffer.from(b), f.ext);
    pmStoreFile(Buffer.from(b), f.sha256);
  }
}

function pmDerivedLinks(p) {
  const links = pmRows('links', p.id);
  for (const type of ['productionOrders', 'sales', 'purchases', 'stockDocs', 'expenses', 'contracts'])
    for (const o of list(type).filter((o) => o.projectId === p.id))
      if (!links.some((l) => l.type === type && l.sourceId === o.id))
        links.push({ projectId: p.id, type, sourceId: o.id, no: o.no || o.name || '历史单据' });
  for (const a of pmRows('business_allocations', p.id))
    if (!links.some((l) => l.type === a.sourceType && l.sourceId === a.sourceId)) {
      const o = get(a.sourceType, a.sourceId);
      if (o) links.push({ projectId: p.id, type: a.sourceType, sourceId: o.id, no: o.no });
    }
  return links;
}
function pmProductionSummary(ctx, p) {
  const groups = {};
  for (const o of list('productionOrders').filter(
    (o) => o.projectId === p.id && productionOwn(ctx, o) && o.status !== '已取消',
  )) {
    const key = o.productId,
      g =
        groups[key] ||
        (groups[key] = {
          productId: key,
          name: o.productName,
          unit: o.unit,
          plannedQty: 0,
          completedQty: 0,
          orders: 0,
        });
    g.plannedQty += o.qty;
    if (o.status === '已完成') g.completedQty += o.qty;
    g.orders++;
  }
  return Object.values(groups).map((g) => ({
    ...g,
    percent: g.plannedQty ? Math.round((g.completedQty / g.plannedQty) * 10000) / 100 : 0,
  }));
}

function pmDetail(ctx) {
  const p = pmProject(ctx, ctx.params.id);
  return {
    project: pmMaskProject(ctx, p),
    progress: pmProgress(p),
    members: pmRows('members', p.id),
    tasks: pmRows('tasks', p.id),
    productionSummary: ctx.perms.has('production.view') ? pmProductionSummary(ctx, p) : [],
    dependencies: pmRows('dependencies', p.id),
    baselines: pmRows('baselines', p.id).filter((b) => b.type !== 'budget' || pmCost(ctx)),
    links: pmDerivedLinks(p).filter((l) => {
      try {
        pmSource(ctx, l.type, l.sourceId);
        return true;
      } catch {
        return false;
      }
    }),
    openItems: pmOpenItems(p),
  };
}
pmReady = true;

const CLOUD_API = (process.env.XERP_CLOUD_URL || 'https://www.zhaoyoucai.xyz/xerp-cloud/api').replace(/\/+$/, '');
const TUNNEL_DOMAIN = process.env.XERP_TUNNEL_DOMAIN || 'xerp.zhaoyoucai.xyz';
const TUNNEL_WS_URL = (process.env.XERP_TUNNEL_URL || 'wss://tunnel.zhaoyoucai.xyz/tunnel').replace(/\/+$/, '');
const CLOUD_MAGIC = Buffer.from('XERPCLOUD1');
const CLOUD_TABLES = ['docs', 'meta', 'users', 'roles', 'images', 'cost_layers', 'audit', ...Object.keys(EC_TABLES), ...PM_TABLES.map(k => 'project_' + k)];
const cloudState = () => ({
  activated: !!(config.cloud.token && config.cloud.account),
  account: config.cloud.account || null,
  local: { hasKey: !!config.cloud.key, salt: !!config.cloud.salt, auto: !!config.cloud.auto, lastUpload: config.cloud.lastUpload || '', device: config.cloud.device },
  remote: cloudTunnelState(),
});
async function cloudReq(pathname, { method = 'GET', body, token, raw } = {}) {
  let r;
  try {
    r = await fetch(CLOUD_API + pathname, {
      method,
      headers: {
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(body !== undefined ? { 'Content-Type': raw ? 'application/octet-stream' : 'application/json' } : {}),
      },
      body: body === undefined ? undefined : (raw ? body : JSON.stringify(body)),
      signal: AbortSignal.timeout(120e3),
    });
  } catch (e) {
    throw new HttpError('连不上云备份服务，请检查这台设备能不能上网', 502);
  }
  if (!r.ok) {
    let d = {};
    try { d = await r.json(); } catch (e) {}
    throw new HttpError(d.error || `云备份服务返回 ${r.status}`, r.status === 401 ? 401 : 400);
  }
  return r;
}
function cloudKey(pass) {
  if (config.cloud.key) return Buffer.from(config.cloud.key, 'base64');
  if (!pass) fail('请输入云备份密码');
  if (!config.cloud.salt) { config.cloud.salt = crypto.randomBytes(16).toString('hex'); saveConfig(); }
  return crypto.scryptSync(String(pass), Buffer.from(config.cloud.salt, 'hex'), 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
}
function cloudEncrypt(buf, pass) {
  if (!config.cloud.salt) { config.cloud.salt = crypto.randomBytes(16).toString('hex'); saveConfig(); }
  const key = cloudKey(pass), iv = crypto.randomBytes(12);
  const salt = Buffer.from(config.cloud.salt, 'hex');
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  const body = Buffer.concat([c.update(buf), c.final()]);
  return Buffer.concat([CLOUD_MAGIC, Buffer.from([1]), salt, iv, c.getAuthTag(), body]);
}
function cloudDecrypt(buf, pass) {
  if (buf.length < 65 || !buf.subarray(0, 10).equals(CLOUD_MAGIC) || buf[10] !== 1) fail('备份文件格式不正确');
  const salt = buf.subarray(11, 27), iv = buf.subarray(27, 39), tag = buf.subarray(39, 55), body = buf.subarray(55);
  const key = !pass && config.cloud.key && salt.toString('hex')===config.cloud.salt ? Buffer.from(config.cloud.key, 'base64')
    : crypto.scryptSync(String(pass || fail('请输入这台设备当初设置的云备份密码')), salt, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
    d.setAuthTag(tag);
    return Buffer.concat([d.update(body), d.final()]);
  } catch (e) {
    fail('无法解密，请输入制作该备份时的密码。如果密码正确，请重新下载或选择其他完整备份');
  }
}
function cloudSnapshot(maxBytes) {
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  const f = path.join(BACKUP_DIR, `cloud-${Date.now()}-${crypto.randomBytes(4).toString('hex')}.db`);
  return completeSnapshot(f,maxBytes);
}
async function cloudBackupNow(pass) {
  if (!config.cloud.token || !config.cloud.account) fail('还没有开通云备份，请先输入授权码');
  const limit=190*1024*1024;
  if(pmRows('file_objects').reduce((n,f)=>n+f.size,0)>limit)fail('含图纸的云备份超过云端单包限制，请导出本地完整备份');
  const snap = await cloudSnapshot(limit);
  try {
    if(fs.statSync(snap).size>190*1024*1024) fail('含图纸的云备份超过云端单包限制，请导出本地完整备份');
    const plain = await fs.promises.readFile(snap);
    const enc = cloudEncrypt(plain, pass);
    const name = `xerp-${today()}-${new Date().toTimeString().slice(0, 5).replace(':', '')}.db.enc`;
    const r = await cloudReq('/backup/' + name, { method: 'PUT', token: config.cloud.token, body: enc, raw: true });
    const d = await r.json();
    config.cloud.account = d.account;
    config.cloud.lastUpload = new Date().toISOString();
    saveConfig();
    log(`云备份上传完成：${name}（${(enc.length / 1024 / 1024).toFixed(2)} MB）`);
    return { ok: true, name, size: enc.length, account: d.account, backups: d.backups };
  } finally {
    try { fs.unlinkSync(snap); } catch (e) {}
  }
}
async function cloudDownload(id, pass) {
  if (!config.cloud.token) fail('还没有开通云备份，请先输入授权码');
  const r = await cloudReq('/backup/' + encodeURIComponent(id), { token: config.cloud.token });
  const enc = Buffer.from(await r.arrayBuffer());
  return { plain: cloudDecrypt(enc, pass), size: enc.length };
}
async function cloudRestore(id, pass, ctx) {
  const { plain } = await cloudDownload(id, pass);
  const tmp = path.join(BACKUP_DIR, `restore-${Date.now()}.db`);
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  fs.writeFileSync(tmp, plain);
  return pmRestoreDatabase(tmp,ctx);
}
function pmRestoreDatabase(tmp,ctx) {
  let src;
  try {
    try{src = new DatabaseSync(tmp);}catch{fail('数据库归档格式不正确',400);}
    const ok = src.prepare('PRAGMA integrity_check').get();
    if (!ok || ok.integrity_check !== 'ok') fail('云备份文件已损坏，无法恢复');
    const has = t => src.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(t);
    if (!has('docs') || !has('users')) fail('这个备份不是 x.erp 数据库，无法恢复');
    pmCloudRestoreFiles(src);
    const pre = path.join(BACKUP_DIR, `pre-restore-${Date.now()}.db`);
    db.prepare('VACUUM INTO ?').run(pre); pmSnapshotFiles(pre);
    db.prepare('ATTACH DATABASE ? AS cloudrestore').run(tmp);
    try {
      db.exec('BEGIN IMMEDIATE');
      for (const t of [...CLOUD_TABLES, ...(openApi?.tables || [])]) {
        if (!has(t)) { if (t.startsWith('project_') || Object.keys(EC_TABLES).includes(t) || openApi?.tables.includes(t)) db.exec(`DELETE FROM main.${t}`); continue; }
        const mainCols = db.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name);
        const srcCols = src.prepare(`PRAGMA table_info(${t})`).all().map(c => c.name);
        const cols = mainCols.filter(c => srcCols.includes(c));
        if (!cols.length) continue;
        db.exec(`DELETE FROM main.${t}`);
        db.exec(`INSERT INTO main.${t} (${cols.join(',')}) SELECT ${cols.join(',')} FROM cloudrestore.${t}`);
      }
      // 清洗云备份恢复进来的打印模板与电子面单 HTML，防恶意模板/脚本绕过写入校验
      const restoredSettings = getMeta('settings', null);
      if (restoredSettings && typeof restoredSettings === 'object') setMeta('settings', sanitizePrintSettings(restoredSettings));
      for (const l of list('shipLabels')) {
        if (l && typeof l.html === 'string') put('shipLabels', { ...l, html: sanitizeLabelHtml(l.html) });
      }
      if (openApi) {
        openApi.restore(openApi.backup());
        validateRestoredReservations();
      }
      gap?.accounting?.validateRestore();
      db.exec('DELETE FROM sessions');
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch (x) {}
      throw e;
    } finally {
      try { db.exec('DETACH DATABASE cloudrestore'); } catch (e) {}
    }
    const n = t => { try { return db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n; } catch (e) { return 0; } };
    log(`云备份恢复完成：商品 ${n('docs')} 条文档，账号 ${n('users')} 个，恢复前本地备份 ${pre}`);
    return { ok: true, preBackup: pre, docs: n('docs'), users: n('users') };
  } finally {
    try { if (src) src.close(); } catch (e) {}
    try { fs.unlinkSync(tmp); } catch (e) {}
  }
}
let cloudBusy = false;
async function cloudAutoTick() {
  if (cloudBusy || !config.cloud.auto || !config.cloud.token || !config.cloud.key) return;
  try {
    if (config.cloud.lastUpload && fmtDate(config.cloud.lastUpload) === today()) return;
    if (new Date().getHours() < 3) return;
    cloudBusy = true;
    await cloudBackupNow(null);
  } catch (e) {
    log('云备份自动上传失败：' + e.message);
  } finally { cloudBusy = false; }
}

/* ================= 远程访问：NAS 主动连云，云端子域名反代 ================= */
let tunnelWs = null, tunnelRetry = null, tunnelPing = null, tunnelOnline = false, tunnelDelay = 5000;
function cloudTunnelState() {
  return {
    enabled: !!config.cloud.remote,
    online: tunnelOnline,
    url: config.cloud.slug ? `https://${config.cloud.slug}.${TUNNEL_DOMAIN}` : '',
    slug: config.cloud.slug || '',
    domain: TUNNEL_DOMAIN,
    slugUpdated: config.cloud.slugUpdated || 0,
    nextSlugAt: config.cloud.nextSlugAt || 0,
  };
}
const tunnelRequests=new Map();
function tunnelForward(msg, ws) {
  const body=Buffer.from(String(msg.body||''),'base64'),headers={...(msg.headers||{}),host:'127.0.0.1:'+config.port};
  delete headers['accept-encoding'];let started=false,finished=false,throttle;
  const send=value=>{if(ws.readyState!==1)throw Error('隧道已断开');ws.send(JSON.stringify({id:msg.id,...value}));};
  const error=()=>{if(finished)return;finished=true;clearTimeout(throttle);try{send(started?{type:'res-error'}:{type:'res',status:502,headers:{'content-type':'text/plain; charset=utf-8'},body:Buffer.from('本机 x.erp 服务没有完整响应').toString('base64')});}catch{}};
  const r=http.request({host:'127.0.0.1',port:config.port,path:msg.path||'/',method:msg.method||'GET',headers},resp=>{
    if(msg.stream===true){
      let seq=0,bytes=0;
      try{send({type:'res-start',status:resp.statusCode,headers:resp.headers});started=true;}catch{r.destroy();return;}
      const resume=()=>{if(ws.readyState!==1){r.destroy();return;}if(ws.bufferedAmount>1024*1024){throttle=setTimeout(resume,10);return;}resp.resume();};
      resp.on('data',c=>{try{for(let at=0;at<c.length;at+=65536){const part=c.subarray(at,at+65536);bytes+=part.length;send({type:'res-chunk',seq:seq++,body:part.toString('base64')});}if(ws.bufferedAmount>1024*1024){resp.pause();throttle=setTimeout(resume,10);}}catch{r.destroy();}});
      resp.on('end',()=>{if(finished)return;finished=true;clearTimeout(throttle);try{send({type:'res-end',seq,bytes});}catch{}});
      resp.on('aborted',error);resp.on('error',error);return;
    }
    // Older gateways cannot receive streaming frames; fail explicitly instead of silently timing out.
    const chunks=[];let size=0;
    resp.on('data',c=>{size+=c.length;if(size<=25*1024*1024)chunks.push(c);});
    resp.on('end',()=>{if(finished)return;finished=true;
      const tooLarge=()=>send({type:'res',status:413,headers:{'content-type':'text/plain; charset=utf-8'},body:Buffer.from('远程网关版本不支持此大文件，请升级网关或从局域网下载').toString('base64')});
      try{if(size>25*1024*1024){tooLarge();return;}const raw=Buffer.concat(chunks),gz=raw.length>=1024,payload=gz?zlib.gzipSync(raw,{level:6}):raw;
        if(payload.length*4/3>29*1024*1024){tooLarge();return;}send({type:'res',status:resp.statusCode,headers:resp.headers,gz:gz||undefined,body:payload.toString('base64')});}catch{}
    });resp.on('aborted',error);resp.on('error',error);
  });
  tunnelRequests.set(msg.id,{request:r,ws});
  r.on('close',()=>{if(tunnelRequests.get(msg.id)?.request===r)tunnelRequests.delete(msg.id);clearTimeout(throttle);});
  r.on('error',error);r.setTimeout(30000,()=>r.destroy());r.end(body);
}
function cloudTunnelStop() {
  for(const x of tunnelRequests.values())x.request.destroy();tunnelRequests.clear();
  clearTimeout(tunnelRetry); tunnelRetry = null;
  clearInterval(tunnelPing); tunnelPing = null;
  tunnelOnline = false;
  try { if (tunnelWs) tunnelWs.close(); } catch (e) {}
  tunnelWs = null;
}
function cloudTunnelStart() {
  if (!config.cloud.remote || !config.cloud.token || !config.cloud.tunnelSecret) return;
  if (tunnelWs) return;
  if (typeof WebSocket !== 'function') { log('当前 Node 不支持 WebSocket，无法启动远程访问'); return; }
  const url = TUNNEL_WS_URL + '?device=' + encodeURIComponent(config.cloud.device) + '&secret=' + encodeURIComponent(config.cloud.tunnelSecret);
  let ws;
  try { ws = new WebSocket(url); }
  catch (e) { log('远程访问连接失败：' + e.message); return; }
  tunnelWs = ws;
  ws.onopen = () => {
    tunnelOnline = true; tunnelDelay = 5000;
    log('远程访问隧道已连接' + (config.cloud.slug ? '：https://' + config.cloud.slug + '.' + TUNNEL_DOMAIN : ''));
    clearInterval(tunnelPing);
    tunnelPing = setInterval(() => { try { if (ws.readyState === 1) ws.send(JSON.stringify({ type: 'ping' })); } catch (e) {} }, 30000);
  };
  ws.onmessage = ev => {
    let msg;
    try { msg = JSON.parse(String(ev.data)); } catch (e) { return; }
    if (msg.type === 'req') tunnelForward(msg, ws);
    else if(msg.type==='cancel'&&tunnelRequests.get(msg.id)?.ws===ws)tunnelRequests.get(msg.id).request.destroy();
  };
  ws.onerror = () => {};
  ws.onclose = ev => {
    log(`远程访问隧道断开（code ${ev.code}${ev.reason ? '，' + ev.reason : ''}），稍后重连`);
    tunnelOnline = false;
    clearInterval(tunnelPing); tunnelPing = null;
    if (tunnelWs === ws) tunnelWs = null;
    if (config.cloud.remote) {
      clearTimeout(tunnelRetry);
      tunnelRetry = setTimeout(cloudTunnelStart, tunnelDelay);
      tunnelDelay = Math.min(60000, tunnelDelay * 2);
    }
  };
}

/* ================= 初始化 ================= */
if (!getMeta('initialized', false)) {
  if (process.env.XERP_NO_DEMO === '1') {
    tx(() => { writeAll({}); setMeta('settings', { company: process.env.XERP_COMPANY || '我的公司' }); setMeta('counters', {}); setMeta('initialized', true); });
    log('首次启动：已创建空账套');
  } else {
    tx(() => { writeAll(seed()); setMeta('settings', { company: '示例科技有限公司' }); setMeta('counters', {}); setMeta('initialized', true); });
    log('首次启动：已写入演示数据');
  }
}
tx(ensureWh);  // v1.0.3 升级：补默认仓库与分仓库存
tx(ensureAccounts);  // v2.0.11 升级：补资金账户，旧流水按收付方式归到对应账户
tx(ensureOrderFulfillment);  // v2.14.8 升级：同步分批关联出入库单的订单已执行 / 待审数量
// --admin-password-file：安装向导写入的一次性管理员密码，读取后删除；空库时用于创建 admin，保留旧数据重装时重置 admin 密码
let filePwd = '', filePwdErr = false;
if (arg('admin-password-file') && fs.existsSync(arg('admin-password-file'))) {
  try { filePwd = fs.readFileSync(arg('admin-password-file'), 'utf8').replace(/^\uFEFF/, '').replace(/[\r\n]+$/, ''); }
  catch (e) { filePwdErr = true; log('读取管理员初始密码文件失败', arg('admin-password-file'), e.message); }
}
if (!db.prepare('SELECT COUNT(*) AS n FROM users').get().n) {
  let pwd = filePwd;
  if (pwd.length < 6) pwd = String(process.env.XERP_ADMIN_PASSWORD || '').replace(/^\uFEFF/, '').replace(/[\r\n]+$/, '');  // Docker：环境变量仅在首次空库建号时生效
  if (pwd.length < 6 && process.env.XERP_REQUIRE_INIT_PASSWORD === '1') throw Error('首次安装必须成功设置管理员密码');
  if (pwd.length < 6) pwd = 'admin123';
  createUser({ username: 'admin', name: '管理员', roleId: 'admin', password: pwd });
  log(pwd === 'admin123' ? '已创建默认管理员账号 admin / admin123' : '已创建管理员账号 admin（密码为安装时设置的密码）');
} else if (filePwd.length >= 6) {
  const adm = db.prepare("SELECT id FROM users WHERE username = 'admin' AND disabled = 0").get();
  if (adm) {
    const { salt, hash } = hashPwd(filePwd);
    db.prepare('UPDATE users SET salt = ?, hash = ? WHERE id = ?').run(salt, hash, adm.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(adm.id);
    log('已按安装向导重置管理员 admin 密码');
  }
}
if (!filePwdErr) { try { if (arg('admin-password-file')) fs.unlinkSync(arg('admin-password-file')); } catch (e) {} }
if (argv.includes('--init')) { log('账套初始化完成'); process.exit(0); }

/* ================= 路由 ================= */
const routes = [];
// opts.perm：所需权限键，或根据请求返回权限键的函数
const route = (method, pattern, handler, opts = {}) =>
  routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), handler, auth: opts.auth !== false, admin: !!opts.admin, perm: opts.perm, raw:!!opts.raw });

gap = require('./gap-features').createGapFeatures({ db, route, tx, get, list, put, getMeta, setMeta, uid, fail, audit, str, permKeys: PERM_KEYS, canApproveRequest:canApprovePurchaseRequest, restoring:()=>pmRestoring, unitQty, nextNo, today, isDate, salesShortageDemand, saveOrder, orderAction, maskOrder, saveContract, orderTotal, needOrderApprove, contractAccess:canSeeContract, cleanSteps:cleanPurchaseSteps, shortages:pmShortages, projectAccess:(ctx,id)=>pmProject(ctx,id,true), linkPurchaseProject:(ctx,o,line,projectId,qty)=>{pmPut('business_allocations',{id:uid(),projectId,sourceType:'purchases',sourceId:o.id,sourceLine:line,qtyUnits:pmQty(qty)});pmPurchaseSync(o);}, orderAccess:(ctx,kind,o)=>{pmBusinessAccess(ctx,o);if(kind==='salesReturn' && !allParties(ctx) && !isOwnOrder(o,ctx) && !canSeeCustomer(get('customers',o.customerId),ctx))fail('无权处理该退货单',403);}, businessVisible:pmBusinessVisible, customerVisible:(ctx,o)=>allParties(ctx)||isOwnOrder(o,ctx)||canSeeCustomer(get('customers',o.customerId),ctx) });

route('GET', '/api/ping', () => {
  const adm = S.userByName.get('admin');
  const defaultPwd = !!(adm && checkPwd(adm, 'admin123')) && !list('products').length && !list('sales').length && !list('purchases').length && !list('stockDocs').length;
  return { ok: true, app: 'XERP', version: VERSION, company: getMeta('settings', {}).company || '', defaultPwd };
}, { auth: false });
route('POST', '/api/login', ctx => login(ctx, ctx.body), { auth: false });
route('POST', '/api/logout', ctx => { db.prepare('DELETE FROM sessions WHERE token = ?').run(ctx.user.token); });
// 推送地址带密钥，只给管理员看；快递鸟 AppKey 谁都不下发，只告诉前端设没设、能不能下电子面单
const publicSettings = ctx => {
  const { notify, kdn, expenseFlow, webdav, pluginTokens, storeScopes, ...s } = getMeta('settings', {}), k = kdn || {}, ready = !!(k.ebid && k.key);
  const pub = { ready, eorder: ready && kdnSenderOk(k), sandbox: !!k.sandbox, autoTrack: !!k.autoTrack };
  const safeNotify = notify ? { ...notify, mail: notify.mail ? { ...notify.mail, pass: '', hasPass: !!notify.mail.pass } : undefined } : notify;
  return ctx.user.role === 'admin' ? { ...s, backupPath: BACKUP_DIR, notify: safeNotify, expenseFlow: expenseFlow || {}, kdn: { ...pub, ebid: k.ebid || '', keySet: !!k.key, sender: k.sender || {} } } : { ...s, expenseFlow: expenseFlow || {}, kdn: pub };
};
const FEATURE_PUBKEY = '-----BEGIN PUBLIC KEY-----\nMCowBQYDK2VwAyEA5LC5WoojcHAYW6IgpJSE9hoR3FeyO9wXvg0SPJkZrGY=\n-----END PUBLIC KEY-----';
const REDEEM_URL = process.env.XERP_REDEEM_URL ?? 'https://www.zhaoyoucai.xyz/xerp/api/redeem';
function ensureInstallId() {
  let id = getMeta('installId', '');
  if (!/^[0-9a-f]{32}$/.test(id)) { id = crypto.randomBytes(16).toString('hex'); setMeta('installId', id); }
  return id;
}
function parseFeatureCert(feat, cert) {
  if (!cert || typeof cert.payload !== 'string' || typeof cert.sig !== 'string') return null;
  try {
    if (!crypto.verify(null, Buffer.from(cert.payload, 'utf8'), FEATURE_PUBKEY, Buffer.from(cert.sig, 'base64'))) return null;
    const p = JSON.parse(cert.payload);
    if (!p || p.installId !== ensureInstallId() || p.feature !== feat) return null;
    if (p.expiresAt) {
      const expTs = typeof p.expiresAt === 'number' ? p.expiresAt : Date.parse(p.expiresAt);
      if (!Number.isFinite(expTs) || Date.now() > expTs) return null;
      return { ...p, expiresAtTs: expTs };
    }
    return p;
  } catch (e) { return null; }
}
function verifyFeatureCert(feat, cert) {
  return !!parseFeatureCert(feat, cert);
}
const ENCRYPTED_TPL_VAULT = [{"id":"v01","s":"ac1fde5caea6b36ca087ec530f2e5886","i":"08eae0b6236830d33f873a89","t":"d52d468c360e3c2002b949bdecddb44e","d":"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"}];
function decryptVaultPreset(code) {
  for (const e of ENCRYPTED_TPL_VAULT) {
    if (!e || !e.s || !e.i || !e.t || !e.d) continue;
    try {
      const key = crypto.scryptSync(code, Buffer.from(e.s, 'hex'), 32);
      const dec = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(e.i, 'hex'));
      dec.setAuthTag(Buffer.from(e.t, 'hex'));
      const plain = Buffer.concat([dec.update(Buffer.from(e.d, 'base64')), dec.final()]);
      const preset = JSON.parse(zlib.inflateSync(plain).toString('utf8'));
      if (preset && preset.tpl) return { vaultId: e.id, preset };
    } catch (_) {}
  }
  return null;
}
function hasPrivateVaultPreprint() {
  const v = getMeta('privateVault', {}) || {};
  const id = ensureInstallId();
  return Object.values(v).some(x => x && x.installId === id);
}
const hasFeature = feat => verifyFeatureCert(feat, (getMeta('features', {}) || {})[feat]) || (feat === 'preprint' && hasPrivateVaultPreprint());
const unlockedFeatures = () => {
  const all = getMeta('features', {}) || {};
  const list = Object.keys(all).filter(k => verifyFeatureCert(k, all[k]));
  if (hasPrivateVaultPreprint() && !list.includes('preprint')) list.push('preprint');
  return list;
};
const featureDetails = () => {
  const all = getMeta('features', {}) || {}, out = {};
  for (const [k, cert] of Object.entries(all)) {
    const p = parseFeatureCert(k, cert);
    if (!p) continue;
    out[k] = p.expiresAtTs
      ? { active: true, expiresAt: new Date(p.expiresAtTs).toISOString(), daysLeft: Math.max(1, Math.ceil((p.expiresAtTs - Date.now()) / 86400000)) }
      : { active: true, permanent: true };
  }
  if (hasPrivateVaultPreprint() && !out.preprint) out.preprint = { active: true, permanent: true };
  return out;
};

// /api/data carries every visible document, so it grows with history. The client sends the hash of
// the data it already holds (X-Data-Hash); when nothing changed the response omits `data`.
route('GET', '/api/data', ctx => {
  const head = apiDataHead(ctx), c = apiDataFor(ctx);
  head.dataHash = c.hash;
  if (ctx.headers?.['x-data-hash'] === c.hash) return { ...head, dataUnchanged: true };
  const body = JSON.stringify(head).slice(0, -1) + ',"data":' + c.json + '}';
  return { [RAW]: { type: 'application/json; charset=utf-8', body, headers: { 'Cache-Control': 'no-store' } } };
});
const S_REV = { tc: db.prepare('SELECT total_changes() AS t'), dv: db.prepare('PRAGMA data_version') };
const dbRevision = () => S_REV.tc.get().t + '.' + S_REV.dv.get().data_version;
const apiDataCache = new Map();
function apiDataFor(ctx) {
  const sc = userStoreScope(ctx);
  const key = [dbRevision(), today(), ctx.user.id, ctx.user.role, ctx.user.role_id || '', sc ? [...sc].sort().join(',') : '*', [...ctx.perms].sort().join(',')].join('|');
  const hit = apiDataCache.get(ctx.user.id);
  if (hit && hit.key === key && Date.now() - hit.at < 30e3) return hit;
  const json = JSON.stringify(visibleData(ctx));
  const entry = { key, at: Date.now(), json, hash: crypto.createHash('sha256').update(json).digest('base64url').slice(0, 32) };
  apiDataCache.delete(ctx.user.id); apiDataCache.set(ctx.user.id, entry);
  while (apiDataCache.size > 30) apiDataCache.delete(apiDataCache.keys().next().value);
  return entry;
}
const apiDataHead = ctx => ({
  version: VERSION, settings: { ...publicSettings(ctx), modules: enabledModules(), feedbackUnread: fbUnread(), platform: PLAT, features: unlockedFeatures(), featureDetails: featureDetails(), ...(ctx.user.role === 'admin' ? { deviceCode: ensureInstallId().slice(0, 12).toUpperCase() } : {}) },
  user: { ...publicUser(ctx.user), dept: userDept(ctx.user), perms: [...ctx.perms], allowedStores: (() => { const s = userStoreScope(ctx); return s ? [...s] : null; })() },
  meta: { ecommerce: EC_SCHEMA, modules: MODULES, perms: PERMS, docTypes: DOC_TYPES, expCats: EXP_CATS, defaultWh: DEFAULT_WH, provinces: PROVINCES, regions: REGIONS, businessDate:today(), serverTime:new Date().toISOString(), timeZone:Intl.DateTimeFormat().resolvedOptions().timeZone }
});
route('POST', '/api/settings/redeem', async ctx => {
  if (DEMO) fail('演示环境不支持激活功能', 403);
  const code = str(ctx.body && ctx.body.code, 40).toUpperCase();
  if (/^PT-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) {
    const hit = decryptVaultPreset(code);
    if (!hit) fail('专属模板码无效，请核对后重试');
    const { vaultId, preset } = hit;
    const cleaned = cleanTpl({ ...preset.tpl, pageRows: preset.tpl.pageRows || 9 });
    if (!cleaned) fail('专属模板解析失败');
    const kinds = (Array.isArray(preset.kinds) ? preset.kinds : ['sales']).filter(k => PRINT_KINDS[k]);
    const s = getMeta('settings', {});
    const lists = { ...(s.printTplList || {}) }, actives = { ...(s.printTplActive || {}) }, all = { ...(s.printTpl || {}) };
    const tplName = str(preset.name, 30) || '专属套打模板';
    const tplId = 'pv_' + vaultId;
    for (const k of kinds) {
      const arr = Array.isArray(lists[k]) ? lists[k].filter(x => x && x.id !== tplId) : [];
      if (arr.length >= 10) arr.pop();
      arr.unshift({ id: tplId, name: tplName, tpl: cleaned });
      lists[k] = arr;
      if (!actives[k] || actives[k] === tplId) { actives[k] = tplId; all[k] = cleaned; }
    }
    s.printTplList = lists; s.printTplActive = actives; s.printTpl = all;
    setMeta('settings', s);
    const pv = { ...(getMeta('privateVault', {}) || {}), [vaultId]: { installId: ensureInstallId(), at: new Date().toISOString() } };
    setMeta('privateVault', pv);
    audit(ctx, '激活专属模板', tplName);
    return { ok: true, feature: 'preprint', presetName: tplName, kinds, features: unlockedFeatures() };
  }
  if (!/^XP-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/.test(code)) fail('激活码格式不正确（应为 XP-XXXX-XXXX-XXXX 或 PT-XXXX-XXXX-XXXX）');
  if (!REDEEM_URL) fail('未配置激活服务地址');
  let r, j;
  try {
    r = await fetch(REDEEM_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code, installId: ensureInstallId() }), signal: AbortSignal.timeout(10000) });
    j = await r.json().catch(() => ({}));
  } catch (e) { fail('无法连接激活服务器，请确认当前网络可访问外网'); }
  if (!r.ok || !j.ok) fail(j.error || '激活失败（状态码 ' + r.status + '）', r.status >= 400 && r.status < 500 ? r.status : 400);
  const cert = { payload: j.payload, sig: j.sig };
  const parsedCert = parseFeatureCert(j.feature, cert);
  if (!parsedCert) fail('激活凭证校验失败或已过期');
  const all = { ...(getMeta('features', {}) || {}), [j.feature]: cert };
  setMeta('features', all);
  audit(ctx, '功能激活', `${j.feature}（${code}）`);
  return { ok: true, feature: j.feature, expiresAt: parsedCert.expiresAtTs ? new Date(parsedCert.expiresAtTs).toISOString() : null, features: unlockedFeatures(), featureDetails: featureDetails() };
}, { admin: true });
route('PUT', '/api/settings/expiry', ctx => {
  const n = Math.round(Number(ctx.body.days));
  if (!(n >= 1 && n <= 365)) fail('临期提醒天数需在 1 ~ 365 之间');
  setMeta('settings', { ...getMeta('settings', {}), expiryDays: n }); audit(ctx, '修改设置', '临期提醒 ' + n + ' 天');
}, { perm: 'inv.checkpost' });
route('PUT', '/api/settings', ctx => {
  const s = getMeta('settings', {}), b = ctx.body, changes = [];
  if ('currency' in b) {
    let currency;
    try { currency = FX.clean(b.currency); } catch (e) { fail(e.message); }
    if (!currency) {
      delete s.currency;
      delete s.legacySalesPHP;
      changes.push('已关闭外币并恢复默认人民币（CNY）');
    } else {
      const targetCur = currency.sales;
      if (!s.legacySalesPHP) {
        const history = [...list('sales'), ...list('salesReturns'), ...list('quotations'),
          ...list('partyPayments').filter(o => o.partyType === 'customer'),
          ...list('finance').filter(o => o.partyType === 'customer' || ['销售收款', '销售退款', '销售定金', '客户预收款'].includes(o.category))];
        if (history.some(o => o.currency && o.currency !== targetCur)) fail(`已有明确非 ${targetCur} 的销售记录，请先核对原币，不能直接变更`, 409);
        const count = history.filter(o => !o.currency).length;
        if (count && b.confirmLegacySalesPHP !== true && b.confirmLegacySalesFX !== true) fail(`有 ${count} 条未标币种销售或收款。请先核对历史金额，全部为 ${targetCur} 后再确认，人民币或混合币种请勿勾选`, 409);
        if (count) { s.legacySalesPHP = true; changes.push(`已确认未标币种销售及收款按 ${targetCur} 解释，原金额不变`); }
      }
      s.currency = currency;
      changes.push(`采购/入库 CNY，销售 ${targetCur}；1 CNY = ${s.currency.rate} ${targetCur}`);
    }
  }
  if ('company' in b) { s.company = str(b.company, 100) || fail('公司名称不能为空'); changes.push('公司名称：' + s.company); }
  if ('tiandituKey' in b) { s.tiandituKey = cleanTdtKey(b.tiandituKey); changes.push('天地图Key已更新'); }
  if (Array.isArray(b.repairFaultChips)) { s.repairFaultChips = [...new Set(b.repairFaultChips.map(x => str(x, 40)).filter(Boolean))].slice(0, 40); changes.push('常用故障话术已更新'); }
  if (Array.isArray(b.repairServicePresets)) { s.repairServicePresets = b.repairServicePresets.filter(x => x && str(x.name, 60)).slice(0, 40).map(x => ({ name: str(x.name, 60), amount: round2(Math.max(0, Number(x.amount || 0))), warranty: str(x.warranty, 60), note: str(x.note, 120) })); changes.push('常用维修收费项已更新'); }
  if(b.agriApproval){if(typeof b.agriApproval.farm!=='boolean'||typeof b.agriApproval.grain!=='boolean')fail('农业粮食审批开关不正确');s.agriApproval={farm:b.agriApproval.farm,grain:b.agriApproval.grain};changes.push('农业粮食审批配置');}
  if (b.purchaseFlow && typeof b.purchaseFlow === 'object') { s.purchaseFlow = cleanPurchaseFlow(b.purchaseFlow); changes.push('采购单默认会签流程已更新'); }
  if (Array.isArray(b.modules)) {
    s.modules = b.modules.filter(m => m in MODULES);
    if (!s.modules.length) fail('至少启用一个模块');
    s.modulesCustom = true;
    changes.push('启用模块：' + s.modules.map(m => MODULES[m]).join('、'));
  }
  if ('allowNegativeStock' in b) {
    s.allowNegativeStock = !!b.allowNegativeStock;
    changes.push('允许负库存出库：' + (s.allowNegativeStock ? '开启' : '关闭'));
  }
  if ('hideStockDocPrice' in b) {
    s.hideStockDocPrice = !!b.hideStockDocPrice;
    changes.push('出入库单隐藏价格：' + (s.hideStockDocPrice ? '开启' : '关闭'));
  }
  if ('allowExpiredBatchSale' in b) {
    if (typeof b.allowExpiredBatchSale !== 'boolean') fail('允许销售过期批次必须是布尔值');
    s.allowExpiredBatchSale = b.allowExpiredBatchSale;
    changes.push('允许销售过期批次：' + (s.allowExpiredBatchSale ? '开启' : '关闭'));
  }
  if ('salesApproval' in b && !(b.orderApprove && typeof b.orderApprove === 'object')) {
    s.salesApproval = !!b.salesApproval;
    const prevP = s.orderApprove && typeof s.orderApprove.purchase === 'boolean' ? s.orderApprove.purchase : true;
    s.orderApprove = { purchase: prevP, sales: s.salesApproval };
    changes.push('销售订单审核：' + (s.salesApproval ? '开启' : '关闭'));
  }
  if (b.orderApprove && typeof b.orderApprove === 'object') {
    const prev = s.orderApprove && typeof s.orderApprove === 'object' ? s.orderApprove : {};
    const purchase = 'purchase' in b.orderApprove ? !!b.orderApprove.purchase : (typeof prev.purchase === 'boolean' ? prev.purchase : true);
    const sales = 'sales' in b.orderApprove ? !!b.orderApprove.sales : ('salesApproval' in b ? !!b.salesApproval : (typeof prev.sales === 'boolean' ? prev.sales : !!s.salesApproval));
    s.orderApprove = { purchase, sales };
    s.salesApproval = sales;
    changes.push('订单审核：采购单' + (purchase ? '需审核' : '不审核') + '，销售单' + (sales ? '需审核' : '不审核'));
  }
  if (b.docApprove && typeof b.docApprove === 'object') {
    s.docApprove = { in: !!b.docApprove.in, out: !!b.docApprove.out };
    changes.push('出入库审核：入库单' + (s.docApprove.in ? '需审核' : '不审核') + '，出库单' + (s.docApprove.out ? '需审核' : '不审核'));
  }
  if ('birthdayDays' in b) {
    const n = Math.round(Number(b.birthdayDays));
    if (!(n >= 1 && n <= 365)) fail('生日提醒天数需在 1 ~ 365 之间');
    s.birthdayDays = n; changes.push('生日提醒：提前 ' + n + ' 天');
  }
  if ('overTolerancePct' in b) {
    const n = b.overTolerancePct === '' || b.overTolerancePct == null ? 0 : Math.round(Number(b.overTolerancePct) * 10) / 10;
    if (!Number.isFinite(n) || n < 0 || n > 100) fail('超发/超收容差比例需在 0 ~ 100 之间');
    s.overTolerancePct = n; changes.push('出入库超量容差：' + n + '%');
  }
  if ('defaultUnit' in b) {
    const du = String(b.defaultUnit ?? '').trim().slice(0, 20) || '个';
    s.defaultUnit = du;
    changes.push('商品默认单位：' + du);
  }
  if (b.basicDicts && typeof b.basicDicts === 'object' && !Array.isArray(b.basicDicts)) {
    const allowedDicts = ['maintTypes', 'units', 'warranties', 'docCats', 'brands', 'carriers', 'servicePrices'];
    const next = { ...(s.basicDicts && typeof s.basicDicts === 'object' ? s.basicDicts : {}) };
    for (const k of allowedDicts) {
      if (!Array.isArray(b.basicDicts[k])) continue;
      next[k] = b.basicDicts[k].slice(0, 200).filter(x => x && str(x.name, 60)).map(x => ({
        name: str(x.name, 60),
        code: str(x.code, 40),
        note: str(x.note, 160),
        ...(k === 'servicePrices' ? { category: str(x.category, 40), price: round2(Math.max(0, Number(x.price || 0))), commission: round2(Math.max(0, Number(x.commission || 0))) } : {})
      }));
    }
    s.basicDicts = next;
    changes.push('更新基础资料常用信息字典');
  }
  if ('stats' in b) { s.stats = !!b.stats; changes.push('匿名使用统计：' + (s.stats ? '开启' : '关闭')); }
  let rebuild = false;
  if ('costMethod' in b) {
    const m = b.costMethod === 'fifo' ? 'fifo' : 'avg', old = s.costMethod || 'avg';
    if (m !== old) {
      s.costMethod = m; rebuild = m === 'fifo';
      changes.push('成本核算：' + (m === 'fifo' ? '先进先出 FIFO' : '移动加权平均'));
    }
  }
  if (rebuild) tx(() => { setMeta('settings', s); rebuildAllCostLayers(); });
  else setMeta('settings', s);
  audit(ctx, '修改设置', changes.join('；'));
}, { admin: true });

route('GET', '/api/update/check', async () => {
  try {
    const m = await fetchUpdates(), key = updateKey();
    const p = key && m.packages[key] ? m.packages[key] : null;
    return {
      ok: true, current: VERSION, platform: PLAT, latest: m.latest, publishedAt: m.publishedAt || '',
      hasUpdate: cmpVer(m.latest, VERSION) > 0,
      notes: Array.isArray(m.notes) ? m.notes : (m.notes ? [String(m.notes)] : []),
      package: p ? { version: p.version || m.latest, url: p.url || '', sha256: p.sha256 || '', size: +p.size || 0, file: p.file || '', kind: p.kind || '', image: p.image || '' } : null,
      canDownload: !!(p && p.url && (p.kind || '') !== 'docker')
    };
  } catch (e) {
    return { ok: false, current: VERSION, platform: PLAT, error: '检查更新失败：' + e.message };
  }
}, { admin: true });

route('POST', '/api/update/download', async ctx => {
  const m = await fetchUpdates(), key = updateKey(), p = key && m.packages[key];
  if (!p || !p.url) fail('当前平台没有可下载的安装包');
  if ((p.kind || '') === 'docker') fail('Docker 版请拉取新镜像，不能下载安装包');
  const u = new URL(p.url), local = updateAllowLocal();
  if (u.protocol !== 'https:' && !(local && u.protocol === 'http:')) fail('安装包地址必须是 HTTPS');
  if (!UPDATE_HOSTS.has(u.hostname) && !(local && ['127.0.0.1', 'localhost'].includes(u.hostname))) fail('安装包地址不在允许的域名内');
  const fileName = path.basename(p.file || decodeURIComponent(u.pathname)).replace(/[^\w.\-]/g, '_');
  if (!/\.(fpk|exe|apk|tar\.gz|zip)$/i.test(fileName)) fail('安装包文件名不正确');
  const dir = path.join(DATA_DIR, 'updates'), dest = path.join(dir, fileName);
  fs.mkdirSync(dir, { recursive: true });
  const sha = String(p.sha256 || '').toLowerCase();
  if (fs.existsSync(dest)) {
    const h = crypto.createHash('sha256').update(fs.readFileSync(dest)).digest('hex');
    if (h === sha) return { ok: true, version: m.latest, platform: PLAT, path: dest, file: fileName, size: fs.statSync(dest).size, sha256: h, kind: p.kind || '' };
  }
  const res = await fetch(u, { signal: AbortSignal.timeout(180000), headers: { 'User-Agent': 'x.erp/' + VERSION } });
  if (!res.ok) fail('下载安装包失败：HTTP ' + res.status);
  const len = Number(res.headers.get('content-length') || 0);
  if (len > 300 * 1024 * 1024) fail('安装包超过 300MB，已拒绝下载');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > 300 * 1024 * 1024) fail('安装包超过 300MB，已拒绝下载');
  const h = crypto.createHash('sha256').update(buf).digest('hex');
  if (!sha) fail('更新清单缺少 SHA-256，已拒绝下载');
  if (h !== sha) fail('安装包 SHA-256 校验失败，请重试');
  if (+p.size && +p.size !== buf.length) fail('安装包大小与更新清单不一致，请重试');
  fs.writeFileSync(dest + '.part', buf);
  fs.renameSync(dest + '.part', dest);
  audit(ctx, '下载更新包', `${m.latest} ${fileName}`);
  return { ok: true, version: m.latest, platform: PLAT, path: dest, file: fileName, size: buf.length, sha256: h, kind: p.kind || '' };
}, { admin: true });

route('PUT', '/api/settings/notify', ctx => {
  const b = ctx.body || {}, s = getMeta('settings', {});
  const time = /^([01]\d|2[0-3]):[0-5]\d$/.test(b.time) ? b.time : fail('推送时间格式应为 08:30');
  const wb = b.webhook || {}, url = str(wb.url, 500) || str(b.url, 500) || '';
  if (url) { try { if (!/^https?:$/.test(new URL(url).protocol)) throw 0; } catch (e) { fail('推送地址必须以 http:// 或 https:// 开头'); } }
  const oldMail = (s.notify || {}).mail || {};
  const mb = b.mail || {};
  const mail = {
    enabled: !!mb.enabled,
    host: str(mb.host, 120) || '',
    port: Math.max(1, Math.min(65535, +mb.port || 465)),
    secure: mb.secure !== false,
    user: str(mb.user, 160) || '',
    pass: str(mb.pass, 300) || oldMail.pass || '',
    from: str(mb.from, 160) || '',
    to: str(mb.to, 300) || '',
  };
  if (mail.enabled && (!mail.host || !mail.to)) fail('开启邮件通知需要填写 SMTP 服务器和收件人');
  const events = {};
  for (const k of Object.keys(NOTIFY_EVENTS)) events[k] = b.events ? !!b.events[k] : k === 'lowStock';
  if (!Object.values(events).some(Boolean)) fail('至少要选一个提醒内容');
  const webhook = { enabled: (b.events ? wb.enabled !== false : true) && !!url, url };
  if (b.enabled && !webhook.enabled && !mail.enabled) fail('请至少开启一个通知通道');
  s.notify = {
    enabled: !!b.enabled, time, skipEmpty: b.skipEmpty !== false,
    overdueDays: Math.max(1, Math.min(365, +b.overdueDays || 30)),
    events, url, webhook, mail,
  };
  setMeta('settings', s);
  if (hhmm() >= time && getMeta('notifyLast', '') !== today()) setMeta('notifyLast', today());  // 今天的时间已过就从明天开始，不在保存时立刻发
  audit(ctx, '修改设置', '消息通知' + (s.notify.enabled ? '：每天 ' + time : '：关闭'));
  return { ok: true };
}, { admin: true });
route('PUT', '/api/settings/expense-flow', ctx => {
  const b = ctx.body || {}, s = getMeta('settings', {});
  const names = x => [...new Set((Array.isArray(x) ? x : String(x || '').split(/[,，\s]+/)).map(v => String(v).trim()).filter(Boolean))].slice(0, 20);
  const heads = {};
  if (b.deptHeads && typeof b.deptHeads === 'object') {
    for (const [dept, who] of Object.entries(b.deptHeads)) {
      const d = str(dept, 32), n = names(who);
      if (d && n.length) heads[d] = n;
    }
  }
  const modes = {};
  for (const k of ['dept', 'finance', 'gm']) modes[k] = (b.modes && b.modes[k]) === 'any' ? 'any' : 'all';
  const flow = { deptHeads: heads, finance: names(b.finance), gm: names(b.gm), gmThreshold: Math.max(0, round2(Number(b.gmThreshold) || 0)), modes, cc: names(b.cc), allowCustomCc: b.allowCustomCc !== false };
  s.expenseFlow = flow; setMeta('settings', s);
  audit(ctx, '修改报销审批流程', `财务 ${flow.finance.length} 人，总经理 ${flow.gm.length} 人，默认抄送 ${flow.cc.length} 人`);
  return { ok: true, expenseFlow: flow };
}, { perm: 'exp.flow' });
route('POST', '/api/settings/notify/test', async ctx => {
  const b = ctx.body || {}, conf = notifyConf();
  const hookUrl = str((b.webhook && b.webhook.url) || b.url, 500);
  if (hookUrl) conf.webhook = { enabled: true, url: hookUrl };
  if (b.mail) conf.mail = { ...conf.mail, ...b.mail, pass: str(b.mail.pass, 300) || conf.mail.pass };
  const m = notifyText(conf);
  const results = await deliverNotify(conf, '【测试】' + m.text);
  if (!results.length) fail('请先开启一个通知通道（群机器人或邮件）');
  if (!results.some(x => x.ok)) fail(results.map(x => (x.channel === 'mail' ? '邮件' : '群机器人') + '：' + x.error).join('；'));
  audit(ctx, '测试消息通知');
  return { results, text: m.text };
}, { admin: true });
route('GET', '/api/settings/notify/preview', () => notifyText(), { admin: true });

// 打印模板：每种单据一份（标题、抬头、表头项目、明细列的显示 / 顺序 / 名称、签字栏、底部说明、字号），所有用户共用
const PRINT_KINDS = { in: '入库单', out: '出库单', transfer: '调拨单', sales: '销售单', purchase: '采购单', salesReturn: '销售退货单', purchaseReturn: '采购退货单', expense: '费用报销单', eng: '工程结算单', repair: '维修工单' };
const PRINT_COLS = ['idx', 'sku', 'barcode', 'name', 'brand', 'spec', 'unit', 'qty', 'price', 'amount', 'category', 'batch', 'regNo', 'regHolder', 'manufacturer', 'expiry', 'note'];
const PRINT_META = ['no', 'type', 'date', 'party', 'wh', 'handler', 'contact', 'address', 'express', 'project', 'applicant', 'dept'];
const isCustomPrintCol = k => typeof k === 'string' && /^custom_[a-zA-Z0-9_-]{1,20}$/.test(k);
function cleanTpl(t) {
  if (!t || typeof t !== 'object') return null;
  let customCnt = 0;
  const cols = (Array.isArray(t.cols) ? t.cols : []).filter((c, i, a) => {
    if (!c || a.findIndex(x => x && x.k === c.k) !== i) return false;
    if (PRINT_COLS.includes(c.k)) return true;
    if (isCustomPrintCol(c.k)) return ++customCnt <= 10;
    return false;
  }).slice(0, 30)
    .map(c => ({
      k: c.k, label: str(c.label, 10), on: !!c.on,
      w: Number.isFinite(+c.w) && +c.w >= 5 && +c.w <= 200 ? Math.round(+c.w) : 0,
      al: ['left', 'center', 'right'].includes(c.al) ? c.al : '',
      ...(isCustomPrintCol(c.k) && str(c.def, 40) ? { def: str(c.def, 40) } : {})
    }));
  const meta = {};
  for (const k of PRINT_META) if (t.meta && k in t.meta) meta[k] = !!t.meta[k];
  const size = Math.round(Number(t.fontSize) || 12);
  const paper = ['', 'a4', 'a4l', 'full', 'half', 'third', 'a5', 'pos58', 'pos80'].includes(t.paper) ? t.paper : '';
  const paperW = Number.isFinite(+t.paperW) && +t.paperW >= 120 && +t.paperW <= 300 ? Math.round(+t.paperW) : 0;
  const cleanM = v => v !== '' && v != null && Number.isFinite(+v) && +v >= 0 && +v <= 60 ? Math.round(+v * 10) / 10 : null;
  const marginTop = cleanM(t.marginTop), marginRight = cleanM(t.marginRight), marginBottom = cleanM(t.marginBottom), marginLeft = cleanM(t.marginLeft);
  const font = ['song', 'simhei', 'hei', 'kai'].includes(t.font) ? t.font : 'song';
  const boldBody = !!t.boldBody;
  const logo = typeof t.logo === 'string' && t.logo.length <= 180000 && /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(t.logo) ? t.logo : '';
  const logoPos = ['inline', 'left', 'right', 'top'].includes(t.logoPos) ? t.logoPos : 'inline';
  const preprint = !!t.preprint;
  const hideTable = preprint && !!t.hideTable;
  const hideTableTotal = preprint && !!t.hideTableTotal;
  const pageRows = preprint && Number.isFinite(+t.pageRows) && +t.pageRows >= 1 && +t.pageRows <= 50 ? Math.round(+t.pageRows) : 0;
  const offsetX = Number.isFinite(+t.offsetX) ? Math.max(-30, Math.min(80, Math.round(+t.offsetX * 10) / 10)) : 0;
  const offsetY = Number.isFinite(+t.offsetY) ? Math.max(-30, Math.min(120, Math.round(+t.offsetY * 10) / 10)) : 0;
  const rowH = Number.isFinite(+t.rowH) && +t.rowH >= 4 && +t.rowH <= 40 ? Math.round(+t.rowH * 10) / 10 : 0;
  const tableW = Number.isFinite(+t.tableW) && +t.tableW >= 40 && +t.tableW <= 300 ? Math.round(+t.tableW * 10) / 10 : 0;
  const preprintBg = typeof t.preprintBg === 'string' && t.preprintBg.length <= 260000 && /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(t.preprintBg) ? t.preprintBg : '';
  const pos = {};
  if (t.pos && typeof t.pos === 'object' && !Array.isArray(t.pos)) {
    for (const [k, v] of Object.entries(t.pos).slice(0, 40)) {
      if (!/^[a-zA-Z0-9_.:-]{1,32}$/.test(k) || !Array.isArray(v) || v.length < 2) continue;
      const x = Number.isFinite(+v[0]) ? Math.max(-200, Math.min(200, Math.round(+v[0] * 10) / 10)) : 0;
      const y = Number.isFinite(+v[1]) ? Math.max(-200, Math.min(200, Math.round(+v[1] * 10) / 10)) : 0;
      if (x || y) pos[k] = [x, y];
    }
  }
  const boxes = [];
  if (preprint && Array.isArray(t.boxes)) {
    const seenBox = new Set();
    for (const b of t.boxes.slice(0, 30)) {
      if (!b || typeof b !== 'object') continue;
      const bid = typeof b.id === 'string' && /^[a-zA-Z0-9_-]{1,32}$/.test(b.id) ? b.id : ('b' + (boxes.length + 1));
      if (seenBox.has(bid)) continue;
      seenBox.add(bid);
      const bind = typeof b.bind === 'string' && /^(?:__custom__|(?:order|party|summary|company)\.[a-zA-Z0-9_]{1,24})$/.test(b.bind) ? b.bind : 'order.no';
      boxes.push({
        id: bid,
        name: str(b.name, 20),
        bind,
        customTpl: bind === '__custom__' ? str(b.customTpl, 120) : '',
        x: Number.isFinite(+b.x) ? Math.max(-30, Math.min(300, Math.round(+b.x * 10) / 10)) : 0,
        y: Number.isFinite(+b.y) ? Math.max(-30, Math.min(320, Math.round(+b.y * 10) / 10)) : 0,
        fontSize: Number.isFinite(+b.fontSize) ? Math.min(28, Math.max(8, Math.round(+b.fontSize))) : 12,
        bold: !!b.bold,
        align: ['left', 'center', 'right'].includes(b.align) ? b.align : 'left'
      });
    }
  }
  return { shopAddress: str(t.shopAddress, 200), shopPhone: str(t.shopPhone, 80), title: str(t.title, 20), header: str(t.header, 300), footer: str(t.footer, 300), signs: str(t.signs, 100),
    fontSize: Math.min(24, Math.max(10, size)), paper, paperW, marginTop, marginRight, marginBottom, marginLeft, font, boldBody, logo, logoPos, preprint, hideTable, hideTableTotal, pageRows, offsetX, offsetY, rowH, tableW, preprintBg, pos, boxes, upper: t.upper !== false, printer: t.printer !== false, receiptBarcode: t.receiptBarcode !== false, cols, meta };
}
// Product categories use canonical slash-separated paths; no IDs or inventory migration.
function categoryName(raw,allowEmpty=false){
  if(raw==null&&allowEmpty)return '';
  const detail='（分类：'+JSON.stringify(raw)+'）';
  if(typeof raw!=='string')fail('商品分类须为文字路径'+detail);
  const text=raw.trim();if(!text&&allowEmpty&&!/[\x00-\x1f\x7f]/.test(raw))return '';
  const parts=text.split('/').map(x=>x.trim());
  if(!text||/[\x00-\x1f\x7f]/.test(raw)||parts.some(x=>!x||x.length>40))fail('分类名称不能为空，每级最多 40 字，路径用 / 分隔'+detail);
  if(parts.length>3)fail('商品分类最多三级'+detail);
  return parts.join('/');
}
const categoryMatch=(value,parent)=>value===parent||String(value||'').startsWith(parent+'/');
function categoryPaths(values,legacy=new Set()){
  const result=new Set();
  for(const value of values){
    if(!value)continue;
    let parts;
    try{parts=categoryName(value).split('/');}
    catch(e){
      if(!legacy.has(value))throw e;
      // Keep an existing malformed path addressable for repair; do not invent malformed parents.
      result.add(value);
      if(typeof value==='string'){
        const raw=value.split('/');
        for(let i=1;i<raw.length;i++){try{result.add(categoryName(raw.slice(0,i).join('/')));}catch{}}
      }
      continue;
    }
    for(let i=1;i<=parts.length;i++)result.add(parts.slice(0,i).join('/'));
  }
  return [...result];
}
function saveCategories(ctx){
  const b=ctx.body,s=getMeta('settings',{}),products=list('products');
  if(b.list!==undefined&&!Array.isArray(b.list))fail('商品分类列表格式不正确');
  if(b.rename&&b.remove!==undefined)fail('分类改名和删除请分别操作');
  const existing=[...(s.categories||[]),...products.map(p=>p.category).filter(Boolean)],legacy=new Set(existing);
  const input=b.list===undefined?existing:b.list;
  if(input.length>1000)fail('商品分类最多 1000 个（含父级）');
  let names=categoryPaths(input,legacy),changed=0,note='';
  const known=categoryPaths([...existing,...names],legacy),changes=[];
  const sourceName=raw=>known.includes(raw)?raw:categoryName(raw);
  const identity=value=>{try{return categoryName(value);}catch{return value;}};
  if(b.rename){
    const from=sourceName(b.rename.from),to=categoryName(b.rename.to);
    if(!known.includes(from))fail('商品分类不存在',404);
    if(from!==to){
      if(to.startsWith(from+'/'))fail('不能把分类移动到自身或自己的子分类下面');
      const mapped=value=>{
        if(!categoryMatch(value,from))return value;
        try{return categoryName(to+value.slice(from.length));}
        catch(e){fail('分类「'+JSON.stringify(value)+'」：'+e.message);}
      };
      // Validate only the affected subtree, before making any changes.
      for(const value of known)if(categoryMatch(value,from))mapped(value);
      names=categoryPaths([...names,...known.filter(v=>categoryMatch(v,from))].map(mapped),legacy);
      for(const p of products)if(categoryMatch(identity(p.category),from))changes.push({...p,category:mapped(identity(p.category))});
      note=`改名「${from}」→「${to}」`;
    }
  }
  if(b.remove!==undefined){
    const name=sourceName(b.remove);
    if(known.some(v=>v.startsWith(name+'/')))fail('请先删除或改名商品分类下的子分类');
    names=names.filter(v=>v!==name);
    for(const p of products)if(identity(p.category)===name)changes.push({...p,category:''});
    note=`删除「${name}」，原商品改为未分类`;
  }
  if(names.length>1000)fail('商品分类最多 1000 个（含父级）');
  tx(()=>{for(const p of changes){put('products',p);changed++;}s.categories=names;setMeta('settings',s);});
  audit(ctx,'修改商品分类',(note||names.join('、'))+`；同步 ${changed} 个商品`);
  return {categories:names,changed};
}
const STANDARD_33_CATS = [
  '01、黑色金属', '02、有色金属', '03、建筑材料', '04、木材及木制品', '05、化工原料及产品',
  '06、石油及燃料', '07、橡胶及塑料制品', '08、五金交电', '09、紧固件', '10、轴承及密封件',
  '11、阀门管件', '12、电气设备及材料', '13、电线电缆', '14、仪器仪表', '15、自动化及控制',
  '16、照明器具', '17、劳动保护用品', '18、消防安防器材', '19、办公用品及耗材', '20、包装材料',
  '21、通用设备及配件', '22、专用设备及配件', '23、动力机械及配件', '24、起重运输设备', '25、泵风机压缩机',
  '26、焊接切割器材', '27、工具', '28、量具刃具磨具', '29、润滑油脂', '30、过滤分离器材',
  '31、环保水处理材料', '32、电子元器件及IT', '33、其他物资',
];
function parseZhLeadingNum(text) {
  const m = /^([一二三四五六七八九十]{1,3})[、.．\s]/.exec(String(text || '').trim());
  if (!m) return 0;
  const digits = '一二三四五六七八九';
  const val = ch => { const i = digits.indexOf(ch); return i >= 0 ? i + 1 : 0; };
  const s = m[1];
  if (s === '十') return 10;
  if (s.startsWith('十')) return 10 + val(s[1]);
  if (s.endsWith('十')) return val(s[0]) * 10;
  if (s.includes('十')) { const [a, b] = s.split('十'); return val(a) * 10 + val(b); }
  return val(s);
}
function suggestStandardCategory(raw, topMap) {
  const cur = String(raw || '').trim();
  if (!cur) return null;
  const parts = cur.split('/').map(x => x.trim()).filter(Boolean);
  if (!parts.length) return null;
  const first = parts[0];
  // 1) Already matches a canonical top-level entry in topMap
  if (topMap.has(first)) return null;
  // 2) Chinese numeral top-level prefix -> canonical 2-digit standard top category ONLY when the name also matches
  const zhNum = parseZhLeadingNum(first);
  if (zhNum >= 1 && zhNum <= 33) {
    const code = String(zhNum).padStart(2, '0');
    const targetTop = topMap.get(code);
    if (targetTop) {
      const srcName = first.replace(/^[一二三四五六七八九十]{1,3}[、.．\s]+/, '').trim();
      const stdName = targetTop.replace(/^\d{2}[、.．\s]+/, '').trim();
      if (srcName && stdName && srcName === stdName) {
        const rest = parts.slice(1);
        if (rest.length > 2) return null;
        return [targetTop, ...rest].join('/');
      }
    }
  }
  // 3) Flat 6-digit coded subcategory (and its child path) without top-level parent -> attach under matching 2-digit top category
  const codeM = /^(\d{2})\d{4}-[^\s]/.exec(first);
  if (codeM && parts.length <= 2) {
    const targetTop = topMap.get(codeM[1]);
    if (targetTop) return [targetTop, ...parts].join('/');
  }
  return null;
}
function migrateLegacyCategories(ctx) {
  const b = ctx.body || {};
  const dryRun = !!b.dryRun;
  const s = getMeta('settings', {});
  const products = list('products');
  const existing = [...(s.categories || []), ...products.map(p => p.category).filter(Boolean)];
  const topMap = new Map();
  for (const std of STANDARD_33_CATS) {
    const code = std.slice(0, 2);
    topMap.set(code, std);
    topMap.set(std, std);
  }
  for (const c of existing) {
    const top = String(c || '').split('/')[0].trim();
    const m = /^(\d{2})[、.．\s]/.exec(top);
    if (m && !topMap.has(top)) {
      if (!topMap.has(m[1])) topMap.set(m[1], top);
      topMap.set(top, top);
    }
  }
  const mappings = new Map();
  for (const c of new Set(existing)) {
    const next = suggestStandardCategory(c, topMap);
    if (next && next !== c) {
      try { mappings.set(c, categoryName(next)); } catch {}
    }
  }
  const affectedProducts = products.filter(p => mappings.has(p.category));
  const preview = [...mappings.entries()].map(([from, to]) => ({
    from, to, productCount: products.filter(p => p.category === from).length,
  }));
  if (dryRun) return { dryRun: true, count: preview.length, productCount: affectedProducts.length, mappings: preview };
  const legacy = new Set(existing);
  const nextCats = categoryPaths([
    ...(b.seed33 ? STANDARD_33_CATS : []),
    ...existing.map(c => mappings.get(c) || c),
  ], legacy);
  if (nextCats.length > 1000) fail('商品分类最多 1000 个（含父级）');
  let changed = 0;
  tx(() => {
    for (const p of affectedProducts) {
      put('products', { ...p, category: mappings.get(p.category) });
      changed++;
    }
    s.categories = nextCats;
    setMeta('settings', s);
  });
  audit(ctx, '迁移旧商品分类', `归并 ${preview.length} 条旧分类，同步 ${changed} 个商品`);
  return { dryRun: false, count: preview.length, changed, categories: nextCats, mappings: preview };
}
function seedStandardCategories(ctx) {
  const s = getMeta('settings', {});
  const products = list('products');
  const existing = [...(s.categories || []), ...products.map(p => p.category).filter(Boolean)];
  const legacy = new Set(existing);
  const nextCats = categoryPaths([...STANDARD_33_CATS, ...existing], legacy);
  if (nextCats.length > 1000) fail('商品分类最多 1000 个（含父级）');
  tx(() => { s.categories = nextCats; setMeta('settings', s); });
  audit(ctx, '导入 33 大类预设分类', `当前共 ${nextCats.length} 个分类路径`);
  return { categories: nextCats, added: Math.max(0, nextCats.length - categoryPaths(existing, legacy).length) };
}

// 商品分类 / 员工部门：列表存在设置里（没被用到的也能保留）；改名 / 删除同时改掉用到它的记录
function namedList(ctx, { key, col, field, label, unit, empty }) {
  const b = ctx.body, s = getMeta('settings', {});
  const clean = x => str(x, 40);
  let names = [...new Set((Array.isArray(b.list) ? b.list : []).map(clean).filter(Boolean))];
  if (names.length > 200) fail(label + '最多 200 个');
  let changed = 0, note = '';
  tx(() => {
    if (b.rename) {
      const from = clean(b.rename.from), to = clean(b.rename.to);
      if (!from || !to) fail('请填写' + label + '名称');
      if (from !== to) {
        for (const r of list(col)) {
          const val = String(r[field] || '');
          if (val === from || (key === 'categories' && val.startsWith(from + '/'))) {
            put(col, { ...r, [field]: to + val.slice(from.length) }); changed++;
          }
        }
        names = [...new Set(names.map(n => n === from ? to : n))];
        if (key === 'categories') names = [...new Set(names.map(n => n.startsWith(from + '/') ? to + n.slice(from.length) : n))];
        if (!names.includes(to)) names.push(to);
        note = `改名「${from}」→「${to}」，${changed} ${unit}`;
      }
    }
    if (b.remove) {
      const name = clean(b.remove);
      if (key === 'categories' && names.some(n => n.startsWith(name + '/'))) fail('请先删除或改名' + label + '下的子分类');
      for (const r of list(col)) if (r[field] === name) { put(col, { ...r, [field]: '' }); changed++; }
      names = names.filter(n => n !== name);
      note = `删除「${name}」，${changed} ${unit}改为${empty}`;
    }
    s[key] = names; setMeta('settings', s);
  });
  audit(ctx, '修改' + label, note || label + '：' + names.join('、'));
  return { [key]: names, changed };
}
route('PUT', '/api/categories', saveCategories, { perm: 'prod.edit' });
route('POST', '/api/categories/seed-33', seedStandardCategories, { perm: 'prod.edit' });
route('POST', '/api/categories/migrate-legacy', migrateLegacyCategories, { perm: 'prod.edit' });
route('PUT', '/api/departments', ctx => namedList(ctx, { key: 'departments', col: 'employees', field: 'dept', label: '部门', unit: '名员工', empty: '未分配部门' }), { perm: 'hr' });
route('POST', '/api/customers/:id/followups', ctx => tx(() => {
  const c = get('customers', ctx.params.id) || fail('客户不存在', 404);
  if (!canSeeCustomer(c, ctx)) fail('只能操作自己负责的客户', 403);
  const text = str(ctx.body.text, 500);
  if (!text) fail('请填写跟进内容');
  const remindDate = str(ctx.body.remindDate, 20);
  if (remindDate && !isDate(remindDate)) fail('提醒日期格式应为 YYYY-MM-DD');
  const f = { id: uid(), time: new Date().toISOString(), by: ctx.user.name, text, ...(remindDate ? { remindDate, remindDone: false } : {}) };
  c.followups = [...(Array.isArray(c.followups) ? c.followups : []), f].slice(-500);
  put('customers', c);
  audit(ctx, '客户跟进', `${c.name}：${text}${remindDate ? '（提醒 ' + remindDate + '）' : ''}`);
  return f;
}), { perm: 'parties' });
route('PUT', '/api/customers/:id/followups/:fid', ctx => tx(() => {
  const c = get('customers', ctx.params.id) || fail('客户不存在', 404);
  if (!canSeeCustomer(c, ctx)) fail('只能操作自己负责的客户', 403);
  const listF = Array.isArray(c.followups) ? c.followups : [];
  const f = listF.find(x => x.id === ctx.params.fid) || fail('跟进记录不存在', 404);
  if ('remindDone' in ctx.body) f.remindDone = !!ctx.body.remindDone;
  if ('remindDate' in ctx.body) {
    const rd = str(ctx.body.remindDate, 20);
    if (rd && !isDate(rd)) fail('提醒日期格式应为 YYYY-MM-DD');
    f.remindDate = rd;
    if (!rd) f.remindDone = false;
  }
  if ('text' in ctx.body) { const t = str(ctx.body.text, 500); if (t) f.text = t; }
  c.followups = listF;
  put('customers', c);
  audit(ctx, '更新客户跟进', c.name);
  return f;
}), { perm: 'parties' });
route('DELETE', '/api/customers/:id/followups/:fid', ctx => tx(() => {
  const c = get('customers', ctx.params.id) || fail('客户不存在', 404);
  if (!canSeeCustomer(c, ctx)) fail('只能操作自己负责的客户', 403);
  const before = Array.isArray(c.followups) ? c.followups : [];
  const next = before.filter(f => f.id !== ctx.params.fid);
  if (next.length === before.length) fail('跟进记录不存在', 404);
  c.followups = next;
  put('customers', c);
  audit(ctx, '删除客户跟进', c.name);
  return { ok: true };
}), { perm: 'parties' });

/* ---------- #33 日历日程 & #34 待办清单 ---------- */
route('POST', '/api/schedules', ctx => tx(() => {
  const title = str(ctx.body.title, 120) || fail('请填写日程标题');
  const date = str(ctx.body.date, 20);
  if (!isDate(date)) fail('日程日期格式应为 YYYY-MM-DD');
  const time = str(ctx.body.time, 10);
  if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) fail('时间格式应为 HH:MM');
  const scope = ctx.body.scope === 'team' ? 'team' : 'personal';
  const rec = { id: uid(), title, date, time, category: str(ctx.body.category, 20) || '提醒', note: str(ctx.body.note, 500), scope, done: !!ctx.body.done, creatorId: ctx.user.id, creator: ctx.user.name, createdAt: new Date().toISOString() };
  put('schedules', rec);
  audit(ctx, '新建日程', `${date} ${title}`);
  return rec;
}));
route('PUT', '/api/schedules/:id', ctx => tx(() => {
  const old = get('schedules', ctx.params.id) || fail('日程不存在', 404);
  if (old.scope !== 'team' && old.creatorId !== ctx.user.id && ctx.user.role !== 'admin') fail('无权修改他人个人日程', 403);
  const next = { ...old };
  if ('title' in ctx.body) next.title = str(ctx.body.title, 120) || fail('请填写日程标题');
  if ('date' in ctx.body) { const d = str(ctx.body.date, 20); if (!isDate(d)) fail('日程日期格式应为 YYYY-MM-DD'); next.date = d; }
  if ('time' in ctx.body) { const t = str(ctx.body.time, 10); if (t && !/^([01]\d|2[0-3]):[0-5]\d$/.test(t)) fail('时间格式应为 HH:MM'); next.time = t; }
  if ('category' in ctx.body) next.category = str(ctx.body.category, 20) || '提醒';
  if ('note' in ctx.body) next.note = str(ctx.body.note, 500);
  if ('scope' in ctx.body) next.scope = ctx.body.scope === 'team' ? 'team' : 'personal';
  if ('done' in ctx.body) next.done = !!ctx.body.done;
  put('schedules', next);
  return next;
}));
route('DELETE', '/api/schedules/:id', ctx => tx(() => {
  const old = get('schedules', ctx.params.id) || fail('日程不存在', 404);
  if (old.creatorId !== ctx.user.id && ctx.user.role !== 'admin') fail('只能删除自己创建的日程', 403);
  del('schedules', old.id);
  audit(ctx, '删除日程', old.title);
  return { ok: true };
}));
route('POST', '/api/todos', ctx => tx(() => {
  const title = str(ctx.body.title, 160) || fail('请填写待办内容');
  const dueDate = str(ctx.body.dueDate, 20);
  if (dueDate && !isDate(dueDate)) fail('截止日期格式应为 YYYY-MM-DD');
  const priority = ['high', 'normal', 'low'].includes(ctx.body.priority) ? ctx.body.priority : 'normal';
  const scope = ctx.body.scope === 'team' ? 'team' : 'personal';
  const rec = { id: uid(), title, note: str(ctx.body.note, 2000), dueDate, priority, scope, done: !!ctx.body.done, doneAt: ctx.body.done ? new Date().toISOString() : '', creatorId: ctx.user.id, creator: ctx.user.name, createdAt: new Date().toISOString() };
  put('todos', rec);
  audit(ctx, '新建待办', title);
  return rec;
}));
route('PUT', '/api/todos/:id', ctx => tx(() => {
  const old = get('todos', ctx.params.id) || fail('待办不存在', 404);
  if (old.scope !== 'team' && old.creatorId !== ctx.user.id && ctx.user.role !== 'admin') fail('无权修改他人个人待办', 403);
  const next = { ...old };
  if ('title' in ctx.body) next.title = str(ctx.body.title, 160) || fail('请填写待办内容');
  if ('note' in ctx.body) next.note = str(ctx.body.note, 2000);
  if ('dueDate' in ctx.body) { const d = str(ctx.body.dueDate, 20); if (d && !isDate(d)) fail('截止日期格式应为 YYYY-MM-DD'); next.dueDate = d; }
  if ('priority' in ctx.body && ['high', 'normal', 'low'].includes(ctx.body.priority)) next.priority = ctx.body.priority;
  if ('scope' in ctx.body) next.scope = ctx.body.scope === 'team' ? 'team' : 'personal';
  if ('done' in ctx.body) { next.done = !!ctx.body.done; next.doneAt = next.done ? new Date().toISOString() : ''; }
  put('todos', next);
  return next;
}));
route('DELETE', '/api/todos/:id', ctx => tx(() => {
  const old = get('todos', ctx.params.id) || fail('待办不存在', 404);
  if (old.creatorId !== ctx.user.id && ctx.user.role !== 'admin') fail('只能删除自己创建的待办', 403);
  del('todos', old.id);
  audit(ctx, '删除待办', old.title);
  return { ok: true };
}));

/* ---------- #60 阿里巴巴（1688）价格监控与每日行情报告（第一期：监控/比价/预警，不自动改价下单） ---------- */
function enrichPriceMonitor(m, ctx) {
  const p = get('products', m.productId);
  const scope = ctx ? userStoreScope(ctx) : null;
  let stock = p?.stock || 0;
  if (p && scope) {
    stock = 0;
    for (const wid of scope) stock = round4(stock + whQty(p, wid));
  }
  const cost = p ? round4(Number(p.cost || 0)) : 0;
  const sellPrice = p ? round4(Number(p.price || 0)) : 0;
  const curPrice = round4(Number(m.price || 0));
  const hist = Array.isArray(m.history) ? m.history : [];
  const prevPrice = hist.length >= 2 ? round4(Number(hist[hist.length - 2].price || 0)) : curPrice;
  const diffFromCost = cost > 0 ? round2(curPrice - cost) : 0;
  const diffPct = cost > 0 ? round2((curPrice - cost) / cost * 100) : 0;
  const changePct = prevPrice > 0 ? round2((curPrice - prevPrice) / prevPrice * 100) : 0;
  const threshold = Number(m.alertPct || 5);
  let alert = 'ok', advice = '行情平稳';
  if (cost > 0 && diffPct <= -threshold || changePct <= -threshold) { alert = 'drop'; advice = '1688 降价预警：建议关注跟进调价'; }
  else if (cost > 0 && diffPct >= threshold || changePct >= threshold) { alert = 'rise'; advice = '1688 涨价预警：建议评估提前备货'; }
  return { ...m, sku: p?.sku || '', productName: p?.name || '(商品已删除)', productSpec: p?.spec || '', stock, cost, sellPrice, prevPrice, diffFromCost, diffPct, changePct, alert, advice };
}
function maskPriceMonitor(ctx, r) {
  if (seesCost(ctx.perms)) return r;
  const { cost, diffFromCost, diffPct, ...pub } = r;
  return pub;
}
route('GET', '/api/price-monitors', ctx => {
  const rows = list('priceMonitors').map(m => maskPriceMonitor(ctx, enrichPriceMonitor(m, ctx)));
  return rows.sort((a, b) => String(b.checkedAt || '').localeCompare(String(a.checkedAt || '')));
}, { perm: 'prod.view' });
route('POST', '/api/price-monitors', ctx => tx(() => {
  const b = ctx.body || {};
  const productId = str(b.productId, 64);
  const p = get('products', productId) || fail('请选择有效的本库商品', 404);
  const supplierName = str(b.supplierName, 80) || fail('请填写 1688 供应商名称');
  const price = round4(Number(b.price));
  if (!Number.isFinite(price) || !(price > 0)) fail('1688 报价必须大于 0');
  const url = str(b.url, 400);
  if (url && !/^https?:\/\//i.test(url)) fail('商品链接须以 http:// 或 https:// 开头');
  const nowDate = today();
  const rec = {
    id: uid(), productId: p.id, supplierName, url,
    itemTitle: str(b.itemTitle, 160) || p.name,
    spec: str(b.spec, 80) || p.spec || '',
    matchMode: ['image', 'name', 'spec', 'manual'].includes(b.matchMode) ? b.matchMode : 'manual',
    price, moq: Math.max(1, Math.round(Number(b.moq || 1))),
    alertPct: Math.max(1, Math.min(100, Number(b.alertPct || 5))),
    note: str(b.note, 300),
    checkedAt: new Date().toISOString(),
    history: [{ date: nowDate, price }],
    creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString()
  };
  put('priceMonitors', rec);
  audit(ctx, '新增1688价格监控', `${p.name} · ${supplierName} ¥${price}`);
  return maskPriceMonitor(ctx, enrichPriceMonitor(rec, ctx));
}), { perm: 'prod.edit' });
route('PUT', '/api/price-monitors/:id', ctx => tx(() => {
  const old = get('priceMonitors', ctx.params.id) || fail('监控记录不存在', 404);
  const b = ctx.body || {};
  const next = { ...old };
  if ('supplierName' in b) next.supplierName = str(b.supplierName, 80) || fail('供应商名称不能为空');
  if ('url' in b) { const u = str(b.url, 400); if (u && !/^https?:\/\//i.test(u)) fail('商品链接须以 http:// 或 https:// 开头'); next.url = u; }
  if ('itemTitle' in b) next.itemTitle = str(b.itemTitle, 160);
  if ('spec' in b) next.spec = str(b.spec, 80);
  if ('moq' in b) next.moq = Math.max(1, Math.round(Number(b.moq || 1)));
  if ('alertPct' in b) next.alertPct = Math.max(1, Math.min(100, Number(b.alertPct || 5)));
  if ('note' in b) next.note = str(b.note, 300);
  if ('price' in b) {
    const price = round4(Number(b.price));
    if (!Number.isFinite(price) || !(price > 0)) fail('1688 报价必须大于 0');
    next.price = price;
    next.checkedAt = new Date().toISOString();
    const hist = Array.isArray(old.history) ? [...old.history] : [];
    const td = today();
    if (hist.length && hist[hist.length - 1].date === td) hist[hist.length - 1] = { date: td, price };
    else hist.push({ date: td, price });
    next.history = hist.slice(-90);
  }
  put('priceMonitors', next);
  audit(ctx, '更新1688报价', `${next.supplierName} ¥${next.price}`);
  return maskPriceMonitor(ctx, enrichPriceMonitor(next, ctx));
}), { perm: 'prod.edit' });
route('DELETE', '/api/price-monitors/:id', ctx => tx(() => {
  const old = get('priceMonitors', ctx.params.id) || fail('监控记录不存在', 404);
  del('priceMonitors', old.id);
  audit(ctx, '删除1688价格监控', old.supplierName);
  return { ok: true };
}), { perm: 'prod.edit' });
route('GET', '/api/price-monitors/daily-report', ctx => {
  const showCost = seesCost(ctx.perms);
  const rows = list('priceMonitors').map(m => maskPriceMonitor(ctx, enrichPriceMonitor(m, ctx)));
  const byProd = new Map();
  for (const r of rows) {
    const g = byProd.get(r.productId) || { productId: r.productId, sku: r.sku, productName: r.productName, productSpec: r.productSpec, stock: r.stock, ...(showCost ? { cost: r.cost } : {}), sellPrice: r.sellPrice, quotes: [] };
    g.quotes.push(r);
    byProd.set(r.productId, g);
  }
  const products = [...byProd.values()].map(g => {
    const prices = g.quotes.map(q => q.price).filter(n => n > 0);
    const minPrice = prices.length ? Math.min(...prices) : 0;
    const maxPrice = prices.length ? Math.max(...prices) : 0;
    const avgPrice = prices.length ? round4(prices.reduce((s, n) => s + n, 0) / prices.length) : 0;
    const diffPct = g.cost > 0 && minPrice > 0 ? round2((minPrice - g.cost) / g.cost * 100) : 0;
    const alert = g.quotes.some(q => q.alert === 'drop') ? 'drop' : g.quotes.some(q => q.alert === 'rise') ? 'rise' : 'ok';
    const advice = alert === 'drop' ? '市场出现低价，建议核查跟进调价' : alert === 'rise' ? '市场报价上涨，建议评估提前备货' : '行情平稳';
    return { ...g, supplierCount: g.quotes.length, minPrice, maxPrice, avgPrice, diffPct, alert, advice };
  });
  return {
    date: today(),
    summary: {
      monitoredProducts: products.length,
      totalQuotes: rows.length,
      dropAlerts: products.filter(p => p.alert === 'drop').length,
      riseAlerts: products.filter(p => p.alert === 'rise').length,
    },
    drops: products.filter(p => p.alert === 'drop'),
    rises: products.filter(p => p.alert === 'rise'),
    products,
  };
}, { perm: 'prod.view' });




const AI_HELPER = require('./ai-helper');
const AI_KEY_PREFIX = 'enc:v1:';
function aiKeySecret() {
  return crypto.createHash('sha256').update(String(process.env.XERP_SECRET || DATA_DIR || 'xerp-ai-key')).digest();
}
function encryptAiKey(plain) {
  const s = String(plain || '').trim();
  if (!s) return '';
  if (s.startsWith(AI_KEY_PREFIX)) return s;
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', aiKeySecret(), iv);
  const enc = Buffer.concat([cipher.update(s, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return AI_KEY_PREFIX + iv.toString('hex') + ':' + tag.toString('hex') + ':' + enc.toString('hex');
}
function decryptAiKey(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (!s.startsWith(AI_KEY_PREFIX)) return s;
  try {
    const [ivHex, tagHex, encHex] = s.slice(AI_KEY_PREFIX.length).split(':');
    const decipher = crypto.createDecipheriv('aes-256-gcm', aiKeySecret(), Buffer.from(ivHex, 'hex'));
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    return Buffer.concat([decipher.update(Buffer.from(encHex, 'hex')), decipher.final()]).toString('utf8');
  } catch { return ''; }
}
function aiDeviceId() {
  let id = getMeta('aiHelperDeviceId', '');
  if (!id) { id = 'dev-' + crypto.randomBytes(8).toString('hex'); setMeta('aiHelperDeviceId', id); }
  return id;
}
function isSafeAiEndpoint(u) {
  if (!u) return true;
  if (/169\.254\.169\.254|metadata\.google\.internal/i.test(u)) return false;
  if (/^https:\/\//i.test(u)) return true;
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(u)) return true;
  return false;
}
const aiCloudInFlight = new Map();
function aiCloudEntitlement() {
  const tiers = AI_HELPER.CLOUD_AI_TIERS || { basic: 30, plus: 100, pro: 300 };
  const token = String(config.cloud?.token || '').trim();
  const acc = config.cloud?.account || null;
  if (!token || !acc) return { entitled: false, reason: 'not_activated', plan: '', planName: '', expires: 0, tierLimit: 0, accountKey: '' };
  const plan = String(acc.plan || '').toLowerCase();
  const tierLimit = tiers[plan] || 0;
  const expRaw = Number(acc.expires || 0);
  const expMs = expRaw > 1e12 ? expRaw : expRaw * 1000;
  if (!tierLimit) return { entitled: false, reason: 'plan_ineligible', plan, planName: acc.planName || plan, expires: expRaw, tierLimit: 0, accountKey: '' };
  if (!Number.isFinite(expMs) || expMs <= Date.now()) return { entitled: false, reason: 'expired', plan, planName: acc.planName || plan, expires: expRaw, tierLimit, accountKey: '' };
  const accountKey = String(acc.id || acc.code || acc.email || acc.account || token.slice(0, 16));
  return { entitled: true, reason: '', plan, planName: acc.planName || plan.toUpperCase(), expires: expRaw, tierLimit, accountKey };
}
function aiHelperConfigRaw() {
  const c = getMeta('aiHelperConfig', {}) || {};
  const ent = aiCloudEntitlement();
  const maxLim = AI_HELPER.MAX_AI_DAILY_LIMIT || 300;
  const relayUrl = str(c.relayUrl, 300) || 'https://www.zhaoyoucai.xyz/api/xerp-ai-help';
  const canSendCloudToken = ent.entitled && typeof AI_HELPER.isOfficialCloudRelayUrl === 'function' && AI_HELPER.isOfficialCloudRelayUrl(relayUrl);
  return {
    mode: ['local', 'cloud', 'byok'].includes(c.mode) ? c.mode : 'local',
    dailyLimit: ent.entitled ? ent.tierLimit : Math.max(1, Math.min(maxLim, Number(c.dailyLimit || 30))),
    relayUrl,
    baseUrl: str(c.baseUrl, 300),
    model: str(c.model, 80) || 'deepseek-chat',
    apiKey: decryptAiKey(str(c.apiKey, 1200)),
    deviceId: aiDeviceId(),
    cloudToken: canSendCloudToken ? String(config.cloud?.token || '') : '',
  };
}
route('GET', '/api/ai-helper/config', ctx => {
  const c = aiHelperConfigRaw();
  const ent = aiCloudEntitlement();
  const td = today();
  const usageKey = ent.entitled && ent.accountKey ? `aiHelperUsage:${ent.accountKey}` : 'aiHelperUsage';
  const usage = getMeta(usageKey, {}) || {};
  const used = usage.date === td ? Number(usage.count || 0) : 0;
  return {
    mode: c.mode,
    dailyLimit: c.dailyLimit,
    usedToday: used,
    remainingToday: ent.entitled ? Math.max(0, c.dailyLimit - used) : 0,
    cloudEntitled: ent.entitled,
    cloudPlan: ent.plan,
    cloudPlanName: ent.planName,
    cloudExpires: ent.expires,
    cloudReason: ent.reason,
    cloudTierLimit: ent.tierLimit,
    ...(ctx.user.role === 'admin' ? { relayUrl: c.relayUrl, baseUrl: c.baseUrl, model: c.model, hasApiKey: !!c.apiKey } : { hasApiKey: !!c.apiKey }),
  };
});
route('PUT', '/api/ai-helper/config', ctx => tx(() => {
  const b = ctx.body || {};
  const old = aiHelperConfigRaw();
  const mode = ['local', 'cloud', 'byok'].includes(b.mode) ? b.mode : old.mode;
  const maxLim = AI_HELPER.MAX_AI_DAILY_LIMIT || 300;
  const dailyLimit = b.dailyLimit != null ? Math.max(1, Math.min(maxLim, Math.round(Number(b.dailyLimit) || 30))) : old.dailyLimit;
  const relayUrl = 'relayUrl' in b ? str(b.relayUrl, 300) : old.relayUrl;
  const baseUrl = 'baseUrl' in b ? str(b.baseUrl, 300) : old.baseUrl;
  const model = 'model' in b ? (str(b.model, 80) || 'deepseek-chat') : old.model;
  if (baseUrl && !isSafeAiEndpoint(baseUrl)) fail('自定义接口地址必须使用 https://（仅本机 localhost 允许 http://），且不能指向云元数据地址');
  if (relayUrl && !isSafeAiEndpoint(relayUrl)) fail('云端中转地址必须使用 https://（仅本机 localhost 允许 http://），且不能指向云元数据地址');
  let apiKeyPlain = old.apiKey;
  if (b.clearApiKey) apiKeyPlain = '';
  else if (typeof b.apiKey === 'string' && b.apiKey.trim()) apiKeyPlain = str(b.apiKey, 300);
  const next = { mode, dailyLimit, relayUrl, baseUrl, model, apiKey: apiKeyPlain ? encryptAiKey(apiKeyPlain) : '' };
  setMeta('aiHelperConfig', next);
  audit(ctx, '更新AI助手配置', `mode=${mode}`);
  return { mode, dailyLimit, relayUrl, baseUrl, model, hasApiKey: !!apiKeyPlain };
}), { admin: true });
route('POST', '/api/ai-helper/ask', async ctx => {
  const q = str((ctx.body || {}).question, 500);
  if (!q) fail('请输入您想咨询的 x.erp 使用问题');
  const cfg = aiHelperConfigRaw();
  const ent = aiCloudEntitlement();
  const td = today();
  // Cloud mode requires active cloud subscription (basic / plus / pro, non-expired); gracefully fall back to free local KB when unentitled
  if (cfg.mode === 'cloud' && !ent.entitled && !process.env.XERP_AI_DEEPSEEK_KEY && !process.env.DEEPSEEK_API_KEY) {
    const localRes = await AI_HELPER.askAiHelper({ question: q, config: { ...cfg, mode: 'local' }, usage: {}, today: td });
    if (!localRes.ok) fail(localRes.error || '无法处理该问题');
    const msg = ent.reason === 'expired'
      ? '您的云服务已过期，请续费后继续使用 DeepSeek 智能问答；当前已使用免费本地知识库回答。'
      : '官方 DeepSeek 智能问答仅限有效云服务用户（Basic / Plus / Pro）；当前已使用免费本地知识库回答，您也可开通云服务或配置自带 API Key。';
    return { ...localRes, fallback: ent.reason === 'expired' ? 'cloud_expired' : 'cloud_unentitled', cloudEntitled: false, cloudReason: ent.reason, notice: msg };
  }
  const usageKey = ent.entitled && ent.accountKey ? `aiHelperUsage:${ent.accountKey}` : 'aiHelperUsage';
  const flightKey = `${usageKey}:${td}`;
  const usage = getMeta(usageKey, {}) || {};
  const persisted = usage.date === td ? Number(usage.count || 0) : 0;
  const inflight = aiCloudInFlight.get(flightKey) || 0;
  const effectiveUsage = { date: td, count: persisted + inflight };
  const reserveCloud = cfg.mode === 'cloud' && (persisted + inflight) < cfg.dailyLimit;
  if (reserveCloud) aiCloudInFlight.set(flightKey, inflight + 1);
  try {
    const res = await AI_HELPER.askAiHelper({ question: q, config: cfg, usage: effectiveUsage, today: td });
    if (!res.ok) fail(res.error || '无法处理该问题');
    if (res.consumedCloudQuota) {
      const fresh = getMeta(usageKey, {}) || {};
      const nextCount = (fresh.date === td ? Number(fresh.count || 0) : 0) + 1;
      setMeta(usageKey, { date: td, count: nextCount });
    }
    return res;
  } finally {
    if (reserveCloud) {
      const cur = aiCloudInFlight.get(flightKey) || 0;
      if (cur <= 1) aiCloudInFlight.delete(flightKey); else aiCloudInFlight.set(flightKey, cur - 1);
    }
  }
});

route('POST','/api/projects/:id/production-orders/:orderId/cancel',pmCancelProduction,{perm:'project.edit'});
route('GET','/api/backup/archive',pmArchiveBackup,{admin:true});
route('POST','/api/restore/archive',ctx=>pmRestoreDatabase(ctx.rawFile,ctx),{admin:true,raw:true});
route('POST','/api/projects/:id/material-returns',pmMaterialReturn,{perm:'project.edit'});
route('POST','/api/projects/:id/rejections',pmReject,{perm:'project.view'});
route('DELETE','/api/projects/:id/members/:memberId',pmRemoveMember,{perm:'project.edit'});
route('POST','/api/projects/:id/plan-changes',pmPlan,{perm:'project.edit'});
route('POST','/api/projects/:id/plan-changes/:changeId/approve',pmPlanApprove,{perm:'project.approve'});
route('POST','/api/projects/:id/resources',pmResource,{perm:'project.task'});
route('GET','/api/projects/:id/schedule',pmSchedule,{perm:'project.view'});
route('POST','/api/projects/:id/reservations',pmReservation,{perm:'project.edit'});
route('POST','/api/projects/:id/reservations/:reservationId/release',pmReleaseReservation,{perm:'project.edit'});
route('GET','/api/projects/:id/reservations',ctx=>{pmProject(ctx,ctx.params.id);return pmRows('reservations',ctx.params.id);},{perm:'project.view'});
route('GET','/api/projects/:id/shortages',pmShortages,{perm:'project.view'});
route('POST','/api/projects/:id/purchase-suggestions',pmPurchaseSuggestion,{perm:'project.edit'});
route('POST','/api/projects/:id/business-allocations',pmBusinessAllocation,{perm:'project.edit'});
route('POST','/api/projects/:id/allocations/batch',pmBatchAllocation,{perm:'project.costedit'});
route('GET','/api/project-reports',pmSummary,{perm:'project.view'});
route('POST','/api/projects/:id/document-versions/:versionId/conversions',pmConversion,{perm:'project.upload'});
route('GET','/api/projects/:id/conversions',pmConversionData,{perm:'project.document'});
for(const job of pmRows('conversion_jobs').filter(j=>j.status==='转换中')){job.status='排队中';pmPut('conversion_jobs',job);}setInterval(pmConvertTick,1000).unref();
route('POST','/api/projects/:id/budgets',pmBudget,{perm:'project.costedit'});
route('POST','/api/projects/:id/budgets/:budgetId/approve',pmBudgetApprove,{perm:'project.costapprove'});
route('POST','/api/projects/:id/worklogs',pmWorklog,{perm:'project.work'});
route('POST','/api/projects/:id/worklogs/:worklogId/approve',pmWorklogApprove,{perm:'project.costapprove'});
route('POST','/api/projects/:id/allocations',pmAllocation,{perm:'project.costedit'});
route('POST','/api/projects/:id/allocations/:allocationId/approve',pmAllocationApprove,{perm:'project.costapprove'});
route('POST','/api/projects/:id/cost-reversals',pmReverseCost,{perm:'project.costapprove'});
route('GET','/api/projects/:id/costs',pmCostData,{perm:'project.view'});
route('GET','/api/projects/:id/report',pmReport,{perm:'project.view'});
route('GET','/api/projects/:id/report.csv',pmExport,{perm:'project.export'});
route('POST','/api/projects/:id/uploads',pmUpload,{perm:'project.upload'});
route('POST','/api/projects/:id/uploads/:uploadId/chunks',pmUploadChunk,{perm:'project.upload'});
route('POST','/api/projects/:id/uploads/:uploadId/complete',pmUploadComplete,{perm:'project.upload'});
route('GET','/api/projects/:id/documents',pmDocuments,{perm:'project.document'});
route('POST','/api/projects/:id/documents',pmDocument,{perm:'project.upload'});
route('POST','/api/projects/:id/document-versions/:versionId/actions/:action',pmDocumentAction,{perm:'project.document'});
route('GET','/api/projects/:id/document-versions/:versionId/file',pmVersionFile,{perm:'project.document'});
route('GET','/api/projects/:id/document-versions/:versionId/impact',pmDocumentImpact,{perm:'project.document'});
pmMigrateProjects();pmUploadCleanup();setInterval(pmUploadCleanup,3600000).unref();
route('GET','/api/projects',ctx=>list('projects').filter(p=>pmCanSee(ctx,p)).map(p=>({...pmMaskProject(ctx,p),progress:pmProgress(p)})),{perm:'project.view'});
route('GET','/api/projects/:id',pmDetail,{perm:'project.view'});
route('POST','/api/projects/:id/actions/:action',pmProjectAction,{perm:'project.view'});
route('POST','/api/projects/:id/members',pmMember,{perm:'project.edit'});
route('POST','/api/projects/:id/tasks',pmTask,{perm:'project.task'});
route('POST','/api/projects/:id/dependencies',pmDependency,{perm:'project.task'});
route('POST','/api/projects/:id/tasks/:taskId/status',pmTaskAction,{perm:'project.view'});
route('POST','/api/projects/:id/links',pmLink,{perm:'project.edit'});
route('POST','/api/projects/:id/production-orders',ctx=>{const p=pmProject(ctx,ctx.params.id,true);productionGate(ctx,'production.create','bom','prod.view');ctx.body.projectId=p.id;return maskProduction(ctx,productionRequest(ctx,'project-create',()=>productionCreate(ctx,ctx.body)));},{perm:'project.view'});

route('POST', '/api/projects', ctx => enabledModules().includes('projects') ? pmSaveProject(ctx) : saveProject(ctx, null), { perm: ctx => enabledModules().includes('projects') ? 'project.create' : ctx.perms.has('inv.in') ? 'inv.in' : 'inv.out' });
route('PUT', '/api/projects/:id', ctx => get('projects', ctx.params.id)?.pmVersion || enabledModules().includes('projects') ? pmSaveProject(ctx, ctx.params.id) : saveProject(ctx, ctx.params.id), { perm: ctx => get('projects', ctx.params.id)?.pmVersion || enabledModules().includes('projects') ? 'project.edit' : ctx.perms.has('inv.in') ? 'inv.in' : 'inv.out' });
route('DELETE', '/api/projects/:id', ctx => get('projects', ctx.params.id)?.pmVersion ? pmDeleteProject(ctx) : deleteProject(ctx, ctx.params.id), { perm: ctx => get('projects', ctx.params.id)?.pmVersion ? 'project.edit' : ctx.perms.has('inv.in') ? 'inv.in' : 'inv.out' });

route('PUT', '/api/settings/print', ctx => {
  const kind = ctx.body.kind;
  if (!PRINT_KINDS[kind]) fail('单据类型不正确');
  const s = getMeta('settings', {}), all = { ...(s.printTpl || {}) };
  const lists = { ...(s.printTplList || {}) }, actives = { ...(s.printTplActive || {}) };
  const list = Array.isArray(lists[kind]) ? [...lists[kind]] : [];
  const id = str(ctx.body.id, 40), name = str(ctx.body.name, 30);
  const save = () => {
    lists[kind] = list; s.printTplList = lists; s.printTplActive = actives; s.printTpl = all;
    setMeta('settings', s);
    return { ...all, list, active: actives[kind] || '', defaultTpl: all[kind] || null };
  };
  if (ctx.body.del) {
    const i = list.findIndex(x => x.id === ctx.body.del);
    if (i >= 0) list.splice(i, 1);
    if (actives[kind] === ctx.body.del) { delete actives[kind]; delete all[kind]; }
    audit(ctx, '删除打印模板', PRINT_KINDS[kind]);
    return save();
  }
  const t = cleanTpl(ctx.body.tpl);
  if (t && t.preprint && !hasFeature('preprint')) fail('套打模板功能尚未激活，请先在「系统设置 → 常规设置 → 功能激活」中输入激活码', 403);
  if (ctx.body.create) {
    if (!name) fail('请填写模板名称');
    if (list.length >= 10) fail('每种单据最多 10 套模板');
    const nid = 'tp' + uid();
    list.push({ id: nid, name, tpl: t || null });
    actives[kind] = nid;
    if (t) all[kind] = t; else delete all[kind];
  } else if (id) {
    const e = list.find(x => x.id === id) || fail('模板不存在', 404);
    if (name) e.name = name;
    e.tpl = t;
    actives[kind] = id;
    if (t) all[kind] = t; else delete all[kind];
  } else {
    if (t) all[kind] = t; else delete all[kind];
    delete actives[kind];
  }
  audit(ctx, '修改打印模板', PRINT_KINDS[kind] + (name ? '：' + name : ''));
  return save();
}, { perm: 'tpl.edit' });

const ENTITY_PERM = { products: { POST: 'prod.edit', PUT: 'prod.edit', DELETE: 'prod.delete' }, customers: 'parties', suppliers: 'parties', employees: 'hr', deliveries: ctx => ctx.perms.has('ship.edit') ? 'ship.edit' : 'sales' };
for (const col of Object.keys(ENTITY)) {
  const perm = ctx => typeof ENTITY_PERM[col] === 'function' ? ENTITY_PERM[col](ctx) : typeof ENTITY_PERM[col] === 'string' ? ENTITY_PERM[col] : ENTITY_PERM[col][ctx.method];
  route('POST', `/api/${col}`, ctx => saveEntity(ctx, col, null), { perm });
  route('PUT', `/api/${col}/:id`, ctx => saveEntity(ctx, col, ctx.params.id), { perm });
  route('DELETE', `/api/${col}/:id`, ctx => { const r = deleteEntity(ctx, col, ctx.params.id); if (col === 'products') db.prepare('DELETE FROM images WHERE id = ?').run(ctx.params.id); return r; }, { perm });
}
function importParties(ctx) {
  const type = ctx.body.type === 'suppliers' ? 'suppliers' : 'customers';
  const rows = Array.isArray(ctx.body.rows) ? ctx.body.rows : fail('没有可导入的数据');
  if (!rows.length) fail('没有可导入的数据');
  if (rows.length > 5000) fail('一次最多导入 5000 行');
  const update = ctx.body.update === true;
  let created = 0, updated = 0, skipped = 0;
  const errors = [];
  return tx(() => {
    const existing = list(type);
    rows.forEach((raw, idx) => {
      const body = {};
      for (const [k, [t]] of Object.entries(ENTITY[type].fields)) {
        if (!(k in raw)) continue;
        let v = raw[k];
        if (t === 'n') { const n = Number(v); if (!Number.isFinite(n) || n < 0) v = 0; else v = round2(n); }
        else v = str(v, 500);
        if (v === '' || v == null) continue;
        body[k] = v;
      }
      const name = str(body.name, 200);
      if (!name) { skipped++; errors.push(`第 ${idx + 2} 行缺少名称`); return; }
      if (body.licenseExp && !isDate(body.licenseExp)) { skipped++; errors.push(`第 ${idx + 2} 行许可证有效期格式应为 YYYY-MM-DD`); return; }
      const hit = existing.find(x => x.name === name || (body.phone && x.phone === body.phone));
      if (hit) {
        if (update) {
          if (type === 'customers') {
            if (!canSeeCustomer(hit, ctx)) { skipped++; return; }
            if (!allParties(ctx)) { delete body.ownerId; delete body.ownerName; }
            else if (body.ownerId) { const u = S.userById.get(body.ownerId); if (u) body.ownerName = u.name; }
          }
          Object.assign(hit, body); put(type, hit); updated++;
        } else skipped++;
        return;
      }
      const own = type === 'customers' ? {
        creatorId: ctx.user.id, creator: ctx.user.name,
        ownerId: allParties(ctx) ? (body.ownerId || '') : ctx.user.id,
        ownerName: allParties(ctx) ? ((body.ownerId && S.userById.get(body.ownerId) ? S.userById.get(body.ownerId).name : '') || body.ownerName || '') : ctx.user.name
      } : {};
      const rec = { id: uid(), ...body, ...own, createdAt: today() };
      put(type, rec); existing.push(rec); created++;
    });
    audit(ctx, '批量导入' + (type === 'customers' ? '客户' : '供应商'), `新增 ${created}，更新 ${updated}，跳过 ${skipped}`);
    return { created, updated, skipped, errors: errors.slice(0, 20) };
  });
}
route('POST', '/api/import/parties', ctx => importParties(ctx), { perm: 'parties' });
route('GET', '/api/ecommerce/shops', ecShops, { perm: 'sales' });
route('POST', '/api/ecommerce/shops', ecSaveShop, { perm: 'sales' });
route('GET', '/api/ecommerce/sku-mappings', ecMappings, { perm: 'sales' });
route('PUT', '/api/ecommerce/sku-mappings', ecSaveMapping, { perm: 'sales' });
route('POST', '/api/ecommerce/imports/preview', ecPreview, { perm: 'sales' });
route('POST', '/api/ecommerce/imports/:id/commit', ecCommit, { perm: 'sales' });
route('GET', '/api/ecommerce/imports/:id', ecBatchView, { perm: 'sales' });
route('GET', '/api/ecommerce/orders', ecOrders, { perm: 'sales' });
const orderPerm = { perm: ctx => (ORD[ctx.params.kind] || ORD.purchase).perm };
function getOrder(ctx, kind, id) {
  const C = ORD[kind] || fail('接口不存在', 404);
  const o = get(C.col, id) || fail('单据不存在', 404);
  assertStoreAllowed(ctx, o.storeId || o.wh, C.title);
  if ((kind === 'sales' || kind === 'salesReturn') && !allParties(ctx) && !isOwnOrder(o, ctx) && !canSeeCustomer(get('customers', o.customerId), ctx)) fail('无权查看该单据', 403);
  return maskOrder(ctx, kind, o);
}
function orderConflictDetail(C, cur, b) {
  const changes = [];
  const lastAudit = cur?.no ? db.prepare('SELECT username, action, time FROM audit WHERE detail LIKE ? ORDER BY id DESC LIMIT 1').get(cur.no + '%') : null;
  if (lastAudit) changes.push(`${lastAudit.username} 执行了「${lastAudit.action}」`);
  changes.push(`当前状态「${cur.status}」`);
  changes.push(`当前 ${cur.items?.length || 0} 行明细、合计 ${orderTotal(cur).toFixed(2)}`);
  if (b && typeof b === 'object') {
    if (b.partyId && b.partyId !== cur[C.partyKey]) changes.push(`${C.partyLabel}已变更`);
    if (b.date && b.date !== cur.date) changes.push(`单据日期已变为 ${cur.date}`);
    if (b.remark != null && str(b.remark, 500) !== (cur.remark || '')) changes.push('备注已变更');
  }
  return {
    message: `订单已变化（${changes.join('；')}），请确认最新单据后再保存`,
    changes,
    lastAudit: lastAudit ? { user: lastAudit.username, action: lastAudit.action, time: lastAudit.time } : null,
  };
}
route('GET', '/api/orders/:kind', ctx => listOrders(ctx, ctx.params.kind), orderPerm);
route('GET', '/api/orders/purchase/arrival-tracker', ctx => purchaseArrivalTracker(ctx), { perm: ctx => ctx.perms.has('purchase') ? 'purchase' : 'inv.in' });
route('GET', '/api/orders/:kind/:id', ctx => getOrder(ctx, ctx.params.kind, ctx.params.id), orderPerm);
route('POST', '/api/orders/:kind', ctx => saveOrder(ctx, ctx.params.kind, null), orderPerm);
route('PUT', '/api/orders/:kind/:id', ctx => saveOrder(ctx, ctx.params.kind, ctx.params.id), orderPerm);
route('DELETE', '/api/orders/:kind/:id', ctx => deleteOrder(ctx, ctx.params.kind, ctx.params.id), orderPerm);
route('POST', '/api/orders/purchase/:id/images', ctx => {
  const m = /^data:image\/[a-z+]+;base64,([A-Za-z0-9+/=]+)$/.exec(String((ctx.body || {}).data || '')) || fail('图片格式不正确');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > IMG_MAX) fail('图片太大（最大 800 KB），请换一张或压缩后再传');
  const mime = imgMime(buf) || fail('只支持 JPG、PNG、WebP 图片');
  return tx(() => {
    const o = get('purchases', ctx.params.id) || fail('采购单不存在', 404);
    assertStoreAllowed(ctx, o.storeId || o.wh, '采购单');
    const imgs = o.imgs || [];
    if (imgs.length >= EXP_IMG_MAX) fail(`每张采购单最多上传 ${EXP_IMG_MAX} 张单据凭证`);
    const k = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    db.prepare('INSERT OR REPLACE INTO images (id, mime, data, updated_at) VALUES (?, ?, ?, ?)').run(`po_${o.id}_${k}`, mime, buf, new Date().toISOString());
    o.imgs = [...imgs, k];
    put('purchases', o, { keepVersion: true }); audit(ctx, '上传采购单据', o.no);
    return { key: k, imgs: o.imgs };
  });
}, { perm: 'purchase' });
route('DELETE', '/api/orders/purchase/:id/images/:k', ctx => tx(() => {
  const o = get('purchases', ctx.params.id) || fail('采购单不存在', 404);
  assertStoreAllowed(ctx, o.storeId || o.wh, '采购单');
  const k = str(ctx.params.k, 40);
  if (!(o.imgs || []).includes(k)) fail('附件不存在', 404);
  db.prepare('DELETE FROM images WHERE id = ?').run(`po_${o.id}_${k}`);
  o.imgs = (o.imgs || []).filter(x => x !== k);
  put('purchases', o, { keepVersion: true }); audit(ctx, '删除采购单据', o.no);
  return { imgs: o.imgs };
}), { perm: 'purchase' });
route('GET', '/api/orders/purchase/:id/images/:k', ctx => {
  const o = get('purchases', ctx.params.id) || fail('采购单不存在', 404);
  assertStoreAllowed(ctx, o.storeId || o.wh, '采购单');
  const k = str(ctx.params.k, 40);
  if (!(o.imgs || []).includes(k)) fail('附件不存在', 404);
  const row = db.prepare('SELECT mime, data FROM images WHERE id = ?').get(`po_${o.id}_${k}`) || fail('图片已丢失', 404);
  return { [RAW]: { type: row.mime, body: Buffer.from(row.data) } };
}, { perm: ctx => (ctx.perms.has('purchase') ? 'purchase' : ctx.perms.has('finance') ? 'finance' : 'parties') });
route('POST', '/api/orders/sales/:id/images', ctx => {
  const m = /^data:image\/[a-z+]+;base64,([A-Za-z0-9+/=]+)$/.exec(String((ctx.body || {}).data || '')) || fail('图片格式不正确');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > IMG_MAX) fail('图片太大（最大 800 KB），请换一张或压缩后再传');
  const mime = imgMime(buf) || fail('只支持 JPG、PNG、WebP 图片');
  return tx(() => {
    const o = get('sales', ctx.params.id) || fail('销售单不存在', 404);
    assertStoreAllowed(ctx, o.storeId || o.wh, '销售单');
    if (!allParties(ctx) && o.creatorId !== ctx.user.id && !canSeeCustomer(get('customers', o.customerId), ctx)) fail('只能操作自己负责的销售单', 403);
    const imgs = o.imgs || [];
    if (imgs.length >= EXP_IMG_MAX) fail(`每张销售单最多上传 ${EXP_IMG_MAX} 张附件凭证`);
    const k = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    db.prepare('INSERT OR REPLACE INTO images (id, mime, data, updated_at) VALUES (?, ?, ?, ?)').run(`so_${o.id}_${k}`, mime, buf, new Date().toISOString());
    o.imgs = [...imgs, k];
    put('sales', o, { keepVersion: true }); audit(ctx, '上传销售单凭证', o.no);
    return { key: k, imgs: o.imgs };
  });
}, { perm: 'sales' });
route('DELETE', '/api/orders/sales/:id/images/:k', ctx => tx(() => {
  const o = get('sales', ctx.params.id) || fail('销售单不存在', 404);
  assertStoreAllowed(ctx, o.storeId || o.wh, '销售单');
  if (!allParties(ctx) && o.creatorId !== ctx.user.id && !canSeeCustomer(get('customers', o.customerId), ctx)) fail('只能操作自己负责的销售单', 403);
  const k = str(ctx.params.k, 40);
  if (!(o.imgs || []).includes(k)) fail('附件不存在', 404);
  db.prepare('DELETE FROM images WHERE id = ?').run(`so_${o.id}_${k}`);
  o.imgs = (o.imgs || []).filter(x => x !== k);
  put('sales', o, { keepVersion: true }); audit(ctx, '删除销售单凭证', o.no);
  return { imgs: o.imgs };
}), { perm: 'sales' });
route('GET', '/api/orders/sales/:id/images/:k', ctx => {
  const o = get('sales', ctx.params.id) || fail('销售单不存在', 404);
  assertStoreAllowed(ctx, o.storeId || o.wh, '销售单');
  if (!allParties(ctx) && o.creatorId !== ctx.user.id && !canSeeCustomer(get('customers', o.customerId), ctx)) fail('无权查看该销售单凭证', 403);
  const k = str(ctx.params.k, 40);
  if (!(o.imgs || []).includes(k)) fail('附件不存在', 404);
  const row = db.prepare('SELECT mime, data FROM images WHERE id = ?').get(`so_${o.id}_${k}`) || fail('图片已丢失', 404);
  return { [RAW]: { type: row.mime, body: Buffer.from(row.data) } };
}, { perm: ctx => (ctx.perms.has('sales') ? 'sales' : ctx.perms.has('finance') ? 'finance' : 'parties') });
route('PUT', '/api/orders/sales/:id/signature', ctx => tx(() => {
  const o = get('sales', ctx.params.id) || fail('销售单不存在', 404);
  assertStoreAllowed(ctx, o.storeId || o.wh, '销售单');
  if (!allParties(ctx) && o.creatorId !== ctx.user.id && !canSeeCustomer(get('customers', o.customerId), ctx)) fail('只能操作自己负责的销售单', 403);
  if (o.status === '已作废') fail('已作废销售单不能签字');
  const sigArr = ctx.body && ctx.body.signature ? cleanPhotos([ctx.body.signature]) : [];
  if (!sigArr.length) fail('请先手写签字');
  o.signature = sigArr[0]; o.signedAt = new Date().toISOString(); o.signedBy = ctx.user.name;
  put('sales', o, { keepVersion: true }); audit(ctx, '销售单手写签字', o.no);
  return maskOrder(ctx,'sales',o);
}), { perm: 'sales' });
route('POST', '/api/orders/sales/import', ctx => tx(() => {
  const rows = Array.isArray((ctx.body || {}).rows) ? ctx.body.rows : [];
  if (!rows.length) fail('没有可导入的订单行');
  if (rows.length > 500) fail('单次最多导入 500 行');
  const impStore = activeWh((ctx.body || {}).storeId || (ctx.body || {}).wh || defaultStoreFor(ctx) || DEFAULT_WH);
  assertStoreAllowed(ctx, impStore, '销售单');
  const prods = list('products'), custs = list('customers');
  const priorOrders=new Set(list('sales').filter(o=>o.status!=='已作废'&&o.importOrderNo).map(o=>o.importOrderNo));
  const bySku = new Map(), byBarcode = new Map(), byName = new Map();
  prods.forEach(p => {
    if (p.sku) bySku.set(String(p.sku).trim().toLowerCase(), p);
    if (p.barcode) byBarcode.set(String(p.barcode).trim(), p);
    if(p.name){const key=String(p.name).trim().toLowerCase();byName.set(key,byName.has(key)?null:p);}
  });
  const byCustName = new Map(custs.map(c => [String(c.name || '').trim().toLowerCase(), c]));
  const groups = new Map();
  rows.forEach((r, idx) => {
    const rowNo = idx + 1;
    const code = str(r.code || r.sku || r.barcode, 80);
    const nameKey=str(r.productName,120).toLowerCase();
    if(!code&&byName.get(nameKey)===null)fail('第 '+rowNo+' 行商品重名，请指定编号');
    const p=code?(bySku.get(code.toLowerCase())||byBarcode.get(code)):byName.get(nameKey);
    if(r.price!=null&&r.price!==''&&(!String(r.price).trim()||!Number.isFinite(Number(r.price))||Number(r.price)<0))fail('第 '+rowNo+' 行价格无效');
    if(r.date&&!isDate(r.date))fail('第 '+rowNo+' 行日期无效');
    if(priorOrders.has(str(r.orderNo,60)))fail('第 '+rowNo+' 行来源单号已导入',409);
    if (!p) fail(`第 ${rowNo} 行：未找到商品「${code || r.productName || ''}」（请填货品编号或 69 条码）`);
    if(p.archived)fail(`第 ${rowNo} 行商品已停用`);
    const qty = unitQty(p,{qty:Number(r.qty)}).qty;
    if (!(qty > 0)) fail(`第 ${rowNo} 行：数量必须大于 0`);
    const rawAddr = str(r.address, 260);
    const parsed = rawAddr ? parseAddr(rawAddr) : {};
    const receiverName = str(r.receiver, 40) || parsed.name || '';
    const receiverPhone = str(r.phone, 40) || parsed.phone || '';
    const fullAddr = [parsed.province, parsed.city, parsed.district, parsed.detail].filter(Boolean).join('') || rawAddr;
    const custName = str(r.customer, 80) || receiverName || '散客';
    let cust = byCustName.get(custName.toLowerCase());
    if (!cust) {
      cust = { id: uid(), name: custName, contact: receiverName, phone: receiverPhone, address: fullAddr, remark: '批量导入自动创建', ownerId: ctx.user.id, ownerName: ctx.user.name, createdAt: new Date().toISOString() };
      put('customers', cust); byCustName.set(custName.toLowerCase(), cust);
    }
    if(!canSeeCustomer(cust,ctx))fail('只能为自己负责的客户导入订单',403);
    const price = r.price !== '' && r.price != null && Number.isFinite(Number(r.price))
      ? round4(Math.max(0, Number(r.price)))
      : round4(Number((cust.prices && cust.prices[p.id] != null ? cust.prices[p.id] : p.price) || 0));
    const groupKey = str(r.orderNo, 60) || `${cust.id}|${receiverName}|${fullAddr}`;
    if (!groups.has(groupKey)) groups.set(groupKey, { cust, importOrderNo:str(r.orderNo,60), date: isDate(r.date) ? r.date : today(), receiver: (receiverName || receiverPhone) ? { name: receiverName, phone: receiverPhone } : null, address: fullAddr, remark: str(r.remark, 300), items: [] });
    const existing=groups.get(groupKey);
    if(existing.cust.id!==cust.id || existing.address!==fullAddr || (existing.receiver?.name||'')!==receiverName || (existing.receiver?.phone||'')!==receiverPhone || existing.date!==(isDate(r.date)?r.date:today()))fail(`第 ${rowNo} 行与相同单号的客户、地址、收货人或日期不一致`);
    groups.get(groupKey).items.push({ productId: p.id, unit: p.unit || '个', rate: 1, uqty: qty, qty, price, lineDiscount: 0 });
  });
  const created = [];
  for (const g of groups.values()) {
    const so = {
      id: uid(), importOrderNo:g.importOrderNo, no: nextNo(ORD.sales), customerId: g.cust.id, date: g.date,
      remark: g.remark, handler: ctx.user.name, address: g.address,
      ...(g.receiver ? { receiver: g.receiver } : {}),
      discount: 0, items: g.items, status: needOrderApprove('sales')?'待审核':'待发货', received: 0, wh: impStore, storeId: impStore,
      creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString()
    };
    Object.assign(so,uxOrderTerms(ctx,'sales',so,null));
    put('sales', so); created.push(so);
  }
  audit(ctx, '批量导入销售单', `共 ${created.length} 单（${rows.length} 行）`);
  return { count: created.length, orders: created.map(o => ({ id: o.id, no: o.no })) };
}), { perm: 'sales' });
route('POST', '/api/inventory/assemble', ctx => tx(() => {
  if (!ctx.perms.has('inv.in') || !ctx.perms.has('inv.out')) fail('组装拆卸需要同时具备入库和出库权限', 403);
  if (needApprove('in') || needApprove('out')) fail('已开启出入库审核，请通过出入库单提交审核', 409);
  const b = ctx.body || {}, mode = b.mode === 'disassemble' ? 'disassemble' : 'assemble';
  const target = get('products', str(b.targetProductId, 64)) || fail('目标成品商品不存在');
  if (target.serial) fail('组装拆卸暂不支持序列号商品');
  const qty = unitQty(target, {qty:b.targetQty}).qty, wh = pickWh(b.wh), date = b.date || today();
  assertStoreAllowed(ctx, wh, '组装拆卸');
  if (!isDate(date) || date > today()) fail('单据日期不正确');
  if (date !== today() && !ctx.perms.has('inv.backdate')) fail('没有补录权限', 403);
  const grouped = new Map();
  for (const row of Array.isArray(b.components) ? b.components : []) {
    const p = get('products', str(row.productId, 64)) || fail('原料/子件商品不存在');
    if (p.id === target.id || p.serial) fail('原料不能与成品相同，且暂不支持序列号商品');
    const q = unitQty(p, {qty:row.qty}).qty;
    const hint = row.price === '' || row.price == null ? (p.cost || 0) : Number(row.price);
    if (!Number.isFinite(hint) || hint < 0) fail('成本权重必须为非负数');
    const old = grouped.get(p.id) || {productId:p.id,qty:0,weight:0};
    old.qty = round4(old.qty + q); old.weight += q * hint; grouped.set(p.id, old);
  }
  const components = [...grouped.values()];
  if (!components.length) fail('请至少添加一个原料/子件');
  const outgoing = mode === 'assemble' ? components.map(i=>({productId:i.productId,qty:i.qty})) : [{productId:target.id,qty}];
  const lack = lackOf(outgoing, wh); if (lack.length) fail(lackText(lack, wh));
  const group = uid(), base = {wh,date,time:hhmm(),party:target.name,handler:ctx.user.name,remark:str(b.remark,300),status:'正常',creator:ctx.user.name,creatorId:ctx.user.id,createdAt:new Date().toISOString(),printCount:0,bomGroup:group,bomMode:mode,bomProduct:target.id};
  const outDoc = {...base,id:uid(),no:nextNo(DOC.out),dir:'out',type:mode === 'assemble' ? '组装出库' : '拆卸出库',items:outgoing};
  postStockDoc(ctx,outDoc); put('stockDocs',outDoc);
  const totalCents = productionCents(outDoc.items.map(i=>[i.qty,i.price]));
  const weights = components.map(i=>i.weight), shares = pmSplit(totalCents,(weights.some(Boolean)?weights:components.map(i=>i.qty)).map(n=>pmQty(n)));
  const incoming = mode === 'assemble' ? [{productId:target.id,qty,price:totalCents/100/qty}] : components.map((i,k)=>({productId:i.productId,qty:i.qty,price:shares[k]/100/i.qty}));
  const inDoc = {...base,id:uid(),no:nextNo(DOC.in),dir:'in',type:mode === 'assemble' ? '组装入库' : '拆卸入库',items:incoming};
  postStockDoc(ctx,inDoc); put('stockDocs',inDoc);
  audit(ctx,'库存组装拆卸',outDoc.no+' / '+inDoc.no);
  return {mode,outDocNo:outDoc.no,inDocNo:inDoc.no,...(seesCost(ctx.perms)?{unitCost:totalCents/100/qty,totalCost:totalCents/100}:{})};
}));
route('POST', '/api/shipments/import', ctx => {
  const rows = Array.isArray((ctx.body || {}).rows) ? ctx.body.rows : [];
  if (!rows.length) fail('没有可导入的物流记录');
  if (rows.length > 500) fail('单次最多导入 500 条运单');
  const carriers = list('carriers').filter(c => c.enabled !== false), custs = list('customers');
  const defaultCarrier = carriers[0] || null;
  const byCarrier = new Map(carriers.map(c => [String(c.name || '').trim().toLowerCase(), c]));
  const byCust = new Map(custs.map(c => [String(c.name || '').trim().toLowerCase(), c]));
  const created = [];
  rows.forEach((r, idx) => {
    const tracking = str(r.tracking || r.no, 64);
    if (!tracking) fail(`第 ${idx + 1} 行：缺少快递单号`);
    const carrier = (r.carrier && byCarrier.get(str(r.carrier, 60).toLowerCase())) || defaultCarrier;
    if (!carrier) fail('请先在物流运费中至少添加一家启用的快递公司');
    const addr = str(r.address, 260);
    const parsed = addr ? parseAddr(addr) : {};
    const cust = r.customer ? byCust.get(str(r.customer, 80).toLowerCase()) : null;
    const w = Number(r.weight) > 0 ? Number(r.weight) : 1;
    const res = createShipments(ctx, {
      carrierId: carrier.id,
      packages: [{ trackNo: tracking, weight: w }],
      date: isDate(r.date) ? r.date : today(),
      address: addr,
      province: str(r.province, 20) || parsed.province || '',
      customerId: cust ? cust.id : '',
      party: cust ? cust.name : (str(r.customer, 80) || str(r.receiver, 40) || parsed.name || ''),
      mobile: str(r.phone, 40) || parsed.phone || '',
      note: [str(r.receiver, 40) || parsed.name, str(r.phone, 40) || parsed.phone, str(r.note, 200)].filter(Boolean).join(' ')
    });
    created.push(res);
  });
  audit(ctx, '批量导入运单', `共 ${created.length} 条`);
  return { count: created.length };
}, { perm: 'ship.edit' });
route('GET', '/api/shipments/orphan-labels', () => list('shipLabels').filter(l => l.orphan || String(l.id).startsWith('orphan_')).map(({ html, ...r }) => ({ ...r, hasHtml: !!html })), { perm: 'ship.edit' });
route('GET', '/api/shipments/orphan-labels/:id/label', ctx => {
  const l = get('shipLabels', ctx.params.id) || fail('暂存面单不存在', 404);
  if (!l.html) fail('该暂存面单没有打印模板', 404);
  return { [RAW]: { type: 'text/html; charset=utf-8', body: Buffer.from(l.html, 'utf8') } };
}, { perm: 'ship.edit' });
route('POST', '/api/shipments/orphan-labels/:id/register', ctx => {
  const l = get('shipLabels', ctx.params.id) || fail('暂存面单不存在', 404);
  if (!l.payload) fail('缺少补登记所需的运单信息');
  const out = createShipments(ctx, { ...l.payload, ...(ctx.body || {}), packages: [{ trackNo: l.trackNo, weight: (ctx.body && ctx.body.weight) || (l.payload.packages && l.payload.packages[0] && l.payload.packages[0].weight) || '' }] }, { eorder: { orderCode: l.orderCode, at: l.at } });
  tx(() => {
    put('shipLabels', { id: out[0].id, html: l.html || '', at: l.at || new Date().toISOString() });
    del('shipLabels', l.id);
    audit(ctx, '补登记暂存面单', l.trackNo);
  });
  return out[0];
}, { perm: 'ship.edit' });
route('DELETE', '/api/shipments/orphan-labels/:id', ctx => tx(() => {
  const l = get('shipLabels', ctx.params.id) || fail('暂存面单不存在', 404);
  del('shipLabels', l.id); audit(ctx, '清理暂存面单', l.trackNo || l.id);
  return { ok: true };
}), { perm: 'ship.edit' });
const orderActionPerm = { perm: ctx => {
  if (ctx.params.kind === 'sales' && ['approve', 'reject'].includes(ctx.params.action)) {
    return ctx.perms.has('sales.approve') ? 'sales.approve' : ctx.perms.has('inv.approve') ? 'inv.approve' : 'sales';
  }
  if (ctx.params.kind === 'purchase' && ['approve', 'unapprove', 'reject', 'addsigner', 'transfer'].includes(ctx.params.action)) {
    const o = get('purchases', ctx.params.id);
    const step = o && o.approval && Array.isArray(o.approval.steps) ? o.approval.steps[o.approval.current] : null;
    if (step && ctx.user && (step.approvers || []).includes(ctx.user.username)) return null;
    if (['approve', 'unapprove', 'reject'].includes(ctx.params.action)) return 'purchase.approve';
  }
  return (ORD[ctx.params.kind] || ORD.purchase).perm;
} };
route('POST','/api/orders/sales/:id/dispatch',ctx=>tx(()=>registerSalesDispatch(ctx,ctx.params.id,str(ctx.body.stockDocId,80),ctx.body.trackNo)),{perm:ctx=>ctx.perms.has('inv.out')?'inv.out':'sales'});
function purchaseArrivalSummary(po) {
  const items = Array.isArray(po?.items) ? po.items : [];
  const totalKinds = items.length;
  let arrivedKinds = 0, closedKinds = 0, partialKinds = 0, totalQty = 0, arrivedQty = 0, pendingQty = 0;
  const remainingLines = [];
  for (let idx = 0; idx < items.length; idx++) {
    const it = items[idx];
    const p = get('products', it.productId);
    const req = round4(+it.qty || 0);
    const done = round4(it.fulfilledQty ?? (po.status === '已入库' && !it.lineClosed && !po.earlyClosed ? req : 0));
    const pend = round4(+it.pendingQty || 0);
    const isLineClosed = !!(it.lineClosed || po.earlyClosed);
    const rem = isLineClosed ? 0 : round4(Math.max(0, req - done - pend));
    totalQty = round4(totalQty + req);
    arrivedQty = round4(arrivedQty + Math.min(req, done));
    pendingQty = round4(pendingQty + pend);
    if (req > 0 && done >= req - 1e-6) arrivedKinds++;
    else if (isLineClosed) closedKinds++;
    else if (done > 1e-6) partialKinds++;
    if (rem > 1e-6) {
      remainingLines.push({
        lineIndex: idx, lineId: it.lineId || String(idx), productId: it.productId,
        unit: p?.unit || it.unit || '', packageUnit: it.unit || p?.unit || '', rate: +it.rate || 1,
        orderedQty: req, arrivedQty: done, pendingQty: pend, remainingQty: rem,
        diffReason: it.lastDiffReason || '',
      });
    }
  }
  const kindArrivalPct = totalKinds > 0 ? Math.min(100, Math.round(arrivedKinds / totalKinds * 100)) : 0;
  const qtyArrivalPct = totalQty > 0 ? Math.min(100, Math.round(arrivedQty / totalQty * 100)) : 0;
  const allArrived = totalKinds > 0 && arrivedKinds >= totalKinds && pendingQty <= 1e-6;
  const allClosedOrArrived = totalKinds > 0 && (arrivedKinds + closedKinds) >= totalKinds && pendingQty <= 1e-6;
  const isDone = (po.status === '已入库' && pendingQty <= 1e-6) || allClosedOrArrived;
  const overdue = !isDone && !['已作废', '已驳回'].includes(po.status) && !!po.expectedDate && po.expectedDate < today();
  const arrivalStatus = allArrived ? 'arrived' : allClosedOrArrived ? 'closed' : overdue ? 'overdue' : (arrivedKinds > 0 || partialKinds > 0 || arrivedQty > 0) ? 'partial' : 'pending';
  return { totalKinds, arrivedKinds, closedKinds, partialKinds, kindArrivalPct, totalQty, arrivedQty, pendingQty, qtyArrivalPct, overdue, arrivalStatus, remainingLines };
}
function receivePurchaseOrder(ctx, poId) {
  const work = () => {
    const po = get('purchases', poId) || fail('采购订单不存在', 404);
    assertStoreAllowed(ctx, po.storeId || po.wh, '采购订单');
    pmBusinessAccess(ctx, po);
    if (['已作废', '已驳回', '已入库'].includes(po.status) || po.earlyClosed) fail('该采购单当前状态不能核销到货', 409);
    if (needOrderApprove('purchase') && po.status === '待审核') fail('采购单尚未审核通过，不能核销入库', 409);
    const b = ctx.body || {};
    if (po.demandWh && b.wh && str(b.wh, 80) !== po.demandWh) fail('请入库到申请指定的需求仓库', 409);
    const wh = str(b.wh, 80) || po.demandWh || po.wh || po.storeId || DEFAULT_WH;
    if (!get('warehouses', wh)) fail('入库仓库不存在', 404);
    assertStoreAllowed(ctx, wh, '入库仓库');
    const rawItems = Array.isArray(b.items) ? b.items : [];
    if (!rawItems.length) fail('请至少勾选一项到货商品或差异行');
    const ALLOWED_DIFF = new Set(['', '短装待补发', '破损拒收', '差额结案', '超收', '其他']);
    const docItems = [];
    const diffRecords = [];
    const seenLineIdx = new Set();
    const nowIso = new Date().toISOString();
    const docDate = isDate(b.date) ? b.date : today();
    for (const row of rawItems) {
      const idx = row.lineId != null
        ? (po.items || []).findIndex(x => x.lineId === row.lineId)
        : (Number.isInteger(row.lineIndex) ? row.lineIndex : (po.items || []).findIndex(x => x.productId === row.productId));
      if (idx < 0 || !po.items[idx]) fail('到货核销行不存在于该采购单');
      if (seenLineIdx.has(idx)) fail(`同一采购行不能重复核销（第 ${idx + 1} 行）`);
      seenLineIdx.add(idx);
      const line = po.items[idx];
      const p = get('products', line.productId) || fail('商品不存在', 404);
      const qty = round4(Number(row.qty ?? 0));
      if (!Number.isFinite(qty) || qty < 0) fail(`商品「${p.name}」到货数量不能为负数`);
      const diffReason = str(row.diffReason, 40);
      if (!ALLOWED_DIFF.has(diffReason)) fail(`不支持的差异原因：${diffReason}`);
      const closeLine = !!row.closeLine || diffReason === '差额结案';
      if (qty === 0 && !diffReason && !closeLine) continue;
      if ((line.lineClosed || line.pendingCloseDocId) && qty > 0) fail(`第 ${idx + 1} 行「${p.name}」已差额结案或有待审核结案单，不能再次核销入库`, 409);
      if (closeLine) {
        if (!ctx.perms.has('inv.in')) fail('差额结案需要「库存入库（inv.in）」权限', 403);
        const alreadyDone = round4(+line.fulfilledQty || 0);
        if (alreadyDone <= 1e-6 && qty <= 1e-6) fail(`商品「${p.name}」尚未有任何实际到货，不能零实收差额结案；请作废采购单或修改采购数量`, 409);
      }
      if (qty > 0) {
        if (!ctx.perms.has('inv.in')) fail('核销入库需要「库存入库（inv.in）」权限', 403);
        const lineBin = str(row.bin, 80);
        const serials = Array.isArray(row.serials)
          ? row.serials.map(s => str(s, 80)).filter(Boolean)
          : (typeof row.serials === 'string' && row.serials.trim() ? row.serials.split(/[;；,\r\n]+/).map(s => str(s, 80)).filter(Boolean) : []);
        // Do NOT pass raw line.price or duplicate freight; let saveStockDoc/buildStockItems compute exact effective PO unit cost (discounts/tax/landedCost)
        docItems.push({
          sourceLine: idx,
          sourceLineId: line.lineId,
          productId: line.productId,
          unit: p.unit,
          qty,
          ...(lineBin ? { bin: lineBin } : {}),
          ...(serials.length ? { serials } : {}),
          ...(row.batchNo ? { batchNo: str(row.batchNo, 60), prodDate: str(row.prodDate, 20), expDate: str(row.expDate, 20) } : {}),
          note: str(row.note, 200) || (diffReason ? `差异：${diffReason}` : ''),
        });
      }
      if (diffReason || closeLine) {
        const entry = { at: nowIso, by: ctx.user.name, qty, reason: diffReason || '差额结案', closeLine, note: str(row.note, 200) };
        diffRecords.push({ lineIdx: idx, lineId: line.lineId, productId: line.productId, ...entry });
      }
    }
    if (!docItems.length && !diffRecords.length) fail('请填写实收数量或差异原因');
    let doc = null;
    if (docItems.length) {
      const sup = get('suppliers', po.supplierId) || get('customers', po.supplierId);
      doc = saveStockDoc({
        ...ctx,
        body: {
          dir: 'in',
          type: '采购入库',
          date: docDate,
          wh,
          party: sup ? sup.name : '',
          srcOrderKind: 'purchase',
          srcOrderId: po.id,
          remark: str(b.remark, 400) || `采购计划到货核销自动入库（${po.no}）`,
          items: docItems,
          syncBin: b.syncBin !== false,
        },
      }, true);
    }
    const freshPo = get('purchases', po.id);
    if (freshPo && diffRecords.length) {
      const docPending = !!(doc && doc.status === '待审核');
      if (!docPending && diffRecords.some(dr => dr.closeLine)) {
        const doneNow = orderFulfilledByLine(freshPo, 'purchase', false);
        const projected = {
          ...freshPo,
          items: freshPo.items.map((ln, k) => {
            const closing = diffRecords.some(dr => dr.lineIdx === k && dr.closeLine);
            return { ...ln, fulfilledQty: doneNow[k]?.qty || 0, ...(closing ? { lineClosed: true } : {}) };
          }),
        };
        const settledTotal = orderTotal(projected);
        if ((freshPo.paid || 0) > settledTotal + 0.001) {
          fail(`采购单已付款 ${freshPo.paid} 元超过差额结案后的应付金额 ${settledTotal} 元，请先处理退款/冲抵后再结案`, 409);
        }
      }
      for (const dr of diffRecords) {
        const ln = freshPo.items[dr.lineIdx];
        if (!ln) continue;
        ln.diffLog = [...(ln.diffLog || []), { at: dr.at, by: dr.by, qty: dr.qty, reason: dr.reason, closeLine: dr.closeLine, note: dr.note }].slice(-20);
        ln.lastDiffReason = dr.reason;
        if (dr.closeLine) {
          if (docPending && doc) {
            ln.pendingCloseDocId = doc.id;
          } else {
            ln.lineClosed = true;
            if (doc) ln.lineClosedDocId = doc.id;
          }
        }
      }
      put('purchases', freshPo, { keepVersion: true });
    }
    if (freshPo) syncOrderFulfillment(freshPo, 'purchase');
    const finalPo = get('purchases', po.id);
    const arrival = purchaseArrivalSummary(finalPo);
    audit(ctx, '采购到货核销', `${finalPo.no} · 种类 ${arrival.arrivedKinds}/${arrival.totalKinds} (${arrival.kindArrivalPct}%) · 数量 ${arrival.qtyArrivalPct}%${doc ? ' · 入库单 ' + doc.no : ''}`);
    return { order: maskOrder(ctx, 'purchase', finalPo), doc: doc ? maskStockDoc(ctx, doc) : null, arrival };
  };
  return ctx.body?.idempotencyKey && gap ? gap.request(ctx, `po-receive:${poId}`, work) : tx(work);
}
function purchaseArrivalTracker(ctx) {
  const scope = userStoreScope(ctx);
  const rows = list('purchases')
    .filter(po => !['已作废', '已驳回'].includes(po.status) && (!scope || scope.has(po.storeId || po.wh)) && pmBusinessVisible(ctx, po))
    .map(po => {
      const sup = get('suppliers', po.supplierId) || get('customers', po.supplierId) || {};
      const arrival = purchaseArrivalSummary(po);
      return {
        id: po.id, no: po.no, date: po.date, expectedDate: po.expectedDate || '',
        status: po.status, supplierId: po.supplierId, supplierName: sup.name || '-',
        wh: po.demandWh || po.wh || po.storeId || DEFAULT_WH,
        ...arrival,
      };
    });
  return {
    counts: {
      all: rows.length,
      pending: rows.filter(r => r.arrivalStatus === 'pending').length,
      partial: rows.filter(r => r.arrivalStatus === 'partial').length,
      arrived: rows.filter(r => r.arrivalStatus === 'arrived').length,
      closed: rows.filter(r => r.arrivalStatus === 'closed').length,
      overdue: rows.filter(r => r.arrivalStatus === 'overdue').length,
    },
    rows,
  };
}
route('POST','/api/orders/sales/:id/direct-purchase',ctx=>salesDirectPurchase(ctx,ctx.params.id),{perm:'purchase'});
route('POST','/api/orders/purchase/:id/receive',ctx=>receivePurchaseOrder(ctx,ctx.params.id),{perm:ctx=>ctx.perms.has('inv.in')?'inv.in':'purchase'});
route('GET','/api/orders/:kind/:id/links',ctx=>getOrderLinks(ctx,ctx.params.kind,ctx.params.id),{perm:ctx=>ctx.params.kind==='purchase'?'purchase':(ctx.perms.has('sales')?'sales':'inv.out')});
route('POST', '/api/orders/:kind/:id/:action', ctx => orderAction(ctx, ctx.params.kind, ctx.params.id, ctx.params.action), orderActionPerm);
route('PUT', '/api/orders/:kind/:id/pays/:fid', ctx => editPay(ctx, ctx.params.kind, ctx.params.id, ctx.params.fid, false), orderPerm);
route('DELETE', '/api/orders/:kind/:id/pays/:fid', ctx => editPay(ctx, ctx.params.kind, ctx.params.id, ctx.params.fid, true), orderPerm);
route('POST', '/api/party-payments', ctx => partyPaymentCreate(ctx), { perm: 'finance' });
  route('POST', '/api/party-payments/batch', ctx => partyPaymentBatch(ctx), { perm: 'finance' });
route('POST', '/api/party-payments/:id/apply', ctx => partyPaymentApply(ctx, ctx.params.id), { perm: 'finance' });
route('DELETE', '/api/party-payments/:id', ctx => partyPaymentDelete(ctx, ctx.params.id), { perm: 'finance' });
const pricePerm = { perm: ctx => (PRICE_COL[ctx.params.col] || PRICE_COL.suppliers).perm };
route('PUT', '/api/prices/:col/:id', ctx => savePrices(ctx, ctx.params.col, ctx.params.id), pricePerm);
route('POST', '/api/prices/:col/import', ctx => importPrices(ctx, ctx.params.col), pricePerm);
route('POST', '/api/stock/:id', ctx => adjustStock(ctx, ctx.params.id), { perm: ctx => ({ in: 'inv.in', out: 'inv.out' })[ctx.body.mode] || 'inv.checkpost' });
route('POST', '/api/checkdocs', ctx => createCheck(ctx), { perm: 'inv.check' });
route('PUT', '/api/checkdocs/:id', ctx => saveCheck(ctx, ctx.params.id), { perm: 'inv.check' });
route('POST', '/api/checkdocs/:id/post', ctx => postCheck(ctx, ctx.params.id), { perm: 'inv.checkpost' });
route('POST', '/api/checkdocs/:id/void', ctx => voidCheck(ctx, ctx.params.id), { perm: 'inv.check' });
route('POST', '/api/products/import', ctx => importProducts(ctx), { perm: 'prod.edit' });
route('PUT', '/api/products/:id/cost', ctx => tx(() => {
  const p = get('products', ctx.params.id) || fail('商品不存在', 404);
  const cost = round4(Number(ctx.body.cost));
  if (!Number.isFinite(cost) || cost < 0) fail('成本价必须是非负数字');
  const reason = str(ctx.body.reason, 200);
  if (!reason) fail('请填写成本修正原因');
  const old = p.cost || 0;
  p.cost = cost; p.costAdjustedAt = new Date().toISOString(); p.costAdjustedBy = ctx.user.name;
  if (fifoOn()) rebuildCostLayers(p);
  put('products', p);
  audit(ctx, '修正商品成本', `${p.name}：${old} → ${cost}；${reason}`);
  return p;
}), { admin: true });
route('GET', '/api/products/:id/image-source', ctx => {
  const p=get('products',ctx.params.id);
  const b=p?.imgSourceBatch&&db.prepare('SELECT result FROM ec_import_batches WHERE id=?').get(p.imgSourceBatch);
  const item=b?.result&&JSON.parse(b.result).images?.find(x=>x.productId===p.id);
  return {url:item?.url||''};
}, { perm:'prod.edit' });
route('GET', '/api/products/:id/image', ctx => getProductImage(ctx, ctx.params.id));
route('PUT', '/api/products/:id/image', ctx => saveProductImage(ctx, ctx.params.id), { perm: 'prod.edit' });
route('DELETE', '/api/products/:id/image', ctx => deleteProductImage(ctx, ctx.params.id), { perm: 'prod.edit' });
route('PUT', '/api/products/:id/bom', ctx => saveBom(ctx, ctx.params.id), { perm: 'bom' });
route('GET', '/api/production-orders', ctx => {
  productionGate(ctx);
  return list(PRODUCTION.col).filter(o => productionOwn(ctx, o)).map(o => maskProduction(ctx, o));
}, { perm: 'production.view' });
route('GET', '/api/production-orders/:id', ctx => {
  productionGate(ctx); return maskProduction(ctx, productionGet(ctx, ctx.params.id));
}, { perm: 'production.view' });
route('POST', '/api/production-orders', ctx => {
  productionGate(ctx, 'production.create', 'bom', 'prod.view');
  return maskProduction(ctx, productionRequest(ctx, 'create', () => productionCreate(ctx, ctx.body)));
}, { perm: 'production.create' });
route('POST', '/api/production-orders/batch', ctx => {
  productionGate(ctx, 'production.create', 'bom', 'prod.view');
  const rows = ctx.body.orders;
  if (!Array.isArray(rows) || !rows.length || rows.length > 100) fail('批量创建需提供 1～100 张订单');
  return productionRequest(ctx, 'batch', () => rows.map(b => productionCreate(ctx, b))).map(o => maskProduction(ctx, o));
}, { perm: 'production.create' });
route('POST', '/api/production-orders/:id/:action', ctx => productionAction(ctx, ctx.params.id, ctx.params.action), { perm: 'production.view' });
route('DELETE', '/api/production-orders/:id', ctx => tx(() => {
  const o = get('productionOrders', ctx.params.id) || fail('生产订单不存在', 404);
  if (ctx.user.role !== 'admin' && !ctx.perms.has('production.create')) fail('删除生产订单需要创建生产订单或管理员权限', 403);
  assertStoreAllowed(ctx, o.issueWh, '生产订单');
  assertStoreAllowed(ctx, o.receiptWh, '生产订单');
  if (!productionOwn(ctx, o)) fail('只能删除自己负责的生产订单', 403);
  if (!['待领料', '已取消'].includes(o.status)) fail('已领料或已完工的生产订单不能直接删除，请先点击「撤销」冲回领料/入库后再删除', 409);
  const activeDoc = did => { const d = did && get('stockDocs', did); return d && d.status !== '已作废'; };
  if (activeDoc(o.issueDocId) || activeDoc(o.receiptDocId)) fail('该生产订单仍关联未作废的出入库单，请先撤销冲回后再删除', 409);
  del('productionOrders', o.id);
  audit(ctx, '删除生产订单', `${o.no} ${o.productName}`);
  return { ok: true };
}), { perm: 'production.view' });
/* ---------- #219 外协加工管理 ---------- */
route('POST', '/api/outsource-orders', ctx => tx(() => {
  const b = ctx.body || {};
  const sup = get('suppliers', b.supplierId) || fail('请选择外协加工商');
  const prod = get('products', b.productId) || fail('请选择外协成品');
  if(prod.archived)fail('成品已停用');
  const qty = round4(Number(b.qty));
  if (!Number.isFinite(qty) || qty <= 0) fail('加工数量必须大于 0');
  if (!prod.dec && Math.abs(qty - Math.round(qty)) > 1e-6) fail('该成品不支持小数数量');
  const unitFee = round2(Math.max(0, Number(b.unitFee || 0)));
  const totalFee = round2(qty * unitFee);
  const wh = b.wh && get('warehouses', b.wh) ? b.wh : DEFAULT_WH;
  const rawMats = Array.isArray(b.materials) && b.materials.length ? b.materials : (prod.bom || []).map(l => ({ productId: l.productId, qty: round4((Number(l.qty) || 0) * qty) }));
  const materials = rawMats.filter(m => m && m.productId && Number(m.qty) > 0).map(m => {
    const mp = get('products', m.productId) || fail('原料商品不存在');
    if(mp.archived)fail('原料已停用');
    return { productId: mp.id, name: mp.name, unit: mp.unit, qty: round4(Number(m.qty)) };
  });
  const rec = {
    id: uid(), no: nextNo({ col: 'outsourceOrders', prefix: 'WXJ' }),
    date: isDate(b.date) ? b.date : today(), dueDate: isDate(b.dueDate) ? b.dueDate : '',
    supplierId: sup.id, supplierName: sup.name,
    productId: prod.id, productName: prod.name, unit: prod.unit,
    qty, unitFee, totalFee, paid: 0, wh, materials,
    status: '待发料', note: str(b.note, 300),
    creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString()
  };
  put('outsourceOrders', rec); audit(ctx, '新建外协加工单', `${rec.no} ${sup.name} ${prod.name}×${qty}`);
  return maskOutsource(ctx,rec);
}), { perm: 'production.create' });
route('POST', '/api/outsource-orders/:id/issue', ctx => tx(() => {
  const o = get('outsourceOrders', ctx.params.id) || fail('外协加工单不存在', 404);
  outsourceAccess(ctx,o,'out');
  if (o.status !== '待发料') fail('当前状态无法发料');
  const wh = (ctx.body && ctx.body.wh && get('warehouses', ctx.body.wh)) ? ctx.body.wh : (o.wh || DEFAULT_WH);
  let issueCost = 0;
  const items = [];
  for (const m of (o.materials || [])) {
    const mp = get('products', m.productId) || fail(`原料「${m.name}」不存在`);
    const { unit: c, alloc } = moveStock(ctx, mp, -m.qty, '外协发料', o.no, o.supplierName, { wh });
    const unitC = c != null ? c : (mp.cost || 0);
    issueCost = round2(issueCost + m.qty * unitC);
    items.push({ productId: mp.id, qty: m.qty, unit: mp.unit, price: unitC, batches:alloc });
  }
  let doc = null;
  if (items.length) {
    doc = { id: uid(), srcOrderId:o.id, srcOrderKind:"outsource", srcOrderNo:o.no, creatorId:ctx.user.id, no: nextNo({ col: 'stockDocs', prefix: 'CK' }), dir: 'out', type: '外协发料', date: today(), party: o.supplierName, handler: ctx.user.name, wh, items, status: '正常', remark: `外协加工单 ${o.no}`, creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString() };
    put('stockDocs', doc);
  }
  o.status = '加工中'; o.wh = wh; o.issueCost = issueCost; o.issueDocId = doc ? doc.id : ''; o.issueDocNo = doc ? doc.no : ''; o.issuedAt = new Date().toISOString(); o.issuedBy = ctx.user.name;
  put('outsourceOrders', o); audit(ctx, '外协发料出库', `${o.no} 料成本 ¥${issueCost}`);
  return maskOutsource(ctx,o);
}), { perm: 'production.create' });
route('POST', '/api/outsource-orders/:id/receive', ctx => tx(() => {
  const o = get('outsourceOrders', ctx.params.id) || fail('外协加工单不存在', 404);
  outsourceAccess(ctx,o,'in');
  if (!['待发料', '加工中'].includes(o.status)) fail('当前状态无法收货入库');
  if(o.materials?.length && !o.issueDocId)fail('有自带原料，必须先发料');
  const prod = get('products', o.productId) || fail('外协成品不存在');
  const wh = (ctx.body && ctx.body.wh && get('warehouses', ctx.body.wh)) ? ctx.body.wh : (o.wh || DEFAULT_WH);
  const unitCost = round4(((o.issueCost || 0) + (o.totalFee || 0)) / o.qty);
  moveStock(ctx, prod, o.qty, '外协入库', o.no, o.supplierName, { wh, price: unitCost });
  const doc = { id: uid(), srcOrderId:o.id, srcOrderKind:"outsource", srcOrderNo:o.no, creatorId:ctx.user.id, no: nextNo({ col: 'stockDocs', prefix: 'RK' }), dir: 'in', type: '外协入库', date: today(), party: o.supplierName, handler: ctx.user.name, wh, items: [{ productId: prod.id, qty: o.qty, unit: prod.unit, price: unitCost }], status: '正常', remark: `外协加工单 ${o.no}（加工费 ¥${o.totalFee}）`, creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString() };
  put('stockDocs', doc);
  o.status = o.totalFee > 0 && (o.paid || 0) < o.totalFee ? '已收货' : '已结算';
  o.receiptDocId = doc.id; o.receiptDocNo = doc.no; o.unitCost = unitCost; o.receivedAt = new Date().toISOString(); o.receivedBy = ctx.user.name;
  put('outsourceOrders', o); audit(ctx, '外协收货入库', `${o.no} ${prod.name}×${o.qty} 单位成本 ¥${unitCost}`);
  return maskOutsource(ctx,o);
}), { perm: 'production.create' });
route('POST', '/api/outsource-orders/:id/pay', ctx => tx(() => {
  const o = get('outsourceOrders', ctx.params.id) || fail('外协加工单不存在', 404);
  outsourceAccess(ctx,o,'');
  if (o.status === '已结算') fail('该外协单已结清加工费');
  const b = ctx.body || {}, remain = round2((o.totalFee || 0) - (o.paid || 0));
  const amount = round2(Number(b.amount != null ? b.amount : remain));
  if (!(amount > 0) || amount > remain + 0.001) fail(`结算金额需在 0 ~ ${remain} 之间`);
  const acct = pickAccount(b);
  const fin = { id: uid(), date: isDate(b.date) ? b.date : today(), type: 'expense', category: '外协加工费', amount, account: acct.id, method: acct.kind, ref: o.no, note: `外协加工费 · ${o.supplierName} · ${o.productName}×${o.qty}`, operator: ctx.user.name, createdAt: new Date().toISOString() };
  put('finance', fin);
  o.paid = round2((o.paid || 0) + amount);
  if (o.paid + 0.001 >= o.totalFee && o.receiptDocId) o.status = '已结算';
  put('outsourceOrders', o); audit(ctx, '外协加工费结算', `${o.no} ¥${amount}`);
  return maskOutsource(ctx,o);
}), { perm: 'finance' });
route('DELETE', '/api/outsource-orders/:id', ctx => tx(() => {
  const o = get('outsourceOrders', ctx.params.id) || fail('外协加工单不存在', 404);
  outsourceAccess(ctx,o,'');
  if (o.status !== '待发料' || o.issueDocId || o.receiptDocId || (o.paid || 0) > 0) fail('仅可删除尚未发料、收货和付款的「待发料」外协单', 409);
  del('outsourceOrders', o.id); audit(ctx, '删除外协加工单', `${o.no} ${o.productName}`);
  return { ok: true };
}), { perm: 'production.create' });
route('POST', '/api/bom/import', ctx => importBoms(ctx), { perm: 'bom' });
route('PUT', '/api/bom/cols', ctx => saveBomCols(ctx), { perm: 'bom' });
route('POST', '/api/stockdocs', ctx => {
  if(!ctx.body.idempotencyKey)return saveStockDoc(ctx);
  const result=gap.request(ctx,'stockdoc-create',()=>saveStockDoc(ctx,true)),doc=get('stockDocs',result.id)||fail('原单据已删除，不能重建同一请求',409);
  ownDoc(ctx,doc);return maskStockDoc(ctx,doc);
}, { perm: ctx => ctx.body.dir === 'out' ? 'inv.out' : 'inv.in' });
route('PUT', '/api/stockdocs/:id', ctx => updateStockDoc(ctx, ctx.params.id), { perm: 'inv.view' });  // 具体入出库权限和单据状态在函数里判断
route('DELETE', '/api/stockdocs/:id', ctx => deleteStockDoc(ctx, ctx.params.id), { perm: 'inv.view' });  // 具体作废/本人删除权限在函数里判断
route('POST', '/api/bom/assemble', ctx => bomTransform(ctx, 'assemble'), { perm: 'bom' });
route('POST', '/api/bom/disassemble', ctx => bomTransform(ctx, 'disassemble'), { perm: 'bom' });
route('POST', '/api/stockdocs/import', ctx => importStockDocs(ctx));
route('POST', '/api/stockdocs/:id/void', ctx => voidStockDoc(ctx, ctx.params.id), { perm: 'inv.view' });  // 具体权限在函数里按单据状态判断
route('POST', '/api/stockdocs/:id/approve', ctx => approveStockDoc(ctx, ctx.params.id, true), { perm: 'inv.approve' });
route('POST', '/api/stockdocs/:id/reject', ctx => approveStockDoc(ctx, ctx.params.id, false), { perm: 'inv.approve' });
route('POST', '/api/stockdocs/:id/print', ctx => markPrinted(ctx, ctx.params.id), { perm: 'inv.print' });
route('POST', '/api/transfers', ctx => {
  if(!ctx.body.idempotencyKey)return saveTransfer(ctx);
  const result=gap.request(ctx,'transfer-create',()=>saveTransfer(ctx,true)),doc=get('transferDocs',result.id)||fail('原单据已删除，不能重建同一请求',409);
  ownDoc(ctx,doc);return maskTransfer(ctx,doc);
}, { perm: 'inv.transfer' });
route('POST', '/api/transfers/:id/void', ctx => voidTransfer(ctx, ctx.params.id), { perm: 'inv.void' });
route('POST', '/api/transfers/:id/print', ctx => tx(() => {
  const o = get('transferDocs', ctx.params.id) || fail('调拨单不存在', 404);
  ownDoc(ctx, o); o.printCount = (o.printCount || 0) + 1; put('transferDocs', o);
  audit(ctx, '打印调拨单', `${o.no} 第 ${o.printCount} 次`);
  return { printCount: o.printCount };
}), { perm: 'inv.print' });
route('POST', '/api/ship/quote', ctx => shipQuote(ctx), { perm: ctx => ctx.perms.has('ship.edit') ? 'ship.edit' : 'ship.view' });
route('POST', '/api/carriers', ctx => saveCarrier(ctx, null), { perm: 'ship.rate' });
route('PUT', '/api/carriers/:id', ctx => saveCarrier(ctx, ctx.params.id), { perm: 'ship.rate' });
route('DELETE', '/api/carriers/:id', ctx => deleteCarrier(ctx, ctx.params.id), { perm: 'ship.rate' });
route('POST', '/api/shipments', ctx => createShipments(ctx, ctx.body), { perm: 'ship.edit' });
route('PUT', '/api/shipments/:id', ctx => editShipment(ctx, ctx.params.id), { perm: 'ship.edit' });
route('POST', '/api/shipments/:id/void', ctx => voidShipment(ctx, ctx.params.id), { perm: 'ship.edit' });
route('POST', '/api/shipments/:id/resolve', ctx => resolveShipment(ctx, ctx.params.id), { perm: 'ship.bill' });
route('PUT', '/api/settings/kdn', ctx => saveKdn(ctx), { admin: true });
route('POST', '/api/settings/kdn/test', async () => {
  // 用一个不存在的单号查轨迹：签名或商户 ID 不对时快递鸟会直接报错，其余情况说明连通了
  const r = await kdnCall(1002, { ShipperCode: 'ZTO', LogisticCode: '0000000000' });
  if (r && r.Success === false && /签名|DataSign|EBusinessID|商户|用户|认证|授权|未开通/i.test(r.Reason || '')) fail('快递鸟拒绝了请求：' + r.Reason);
  return { ok: true, reason: (r && r.Reason) || '' };
}, { admin: true });
route('POST', '/api/ship/eorder', ctx => eorderCreate(ctx), { perm: 'ship.edit' });
route('POST', '/api/ship/eorder/batch', async ctx => {
  const b = ctx.body || {};
  const srcType = ['sales', 'out'].includes(b.srcType) ? b.srcType : fail('批量取号仅支持销售单或出库单');
  const srcIds = Array.isArray(b.srcIds) ? [...new Set(b.srcIds.map(x => str(x, 64)).filter(Boolean))] : [];
  if (!srcIds.length) fail('请选择至少一张单据');
  if (srcIds.length > 50) fail('单次最多批量取号 50 单');
  const carrierId = str(b.carrierId, 64) || fail('请选择快递公司');
  const items = [], shipmentIds = [];
  for (const srcId of srcIds) {
    try {
      const src = shipSource(srcType, srcId);
      if (src) assertStoreAllowed(ctx, src.storeId, '电子面单');
      const existing = !b.force && list('shipments').find(s => s.srcType === srcType && s.srcId === srcId && s.status !== '已作废');
      if (existing) {
        const hasLabel = !!get('shipLabels', existing.id)?.html;
        items.push({ srcId, ok: true, skipped: true, shipmentId: existing.id, trackNo: existing.trackNo || '', hasLabel, reason: '已存在有效运单，跳过重复取号' });
        if (hasLabel) shipmentIds.push(existing.id);
        continue;
      }
      const res = await eorderCreate({ ...ctx, body: { carrierId, srcType, srcId, weight: b.weight, templateSize: b.templateSize, remark: b.remark } });
      const s = res.shipment || (Array.isArray(res) ? res[0] : res);
      items.push({ srcId, ok: true, skipped: false, shipmentId: s?.id || '', trackNo: s?.trackNo || '', hasLabel: !!res.hasLabel });
      if (s?.id) shipmentIds.push(s.id);
    } catch (e) {
      items.push({ srcId, ok: false, error: e.message || '取号失败', orphan: /暂存|孤立面单/.test(e.message || '') });
    }
  }
  const okCount = items.filter(x => x.ok).length;
  const skippedCount = items.filter(x => x.skipped).length;
  const createdCount = okCount - skippedCount;
  const failedIds = items.filter(x => !x.ok).map(x => x.srcId);
  audit(ctx, '批量电子面单取号', `新建 ${createdCount}，跳过 ${skippedCount}，失败 ${failedIds.length}（共 ${items.length}）`);
  return { okCount, createdCount, skippedCount, failCount: failedIds.length, failedIds, items, shipmentIds };
}, { perm: 'ship.edit' });
route('POST', '/api/ship/labels/batch', ctx => {
  const b = ctx.body || {};
  const ids = Array.isArray(b.ids) ? [...new Set(b.ids.map(x => str(x, 64)).filter(Boolean))] : [];
  if (!ids.length) fail('请选择至少一张运单');
  const paper = b.paper === '100x180' ? '100mm 180mm' : '76mm 130mm';
  const pages = [];
  for (const id of ids) {
    const s = get('shipments', id);
    if (s && userStoreScope(ctx)) {
      const sid = shipmentStoreId(s);
      if (sid || s.creatorId !== ctx.user.id) assertStoreAllowed(ctx, sid, '电子面单');
    }
    const l = get('shipLabels', id);
    if (l && l.html) pages.push(`<div class="eorder-page" style="page-break-after:always;break-after:page">${l.html}</div>`);
  }
  if (!pages.length) fail('所选运单没有可打印的电子面单模板', 404);
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>@page{size:${paper};margin:0}body{margin:0;padding:0}.eorder-page:last-child{page-break-after:auto;break-after:auto}</style></head><body>${pages.join('')}</body></html>`;
  return { count: pages.length, html };
}, { perm: 'ship.view' });
route('POST', '/api/shipments/:id/cancel-eorder', ctx => eorderCancel(ctx, ctx.params.id), { perm: 'ship.edit' });
route('GET', '/api/shipments/:id/label', ctx => {
  const s = get('shipments', ctx.params.id) || fail('运单不存在', 404), l = get('shipLabels', s.id);
  assertStoreAllowed(ctx, shipmentStoreId(s), '电子面单');
  if (!l || !l.html) fail('这个运单没有电子面单');
  return { html: sanitizeLabelHtml(l.html), trackNo: s.trackNo };
}, { perm: ctx => ctx.perms.has('ship.edit') ? 'ship.edit' : 'ship.view' });
route('POST', '/api/shipments/:id/track', ctx => trackOne(ctx.params.id), { perm: ctx => ctx.perms.has('ship.edit') ? 'ship.edit' : 'ship.view' });
route('POST', '/api/ship/track-all', () => trackAll(), { perm: ctx => ctx.perms.has('ship.edit') ? 'ship.edit' : 'ship.view' });
route('POST', '/api/shipbills', ctx => importBill(ctx), { perm: 'ship.bill' });
route('GET', '/api/shipbills/:id', ctx => getBill(ctx, ctx.params.id), { perm: 'ship.view' });
route('POST', '/api/shipbills/:id/confirm', ctx => confirmBill(ctx, ctx.params.id), { perm: 'ship.bill' });
route('POST', '/api/shipbills/:id/undo', ctx => undoBill(ctx, ctx.params.id), { perm: 'ship.bill' });
route('DELETE', '/api/shipbills/:id', ctx => deleteBill(ctx, ctx.params.id), { perm: 'ship.bill' });
route('POST', '/api/warehouses', ctx => saveWarehouse(ctx, null), { admin: true });
route('PUT', '/api/warehouses/:id', ctx => saveWarehouse(ctx, ctx.params.id), { admin: true });
route('DELETE', '/api/warehouses/:id', ctx => deleteWarehouse(ctx, ctx.params.id), { admin: true });
route('POST', '/api/finance', ctx => addFinance(ctx), { perm: 'finance' });
route('POST', '/api/accounts', ctx => saveAccount(ctx, null), { perm: 'finance' });
route('PUT', '/api/accounts/:id', ctx => saveAccount(ctx, ctx.params.id), { perm: 'finance' });
route('DELETE', '/api/accounts/:id', ctx => deleteAccount(ctx, ctx.params.id), { perm: 'finance' });
route('GET', '/api/accounts/balances', () => Object.fromEntries(list('accounts').map(a => [a.id, acctBalance(a.id)])), { perm: 'finance' });
route('POST', '/api/acct-transfers', ctx => addTransfer(ctx), { perm: 'finance' });
route('DELETE', '/api/acct-transfers/:id', ctx => deleteTransfer(ctx, ctx.params.id), { perm: 'finance' });
route('PUT', '/api/finance/:id', ctx => editFinance(ctx, ctx.params.id), { perm: 'finance' });
route('DELETE', '/api/finance/:id', ctx => deleteFinance(ctx, ctx.params.id), { perm: 'finance' });
route('POST', '/api/invoices', ctx => saveInvoice(ctx, null), { perm: 'finance' });
route('PUT', '/api/invoices/:id', ctx => saveInvoice(ctx, ctx.params.id), { perm: 'finance' });
route('DELETE', '/api/invoices/:id', ctx => deleteInvoice(ctx, ctx.params.id), { perm: 'finance' });
route('GET', '/api/invoices/pending', ctx => {
  const invs = list('invoices').filter(i => ['已开具','已收票'].includes(i.status));
  const invSum = new Map();
  invs.forEach(i => {
    if (i.orderKind && i.orderId) {
      const k = i.orderKind + '|' + i.orderId;
      invSum.set(k, round2((invSum.get(k) || 0) + (+i.amount || 0)));
    }
  });
  const out = [];
  for (const o of list('sales')) {
    if (o.status === '已作废') continue;
    const tot = orderTotal(o), done = invSum.get('sales|' + o.id) || 0, left = round2(tot - done);
    if (left <= 0.001) continue;
    const c = get('customers', o.customerId) || {};
    out.push({ dir: 'out', orderKind: 'sales', orderId: o.id, orderNo: o.no, date: o.date, partyId: c.id || '', partyName: c.invoiceTitle || c.name || '', taxId: c.taxId || '', orderAmount: tot, invoicedAmount: done, pendingAmount: left, status: o.status });
  }
  for (const o of list('purchases')) {
    if (o.status === '已作废' || o.status === '待审核' || o.status === '已驳回') continue;
    const tot = orderTotal(o), done = invSum.get('purchase|' + o.id) || 0, left = round2(tot - done);
    if (left <= 0.001) continue;
    const s = getParty('suppliers', o.supplierId) || {};
    out.push({ dir: 'in', orderKind: 'purchase', orderId: o.id, orderNo: o.no, date: o.date, partyId: s.id || '', partyName: s.invoiceTitle || s.name || '', taxId: s.taxId || '', orderAmount: tot, invoicedAmount: done, pendingAmount: left, status: o.status });
  }
  for (const g of list('grainDocs')) {
    if (g.status !== '正常') continue;
    const tot = round2(g.totalAmount || 0), done = invSum.get('grain|' + g.id) || 0, left = round2(tot - done);
    if (left <= 0.001) continue;
    out.push({ dir: g.dir === 'out' ? 'out' : 'in', orderKind: 'grain', orderId: g.id, orderNo: g.no, date: g.date, partyId: g.partyId || '', partyName: g.farmerName || '', taxId: '', orderAmount: tot, invoicedAmount: done, pendingAmount: left, status: g.status });
  }
  return { items: out.sort((a, b) => String(b.date || '').localeCompare(String(a.date || ''))) };
}, { perm: ctx => ctx.perms.has('finance') ? 'finance' : 'sales' });
function parseDocFileUpload(body, maxBytes=AGRI.documentLimits('invoices').maxFileBytes) {
  const raw = String((body || {}).data || '');
  const m = /^data:(image\/[a-z+]+|application\/pdf);base64,([A-Za-z0-9+/=]+)$/.exec(raw) || fail('只支持上传 JPG、PNG、WebP 图片或 PDF 文件');
  const buf = Buffer.from(m[2], 'base64');
  if (buf.length > maxBytes) fail('附件太大（最大 '+maxBytes/1024/1024+' MB），请压缩后再传');
  let mime = m[1];
  if (mime === 'application/pdf') {
    if (buf.slice(0, 4).toString('ascii') !== '%PDF') fail('PDF 文件内容无效');
  } else {
    mime = imgMime(buf) || fail('只支持 JPG、PNG、WebP 图片或 PDF 文件');
  }
  const name = str((body || {}).name, 100) || (mime === 'application/pdf' ? 'document.pdf' : 'image.jpg');
  return { buf, mime, name };
}
route('POST', '/api/invoices/:id/files', ctx => {
  const { buf, mime, name } = parseDocFileUpload(ctx.body);
  return tx(() => {
    const o = get('invoices', ctx.params.id) || fail('发票记录不存在', 404);
    const files = Array.isArray(o.files) ? o.files : [];
    if (files.length >= 6) fail('每张发票最多上传 6 个附件');
    const k = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    db.prepare('INSERT OR REPLACE INTO images (id, mime, data, updated_at) VALUES (?, ?, ?, ?)').run(`inv_${o.id}_${k}`, mime, buf, new Date().toISOString());
    o.files = [...files, { key: k, name, mime, size: buf.length }];
    put('invoices', o); audit(ctx, '上传发票附件', `${o.no} ${name}`);
    return { files: o.files };
  });
}, { perm: 'finance' });
route('DELETE', '/api/invoices/:id/files/:k', ctx => tx(() => {
  const o = get('invoices', ctx.params.id) || fail('发票记录不存在', 404);
  const k = str(ctx.params.k, 40);
  if (!(o.files || []).some(f => f.key === k)) fail('附件不存在', 404);
  db.prepare('DELETE FROM images WHERE id = ?').run(`inv_${o.id}_${k}`);
  o.files = (o.files || []).filter(f => f.key !== k);
  put('invoices', o); audit(ctx, '删除发票附件', o.no);
  return { files: o.files };
}), { perm: 'finance' });
route('GET', '/api/invoices/:id/files/:k', ctx => {
  const o = get('invoices', ctx.params.id) || fail('发票记录不存在', 404);
  const k = str(ctx.params.k, 40);
  const f = (o.files || []).find(x => x.key === k);
  if (!f) fail('附件不存在', 404);
  const row = db.prepare('SELECT mime, data FROM images WHERE id = ?').get(`inv_${o.id}_${k}`) || fail('附件已丢失', 404);
  const dispName = encodeURIComponent(String(f.name || 'invoice-attachment').replace(/[\r\n]+/g, ' '));
  return { [RAW]: { type: row.mime, body: Buffer.from(row.data), headers: { 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `inline; filename*=UTF-8''${dispName}` } } };
}, { perm: 'finance' });
// Retain request keys, but never replay a deleted/void snapshot or re-post inventory.
function grainCreateOnce(ctx, scope, col, create) {
  if (!ctx.body?.idempotencyKey) return create(false);
  const result = gap.request(ctx,scope,()=>create(true));
  const current = get(col,result.id);
  if (!current || ['已作废','已驳回'].includes(current.status)) fail('原单已删除、作废或驳回，请刷新核对后重新开单',409);
  return col==='grainDocs' ? maskGrainDoc(ctx,current) : current;
}
route('POST', '/api/graindocs', ctx => grainCreateOnce(ctx,'graindoc-create','grainDocs',nested=>createGrainDoc(ctx,nested)), { perm: 'grain.create' });
route('PUT', '/api/graindocs/:id', ctx => tx(() => {
  const o = get('grainDocs', ctx.params.id) || fail('粮食过磅单不存在', 404), b = ctx.body || {};if(b.version!=null&&b.version!==(o.version||0))fail('过磅单已变化，请刷新',409);
  if (o.status === '已作废') fail('已作废单据不能修改');
  if ((o.paid || 0) > 0.001) fail('已发生结算收付款，不能直接修改过磅单');
  if (b.date && isDate(b.date)) o.date = b.date;
  if ('farmerName' in b && str(b.farmerName, 60)) o.farmerName = str(b.farmerName, 60);
  if ('farmerPhone' in b) o.farmerPhone = str(b.farmerPhone, 30);
  if ('plateNo' in b) o.plateNo = str(b.plateNo, 20);
  if ('driverName' in b) o.driverName = str(b.driverName, 40);
  if ('driverPhone' in b) o.driverPhone = str(b.driverPhone, 30);
  if ('category' in b && ['自产', '外购', '烘干', '代售', ''].includes(b.category)) o.category = b.category;
  if ('note' in b) o.note = str(b.note, 400);
  if ('partyId' in b || 'partyType' in b) {
    const pid = str(b.partyId, 64);
    const prefCol = b.partyType === 'supplier' ? 'suppliers' : b.partyType === 'customer' ? 'customers' : (o.dir === 'out' ? 'customers' : 'suppliers');
    const altCol = prefCol === 'customers' ? 'suppliers' : 'customers';
    if (pid) {
      const recP = get(prefCol, pid), recA = !recP ? get(altCol, pid) : null;
      const rec = recP || recA || fail('指定的往来单位档案不存在', 400);
      o.partyType = recP ? (prefCol === 'customers' ? 'customer' : 'supplier') : (altCol === 'customers' ? 'customer' : 'supplier');
      o.partyId = rec.id;
      if (!o.farmerName) o.farmerName = rec.name;
    } else { o.partyType = ''; o.partyId = ''; }
  }
  if (o.dir === 'out' && 'stationId' in b) {
    const sid = str(b.stationId, 64);
    if (sid) {
      const srec = get('customers', sid) || fail('指定的粮站客户档案不存在', 400);
      o.stationId = srec.id; if (!o.stationName) o.stationName = srec.name;
    } else { delete o.stationId; }
  }
  const grossWeight = 'grossWeight' in b ? round3(Math.max(0, Number(b.grossWeight || 0))) : o.grossWeight;
  const tareWeight = 'tareWeight' in b ? round3(Math.max(0, Number(b.tareWeight || 0))) : o.tareWeight;
  const rawNet = grossWeight > 0 ? round3(grossWeight - tareWeight) : o.rawNet;
  if (!(rawNet > 0)) fail('毛重必须大于皮重');
  const moisture = 'moisture' in b ? round2(Math.max(0, Math.min(99.99, Number(b.moisture || 0)))) : o.moisture;
  const stdMoisture = 'stdMoisture' in b ? round2(Math.max(0, Math.min(99.99, Number(b.stdMoisture ?? 14)))) : (o.stdMoisture ?? 14);
  const impurity = 'impurity' in b ? round2(Math.max(0, Math.min(99.99, Number(b.impurity || 0)))) : o.impurity;
  const extraDeduct = 'extraDeduct' in b ? round3(Math.max(0, Number(b.extraDeduct || 0))) : (o.extraDeduct || 0);
  const baseUnitPrice = 'unitPrice' in b ? round4(Math.max(0,Number(b.unitPrice))) : (o.baseUnitPrice ?? o.unitPrice);
  let unitPrice = o.calcMode === 'price' ? round4(Math.max(0,baseUnitPrice-Math.max(0,moisture-stdMoisture)*(o.moisturePricePerPt||0)-impurity*(o.impurityPricePerPt||0))) : baseUnitPrice;
  if (!Number.isFinite(unitPrice)) fail('单价不正确');
  const freightFee = 'freightFee' in b ? round2(Math.max(0, Number(b.freightFee || 0))) : (o.freightFee || 0);
  const freightPayer = 'freightPayer' in b && ['self', 'customer', ''].includes(b.freightPayer) ? b.freightPayer : (o.freightPayer || '');
  const estDryWeight = round3(rawNet * (1 - moisture / 100) / (1 - stdMoisture / 100));
  const moistureDiff = Math.max(0, round2(moisture - stdMoisture));
  let deductWeight = 0, netWeight = 0;
  if (o.calcMode === 'dry') {
    const impW = round3(estDryWeight * impurity / 100);
    netWeight = round3(estDryWeight - impW - extraDeduct + (o.deviation || 0));
    deductWeight = round3(Math.max(0, rawNet - netWeight));
  } else if (o.calcMode === 'price') {
    deductWeight = extraDeduct;
    netWeight = round3(rawNet - deductWeight + (o.deviation || 0));
  } else {
    deductWeight = round3(rawNet * (moistureDiff + impurity) / 100 + extraDeduct);
    netWeight = round3(rawNet - deductWeight + (o.deviation || 0));
  }
  if (!(netWeight > 0)) fail('结算净重必须大于 0');
  const terms=AGRI.grainTerms({...o,...b,unitPrice:baseUnitPrice},rawNet,get('products',o.productId),fail);if(terms){netWeight=terms.settlementWeight;unitPrice=terms.settlementPrice;deductWeight=round3(Math.max(0,rawNet-netWeight));}
  const businessPending=AGRI.approvalEnabled(getMeta('settings',{}),'grain');
  const sd = o.stockDocId && get('stockDocs',o.stockDocId);
  if (!sd || sd.status === '已作废') fail('关联库存单缺失或已作废，请核对后重开',409);
  const p = get('products',o.productId) || fail('粮食品种不存在');
  const stockQty = grainQuantity(p,terms?.stockWeight??netWeight,o.weightUnit || o.unit);
  const stockPrice = netWeight * unitPrice / stockQty;
  const changed = (businessPending&&sd.status==='正常') || Math.abs(stockQty-sd.items[0].qty)>0.00001 || (o.dir!=='out' && Math.abs(stockPrice-sd.items[0].price)>1e-9);
  if (changed && sd.status === '正常') {
    if (needApprove(o.dir||'in') && !ctx.perms.has('inv.approve')) fail('修改已生效粮食单需要库存审核权限',403);
    const logs = list('stockLogs').filter(l=>l.productId===p.id && !l.voided);
    const ix = logs.findIndex(l=>[o.no,sd.no].includes(l.ref));
    if (o.dir!=='out' && (ix<0 || logs.slice(0,ix).some(l=>l.qty<0))) fail('收粮后已有后续出库，不能直接改重量或价格，请先处理关联库存',409);
    grainUndo(ctx,o,sd);
  }
  if (changed || sd.status !== '正常') {
    sd.items = [{productId:p.id,unit:p.unit,qty:stockQty,price:stockPrice,...(o.dir==='out'?{sale:stockPrice}:{})}];
    sd.status = businessPending||needApprove(o.dir||'in') ? '待审核' : '正常';
    delete sd.approver; delete sd.approvedAt; delete sd.rejectReason;
    if (sd.status === '正常') postStockDoc(ctx,sd);
  } else if (o.dir === 'out') sd.items[0].sale=stockPrice;
  sd.date=o.date; sd.party=o.farmerName; sd.plateNo=o.plateNo || ''; sd.plateStoredSeparately=true;
  sd.remark = `${o.dir==='out'?'售粮单':'收购单'} ${o.no}${o.category?' · '+o.category:''}${sd.plateNo?' · 车牌 '+sd.plateNo:''} · 净重 ${netWeight}${p.unit||''}`;
  put('stockDocs',sd);
  o.stockQty=stockQty; o.stockUnit=p.unit; o.unitCost=sd.items[0].price; o.status=businessPending?'待确认':'正常';if(businessPending){o.creatorId=ctx.user.id;o.creator=ctx.user.name;o.approval={state:'pending',submittedBy:ctx.user.id};if(o.deferredPayment?.amount>netWeight*unitPrice)fail('修改后总额低于预登记结算金额，请先作废重开');}else{delete o.approval;delete o.deferredPayment;}o.version=(o.version||0)+1;Object.assign(o,terms||{});delete o.rejectReason;
  const grossAmount = round2(netWeight * unitPrice);
  const totalAmount = freightPayer === 'self' && freightFee > 0 ? round2(Math.max(0, grossAmount - freightFee)) : grossAmount;
  Object.assign(o, { baseUnitPrice, grossWeight, tareWeight, rawNet, moisture, stdMoisture, impurity, extraDeduct, deductWeight, netWeight, estDryWeight, unitPrice, freightFee, freightPayer, grossAmount, totalAmount });
  if(o.splits?.length){const weights=o.splits.map(x=>pmQty(x.selfWeight)), amounts=pmSplit(Math.round(grossAmount*100),weights), quantities=pmSplit(Math.round(netWeight*1000),weights);o.splits=o.splits.map((x,k)=>({...x,allocAmount:amounts[k]/100,allocWeight:quantities[k]/1000,settleAmount:round2(Math.max(0,amounts[k]/100-(x.freightPayer==='self'?x.freightFee||0:0)))}));}
  put('grainDocs', o); audit(ctx, '修改粮食过磅单', `${o.no} 净重 ${netWeight} ¥${totalAmount}`); return o;
}), { perm: 'grain.create' });
route('PUT', '/api/graindocs/:id/party', ctx => tx(() => {
  const o = get('grainDocs', ctx.params.id) || fail('粮食单据不存在', 404), b = ctx.body || {};
  if (o.status === '已作废') fail('已作废单据不能补关联往来档案');
  if ('partyId' in b || 'partyType' in b) {
    const pid = str(b.partyId, 64);
    const prefCol = b.partyType === 'supplier' ? 'suppliers' : b.partyType === 'customer' ? 'customers' : (o.dir === 'out' ? 'customers' : 'suppliers');
    const altCol = prefCol === 'customers' ? 'suppliers' : 'customers';
    if (pid) {
      const recP = get(prefCol, pid), recA = !recP ? get(altCol, pid) : null;
      const rec = recP || recA || fail('指定的往来单位档案不存在', 400);
      o.partyType = recP ? (prefCol === 'customers' ? 'customer' : 'supplier') : (altCol === 'customers' ? 'customer' : 'supplier');
      o.partyId = rec.id;
      if (b.syncName || !o.farmerName) o.farmerName = rec.name;
      if (b.syncName && rec.phone) o.farmerPhone = rec.phone;
    } else { o.partyType = ''; o.partyId = ''; }
  }
  if (o.dir === 'out' && 'stationId' in b) {
    const sid = str(b.stationId, 64);
    if (sid) {
      const srec = get('customers', sid) || fail('指定的粮站客户档案不存在', 400);
      o.stationId = srec.id;
      if (b.syncName || !o.stationName) o.stationName = srec.name;
    } else { delete o.stationId; }
  }
  if (Array.isArray(b.splits) && Array.isArray(o.splits) && o.splits.length) {
    o.splits = o.splits.map((sp, idx) => {
      const patch = b.splits.find(x => x && Number(x.index) === idx);
      if (!patch || !('customerId' in patch)) return sp;
      const cid = str(patch.customerId, 64);
      if (!cid) return { ...sp, customerId: '' };
      const rec = get('customers', cid) || get('suppliers', cid) || fail(`第 ${idx + 1} 行分摊客户档案不存在`, 400);
      return { ...sp, customerId: rec.id, customerName: (b.syncName || !sp.customerName) ? rec.name : sp.customerName };
    });
  }
  put('grainDocs', o);
  audit(ctx, '补关联粮食单往来档案', `${o.no} ${o.partyId || o.stationId || 'splits'}`);
  return maskGrainDoc(ctx, o);
}), { perm: 'grain.create' });
route('PUT', '/api/graindocs/:id/signature', ctx => tx(() => {
  const o = get('grainDocs', ctx.params.id) || fail('粮食单据不存在', 404);
  if (o.status === '已作废') fail('已作废单据不能签字');
  const sigArr = ctx.body && ctx.body.signature ? cleanPhotos([ctx.body.signature]) : [];
  if (!sigArr.length) fail('请先手写签字');
  o.signature = sigArr[0]; o.signedAt = new Date().toISOString(); o.signedBy = ctx.user.name;
  put('grainDocs', o); audit(ctx, '粮食单手写签字', o.no); return maskGrainDoc(ctx, o);
}), { perm: 'grain.create' });
route('POST', '/api/graindocs/:id/pay', ctx => payGrainDoc(ctx, ctx.params.id), { perm: 'grain.pay' });
route('DELETE', '/api/graindocs/:id/pays/:fid', ctx => delGrainPay(ctx, ctx.params.id, ctx.params.fid), { perm: 'grain.pay' });
route('POST', '/api/graindocs/:id/void', ctx => voidGrainDoc(ctx, ctx.params.id), { perm: 'grain.void' });
route('DELETE', '/api/graindocs/:id', ctx => deleteGrainDoc(ctx, ctx.params.id), { perm: 'grain.delete' });
/* ---------- #205 车辆管理、烘干结算与粮食汇总结算单 ---------- */
function saveGrainVehicle(ctx, id) {
  return tx(() => {
    const b = ctx.body || {}, old = id ? (get('grainVehicles', id) || fail('车辆不存在', 404)) : null;
    const plateNo = str(b.plateNo, 24) || fail('请填写车牌号');
    const feeMode = ['按吨', '按趟'].includes(b.feeMode) ? b.feeMode : (old?.feeMode || '按趟');
    const attachments = Array.isArray(b.attachments) ? cleanPhotos(b.attachments) : (old?.attachments || []);
    const rec = {
      ...(old || { id: uid(), createdAt: new Date().toISOString() }),
      plateNo, vehicleType: str(b.vehicleType, 32), driver: str(b.driver, 40), phone: str(b.phone, 30), idCard: str(b.idCard, 32), feeMode,
      tareWeight: round3(Math.max(0, Number(b.tareWeight || 0))),
      unitFee: round2(Math.max(0, Number(b.unitFee || 0))),
      taxFee: round2(Math.max(0, Number(b.taxFee || 0))),
      otherFee: round2(Math.max(0, Number(b.otherFee || 0))),
      attachments,
      note: str(b.note, 200)
    };
    put('grainVehicles', rec); audit(ctx, old ? '修改车辆' : '登记车辆', plateNo); return rec;
  });
}
route('POST', '/api/grain-vehicles', ctx => saveGrainVehicle(ctx, null), { perm: 'grain.create' });
route('PUT', '/api/grain-vehicles/:id', ctx => saveGrainVehicle(ctx, ctx.params.id), { perm: 'grain.create' });
route('DELETE', '/api/grain-vehicles/:id', ctx => tx(() => {
  const o = get('grainVehicles', ctx.params.id) || fail('车辆不存在', 404);
  del('grainVehicles', o.id); audit(ctx, '删除车辆', o.plateNo); return { ok: true };
}), { perm: 'grain.create' });

route('POST', '/api/drying-settlements', ctx => tx(() => {
  const b = ctx.body || {};
  const docIds = Array.isArray(b.docIds) ? [...new Set(b.docIds.map(x => str(x, 64)).filter(Boolean))] : [];
  if (!docIds.length) fail('请至少选择一张烘干入库单');
  const docs = docIds.map(id => get('grainDocs', id) || fail('关联粮食单不存在', 404));
  if (docs.some(d => d.status === '已作废' || d.dir === 'out')) fail('仅可选择有效的烘干入库单');
  const totalWetWeight = round3(sum(docs,d=>{activeGrain(d.id);const k=grainKg(d.weightUnit||d.unit||'kg');if(!k)fail('无法识别重量单位');return (+d.rawNet||+d.netWeight||0)*k;}));
  const rateUnit = ['元/吨', '元/kg', '元/斤'].includes(b.rateUnit) ? b.rateUnit : '元/吨';
  const rate = round4(Math.max(0, Number(b.rate || 0)));
  const perKg = rateUnit === '元/吨' ? rate / 1000 : rateUnit === '元/斤' ? rate * 2 : rate;
  const extraFee = round2(Math.max(0, Number(b.extraFee || 0)));
  const totalAmount = round2(totalWetWeight * perKg + extraFee);
  const rec = {
    id: uid(), no: nextNo({ col: 'dryingSettlements', prefix: 'HG' }),
    date: isDate(b.date) ? b.date : today(),
    docIds, docNos: docs.map(d => d.no),
    partyName: str(b.partyName, 60) || docs[0].farmerName || '',
    totalWetWeight, rate, rateUnit, extraFee, totalAmount, paid: 0,
    status: '待审核', note: str(b.note, 300),
    creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString()
  };
  put('dryingSettlements', rec); audit(ctx, '新建烘干结算单', `${rec.no} 湿重${totalWetWeight}kg ¥${totalAmount}`); return rec;
}), { perm: 'grain.create' });
route('POST', '/api/drying-settlements/:id/approve', ctx => tx(() => {
  const o = get('dryingSettlements', ctx.params.id) || fail('烘干结算单不存在', 404);
  if (o.status !== '待审核') fail('仅待审核单据可审核');
  o.status = '已审核'; o.approver = ctx.user.name; o.approvedAt = new Date().toISOString();
  put('dryingSettlements', o); audit(ctx, '审核烘干结算单', o.no); return o;
}), { perm: ctx => ctx.perms.has('grain.approve') ? 'grain.approve' : 'finance' });
route('POST', '/api/drying-settlements/:id/pay', ctx => tx(() => {
  const o = get('dryingSettlements', ctx.params.id) || fail('烘干结算单不存在', 404), b = ctx.body || {};
  if (!['已审核','部分结算'].includes(o.status)) fail('请先由会计审核后再支付');
  const acct = pickAccount(b);
  const amt = grainPayment(o,b.amount,o.totalAmount);
  if (!(amt > 0)) fail('支付金额必须大于 0');
  put('finance', { id: uid(), date: isDate(b.date) ? b.date : today(), type: 'expense', category: '烘干费用', amount: amt, account: acct.id, method: acct.kind, ref: o.no, note: `烘干结算 · ${o.partyName}（湿重${o.totalWetWeight}kg）`, operator: ctx.user.name });
  o.payDate = today(); o.payer = ctx.user.name;
  put('dryingSettlements', o); audit(ctx, '支付烘干结算单', `${o.no} ¥${amt}`); return o;
}), { perm: ctx => ctx.perms.has('grain.pay') ? 'grain.pay' : 'finance' });
route('DELETE', '/api/drying-settlements/:id', ctx => tx(() => {
  const o = get('dryingSettlements', ctx.params.id) || fail('烘干结算单不存在', 404);
  if (o.paid>0 || o.status === '已结算') fail('已结算单据不能删除');
  del('dryingSettlements', o.id); audit(ctx, '删除烘干结算单', o.no); return { ok: true };
}), { perm: 'grain.create' });

function cleanGrainAllocs(arr) {
  return (Array.isArray(arr) ? arr : []).filter(x => x && str(x.customerName, 60)).map(x => ({
    customerName: str(x.customerName, 60),
    partyId: str(x.partyId, 64),
    selfWeight: round3(Math.max(0, Number(x.selfWeight || 0))),
    ratio: round4(Math.max(0, Number(x.ratio || 0))),
    allocWeight: round3(Math.max(0, Number(x.allocWeight || 0))),
    unitPrice: round4(Math.max(0, Number(x.unitPrice || 0))),
    freightFee: round2(Math.max(0, Number(x.freightFee || 0))),
    otherFee: round2(Math.max(0, Number(x.otherFee || 0))),
    settleAmount: round2(Math.max(0, Number(x.settleAmount || 0))),
    outDate: str(x.outDate, 20),
    stationDate: str(x.stationDate, 20),
    diffWeight: round3(Number(x.diffWeight || 0)),
    confirmId: str(x.confirmId, 64),
    confirmNo: str(x.confirmNo, 40),
    outDocId: str(x.outDocId, 64),
    outDocNo: str(x.outDocNo, 40),
    note: str(x.note, 120)
  }));
}
/* ---------- 运输单据（独立结算司机运费并回写粮食入库/出库/退货单） ---------- */
function syncTransportToDoc(tr) {
  if (!tr || !tr.docId) return;
  const col = tr.docKind === 'return' ? 'grainReturns' : 'grainDocs';
  const doc = get(col, tr.docId);
  if (!doc) return;
  doc.transportId = tr.id; doc.transportNo = tr.no; doc.transportStatus = tr.status;
  if (tr.freightPayer) doc.freightPayer = tr.freightPayer;
  if (['已审核','部分结算','已结算'].includes(tr.status)) {
    if (tr.freightPayer === '公司支付') {
      doc.freightFee = 0;
      doc.companyFreightFee = tr.totalFee;
    } else {
      doc.freightFee = tr.totalFee;
      doc.companyFreightFee = 0;
    }
  }
  put(col, doc);
}
function saveGrainTransport(ctx, id, noTx) {
  const run = () => {
    const b = ctx.body || {}, old = id ? (get('grainTransports', id) || fail('运输单不存在', 404)) : null;
    if (old && (old.paid>0||old.status!=='待审核')) fail('仅待审核运输单可修改',409);
    const docKind = ['in', 'out', 'return'].includes(b.docKind) ? b.docKind : (old?.docKind || 'out');
    const docId = str(b.docId, 64) || old?.docId || '';
    const srcDoc = docId ? get(docKind === 'return' ? 'grainReturns' : 'grainDocs', docId) : null;
    const plateNo = str(b.plateNo, 24) || srcDoc?.plateNo || old?.plateNo || fail('请填写车牌号');
    const driver = str(b.driver, 40) || srcDoc?.driverName || old?.driver || '';
    const phone = str(b.phone, 30) || srcDoc?.driverPhone || old?.phone || '';
    const vehicleId = str(b.vehicleId, 64) || srcDoc?.vehicleId || old?.vehicleId || '';
    const grossWeight = round3(Math.max(0, Number(b.grossWeight != null ? b.grossWeight : (srcDoc?.grossWeight ?? old?.grossWeight ?? 0))));
    const tareWeight = round3(Math.max(0, Number(b.tareWeight != null ? b.tareWeight : (srcDoc?.tareWeight ?? old?.tareWeight ?? 0))));
    const weight = round3(Math.max(0, Number(b.weight != null ? b.weight : (srcDoc ? (srcDoc.returnWeight || srcDoc.rawNet || srcDoc.netWeight || 0) : (old?.weight || 0)))));
    const freightPayer = ['公司垫付', '客户自付', '公司支付', '无需运费'].includes(b.freightPayer) ? b.freightPayer : (['公司垫付', '客户自付', '公司支付', '无需运费'].includes(old?.freightPayer) ? old.freightPayer : (['公司垫付', '客户自付', '公司支付', '无需运费'].includes(srcDoc?.freightPayer) ? srcDoc.freightPayer : '公司垫付'));
    const feeMode = ['按吨', '按趟'].includes(b.feeMode) ? b.feeMode : (old?.feeMode || '按趟');
    const unitFee = round2(Math.max(0, Number(b.unitFee != null ? b.unitFee : (old?.unitFee || 0))));
    const baseFee = feeMode === '按吨' ? round2((weight / 1000) * unitFee) : unitFee;
    const otherFees = (Array.isArray(b.otherFees) ? b.otherFees : (old?.otherFees || [])).filter(x => x && str(x.name, 40)).map(x => ({ name: str(x.name, 40), amount: round2(Math.max(0, Number(x.amount || 0))) }));
    const otherFeeTotal = round2(otherFees.reduce((s, x) => s + x.amount, 0));
    const invoiceFee = round2(Math.max(0, Number(b.invoiceFee != null ? b.invoiceFee : (old?.invoiceFee || 0))));
    const totalFee = freightPayer === '无需运费' ? 0 : round2(baseFee + otherFeeTotal + invoiceFee);
    const attachments = Array.isArray(b.attachments) ? cleanPhotos(b.attachments) : (old?.attachments || []);
    const rec = {
      ...(old || { id: uid(), no: nextNo({ col: 'grainTransports', prefix: 'YS' }), status: '待审核', paid: 0, creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString() }),
      date: isDate(b.date) ? b.date : (old?.date || srcDoc?.date || today()),
      docKind, docId, docNo: srcDoc?.no || old?.docNo || '',
      vehicleId, plateNo, driver, phone, origin: str(b.origin, 120), destination: str(b.destination, 120), grossWeight, tareWeight, weight, feeMode, unitFee, baseFee, freightPayer,
      otherFees, otherFeeTotal, invoiceFee, totalFee, attachments,
      note: str(b.note, 300)
    };
    put('grainTransports', rec); syncTransportToDoc(rec);
    audit(ctx, old ? '修改运输单' : '新建运输单', `${rec.no} ${plateNo} ¥${totalFee}`);
    return rec;
  };
  return noTx ? run() : tx(run);
}
route('POST', '/api/grain-transports', ctx => grainCreateOnce(ctx,'grain-transport-create','grainTransports',nested=>saveGrainTransport(ctx,null,nested)), { perm: 'grain.create' });
route('PUT', '/api/grain-transports/:id', ctx => saveGrainTransport(ctx, ctx.params.id), { perm: 'grain.create' });
route('POST', '/api/grain-transports/:id/approve', ctx => tx(() => {
  const o = get('grainTransports', ctx.params.id) || fail('运输单不存在', 404);
  if (o.status !== '待审核') fail('仅待审核运输单可审核');
  o.status = '已审核'; o.approver = ctx.user.name; o.approvedAt = new Date().toISOString();
  put('grainTransports', o); syncTransportToDoc(o);
  audit(ctx, '审核运输单', `${o.no} ¥${o.totalFee}`); return o;
}), { perm: ctx => ctx.perms.has('grain.approve') ? 'grain.approve' : 'finance' });
route('POST', '/api/grain-transports/batch-pay', ctx => tx(() => {
  const b = ctx.body || {}, ids = Array.isArray(b.ids) ? [...new Set(b.ids.map(x => str(x, 64)).filter(Boolean))] : [];
  if (!ids.length) fail('请至少选择一张已审核运输单');
  const rows = ids.map(id => get('grainTransports', id) || fail('运输单不存在', 404));
  if (rows.some(o => !['已审核','部分结算'].includes(o.status))) fail('仅可结算「已审核」状态的运输单');
  const acct = pickAccount(b), payDate = isDate(b.date) ? b.date : today();
  let totalPaid = 0;
  for (const o of rows) {
    const amt = round2((o.totalFee || 0) - (o.paid || 0) - (o.roundOff || 0));
    if (amt < -0.001) fail('来源已收付金额发生变化', 409);
    const payAmt = Math.max(0, amt);
    if (payAmt > 0) {
      put('finance', { id: uid(), date: payDate, type: 'expense', category: o.freightPayer === '公司支付' ? '公司运营运费' : '粮食运费', amount: payAmt, account: acct.id, method: acct.kind, ref: o.no, note: `运输结算 · ${o.plateNo} ${o.driver || ''}（${o.freightPayer || '公司垫付'}，关联 ${o.docNo || '-'}）`, operator: ctx.user.name, ...(o.freightPayer === '公司支付' ? { operatingCost: true } : {}) });
      totalPaid = round2(totalPaid + payAmt);
    }
    o.paid = round2((o.paid || 0) + payAmt); o.remainingAmount = 0; o.status = '已结算'; o.payDate = payDate; o.payer = ctx.user.name;
    put('grainTransports', o); syncTransportToDoc(o);
  }
  audit(ctx, '批量结算运输单', `共 ${rows.length} 笔 ¥${totalPaid}`);
  return { count: rows.length, totalPaid, ids };
}), { perm: ctx => ctx.perms.has('grain.pay') ? 'grain.pay' : 'finance' });
route('POST', '/api/grain-transports/:id/pay', ctx => tx(() => {
  const o = get('grainTransports', ctx.params.id) || fail('运输单不存在', 404), b = ctx.body || {};
  if (!['已审核','部分结算'].includes(o.status)) fail('请先审核运输单后再支付给司机');
  const left = round2((o.totalFee || 0) - (o.paid || 0) - (o.roundOff || 0));
  if (!(left > 0)) fail('该运输单已结清，无需重复支付');
  const roundOffAmt = round2(Math.max(0, Number(b.roundOff ?? b.writeOff ?? 0)));
  if (!Number.isFinite(roundOffAmt) || roundOffAmt < 0) fail('抹零金额不正确');
  const amt = b.amount != null && b.amount !== '' ? round2(Number(b.amount)) : round2(Math.max(0, left - roundOffAmt));
  if (!Number.isFinite(amt) || amt < 0) fail('实付金额不能为负');
  const settled = round2(amt + roundOffAmt);
  if (!(settled > 0) || settled > left + 0.001) fail(`实付与抹零合计必须大于 0 且不超过未结余额 ${left}`);
  const acct = amt > 0 ? pickAccount(b) : null;
  const payDate = isDate(b.date) ? b.date : today();
  o.paid = round2((o.paid || 0) + amt);
  if (roundOffAmt > 0) o.roundOff = round2((o.roundOff || 0) + roundOffAmt);
  o.remainingAmount = round2(Math.max(0, left - settled));
  o.status = o.remainingAmount > 0.001 ? '部分结算' : '已结算';
  if (amt > 0) {
    put('finance', { id: uid(), date: payDate, type: 'expense', category: o.freightPayer === '公司支付' ? '公司运营运费' : '粮食运费', amount: amt, account: acct.id, method: acct.kind, ref: o.no, note: `运输结算 · ${o.plateNo} ${o.driver || ''}（${o.freightPayer || '公司垫付'}，关联 ${o.docNo || '-'}${roundOffAmt > 0 ? `，抹零 ¥${roundOffAmt.toFixed(2)}` : ''}）`, operator: ctx.user.name, ...(o.freightPayer === '公司支付' ? { operatingCost: true } : {}) });
  }
  o.payDate = payDate; o.payer = ctx.user.name;
  put('grainTransports', o); syncTransportToDoc(o);
  audit(ctx, '结算运输单', `${o.no} 实付¥${amt}${roundOffAmt > 0 ? ` 抹零¥${roundOffAmt}` : ''}`); return o;
}), { perm: ctx => ctx.perms.has('grain.pay') ? 'grain.pay' : 'finance' });
route('DELETE', '/api/grain-transports/:id', ctx => tx(() => {
  const o = get('grainTransports', ctx.params.id) || fail('运输单不存在', 404);
  if ((o.paid || 0) > 0 || (o.roundOff || 0) > 0 || o.status === '已结算') fail('已结算运输单不能删除');
  del('grainTransports', o.id); audit(ctx, '删除运输单', o.no); return { ok: true };
}), { perm: 'grain.create' });

/* ---------- 粮食退货模块（关联粮食出库单，按返仓过磅重入库并计算与原出库的损耗差值） ---------- */
route('POST', '/api/grain-returns', ctx => tx(() => {
  const b = ctx.body || {};
  const outDoc = get('grainDocs', str(b.outDocId, 64)) || fail('请选择要关联的粮食出库单', 404);
  if (outDoc.dir !== 'out' || outDoc.status === '已作废') fail('仅可关联有效的粮食出库单');
  const wh = b.wh && get('warehouses', b.wh) ? b.wh : (outDoc.wh || DEFAULT_WH);
  const grossWeight = round3(Math.max(0, Number(b.grossWeight || 0)));
  const tareWeight = round3(Math.max(0, Number(b.tareWeight || 0)));
  const returnWeight = b.returnWeight != null && b.returnWeight !== '' ? round3(Math.max(0, Number(b.returnWeight))) : round3(Math.max(0, grossWeight - tareWeight));
  if (!(returnWeight > 0)) fail('退货返回净重必须大于 0');
  grainReturnLimit(outDoc,returnWeight);
  activeGrain(outDoc.id);
  const outWeight = round3(+outDoc.netWeight || 0);
  const lossWeight = round3(outWeight - returnWeight);
  const photos = cleanPhotos(b.photos);
  const rec = {
    id: uid(), no: nextNo({ col: 'grainReturns', prefix: 'GT' }),
    date: isDate(b.date) ? b.date : today(),
    outDocId: outDoc.id, outDocNo: outDoc.no, outDate: outDoc.date,
    productId: outDoc.productId, productName: outDoc.productName, unit: outDoc.weightUnit || outDoc.unit || 'kg', wh,
    farmerName: outDoc.farmerName, stationName: outDoc.stationName || '',
    plateNo: str(b.plateNo, 24) || outDoc.plateNo || '', driverName: str(b.driverName, 40) || outDoc.driverName || '', driverPhone: str(b.driverPhone, 30) || outDoc.driverPhone || '',
    grossWeight, tareWeight, outWeight, returnWeight, lossWeight,
    reason: str(b.reason, 120) || '粮站拒收/扦样退货',
    ...(photos.length ? { photos } : {}),
    status: '待审核', note: str(b.note, 300),
    creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString()
  };
  put('grainReturns', rec);
  if (b.autoTransport && rec.plateNo && b.freightPayer !== '无需运费') {
    const tr = {
      id: uid(), no: nextNo({ col: 'grainTransports', prefix: 'YS' }), status: '待审核', paid: 0,
      date: rec.date, docKind: 'return', docId: rec.id, docNo: rec.no,
      vehicleId: outDoc.vehicleId || '', plateNo: rec.plateNo, driver: rec.driverName, phone: rec.driverPhone,
      grossWeight: rec.grossWeight, tareWeight: rec.tareWeight, weight: rec.returnWeight,
      feeMode: '按吨', unitFee: 0, baseFee: 0, otherFees: [], otherFeeTotal: 0, invoiceFee: 0, totalFee: 0,
      freightPayer: ['公司垫付', '客户自付', '公司支付', '无需运费'].includes(b.freightPayer) ? b.freightPayer : '公司垫付',
      attachments: [], note: `由退货单 ${rec.no} 自动生成`,
      creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString()
    };
    put('grainTransports', tr); syncTransportToDoc(tr);
    rec.transportId = tr.id; rec.transportNo = tr.no; rec.transportStatus = tr.status;
  }
  audit(ctx, '新建粮食退货单', `${rec.no} 关联${outDoc.no} 返回${returnWeight}kg 差值${lossWeight}kg`);
  return rec;
}), { perm: 'grain.create' });
route('POST', '/api/grain-returns/:id/approve', ctx => tx(() => {
  const o = get('grainReturns', ctx.params.id) || fail('粮食退货单不存在', 404);
  if (o.status !== '待审核') fail('仅待审核退货单可确认入库');
  const p = get('products', o.productId) || fail('粮食品种不存在');
  const outDoc = get('grainDocs', o.outDocId);
  grainReturnLimit(activeGrain(o.outDocId),o.returnWeight,o.id);
  const stockQty = grainQuantity(p, o.returnWeight, o.unit);
  const unitCost = outDoc?.unitCost || p.cost || 0;
  moveStock(ctx, p, stockQty, '粮食退货入库', o.no, o.stationName || o.farmerName, { price: unitCost, wh: o.wh, date: o.date });
  const sd = {
    id: uid(), no: nextNo(DOC.in), dir: 'in', type: '粮食退货入库', wh: o.wh, date: o.date, time: hhmm(),
    party: o.stationName || o.farmerName, handler: ctx.user.name,
    remark: `粮食退货单 ${o.no}（关联出库 ${o.outDocNo}；原出库 ${o.outWeight}${o.unit}，退回 ${o.returnWeight}${o.unit}，损耗差值 ${o.lossWeight}${o.unit}）`,
    srcOrderId: o.id, srcOrderNo: o.no, srcOrderKind: 'grainReturn',
    items: [{ productId: p.id, unit: p.unit || '', qty: stockQty, price: unitCost, note: `损耗差值 ${o.lossWeight}${o.unit}` }],
    status: '正常', creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString(), printCount: 0
  };
  put('stockDocs', sd);
  o.status = '已入库'; o.stockDocId = sd.id; o.stockDocNo = sd.no; o.stockQty = stockQty; o.approver = ctx.user.name; o.approvedAt = new Date().toISOString();
  put('grainReturns', o);
  if (outDoc) { outDoc.returnIds=[...new Set([...(outDoc.returnIds||[]),outDoc.returnDocId,o.id].filter(Boolean))]; outDoc.returnDocId = o.id; outDoc.returnDocNo = o.no; put('grainDocs', outDoc); }
  audit(ctx, '审核粮食退货入库', `${o.no} 入库 ${stockQty}${p.unit} 损耗差值 ${o.lossWeight}kg`);
  return o;
}), { perm: ctx => ctx.perms.has('grain.approve') ? 'grain.approve' : 'inv.approve' });
route('DELETE', '/api/grain-returns/:id', ctx => tx(() => {
  const o = get('grainReturns', ctx.params.id) || fail('粮食退货单不存在', 404);
  if (o.status !== '待审核') fail('已入库退货单不能直接删除');
  del('grainReturns', o.id); audit(ctx, '删除粮食退货单', o.no); return { ok: true };
}), { perm: 'grain.create' });

/* ---------- 粮站/客户确认单（双客户核算：公司同粮站 + 客户同公司；运费确认后方可关联，审核自动调库存差额） ---------- */
route('POST', '/api/grain-confirmations', ctx => tx(() => {
  const b = ctx.body || {};
  const confirmType = b.confirmType === 'customer' ? 'customer' : 'station';
  const outDoc = get('grainDocs', str(b.outDocId, 64)) || fail('请选择要关联的粮食出库单', 404);
  if (outDoc.dir !== 'out' || outDoc.status === '已作废') fail('仅可关联有效的粮食出库单');
  // 校验运费已确认（有已审核或已结算的运输单）
  const tr = list('grainTransports').find(t => t.docId === outDoc.id && ['已审核','部分结算','已结算'].includes(t.status));
  if (!tr) fail('请先在「运输单据」审核确认该出库单的运费后，再关联生成确认单', 409);
  // 校验不可重复关联同类确认单
  if (list('grainConfirmations').some(c => !c.isBatchBlend && c.outDocId === outDoc.id && c.confirmType === confirmType)) {
    fail(`该粮食出库单 ${outDoc.no} 已关联过${confirmType === 'station' ? '粮站' : '客户'}确认单，不能重复关联`, 409);
  }
  activeGrain(outDoc.id);
  const outWeight = round3(+outDoc.netWeight || 0);
  const stationWeight = round3(Math.max(0, Number(b.stationWeight || 0))) || outWeight;
  const diffWeight = round3(stationWeight - outWeight);
  const stationPrice = round4(Math.max(0, Number(b.stationPrice != null ? b.stationPrice : (outDoc.unitPrice || 0))));
  const freightFee = round2(b.freightFee != null ? Math.max(0, Number(b.freightFee)) : (tr.totalFee || 0));
  const freightPayer = tr.freightPayer || '公司垫付';
  const otherFee = round2(Math.max(0, Number(b.otherFee || 0)));
  const calcSettle = (aw, sp, ff, of) => freightPayer === '客户自付' ? round2(Math.max(0, aw * sp + ff - of)) : (freightPayer === '公司支付' || freightPayer === '无需运费') ? round2(Math.max(0, aw * sp - of)) : round2(Math.max(0, aw * sp - ff - of));
  let allocations = cleanGrainAllocs(b.allocations);
  if (!allocations.length) {
    if (outDoc.splits && outDoc.splits.length) {
      const sumSelf = outDoc.splits.reduce((s, x) => s + (+x.selfWeight || 0), 0) || outWeight;
      allocations = outDoc.splits.map(x => {
        const ratio = sumSelf > 0 ? round4((+x.selfWeight || 0) / sumSelf) : 0;
        const aw = round3(stationWeight * ratio);
        const ff = round2(freightFee * ratio);
        const of = round2(otherFee * ratio);
        return { customerName: x.customerName, partyId: x.customerId || '', selfWeight: round3(+x.selfWeight || 0), ratio, allocWeight: aw, unitPrice: stationPrice, freightFee: ff, otherFee: of, settleAmount: calcSettle(aw, stationPrice, ff, of), note: '' };
      });
    } else {
      const cname = confirmType === 'station' ? (outDoc.stationName || outDoc.farmerName) : outDoc.farmerName;
      allocations = [{ customerName: cname, partyId: confirmType === 'station' ? (outDoc.stationId || outDoc.partyId || '') : (outDoc.partyId || ''), selfWeight: outWeight, ratio: 1, allocWeight: stationWeight, unitPrice: stationPrice, freightFee, otherFee, settleAmount: calcSettle(stationWeight, stationPrice, freightFee, otherFee), note: '' }];
    }
  }
  grainPriceRows(allocations,freightPayer,stationWeight);
  const totalAmount = round2(allocations.reduce((s, a) => s + a.settleAmount, 0));
  const prepaidAmount = confirmType==='customer'?0:round2((+outDoc.paid || 0) + (!outDoc.paid && outDoc.deferredPayment ? (+outDoc.deferredPayment.amount || 0) : 0));
  const remainingAmount = round2(Math.max(0, totalAmount - prepaidAmount));
  const photos = cleanPhotos(b.photos);
  const rec = {
    id: uid(), no: nextNo({ col: 'grainConfirmations', prefix: 'QR' }),
    date: isDate(b.date) ? b.date : today(),
    confirmType,
    outDocId: outDoc.id, outDocNo: outDoc.no, outDate: outDoc.date,
    stationDate: isDate(b.stationDate) ? b.stationDate : today(),
    transportId: tr.id, transportNo: tr.no,
    productId: outDoc.productId, productName: outDoc.productName, unit: outDoc.weightUnit || outDoc.unit || 'kg', wh: outDoc.wh || DEFAULT_WH,
    customerName: outDoc.farmerName, stationName: outDoc.stationName || outDoc.farmerName,
    saleMode: outDoc.saleMode || (outDoc.splits && outDoc.splits.length ? 'mixed' : 'single'),
    outWeight, stationWeight, diffWeight, stationPrice, freightFee, otherFee,
    freightPayer, allocations, totalAmount, prepaidAmount, remainingAmount,
    ...(b.blendDeductWeight > 0 ? { blendDeductWeight: round3(Number(b.blendDeductWeight)), blendTargetName: str(b.blendTargetName, 60) } : {}),
    ...(photos.length ? { photos } : {}),
    status: '待审核', note: str(b.note, 300),
    creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString()
  };
  put('grainConfirmations', rec);
  audit(ctx, '新建粮食确认单', `${rec.no}（${confirmType === 'station' ? '公司同粮站' : '客户同公司'}）关联${outDoc.no} 差额${diffWeight}kg ¥${totalAmount}`);
  return rec;
}), { perm: 'grain.create' });
route('PUT', '/api/grain-confirmations/:id', ctx => tx(() => {
  const o = get('grainConfirmations', ctx.params.id) || fail('确认单不存在', 404), b = ctx.body || {};
  if (o.status !== '待审核') fail('仅待审核确认单可编辑');
  if (b.stationDate && isDate(b.stationDate)) o.stationDate = b.stationDate;
  if ('stationWeight' in b) { o.stationWeight = round3(Math.max(0, Number(b.stationWeight || 0))); o.diffWeight = round3(o.stationWeight - (o.outWeight || 0)); }
  if ('stationPrice' in b) o.stationPrice = round4(Math.max(0, Number(b.stationPrice || 0)));
  if ('freightFee' in b) o.freightFee = round2(Math.max(0, Number(b.freightFee || 0)));
  if ('otherFee' in b) o.otherFee = round2(Math.max(0, Number(b.otherFee || 0)));
  if (Array.isArray(b.allocations)) o.allocations = cleanGrainAllocs(b.allocations);
  if (Array.isArray(b.photos)) o.photos = cleanPhotos(b.photos);
  if ('note' in b) o.note = str(b.note, 300);
  const n=o.allocations.length;
  for(const [j,a] of o.allocations.entries()){
    const share=n===1?1:a.ratio;
    if('stationPrice' in b)a.unitPrice=o.stationPrice;
    if('stationWeight' in b)a.allocWeight=j===n-1?round3(o.stationWeight-sum(o.allocations.slice(0,j),x=>x.allocWeight)):round3(o.stationWeight*share);
    if('freightFee' in b)a.freightFee=round2(o.freightFee*share);
    if('otherFee' in b)a.otherFee=round2(o.otherFee*share);
  }
  grainPriceRows(o.allocations,o.freightPayer||get('grainTransports',o.transportId)?.freightPayer,o.stationWeight);
  o.totalAmount = round2((o.allocations || []).reduce((s, a) => s + a.settleAmount, 0));
  const outDocRef = get('grainDocs', o.outDocId);
  o.prepaidAmount = o.confirmType==='customer'?0:round2(+(outDocRef && outDocRef.paid) || o.prepaidAmount || 0);
  o.remainingAmount = round2(Math.max(0, o.totalAmount - o.prepaidAmount));
  put('grainConfirmations', o); audit(ctx, '修改粮食确认单', `${o.no} ¥${o.totalAmount}`); return o;
}), { perm: 'grain.create' });
route('POST', '/api/grain-confirmations/batch-blend', ctx => tx(() => {
  const b = ctx.body || {};
  const outDocIds = Array.isArray(b.outDocIds) ? [...new Set(b.outDocIds.map(x => str(x, 64)).filter(Boolean))] : [];
  if (!outDocIds.length) fail('请选择至少一张混合出库单');
  const confirmType = b.confirmType === 'station' ? 'station' : 'customer';
  const blendMode = b.blendMode === 'total' ? 'total' : (b.blendMode === 'perTruck' ? 'perTruck' : (confirmType === 'customer' ? 'total' : 'perTruck'));
  const totalBlendQty = round3(Math.max(0, Number(b.blendTotalQty || 0)));
  if (!(totalBlendQty > 0)) fail('请填写正数掺混总量');
  const blendTargetName = str(b.blendTargetName, 60) || '掺混对象B';
  const docs = outDocIds.map(oid => {
    activeGrain(oid);
    const outDoc = get('grainDocs', oid) || fail('粮食出库单不存在', 404);
    if (outDoc.dir !== 'out' || outDoc.status === '已作废') fail(`单据 ${outDoc.no} 不是有效出库单`);
    if (outDoc.saleMode !== 'mixed') fail(`出库单 ${outDoc.no} 不是混合出库单`);
    const tr = list('grainTransports').find(t => t.docId === outDoc.id && ['已审核', '部分结算', '已结算'].includes(t.status));
    if (!tr) fail(`出库单 ${outDoc.no} 尚未审核运输单运费`, 409);
    if (list('grainConfirmations').some(c => c.isBatchBlend && (c.outDocId === outDoc.id || (Array.isArray(c.outDocIds) && c.outDocIds.includes(outDoc.id))))) fail(`出库单 ${outDoc.no} 已关联批量掺混单`, 409);
    return { outDoc, tr };
  });
  const baseUnit = docs[0].outDoc.weightUnit || docs[0].outDoc.unit || 'kg';
  if (docs.some(x => (x.outDoc.weightUnit || x.outDoc.unit || 'kg') !== baseUnit)) fail('只可选择同一单位的混合出库单');

  if (blendMode === 'total') {
    const totalOutW = round3(docs.reduce((s, x) => s + (+x.outDoc.netWeight || 0), 0));
    const totalStationW = round3(docs.reduce((s, x) => s + Math.max(0, Number(b.stationWeightByDoc?.[x.outDoc.id] ?? x.outDoc.netWeight ?? 0)), 0));
    if (totalBlendQty > totalStationW) fail('掺混总量超过所选车辆总重');
    const netAfterBlend = round3(Math.max(0, totalStationW - totalBlendQty));
    const first = docs[0].outDoc, firstTr = docs[0].tr;
    const stationPrice = round4(Math.max(0, Number(b.stationPrice != null ? b.stationPrice : (first.unitPrice || 0))));
    const freightFee = round2(docs.reduce((s, x) => s + (x.tr.freightPayer === '公司支付' || x.tr.freightPayer === '无需运费' ? 0 : (x.tr.totalFee || 0)), 0));
    const freightPayer = firstTr.freightPayer || '公司垫付';
    const calcSettle = (aw, sp, ff) => freightPayer === '客户自付' ? round2(Math.max(0, aw * sp + ff)) : (freightPayer === '公司支付' || freightPayer === '无需运费') ? round2(Math.max(0, aw * sp)) : round2(Math.max(0, aw * sp - ff));
    const allocations = [
      { customerName: first.farmerName || first.stationName, partyId: first.partyId || first.stationId || '', selfWeight: totalOutW, ratio: totalStationW > 0 ? round4(netAfterBlend / totalStationW) : 1, allocWeight: netAfterBlend, unitPrice: stationPrice, freightFee, otherFee: 0, settleAmount: calcSettle(netAfterBlend, stationPrice, freightFee), note: `批量掺混总量扣减 ${blendTargetName} ${totalBlendQty}${baseUnit}（不强制分摊到每车）` },
      { customerName: blendTargetName, partyId: str(b.blendTargetId, 64), selfWeight: 0, ratio: totalStationW > 0 ? round4(totalBlendQty / totalStationW) : 0, allocWeight: totalBlendQty, unitPrice: stationPrice, freightFee: 0, otherFee: 0, settleAmount: round2(totalBlendQty * stationPrice), note: `批量掺混汇总（共 ${docs.length} 车）` }
    ];
    const totalAmount = round2(allocations.reduce((s, a) => s + a.settleAmount, 0));
    const rec = {
      id: uid(), no: nextNo({ col: 'grainConfirmations', prefix: 'CH' }),
      date: isDate(b.date) ? b.date : today(), confirmType, isBatchBlend: true, blendMode: 'total',
      outDocId: first.id, outDocNo: docs.map(x => x.outDoc.no).join('、'), outDocIds, outDocNos: docs.map(x => x.outDoc.no),
      outDate: first.date, stationDate: isDate(b.stationDate) ? b.stationDate : today(),
      transportId: firstTr.id, transportNo: docs.map(x => x.tr.no).join('、'),
      productId: first.productId, productName: first.productName, unit: baseUnit, wh: first.wh || DEFAULT_WH,
      customerName: first.farmerName, stationName: first.stationName || first.farmerName,
      saleMode: 'mixed', outWeight: totalOutW, stationWeight: totalStationW, diffWeight: round3(totalStationW - totalOutW),
      stationPrice, freightFee, otherFee: 0, blendDeductWeight: totalBlendQty, blendTargetName,
      freightPayer, allocations, totalAmount, prepaidAmount: 0, remainingAmount: totalAmount,
      status: '待审核', note: str(b.note, 300) || `批量掺混汇总（共 ${docs.length} 车，总量扣 ${blendTargetName} ${totalBlendQty}${baseUnit}）`,
      creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString()
    };
    put('grainConfirmations', rec);
    audit(ctx, '批量掺混生成汇总确认单', `${rec.no} 共 ${docs.length} 车，总量扣 ${blendTargetName} ${totalBlendQty}${baseUnit}`);
    return { count: 1, blendMode: 'total', blendTotalQty: totalBlendQty, items: [rec] };
  }

  const perTruckDeduct = outDocIds.length > 0 ? round3(totalBlendQty / outDocIds.length) : 0;
  const created = [];
  for (const [index, { outDoc, tr }] of docs.entries()) {
    const deduct = (Math.round(totalBlendQty * 1000 * (index + 1) / outDocIds.length) - Math.round(totalBlendQty * 1000 * index / outDocIds.length)) / 1000;
    const outWeight = round3(+outDoc.netWeight || 0);
    const stationWeight = round3(Math.max(0, Number(b.stationWeightByDoc?.[outDoc.id] ?? outWeight)));
    if (!Number.isFinite(stationWeight + deduct) || deduct > stationWeight) fail('分配量超过单车重量');
    const netAfterBlend = round3(Math.max(0, stationWeight - deduct));
    const stationPrice = round4(Math.max(0, Number(b.stationPrice != null ? b.stationPrice : (outDoc.unitPrice || 0))));
    const freightFee = tr.freightPayer === '公司支付' || tr.freightPayer === '无需运费' ? 0 : round2(tr.totalFee || 0);
    const freightPayer = tr.freightPayer || '公司垫付';
    const calcSettle = (aw, sp, ff) => freightPayer === '客户自付' ? round2(Math.max(0, aw * sp + ff)) : (freightPayer === '公司支付' || freightPayer === '无需运费') ? round2(Math.max(0, aw * sp)) : round2(Math.max(0, aw * sp - ff));
    const allocations = [
      { customerName: outDoc.stationName || outDoc.farmerName, partyId: outDoc.stationId || outDoc.partyId || '', selfWeight: outWeight, ratio: stationWeight > 0 ? round4(netAfterBlend / stationWeight) : 1, allocWeight: netAfterBlend, unitPrice: stationPrice, freightFee, otherFee: 0, settleAmount: calcSettle(netAfterBlend, stationPrice, freightFee), note: deduct > 0 ? `已按车均扣掺混 ${blendTargetName} ${deduct}${baseUnit}` : '' },
      ...(deduct > 0 ? [{ customerName: blendTargetName, partyId: str(b.blendTargetId, 64), selfWeight: 0, ratio: stationWeight > 0 ? round4(deduct / stationWeight) : 0, allocWeight: deduct, unitPrice: stationPrice, freightFee: 0, otherFee: 0, settleAmount: round2(deduct * stationPrice), note: `批量按 ${outDocIds.length} 车平均扣减` }] : [])
    ];
    const totalAmount = round2(allocations.reduce((s, a) => s + a.settleAmount, 0));
    const prepaidAmount = confirmType === 'customer' ? 0 : round2((+outDoc.paid || 0) + (!outDoc.paid && outDoc.deferredPayment ? (+outDoc.deferredPayment.amount || 0) : 0));
    const rec = {
      id: uid(), no: nextNo({ col: 'grainConfirmations', prefix: 'QR' }),
      date: isDate(b.date) ? b.date : today(), confirmType, isBatchBlend: true, blendMode: 'perTruck',
      outDocId: outDoc.id, outDocNo: outDoc.no, outDate: outDoc.date,
      stationDate: isDate(b.stationDate) ? b.stationDate : today(),
      transportId: tr.id, transportNo: tr.no,
      productId: outDoc.productId, productName: outDoc.productName, unit: baseUnit, wh: outDoc.wh || DEFAULT_WH,
      customerName: outDoc.farmerName, stationName: outDoc.stationName || outDoc.farmerName,
      saleMode: 'mixed', outWeight, stationWeight, diffWeight: round3(stationWeight - outWeight),
      stationPrice, freightFee, otherFee: 0, blendDeductWeight: deduct, blendTargetName,
      freightPayer, allocations, totalAmount, prepaidAmount, remainingAmount: round2(Math.max(0, totalAmount - prepaidAmount)),
      status: '待审核', note: str(b.note, 300) || `批量掺混确认（共 ${outDocIds.length} 车，车均扣 ${blendTargetName} ${deduct}${baseUnit}）`,
      creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString()
    };
    put('grainConfirmations', rec);
    created.push(rec);
  }
  audit(ctx, '批量掺混生成确认单', `共 ${created.length} 车，车均扣 ${blendTargetName} ${perTruckDeduct}${baseUnit}`);
  return { count: created.length, blendMode: 'perTruck', perTruckDeduct, items: created };
}), { perm: 'grain.create' });
route('POST', '/api/grain-confirmations/:id/approve', ctx => tx(() => {
  const o = get('grainConfirmations', ctx.params.id) || fail('确认单不存在', 404);
  if (o.status !== '待审核') fail('仅待审核确认单可审核');
  // 若粮站重量与自称出库重量存在差额，自动调整仓库库存并形成记录（同一出库单仅调一次）
  const outDoc = activeGrain(o.outDocId);
  if(list('grainConfirmations').some(c=>c.outDocId===o.outDocId&&c.status==='已审核'&&c.stationWeight!==o.stationWeight))fail('同一出库单的确认重量不一致',409);
  if (outDoc && !outDoc.diffAdjusted && Math.abs(o.diffWeight || 0) > 0.0001) {
    const p = get('products', o.productId);
    if (p) {
      // 粮站重 > 出库重（多出库了 diffWeight）→ 库存应多扣 -diffWeight；粮站重 < 出库重（少出库了）→ 库存补回 +|diffWeight|
      const adjKg = round3(-o.diffWeight);
      const adjQty = grainQuantity(p, Math.abs(adjKg), o.unit) * (adjKg >= 0 ? 1 : -1);
      moveStock(ctx, p, adjQty, '粮站差额调整', o.no, o.stationName || o.customerName, { wh: o.wh, date: o.stationDate || today() });
      const adjDoc = {
        id: uid(), no: nextNo(adjQty >= 0 ? DOC.in : DOC.out), dir: adjQty >= 0 ? 'in' : 'out', type: '粮站差额调整', wh: o.wh, date: o.stationDate || today(), time: hhmm(),
        party: o.stationName || o.customerName, handler: ctx.user.name,
        remark: `确认单 ${o.no}（出库 ${o.outDocNo} 自称 ${o.outWeight}${o.unit}，粮站 ${o.stationWeight}${o.unit}，差额 ${o.diffWeight}${o.unit}）`,
        srcOrderId: o.id, srcOrderNo: o.no, srcOrderKind: 'grainConfirm',
        items: [{ productId: p.id, unit: p.unit || '', qty: Math.abs(adjQty), price: outDoc.unitCost || p.cost || 0 }],
        status: '正常', creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString(), printCount: 0
      };
      put('stockDocs', adjDoc);
      o.adjStockDocId = adjDoc.id; o.adjStockDocNo = adjDoc.no;
      outDoc.diffAdjusted = true; outDoc.adjStockDocId = adjDoc.id; outDoc.adjStockDocNo = adjDoc.no;
      put('grainDocs', outDoc);
    }
  }
  o.status = '已审核'; o.approver = ctx.user.name; o.approvedAt = new Date().toISOString();
  put('grainConfirmations', o); audit(ctx, '审核粮食确认单', `${o.no} 差额${o.diffWeight}${o.unit}`); return o;
}), { perm: ctx => ctx.perms.has('grain.approve') ? 'grain.approve' : 'finance' });
route('DELETE', '/api/grain-confirmations/:id', ctx => tx(() => {
  const o = get('grainConfirmations', ctx.params.id) || fail('确认单不存在', 404);
  if (o.status !== '待审核') fail('已审核确认单不能删除');
  del('grainConfirmations', o.id); audit(ctx, '删除粮食确认单', o.no); return { ok: true };
}), { perm: 'grain.create' });

route('POST', '/api/grain-settlements', ctx => tx(() => {
  const b = ctx.body || {};
  const confirmationIds = Array.isArray(b.confirmationIds) ? [...new Set(b.confirmationIds.map(x => str(x, 64)).filter(Boolean))] : [];
  const docIds = Array.isArray(b.docIds) ? [...new Set(b.docIds.map(x => str(x, 64)).filter(Boolean))] : [];
  if (!confirmationIds.length && !docIds.length) fail('请至少选择一张已审核确认单或粮食过磅单');
  if(confirmationIds.length&&docIds.length)fail('请选择一种结算来源');
  let dir = 'out', docNos = [], confirmNos = [], allocations = cleanGrainAllocs(b.allocations), stationWeight = round3(Math.max(0, Number(b.stationWeight || 0))), stationPrice = round4(Math.max(0, Number(b.stationPrice || 0)));
  const deductPct = round2(Math.max(0, Math.min(99, Number(b.deductPct || 0))));
  let fallbackTotal = 0, usedDocIds = docIds;
  if (confirmationIds.length) {
    const confs = confirmationIds.map(id => get('grainConfirmations', id) || fail('确认单不存在', 404));
    if (confs.some(c => c.status !== '已审核')) fail('仅可汇总结算「已审核」状态的确认单', 409);
    confirmNos = confs.map(c => c.no);
    usedDocIds = [...new Set(confs.map(c => c.outDocId).filter(Boolean))];
    docNos = [...new Set(confs.map(c => c.outDocNo).filter(Boolean))];
    dir = confs[0].confirmType === 'customer' ? 'in' : 'out';
    if(allocations.some(a=>!confirmationIds.includes(a.confirmId)))fail('分摊与来源确认单不符');
    if (!allocations.length) {
      allocations = confs.flatMap(c => (c.allocations || []).map(a => ({ ...a, outDate: c.outDate, stationDate: c.stationDate, diffWeight: round3((+a.allocWeight || 0) - (+a.selfWeight || 0)), confirmId: c.id, confirmNo: c.no, outDocId: c.outDocId, outDocNo: c.outDocNo })));
    }
    if (!stationWeight) stationWeight = round3(confs.reduce((s, c) => s + (+c.stationWeight || 0), 0));
    if (!stationPrice) stationPrice = confs[0].stationPrice || 0;
    fallbackTotal = round2(confs.reduce((s, c) => s + (+c.totalAmount || 0), 0));
  } else {
    const docs = docIds.map(id => get('grainDocs', id) || fail('关联粮食单不存在', 404));
    dir = docs[0].dir === 'out' ? 'out' : 'in';
    docNos = docs.map(d => d.no);
    if (!stationWeight) stationWeight = round3(docs.reduce((s, d) => s + (+d.netWeight || 0), 0));
    fallbackTotal = round2(docs.reduce((s, d) => s + (+d.totalAmount || 0), 0));
  }
  if(!confirmationIds.length&&allocations.some(a=>a.confirmId||a.outDocId&&!docIds.includes(a.outDocId)))fail('分摊与来源不符');
  grainPriceRows(allocations,null,round3(stationWeight*(1-deductPct/100)));
  const totalAmount = allocations.length
    ? round2(allocations.reduce((s, a) => s + a.settleAmount, 0))
    : round2(stationWeight * (1 - deductPct / 100) * stationPrice) || fallbackTotal;
  const prepaidAmount=round2(sum(usedDocIds,id=>{const d=activeGrain(id);return d.dir===dir?Number(d.paid||0):0}));
  const remainingAmount = round2(Math.max(0, totalAmount - prepaidAmount));
  const photos = cleanPhotos(b.photos);
  const rec = {
    id: uid(), no: nextNo({ col: 'grainSettlements', prefix: 'LS' }),
    date: isDate(b.date) ? b.date : today(), dir,
    title: str(b.title, 80) || `${dir === 'out' ? '粮站销售' : '客户收购'}汇总结算单（${confirmationIds.length || usedDocIds.length}笔）`,
    docIds: usedDocIds, docNos,
    ...(confirmationIds.length ? { confirmationIds, confirmNos } : {}),
    stationWeight, stationPrice, deductPct, allocations, totalAmount, prepaidAmount, remainingAmount, paid: 0,
    ...(photos.length ? { photos } : {}),
    status: '待审核', note: str(b.note, 300),
    creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString()
  };
  grainSourceCheck(rec); if(!(remainingAmount>0))fail('没有待结算余额',409);
  put('grainSettlements', rec); audit(ctx, '新建粮食预结算单', `${rec.no} ¥${totalAmount}`); return rec;
}), { perm: 'grain.pay' });
route('PUT', '/api/grain-settlements/:id', ctx => tx(() => {
  const o = get('grainSettlements', ctx.params.id) || fail('粮食结算单不存在', 404), b = ctx.body || {};
  if (o.status !== '待审核') fail('仅待审核预结算单可编辑修改');
  if ('title' in b && str(b.title, 80)) o.title = str(b.title, 80);
  const oldWeight=o.stationWeight,oldPrice=o.stationPrice,oldDeduct=o.deductPct;
  if ('stationWeight' in b) o.stationWeight = round3(Math.max(0, Number(b.stationWeight || 0)));
  if ('stationPrice' in b) o.stationPrice = round4(Math.max(0, Number(b.stationPrice || 0)));
  if ('deductPct' in b) o.deductPct = round2(Math.max(0, Math.min(99, Number(b.deductPct || 0))));
  if (Array.isArray(b.allocations)) o.allocations = cleanGrainAllocs(b.allocations);
  if (Array.isArray(b.photos)) o.photos = cleanPhotos(b.photos);
  if ('note' in b) o.note = str(b.note, 300);
  const w=round3(o.stationWeight*(1-o.deductPct/100));
  if(o.allocations?.length){
    for(const [j,a] of o.allocations.entries()){
      if(oldPrice!==o.stationPrice)a.unitPrice=o.stationPrice;
      if(oldWeight!==o.stationWeight||oldDeduct!==o.deductPct)a.allocWeight=j===o.allocations.length-1?round3(w-sum(o.allocations.slice(0,j),x=>x.allocWeight)):round3(w*a.ratio);
    }
    grainPriceRows(o.allocations,null,w);
  }
  o.totalAmount = o.allocations && o.allocations.length
    ? round2(o.allocations.reduce((s, a) => s + a.settleAmount, 0))
    : round2(o.stationWeight * (1 - (o.deductPct || 0) / 100) * (o.stationPrice || 0));
  grainSourceCheck(o);o.remainingAmount=round2(o.totalAmount-o.prepaidAmount);if(!(o.remainingAmount>0))fail('没有待结算余额');delete o.signature;
  put('grainSettlements', o); audit(ctx, '修改粮食预结算单', `${o.no} ¥${o.totalAmount}`); return o;
}), { perm: 'grain.pay' });
route('POST', '/api/grain-settlements/:id/approve', ctx => tx(() => {
  const o = get('grainSettlements', ctx.params.id) || fail('粮食结算单不存在', 404);
  if (o.status !== '待审核') fail('仅待审核预结算单可审核');
  grainSourceCheck(o);
  o.status = '已审核'; o.approver = ctx.user.name; o.approvedAt = new Date().toISOString();
  put('grainSettlements', o); audit(ctx, '审核粮食结算单', o.no); return o;
}), { perm: ctx => ctx.perms.has('grain.approve') ? 'grain.approve' : 'finance' });
route('PUT', '/api/grain-settlements/:id/signature', ctx => tx(() => {
  const o = get('grainSettlements', ctx.params.id) || fail('粮食结算单不存在', 404);
  const sigs = cleanPhotos([(ctx.body || {}).signature]);
  if (!sigs.length) fail('请先手写签字');
  o.signature = sigs[0]; o.signedAt = new Date().toISOString(); o.signedBy = ctx.user.name;
  put('grainSettlements', o); audit(ctx, '粮食结算单签字', o.no); return o;
}), { perm: 'grain.pay' });
route('POST', '/api/grain-settlements/:id/pay', ctx => tx(() => {
  const o = get('grainSettlements', ctx.params.id) || fail('粮食结算单不存在', 404), b = ctx.body || {};
  if (!['已审核','部分结算'].includes(o.status)) fail('请先由会计审核后再收/付款');
  const acct = pickAccount(b);
  grainSourceCheck(o);const amt=grainPayment(o,b.amount,round2(o.totalAmount-o.prepaidAmount));
  put('finance', { id: uid(), date: isDate(b.date) ? b.date : today(), type: o.dir === 'out' ? 'income' : 'expense', category: o.dir === 'out' ? '粮食销售' : '农产品收购', amount: amt, account: acct.id, method: acct.kind, ref: o.no, note: `粮食汇总结算 · ${o.title}`, operator: ctx.user.name });
  // 同步核销关联粮食单据的已付/已收金额，确保客户/供应商往来余额与粮食结算台实时一致
  let left = amt;
  // Keep legacy allocations untouched. Record actual source offsets from the first payment.
  if (!o.appliedAmount) o.appliedByDoc = {};
  for (const did of (o.docIds || [])) {
    if (left <= 0.001) break;
    const gd = get('grainDocs', did);
    if (!gd || gd.dir!==o.dir || gd.status === '已作废') continue;
    const pre = (+gd.paid || 0) + (!gd.paid && gd.deferredPayment ? (+gd.deferredPayment.amount || 0) : 0);
    const unpaid = round2(Math.max(0, (+gd.totalAmount || 0) - pre));
    if (unpaid <= 0) continue;
    const take = round2(Math.min(unpaid, left));
    gd.paid = round2((+gd.paid || 0) + take);
    if (o.appliedByDoc) o.appliedByDoc[did] = round2((o.appliedByDoc[did] || 0)+take);
    gd.settlementNo = o.no;
    put('grainDocs', gd);
    left = round2(left - take);
  }
  o.appliedAmount=round2((o.appliedAmount||0)+amt-left);
  const matching=o.docIds.map(id=>get('grainDocs',id)).filter(d=>d.dir===o.dir);
  o.settlementDifference=matching.length?round2(o.paid-o.appliedAmount):0;
  if(o.status==='已结算')for(const d of matching){
    // Keep the original invoice amount and actual payment separate from negotiated reductions.
    const adjustment=round2(d.totalAmount-(d.paid||0));
    if(adjustment>0){
      d.settlementReduction=adjustment;d.settlementNo=o.no;
      o.settlementDifference=round2(o.settlementDifference-adjustment);put('grainDocs',d);
    }
  }
  o.payDate=today();o.payer=ctx.user.name;
  put('grainSettlements', o); audit(ctx, '粮食汇总结算收付', `${o.no} ¥${amt}`); return o;
}), { perm: ctx => ctx.perms.has('grain.pay') ? 'grain.pay' : 'finance' });
route('DELETE', '/api/grain-settlements/:id', ctx => tx(() => {
  const o = get('grainSettlements', ctx.params.id) || fail('粮食结算单不存在', 404);
  if (o.paid>0 || o.status === '已结算') fail('已结算单据不能删除');
  del('grainSettlements', o.id); audit(ctx, '删除粮食结算单', o.no); return { ok: true };
}), { perm: 'grain.pay' });

/* ---------- #8 合同管理（模板 + 合同台账，支持关联销售/采购/粮食单） ---------- */
const contractPerm = ctx => ['sales', 'purchase', 'grain.contract', 'finance'].find(k => ctx.perms.has(k)) || 'sales';
const CONTRACT = { col: 'contracts', prefix: 'HT', title: '合同' };
route('POST', '/api/contract-tpls', ctx => tx(() => {
  const b = ctx.body || {}, name = str(b.name, 60) || fail('请填写合同模板名称');
  const rec = { id: uid(), name, kind: str(b.kind, 30) || '通用合同', body: String(b.body || '').slice(0, 20000), createdAt: new Date().toISOString() };
  put('contractTpls', rec); audit(ctx, '新建合同模板', name); return rec;
}), { perm: contractPerm });
route('PUT', '/api/contract-tpls/:id', ctx => tx(() => {
  const o = get('contractTpls', ctx.params.id) || fail('模板不存在', 404), b = ctx.body || {};
  Object.assign(o, { name: str(b.name, 60) || o.name, kind: str(b.kind, 30) || o.kind, body: b.body != null ? String(b.body).slice(0, 20000) : o.body });
  put('contractTpls', o); audit(ctx, '修改合同模板', o.name); return o;
}), { perm: contractPerm });
route('DELETE', '/api/contract-tpls/:id', ctx => tx(() => {
  const o = get('contractTpls', ctx.params.id) || fail('模板不存在', 404);
  del('contractTpls', o.id); audit(ctx, '删除合同模板', o.name); return { ok: true };
}), { perm: contractPerm });
function canSeeContractKind(kind, ctx) {
  if (ctx.user.role === 'admin' || ctx.perms.has('finance')) return true;
  if (kind === '销售合同') return ctx.perms.has('sales');
  if (kind === '采购合同') return ctx.perms.has('purchase');
  if (kind === '粮食购销合同') return ctx.perms.has('grain.contract');
  return ['sales', 'purchase', 'grain.contract', 'finance'].some(k => ctx.perms.has(k));
}
function canSeeContract(o, ctx) {
  if (!o) return false;
  if (!canSeeContractKind(o.kind, ctx)) return false;
  if (!allParties(ctx)) {
    if (o.partyType === 'customer' && o.partyId) {
      const c = get('customers', o.partyId);
      if (c && !canSeeCustomer(c, ctx) && o.creatorId !== ctx.user.id) return false;
    } else if (o.kind === '销售合同' && o.creatorId && o.creatorId !== ctx.user.id) {
      return false;
    }
  }
  return true;
}
function saveContract(ctx, id, noTx = false) {
  const run = () => {
    const b = ctx.body || {}, old = id ? (get('contracts', id) || fail('合同不存在', 404)) : null;
    if(old?.sourceSnapshot){if(ctx.body.version!==old.version)fail('合同已变化',409);if(old.status!=='草稿'&&b.status==='草稿')fail('已生效合同不能退回草稿，请另建修订版',409);if(old.status!=='草稿' && (ctx.body.content!==old.content || Number(ctx.body.amount)!==old.amount || ctx.body.orderId!==old.orderId))fail('执行中合同内容不可覆盖，请另建修订版',409);}
    if (old && !canSeeContract(old, ctx)) fail('无权修改该合同', 403);
    const title = str(b.title, 100) || fail('请填写合同标题');
    const kind = ['销售合同', '采购合同', '粮食购销合同', '通用合同'].includes(b.kind) ? b.kind : '通用合同';
    if (!canSeeContractKind(kind, ctx)) fail(`没有权限创建或修改「${kind}」`, 403);
    const partyType = ['customer', 'supplier'].includes(b.partyType) ? b.partyType : (old?.partyType || '');
    const partyId = str(b.partyId ?? old?.partyId, 64);
    const partyRec = partyId ? get(partyType === 'supplier' ? 'suppliers' : 'customers', partyId) : null;
    if (partyRec && partyType === 'customer' && !canSeeCustomer(partyRec, ctx)) fail('只能为自己负责的客户签订合同', 403);
    const partyName = str(b.partyName, 100) || (partyRec ? partyRec.name : '') || fail('请填写对方单位 / 姓名');
    const orderKind = ['sales', 'purchase', 'grain'].includes(b.orderKind) ? b.orderKind : '';
    const orderId = str(b.orderId, 64);
    const orderRec = orderKind && orderId ? get(orderKind === 'grain' ? 'grainDocs' : ORD[orderKind].col, orderId) : null;
    const amount = round2(Math.max(0, Number(b.amount || 0)));
    const base = old || { id: uid(), no: nextNo(CONTRACT), createdAt: new Date().toISOString(), creator: ctx.user.name, creatorId: ctx.user.id };
    const rawContent = String(b.content || '').slice(0, 20000);
    const content = rawContent.replace(/\{\{合同编号\}\}/g, base.no).replace(/(合同编号[：:]\s*)自动生成/g, '$1' + base.no);
    const rec = {
      ...base,
      timing:['before','after','external'].includes(b.timing)?b.timing:old?.timing||(!orderRec?'external':'after'),
      title, kind, category: str(b.category, 40) || (old && old.category) || kind,
      partyType, partyId: partyRec ? partyRec.id : '', partyName,
      orderKind: orderRec ? orderKind : '', orderId: orderRec ? orderRec.id : '', orderNo: orderRec ? orderRec.no : '',
      amount, date: isDate(b.date) ? b.date : (old ? old.date : today()),
      startDate: isDate(b.startDate) ? b.startDate : '', endDate: isDate(b.endDate) ? b.endDate : '',
      status: ['草稿', '执行中', '已完成', '已终止'].includes(b.status) ? b.status : (old ? old.status : '执行中'),
      tplId: str(b.tplId, 64), content, note: str(b.note, 300)
    };
    if(rec.sourceSnapshot)rec.contentHash=gap.hash(rec.content);
    put('contracts', rec); audit(ctx, old ? '修改合同' : '新建合同', `${rec.no} ${rec.title}`); return gap?gap.maskContract(ctx,rec):rec;
  };
  return noTx ? run() : tx(run);
}
route('POST', '/api/contracts', ctx => saveContract(ctx, null), { perm: contractPerm });
route('PUT', '/api/contracts/:id', ctx => saveContract(ctx, ctx.params.id), { perm: contractPerm });
route('POST', '/api/contracts/:id/files', ctx => {
  const { buf, mime, name } = parseDocFileUpload(ctx.body,AGRI.documentLimits('contracts').maxFileBytes);
  return tx(() => {
    const o = get('contracts', ctx.params.id) || fail('合同不存在', 404);
    if (!canSeeContract(o, ctx)) fail('无权操作该合同', 403);
    const files = Array.isArray(o.files) ? o.files : [];
    if (files.length >= 6) fail('每份合同最多上传 6 个附件');
    const k = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    db.prepare('INSERT OR REPLACE INTO images (id, mime, data, updated_at) VALUES (?, ?, ?, ?)').run(`ct_${o.id}_${k}`, mime, buf, new Date().toISOString());
    o.files = [...files, { key: k, name, mime, size: buf.length }];
    put('contracts', o); audit(ctx, '上传合同附件', `${o.no} ${name}`);
    return { files: o.files };
  });
}, { perm: contractPerm });
route('DELETE', '/api/contracts/:id/files/:k', ctx => tx(() => {
  const o = get('contracts', ctx.params.id) || fail('合同不存在', 404);
  if (!canSeeContract(o, ctx)) fail('无权操作该合同', 403);
  const k = str(ctx.params.k, 40);
  if (!(o.files || []).some(f => f.key === k)) fail('附件不存在', 404);
  db.prepare('DELETE FROM images WHERE id = ?').run(`ct_${o.id}_${k}`);
  o.files = (o.files || []).filter(f => f.key !== k);
  put('contracts', o); audit(ctx, '删除合同附件', o.no);
  return { files: o.files };
}), { perm: contractPerm });
route('GET', '/api/contracts/:id/files/:k', ctx => {
  const o = get('contracts', ctx.params.id) || fail('合同不存在', 404);
  if (!canSeeContract(o, ctx)) fail('无权查看该合同附件', 403);
  const k = str(ctx.params.k, 40);
  const f = (o.files || []).find(x => x.key === k);
  if (!f) fail('附件不存在', 404);
  const row = db.prepare('SELECT mime, data FROM images WHERE id = ?').get(`ct_${o.id}_${k}`) || fail('附件已丢失', 404);
  const dispName = encodeURIComponent(String(f.name || 'contract-attachment').replace(/[\r\n]+/g, ' '));
  return { [RAW]: { type: row.mime, body: Buffer.from(row.data), headers: { 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': `inline; filename*=UTF-8''${dispName}` } } };
}, { perm: contractPerm });
route('DELETE', '/api/contracts/:id', ctx => tx(() => {
  const o = get('contracts', ctx.params.id) || fail('合同不存在', 404);
  if (!canSeeContract(o, ctx)) fail('无权删除该合同', 403);
  if(list('contractConfirmations').some(x=>x.contractId===o.id))fail('已有实际业务确认单，请保留合同台账，结束履约可改为已完成或已终止',409);
  del('contracts', o.id); audit(ctx, '删除合同', o.no); return { ok: true };
}), { perm: contractPerm });

/* ---------- #9 人事考勤打卡 / 奖惩 & 按月自动生成工资表（支持临工代表代领） ---------- */
function visiblePayroll(ctx, p) {
  if (ctx.perms.has('hr')) return p;
  return { ...p, items: (p.items || []).map(({idCard, ...row}) => row) };
}
function saveAttendance(ctx, id) {
  return tx(() => {
    const b = ctx.body || {}, old = id ? (get('attendance', id) || fail('考勤记录不存在', 404)) : null;
    const emp = get('employees', str(b.empId, 64)) || fail('请选择员工');
    const date=b.date??old?.date??today();
    if(!isDate(date))fail('请选择有效的打卡日期');
    if(emp.joinDate&&date<emp.joinDate)fail('考勤日期不能早于入职日');
    const days = round2(Math.max(0, Math.min(31, Number(b.days ?? 1))));
    const overtime = round2(Math.max(0, Number(b.overtime || 0)));
    const bonus = round2(Math.max(0, Number(b.bonus || 0)));
    const fine = round2(Math.max(0, Number(b.fine || 0)));
    const rec = {
      ...(old || { id: uid(), createdAt: new Date().toISOString(), creator: ctx.user.name }),
      empId: emp.id, empName: emp.name, dept: emp.dept || '', date, days, overtime, bonus, fine, note: str(b.note, 200)
    };
    put('attendance', rec); audit(ctx, old ? '修改考勤' : '考勤打卡', `${emp.name} ${date} ${days}天`); return rec;
  });
}
route('POST', '/api/attendance', ctx => saveAttendance(ctx, null), { perm: 'hr' });
function batchAttendance(ctx) {
  const b = ctx.body || {}, date = b.date;
  if (!isDate(date)) fail('请选择有效的打卡日期');
  const rows = Array.isArray(b.items) ? b.items : (Array.isArray(b.empIds) ? b.empIds.map(empId => ({...b, empId})) : []);
  if (!rows.length) fail('请至少选择一名员工');
  if (rows.length > 500) fail('单次批量打卡最多 500 人');
  const seen = new Set();
  const prior = new Set(list('attendance').filter(a => a.date === date && a.days > 0 && !a.farmLogId).map(a => a.empId));
  const items = rows.map((row, i) => {
    const emp = get('employees', str(row?.empId,64)) || fail(`第 ${i+1} 行员工无效`);
    if(emp.joinDate&&date<emp.joinDate)fail(emp.name+' 考勤日期不能早于入职日');
    if (seen.has(emp.id)) fail(`${emp.name} 重复勾选`,409);
    seen.add(emp.id);
    function field(k, label, max = Infinity) {
      const v = row[k] === undefined ? (k === 'days' ? 1 : 0) : row[k];
      const n = Number(v);
      if (!['number','string'].includes(typeof v) || !String(v).trim() || !Number.isSafeInteger(Math.round(n*100)) || n < 0 || n > max)
        fail(`${emp.name} 的${label}无效`);
      return round2(n);
    }
    const days = field('days','出勤天数',31), overtime = field('overtime','加班费');
    const bonus = field('bonus','奖金'), fine = field('fine','罚款');
    if (days && prior.has(emp.id)) fail(`${emp.name} 当日已有出勤，请取消勾选或通过单人考勤补录`,409);
    return {id:uid(), createdAt:new Date().toISOString(), creator:ctx.user.name,
      empId:emp.id, empName:emp.name, dept:emp.dept || '', date, days, overtime, bonus, fine, note:str(row.note,200)};
  });
  for (const item of items) put('attendance',item);
  audit(ctx, '批量考勤打卡', `${date} 共 ${items.length} 人`);
  return {count:items.length, items};
}
route('POST', '/api/attendance/batch', ctx => ctx.body?.idempotencyKey
  ? gap.request(ctx,'attendance-batch',()=>batchAttendance(ctx))
  : tx(()=>batchAttendance(ctx)), { perm: 'hr' });
route('PUT', '/api/attendance/:id', ctx => saveAttendance(ctx, ctx.params.id), { perm: 'hr' });
route('DELETE', '/api/attendance/:id', ctx => tx(() => {
  const o = get('attendance', ctx.params.id) || fail('考勤记录不存在', 404);
  del('attendance', o.id); audit(ctx, '删除考勤', `${o.empName} ${o.date}`); return { ok: true };
}), { perm: 'hr' });
/* ---------- #196 请假申请与审批 ---------- */
const LEAVE_TYPES = ['事假', '病假', '年假', '调休', '婚产假', '其他'];
route('POST', '/api/leaves', ctx => tx(() => {
  if(!enabledModules().includes('hr')) fail('人事模块未启用',403);
  const b = ctx.body || {};
  const emp = b.empId ? get('employees', str(b.empId, 64)) : list('employees').find(e => e.userId === ctx.user.id);
  if (b.empId && !emp) fail('请假员工不存在',404);
  if (!ctx.perms.has('hr') && (emp && emp.userId !== ctx.user.id || b.empName && b.empName !== ctx.user.name)) fail('只能为本人提交请假',403);
  const empId = emp ? emp.id : '';
  const empName = emp ? emp.name : (str(b.empName, 40) || ctx.user.name);
  const type = LEAVE_TYPES.includes(b.type) ? b.type : '事假';
  const startDate=b.startDate??today(),endDate=b.endDate??startDate;
  if(!isDate(startDate)||!isDate(endDate)||endDate<startDate)fail('请核对请假起止日期');
  if(emp?.joinDate&&startDate<emp.joinDate)fail('请假不能早于入职日');
  const spanDays=(Date.parse(endDate)-Date.parse(startDate))/86400000+1;
  const days=Number(b.days??spanDays);
  if(!Number.isFinite(days)||days<0.5||days>spanDays||round2(days)!==days)fail('请假天数须在半天和起止日期总天数之间');
  const rec = {
    id: uid(), no:nextNo({prefix:'QJ',col:'leaves'}),
    empId, empName, dept: emp ? (emp.dept || '') : '', type, startDate, endDate, days,
    reason: str(b.reason, 300) || fail('请填写请假事由'),
    status: '待审批', creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString()
  };
  put('leaves', rec); audit(ctx, '提交请假申请', `${empName} ${type} ${days}天`); return rec;
}));
route('POST', '/api/leaves/:id/approve', ctx => tx(() => {
  const o = get('leaves', ctx.params.id) || fail('请假单不存在', 404);
  if (o.status !== '待审批') fail('该请假单已处理');
  if(o.creatorId===ctx.user.id||o.empId&&get('employees',o.empId)?.userId===ctx.user.id)fail('请由其他人事人员审批本人申请',403);
  o.status = '已批准'; o.approver = ctx.user.name; o.approvedAt = new Date().toISOString(); o.approveNote = str((ctx.body || {}).note, 200);
  put('leaves', o); audit(ctx, '批准请假', `${o.empName} ${o.type} ${o.days}天`); return o;
}), { perm: 'hr' });
route('POST', '/api/leaves/:id/reject', ctx => tx(() => {
  const o = get('leaves', ctx.params.id) || fail('请假单不存在', 404);
  if (o.status !== '待审批') fail('该请假单已处理');
  if(o.creatorId===ctx.user.id||o.empId&&get('employees',o.empId)?.userId===ctx.user.id)fail('请由其他人事人员审批本人申请',403);
  o.status = '已驳回'; o.approver = ctx.user.name; o.approvedAt = new Date().toISOString(); o.approveNote = str((ctx.body || {}).note, 200);
  put('leaves', o); audit(ctx, '驳回请假', `${o.empName} ${o.type} ${o.days}天`); return o;
}), { perm: 'hr' });
route('DELETE', '/api/leaves/:id', ctx => tx(() => {
  const o = get('leaves', ctx.params.id) || fail('请假单不存在', 404);
  if (!ctx.perms.has('hr') && !(o.creatorId === ctx.user.id && o.status === '待审批')) fail('无权删除该请假单', 403);
  del('leaves', o.id); audit(ctx, '删除请假单', `${o.empName} ${o.startDate}`); return { ok: true };
}));
route('POST', '/api/payrolls/generate', ctx => tx(() => {
  const b = ctx.body || {};
  const pStart = str(b.periodStart, 10), pEnd = str(b.periodEnd, 10);
  const customRange = !!(pStart && pEnd);
  let month = str(b.month, 7), rangeStart = '', rangeEnd = '', periodKey = '', periodLabel = '';
  if (customRange) {
    if (!isDate(pStart) || !isDate(pEnd) || pStart > pEnd) fail('工资周期起止日期不正确，应为有效的 YYYY-MM-DD 且开始不晚于结束');
    rangeStart = pStart; rangeEnd = pEnd;
    month = pStart.slice(0, 7);
    periodKey = `${pStart}~${pEnd}`;
    periodLabel = `${pStart} 至 ${pEnd}`;
  } else {
    if (!isDate(month + '-01')) fail('月份格式应为有效的 YYYY-MM');
    rangeStart = month + '-01'; rangeEnd = month + '-31';
    periodKey = month;
    periodLabel = month;
  }
  const reqCurrency = str(b.currency, 8).toUpperCase();
  if (reqCurrency && !['CNY', 'PHP'].includes(reqCurrency)) fail('工资表币种仅支持 CNY 或 PHP');
  if (reqCurrency === 'PHP' && !fxSettings().currency) fail('生成 PHP 工资表请先在系统设置配置汇率');
  const reqCycle = str(b.payCycle, 16);
  const allPayrolls = list('payrolls');
  const inRange = d => { const s = String(d || '').slice(0, 10); return s >= rangeStart && s <= rangeEnd; };
  const atts = list('attendance').filter(a => inRange(a.date));
  const attEmpIds = new Set(atts.map(a => a.empId));
  const monthRepairs = list('repairOrders').filter(r => ['已完工', '已交付'].includes(r.status) && inRange(r.completedAt || r.date));
  // 在职/临工全员参与；本周期已有考勤/奖罚记录的离职员工/临工也必须纳入结算，避免漏发已发生工资
  const employees = list('employees');
  const repairEmployee = r=>{if(r.technicianId)return r.technicianId;const matches=employees.filter(e=>e.name===r.technician);if(matches.length!==1 && (r.commissionPct||r.commissionAmount))fail('历史维修工单维修员不明确，请先绑定员工编号：'+r.no,409);return matches.length===1?matches[0].id:'';};
  const commissionIds = new Set(monthRepairs.map(repairEmployee));
  const farmAttendance = new Set(list('farmLogs').map(l=>l.attendanceId).filter(Boolean));
  const candidates = employees.filter(e => {
    if (reqCurrency && (e.payCurrency || 'CNY') !== reqCurrency) return false;
    if (reqCycle && (e.payCycle || '月结') !== reqCycle) return false;
    return (e.status !== '离职' || attEmpIds.has(e.id) || commissionIds.has(e.id)) && (!isDate(e.joinDate) || e.joinDate <= rangeEnd);
  });
  const distinctCurs = [...new Set(candidates.map(e => e.payCurrency || 'CNY'))];
  if (!reqCurrency && distinctCurs.length > 1) fail('员工包含多种工资币种（CNY / PHP），请先选择币种分别生成工资表');
  const cur = reqCurrency || distinctCurs[0] || 'CNY';
  const existing = allPayrolls.find(p => (p.periodKey || p.month) === periodKey && (p.currency || 'CNY') === cur && (!reqCycle || (p.payCycle || '月结') === reqCycle));
  if (existing && existing.paid) fail(`${periodLabel}（${cur}）工资表已发放，不能重新生成`);
  // 防同一员工同一或重叠日期区间重复生成工资（同时拦截已发放与待发放重叠，杜绝重复发薪）
  const overlapEmps = new Set();
  const paidOverlapEmps = new Set();
  for (const p of allPayrolls) {
    if (existing && p.id === existing.id) continue;
    const ps = p.periodStart || (p.month + '-01'), pe = p.periodEnd || (p.month + '-31');
    if (ps <= rangeEnd && pe >= rangeStart) {
      (p.items || []).forEach(it => {
        overlapEmps.add(it.empId);
        if (p.paid) paidOverlapEmps.add(it.empId);
      });
    }
  }
  const emps = candidates.filter(e => !overlapEmps.has(e.id));
  if (!emps.length) fail(paidOverlapEmps.size ? '所选日期区间内员工工资已发放，不能重复生成' : overlapEmps.size ? '所选日期区间与已有未发放工资表重叠，请删除或修改重叠工资表后再生成' : '没有符合条件（在职/临工/对应币种与周期）的员工可生成工资表');
  const items = emps.map(e => {
    const mine = atts.filter(a => a.empId === e.id);
    const days = round2(mine.reduce((n, a) => n + (a.farmLogId || farmAttendance.has(a.id) ? 0 : (+a.days || 0)), 0));
    const overtime = round2(mine.reduce((n, a) => n + (+a.overtime || 0), 0));
    const bonus = round2(mine.reduce((n, a) => n + (+a.bonus || 0), 0));
    const fine = round2(mine.reduce((n, a) => n + (+a.fine || 0), 0));
    const myRepairs = monthRepairs.filter(r=>repairEmployee(r)===e.id);
    const commission = round2(myRepairs.reduce((n,r)=>n+(r.commissionAmount ?? round2((r.totalAmount||0)*(r.commissionPct||0)/100)),0));
    const isTemp = e.status === '临工' || (e.status === '离职' && (+e.dailyWage > 0 || !!e.tempRep));
    const isDaily = e.payType === '日薪' || isTemp;
    const spanDays = customRange ? Math.max(1, Math.round((new Date(rangeEnd + 'T00:00:00Z') - new Date(rangeStart + 'T00:00:00Z')) / 864e5) + 1) : 30;
    const basePay = isDaily
      ? round2((+e.dailyWage > 0 ? +e.dailyWage : (+e.salary || 0) / 26) * days)
      : (e.status === '离职'
        ? round2((+e.salary || 0) / 26 * days)
        : (customRange && (spanDays < 28 || spanDays > 31)
          ? round2(days > 0 ? (+e.salary || 0) / 26 * days : (+e.salary || 0) * spanDays / 30)
          : round2(+e.salary || 0)));
    const netPay = round2(Math.max(0, basePay + overtime + bonus + commission - fine));
    return { empId: e.id, empName: e.name, idCard: e.idCard || '', nationality: e.nationality || '中国大陆', payType: isDaily ? '日薪' : '月薪', payCurrency: e.payCurrency || 'CNY', dept: e.dept || '', project: e.project || '', bankName: e.bankName || '', bankAccount: e.bankAccount || '', status: e.status || '在职', tempRep: isTemp ? (e.tempRep || '') : '', days, basePay, overtime, bonus, commission, fine, netPay, note: (existing && existing.items && (existing.items.find(x => x.empId === e.id) || {}).note) || '' };
  });
  const totalPay = round2(items.reduce((n, i) => n + i.netPay, 0));
  const rec = {
    ...(existing || { id: uid(), no: 'GZ' + (customRange ? pStart.replace(/-/g, '') : month.replace('-', '')) + (cur === 'PHP' ? 'P' : ''), createdAt: new Date().toISOString() }),
    needsRegenerate:false, month, periodKey, periodLabel, periodStart: rangeStart, periodEnd: rangeEnd, payCycle: reqCycle || (customRange ? '周结' : '月结'), currency: cur,
    date: today(), project: str(b.project, 80) || (existing ? existing.project || '' : ''), items, totalPay, paid: false, status: '待发放', creator: ctx.user.name
  };
  put('payrolls', rec); audit(ctx, '生成工资表', `${periodLabel} 共 ${items.length} 人 ${cur} ${totalPay.toFixed(2)}`); return rec;
}), { perm: 'hr' });
route('PUT', '/api/payrolls/:id', ctx => tx(() => {
  const p = get('payrolls', ctx.params.id) || fail('工资表不存在', 404);
  const b = ctx.body || {};
  if ('project' in b) p.project = str(b.project, 80);
  if (b.notes && typeof b.notes === 'object') {
    p.items = (p.items || []).map(it => ({ ...it, note: b.notes[it.empId] != null ? str(b.notes[it.empId], 200) : (it.note || '') }));
  }
  put('payrolls', p); audit(ctx, '更新工资表备注', p.periodLabel || p.month); return p;
}), { perm: 'hr' });
route('POST', '/api/payrolls/:id/pay', ctx => tx(() => {
  const p = get('payrolls', ctx.params.id) || fail('工资表不存在', 404);
  if (p.paid) fail('该期工资已发放');
  if (p.needsRegenerate) fail('关联考勤或维修提成已变更，请重新生成工资表',409);
  const ps = p.periodStart || (p.month + '-01'), pe = p.periodEnd || (p.month + '-31');
  const myEmpIds = new Set((p.items || []).map(it => it.empId));
  for (const other of list('payrolls')) {
    if (!other.paid || other.id === p.id) continue;
    const os = other.periodStart || (other.month + '-01'), oe = other.periodEnd || (other.month + '-31');
    if (os <= pe && oe >= ps && (other.items || []).some(it => myEmpIds.has(it.empId))) {
      fail('该工资表与已发放工资表存在重叠员工，请核对后重新生成', 409);
    }
  }
  const cur = p.currency || 'CNY';
  if (cur === 'PHP' && !fxSettings().currency) fail('发放 PHP 工资请先在系统设置配置汇率');
  const acct = pickAccount(ctx.body || {});
  p.paid = true; p.status = '已发放'; p.payDate = today(); p.account = acct.id;
  put('payrolls', p);
  if (p.totalPay > 0) {
    put('finance', { id: uid(), date: today(), type: 'expense', category: '工资', currency: cur, amount: p.totalPay, account: acct.id, method: acct.kind, ref: p.no, note: `${p.periodLabel || p.month} 工资发放（${p.items.length} 人 · ${cur}）`, operator: ctx.user.name });
  }
  audit(ctx, '发放工资', `${p.periodLabel || p.month} ${cur} ${p.totalPay.toFixed(2)}`); return visiblePayroll(ctx,p);
}), { perm: ctx => ctx.perms.has('finance') ? 'finance' : 'hr' });
route('DELETE', '/api/payrolls/:id', ctx => tx(() => {
  const p = get('payrolls', ctx.params.id) || fail('工资表不存在', 404);
  if (p.paid) fail('已发放的工资表不能删除');
  del('payrolls', p.id); audit(ctx, '删除工资表', p.month); return { ok: true };
}), { perm: 'hr' });

/* ---------- #10 固定资产台账 & 按月计提折旧联动财务 ---------- */
const ASSET = { col: 'fixedAssets', prefix: 'ZC', title: '固定资产' };
function saveFixedAsset(ctx, id) {
  return tx(() => {
    const b = ctx.body || {}, old = id ? (get('fixedAssets', id) || fail('固定资产不存在', 404)) : null;
    const name = str(b.name, 80) || fail('请填写资产名称');
    const origValue = round2(Number(b.origValue));
    if (!Number.isFinite(origValue) || origValue <= 0) fail('资产原值必须大于 0');
    const salvageRate = round2(Math.max(0, Math.min(50, Number(b.salvageRate ?? 5))));
    const lifeMonths = Math.max(1, Math.min(600, Math.round(Number(b.lifeMonths || 36))));
    const accumDep = round2(Math.max(0, Math.min(origValue, Number(b.accumDep ?? (old ? old.accumDep : 0)))));
    const netValue = round2(Math.max(0, origValue - accumDep));
    const rec = {
      ...(old || { id: uid(), no: nextNo(ASSET), createdAt: new Date().toISOString(), lastDepMonth: '' }),
      name, category: str(b.category, 40) || '机械设备',
      date: isDate(b.buyDate || b.date) ? (b.buyDate || b.date) : today(),
      buyDate: isDate(b.buyDate || b.date) ? (b.buyDate || b.date) : today(),
      origValue, salvageRate, lifeMonths, accumDep, netValue,
      dept: str(b.dept, 40), keeper: str(b.keeper, 40), project: str(b.project, 80),
      status: ['使用中', '闲置', '已报废'].includes(b.status) ? b.status : '使用中',
      note: str(b.note, 300)
    };
    put('fixedAssets', rec); audit(ctx, old ? '修改固定资产' : '新增固定资产', `${rec.no} ${rec.name}`); return rec;
  });
}
route('POST', '/api/fixed-assets', ctx => saveFixedAsset(ctx, null), { perm: 'finance' });
route('PUT', '/api/fixed-assets/:id', ctx => saveFixedAsset(ctx, ctx.params.id), { perm: 'finance' });
route('DELETE', '/api/fixed-assets/:id', ctx => tx(() => {
  const o = get('fixedAssets', ctx.params.id) || fail('固定资产不存在', 404);
  del('fixedAssets', o.id); audit(ctx, '删除固定资产', `${o.no} ${o.name}`); return { ok: true };
}), { perm: 'finance' });
route('POST', '/api/fixed-assets/depreciate', ctx => tx(() => {
  const b = ctx.body || {}, month = str(b.month, 7);
  if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month)) fail('折旧月份格式应为 YYYY-MM');
  if (month > today().slice(0, 7)) fail('不能提前计提未来月份的折旧');
  const periodEnd = fmtDate(new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0));
  const postingDate = periodEnd > today() ? today() : periodEnd;
  const assets = list('fixedAssets').filter(a => {
    if (a.status !== '使用中') return false;
    const doneMonths = Array.isArray(a.depMonths) ? a.depMonths : (a.lastDepMonth ? [a.lastDepMonth] : []);
    if (doneMonths.includes(month)) return false;
    if (a.buyDate && String(a.buyDate).slice(0, 7) > month) return false;
    return true;
  });
  let totalDep = 0, count = 0;
  for (const a of assets) {
    const salvage = round2(a.origValue * (a.salvageRate || 0) / 100);
    const maxDep = round2(Math.max(0, a.origValue - salvage));
    const left = round2(Math.max(0, maxDep - (a.accumDep || 0)));
    if (left <= 0.001) continue;
    const step = Math.min(left, round2(maxDep / (a.lifeMonths || 36)));
    if (step <= 0) continue;
    a.accumDep = round2((a.accumDep || 0) + step);
    a.netValue = round2(Math.max(0, a.origValue - a.accumDep));
    const doneMonths = Array.isArray(a.depMonths) ? a.depMonths : (a.lastDepMonth ? [a.lastDepMonth] : []);
    a.depMonths = [...new Set([...doneMonths, month])].sort();
    a.depAmounts = { ...(a.depAmounts || {}), [month]: step };
    a.lastDepMonth = a.depMonths[a.depMonths.length - 1];
    put('fixedAssets', a);
    totalDep = round2(totalDep + step);
    count++;
  }
  if (!count) fail(`${month} 没有需要计提折旧的在用资产（可能该月已计提、早于购置月份或已提足）`);
  const acct = b.account ? pickAccount({ account: b.account }) : null;
  // 折旧属非现金费用：记入费用统计但不扣减任何资金账户余额
  put('finance', { id: uid(), date: postingDate, type: 'expense', category: '固定资产折旧', amount: totalDep, account: acct ? acct.id : '', method: acct ? acct.kind : '折旧摊销', nonCash: true, ref: 'ZJ-' + month, note: `${month} 固定资产月度折旧（${count} 项，非现金费用）`, operator: ctx.user.name });
  audit(ctx, '固定资产计提折旧', `${month} ${count}项 ¥${totalDep.toFixed(2)}`);
  return { month, count, totalDep };
}), { perm: 'finance' });
route('POST', '/api/fixed-assets/depreciate/undo', ctx => tx(() => {
  const month = str((ctx.body || {}).month, 7);
  if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month)) fail('折旧月份格式应为 YYYY-MM');
  const fin = list('finance').find(f => f.ref === 'ZJ-' + month && f.category === '固定资产折旧');
  const affected = list('fixedAssets').filter(a => Array.isArray(a.depMonths) ? a.depMonths.includes(month) : a.lastDepMonth === month);
  if (!fin && !affected.length) fail(`${month} 没有已计提的固定资产折旧记录`, 404);
  if (fin && list('vouchers').some(v => v.status !== '已作废' && (v.sourceId === fin.id || v.ref === fin.ref))) fail('该月折旧已生成会计凭证，请先在总账冲销凭证后再撤销', 409);
  let reversed = 0;
  for (const a of affected) {
    const salvage = round2(a.origValue * (a.salvageRate || 0) / 100);
    const maxDep = round2(Math.max(0, a.origValue - salvage));
    const step = a.depAmounts && a.depAmounts[month] != null ? round2(Number(a.depAmounts[month]) || 0) : round2(maxDep / (a.lifeMonths || 36));
    a.accumDep = round2(Math.max(0, (a.accumDep || 0) - step));
    a.netValue = round2(Math.max(0, a.origValue - a.accumDep));
    const doneMonths = (Array.isArray(a.depMonths) ? a.depMonths : (a.lastDepMonth ? [a.lastDepMonth] : [])).filter(m => m !== month);
    a.depMonths = doneMonths;
    if (a.depAmounts) { const nextMap = { ...a.depAmounts }; delete nextMap[month]; a.depAmounts = nextMap; }
    a.lastDepMonth = doneMonths.length ? doneMonths[doneMonths.length - 1] : '';
    put('fixedAssets', a);
    reversed++;
  }
  if (fin) del('finance', fin.id);
  audit(ctx, '撤销固定资产折旧', `${month} 回退 ${reversed} 项资产`);
  return { month, reversed, ok: true };
}), { perm: 'finance' });
route('PUT', '/api/fixed-assets/depreciate/account', ctx => tx(() => {
  const b = ctx.body || {}, month = str(b.month, 7);
  if (!/^\d{4}-(?:0[1-9]|1[0-2])$/.test(month)) fail('折旧月份格式应为 YYYY-MM');
  const fin = list('finance').find(f => f.ref === 'ZJ-' + month && f.category === '固定资产折旧') || fail(`${month} 没有已计提的折旧流水`, 404);
  if (list('vouchers').some(v => v.status !== '已作废' && (v.sourceId === fin.id || v.ref === fin.ref))) fail('该月折旧已生成会计凭证，请先冲销凭证后再改挂账账户', 409);
  const acct = b.account ? pickAccount({ account: b.account }) : null;
  fin.account = acct ? acct.id : '';
  fin.method = acct ? acct.kind : '折旧摊销';
  put('finance', fin);
  audit(ctx, '修改折旧挂账账户', `${month} -> ${acct ? acct.name : '无挂账账户'}`);
  return fin;
}), { perm: 'finance' });

/* ---------- #21 工程结算（人工费 + 商品材料清单扣库存 + 杂项费用） ---------- */
const engPerm = ctx => ['sales', 'inv.out', 'finance'].find(k => ctx.perms.has(k)) || 'sales';
const ENG = { col: 'engJobs', prefix: 'GC', title: '工程单' };
route('POST', '/api/engjobs', ctx => tx(() => {
  const b = ctx.body || {}, name = str(b.name, 100) || fail('请填写工程名称');
  const date = isDate(b.date) ? b.date : today(), wh = pickWh(b.wh);
  const cust = b.customerId ? get('customers', str(b.customerId, 64)) : null;
  if (cust && !canSeeCustomer(cust, ctx)) fail('只能为自己负责的客户新建工程单', 403);
  const partyName = str(b.partyName, 100) || (cust ? cust.name : '');
  const rawItems = (Array.isArray(b.items) ? b.items : []).filter(i => i && i.productId && Number(i.qty) > 0);
  if (rawItems.length) {
    if (!ctx.perms.has('inv.out')) fail('工程单包含材料出库，需要具备「出库」权限', 403);
    if (needApprove('out')) fail('已开启出库审核，工程单暂不能直接扣减库存，请先在库存管理提交出库单审核');
  }
  const items = rawItems.map(i => {
    const p = get('products', i.productId) || fail('商品不存在');
    const uq = unitQty(p, i), rawPrice = round4(Math.max(0, Number(i.price ?? (uq.rate ? (p.price || 0) * uq.rate : p.price) ?? 0)));
    const baseUnitPrice = basePrice(rawPrice, uq);
    return { productId: p.id, productName: p.name, unit: uq.unit || p.unit, qty: uq.qty, ...(uq.rate ? { rate: uq.rate, uqty: uq.uqty, uprice: rawPrice } : {}), price: baseUnitPrice, amount: round2(uq.qty * baseUnitPrice) };
  });
  const labors = (Array.isArray(b.labors) ? b.labors : []).filter(l => l && str(l.name, 60)).map(l => ({
    name: str(l.name, 60), days: round2(Math.max(0, Number(l.days || 1))), rate: round2(Math.max(0, Number(l.rate || 0))),
    amount: round2(Math.max(0, Number(l.amount != null && l.amount !== '' ? l.amount : (Number(l.days || 1) * Number(l.rate || 0))))), note: str(l.note, 100)
  }));
  const miscs = (Array.isArray(b.miscs) ? b.miscs : []).filter(m => m && str(m.name, 60)).map(m => ({
    name: str(m.name, 60), amount: round2(Math.max(0, Number(m.amount || 0))), note: str(m.note, 100)
  }));
  if (!items.length && !labors.length && !miscs.length) fail('请至少录入一项材料、人工费或杂项费用');
  const id = uid(), no = nextNo(ENG);
  let stockDocId = '', stockDocNo = '';
  if (items.length) {
    const lack = lackOf(items, wh);
    if (lack.length) fail(lackText(lack, wh));
    items.forEach(i => {
      const p = get('products', i.productId);
      const m = moveStock(ctx, p, -i.qty, '销售出库', no, name, { wh, date });
      i.cost = m.unit;
      if(m.alloc)i.batches=m.alloc;
    });
    const sd = {
      id: uid(), no: nextNo(DOC.out), dir: 'out', type: '销售出库', wh, date, time: hhmm(),
      party: partyName || name, handler: ctx.user.name, remark: `工程用料 ${no} · ${name}`,
      srcOrderId: id, srcOrderNo: no, srcOrderKind: 'eng',
      items: items.map(i => ({ productId: i.productId, unit: i.unit, qty: i.qty, price: i.cost || 0, sale: i.price, ...(i.batches?{batches:i.batches}:{}), note: '工程 ' + no })),
      status: '正常', creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString(), printCount: 0
    };
    put('stockDocs', sd); stockDocId = sd.id; stockDocNo = sd.no;
  }
  const matTotal = round2(items.reduce((n, i) => n + i.amount, 0));
  const laborTotal = round2(labors.reduce((n, i) => n + i.amount, 0));
  const miscTotal = round2(miscs.reduce((n, i) => n + i.amount, 0));
  const totalAmount = round2(matTotal + laborTotal + miscTotal);
  const deposit = round2(Math.max(0, Number(b.deposit || 0)));
  if (deposit > totalAmount + 0.001) fail('已收定金不能超过工程总额');
  const rec = {
    id, no, name, date, wh, customerId: cust ? cust.id : '', partyName,
    items, labors, miscs, matTotal, laborTotal, miscTotal, totalAmount, deposit, paid: deposit,
    stockDocId, stockDocNo, status: '施工中', note: str(b.note, 300),
    creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString()
  };
  put('engJobs', rec);
  if (deposit > 0) {
    const acct = pickAccount({ account: b.depositAccount || b.account });
    put('finance', { id: uid(), date, type: 'income', category: '工程定金', amount: deposit, account: acct.id, method: acct.kind, ref: no, note: `工程单已收定金 · ${name}`, operator: ctx.user.name });
  }
  audit(ctx, '新建工程单', `${no} ${name} ¥${totalAmount.toFixed(2)}`); return maskEngJob(ctx, rec);
}), { perm: engPerm });
route('POST', '/api/engjobs/:id/print', ctx => tx(() => {
  const o=get('engJobs',ctx.params.id) || fail('工程单不存在',404);
  if(!visibleData(ctx).engJobs.some(x=>x.id===o.id))fail('工程单不存在或无权打印',403);
  o.printCount=(o.printCount || 0)+1;put('engJobs',o);audit(ctx,'打印工程结算单',o.no+' 第'+o.printCount+'次');return {printCount:o.printCount};
}), {perm:'inv.print'});
route('PUT', '/api/engjobs/:id', ctx => tx(() => {
  const o = get('engJobs', ctx.params.id) || fail('工程单不存在', 404), b = ctx.body || {};
  if (!allParties(ctx) && o.creatorId !== ctx.user.id && (!o.customerId || !canSeeCustomer(get('customers', o.customerId), ctx))) fail('只能操作自己负责的工程单', 403);
  if (o.status === '已作废') fail('已作废工程单不能修改');
  if (['施工中', '已完工'].includes(b.status)) o.status = b.status;
  if ('note' in b) o.note = str(b.note, 300);
  if (Array.isArray(b.labors)) {
    o.labors = b.labors.filter(l => l && str(l.name, 60)).map(l => ({ name: str(l.name, 60), days: round2(Math.max(0, Number(l.days || 1))), rate: round2(Math.max(0, Number(l.rate || 0))), amount: round2(Math.max(0, Number(l.amount ?? (Number(l.days || 1) * Number(l.rate || 0))))), note: str(l.note, 100) }));
    o.laborTotal = round2(o.labors.reduce((n, i) => n + i.amount, 0));
  }
  if (Array.isArray(b.miscs)) {
    o.miscs = b.miscs.filter(m => m && str(m.name, 60)).map(m => ({ name: str(m.name, 60), amount: round2(Math.max(0, Number(m.amount || 0))), note: str(m.note, 100) }));
    o.miscTotal = round2(o.miscs.reduce((n, i) => n + i.amount, 0));
  }
  const nextTotal = round2((o.matTotal || 0) + (o.laborTotal || 0) + (o.miscTotal || 0));
  if ('discount' in b) o.discount = round2(Math.max(0, Number(b.discount || 0)));
  if (nextTotal - (o.discount || 0) + 0.001 < (o.paid || 0)) fail(`工程单已收款 ¥${(o.paid || 0).toFixed(2)}，修改后的应收净额不能低于已收金额`);
  o.totalAmount = nextTotal;
  put('engJobs', o); audit(ctx, '更新工程单', `${o.no} ${o.status}`); return maskEngJob(ctx, o);
}), { perm: engPerm });
route('POST', '/api/engjobs/:id/pay', ctx => tx(() => {
  if(!ctx.perms.has('finance')&&!ctx.perms.has('sales'))fail('收款需要财务或销售权限',403);
  const o = get('engJobs', ctx.params.id) || fail('工程单不存在', 404), b = ctx.body || {};
  if (!allParties(ctx) && o.creatorId !== ctx.user.id && (!o.customerId || !canSeeCustomer(get('customers', o.customerId), ctx))) fail('只能操作自己负责的工程单', 403);
  if (o.status === '已作废') fail('已作废工程单不能收款');
  const unpaid = round2(o.totalAmount - (o.paid || 0) - (o.discount || 0));
  const amount = round2(Math.max(0, Number(b.amount || 0)));
  const discount = round2(Math.max(0, Number(b.discount || 0)));
  if (!(amount + discount > 0) || amount + discount > unpaid + 0.001) fail(`实收 + 优惠需在 0 ~ ${unpaid} 之间`);
  const acct = pickAccount(b);
  const dt = isDate(b.date) ? b.date : today();
  o.paid = round2((o.paid || 0) + amount);
  o.discount = round2((o.discount || 0) + discount);
  const finId = amount > 0 ? uid() : '';
  o.payLogs = [...(o.payLogs || []), { id: uid(), finId, date: dt, receivable: unpaid, paid: amount, discount, account: acct.name, note: str(b.note, 200), operator: ctx.user.name }];
  if (amount > 0) {
    put('finance', { id: finId, date: dt, type: 'income', category: '工程收款', amount, account: acct.id, method: acct.kind, ref: o.no, note: (str(b.note, 200) || `工程结算 · ${o.name}`) + (discount > 0 ? `（优惠 ¥${discount.toFixed(2)}）` : ''), operator: ctx.user.name });
  }
  put('engJobs', o); audit(ctx, '工程收款', `${o.no} 实收¥${amount.toFixed(2)}${discount > 0 ? ` 优惠¥${discount.toFixed(2)}` : ''}`); return maskEngJob(ctx, o);
}), { perm: engPerm });
route('POST', '/api/engjobs/:id/pay/undo', ctx => tx(() => {
  if (!ctx.perms.has('finance') && !ctx.perms.has('sales')) fail('撤销工程收款需要财务或销售权限', 403);
  const o = get('engJobs', ctx.params.id) || fail('工程单不存在', 404), b = ctx.body || {};
  if (!allParties(ctx) && o.creatorId !== ctx.user.id && (!o.customerId || !canSeeCustomer(get('customers', o.customerId), ctx))) fail('只能操作自己负责的工程单', 403);
  if (o.status === '已作废') fail('已作废工程单无需撤销收款');
  const logs = Array.isArray(o.payLogs) ? [...o.payLogs] : [];
  if (!logs.length && !(o.paid > 0)) fail('该工程单暂无可撤销的收款记录');
  const idx = b.payLogId ? logs.findIndex(x => x.id === b.payLogId) : (logs.length - 1);
  if (logs.length && idx < 0) fail('未找到指定的收款记录', 404);
  const target = logs.length ? logs.splice(idx, 1)[0] : { paid: round2(o.paid || 0), discount: 0, finId: '' };
  const fin = (target.finId && get('finance', target.finId)) || list('finance').find(f => f.ref === o.no && ['工程收款', '工程定金'].includes(f.category) && Math.abs((+f.amount || 0) - (+target.paid || 0)) < 0.01);
  if (fin && list('vouchers').some(v => v.status !== '已作废' && (v.sourceId === fin.id || v.ref === fin.ref))) fail('该笔收款已生成会计凭证，请先冲销凭证后再撤销', 409);
  if (fin) del('finance', fin.id);
  o.paid = round2(Math.max(0, (o.paid || 0) - (+target.paid || 0)));
  o.discount = round2(Math.max(0, (o.discount || 0) - (+target.discount || 0)));
  o.payLogs = logs;
  if (o.paid <= 0 && o.status === '已结清') o.status = '已完工';
  put('engJobs', o);
  audit(ctx, '撤销工程收款', `${o.no} 撤销¥${(+target.paid || 0).toFixed(2)}`);
  return maskEngJob(ctx, o);
}), { perm: engPerm });
route('POST', '/api/engjobs/:id/void', ctx => tx(() => {
  const o = get('engJobs', ctx.params.id) || fail('工程单不存在', 404);
  if (!allParties(ctx) && o.creatorId !== ctx.user.id && (!o.customerId || !canSeeCustomer(get('customers', o.customerId), ctx))) fail('只能操作自己负责的工程单', 403);
  if (o.status === '已作废') fail('工程单已作废');
  if ((o.paid || 0) > 0) fail('已有收款记录，无法直接作废');
  const sd = o.stockDocId ? get('stockDocs', o.stockDocId) : null;
  if (((o.items && o.items.length) || sd) && (!sd || sd.status !== '已作废')) {
    if (!ctx.perms.has('inv.void') && !ctx.perms.has('inv.out')) fail('作废含材料出库的工程单需要库存出库或作废权限', 403);
    const logs=list('stockLogs').filter(l=>(l.ref===o.no||l.ref===o.stockDocNo)&&!l.voided);
    const items=structuredClone(o.items||[]),wh=o.wh||DEFAULT_WH;
    for(const pid of new Set(items.filter(i=>get('products',i.productId)?.batch&&!i.batches?.length).map(i=>i.productId))){
      const lines=items.filter(i=>i.productId===pid),allocs=logs.filter(l=>l.productId===pid&&l.kind==='销售出库').flatMap(l=>l.batches||[]).map(b=>({...b}));
      if(round4(sum(allocs,b=>b.qty))!==round4(sum(lines,i=>i.qty)))fail('历史工程领料缺少完整批次记录，不能自动退料',409);
      for(const i of lines){let left=i.qty;i.batches=[];for(const a of allocs){const n=round4(Math.min(left,a.qty));if(n<=0)continue;
        const original=list('batches').find(b=>b.productId===pid&&b.wh===wh&&b.no===a.no&&(b.expDate||'')===(a.expDate||''))||list('stockDocs').filter(d=>d.wh===wh).flatMap(d=>d.items||[]).filter(l=>l.productId===pid).flatMap(l=>l.batches||[]).find(b=>b.no===a.no&&(b.expDate||'')===(a.expDate||''));
        i.batches.push({...a,prodDate:original?.prodDate||'',qty:n});a.qty=round4(a.qty-n);left=round4(left-n);
      }}
    }
    logs.forEach(l=>put('stockLogs',{...l,voided:true}));
    for (const i of items) {
      const p = get('products', i.productId);
      if (p) moveStock(ctx, p, i.qty, '作废冲回', o.no, o.name, { price: i.cost != null ? i.cost : p.cost || 0, wh, ...(p.batch?{alloc:i.batches}:{}), voided: true });
    }
    if (sd) { Object.assign(sd, { status: '已作废', voidBy: ctx.user.name, voidAt: new Date().toISOString() }); put('stockDocs', sd); }
  }
  o.status = '已作废'; put('engJobs', o); audit(ctx, '作废工程单', o.no); return maskEngJob(ctx, o);
}), { perm: engPerm });
route('DELETE', '/api/engjobs/:id', ctx => tx(() => {
  const o = get('engJobs', ctx.params.id) || fail('工程单不存在', 404);
  if (!allParties(ctx) && o.creatorId !== ctx.user.id && (!o.customerId || !canSeeCustomer(get('customers', o.customerId), ctx))) fail('只能操作自己负责的工程单', 403);
  if ((o.paid || 0) > 0) fail('已有收款记录，无法删除');
  const sd = o.stockDocId ? get('stockDocs', o.stockDocId) : null;
  if (o.status !== '已作废' && ((o.items && o.items.length) || sd) && (!sd || sd.status !== '已作废')) {
    if (!ctx.perms.has('inv.void') && !ctx.perms.has('inv.out')) fail('删除含材料出库的工程单需要出库或作废权限', 403);
    const wh = o.wh || DEFAULT_WH;
    for (const i of ((sd ? sd.items : o.items) || [])) {
      const p = get('products', i.productId);
      if (p) moveStock(ctx, p, i.qty, '删除冲回', o.no, o.name, { price: i.cost != null ? i.cost : (p.cost || 0), wh, ...(p.batch && i.batches ? { alloc: i.batches } : {}), voided: true });
    }
    if (sd) { Object.assign(sd, { status: '已作废', voidBy: ctx.user.name, voidAt: new Date().toISOString() }); put('stockDocs', sd); }
  }
  del('engJobs', o.id);
  audit(ctx, '删除工程单', `${o.no} ${o.name}`);
  return { ok: true };
}), { perm: engPerm });

/* ---------- #90 医疗器械 UDI 编码解析（GS1 / MA） ---------- */
function parseUdiDate(yymmdd) {
  if (!/^\d{6}$/.test(String(yymmdd || ''))) return '';
  const yy = Number(yymmdd.slice(0, 2)), mm = Number(yymmdd.slice(2, 4)), dd = Number(yymmdd.slice(4, 6));
  if (mm < 1 || mm > 12 || dd < 0 || dd > 31) return '';
  const year = 2000 + yy;
  const day = dd === 0 ? new Date(year, mm, 0).getDate() : dd;
  return `${year}-${String(mm).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}
function parseUDI(rawInput) {
  const raw = String(rawInput || '').trim().replace(/^\]C1|^\]d2|^\]Q3/i, '');
  if (!raw) return null;
  const out = { raw, scheme: '', di: '', prodDate: '', expDate: '', batch: '', serial: '' };
  // MA (码上放心 / 中关村工信) 格式: MA.<DI>.<PI> 或 MA...
  if (/^MA\./i.test(raw)) {
    out.scheme = 'MA';
    const segs = raw.split('.');
    out.di = segs.slice(0, Math.min(segs.length, 4)).join('.');
    const tail = segs.slice(4).join('.');
    const mExp = tail.match(/(?:^|[\/-])(?:17|E)(\d{6}|\d{8})/i);
    const mProd = tail.match(/(?:^|[\/-])(?:11|M)(\d{6}|\d{8})/i);
    const mBatch = tail.match(/(?:^|[\/-])(?:10|L)([A-Za-z0-9_-]+)/i);
    const mSer = tail.match(/(?:^|[\/-])(?:21|S)([A-Za-z0-9_-]+)/i);
    const toDate = s => !s ? '' : s.length === 8 ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : parseUdiDate(s);
    if (mProd) out.prodDate = toDate(mProd[1]);
    if (mExp) out.expDate = toDate(mExp[1]);
    if (mBatch) out.batch = mBatch[1];
    if (mSer) out.serial = mSer[1];
    return out;
  }
  // GS1 括号人类可读格式: (01)14位(11)YYMMDD(17)YYMMDD(10)批号(21)序列号
  if (/^\(\d{2,4}\)/.test(raw)) {
    out.scheme = 'GS1';
    const re = /\((\d{2,4})\)([^()]*)/g;
    let m;
    while ((m = re.exec(raw))) {
      const ai = m[1], val = m[2].trim();
      if (ai === '01') out.di = val;
      else if (ai === '11') out.prodDate = parseUdiDate(val);
      else if (ai === '17') out.expDate = parseUdiDate(val);
      else if (ai === '10') out.batch = val;
      else if (ai === '21') out.serial = val;
    }
    return out.di ? out : null;
  }
  // GS1-128 无括号格式（以 01 + 14 位数字开头，支持 FNC1 \x1d 分隔）
  if (/^01\d{14}/.test(raw)) {
    out.scheme = 'GS1';
    out.di = raw.slice(2, 16);
    let i = 16;
    while (i < raw.length) {
      if (raw[i] === '\x1d' || raw[i] === '\u001d') { i++; continue; }
      const ai = raw.slice(i, i + 2);
      if ((ai === '11' || ai === '17') && /^\d{6}/.test(raw.slice(i + 2, i + 8))) {
        const d = parseUdiDate(raw.slice(i + 2, i + 8));
        if (ai === '11') out.prodDate = d; else out.expDate = d;
        i += 8;
      } else if (ai === '10' || ai === '21') {
        const gs = raw.indexOf('\x1d', i + 2);
        const end = gs >= 0 ? gs : raw.length;
        const val = raw.slice(i + 2, end).trim();
        if (ai === '10') out.batch = val; else out.serial = val;
        i = gs >= 0 ? gs + 1 : raw.length;
      } else break;
    }
    return out;
  }
  return null;
}
route('POST', '/api/udi/parse', ctx => {
  const code = str((ctx.body || {}).code, 300);
  if (!code) fail('请提供要识别的 UDI 条码');
  const parsed = parseUDI(code);
  if (!parsed || !parsed.di) fail('无法识别为标准 GS1 / MA 医疗器械 UDI 编码');
  const prod = list('products').find(p => !p.archived && (p.udiDi === parsed.di || p.barcode === parsed.di || p.sku === parsed.di)) || null;
  return { parsed, product: prod ? { id: prod.id, sku: prod.sku, name: prod.name, spec: prod.spec || '', unit: prod.unit, batch: !!prod.batch, serial: !!prod.serial, udiDi: prod.udiDi || '' } : null };
}, { perm: ctx => ['inv.in', 'inv.view', 'prod.view'].find(k => ctx.perms.has(k)) || 'inv.in' });

/* ---------- #91 客户存货管理（购买暂存 / 定金待提货台账） ---------- */
route('GET', '/api/customer-custody', ctx => {
  const scope = userStoreScope(ctx);
  const includeUnpaid = ctx.query.get('includeUnpaid') === '1';
  const showMoney = canSeeSalePrice(ctx);
  const custById = new Map(list('customers').map(c => [c.id, c]));
  const prodById = new Map(list('products').map(p => [p.id, p]));
  const map = new Map();
  for (const o of list('sales')) {
    if (['已作废', '已驳回', '已完成'].includes(o.status)) continue;
    if (scope && !scope.has(o.storeId || o.wh || DEFAULT_WH)) continue;
    const cust = custById.get(o.customerId);
    if (!allParties(ctx) && !isOwnOrder(o, ctx) && !canSeeCustomer(cust, ctx)) continue;
    const paid = round2((+o.received || 0) + (+o.offset || 0));
    const hasPaid = paid > 0.001 || (+o.deposit || 0) > 0.001;
    if (!includeUnpaid && !hasPaid) continue;
    const remByLine = orderLineRemaining(o, 'sales');
    const ordTot = orderTotal(o);
    (o.items || []).forEach((it, idx) => {
      const rem = round4(remByLine[idx] || 0);
      if (rem <= 1e-6) return;
      const p = prodById.get(it.productId);
      const key = `${o.customerId || ''}|${it.productId}`;
      let row = map.get(key);
      if (!row) {
        row = {
          customerId: o.customerId || '',
          customerName: (cust && cust.name) || '散客',
          productId: it.productId,
          sku: (p && p.sku) || '',
          productName: (p && p.name) || '已删除商品',
          spec: (p && p.spec) || '',
          unit: (p && p.unit) || it.unit || '个',
          boughtQty: 0,
          shippedQty: 0,
          remainingQty: 0,
          ...(showMoney ? { paidAmount: 0, orderTotal: 0 } : {}),
          orders: [],
          _seenOrders: new Set(),
        };
        map.set(key, row);
      }
      const bought = round4(+it.qty || 0);
      const shipped = round4(Math.max(0, bought - rem));
      row.boughtQty = round4(row.boughtQty + bought);
      row.shippedQty = round4(row.shippedQty + shipped);
      row.remainingQty = round4(row.remainingQty + rem);
      if (!row._seenOrders.has(o.id)) {
        row._seenOrders.add(o.id);
        if (showMoney) {
          row.paidAmount = round2(row.paidAmount + paid);
          row.orderTotal = round2(row.orderTotal + ordTot);
        }
        row.orders.push({
          id: o.id, no: o.no, date: o.date, status: o.status,
          boughtQty: bought, shippedQty: shipped, remainingQty: rem,
          ...(showMoney ? { paid, deposit: round2(+o.deposit || 0), total: ordTot } : {}),
        });
      }
    });
  }
  const rows = [...map.values()].map(({ _seenOrders, ...r }) => r).sort((a, b) => b.remainingQty - a.remainingQty || a.customerName.localeCompare(b.customerName, 'zh'));
  return {
    rows,
    summary: {
      customerCount: new Set(rows.map(r => r.customerId || r.customerName)).size,
      skuCount: rows.length,
      totalRemainingQty: round4(sum(rows, r => r.remainingQty)),
      ...(showMoney ? { totalPaidAmount: round2(sum(rows, r => r.paidAmount || 0)) } : {}),
    },
  };
}, { perm: ctx => ['sales', 'inv.view', 'inv.out'].find(k => ctx.perms.has(k)) || 'sales' });

/* ---------- #11 田间管理（地块 KML/KMZ 导入 + 农事记录日历） ---------- */
function saveFieldPlot(ctx, id) {
  return tx(() => {
    const b = ctx.body || {}, old = id ? (get('fieldPlots', id) || fail('地块不存在', 404)) : null;
    const name = str(b.name, 80) || fail('请填写地块名称');
    const r6 = n => Math.round((+n || 0) * 1e6) / 1e6;
    const coords = (Array.isArray(b.coords) ? b.coords : (old ? old.coords : [])).filter(pt => Array.isArray(pt) && pt.length >= 2 && Number.isFinite(+pt[0]) && Number.isFinite(+pt[1])).slice(0, 500).map(pt => [r6(+pt[0]), r6(+pt[1])]);
    const center = Array.isArray(b.center) && b.center.length >= 2 ? [r6(+b.center[0]), r6(+b.center[1])]
      : coords.length ? [r6(coords.reduce((s, p) => s + p[0], 0) / coords.length), r6(coords.reduce((s, p) => s + p[1], 0) / coords.length)] : [104.0668, 30.5728];
    const rec = {
      ...(old || { id: uid(), createdAt: new Date().toISOString() }),
      name, areaMu: round2(Math.max(0, Number(b.areaMu || 0))), crop: str(b.crop, 60),
      project: str(b.project, 80), color: str(b.color, 20),
      plantDate: isDate(b.plantDate) ? b.plantDate : '', owner: str(b.owner, 40),
      coords, center, note: str(b.note, 300)
    };
    put('fieldPlots', rec); audit(ctx, old ? '修改地块' : '新增地块', `${rec.name} ${rec.areaMu}亩`); return rec;
  });
}
function cleanTdtKey(raw) {
  let s = String(raw || '').trim();
  const m = s.match(/[?&]tk=([a-zA-Z0-9_-]+)/i);
  if (m) s = m[1];
  s = s.replace(/\s+/g, '');
  if (s.length === 64 && s.slice(0, 32) === s.slice(32)) s = s.slice(0, 32);
  return s.slice(0, 120);
}
const _tdtTileCache = new Map();
async function fetchTdtTile(layer, z, y, x, tk) {
  const host = `t${(x + y) & 7}.tianditu.gov.cn`;
  const url = `https://${host}/${layer}_w/wmts?SERVICE=WMTS&REQUEST=GetTile&VERSION=1.0.0&LAYER=${layer}&STYLE=default&TILEMATRIXSET=w&FORMAT=tiles&TILEMATRIX=${z}&TILEROW=${y}&TILECOL=${x}&tk=${encodeURIComponent(tk)}`;
  const tryFetch = async ua => {
    const r = await fetch(url, { headers: { 'User-Agent': ua }, signal: AbortSignal.timeout(8000) });
    const ct = r.headers.get('content-type') || '';
    const buf = Buffer.from(await r.arrayBuffer());
    return { status: r.status, ct, buf };
  };
  // 先以服务端 UA 请求（兼容「服务器端」Key），若天地图要求浏览器端 Key 则自动切换浏览器 UA 重试
  let res = await tryFetch('x.erp/tile-proxy');
  if (!res.ct.startsWith('image/')) {
    const txt = res.buf.toString('utf8', 0, 300);
    if (res.status === 403 || txt.includes('浏览器') || txt.includes('301013')) {
      const res2 = await tryFetch('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36');
      if (res2.ct.startsWith('image/')) res = res2;
    }
  }
  return res;
}
route('GET', '/api/field/tile/:z/:y/:x', async ctx => {
  const z = Number(ctx.params.z), y = Number(ctx.params.y), x = Number(ctx.params.x);
  if (!Number.isInteger(z) || z < 0 || z > 18) fail('无效缩放级别', 400);
  const maxIdx = (1 << z) - 1;
  if (!Number.isInteger(x) || !Number.isInteger(y) || x < 0 || y < 0 || x > maxIdx || y > maxIdx) fail('无效瓦片坐标', 400);
  const layer = (ctx.query && ctx.query.get('layer')) === 'cia' ? 'cia' : 'img';
  const tk = cleanTdtKey(getMeta('settings', {}).tiandituKey);
  if (!tk) fail('未配置天地图 Key', 400);
  const ck = `${tk.slice(-8)}|${layer}|${z}|${y}|${x}`;
  const hit = _tdtTileCache.get(ck);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return { [RAW]: { type: hit.ct, body: hit.buf } };
  let res;
  try { res = await fetchTdtTile(layer, z, y, x, tk); } catch (e) { fail('拉取天地图瓦片超时，请检查服务器外网连通性', 502); }
  if (!res.ct.startsWith('image/')) {
    let reason = `天地图返回异常（HTTP ${res.status}）`;
    try { const j = JSON.parse(res.buf.toString('utf8')); if (j.resolve || j.msg) reason = j.resolve || j.msg; } catch {}
    fail(reason, 502);
  }
  if (_tdtTileCache.size >= 240) _tdtTileCache.delete(_tdtTileCache.keys().next().value);
  _tdtTileCache.set(ck, { ct: res.ct, buf: res.buf, at: Date.now() });
  return { [RAW]: { type: res.ct, body: res.buf } };
}, { perm: 'field.view' });
route('POST', '/api/field-plots', ctx => saveFieldPlot(ctx, null), { perm: 'field.edit' });
route('POST', '/api/field-plots/batch', ctx => tx(() => {
  const b = ctx.body || {};
  const ids = Array.isArray(b.ids) ? [...new Set(b.ids.map(x => str(x, 64)).filter(Boolean))] : [];
  if (!ids.length) fail('请选择至少一块地块');
  const updated = [];
  for (const id of ids) {
    const p = get('fieldPlots', id);
    if (!p) continue;
    if ('color' in b) p.color = str(b.color, 20);
    if ('project' in b) p.project = str(b.project, 80);
    if ('crop' in b && b.crop !== '') p.crop = str(b.crop, 60);
    put('fieldPlots', p);
    updated.push(p);
  }
  audit(ctx, '批量更新地块', `共 ${updated.length} 块`);
  return { count: updated.length, items: updated };
}), { perm: 'field.edit' });
route('PUT', '/api/field-plots/:id', ctx => saveFieldPlot(ctx, ctx.params.id), { perm: 'field.edit' });
route('DELETE', '/api/field-plots/:id', ctx => tx(() => {
  const o = get('fieldPlots', ctx.params.id) || fail('地块不存在', 404);
  del('fieldPlots', o.id); audit(ctx, '删除地块', o.name); return { ok: true };
}), { perm: 'field.edit' });
function createFarmLog(ctx,noTx=false){const run=() => {
  const b = ctx.body || {};
  const rawPlotIds = Array.isArray(b.plotIds) ? b.plotIds.map(x => str(x, 64)).filter(Boolean) : (b.plotId ? [str(b.plotId, 64)] : []);
  const uniqPlotIds = [...new Set(rawPlotIds)];
  const matchedPlots = uniqPlotIds.map(pid => get('fieldPlots', pid)).filter(Boolean);
  if (matchedPlots.length !== uniqPlotIds.length) fail('选择的地块不存在，请刷新');
  if (new Set(matchedPlots.map(p=>p.project||'')).size>1 || new Set(matchedPlots.map(p=>p.crop||'')).size>1) fail('不同项目或作物的地块请分别登记，避免面积和成本归属错误',409);
  const firstPlot = matchedPlots[0] || null;
  const date = isDate(b.date) ? b.date : today();
  const task = str(b.task, 100) || fail('请填写农事安排 / 内容');
  const photos = cleanPhotos(b.photos);
  const sd = b.stockDocId ? get('stockDocs', str(b.stockDocId, 64)) : null;
  const materials = Array.isArray(b.materials)
    ? b.materials.filter(m => m && str(m.name, 80)).slice(0, 30).map(m => ({ productId: str(m.productId, 64), name: str(m.name, 80), qty: round2(Math.max(0, Number(m.qty || 0))), unit: str(m.unit, 20) }))
    : (sd ? (sd.items || []).map(i => { const p = get('products', i.productId) || {}; return { productId: i.productId, name: p.name || '', qty: i.qty, unit: i.unit || p.unit || '' }; }) : []);
  const areaMu = round2(matchedPlots.reduce((s, p) => s + (+p.areaMu || 0), 0)) || round2(Math.max(0, Number(b.areaMu || 0)));
  const project = str(b.project, 80) || (firstPlot ? firstPlot.project || '' : '') || (sd ? sd.project || '' : '');
  const laborCount = Math.max(0, Math.round(Number(b.laborCount || 0)));
  const laborHours = round2(Math.max(0, Number(b.laborHours || 0)));
  const laborRate = round2(Math.max(0, Number(b.laborRate || 0)));
  const laborCost = ctx.agFarmBatch?round2(Number(b.laborCostOverride)):round2(laborCount * laborHours * laborRate);
  const laborEmp = b.laborEmpId ? get('employees', str(b.laborEmpId, 64)) : null;
  const farmLogId=uid();
  if (b.syncPayroll && (!laborEmp || !(laborCost>0))) fail('同步工资须选择临工/代表，并填写有效人数、工时和工价');
  if (b.syncPayroll && !ctx.perms.has('hr')) fail('同步工资需要人事权限，请由人事确认用工结算',403);
  const businessPending=AGRI.approvalEnabled(getMeta('settings',{}),'farm');
  let attendanceId = '';
  if (b.syncPayroll && laborEmp && laborCost > 0 && !businessPending) {
    const att = {
      id: uid(), empId: laborEmp.id, empName: laborEmp.name, dept: laborEmp.dept || '',
      farmLogId, project, date, days:0, laborHours:round2(laborCount*laborHours), overtime:0, bonus:laborCost, fine:0,
      note: `农事用工：${task}${project ? ' [' + project + ']' : ''}（${laborCount}人×${laborHours}工时×¥${laborRate}）`,
      creator: ctx.user.name, createdAt: new Date().toISOString()
    };
    put('attendance', att);
    attendanceId = att.id;
  }
  const rec = {
    id: farmLogId,...(ctx.agFarmBatch?{batchId:str(b.batchId,64)}:{}),creatorId:ctx.user.id,creator:ctx.user.name,version:1,status:businessPending?'待确认':'已确认',payrollRequested:!!b.syncPayroll,...(businessPending?{approval:{state:'pending',submittedBy:ctx.user.id}}:{}),
    plotId: firstPlot ? firstPlot.id : '',
    plotIds: matchedPlots.map(p => p.id),
    plotName: matchedPlots.length ? matchedPlots.map(p => p.name).join('、') : str(b.plotName, 160),
    areaMu,
    date, crop: str(b.crop, 60) || (firstPlot ? firstPlot.crop || '' : ''), task, owner: str(b.owner, 40) || ctx.user.name,
    project,
    stockDocId: sd ? sd.id : '',
    stockDocNo: sd ? sd.no : '',
    ...(materials.length ? { materials } : {}),
    ...(laborCount > 0 ? { laborCount, laborHours, laborRate, laborCost, laborEmpId: laborEmp ? laborEmp.id : '', laborEmpName: laborEmp ? laborEmp.name : '', ...(attendanceId ? { attendanceId } : {}) } : {}),
    note: str(b.note, 400), ...(photos.length ? { photos } : {}), createdAt: new Date().toISOString()
  };
  put('farmLogs', rec); audit(ctx, '农事记录', `${rec.plotName || ''} ${rec.task}`); return rec;
};return noTx?run():tx(run);}
route('POST','/api/farm-logs',ctx=>createFarmLog(ctx),{perm:'farm.edit'});
route('DELETE', '/api/farm-logs/:id', ctx => tx(() => {
  const o = get('farmLogs', ctx.params.id) || fail('农事记录不存在', 404);
  if(o.attendanceId){const att=get('attendance',o.attendanceId);if(att){if(list('payrolls').some(p=>p.paid && String(att.date).startsWith(p.month))) fail('关联工资已发放，不能删除农事记录，请先核对工资',409);del('attendance',att.id);list('payrolls').filter(p=>!p.paid && String(att.date).startsWith(p.month)).forEach(p=>{p.needsRegenerate=true;put('payrolls',p);});}}
  del('farmLogs', o.id); audit(ctx, '删除农事记录', o.task); return { ok: true };
}), { perm: 'farm.edit' });

/* ---------- #160/#161 序列号提交后修改并同步关联单据与流水 ---------- */
route('PUT', '/api/serials/:id', ctx => tx(() => {
  const rec = get('serials', ctx.params.id) || fail('序列号记录不存在', 404);
  const b = ctx.body || {};
  const newSn = str(b.sn, 64);
  if (!newSn) fail('请输入新的序列号');
  if (newSn === rec.sn) return { ...rec, updatedRefs: 0 };
  if (serialsOf(rec.productId).some(r => r.id !== rec.id && r.sn === newSn)) fail(`序列号「${newSn}」已存在于该商品记录中`);
  const oldSn = rec.sn;
  rec.sn = newSn;
  const reason = str(b.reason, 120);
  if (reason) rec.lastEditReason = reason;
  rec.editedAt = new Date().toISOString();
  rec.editedBy = ctx.user.name;
  put('serials', rec);
  let updatedRefs = 0;
  const replaceArr = arr => {
    if (!Array.isArray(arr)) return false;
    let changed = false;
    for (let i = 0; i < arr.length; i++) {
      if (arr[i] === oldSn) { arr[i] = newSn; changed = true; }
    }
    return changed;
  };
  for (const col of ['stockDocs', 'transferDocs', 'sales', 'purchases', 'salesReturns', 'purchaseReturns']) {
    for (const doc of list(col)) {
      let hit = false;
      for (const it of doc.items || []) {
        if (it.productId === rec.productId && replaceArr(it.serials)) hit = true;
      }
      if (hit) { put(col, doc); updatedRefs++; }
    }
  }
  for (const l of list('stockLogs')) {
    if (l.productId === rec.productId && replaceArr(l.serials)) { put('stockLogs', l); updatedRefs++; }
  }
  const prod = get('products', rec.productId) || {};
  audit(ctx, '修改序列号', `${prod.name || rec.productId}: ${oldSn} → ${newSn}${reason ? '（' + reason + '）' : ''}`);
  return { ...rec, oldSn, updatedRefs };
}), { perm: ctx => ctx.perms.has('inv.in') ? 'inv.in' : ctx.perms.has('inv.out') ? 'inv.out' : 'inv.checkpost' });

/* ---------- #164 独立销售出库单补转销售订单（客户对账打通） ---------- */
route('POST', '/api/stockdocs/:id/link-sale', ctx => tx(() => {
  const o = get('stockDocs', ctx.params.id) || fail('出库单不存在', 404);
  assertStoreAllowed(ctx, o.wh || o.storeId, '出库单');
  ownDoc(ctx, o);
  const oldCustomer = o.customerId ? get('customers', o.customerId) : list('customers').find(c => c.name === o.party);
  if (oldCustomer && !canSeeCustomer(oldCustomer, ctx)) fail('只能关联自己负责客户的出库单', 403);
  if (o.dir !== 'out' || o.type !== '销售出库') fail('只有销售出库单可以转为销售订单');
  if (o.status === '已作废') fail('已作废的出库单不能关联销售订单');
  if (o.srcOrderId) fail('该出库单已关联来源订单：' + (o.srcOrderNo || o.srcOrderId));
  const b = ctx.body || {};
  const cust = b.customerId ? get('customers', str(b.customerId, 64)) : (o.customerId ? get('customers', o.customerId) : list('customers').find(c => c.name === o.party));
  if (!cust) fail('请选择关联客户');
  if (!allParties(ctx) && !canSeeCustomer(cust, ctx)) fail('只能操作自己负责的客户', 403);
  if(needOrderApprove('sales')&&!ctx.perms.has('sales.approve'))fail('已开启销售审核，请先走销售订单审批或由销售审核人补录',403);
  const so = {
    id: uid(), no: nextNo(ORD.sales), customerId: cust.id, date: o.date || today(),
    remark: str(b.remark, 500) || `由销售出库单 ${o.no} 补转`, handler: o.handler || ctx.user.name,
    ...(o.address ? { address: o.address } : {}),
    discount: 0,
    items: (o.items || []).map(i => {
      const p = get('products', i.productId) || {};
      const uPrice = i.sale != null && i.sale !== '' ? round4(Number(i.sale)) : round4(Number(p.price || 0));
      return { productId: i.productId, unit: i.unit || p.unit || '个', rate: i.rate || 1, uqty: i.uqty || i.qty, qty: i.qty, price: uPrice, lineDiscount: 0, ...(i.serials ? { serials: i.serials } : {}) };
    }),
    status: o.status === '正常' ? '已完成' : '待发货', received: 0, wh: o.wh || DEFAULT_WH, storeId: o.wh || DEFAULT_WH,
    creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString()
  };
  if(needOrderApprove('sales'))Object.assign(so,{approver:ctx.user.name,approvedAt:new Date().toISOString(),approvalSource:'库存补录'});
  Object.assign(so,uxOrderTerms(ctx,'sales',so,null));
  put('sales', so);
  o.customerId = cust.id;
  o.party = cust.name;
  o.srcOrderId = so.id;
  o.srcOrderNo = so.no;
  o.srcOrderKind = 'sales';
  put('stockDocs', o);
  syncSourceOrder(ctx, o);
  audit(ctx, '出库转销售单', `${o.no} → ${so.no}`);
  return { sale: so, stockDoc: maskStockDoc(ctx, o) };
}), { perm: 'sales' });

/* ---------- #162 维修工单模块（登记 → 检测/报价 → 维修领料 → 完工交付 → 收款/作废） ---------- */
const REPAIR = { col: 'repairOrders', prefix: 'WX', title: '维修工单' };
const REPAIR_STATUSES = ['待检测', '已报价', '维修中', '已完工', '已交付'];
const repairPerm = ctx => (ctx.perms.has('sales') ? 'sales' : ctx.perms.has('inv.out') ? 'inv.out' : 'finance');
function repairIssues(o) {
  const ids=[...new Set([o.stockDocId,...(o.parts||[]).map(i=>i.issueId)].filter(Boolean))];
  return ids.map(id=>get('stockDocs',id)).filter(s=>s&&s.status!=='已作废');
}
function repairLine(o,idx) {
  const part=o.parts[idx],id=part.issueId||o.stockDocId;
  const sd=id&&get('stockDocs',id);
  const n=o.parts.slice(0,idx).filter(i=>(i.issueId||o.stockDocId)===id).length;
  if(id&&(!sd||sd.status!=='正常'||sd.items[n]?.productId!==part.productId||sd.items[n].qty!==part.qty))fail('配件与领料单不一致，请先核对原领料单',409);
  return {sd,n};
}
const maskRepair = (ctx, rec) => seesCost(ctx.perms) ? rec : { ...rec, parts: (rec.parts || []).map(({ cost, ...i }) => i) };
function repairTechnician(b, old, ctx) {
  const changed = !old || 'technician' in b || 'technicianId' in b;
  if (!changed) return {technician:old.technician,technicianId:old.technicianId||''};
  const name = str(b.technician,40) || old?.technician || ctx.user.name;
  const requested = b.technicianId || (old?.technician === name ? old.technicianId : '');
  const matches = list('employees').filter(e=>e.name===name);
  const emp = requested ? get('employees',str(requested,64)) || fail('维修员不存在') : matches.length===1 ? matches[0] : null;
  if (!requested && matches.length>1) fail('存在同名维修员，请按员工编号选择',409);
  return {technician:emp?.name || name,technicianId:emp?.id || ''};
}
function cleanRepairParts(ctx, rawParts) {
  return (Array.isArray(rawParts) ? rawParts : []).filter(i => i && i.productId && Number(i.qty) > 0).map(i => {
    const p = get('products', str(i.productId, 64)) || fail('配件商品不存在');
    if(p.archived)fail('配件已停用');
    if (p.serial) fail(`维修领料暂不支持序列号商品「${p.name}」`);
    const converted = unitQty(p, i), q = converted.uqty ?? converted.qty;
    const u = converted.unit || p.unit || '个', rate = converted.rate || 1, qty = converted.qty;
    const price = round4(Math.max(0, Number(i.price != null ? i.price : (p.price || 0) * rate)));
    return { productId: p.id, name: p.name, unit: u, rate, uqty: q, qty, price, amount: round2(q * price), warranty: str(i.warranty, 60) };
  });
}
function repairLack(items,wh){return Object.entries(qtyByProduct(items)).map(([pid,q])=>({p:get('products',pid),q})).filter(x=>x.p && whQty(x.p,wh)<x.q);}
function createRepairAutoPurchase(ctx, lack, no, deviceName, date) {
  if (!lack.length) return null;
  const suppliers=list('suppliers').filter(x=>!x.archived);
  const sup=ctx.body.autoSupplierId?suppliers.find(x=>x.id===ctx.body.autoSupplierId):suppliers.length===1?suppliers[0]:null;
  if (!ctx.perms.has('purchase')) fail('缺料自动采购需要采购权限',403);
  if (!sup) fail('请先选择有效供应商，才能自动生成缺料采购单',409);
  const items = lack.map(l=>({productId:l.p.id,qty:round4(l.q-Math.max(0,whQty(l.p,ctx.repairWh||DEFAULT_WH))),price:l.p.cost||0}));
  const po = saveOrder({...ctx,body:{partyId:sup.id,date:date||today(),remark:`维修工单 ${no}（${deviceName}）领料缺口自动补货`,items}},'purchase',null,true);
  audit(ctx, '维修缺料自动生成采购单', `${po.no} ← ${no}`);
  return po;
}
route('POST', '/api/repairs', ctx => tx(() => {
  const b = ctx.body || {};
  const deviceName = str(b.deviceName, 100) || fail('请填写维修设备 / 商品名称');
  let cust = b.customerId ? get('customers', str(b.customerId, 64)) : null;
  if (cust && !allParties(ctx) && !canSeeCustomer(cust, ctx)) fail('只能为自己负责的客户新建维修工单', 403);
  const customerName = cust ? cust.name : str(b.customerName, 80);
  const reqPhone = str(b.phone, 40);
  if (!cust && b.saveToCustomers && customerName) {
    const existing = list('customers').find(c => c.name === customerName && (!reqPhone || !c.phone || c.phone === reqPhone));
    if (existing) {
      if(!canSeeCustomer(existing,ctx))fail('该客户不在授权范围内',403);
      cust = existing;
    } else {
      const nc = {
        id: uid(), name: customerName, contact: customerName, phone: reqPhone, email: '',
        level: '普通', address: '', remark: '由维修工单新建同步',
        ownerId: ctx.user.id, ownerName: ctx.user.name, creatorId: ctx.user.id,
        prices: {}, followups: [], createdAt: today()
      };
      put('customers', nc);
      cust = nc;
      audit(ctx, '维修建单同步新增客户', customerName);
    }
  }
  const date = isDate(b.date) ? b.date : today();
  const wh = pickWh(b.wh);
  const parts = cleanRepairParts(ctx, b.parts);
  if (parts.length && !ctx.perms.has('inv.out')) fail('领用维修配件需要「开出库单」权限', 403);
  if (parts.length && needApprove('out') && !ctx.perms.has('inv.approve')) fail('已开启出库审核，维修领料还需要审核权限', 403);
  const id = uid(), no = nextNo(REPAIR);
  let stockDocId = '', stockDocNo = '', autoPo = null;
  if (parts.length) {
    const lack = repairLack(parts, wh);
    if (lack.length && !b.autoPurchaseOnLack) fail(lackText(lack, wh));
    if (lack.length && b.autoPurchaseOnLack) { ctx.repairWh=wh; autoPo = createRepairAutoPurchase(ctx, lack, no, deviceName, date); }
    parts.forEach(i => {
      const p = get('products', i.productId);
      const m = moveStock(ctx, p, -i.qty, '领料出库', no, deviceName, { wh, date, allowNeg: !!b.autoPurchaseOnLack });
      i.cost = m.unit;
      if (m.alloc) i.batches = m.alloc;
    });
    const sd = {
      id: uid(), no: nextNo(DOC.out), dir: 'out', type: '领料出库', wh, date, time: hhmm(),
      party: customerName || deviceName, handler: str(b.technician, 32) || ctx.user.name, remark: `维修工单领料 ${no} · ${deviceName}`,
      srcOrderId: id, srcOrderNo: no, srcOrderKind: 'repair',
      items: parts.map(i => ({ productId: i.productId, unit: i.unit, qty: i.qty, rate:i.rate||1, uqty:i.uqty??i.qty, price: i.cost || 0, sale: i.price/(i.rate||1), usale:i.price, ...(i.batches ? { batches: i.batches } : {}), note: '维修 ' + no })),
      status: '正常', creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString(), printCount: 0,
      ...(needApprove('out') ? { approver: ctx.user.name, approvedAt: new Date().toISOString() } : {})
    };
    put('stockDocs', sd); stockDocId = sd.id; stockDocNo = sd.no;
  }
  const cleanServiceItems = arr => (Array.isArray(arr) ? arr : []).filter(x => x && str(x.name, 80)).map(x => ({ name: str(x.name, 80), amount: round2(Math.max(0, Number(x.amount || 0))), warranty: str(x.warranty, 60), note: str(x.note, 120) }));
  const serviceItems = cleanServiceItems(b.serviceItems);
  const serviceTotal = round2(serviceItems.reduce((s, i) => s + i.amount, 0));
  const partsTotal = round2(parts.reduce((s, i) => s + i.amount, 0));
  const laborFee = round2(Math.max(0, Number(b.laborFee || 0)));
  const otherFee = round2(Math.max(0, Number(b.otherFee || 0)));
  const totalAmount = round2(partsTotal + serviceTotal + laborFee + otherFee);
  const tech = repairTechnician(b,null,ctx), techName=tech.technician;
  const techEmp = tech.technicianId ? get('employees',tech.technicianId) : null;
  const commissionPct = round2(Math.min(100, Math.max(0, Number(b.commissionPct != null ? b.commissionPct : (techEmp ? techEmp.commissionPct || 0 : 0)))));
  const commissionAmount = round2(totalAmount * commissionPct / 100);
  const status = REPAIR_STATUSES.includes(b.status) ? b.status : '待检测';
  const shareToken = crypto.randomBytes(8).toString('hex');
  const rec = {
    id, no, date, wh, shareToken,
    customerId: cust ? cust.id : '', customerName, phone: str(b.phone, 40) || (cust ? cust.phone || '' : ''),
    deviceName, deviceModel: str(b.deviceModel, 80), serialNo: str(b.serialNo, 64),
    faultDesc: str(b.faultDesc, 400), diagnosis: str(b.diagnosis, 400),
    ...tech,
    parts, partsTotal, serviceItems, serviceTotal, laborFee, otherFee, totalAmount,
    commissionPct, commissionAmount, paid: 0,
    stockDocId, stockDocNo, ...(autoPo ? { autoPurchaseId: autoPo.id, autoPurchaseNo: autoPo.no, autoPurchaseIds: [autoPo.id] } : {}),
    ...(b.sourceRef ? { sourceRef: str(b.sourceRef, 80) } : {}),
    status, ...(['已完工', '已交付'].includes(status) ? { completedAt: date } : {}),
    remark: str(b.remark, 400),
    logs: [{ at: new Date().toISOString(), by: ctx.user.name, action: '接单登记', note: `${deviceName}${b.faultDesc ? ' · ' + str(b.faultDesc, 80) : ''}${autoPo ? '（缺料已自动生成采购单 ' + autoPo.no + '）' : ''}` }],
    creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString()
  };
  put('repairOrders', rec); audit(ctx, '新建维修工单', `${no} ${deviceName}`); return maskRepair(ctx, rec);
}), { perm: repairPerm });
route('PUT', '/api/repairs/:id', ctx => tx(() => {
  const o = get('repairOrders', ctx.params.id) || fail('维修工单不存在', 404), b = ctx.body || {};
  if (!allParties(ctx) && o.creatorId !== ctx.user.id && (!o.customerId || !canSeeCustomer(get('customers', o.customerId), ctx))) fail('只能操作自己负责的维修工单', 403);
  if (o.status === '已作废') fail('已作废维修工单不能修改');
  const isDone = ['已完工', '已交付'].includes(o.status);
  const canApproveEdit = ctx.user.role === 'admin' || ctx.perms.has('inv.approve') || ctx.perms.has('settings');
  const onlyStatusForward = o.status === '已完工' && b.status === '已交付' && Object.keys(b).every(k=>['status','logNote','idempotencyKey'].includes(k));
  if (isDone && !onlyStatusForward) {
    if (!b.approvedEdit) fail('已完工/已交付工单修改需要审核确认', 409);
    if (!canApproveEdit) fail('需要管理员或审核权限才能修改已完工工单', 403);
  }
  const changes = [];
  if (isDone && b.approvedEdit) changes.push('审核通过修改' + (b.approveReason ? `（${str(b.approveReason, 80)}）` : ''));
  if (REPAIR_STATUSES.includes(b.status) && b.status !== o.status) {
    changes.push(`状态：${o.status} → ${b.status}`);
    o.status = b.status;
    if(!['已完工','已交付'].includes(b.status))delete o.completedAt;
    if (['已完工', '已交付'].includes(b.status) && !o.completedAt) o.completedAt = today();
  }
  if ('diagnosis' in b) o.diagnosis = str(b.diagnosis, 400);
  if ('faultDesc' in b) o.faultDesc = str(b.faultDesc, 400);
  const techChanged = ('technicianId' in b && b.technicianId !== o.technicianId) || ('technician' in b && b.technician !== o.technician);
  Object.assign(o,repairTechnician(b,o,ctx));
  if ('remark' in b) o.remark = str(b.remark, 400);
  if ('laborFee' in b) o.laborFee = round2(Math.max(0, Number(b.laborFee || 0)));
  if ('otherFee' in b) o.otherFee = round2(Math.max(0, Number(b.otherFee || 0)));
  if (Array.isArray(b.serviceItems)) {
    o.serviceItems = b.serviceItems.filter(x => x && str(x.name, 80)).map(x => ({
      name: str(x.name, 80), amount: round2(Math.max(0, Number(x.amount || 0))), cost: round2(Math.max(0, Number(x.cost || 0))),
      technician: str(x.technician, 40), warranty: str(x.warranty, 60), note: str(x.note, 120)
    }));
  }
  if (Array.isArray(b.repairItems)) {
    o.repairItems = b.repairItems.filter(x => x && str(x.name, 80)).map(x => ({
      name: str(x.name, 80), fee: round2(Math.max(0, Number(x.fee || 0))), cost: round2(Math.max(0, Number(x.cost || 0))),
      technician: str(x.technician, 40), fault: str(x.fault, 160), process: str(x.process, 200),
      serialNo: str(x.serialNo, 60), warranty: str(x.warranty, 60), handleMode: str(x.handleMode, 40), tag: str(x.tag, 40)
    }));
  }
  if (Array.isArray(b.serviceItems) || Array.isArray(b.repairItems)) {
    const svcSum = (o.serviceItems || []).reduce((s, i) => s + Number(i.amount || 0), 0);
    const repSum = (o.repairItems || []).reduce((s, i) => s + Number(i.fee || 0), 0);
    o.serviceTotal = round2(svcSum + repSum);
  }
  if ('commissionPct' in b) o.commissionPct = round2(Math.min(100, Math.max(0, Number(b.commissionPct || 0))));
  else if (techChanged) {
    const techEmp = o.technicianId ? get('employees',o.technicianId) : null;
    if (techEmp && techEmp.commissionPct != null) o.commissionPct = round2(Math.min(100, Math.max(0, Number(techEmp.commissionPct || 0))));
  }
  if (!o.shareToken) o.shareToken = crypto.randomBytes(8).toString('hex');
  if(b.updatePartPrice||b.removePartIndex!=null||b.addParts?.length){
    if((b.partsVersion!=null&&b.partsVersion!==(o.partsVersion||0)) || (b.partsVersion==null&&o.removedParts&&(b.updatePartPrice||b.removePartIndex!=null)))fail('配件已变化，请重新打开维修工单核对明细',409);
    o.partsVersion=(o.partsVersion||0)+1;
  }
  if (b.updatePartPrice && typeof b.updatePartPrice === 'object') {
    const idx = Number(b.updatePartPrice.index), price = round4(Math.max(0, Number(b.updatePartPrice.price)));
    if (!Number.isInteger(idx) || idx < 0 || idx >= (o.parts || []).length) fail('配件行不存在');
    const pt = o.parts[idx];
    const oldP = pt.price;
    pt.price = price;
    if ('warranty' in b.updatePartPrice) pt.warranty = str(b.updatePartPrice.warranty, 60);
    pt.amount = round2((pt.uqty || pt.qty) * price);
    o.partsTotal = round2(o.parts.reduce((s, i) => s + i.amount, 0));
    const {sd,n}=repairLine(o,idx);
    if(sd){sd.items[n].sale=price/(pt.rate||1);sd.items[n].usale=price;put('stockDocs',sd);}
    changes.push(`修改配件「${pt.name}」单价 ${oldP} → ${price}`);
  }
  if (b.removePartIndex != null) {
    if (!ctx.perms.has('inv.out') && !ctx.perms.has('inv.void')) fail('删除已领配件需要出库或作废权限', 403);
    const idx = Number(b.removePartIndex);
    if (!Number.isInteger(idx) || idx < 0 || idx >= (o.parts || []).length) fail('配件行不存在');
    const {sd,n}=repairLine(o,idx);
    const [pt] = o.parts.splice(idx, 1);o.removedParts=true;
    const p = get('products', pt.productId);
    if (p) moveStock(ctx, p, pt.qty, '退料入库', o.no, o.deviceName, { price: pt.cost != null ? pt.cost : (p.cost || 0), wh: o.wh || DEFAULT_WH, ...(p.batch && pt.batches ? { alloc: pt.batches } : {}) });
    if(sd){
      if(sd.items.length===1){
        Object.assign(sd,{status:'已作废',voidBy:ctx.user.name,voidAt:new Date().toISOString()});
        if(o.stockDocId===sd.id){
          o.stockDocId=o.parts.at(-1)?.issueId||'';
          o.stockDocNo=get('stockDocs',o.stockDocId)?.no||'';
        }
      }else sd.items.splice(n,1);
      put('stockDocs',sd);
    }
    o.partsTotal = round2(o.parts.reduce((s, i) => s + i.amount, 0));
    changes.push(`删除已领配件「${pt.name}」×${pt.qty} 并退回库存`);
  }
  if (Array.isArray(b.addParts) && b.addParts.length) {
    if (!ctx.perms.has('inv.out')) fail('追加维修领料需要「开出库单」权限', 403);
    if (needApprove('out') && !ctx.perms.has('inv.approve')) fail('已开启出库审核，维修领料还需要审核权限', 403);
    const added = cleanRepairParts(ctx, b.addParts);
    const wh = o.wh || DEFAULT_WH;
    const lack = repairLack(added, wh);
    let autoPo = null;
    if (lack.length && !b.autoPurchaseOnLack) fail(lackText(lack, wh));
    if (lack.length && b.autoPurchaseOnLack) { ctx.repairWh=wh; autoPo = createRepairAutoPurchase(ctx, lack, o.no, o.deviceName, today()); }
    added.forEach(i => {
      const p = get('products', i.productId);
      const m = moveStock(ctx, p, -i.qty, '领料出库', o.no, o.deviceName, { wh, date: today(), allowNeg: !!b.autoPurchaseOnLack });
      i.cost = m.unit;
      if (m.alloc) i.batches = m.alloc;
    });
    o.parts = [...(o.parts || []), ...added];
    o.partsTotal = round2(o.parts.reduce((s, i) => s + i.amount, 0));
    const sd = o.stockDocId ? get('stockDocs', o.stockDocId) : null;
    const newItems = added.map(i => ({ productId: i.productId, unit: i.unit, qty: i.qty, rate:i.rate||1, uqty:i.uqty??i.qty, price: i.cost || 0, sale: i.price/(i.rate||1), usale:i.price, ...(i.batches ? { batches: i.batches } : {}), note: '维修 ' + o.no }));
    if (sd && sd.status === '正常' && sd.date===today()) {
      sd.items = [...(sd.items || []), ...newItems];
      if (needApprove('out')) Object.assign(sd, { approver: ctx.user.name, approvedAt: new Date().toISOString() });
      put('stockDocs', sd);
    } else {
      const nsd = {
        id: uid(), no: nextNo(DOC.out), dir: 'out', type: '领料出库', wh, date: today(), time: hhmm(),
        party: o.customerName || o.deviceName, handler: o.technician || ctx.user.name, remark: `维修工单领料 ${o.no} · ${o.deviceName}`,
        srcOrderId: o.id, srcOrderNo: o.no, srcOrderKind: 'repair',
        items: newItems, status: '正常', creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString(), printCount: 0,
        ...(needApprove('out') ? { approver: ctx.user.name, approvedAt: new Date().toISOString() } : {})
      };
      if(sd&&sd.status==='正常')for(const part of o.parts.slice(0,-added.length))part.issueId??=sd.id;
      put('stockDocs', nsd); o.stockDocId = nsd.id; o.stockDocNo = nsd.no;
    }
    if (autoPo) { o.autoPurchaseId = autoPo.id; o.autoPurchaseNo = autoPo.no; o.autoPurchaseIds = [...new Set([...(o.autoPurchaseIds || []), autoPo.id])]; }
    for(const part of added)part.issueId=o.stockDocId;
    changes.push(`领用配件 ${added.length} 项` + (autoPo ? `（缺料已生成采购单 ${autoPo.no}）` : ''));
  }
  const nextTotal = round2((o.partsTotal || 0) + (o.serviceTotal || 0) + (o.laborFee || 0) + (o.otherFee || 0));
  if (nextTotal + 0.001 < (o.paid || 0)) fail(`工单已收款 ¥${(o.paid || 0).toFixed(2)}，修改后总额不能低于已收金额`);
  o.totalAmount = nextTotal;
  o.commissionAmount = round2(nextTotal * (o.commissionPct || 0) / 100);
  o.logs = [...(o.logs || []), { at: new Date().toISOString(), by: ctx.user.name, action: changes.length ? changes.join('；') : '更新工单', note: str(b.logNote, 200) || (b.diagnosis ? str(b.diagnosis, 80) : '') }].slice(-40);
  put('repairOrders', o); audit(ctx, '更新维修工单', `${o.no} ${o.status}`); return maskRepair(ctx, o);
}), { perm: repairPerm });
route('DELETE', '/api/repairs/:id', ctx => tx(() => {
  const o = get('repairOrders', ctx.params.id) || fail('维修工单不存在', 404), b = ctx.body || {};
  if (!allParties(ctx) && o.creatorId !== ctx.user.id && (!o.customerId || !canSeeCustomer(get('customers',o.customerId),ctx))) fail('只能操作自己负责的维修工单',403);
  const canApproveDel = ctx.user.role === 'admin' || ctx.perms.has('inv.approve') || ctx.perms.has('settings');
  if (!canApproveDel) fail('删除维修工单需要管理员或审核权限', 403);
  if ((o.paid || 0) > 0) fail('已有收款记录，无法删除');
  if (o.status !== '已作废' && ((o.parts && o.parts.length) || o.stockDocId)) {
    const sd = o.stockDocId ? get('stockDocs', o.stockDocId) : null;
    if (!sd || sd.status !== '已作废') {
      for (const i of (o.parts || [])) {
        const p = get('products', i.productId);
        if (p) moveStock(ctx, p, i.qty, '删除冲回', o.no, o.deviceName, { price: i.cost != null ? i.cost : (p.cost || 0), wh: o.wh || DEFAULT_WH, ...(p.batch && i.batches ? { alloc: i.batches } : {}), voided: true });
      }
      for(const issue of repairIssues(o))put('stockDocs',{...issue,status:'已作废',voidBy:ctx.user.name,voidAt:new Date().toISOString()});
    }
  }
  list('stockLogs').filter(l=>[o.no,o.stockDocNo].includes(l.ref)&&!l.voided).forEach(l=>put('stockLogs',{...l,voided:true}));
  cancelRepairAutoPurchases(ctx, o, `关联维修工单 ${o.no} 删除自动取消`);
  del('repairOrders', o.id);
  audit(ctx, '审核删除维修工单', `${o.no}${b.reason ? ' · ' + str(b.reason, 120) : ''}`);
  return { ok: true };
}), { perm: repairPerm });
function cancelRepairAutoPurchases(ctx, o, reason) {
  const ids = [...new Set([...(o.autoPurchaseIds || []), ...(o.autoPurchaseId ? [o.autoPurchaseId] : [])])];
  const voidedNos = [];
  for (const pid of ids) {
    const po = get('purchases', pid);
    if (!po || po.status === '已作废' || po.status === '已入库' || (po.paid || 0) > 0) continue;
    const anyFulfilled = (po.items || []).some(i => (+i.fulfilledQty || 0) > 0);
    if (anyFulfilled) continue;
    if(linkedOrderDocs(po,'purchase',true).some(d=>d.status==='待审核'))fail('请先处理关联采购待审入库单',409);
    po.status = '已作废';
    po.voidReason = reason;
    po.voidBy = ctx.user.name;
    po.voidAt = new Date().toISOString();
    put('purchases', po);
    voidedNos.push(po.no);
    audit(ctx, '维修作废联动取消缺料采购单', `${po.no} ← ${o.no}`);
  }
  return voidedNos;
}
function fmtRepairLocalTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso).slice(0, 16).replace('T', ' ');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
route('GET', '/api/public/repair/:token', ctx => {
  const escH = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const tok = str(ctx.params.token, 64);
  const o = tok ? list('repairOrders').find(r => r.shareToken === tok) : null;
  if (!o) fail('工单不存在或链接已失效', 404);
  const comp = (getMeta('settings', {}).company || 'x.erp');
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>维修进度查询 · ${escH(o.no)}</title><style>body{font-family:system-ui,-apple-system,sans-serif;background:#f5f6f8;margin:0;padding:16px;color:#111}.card{max-width:520px;margin:0 auto;background:#fff;border-radius:14px;padding:18px;box-shadow:0 2px 12px rgba(0,0,0,.06)}h2{margin:0 0 6px;font-size:18px}.badge{display:inline-block;padding:2px 10px;border-radius:99px;background:#e8f0fe;color:#1a73e8;font-size:12px;font-weight:600}.row{display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid #eee;font-size:14px}.tl{margin-top:14px;border-left:2px solid #1a73e8;padding-left:12px}.tl div{margin-bottom:10px;font-size:13px}.muted{color:#666;font-size:12px}</style></head><body><div class="card"><div class="muted">${escH(comp)} · 维修进度查询</div><h2>${escH(o.deviceName)} <span class="badge">${escH(o.status)}</span></h2><div class="row"><span>工单号</span><b>${escH(o.no)}</b></div><div class="row"><span>接单日期</span><span>${escH(o.date || '')}</span></div>${o.deviceModel ? `<div class="row"><span>型号</span><span>${escH(o.deviceModel)}</span></div>` : ''}<div class="row"><span>故障描述</span><span>${escH(o.faultDesc || '-')}</span></div>${o.diagnosis ? `<div class="row"><span>检测结论</span><span>${escH(o.diagnosis)}</span></div>` : ''}<div class="row"><span>费用合计</span><b>¥${(+o.totalAmount || 0).toFixed(2)}（已付 ¥${(+o.paid || 0).toFixed(2)}）</b></div>${(o.serviceItems && o.serviceItems.length) ? `<div style="margin-top:10px;font-size:13px"><b>维修收费项：</b>${o.serviceItems.map(i => `${escH(i.name)} ¥${(+i.amount || 0).toFixed(2)}${i.warranty ? `（${escH(i.warranty)}）` : ''}`).join('、')}</div>` : ''}<div class="tl">${(o.logs || []).slice().reverse().map(l => `<div><b>${escH(l.action)}</b> <span class="muted" data-iso="${escH(l.at || '')}">${escH(fmtRepairLocalTime(l.at))}</span>${l.note ? `<div class="muted">${escH(l.note)}</div>` : ''}</div>`).join('')}</div></div><script>document.querySelectorAll('[data-iso]').forEach(function(el){var v=el.getAttribute('data-iso');if(!v)return;var d=new Date(v);if(isNaN(d.getTime()))return;var p=function(n){return String(n).padStart(2,'0');};el.textContent=d.getFullYear()+'-'+p(d.getMonth()+1)+'-'+p(d.getDate())+' '+p(d.getHours())+':'+p(d.getMinutes());});</script></body></html>`;
  return { [RAW]: { type: 'text/html; charset=utf-8', body: Buffer.from(html, 'utf8') } };
}, { auth: false });
route('POST', '/api/repairs/:id/pay', ctx => tx(() => {
  if(!ctx.perms.has('finance')&&!ctx.perms.has('sales'))fail('收款需要财务或销售权限',403);
  const o = get('repairOrders', ctx.params.id) || fail('维修工单不存在', 404), b = ctx.body || {};
  assertStoreAllowed(ctx, o.storeId || o.wh || DEFAULT_WH, '维修工单');
  if (!allParties(ctx) && o.creatorId !== ctx.user.id && (!o.customerId || !canSeeCustomer(get('customers', o.customerId), ctx))) fail('只能操作自己负责的维修工单', 403);
  if (o.status === '已作废') fail('已作废维修工单不能收款');
  const unpaid = round2(o.totalAmount - (o.paid || 0)), amount = round2(Number(b.amount));
  if (!(amount > 0) || amount > unpaid + 0.001) fail(`收款金额需在 0 ~ ${unpaid} 之间`);
  const acct = pickAccount(b);
  o.paid = round2((o.paid || 0) + amount);
  put('finance', { id: uid(), date: isDate(b.date) ? b.date : today(), type: 'income', category: '维修收款', amount, account: acct.id, method: acct.kind, ref: o.no, storeId: o.storeId || o.wh || DEFAULT_WH, note: str(b.note, 200) || `维修工单 · ${o.deviceName}`, operator: ctx.user.name });
  o.logs = [...(o.logs || []), { at: new Date().toISOString(), by: ctx.user.name, action: `收款 ¥${amount.toFixed(2)}`, note: acct.name }].slice(-40);
  put('repairOrders', o); audit(ctx, '维修工单收款', `${o.no} ¥${amount.toFixed(2)}`); return maskRepair(ctx, o);
}), { perm: repairPerm });
route('POST', '/api/repairs/:id/void', ctx => tx(() => {
  const o = get('repairOrders', ctx.params.id) || fail('维修工单不存在', 404);
  assertStoreAllowed(ctx, o.storeId || o.wh || DEFAULT_WH, '维修工单');
  if (!allParties(ctx) && o.creatorId !== ctx.user.id && (!o.customerId || !canSeeCustomer(get('customers', o.customerId), ctx))) fail('只能操作自己负责的维修工单', 403);
  if (o.status === '已作废') fail('维修工单已作废');
  if ((o.paid || 0) > 0) fail('已有收款记录，无法直接作废');
  const sd = o.stockDocId ? get('stockDocs', o.stockDocId) : null;
  if (((o.parts && o.parts.length) || sd) && (!sd || sd.status !== '已作废')) {
    if (!ctx.perms.has('inv.void') && !ctx.perms.has('inv.out')) fail('作废含配件领料的维修工单需要库存出库或作废权限', 403);
    const logs = list('stockLogs').filter(l => (l.ref === o.no || (o.stockDocNo && l.ref === o.stockDocNo)) && !l.voided);
    const issues=repairIssues(o);
    const returnItems = structuredClone((sd ? issues.flatMap(s=>s.items) : o.parts) || []);
    // Older releases discarded the allocations on repair documents; recover them from stock logs.
    const legacyProducts = new Set(returnItems.filter(i => get('products', i.productId)?.batch && !i.batches?.length).map(i => i.productId));
    for (const pid of legacyProducts) {
      const allocations = logs.filter(l => l.productId === pid && l.kind === '领料出库').flatMap(l => l.batches || []).map(b => ({ ...b }));
      const lines = returnItems.filter(i => i.productId === pid);
      if (round4(sum(allocations, b => b.qty)) !== round4(sum(lines, i => i.qty))) fail('历史维修领料缺少完整批次记录，请先核对原批次，不能自动退料', 409);
      for (const i of lines) {
        let left = i.qty; i.batches = [];
        for (const b of allocations) {
          const n = round4(Math.min(left, b.qty)); if (!(n > 0)) continue;
          const original = list('batches').find(x => x.productId === pid && x.wh === (o.wh || DEFAULT_WH) && x.no === b.no && (x.expDate || '') === (b.expDate || ''));
          i.batches.push({ ...b, ...(original?.prodDate ? { prodDate: original.prodDate } : {}), qty: n });
          b.qty = round4(b.qty - n); left = round4(left - n);
        }
      }
    }
    logs.forEach(l => put('stockLogs', { ...l, voided: true }));
    // The current stock document is authoritative: legacy earlier documents may already be reversed.
    for (const i of returnItems) {
      const p = get('products', i.productId);
      if (p) moveStock(ctx, p, i.qty, '作废冲回', o.no, o.deviceName, { price: sd ? i.price : (i.cost != null ? i.cost : p.cost || 0), wh: o.wh || DEFAULT_WH, ...(p.batch && i.batches ? { alloc: i.batches } : {}), voided: true });
    }
    for(const issue of issues)put('stockDocs',{...issue,items:returnItems.splice(0,issue.items.length),status:'已作废',voidBy:ctx.user.name,voidAt:new Date().toISOString()});
  }
  const voidedPos = cancelRepairAutoPurchases(ctx, o, `关联维修工单 ${o.no} 作废自动取消`);
  o.status = '已作废';
  const noteParts = [str((ctx.body || {}).reason, 120), voidedPos.length ? `已同步取消缺料采购单：${voidedPos.join('、')}` : ''].filter(Boolean).join('；');
  o.logs = [...(o.logs || []), { at: new Date().toISOString(), by: ctx.user.name, action: '作废工单', note: noteParts }].slice(-40);
  put('repairOrders', o); audit(ctx, '作废维修工单', o.no); return maskRepair(ctx, o);
}), { perm: repairPerm });
function financeAttachment(ctx, write = false) {
  const f=get('finance',ctx.params.id)||fail('收支记录不存在',404),P=ctx.perms;
  if(P.has('finance'))return f;
  if(!write&&P.has('reports.all')&&['sales','purchase','reports','agri'].some(p=>P.has(p)))return f;
  const customerAccess=o=>allParties(ctx)||isOwnOrder(o,ctx)||canSeeCustomer(get('customers',o.customerId),ctx);
  for(const [kind,C]of Object.entries(ORD))if(P.has(C.perm)){
    const o=list(C.col).find(o=>o.no===f.ref);
    if(o&&pmBusinessVisible(ctx,o)&&(!kind.startsWith('sales')||customerAccess(o)))return f;
  }
  const pp=list('partyPayments').find(p=>p.financeId===f.id);
  if(pp&&P.has(pp.partyType==='supplier'?'purchase':'sales')&&(pp.partyType==='supplier'||allParties(ctx)||pp.creatorId===ctx.user.id||canSeeCustomer(get('customers',pp.partyId),ctx)))return f;
  for(const [col,perm]of [['engJobs','sales'],['repairOrders','sales'],['grainDocs','grain.pay']]){
    const o=list(col).find(o=>o.no===f.ref);if(o&&P.has(perm)&&pmBusinessVisible(ctx,o)&&customerAccess(o))return f;
  }
  fail('无权访问这笔收支的附件',403);
}
route('POST', '/api/finance/:id/images', ctx => {
  const m = /^data:image\/[a-z+]+;base64,([A-Za-z0-9+/=]+)$/.exec(String((ctx.body || {}).data || '')) || fail('图片格式不正确');
  const buf = Buffer.from(m[1], 'base64');
  if (buf.length > IMG_MAX) fail('图片太大（最大 800 KB），请换一张或压缩后再传');
  const mime = imgMime(buf) || fail('只支持 JPG、PNG、WebP 图片');
  return tx(() => {
    const f = financeAttachment(ctx,true);
    const imgs = f.imgs || [];
    if (imgs.length >= 6) fail('每笔支付记录最多上传 6 张支付单凭证');
    const k = Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
    db.prepare('INSERT OR REPLACE INTO images (id, mime, data, updated_at) VALUES (?, ?, ?, ?)').run(`fin_${f.id}_${k}`, mime, buf, new Date().toISOString());
    f.imgs = [...imgs, k];
    put('finance', f); audit(ctx, '上传支付单凭证', f.ref || f.category || f.id);
    return { key: k, imgs: f.imgs };
  });
}, { perm: ctx => (ctx.perms.has('finance') ? 'finance' : ctx.perms.has('purchase') ? 'purchase' : 'sales') });
route('DELETE', '/api/finance/:id/images/:k', ctx => tx(() => {
  const f = financeAttachment(ctx,true);
  const k = str(ctx.params.k, 40);
  if (!(f.imgs || []).includes(k)) fail('附件不存在', 404);
  db.prepare('DELETE FROM images WHERE id = ?').run(`fin_${f.id}_${k}`);
  f.imgs = (f.imgs || []).filter(x => x !== k);
  put('finance', f); audit(ctx, '删除支付单凭证', f.ref || f.category || f.id);
  return { imgs: f.imgs };
}), { perm: ctx => (ctx.perms.has('finance') ? 'finance' : ctx.perms.has('purchase') ? 'purchase' : 'sales') });
route('GET', '/api/finance/:id/images/:k', ctx => {
  const f = financeAttachment(ctx);
  const k = str(ctx.params.k, 40);
  if (!(f.imgs || []).includes(k)) fail('附件不存在', 404);
  const row = db.prepare('SELECT mime, data FROM images WHERE id = ?').get(`fin_${f.id}_${k}`) || fail('图片已丢失', 404);
  return { [RAW]: { type: row.mime, body: Buffer.from(row.data) } };
}, { perm: ctx => (ctx.perms.has('finance') ? 'finance' : ctx.perms.has('purchase') ? 'purchase' : ctx.perms.has('sales') ? 'sales' : 'parties') });

route('POST', '/api/expenses', ctx => createExpense(ctx), { perm: expPerm });
route('PUT', '/api/expenses/:id', ctx => saveExpense(ctx, ctx.params.id), { perm: expPerm });
route('POST', '/api/expenses/:id/approve', ctx => approveExpense(ctx, ctx.params.id, true), { perm: expStepPerm });
route('POST', '/api/expenses/:id/reject', ctx => approveExpense(ctx, ctx.params.id, false), { perm: expStepPerm });
  route('POST', '/api/expenses/:id/addsigner', ctx => addExpenseSigner(ctx, ctx.params.id), { perm: expStepPerm });
  route('POST', '/api/expenses/:id/transfer', ctx => transferExpense(ctx, ctx.params.id), { perm: expStepPerm });
  route('POST', '/api/expenses/:id/urge', ctx => urgeExpense(ctx, ctx.params.id), { perm: expPerm });
  route('POST', '/api/expenses/:id/withdraw', ctx => withdrawExpense(ctx, ctx.params.id), { perm: expPerm });
route('POST', '/api/expenses/:id/pay', ctx => payExpense(ctx, ctx.params.id), { perm: 'finance' });
route('POST', '/api/expenses/:id/unpay', ctx => unpayExpense(ctx, ctx.params.id), { perm: 'finance' });
route('POST', '/api/expenses/:id/void', ctx => voidExpense(ctx, ctx.params.id), { perm: expPerm });
route('POST', '/api/expenses/:id/images', ctx => addExpenseImage(ctx, ctx.params.id), { perm: expPerm });
route('DELETE', '/api/expenses/:id/images/:k', ctx => delExpenseImage(ctx, ctx.params.id, ctx.params.k), { perm: expPerm });
route('GET', '/api/expenses/:id/images/:k', ctx => getExpenseImage(ctx, ctx.params.id, ctx.params.k), { perm: expViewPerm });
route('POST', '/api/expenses/:id/payimages', ctx => addExpensePayImage(ctx, ctx.params.id), { perm: 'finance' });
route('DELETE', '/api/expenses/:id/payimages/:k', ctx => delExpensePayImage(ctx, ctx.params.id, ctx.params.k), { perm: 'finance' });
route('GET', '/api/expenses/:id/payimages/:k', ctx => getExpensePayImage(ctx, ctx.params.id, ctx.params.k), { perm: expViewPerm });
route('POST', '/api/advances', ctx => createAdvance(ctx), { perm: expPerm });
route('PUT', '/api/advances/:id', ctx => saveAdvance(ctx, ctx.params.id), { perm: expPerm });
route('POST', '/api/advances/:id/approve', ctx => approveAdvance(ctx, ctx.params.id, true), { perm: 'exp.approve' });
route('POST', '/api/advances/:id/reject', ctx => approveAdvance(ctx, ctx.params.id, false), { perm: 'exp.approve' });
route('POST', '/api/advances/:id/pay', ctx => payAdvance(ctx, ctx.params.id), { perm: 'finance' });
route('POST', '/api/advances/:id/return', ctx => returnAdvance(ctx, ctx.params.id), { perm: 'finance' });
route('POST', '/api/advances/:id/void', ctx => voidAdvance(ctx, ctx.params.id), { perm: expPerm });

route('POST', '/api/password', ctx => {
  const { oldPassword, newPassword } = ctx.body;
  if (!checkPwd(ctx.user, oldPassword)) fail('当前密码不正确');
  if (String(newPassword || '').length < 6) fail('新密码至少 6 位');
  const { salt, hash } = hashPwd(newPassword);
  db.prepare('UPDATE users SET salt = ?, hash = ? WHERE id = ?').run(salt, hash, ctx.user.id);
  db.prepare('DELETE FROM sessions WHERE user_id = ? AND token <> ?').run(ctx.user.id, ctx.user.token);
  audit(ctx, '修改密码');
});
route('GET', '/api/users', () => db.prepare('SELECT * FROM users WHERE disabled = 0 ORDER BY created_at').all().map(publicUser), { admin: true });
route('GET', '/api/people', () => db.prepare('SELECT id, username, name FROM users WHERE disabled = 0 ORDER BY created_at').all().map(u => ({ ...u, dept: userDept(u), purchaseRequestApprover:canApprovePurchaseRequest(u.username) })));
route('POST', '/api/users', ctx => {
  const id = createUser(ctx.body);
  // Safe default (#66): do not auto-link employees solely by matching name; require explicit binding in HR UI
  audit(ctx, '新增用户', ctx.body.username);
  return { id };
}, { admin: true });
route('PUT', '/api/users/:id', ctx => {
  const u = S.userById.get(ctx.params.id) || fail('用户不存在', 404), b = ctx.body;
  const r = pickRole(b.roleId);
  if (u.role === 'admin' && r.role !== 'admin' && S.adminCount.get().n <= 1) fail('系统至少需要保留一个管理员');
  if (u.id === ctx.user.id && r.role !== 'admin') fail('不能取消自己的管理员身份');
  const newName = str(b.name, 32) || u.name;
  tx(() => {
    db.prepare('UPDATE users SET name = ?, role = ?, role_id = ? WHERE id = ?').run(newName, r.role, r.roleId, u.id);
    if (b.password) {
      if (String(b.password).length < 6) fail('密码至少 6 位');
      const { salt, hash } = hashPwd(b.password);
      db.prepare('UPDATE users SET salt = ?, hash = ? WHERE id = ?').run(salt, hash, u.id);
      db.prepare('DELETE FROM sessions WHERE user_id = ? AND token <> ?').run(u.id,u.id===ctx.user.id?ctx.user.token:'');
    }
    list('employees').filter(e => e.userId === u.id).forEach(e => {
      if (e.name !== newName || e.username !== u.username) {
        e.name = newName; e.username = u.username; put('employees', e);
      }
    });
  });
  audit(ctx, '修改用户', `${u.username} → ${roleName({ role: r.role, role_id: r.roleId })}` + (b.password ? '（重置密码）' : ''));
}, { admin: true });

route('GET', '/api/roles', () => {
  const count = Object.fromEntries(db.prepare("SELECT role_id, COUNT(*) AS n FROM users WHERE role <> 'admin' AND disabled = 0 GROUP BY role_id").all().map(x => [x.role_id, x.n]));
  return db.prepare('SELECT * FROM roles ORDER BY sort, created_at').all()
    .map(r => ({ id: r.id, name: r.name, descr: r.descr || '', perms: rolePerms(r), builtin: !!r.builtin, users: count[r.id] || 0 }));
}, { admin: true });
function saveRole(ctx, id) {
  const b = ctx.body, name = str(b.name, 20) || fail('请填写角色名称');
  if (name === '管理员') fail('「管理员」是系统保留名称');
  const dup = db.prepare('SELECT id FROM roles WHERE name = ?').get(name);
  if (dup && dup.id !== id) fail('角色名称已存在');
  const perms = JSON.stringify(cleanPerms(b.perms)), descr = str(b.descr, 100);
  if (id) {
    roleById.get(id) || fail('角色不存在', 404);
    db.prepare('UPDATE roles SET name = ?, descr = ?, perms = ? WHERE id = ?').run(name, descr, perms, id);
  } else {
    id = 'r' + uid();
    db.prepare('INSERT INTO roles (id, name, descr, perms, sort, created_at) VALUES (?, ?, ?, ?, 50, ?)').run(id, name, descr, perms, new Date().toISOString());
  }
  audit(ctx, (ctx.params.id ? '修改' : '新增') + '角色', `${name}（${JSON.parse(perms).length} 项权限）`);
  return { id };
}
route('POST', '/api/roles', ctx => saveRole(ctx, null), { admin: true });
route('PUT', '/api/roles/:id', ctx => saveRole(ctx, ctx.params.id), { admin: true });
route('DELETE', '/api/roles/:id', ctx => {
  const r = roleById.get(ctx.params.id) || fail('角色不存在', 404);
  const n = db.prepare('SELECT COUNT(*) AS n FROM users WHERE role_id = ? AND role <> \'admin\'').get(r.id).n;
  if (n) fail(`还有 ${n} 个账号使用该角色，请先给他们换角色`);
  db.prepare('DELETE FROM roles WHERE id = ?').run(r.id);
  db.prepare('DELETE FROM ea_shop_access WHERE role_id = ?').run(r.id);
  audit(ctx, '删除角色', r.name);
}, { admin: true });
route('DELETE', '/api/users/:id', ctx => {
  if (ctx.params.id === ctx.user.id) fail('不能删除当前登录的账号');
  const u = S.userById.get(ctx.params.id) || fail('用户不存在', 404);
  if (u.role === 'admin' && S.adminCount.get().n <= 1) fail('系统至少需要保留一个管理员');
  tx(() => {
    db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(u.id);
    list('employees').filter(e => e.userId === u.id).forEach(e => { delete e.userId; delete e.username; put('employees', e); });
  });
  audit(ctx, '删除用户', u.username);
}, { admin: true });
route('GET', '/api/audit', ctx => db.prepare('SELECT * FROM audit ORDER BY id DESC LIMIT ?').all(Math.min(1000, +ctx.query.get('limit') || 200)), { admin: true });
route('GET', '/api/backup', ctx => { audit(ctx, '导出备份'); return backup(); }, { admin: true });
route('POST', '/api/restore', ctx => restore(ctx), { admin: true });

/* ---------- #55 浏览器插件专用 Token 与订单自动导入接口 ---------- */
function pluginTokensList() {
  const s = getMeta('settings', {});
  return Array.isArray(s.pluginTokens) ? s.pluginTokens : [];
}
function authPluginToken(ctx) {
  const hAuth = String(ctx.headers?.authorization || '');
  const raw = String(ctx.headers?.['x-plugin-token'] || (hAuth.startsWith('Bearer xerp_pt_') ? hAuth.slice(7) : '')).trim();
  if (!raw || !raw.startsWith('xerp_pt_')) fail('缺少有效的浏览器插件 Token（请使用 X-Plugin-Token）', 401);
  const hash = crypto.createHash('sha256').update(raw).digest('hex');
  const tokens = pluginTokensList();
  const tok = tokens.find(t => !t.revoked && t.hash === hash);
  if (!tok) fail('插件 Token 无效或已被吊销', 401);
  const u = db.prepare('SELECT * FROM users WHERE id = ? AND disabled = 0').get(tok.userId);
  if (!u) fail('令牌关联的账号不存在或已停用', 401);
  const perms = effectivePerms(u);
  if (!perms.has('sales')) fail('令牌关联账号没有销售管理权限', 403);
  tok.lastUsedAt = new Date().toISOString();
  const s = getMeta('settings', {});
  s.pluginTokens = tokens;
  setMeta('settings', s);
  ctx.user = u;
  ctx.perms = perms;
  return { tok, user: u, perms };
}
route('GET', '/api/plugin-tokens', ctx => {
  const all = pluginTokensList().filter(t => !t.revoked);
  const visible = ctx.user.role === 'admin' ? all : all.filter(t => t.userId === ctx.user.id);
  return visible.map(({ hash, ...rest }) => rest);
}, { perm: 'sales' });
route('POST', '/api/plugin-tokens', ctx => tx(() => {
  const name = str(ctx.body?.name, 60) || '浏览器插件令牌';
  const rawToken = 'xerp_pt_' + crypto.randomBytes(24).toString('hex');
  const hash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const rec = {
    id: uid(), name, hash, prefix: rawToken.slice(0, 14) + '…',
    userId: ctx.user.id, username: ctx.user.username, userName: ctx.user.name,
    createdAt: new Date().toISOString(), lastUsedAt: '', revoked: false,
  };
  const s = getMeta('settings', {});
  s.pluginTokens = [...(Array.isArray(s.pluginTokens) ? s.pluginTokens : []), rec].slice(-50);
  setMeta('settings', s);
  audit(ctx, '创建浏览器插件令牌', name);
  const { hash: _, ...pub } = rec;
  return { ...pub, token: rawToken };
}), { perm: 'sales' });
route('DELETE', '/api/plugin-tokens/:id', ctx => tx(() => {
  const s = getMeta('settings', {});
  const tokens = Array.isArray(s.pluginTokens) ? s.pluginTokens : [];
  const t = tokens.find(x => x.id === ctx.params.id && !x.revoked) || fail('令牌不存在', 404);
  if (t.userId !== ctx.user.id && ctx.user.role !== 'admin') fail('只能吊销自己创建的令牌', 403);
  t.revoked = true; t.revokedAt = new Date().toISOString();
  s.pluginTokens = tokens;
  setMeta('settings', s);
  audit(ctx, '吊销浏览器插件令牌', t.name);
  return { ok: true };
}), { perm: 'sales' });
route('GET', '/api/ecommerce/plugin-ping', ctx => {
  const { user } = authPluginToken(ctx);
  return { ok: true, version: VERSION, company: getMeta('settings', {}).company || 'x.erp', user: user.name, platforms: ['taobao', 'pdd'] };
}, { auth: false });
route('POST', '/api/ecommerce/plugin-import', ctx => {
  authPluginToken(ctx);
  const b = ctx.body || {};
  const platform = ['taobao', 'pdd'].includes(b.platform) ? b.platform : fail('首批插件导入仅支持 taobao（淘宝）或 pdd（拼多多）');
  const platformLabel = platform === 'taobao' ? '淘宝' : '拼多多';
  const orders = Array.isArray(b.orders) ? b.orders : fail('请提供 orders 订单列表');
  if (!orders.length) fail('订单列表不能为空');
  if (orders.length > 200) fail('单次插件推送最多 200 单');
  return tx(() => {
    const products = list('products'), customers = list('customers'), existingSales = list('sales');
    const created = [], skipped = [], failed = [];
    const storeId = defaultStoreFor(ctx);
    const findOrCreateCustomer = (buyerName, phone, address) => {
      const name = str(buyerName, 80) || `${platformLabel}客户`;
      let c = customers.find(x => x.name === name);
      if (!c) {
        c = { id: uid(), name, contact: name, phone: str(phone, 40) || '-', address: str(address, 200), remark: `来自${platformLabel}插件导入`, prices: {}, followups: [], createdAt: today() };
        put('customers', c);
        customers.push(c);
      }
      return c;
    };
    for (const raw of orders) {
      const extId = str(raw.externalOrderId, 80);
      if (!extId) { failed.push({ externalOrderId: '', error: '缺少外部订单号' }); continue; }
      const dup = existingSales.find(o => o.status !== '已作废' && (o.externalOrderId === extId || o.customerOrderNo === extId) && (!o.externalPlatform || o.externalPlatform === platform));
      if (dup) { skipped.push({ externalOrderId: extId, orderNo: dup.no, reason: '已导入过该订单' }); continue; }
      const rawItems = Array.isArray(raw.items) ? raw.items : [];
      if (!rawItems.length) { failed.push({ externalOrderId: extId, error: '订单没有商品明细' }); continue; }
      const mappedItems = [];
      let itemErr = '';
      for (const it of rawItems) {
        const sku = str(it.sku, 80), title = str(it.title || it.name, 160);
        const p = (sku && (products.find(x => x.sku === sku) || products.find(x => x.barcode === sku)))
          || (title && products.find(x => x.name === title));
        if (!p) { itemErr = `未匹配到商品（SKU:${sku || '空'} / 品名:${title || '空'}）`; break; }
        const qty = round4(Number(it.qty));
        const price = round4(Math.max(0, Number(it.price || 0)));
        if (!(qty > 0)) { itemErr = `商品「${p.name}」数量必须大于 0`; break; }
        mappedItems.push({ lineId: uid(), productId: p.id, unit: p.unit, qty, price, lineDiscount: 0, note: str(it.spec || it.note, 200), cost: p.cost || 0 });
      }
      if (itemErr) { failed.push({ externalOrderId: extId, error: itemErr }); continue; }
      const cust = findOrCreateCustomer(raw.buyerName, raw.phone, raw.address);
      const date = isDate(raw.date) ? raw.date : today();
      const shippingFee = round2(Math.max(0, Number(raw.shippingFee || 0)));
      const discount = round2(Math.max(0, Number(raw.discount || 0)));
      const initStatus = needOrderApprove('sales') ? '待审核' : '待发货';
      const order = {
        id: uid(), no: nextNo(ORD.sales), customerId: cust.id, date,
        remark: [str(raw.remark, 300), `${platformLabel}插件导入`].filter(Boolean).join(' · '),
        handler: ctx.user.name, address: str(raw.address, 200) || cust.address || '',
        customerOrderNo: extId, externalPlatform: platform, externalOrderId: extId,
        ...(storeId ? { storeId } : {}),
        discount, shippingFee, items: mappedItems,
        status: initStatus, received: 0, createdAt: today(), creator: ctx.user.name, creatorId: ctx.user.id,
      };
      put('sales', order);
      existingSales.push(order);
      created.push({ externalOrderId: extId, orderNo: order.no, orderId: order.id });
    }
    audit(ctx, '浏览器插件导入订单', `${platformLabel} 新增 ${created.length}，跳过 ${skipped.length}，失败 ${failed.length}`);
    return { platform, createdCount: created.length, skippedCount: skipped.length, failedCount: failed.length, created, skipped, failed };
  });
}, { auth: false });

route('GET', '/api/settings/store-scopes', () => {
  const sc = getMeta('settings', {}).storeScopes || {};
  return { roles: sc.roles || {}, users: sc.users || {} };
}, { admin: true });
route('PUT', '/api/settings/store-scopes', ctx => tx(() => {
  const b = ctx.body || {};
  const validWh = new Set(list('warehouses').filter(w => !w.systemTransit).map(w => w.id));
  const cleanMap = m => {
    const out = {};
    if (!m || typeof m !== 'object') return out;
    for (const [k, arr] of Object.entries(m)) {
      if (!Array.isArray(arr)) continue;
      const ids = [...new Set(arr.map(x => str(x, 64)).filter(id => validWh.has(id)))];
      if (ids.length) out[str(k, 64)] = ids;
    }
    return out;
  };
  const s = getMeta('settings', {});
  s.storeScopes = { roles: cleanMap(b.roles), users: cleanMap(b.users) };
  setMeta('settings', s);
  apiDataCache.clear();
  audit(ctx, '更新多门店权限范围', `角色 ${Object.keys(s.storeScopes.roles).length} · 用户 ${Object.keys(s.storeScopes.users).length}`);
  return s.storeScopes;
}), { admin: true });

/* ---------- #45 采购合批 / 货柜批次管理 ---------- */
route('POST', '/api/purchase-batches', ctx => tx(() => {
  const b = ctx.body || {};
  const name = str(b.name, 80) || fail('请填写批次名称');
  const code = str(b.code, 24) || ('B' + String(list('purchaseBatches').length + 1).padStart(2, '0'));
  if (list('purchaseBatches').some(x => x.code.toLowerCase() === code.toLowerCase())) fail(`批次后缀「${code}」已存在`, 409);
  const shipMode = ['船运', '空运', '陆运', '其他'].includes(b.shipMode) ? b.shipMode : '船运';
  const status = ['待发货', '在途', '已到港', '已完成'].includes(b.status) ? b.status : '待发货';
  const rec = { id: uid(), name, code, shipMode, transportNo: str(b.transportNo, 80), status, note: str(b.note, 300), creator: ctx.user.name, creatorId: ctx.user.id, createdAt: new Date().toISOString() };
  put('purchaseBatches', rec);
  audit(ctx, '新建采购批次', `${code} ${name}`);
  return rec;
}), { perm: 'purchase' });
route('PUT', '/api/purchase-batches/:id', ctx => tx(() => {
  const old = get('purchaseBatches', ctx.params.id) || fail('采购批次不存在', 404);
  const b = ctx.body || {};
  const name = 'name' in b ? (str(b.name, 80) || fail('请填写批次名称')) : old.name;
  const code = 'code' in b ? (str(b.code, 24) || fail('请填写批次后缀')) : old.code;
  if (list('purchaseBatches').some(x => x.id !== old.id && x.code.toLowerCase() === code.toLowerCase())) fail(`批次后缀「${code}」已存在`, 409);
  const shipMode = 'shipMode' in b && ['船运', '空运', '陆运', '其他'].includes(b.shipMode) ? b.shipMode : old.shipMode;
  const status = 'status' in b && ['待发货', '在途', '已到港', '已完成'].includes(b.status) ? b.status : old.status;
  const next = { ...old, name, code, shipMode, transportNo: 'transportNo' in b ? str(b.transportNo, 80) : old.transportNo, status, note: 'note' in b ? str(b.note, 300) : old.note };
  put('purchaseBatches', next);
  audit(ctx, '修改采购批次', `${code} ${name}`);
  return next;
}), { perm: 'purchase' });
route('POST', '/api/purchase-batches/:id/orders', ctx => tx(() => {
  const batch = get('purchaseBatches', ctx.params.id) || fail('采购批次不存在', 404);
  const b = ctx.body || {};
  const action = b.action === 'remove' ? 'remove' : 'add';
  const orderIds = Array.isArray(b.orderIds) ? [...new Set(b.orderIds.map(x => str(x, 64)).filter(Boolean))] : [];
  if (!orderIds.length) fail('请选择至少一张采购单');
  const updated = [];
  for (const oid of orderIds) {
    const o = get('purchases', oid) || fail('采购单不存在', 404);
    const hasReceipt = o.status === '已入库' || list('stockDocs').some(d => d.srcOrderId === o.id && ['正常', '待审核'].includes(d.status));
    if (action === 'remove') {
      if (o.batchId !== batch.id) continue;
      if (hasReceipt || (o.landedCost || 0) > 0) fail(`采购单 ${o.no} 已入库或已分摊运杂费，不能从批次解绑`, 409);
      o.batchId = '';
    } else {
      if (o.batchId && o.batchId !== batch.id && (hasReceipt || (o.landedCost || 0) > 0)) fail(`采购单 ${o.no} 已入库或已分摊运杂费，不能跨批移动`, 409);
      o.batchId = batch.id;
    }
    put('purchases', o);
    updated.push(o.id);
  }
  audit(ctx, action === 'remove' ? '采购批次解绑单据' : '采购批次关联单据', `${batch.code}（${updated.length} 单）`);
  return { ok: true, count: updated.length, orderIds: updated };
}), { perm: 'purchase' });
route('DELETE', '/api/purchase-batches/:id', ctx => tx(() => {
  const old = get('purchaseBatches', ctx.params.id) || fail('采购批次不存在', 404);
  const linked = list('purchases').filter(o => o.batchId === old.id);
  if (linked.length) fail(`批次「${old.name}」下还有 ${linked.length} 张关联采购单，请先解绑后再删除`, 409);
  del('purchaseBatches', old.id);
  audit(ctx, '删除采购批次', `${old.code} ${old.name}`);
  return { ok: true };
}), { perm: 'purchase' });

/* ---------- #54/#80 仓库多级管理：房间/区域 → 货架 → 层级 → 货位 ---------- */
route('POST', '/api/warehouse-bins', ctx => tx(() => {
  const b = ctx.body || {};
  const whId = str(b.whId, 64) || DEFAULT_WH;
  if (!get('warehouses', whId)) fail('仓库不存在', 404);
  const room = str(b.room, 40), shelf = str(b.shelf, 40), layer = str(b.layer, 40), bin = str(b.bin, 40);
  const code = str(b.code, 80) || [room, shelf, layer, bin].filter(Boolean).join('-');
  if (!code) fail('请至少填写区域、货架、层级、货位或货位编码');
  if (list('warehouseBins').some(x => x.whId === whId && x.code.toLowerCase() === code.toLowerCase())) fail(`仓库内已存在货位编码「${code}」`, 409);
  const rec = { id: uid(), whId, room, shelf, layer, bin, code, note: str(b.note, 200), createdAt: new Date().toISOString() };
  put('warehouseBins', rec);
  audit(ctx, '新增仓库货位', `${whId} ${code}`);
  return rec;
}), { admin: true });
route('POST', '/api/warehouse-bins/batch', ctx => tx(() => {
  const b = ctx.body || {};
  const whId = str(b.whId, 64) || DEFAULT_WH;
  if (!get('warehouses', whId)) fail('仓库不存在', 404);
  const room = str(b.room, 40);
  const sFrom = Math.max(1, Math.round(Number(b.shelfFrom || 1))), sTo = Math.max(sFrom, Math.round(Number(b.shelfTo || sFrom)));
  const lFrom = Math.max(1, Math.round(Number(b.layerFrom || 1))), lTo = Math.max(lFrom, Math.round(Number(b.layerTo || lFrom)));
  const bFrom = Math.max(1, Math.round(Number(b.binFrom || 1))), bTo = Math.max(bFrom, Math.round(Number(b.binTo || bFrom)));
  const total = (sTo - sFrom + 1) * (lTo - lFrom + 1) * (bTo - bFrom + 1);
  if (total > 200) fail('单次批量生成最多 200 个货位');
  const existing = new Set(list('warehouseBins').filter(x => x.whId === whId).map(x => x.code.toLowerCase()));
  const created = [];
  for (let s = sFrom; s <= sTo; s++) {
    for (let l = lFrom; l <= lTo; l++) {
      for (let n = bFrom; n <= bTo; n++) {
        const shelf = String(s).padStart(2, '0') + '架';
        const layer = l + '层';
        const bin = String(n).padStart(2, '0') + '位';
        const code = [room, shelf, layer, bin].filter(Boolean).join('-');
        if (existing.has(code.toLowerCase())) continue;
        existing.add(code.toLowerCase());
        const rec = { id: uid(), whId, room, shelf, layer, bin, code, note: '', createdAt: new Date().toISOString() };
        put('warehouseBins', rec);
        created.push(rec);
      }
    }
  }
  audit(ctx, '批量生成仓库货位', `${whId} 新增 ${created.length} 个`);
  return { created: created.length, items: created };
}), { admin: true });
route('GET', '/api/warehouse-bins/:id/products', ctx => {
  const b = get('warehouseBins', ctx.params.id) || fail('货位不存在', 404);
  assertStoreAllowed(ctx, b.whId, '仓库货位');
  const scope = userStoreScope(ctx);
  const prods = list('products').filter(p => !p.archived && (productBinInWh(p, b.whId) === b.code || (p.whBins && p.whBins[b.whId] === b.code)))
    .map(p => {
      const totalStock = scope ? [...scope].reduce((s, wid) => round4(s + whQty(p, wid)), 0) : (p.stock || 0);
      return { id: p.id, sku: p.sku, name: p.name, spec: p.spec || '', unit: p.unit || '', stock: whQty(p, b.whId), totalStock, bin: productBinInWh(p, b.whId) };
    });
  return { bin: b, products: prods };
}, { perm: ctx => ctx.perms.has('inv.view') ? 'inv.view' : 'prod.view' });
route('PUT', '/api/warehouse-bins/:id', ctx => tx(() => {
  const old = get('warehouseBins', ctx.params.id) || fail('货位不存在', 404);
  assertStoreAllowed(ctx, old.whId, '仓库货位');
  const b = ctx.body || {};
  const room = 'room' in b ? str(b.room, 40) : old.room;
  const shelf = 'shelf' in b ? str(b.shelf, 40) : old.shelf;
  const layer = 'layer' in b ? str(b.layer, 40) : (old.layer || '');
  const bin = 'bin' in b ? str(b.bin, 40) : old.bin;
  const code = ('code' in b ? str(b.code, 80) : old.code) || [room, shelf, layer, bin].filter(Boolean).join('-');
  if (!code) fail('请填写货位编码');
  if (list('warehouseBins').some(x => x.id !== old.id && x.whId === old.whId && x.code.toLowerCase() === code.toLowerCase())) fail(`仓库内已存在货位编码「${code}」`, 409);
  const next = { ...old, room, shelf, layer, bin, code, note: 'note' in b ? str(b.note, 200) : old.note };
  put('warehouseBins', next);
  let syncedProducts = 0;
  if (next.code !== old.code) {
    for (const p of list('products')) {
      let dirty = false;
      const whBins = p.whBins && typeof p.whBins === 'object' ? { ...p.whBins } : null;
      const hadInThisWh = !!(whBins && whBins[old.whId] === old.code);
      if (hadInThisWh) { whBins[old.whId] = next.code; dirty = true; }
      const otherWhUsesSameCode = !!(whBins && Object.entries(whBins).some(([wid, c]) => wid !== old.whId && c === old.code));
      const nextDef = (p.defaultBin === old.code && (old.whId === DEFAULT_WH || (hadInThisWh && !otherWhUsesSameCode))) ? next.code : p.defaultBin;
      if (nextDef !== p.defaultBin) dirty = true;
      if (dirty) {
        put('products', { ...p, ...(whBins ? { whBins } : {}), defaultBin: nextDef });
        syncedProducts++;
      }
    }
  }
  audit(ctx, '修改仓库货位', `${old.code}${next.code !== old.code ? ' → ' + next.code + `（同步 ${syncedProducts} 个商品）` : ''}`);
  return { ...next, syncedProducts };
}), { admin: true });
route('POST', '/api/warehouse-bins/import', ctx => tx(() => {
  const b = ctx.body || {};
  const rows = Array.isArray(b.rows) ? b.rows : [];
  if (!rows.length) fail('没有可导入的库位数据');
  if (rows.length > 2000) fail('单次最多导入 2000 条库位');
  const updateExisting = !!b.updateExisting;
  const defaultWhId = str(b.defaultWhId, 64);
  const allWhs = list('warehouses').filter(w => !w.systemTransit);
  const whByName = new Map(), whByCode = new Map(), whById = new Map();
  for (const w of allWhs) {
    whById.set(String(w.id).toLowerCase(), w);
    if (w.name) whByName.set(String(w.name).trim().toLowerCase(), w);
    if (w.code) whByCode.set(String(w.code).trim().toLowerCase(), w);
  }
  const whMatchMode = b.warehouseMatchMode === 'code' ? 'code' : 'name';
  const resolveWh = (key, mode = whMatchMode) => {
    const k = String(key || '').trim().toLowerCase();
    return mode === 'code'
      ? (whByCode.get(k) || whByName.get(k) || whById.get(k) || null)
      : (whByName.get(k) || whByCode.get(k) || whById.get(k) || null);
  };
  const existingMap = new Map();
  for (const eb of list('warehouseBins')) {
    existingMap.set(`${eb.whId}|${String(eb.code || '').toLowerCase()}`, eb);
  }
  const seenInFile = new Map();
  const parsed = [];
  let prevWh = defaultWhId ? (allWhs.find(w => w.id === defaultWhId) || null) : null;
  let prevRoom = '', prevShelf = '';
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] || {};
    const rowNo = Number(r._row) || (i + 2);
    const rawWhStr = String(r.warehouse ?? r.wh ?? r.whName ?? r.whId ?? '').trim();
    const rawRoomStr = String(r.room ?? r.zone ?? '').trim();
    const rawShelfStr = String(r.shelf ?? '').trim();
    const rawLayerStr = String(r.layer ?? '').trim();
    const rawBinStr = String(r.bin ?? '').trim();
    const rawCodeStr = String(r.code ?? '').trim();
    const rawNoteStr = String(r.note ?? '').trim();
    if (!rawWhStr && !rawRoomStr && !rawShelfStr && !rawLayerStr && !rawBinStr && !rawCodeStr && !rawNoteStr) continue;
    if (rawRoomStr.length > 40) fail(`第 ${rowNo} 行：房间/区域长度超过 40 个字符`, 400);
    if (rawShelfStr.length > 40) fail(`第 ${rowNo} 行：货架长度超过 40 个字符`, 400);
    if (rawLayerStr.length > 40) fail(`第 ${rowNo} 行：层级长度超过 40 个字符`, 400);
    if (rawBinStr.length > 40) fail(`第 ${rowNo} 行：货位长度超过 40 个字符`, 400);
    if (rawCodeStr.length > 80) fail(`第 ${rowNo} 行：货位编码长度超过 80 个字符`, 400);
    const rawWh = str(rawWhStr, 80);
    const rawRoom = rawRoomStr, rawShelf = rawShelfStr, rawLayer = rawLayerStr, rawBin = rawBinStr, rawCode = rawCodeStr;
    const note = str(rawNoteStr, 200);
    let whRec = null;
    if (rawWh) {
      whRec = resolveWh(rawWh);
      if (!whRec) fail(`第 ${rowNo} 行：仓库「${rawWh}」不存在`, 400);
      if (prevWh && prevWh.id !== whRec.id) { prevRoom = ''; prevShelf = ''; }
      prevWh = whRec;
    } else if (prevWh) {
      whRec = prevWh;
    } else {
      fail(`第 ${rowNo} 行：缺少仓库名称`, 400);
    }
    assertStoreAllowed(ctx, whRec.id, `第 ${rowNo} 行仓库「${whRec.name}」`);
    const room = rawRoom || prevRoom;
    if (rawRoom && rawRoom !== prevRoom) prevShelf = '';
    const shelf = rawShelf || prevShelf;
    if (room) prevRoom = room;
    if (shelf) prevShelf = shelf;
    const code = rawCode || [room, shelf, rawLayer, rawBin].filter(Boolean).join('-');
    if (!code) fail(`第 ${rowNo} 行：请至少填写房间/区域、货架、层级、货位或货位编码`, 400);
    if (code.length > 80) fail(`第 ${rowNo} 行：生成的货位编码长度超过 80 个字符`, 400);
    const fileKey = `${whRec.id}|${code.toLowerCase()}`;
    if (seenInFile.has(fileKey)) {
      fail(`第 ${rowNo} 行与第 ${seenInFile.get(fileKey)} 行在仓库「${whRec.name}」中货位编码「${code}」重复`, 400);
    }
    seenInFile.set(fileKey, rowNo);
    const hasRoom = 'room' in r || 'zone' in r;
    const hasShelf = 'shelf' in r;
    const hasLayer = 'layer' in r;
    const hasBin = 'bin' in r;
    const hasNote = 'note' in r;
    parsed.push({ rowNo, whId: whRec.id, whName: whRec.name, room, shelf, rawRoom, rawShelf, layer: rawLayer, bin: rawBin, code, note, hasRoom, hasShelf, hasLayer, hasBin, hasNote, key: fileKey });
  }
  if (!parsed.length) fail('没有有效的库位数据行');
  let created = 0, updated = 0, skipped = 0;
  const nowIso = new Date().toISOString();
  for (const item of parsed) {
    const old = existingMap.get(item.key);
    if (old) {
      if (!updateExisting) { skipped++; continue; }
      const next = {
        ...old,
        room: item.hasRoom && item.rawRoom ? item.rawRoom : old.room,
        shelf: item.hasShelf && item.rawShelf ? item.rawShelf : old.shelf,
        layer: item.hasLayer && item.layer ? item.layer : old.layer,
        bin: item.hasBin && item.bin ? item.bin : old.bin,
        note: item.hasNote ? item.note : old.note,
      };
      put('warehouseBins', next);
      existingMap.set(item.key, next);
      updated++;
    } else {
      const rec = { id: uid(), whId: item.whId, room: item.room, shelf: item.shelf, layer: item.layer, bin: item.bin, code: item.code, note: item.note, createdAt: nowIso };
      put('warehouseBins', rec);
      existingMap.set(item.key, rec);
      created++;
    }
  }
  audit(ctx, '批量导入仓库货位', `新增 ${created}，更新 ${updated}，跳过 ${skipped}`);
  return { created, updated, skipped, total: parsed.length };
}), { admin: true });
route('DELETE', '/api/warehouse-bins/:id', ctx => tx(() => {
  const old = get('warehouseBins', ctx.params.id) || fail('货位不存在', 404);
  const usedBy = list('products').filter(p => !p.archived && ((p.whBins && p.whBins[old.whId] === old.code) || p.defaultBin === old.code));
  if (usedBy.length) fail(`货位「${old.code}」仍有 ${usedBy.length} 个商品绑定使用，请先调整商品货位后再删除`, 409);
  del('warehouseBins', old.id);
  audit(ctx, '删除仓库货位', old.code);
  return { ok: true };
}), { admin: true });

/* ---------- #59 数据库直连网盘导出（WebDAV） ---------- */
function webdavConf() {
  const w = getMeta('settings', {}).webdav || {};
  return {
    url: String(w.url || '').trim().replace(/\/+$/, ''),
    username: String(w.username || '').trim(),
    password: String(w.password || ''),
    folder: String(w.folder || 'xerp-backups').trim().replace(/^\/+|\/+$/g, ''),
    autoDaily: !!w.autoDaily,
    keepCount: Math.max(1, Math.min(90, Math.round(Number(w.keepCount) || 15))),
    pushedFiles: Array.isArray(w.pushedFiles) ? w.pushedFiles.filter(x => typeof x === 'string' && x) : [],
    lastPushAt: w.lastPushAt || '',
    lastPushDate: w.lastPushDate || '',
    lastPushFile: w.lastPushFile || '',
  };
}
function webdavHeaders(c) {
  const h = { 'User-Agent': 'x.erp/' + VERSION };
  if (c.username || c.password) h.Authorization = 'Basic ' + Buffer.from(`${c.username}:${c.password}`, 'utf8').toString('base64');
  return h;
}
function webdavPublic(c) {
  return { url: c.url, username: c.username, hasPassword: !!c.password, folder: c.folder, autoDaily: c.autoDaily, keepCount: c.keepCount, lastPushAt: c.lastPushAt, lastPushFile: c.lastPushFile };
}
async function pushWebdavBackup(ctx) {
  const c = webdavConf();
  if (!c.url) fail('请先配置 WebDAV 地址');
  const headers = webdavHeaders(c);
  const baseDir = c.folder ? `${c.url}/${c.folder.split('/').map(encodeURIComponent).join('/')}` : c.url;
  if (c.folder) {
    try { await fetch(baseDir + '/', { method: 'MKCOL', headers }); } catch {}
  }
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const rand = Math.random().toString(36).slice(2, 6);
  const fileName = `xerp-backup-${stamp}-${rand}.json`;
  const payload = JSON.stringify(backup());
  let putRes;
  try {
    putRes = await fetch(`${baseDir}/${encodeURIComponent(fileName)}`, {
      method: 'PUT',
      headers: { ...headers, 'Content-Type': 'application/json; charset=utf-8' },
      body: payload,
    });
  } catch (e) { fail('上传网盘失败：' + e.message, 502); }
  if (putRes.status < 200 || putRes.status >= 300) fail('网盘写入失败（HTTP ' + putRes.status + '）', 502);
  const history = [...c.pushedFiles.filter(x => x !== fileName), fileName];
  const pruned = [];
  while (history.length > c.keepCount) {
    const oldest = history.shift();
    try { await fetch(`${baseDir}/${encodeURIComponent(oldest)}`, { method: 'DELETE', headers }); pruned.push(oldest); } catch {}
  }
  const s = getMeta('settings', {});
  s.webdav = { ...(s.webdav || {}), pushedFiles: history, lastPushAt: new Date().toISOString(), lastPushDate: today(), lastPushFile: fileName };
  setMeta('settings', s);
  if (ctx) audit(ctx, '备份至 WebDAV 网盘', `${fileName}${pruned.length ? `（清理旧备份 ${pruned.length} 份）` : ''}`);
  return { ok: true, fileName, size: Buffer.byteLength(payload, 'utf8'), lastPushAt: s.webdav.lastPushAt, pruned };
}
route('GET', '/api/backup/webdav', () => webdavPublic(webdavConf()), { admin: true });
route('PUT', '/api/settings/webdav', ctx => tx(() => {
  const b = ctx.body || {};
  const url = str(b.url, 300).replace(/\/+$/, '');
  if (url && !/^https?:\/\/[^/\s]+/i.test(url)) fail('WebDAV 地址须以 http:// 或 https:// 开头');
  const s = getMeta('settings', {});
  const prev = s.webdav || {};
  const folder = str(b.folder, 120).replace(/^\/+|\/+$/g, '') || 'xerp-backups';
  const keepCount = Math.max(1, Math.min(90, Math.round(Number(b.keepCount ?? prev.keepCount) || 15)));
  s.webdav = {
    url,
    username: str(b.username, 120),
    password: b.password !== undefined && b.password !== '' ? String(b.password).slice(0, 200) : (prev.password || ''),
    folder,
    autoDaily: b.autoDaily !== undefined ? !!b.autoDaily : !!prev.autoDaily,
    keepCount,
    pushedFiles: Array.isArray(prev.pushedFiles) ? prev.pushedFiles : [],
    lastPushAt: prev.lastPushAt || '',
    lastPushDate: prev.lastPushDate || '',
    lastPushFile: prev.lastPushFile || '',
  };
  setMeta('settings', s);
  audit(ctx, '保存网盘 WebDAV 配置', url || '已清空');
  return webdavPublic(webdavConf());
}), { admin: true });
route('POST', '/api/backup/webdav/test', async () => {
  const c = webdavConf();
  if (!c.url) fail('请先配置 WebDAV 地址');
  let res;
  try { res = await fetch(c.url + '/', { method: 'OPTIONS', headers: webdavHeaders(c) }); }
  catch (e) { fail('无法连接 WebDAV 服务器：' + e.message, 502); }
  if (res.status === 401 || res.status === 403) fail('WebDAV 账号或密码鉴权失败（HTTP ' + res.status + '）', 400);
  if (res.status >= 400 && res.status !== 405) fail('WebDAV 连接异常（HTTP ' + res.status + '）', 502);
  return { ok: true, status: res.status };
}, { admin: true });
route('POST', '/api/backup/webdav/push', ctx => pushWebdavBackup(ctx), { admin: true });
route('GET', '/api/cloud/status', async ctx => {
  if (!config.cloud.token) return cloudState();
  try {
    const r = await cloudReq('/status', { token: config.cloud.token });
    const d = await r.json();
    config.cloud.account = d.account;
    if (d.slug) config.cloud.slug = d.slug;
    if (d.remote) {
      config.cloud.slugUpdated = d.remote.slugUpdated || 0;
      config.cloud.nextSlugAt = d.remote.nextSlugAt || 0;
    }
    saveConfig();
    return { ...cloudState(), backups: d.backups || [] };
  } catch (e) {
    if (e.status === 401) { config.cloud.token = ''; config.cloud.account = null; config.cloud.auto = false; saveConfig(); return { ...cloudState(), error: '云备份授权已失效，请重新输入授权码' }; }
    throw e;
  }
}, { admin: true });
route('POST', '/api/cloud/activate', async ctx => {
  const code = str(ctx.body.code, 40);
  if (!code) fail('请输入授权码');
  const r = await cloudReq('/activate', { method: 'POST', body: { code, device: config.cloud.device, name: os.hostname(), transfer: ctx.body.transfer === true } });
  const d = await r.json();
  config.cloud.token = d.token;
  config.cloud.account = d.account;
  if (d.slug) config.cloud.slug = d.slug;
  if (d.tunnelSecret) config.cloud.tunnelSecret = d.tunnelSecret;
  config.cloud.remote = true;
  saveConfig();
  cloudTunnelStart();
  audit(ctx, '开通云备份', `${d.account.planName}，到期 ${fmtDate(new Date(d.account.expires * 1000))}`);
  return { ...cloudState(), backups: [], tunnelSecret: d.tunnelSecret || undefined };
}, { admin: true });
route('POST', '/api/cloud/passphrase', ctx => {
  const pass = String(ctx.body.pass || '');
  if (pass.length < 6) fail('备份密码至少 6 位');
  const salt = config.cloud.salt || crypto.randomBytes(16).toString('hex');
  const key = crypto.scryptSync(pass, Buffer.from(salt, 'hex'), 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const check = crypto.createHash('sha256').update(key).digest('hex');
  if (config.cloud.keyCheck && config.cloud.keyCheck !== check && config.cloud.account && config.cloud.account.backups > 0)
    fail('云端已有备份，修改密码会导致旧备份无法解密。请先删除旧备份，或继续使用原来的密码');
  config.cloud.salt = salt;
  config.cloud.keyCheck = check;
  if (ctx.body.remember === false) { delete config.cloud.key; config.cloud.auto = false; }
  else config.cloud.key = key.toString('base64');
  saveConfig();
  audit(ctx, '设置云备份密码', ctx.body.remember === false ? '不记住密码' : '已记住密码');
  return { ok: true, ...cloudState() };
}, { admin: true });
route('POST', '/api/cloud/backup', async ctx => {
  const d = await cloudBackupNow(ctx.body.pass);
  audit(ctx, '云备份上传', d.name);
  return { ...d, ...cloudState() };
}, { admin: true });
route('POST', '/api/cloud/download/:id', async ctx => {
  const d = await cloudDownload(ctx.params.id, ctx.body.pass);
  return { [RAW]: { type: 'application/octet-stream', body: d.plain } };
}, { admin: true });
route('POST', '/api/cloud/restore', async ctx => {
  const d = await cloudRestore(ctx.params.id || ctx.body.id, ctx.body.pass, ctx);
  audit(ctx, '从云备份恢复', `文档 ${d.docs} 条`);
  return d;
}, { admin: true });
route('DELETE', '/api/cloud/backups/:id', async ctx => {
  const r = await cloudReq('/backup/' + encodeURIComponent(ctx.params.id), { method: 'DELETE', token: config.cloud.token });
  const d = await r.json();
  config.cloud.account = d.account; saveConfig();
  audit(ctx, '删除云备份', ctx.params.id);
  return { ...cloudState(), backups: d.backups || [] };
}, { admin: true });
route('POST', '/api/cloud/auto', ctx => {
  const on = !!ctx.body.enabled;
  if (on && !config.cloud.key) fail('请先设置并记住备份密码，自动备份需要它');
  config.cloud.auto = on; saveConfig();
  audit(ctx, on ? '开启云备份自动上传' : '关闭云备份自动上传');
  return { ok: true, ...cloudState() };
}, { admin: true });
route('POST', '/api/cloud/remote', async ctx => {
  const on = !!ctx.body.enabled;
  if (on && !config.cloud.token) fail('还没有开通云服务，请先输入授权码');
  if (on && !config.cloud.tunnelSecret) {
    const r = await cloudReq('/tunnel/init', { method: 'POST', token: config.cloud.token, body: {} });
    const d = await r.json();
    if (d.tunnelSecret) { config.cloud.tunnelSecret = d.tunnelSecret; config.cloud.slug = d.slug; }
  }
  if (on && !config.cloud.tunnelSecret) fail('远程访问初始化失败，请稍后再试');
  config.cloud.remote = on; saveConfig();
  if (on) cloudTunnelStart(); else cloudTunnelStop();
  audit(ctx, on ? '开启远程访问' : '关闭远程访问');
  return { ok: true, ...cloudState() };
}, { admin: true });
route('GET', '/api/cloud/slug/check', async ctx => {
  if (!config.cloud.token) fail('还没有开通云服务，请先输入授权码');
  const slug = str(ctx.query.get('slug'), 32).toLowerCase();
  if (!slug) return { available: false, reason: '请输入自定义前缀' };
  const r = await cloudReq('/tunnel/slug/check?slug=' + encodeURIComponent(slug), { token: config.cloud.token });
  return await r.json();
}, { admin: true });
route('POST', '/api/cloud/slug', async ctx => {
  if (!config.cloud.token) fail('还没有开通云服务，请先输入授权码');
  const slug = str(ctx.body.slug, 32).toLowerCase();
  if (!slug) fail('请输入自定义地址前缀');
  const r = await cloudReq('/tunnel/slug', { method: 'POST', token: config.cloud.token, body: { slug } });
  const d = await r.json();
  config.cloud.slug = d.slug;
  config.cloud.slugUpdated = d.slugUpdated || 0;
  config.cloud.nextSlugAt = d.nextSlugAt || 0;
  saveConfig();
  audit(ctx, '修改远程访问地址', d.url);
  return { ok: true, ...cloudState(), url: d.url };
}, { admin: true });
route('POST', '/api/reset-demo', ctx => tx(() => { writeAll(seed()); setMeta('counters', {}); audit(ctx, '重置演示数据'); }), { admin: true });
// 清空前要再输一次当前账号的登录密码，防止误点或别人用你没锁的电脑清掉数据
route('POST', '/api/clear', ctx => {
  if (!checkPwd(ctx.user, ctx.body.password)) fail('密码不正确，数据没有清空');
  tx(() => { writeAll({}); ecommerceAnalytics?.clearAll(); setMeta('counters', {}); audit(ctx, '清空业务数据'); });
}, { admin: true });

/* ================= 消息通知：库存预警 / 应收逾期 / 生日提醒 / 待审批 / 经营日报，通道支持群机器人与邮件 ================= */
const NOTIFY_EVENTS = {
  lowStock: '库存预警',
  overdue: '应收逾期',
  birthday: '生日提醒',
  pendingApproval: '待审批',
  daily: '经营日报',
  license: '证照到期',
  customerRemind: '客户回访提醒',
};
function notifyConf() {
  const n = getMeta('settings', {}).notify || {};
  const hasNew = !!n.webhook || !!n.mail || !!n.events;
  const webhook = { enabled: !!n.url, url: n.url || '', ...(n.webhook || {}) };
  const mail = { enabled: false, host: '', port: 465, secure: true, user: '', pass: '', from: '', to: '', ...(n.mail || {}) };
  return {
    enabled: !!n.enabled,
    time: /^([01]\d|2[0-3]):[0-5]\d$/.test(n.time) ? n.time : '08:30',
    skipEmpty: n.skipEmpty !== false,
    overdueDays: Math.max(1, Math.min(365, +n.overdueDays || 30)),
    events: { lowStock: true, overdue: false, birthday: false, pendingApproval: false, daily: false, ...(hasNew ? n.events || {} : {}) },
    webhook,
    mail,
  };
}
function idBirthdaySrv(id) {
  const s = String(id || '').trim().toUpperCase();
  if (!/^\d{17}[\dX]$/.test(s) && !/^\d{15}$/.test(s)) return '';
  const d = s.length === 18 ? s.slice(6, 14) : '19' + s.slice(6, 12);
  const y = +d.slice(0, 4), m = +d.slice(4, 6), day = +d.slice(6, 8);
  return y >= 1900 && m >= 1 && m <= 12 && day >= 1 && day <= 31 ? `${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 8)}` : '';
}
function notifyText(conf = notifyConf()) {
  const s = getMeta('settings', {}), ev = conf.events, lines = [], company = s.company || 'x.erp';
  let count = 0;

  if (ev.lowStock) {
    const days = +s.expiryDays || 30;
    const low = list('products').filter(p => p.safety > 0 && p.stock < p.safety).sort((a, b) => a.stock - b.stock);
    const now = new Date(today()), left = b => Math.round((new Date(b.expDate) - now) / 864e5);
    const exp = list('batches').filter(b => b.qty > 0 && b.expDate && left(b) <= days).sort((a, b) => a.expDate.localeCompare(b.expDate));
    const pend = list('stockDocs').filter(o => o.status === '待审核');
    const part = [];
    if (low.length) part.push(`【库存不足】${low.length} 个商品`, ...low.slice(0, 10).map(p => `· ${p.name}：${p.stock}${p.unit || ''}（安全库存 ${p.safety}）`), ...(low.length > 10 ? [`· ……另有 ${low.length - 10} 个`] : []));
    if (exp.length) {
      const pn = id => (get('products', id) || {}).name || '已删除商品';
      part.push(`【保质期】${exp.filter(b => left(b) < 0).length} 个批次已过期，${exp.filter(b => left(b) >= 0).length} 个批次 ${days} 天内到期`,
        ...exp.slice(0, 8).map(b => `· ${pn(b.productId)} 批次 ${b.no}：${left(b) < 0 ? '已过期' : left(b) + ' 天后到期'}（${b.expDate}，${b.qty}）`));
    }
    if (pend.length) part.push(`【待审核】${pend.length} 张出入库单等待审核`);
    if (part.length) { lines.push(...part); count += low.length + exp.length + pend.length; }
  }

  if (ev.overdue) {
    const poOver = list('purchases').filter(po => {
      if (['已作废', '已驳回', '已入库'].includes(po.status) || po.earlyClosed || !po.expectedDate || po.expectedDate >= today()) return false;
      const sumA = purchaseArrivalSummary(po);
      return sumA.overdue;
    });
    if (poOver.length) {
      count += poOver.length;
      lines.push(`【采购逾期未到货】${poOver.length} 张采购单超过预计到货日期仍未到齐`,
        ...poOver.slice(0, 8).map(po => {
          const sumA = purchaseArrivalSummary(po);
          const supName = (get('suppliers', po.supplierId) || get('customers', po.supplierId) || {}).name || '-';
          return `· ${po.no}（${supName}）：预计 ${po.expectedDate}，种类到货 ${sumA.arrivedKinds}/${sumA.totalKinds}（${sumA.kindArrivalPct}%）`;
        }),
        ...(poOver.length > 8 ? [`· ……另有 ${poOver.length - 8} 张`] : []));
    }
    const od = conf.overdueDays, m = new Map();
    for (const o of list('sales')) {
      if (o.status === '已作废') continue;
      const due = round2(orderTotal(o) - (o.received || 0));
      if (due <= 0.001) continue;
      const deadline=o.dueDate||o.date;
      const age = Math.round((new Date(today()+'T00:00:00Z') - new Date(deadline+'T00:00:00Z')) / 864e5);
      if (age <= 0 || age < od) continue;
      const k = o.customerId;
      const cur = m.get(k) || { name: (get('customers', k) || {}).name || '已删除客户', amt: 0, n: 0, oldest: 0 };
      cur.amt = round2(cur.amt + due); cur.n++; cur.oldest = Math.max(cur.oldest, age);
      m.set(k, cur);
    }
    const arr = [...m.values()].sort((a, b) => b.amt - a.amt);
    if (arr.length) {
      count += arr.length;
      lines.push(`【应收逾期】${arr.length} 个客户有超过 ${od} 天未结清的货款，合计 ¥${arr.reduce((x, v) => x + v.amt, 0).toFixed(2)}`,
        ...arr.slice(0, 8).map(v => `· ${v.name}：¥${v.amt.toFixed(2)}（${v.n} 张单，最长 ${v.oldest} 天）`),
        ...(arr.length > 8 ? [`· ……另有 ${arr.length - 8} 个`] : []));
    }
  }

  if (ev.birthday) {
    const bd = +s.birthdayDays || 7, out = [], base = new Date(today());
    for (const e of list('employees')) {
      if (e.status === '离职') continue;
      const b = e.birthday || idBirthdaySrv(e.idCard);
      if (!b) continue;
      let x = new Date(base.getFullYear(), +b.slice(5, 7) - 1, +b.slice(8, 10));
      if (x < base) x = new Date(base.getFullYear() + 1, +b.slice(5, 7) - 1, +b.slice(8, 10));
      const dd = Math.round((x - base) / 864e5);
      if (dd <= bd) out.push({ name: e.name, dept: e.dept || '', b, dd });
    }
    out.sort((a, b) => a.dd - b.dd);
    if (out.length) {
      count += out.length;
      lines.push(`【生日提醒】${out.length} 位员工 ${bd} 天内过生日`, ...out.map(x => `· ${x.name}${x.dept ? '（' + x.dept + '）' : ''} ${x.b.slice(5)} ${x.dd === 0 ? '就是今天' : x.dd + ' 天后'}`));
    }
  }

  if (ev.pendingApproval) {
    const ex = list('expenses').filter(o => o.status === '待审批');
    const ad = list('advances').filter(o => o.status === '待审批');
    if (ex.length || ad.length) {
      count += ex.length + ad.length;
      lines.push(`【待审批】报销 ${ex.length} 张${ex.length ? `（¥${ex.reduce((x, o) => x + (o.amount || 0), 0).toFixed(2)}）` : ''}，备用金 ${ad.length} 张`);
    }
  }

  if (ev.daily) {
    const tod = today();
    const effective=o=>!['已作废','待审核','已驳回'].includes(o.status);
    const sales = list('sales').filter(o => effective(o) && o.date === tod);
    const returns=list('salesReturns').filter(o=>effective(o)&&o.date===tod);
    const amt = round2(sum(sales,orderTotal)-sum(returns,orderTotal));
    const cash = round2(list('finance').filter(f => f.date === tod && f.category === '销售收款').reduce((x, f) => x + f.amount, 0));
    const repairReceiv = fxConvert(round2(list('repairOrders').filter(r => r.status !== '已作废').reduce((x, r) => x + Math.max(0, (r.totalAmount || 0) - (r.paid || 0)), 0)), 'CNY', FX.sales(s));
    const receiv = round2(list('sales').filter(effective).reduce((x, o) => x + Math.max(0, orderTotal(o) - (o.received || 0)), 0) + repairReceiv);
    const lowN = list('products').filter(p => p.safety > 0 && p.stock < p.safety).length;
    const value=o=>sum(o.items||[],i=>(+i.qty||0)*(+i.cost||0));
    const cost = fxConvert(round2(sum(sales,value)-sum(returns,value)),'CNY',FX.sales(s));
    const gp = round2(amt - cost), gpRate = amt > 0 ? (gp / amt * 100) : 0;
    const tops = new Map();
    for (const o of sales) for (const i of (o.items || [])) {
      if (!i || !i.productId) continue;
      const cur = tops.get(i.productId) || { name: (get('products', i.productId) || {}).name || '已删除商品', qty: 0, amt: 0 };
      cur.qty = round2(cur.qty + (+i.qty || 0));
      cur.amt = round2(cur.amt + (+i.qty || 0) * (+i.price || 0) - (+i.lineDiscount || 0));
      tops.set(i.productId, cur);
    }
    const top5 = [...tops.values()].sort((a, b) => b.amt - a.amt).slice(0, 5);
    count += 1;
    lines.push('【经营日报】', `· 今日销售 ${sales.length} 单，${FX.format(amt,FX.sales(s))}`, `· 今日毛利 ${FX.format(gp,FX.sales(s))}（${gpRate.toFixed(1)}%）`, `· 今日收款 ${FX.format(cash,FX.sales(s))}`, `· 待收款合计 ${FX.format(receiv,FX.sales(s))}`, `· 缺货商品 ${lowN} 个`);
    if (top5.length) lines.push('· 热销商品：' + top5.map((x, n) => `${n + 1}. ${x.name} ×${x.qty} ${FX.format(x.amt,FX.sales(s))}`).join('、'));
  }

  if (ev.license) {
    const within = 60, base = new Date(today());
    const rows = list('products').filter(p => p.regExp).map(p => ({ p, left: Math.round((new Date(p.regExp) - base) / 864e5) }))
      .filter(x => x.left <= within).sort((a, b) => a.left - b.left);
    const parts = [...list('suppliers').map(x => ({ name: x.name, kind: '供应商', no: x.licenseNo || '', exp: x.licenseExp })),
      ...list('customers').map(x => ({ name: x.name, kind: '客户', no: x.licenseNo || '', exp: x.licenseExp }))]
      .filter(x => x.exp).map(x => ({ ...x, left: Math.round((new Date(x.exp) - base) / 864e5) }))
      .filter(x => x.left <= within).sort((a, b) => a.left - b.left);
    if (rows.length || parts.length) {
      count += rows.length + parts.length;
      lines.push(`【证照到期】${rows.length + parts.length} 个证照即将到期或已过期`);
      lines.push(...rows.slice(0, 6).map(x => `· 商品 ${x.p.name}：${x.p.regNo || '无注册证号'}，${x.left < 0 ? '已过期 ' + (-x.left) + ' 天' : x.left + ' 天后到期'}（${x.p.regExp}）`));
      lines.push(...parts.slice(0, 6).map(x => `· ${x.kind} ${x.name}：${x.no || '无许可证号'}，${x.left < 0 ? '已过期 ' + (-x.left) + ' 天' : x.left + ' 天后到期'}（${x.exp}）`));
      if (rows.length + parts.length > 12) lines.push(`· ……另有 ${rows.length + parts.length - 12} 个`);
    }
  }

  return { count, text: `${company} 经营提醒 ${today()}\n` + (lines.length ? lines.join('\n') : '今天没有需要处理的事项。') };
}
// 按地址判断机器人类型，拼对应的消息格式
async function sendNotify(url, text) {
  const u = new URL(url);
  if (!/^https?:$/.test(u.protocol)) fail('推送地址必须以 http:// 或 https:// 开头');
  const feishu = /feishu\.cn|larksuite\.com/.test(u.hostname);
  const body = /qyapi\.weixin\.qq\.com|dingtalk\.com/.test(u.hostname) ? { msgtype: 'text', text: { content: text } }
    : feishu ? { msg_type: 'text', content: { text } } : { title: 'x.erp 经营提醒', text, message: text };
  let r;
  try { r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) }); }
  catch (e) { fail('推送失败：连不上推送地址（' + (e.cause && e.cause.code || e.message) + '）'); }
  const t = await r.text();
  if (!r.ok) fail(`推送失败：对方返回 HTTP ${r.status} ${t.slice(0, 200)}`);
  let j = null; try { j = JSON.parse(t); } catch (e) {}
  if (j && ((j.errcode && j.errcode !== 0) || (feishu && j.code && j.code !== 0))) fail('推送失败：' + (j.errmsg || j.msg || t.slice(0, 200)));
}
/* ---------- 邮件通道：内置最小 SMTP 客户端（默认 465 SSL），不依赖第三方库 ---------- */
function smtpTalk(host, port, secure) {
  return new Promise((resolve, reject) => {
    const sock = secure ? tls.connect({ host, port, servername: host }) : net.connect({ host, port });
    let buf = '', cur = [], done = [], waiters = [], dead = null, settled = false;
    const push = r => { const w = waiters.shift(); if (w) w.res(r); else done.push(r); };
    const die = e => { dead = dead || e; while (waiters.length) waiters.shift().rej(dead); };
    sock.setEncoding('utf8');
    sock.setTimeout(20000);
    sock.on('data', d => {
      buf += d;
      for (;;) {
        const i = buf.indexOf('\n'); if (i < 0) break;
        const line = buf.slice(0, i).replace(/\r$/, ''); buf = buf.slice(i + 1);
        cur.push(line);
        if (/^\d{3}(?: |$)/.test(line)) { const r = cur.join('\n'); cur = []; push(r); }
      }
    });
    sock.on('error', e => { die(e); if (!settled) { settled = true; reject(e); } });
    sock.on('timeout', () => { const e = new Error('连接邮件服务器超时'); die(e); if (!settled) { settled = true; reject(e); } });
    const api = {
      read: () => done.length ? Promise.resolve(done.shift()) : dead ? Promise.reject(dead) : new Promise((res, rej) => waiters.push({ res, rej })),
      cmd: line => { sock.write(line + '\r\n'); return api.read(); },
      write: data => sock.write(data),
      close: () => { try { sock.end(); } catch (e) {} },
    };
    sock.once(secure ? 'secureConnect' : 'connect', () => { settled = true; resolve(api); });
  });
}
async function sendMail(cfg, subject, text) {
  const host = String(cfg.host || '').trim();
  if (!host) fail('请填写 SMTP 服务器地址');
  const to = String(cfg.to || '').split(/[,;，；\s]+/).filter(Boolean);
  if (!to.length) fail('请填写收件人邮箱');
  const port = +cfg.port || 465, secure = cfg.secure !== false;
  let c;
  try { c = await smtpTalk(host, port, secure); } catch (e) { fail('连不上邮件服务器：' + e.message); }
  try {
    let r = await c.read();
    if (!/^220/.test(r)) fail('邮件服务器拒绝连接：' + r.slice(0, 100));
    r = await c.cmd('EHLO x.erp');
    if (!/^250/.test(r)) fail('EHLO 失败：' + r.slice(0, 100));
    if (cfg.user) {
      r = await c.cmd('AUTH LOGIN');
      if (!/^334/.test(r)) fail('邮件服务器不支持账号密码登录');
      r = await c.cmd(Buffer.from(String(cfg.user)).toString('base64'));
      if (!/^334/.test(r)) fail('邮箱账号不正确');
      r = await c.cmd(Buffer.from(String(cfg.pass || '')).toString('base64'));
      if (!/^235/.test(r)) fail('邮箱授权码不正确（QQ 邮箱要填授权码，不是登录密码）');
    }
    const from = String(cfg.from || cfg.user || '').trim();
    if (!from) fail('请填写发件人邮箱');
    r = await c.cmd(`MAIL FROM:<${from}>`);
    if (!/^250/.test(r)) fail('发件人被拒绝：' + r.slice(0, 100));
    for (const addr of to) {
      r = await c.cmd(`RCPT TO:<${addr}>`);
      if (!/^(250|251)/.test(r)) fail('收件人被拒绝（' + addr + '）：' + r.slice(0, 100));
    }
    r = await c.cmd('DATA');
    if (!/^354/.test(r)) fail('服务器不接受邮件正文');
    const head = [
      `From: =?UTF-8?B?${Buffer.from('x.erp').toString('base64')}?= <${from}>`,
      `To: ${to.join(', ')}`,
      `Subject: =?UTF-8?B?${Buffer.from(subject).toString('base64')}?=`,
      `Date: ${new Date().toUTCString()}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: base64',
    ].join('\r\n');
    const body = Buffer.from(text, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
    c.write(head + '\r\n\r\n' + body + '\r\n.\r\n');
    r = await c.read();
    if (!/^250/.test(r)) fail('邮件被服务器拒收：' + r.slice(0, 100));
    try { await c.cmd('QUIT'); } catch (e) {}
  } finally { try { c.close(); } catch (e) {} }
}
async function deliverNotify(conf, text) {
  const out = [], wh = conf.webhook || {}, ml = conf.mail || {};
  if (wh.enabled && wh.url) {
    try { await sendNotify(wh.url, text); out.push({ channel: 'webhook', ok: true }); }
    catch (e) { out.push({ channel: 'webhook', ok: false, error: e.message }); }
  }
  if (ml.enabled && ml.host && ml.to) {
    try { await sendMail(ml, 'x.erp 经营提醒', text); out.push({ channel: 'mail', ok: true }); }
    catch (e) { out.push({ channel: 'mail', ok: false, error: e.message }); }
  }
  return out;
}
let notifyBusy = false;
/* ---------- 问题反馈：用户留言发到作者官网，作者在官网后台回复，这里取回回复 ----------
 * 本机首次留言时随机生成 fbToken（只用来取回本机自己的留言和回复），留言在本地也存一份。
 * 留言带上版本号和系统类型；称呼、联系方式可不填，联系方式只有作者能看到。XERP_FEEDBACK_URL 可改地址，设为空字符串则关闭 */
const PLAT = process.env.XERP_PLAT || (process.env.TRIM_PKGVAR ? 'fnos' : process.platform);  // Docker 是 docker，飞牛包是 fnos
/* ---------- 在线更新：只检查版本、下载安装包；是否安装由用户自己在应用中心 / 安装程序里确认 ---------- */
const UPDATE_URLS = [process.env.XERP_UPDATE_URL, 'https://www.zhaoyoucai.xyz/xerp/updates.json', 'https://raw.githubusercontent.com/Zyc009234/x.erp/main/updates.json'].filter(Boolean);
const UPDATE_HOSTS = new Set(['www.zhaoyoucai.xyz', 'zhaoyoucai.xyz', 'github.com', 'objects.githubusercontent.com', 'raw.githubusercontent.com', 'gitee.com']);
const UPDATE_CACHE_MS = 10 * 60e3;
let updateCache = { at: 0, data: null };
const cmpVer = (a, b) => {
  const x = String(a || '').split('.').map(Number), y = String(b || '').split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0);
  return 0;
};
const updateKey = () => PLAT === 'fnos' ? 'fnos' : PLAT === 'win32' ? 'windows' : PLAT === 'docker' ? 'docker' : null;
const updateAllowLocal = () => process.env.XERP_UPDATE_ALLOW_LOCAL === '1';
async function fetchUpdates() {
  if (updateCache.data && Date.now() - updateCache.at < UPDATE_CACHE_MS) return updateCache.data;
  let lastErr;
  for (const url of UPDATE_URLS) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8000), headers: { 'User-Agent': 'x.erp/' + VERSION } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const j = await res.json();
      if (!j || j.schema !== 1 || !/^\d+\.\d+\.\d+$/.test(String(j.latest || '')) || !j.packages || typeof j.packages !== 'object') throw new Error('清单格式不正确');
      updateCache = { at: Date.now(), data: j };
      return j;
    } catch (e) { lastErr = e; }
  }
  throw lastErr || new Error('没有可用的更新地址');
}
const FEEDBACK_URL = process.env.XERP_FEEDBACK_URL ?? 'https://www.zhaoyoucai.xyz/xerp/api/feedback';
function fbToken() {
  let t = getMeta('fbToken', '');
  if (!/^[0-9a-f]{32}$/.test(t)) { t = crypto.randomBytes(16).toString('hex'); setMeta('fbToken', t); }
  return t;
}
const fbList = () => getMeta('feedback', []);
const fbUnread = () => fbList().filter(f => f.replied && f.replied !== f.seen).length;
async function fbPost(path, body) {
  if (!FEEDBACK_URL) fail('留言功能已关闭');
  let r;
  try { r = await fetch(FEEDBACK_URL + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) }); }
  catch (e) { fail('连不上作者的服务器，请确认这台设备能上网后再试', 502); }
  if (r.status === 429) fail('留言太频繁了，请过一会儿再试', 429);
  if (!r.ok) fail(`留言服务暂时不可用（${r.status}）`, 502);
  return r.json();
}
// 取回服务器上的回复、公开状态并入本地记录；作者删掉的留言本地也去掉
async function fbSync() {
  const remote = await fbPost('/mine', { token: fbToken() }), byFid = new Map(remote.map(x => [x.fid, x]));
  const list = fbList().filter(f => byFid.has(f.fid)).map(f => {
    const x = byFid.get(f.fid);
    const imgs = Array.isArray(x.images) && x.images.length ? x.images : (x.image ? [x.image] : []);
    return { ...f, reply: x.reply, replied: x.replied, public: x.public, ...(imgs.length ? { images: imgs, image: imgs[0] } : {}) };
  });
  setMeta('feedback', list); setMeta('fbSynced', Date.now());
  return list;
}
// 有近 60 天的留言时，每 6 小时取一次回复，侧栏「问题反馈」上显示未读回复数
async function fbTick() {
  const list = fbList(), recent = fmtDate(new Date(Date.now() - 60 * 864e5));
  if (!FEEDBACK_URL || !list.some(f => f.at >= recent) || Date.now() - getMeta('fbSynced', 0) < 6 * 3600e3) return;
  try { await fbSync(); } catch (e) {}
}
route('GET', '/api/feedback', async () => {
  let list = fbList(), error = '';
  if (list.length) try { list = await fbSync(); } catch (e) { error = e.message; }
  if (list.some(f => f.replied && f.replied !== f.seen)) { list = list.map(f => ({ ...f, seen: f.replied || f.seen })); setMeta('feedback', list); }  // 打开页面就算看过回复
  return { list: [...list].reverse(), error };
}, { admin: true });
route('POST', '/api/feedback', async ctx => {
  const b = ctx.body, text = String(b.text ?? '').trim().slice(0, 2000), nick = str(b.nick, 30), contact = str(b.contact, 100), allowPublic = !!b.allowPublic;
  const hasImagesArr = Array.isArray(b.images);
  const rawImgs = hasImagesArr ? b.images.filter(Boolean) : (b.image ? [b.image] : []);
  if (rawImgs.length > 4) fail('最多只能上传 4 张截图');
  const images = rawImgs.map(x => String(x || ''));
  let totalImgLen = 0;
  for (const img of images) {
    if (!/^data:image\/(jpeg|png|webp);base64,/i.test(img) || img.length > 1.2e6) fail('截图格式不正确或单张超过限制，请重新截图');
    totalImgLen += img.length;
  }
  if (totalImgLen > 4e6) fail('截图总大小超过限制，请减少数量或压缩后再试');
  const image = images[0] || '';
  if (!text) fail('请填写留言内容');
  const r = await fbPost('', { token: fbToken(), v: VERSION, plat: PLAT, nick, contact, text, allowPublic, ...(image ? { image } : {}), ...(hasImagesArr && images.length ? { images } : {}) });
  const d = new Date(), list = fbList();
  list.push({ fid: r.fid, at: today() + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()), by: ctx.user.name, nick, contact, text, ...(image ? { image } : {}), ...(images.length ? { images } : {}), allowPublic, reply: '', replied: '', public: false, seen: '' });
  setMeta('feedback', list.slice(-200));
  audit(ctx, '问题反馈', text.slice(0, 60));
  return { fid: r.fid };
}, { admin: true });

/* ---------- 匿名使用统计：每天报一次 安装 ID（首次启动随机生成）、版本号、系统类型，不含任何业务数据和个人信息 ----------
 * 默认开启，系统设置里可关闭；连不上外网就静默跳过，不影响使用。环境变量 XERP_STATS_URL 可改地址，设为空字符串则完全不发 */
const STATS_URL = process.env.XERP_STATS_URL ?? 'http://101.201.141.121/xerp/api/ping';
async function statsTick() {
  if (!STATS_URL || getMeta('settings', {}).stats === false || getMeta('statsLast', '') === today()) return;
  let id = getMeta('installId', '');
  if (!/^[0-9a-f]{32}$/.test(id)) { id = crypto.randomBytes(16).toString('hex'); setMeta('installId', id); }
  try {
    const r = await fetch(STATS_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id, v: VERSION, plat: PLAT }), signal: AbortSignal.timeout(10000) });
    if (r.ok) setMeta('statsLast', today());
  } catch (e) {}
}
async function notifyTick() {
  const n = notifyConf();
  if (notifyBusy || !n.enabled || hhmm() < n.time || getMeta('notifyLast', '') === today()) return;
  if (!(n.webhook.enabled && n.webhook.url) && !(n.mail.enabled && n.mail.host && n.mail.to)) return;
  notifyBusy = true; setMeta('notifyLast', today());
  try {
    const m = notifyText(n);
    if (!m.count && n.skipEmpty) return;
    const r = await deliverNotify(n, m.text);
    const okN = r.filter(x => x.ok).length;
    if (okN) log('已推送经营提醒（' + okN + ' 个通道）');
    const bad = r.filter(x => !x.ok);
    if (bad.length) log('部分通知推送失败：' + bad.map(x => x.channel + ' ' + x.error).join('；'));
  } catch (e) { log('消息推送失败：' + e.message); } finally { notifyBusy = false; }
}

// Explicit dependency boundary: API credentials never become human session tokens.
openApi = require('./open-api').createOpenApi({ db, route, tx, get, list, put, del, getMeta, setMeta,
  effectivePerms, audit, log, dataDir: DATA_DIR, whQty, saveEntity, saveOrder, orderTotal,
  ecCheckout, ecReceiver, orderRemainingByProduct, round4, today, uid, unitQty });
openApi.registerReservationProvider('projects', { reserved: pmReservedQuantity });
const openApiTimer = setInterval(() => { try { openApi.tick(); } catch (e) { log('开放 API 后台任务失败'); } }, 1000);
openApiTimer.unref();

/* ================= HTTP 服务 ================= */
// 在线演示（XERP_DEMO=1）：公开给所有人试用。屏蔽改密码 / 账号 / 角色、推送、快递鸟、导入备份 / 清空、问题反馈、上传商品图片
// ——这些会把别人锁在门外、往外发请求或打扰作者。数据重置靠部署侧（每小时重启并清空数据目录）。
const DEMO_BLOCK = [/^POST \/api\/document-files\//,/^POST \/api\/projects\/[^/]+\/uploads(?:\/|$)/, /^POST \/api\/restore\/archive$/,/^POST \/api\/password$/, /^(POST|PUT|DELETE) \/api\/(users|roles)(\/|$)/, /^(PUT|POST) \/api\/settings\/(notify|kdn)(\/|$)/, /^PUT \/api\/ai-helper\/config$/,
  /^(POST|PUT|DELETE) \/api\/integrations(\/|$)/,
  /^POST \/api\/ship\/(eorder|track-all)$/, /^POST \/api\/shipments\/[^/]+\/(track|cancel-eorder)$/, /^POST \/api\/(restore|clear)$/, /^POST \/api\/feedback$/,
  /^(PUT|DELETE) \/api\/products\/[^/]+\/image$/, /^POST \/api\/expenses\/[^/]+\/images$/, /^\/api\/cloud\//];  // 商品图片：公开演示里不让传图，免得有人传不合适的图片给别的访客看
// 在线演示跑在本机 Caddy 后面：只有来自本机的连接才信任 X-Forwarded-For，否则所有访客都是 127.0.0.1，一人输错密码会锁住所有人
businessExtras=AGRI.create({route,get,list,put,del,tx,fail,uid,str,today,audit,gap,db,RAW,getMeta,setMeta,settings:()=>getMeta('settings',{}),visibleData,canSeeContract,canEditContract:(ctx,o)=>canSeeContract(o,ctx)&&(['sales','purchase','grain.contract','finance'].some(p=>ctx.perms.has(p))),canEditTemplates:ctx=>['sales','purchase','grain.contract','finance'].some(p=>ctx.perms.has(p)),canSeeCustomer,financeAccess:(ctx,o,write)=>financeAttachment({...ctx,params:{...ctx.params,id:o.id}},write),parseUpload:parseDocFileUpload,approveStockDoc,payGrainDoc,maskGrainDoc,unitQty,nextNo,orderTotal,saveContract,saveStockDoc,maskStockDoc,createFarmLog});
ecommerceAnalytics = EA.create({ db, route, tx, fail, uid, str, audit, getMeta, setMeta, settings: () => getMeta('settings', {}) });
function clientIp(req) {
  const peer = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (process.env.XERP_PORTAL_CHILD === '1' && (peer === '127.0.0.1' || peer === '::1') && req.headers['x-xerp-client-ip']) return String(req.headers['x-xerp-client-ip']).slice(0,80);
  const fwd = DEMO && (peer === '127.0.0.1' || peer === '::1') && String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || peer;
}
const demoBlocked = (method, p) => DEMO && DEMO_BLOCK.some(re => re.test(method + ' ' + p));
let INDEX_HTML = null;
/* ================= 2026-12-03 usability: business documents ================= */
function uxDayAfter(date, days) {
  const d = new Date(date + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + days); return d.toISOString().slice(0,10);
}
function uxCleanMaster(ctx, col, record, previous) {
  const b = ctx.body;
  if (['customers','suppliers'].includes(col)) {
    for (const key of ['paymentDays', ...(col==='customers'?['creditLimit']:[])]) {
      if (!Object.hasOwn(b,key)) { record[key]=previous?.[key]??0; continue; }
      const n=Number(b[key]);
      if (!Number.isFinite(n)||n<0||(key==='paymentDays'&&(!Number.isInteger(n)||n>3650))||!Number.isSafeInteger(Math.round(n*100))) fail('账期或信用额度不正确');
      if(key==='creditLimit'&&round2(n)!==(previous?.creditLimit||0)&&ctx.user.role!=='admin'&&!ctx.perms.has('finance'))fail('修改信用额度需要财务权限',403);
      record[key]=key==='paymentDays'?n:round2(n);
    }
    if (Object.hasOwn(b,'addresses')) {
      if(!Array.isArray(b.addresses)||b.addresses.length>50)fail('常用地址最多 50 个');
      record.addresses=b.addresses.map(a=>({id:str(a.id,64)||uid(),label:str(a.label,60),name:str(a.name,100),phone:str(a.phone,40),address:str(a.address,200)}));
      if(record.addresses.some(a=>!a.address)||new Set(record.addresses.map(a=>a.id)).size!==record.addresses.length)fail('地址不能为空或重复');
    }
  }
  if(col==='products'&&Object.hasOwn(b,'archived')) {
    if(typeof b.archived!=='boolean')fail('停用状态不正确');record.archived=b.archived;
  }
}
function uxSaleVisible(ctx,o) {
  return !!o && pmBusinessVisible(ctx,o) && (ctx.user.role==='admin'||allParties(ctx)||isOwnOrder(o,ctx)||canSeeCustomer(get('customers',o.customerId),ctx));
}
function uxQuoteVisible(ctx,o) { return uxSaleVisible(ctx,{...o,customerId:o.customerId}); }
function uxOrderTerms(ctx,kind,data,id) {
  if(!['sales','purchase'].includes(kind))return {};
  const party=getParty(kind==='sales'?'customers':'suppliers',data[ORD[kind].partyKey]),old=id?get(ORD[kind].col,id):null,b=ctx.body;
  const days=Number(b.paymentDays??old?.paymentDays??party?.paymentDays??0);
  if(!Number.isInteger(days)||days<0||days>3650)fail('账期必须为 0～3650 天');
  const dueDate=b.dueDate||((old&&data.date===old.date&&days===(old.paymentDays??0))?old.dueDate:null)||uxDayAfter(data.date,days);
  if(!isDate(dueDate)||dueDate<data.date)fail('到期日不能早于单据日期');
  const out={paymentDays:days,dueDate};
  if(kind==='purchase') {
    const expectedDate=b.expectedDate??old?.expectedDate??'';
    if(expectedDate&&(!isDate(expectedDate)||expectedDate<data.date))fail('预计到货日不能早于采购日期');out.expectedDate=expectedDate;
  }
  if(kind==='sales'&&party?.creditLimit>0) {
    const open=list('sales').filter(o=>o.customerId===party.id&&o.status!=='已作废'&&o.id!==id);
    let exposure=(party.openingBalance||0)+sum(open,o=>Math.max(0,orderTotal(o)-(o.received||0)));
    exposure-=sum(list('salesReturns').filter(o=>o.customerId===party.id&&o.status==='已入库'),o=>Math.max(0,orderTotal(o)-(o.refunded||0)));
    exposure-=sum(list('partyPayments').filter(p=>p.partyType==='customer'&&p.partyId===party.id),p=>Math.max(0,p.amount-sum(p.appliedOrders||(p.appliedOrderId?[{amount:p.amount}]:[]),a=>a.amount)));
    const next=Math.max(0,orderTotal(data)-(old ? old.received||0 : data.deposit||0));
    if(exposure+next>party.creditLimit+0.001&&(!old||next>Math.max(0,orderTotal(old)-(old.received||0))+0.001)) {
      if(ctx.user.role!=='admin'||!str(b.creditOverrideReason,200))fail(`客户信用额度 ${party.creditLimit} 元，本单后未结 ${round2(exposure+next)} 元，需管理员填写超额理由`,409);
      out.creditOverrideReason=str(b.creditOverrideReason,200);audit(ctx,'超额赊销授权',party.name+' '+out.creditOverrideReason);
    }
  }
  return out;
}
function uxRouteAccess(ctx,pathname) {
  if(ctx.method!=='POST')return;
  const creates=['/api/stockdocs','/api/transfers','/api/checkdocs','/api/assemble','/api/disassemble'];
  if(creates.includes(pathname)) {
    for(const id of [ctx.body.wh,ctx.body.from,ctx.body.to].filter(Boolean))if(get('warehouses',id)?.archived||get('warehouses',id)?.systemTransit)fail('仓库已停用或为系统在途仓');
    if(pathname==='/api/stockdocs'&&!ctx.body.srcOrderId)for(const l of ctx.body.items||[])if(get('products',l.productId)?.archived)fail('商品已停用');
  }
}
route('POST','/api/catalog/:col/:id/archive',ctx=>tx(()=>{
  const col=ctx.params.col;if(!['products','warehouses'].includes(col))fail('类型错误');
  if(col==='warehouses'&&ctx.user.role!=='admin'||col==='products'&&!ctx.perms.has('prod.edit'))fail('无权停用',403);
  const o=get(col,ctx.params.id)||fail('资料不存在',404);if(col==='warehouses'&&(o.id===DEFAULT_WH||o.systemTransit))fail('默认仓库或系统在途仓不能停用');
  if(typeof ctx.body.archived!=='boolean')fail('请指定停用状态');
  if(ctx.body.archived&&col==='warehouses'&&list('stockDocs').some(d=>d.wh===o.id&&d.status==='待审核'))fail('请先处理仓库待审核单据');
  o.archived=ctx.body.archived;put(col,o);audit(ctx,o.archived?'停用资料':'恢复资料',o.name);return col==='products'?maskProduct(ctx,o):o;
}));
const uxVersion=(o,b)=>{if(o&&b.version!==o.version)fail('记录已变化，请刷新后重试',409);};
function uxDraft(ctx,id) {
  const o=get('orderDrafts',id)||fail('草稿不存在',404);
  if(o.creatorId!==ctx.user.id||!ctx.perms.has(o.kind))fail('无权访问该草稿',403);return o;
}
route('GET','/api/order-drafts',ctx=>list('orderDrafts').filter(o=>o.creatorId===ctx.user.id&&ctx.perms.has(o.kind)));
route('POST','/api/order-drafts',ctx=>tx(()=>{
  const b=ctx.body;if(!['sales','purchase'].includes(b.kind)||!ctx.perms.has(b.kind))fail('无权保存此类草稿',403);
  const id=str(b.id,64)||uid(),old=get('orderDrafts',id);if(old)uxDraft(ctx,id);else if(b.version!=null)fail('草稿已删除，请另存新草稿',409);uxVersion(old,b);
  if(!b.payload||typeof b.payload!=='object'||Array.isArray(b.payload)||JSON.stringify(b.payload).length>500000)fail('草稿内容不正确或过大');
  const o={id,kind:b.kind,title:str(b.title,100),payload:b.payload,creatorId:ctx.user.id,version:(old?.version||0)+1,updatedAt:new Date().toISOString()};put('orderDrafts',o);return o;
}));
route('DELETE','/api/order-drafts/:id',ctx=>tx(()=>{const o=uxDraft(ctx,ctx.params.id);uxVersion(o,ctx.body);del('orderDrafts',o.id);return {ok:true};}));
function uxCopyPayload(o,kind) {
  return {landedCost:o.landedCost||0,landedMethod:o.landedMethod||'amount',partyId:o[ORD[kind].partyKey],date:today(),remark:o.remark||'',handler:o.handler||'',address:o.address||'',discount:o.discount||0,shippingFee:o.shippingFee??(o.shippingTax?.grossCents||0)/100,shippingTaxRate:o.shippingTax?.rateBps==null?'':o.shippingTax.rateBps/100,
    taxMode:o.pricingVersion?'inclusive':'legacy',paymentDays:o.paymentDays||0,expectedDate:'',items:o.items.map(i=>({productId:i.productId,unit:i.unit,qty:i.uqty??i.qty,price:i.uprice??i.price*(i.rate||1),lineDiscount:i.lineDiscount||0,...(i.freight?{freight:i.freight}:{}),note:i.note||'',taxRate:i.tax?.rateBps==null?'':i.tax.rateBps/100,taxCategory:i.tax?.category||'normal',deductible:!!i.tax?.deductible}))};
}
route('GET','/api/orders/:kind/:id/copy',ctx=>{
  const kind=ctx.params.kind;if(!['sales','purchase'].includes(kind)||!ctx.perms.has(kind))fail('没有订单权限',403);
  const o=get(ORD[kind].col,ctx.params.id)||fail('订单不存在',404);assertStoreAllowed(ctx,o.storeId||o.wh,ORD[kind].title);pmBusinessAccess(ctx,o);if(kind==='sales'&&!uxSaleVisible(ctx,o))fail('无权访问订单',403);
  return uxCopyPayload(o,kind);
});
route('GET','/api/order-price-history',ctx=>{
  const kind=ctx.query.get('kind');if(!['sales','purchase'].includes(kind)||!ctx.perms.has(kind))fail('没有权限',403);
  const partyId=ctx.query.get('partyId'),productId=ctx.query.get('productId'),sc=userStoreScope(ctx);
  return list(ORD[kind].col).filter(o=>o.status!=='已作废'&&o[ORD[kind].partyKey]===partyId&&(!sc||sc.has(o.storeId||o.wh))&&pmBusinessVisible(ctx,o)&&(kind!=='sales'||uxSaleVisible(ctx,o)))
    .sort((a,b)=>(b.date+b.id).localeCompare(a.date+a.id)).flatMap(o=>o.items.filter(i=>i.productId===productId).map(i=>({id:o.id,no:o.no,date:o.date,unit:i.unit,qty:i.uqty??i.qty,price:i.uprice??i.price*(i.rate||1),tax:i.tax?.category||'legacy'}))).slice(0,30);
});
route('POST','/api/quotations',ctx=>uxSaveQuote(ctx),{perm:'sales'});
route('PUT','/api/quotations/:id',ctx=>uxSaveQuote(ctx,ctx.params.id),{perm:'sales'});
function uxSaveQuote(ctx,id) {
  return tx(()=>{
    const b=ctx.body,old=id?get('quotations',id)||fail('报价不存在',404):null;
    if(old){if(!uxQuoteVisible(ctx,old))fail('无权访问报价',403);uxVersion(old,b);if(!['草稿','已发送','已拒绝'].includes(old.status))fail('该报价已确认或转单，不能修改');}
    const customer=get('customers',b.partyId)||fail('请选择客户');if(!canSeeCustomer(customer,ctx))fail('无权访问客户',403);
    if(!isDate(b.date)||!isDate(b.validUntil)||b.validUntil<b.date)fail('报价日期或有效期不正确');
    const raw=Array.isArray(b.items)?b.items:[];if(!raw.length||raw.length>1000)fail('请填写报价明细');
    const items=raw.map(i=>{const p=get('products',i.productId)||fail('商品不存在');if(p.archived)fail('商品已停用');const l=unitQty(p,i),price=Number(i.price),adjust=Number(i.lineDiscount||0);if(!Number.isFinite(price)||price<0||!Number.isFinite(adjust)||adjust>(l.uqty??l.qty)*price)fail('报价金额不正确');return {...l,productId:p.id,lineId:uid(),price:price/(l.rate||1),lineDiscount:adjust,note:str(i.note,500)};});
    const priced=gap.priceOrder(ctx,'sales',items,old||null,null),discount=round2(Number(b.discount||0));
    if(!Number.isFinite(discount)||discount<0||discount>itemsTotal({items}))fail('报价优惠不正确');
    const shippingFee=ecMoney(b.shippingFee??old?.shippingFee??0,'运费')/100;
    const q={...old,shippingFee,id:old?.id||uid(),no:old?.no||nextNo({col:'quotations',prefix:'QT'}),customerId:customer.id,date:b.date,validUntil:b.validUntil,items,...priced,discount,remark:str(b.remark,1000),status:'草稿',revision:(old?.revision||0)+1,version:(old?.version||0)+1,creatorId:old?.creatorId||ctx.user.id,creator:old?.creator||ctx.user.name,
      revisions:[...(old?.revisions||[]),...(old?[{revision:old.revision,items:old.items,discount:old.discount,validUntil:old.validUntil,at:new Date().toISOString()}]:[])]};
    put('quotations',q);audit(ctx,'保存报价单',q.no);return q;
  });
}
route('POST','/api/quotations/:id/actions/:action',ctx=>tx(()=>{
  const q=get('quotations',ctx.params.id)||fail('报价不存在',404);if(!uxQuoteVisible(ctx,q))fail('无权访问报价',403);uxVersion(q,ctx.body);
  const action=ctx.params.action;
  if(action==='convert') {
    if(q.saleId)return maskOrder(ctx,'sales',get('sales',q.saleId));
    if(q.status!=='已确认'||q.validUntil<today())fail('仅有效期内已确认报价可转单');
    const payload=uxCopyPayload(q,'sales'),sale=saveOrder({...ctx,body:payload},'sales',null,true);q.saleId=sale.id;q.status='已转单';q.version++;put('quotations',q);return sale;
  }
  const target={send:'已发送',accept:'已确认',reject:'已拒绝',cancel:'已取消'}[action];
  if(!target||q.saleId||['已取消','已确认'].includes(q.status))fail('报价状态不允许该操作');
  if(action==='accept'&&(q.validUntil<today()||!str(ctx.body.confirmation,500)))fail('请在有效期内填写客户确认依据');
  q.status=target;q.confirmation=str(ctx.body.confirmation,500);q.version++;put('quotations',q);audit(ctx,'报价'+target,q.no);return q;
}),{perm:'sales'});

/* Batch items commit independently and expose every outcome; retries keep per-order keys. */
route('POST','/api/order-batches',ctx=>{
  const b=ctx.body,kind=b.kind,action=b.action;
  if(!['sales','purchase'].includes(kind)||!ctx.perms.has(kind))fail('没有订单操作权限',403);
  if(!['ship','inbound','approve'].includes(action)||kind==='sales'&&action!=='ship'||kind==='purchase'&&action==='ship')fail('批量动作不正确');
  const ids=Array.isArray(b.ids)?b.ids:[];if(!ids.length||ids.length>500||new Set(ids).size!==ids.length)fail('每批需 1～500 张不同订单');
  if(str(b.idempotencyKey,100).length<8)fail('需要批次幂等键');
  const results=ids.map(id=>{
    try {
      const o=get(ORD[kind].col,id)||fail('订单不存在',404);pmBusinessAccess(ctx,o);if(kind==='sales'&&!uxSaleVisible(ctx,o))fail('无权操作该订单',403);
      const child={...ctx,body:{...(b.fulfillment||{}),idempotencyKey:b.idempotencyKey+':'+id,shipKey:b.idempotencyKey+':'+id}};
      const result=gap.request(child,'order-batch:'+kind+':'+action+':'+id,()=>orderAction(child,kind,id,action,true));
      return {id,ok:true,no:result.no,status:result.status,lastStockDocStatus:result.lastStockDocStatus||''};
    }catch(e){return {id,ok:false,statusCode:e.status||500,error:e.status?e.message:'处理失败，请查操作日志'};}
  });
  return {results,success:results.filter(r=>r.ok).length,failed:results.filter(r=>!r.ok).length};
});
route('POST','/api/mixed-payments/:kind/:id',ctx=>{
  const {kind,id}=ctx.params;if(!['sales','purchase'].includes(kind)||!ctx.perms.has(kind))fail('没有收付款权限',403);
  const order=get(ORD[kind].col,id)||fail('订单不存在',404);pmBusinessAccess(ctx,order);if(kind==='sales'&&!uxSaleVisible(ctx,order))fail('无权操作订单',403);
  return gap.request(ctx,'mixed-payment:'+kind+':'+id,()=>{
    const b=ctx.body,parts=b.payments;if(!Array.isArray(parts)||!parts.length||parts.length>10)fail('请填写 1～10 笔支付');
    if(!isDate(b.date)||b.date>today())fail('收付款日期不正确');
    const parsed=parts.map(p=>{const account=pickAccount({account:p.account}),amount=gap.money.cents(p.amount),tendered=gap.money.cents(p.tendered??p.amount);if(amount<=0||tendered<amount||tendered!==amount&&account.kind!=='现金')fail('支付金额或现金找零不正确');return {account,amount,tendered};});
    const total=parsed.reduce((n,p)=>n+p.amount,0),discount=gap.money.cents(b.discount||0),due=gap.money.cents(orderTotal(order)-(order[ORD[kind].paidKey]||0));
    if(discount<0||total+discount>due)fail('支付与优惠超过未结金额');
    let result;
    parsed.forEach((p,k)=>{result=orderAction({...ctx,body:{date:b.date,account:p.account.id,amount:p.amount/100,discount:k===0?discount/100:0,payKey:b.idempotencyKey+':'+k,note:[str(b.note,200),p.tendered>p.amount?'现金实收 '+p.tendered/100+'，找零 '+(p.tendered-p.amount)/100:''].filter(Boolean).join('；')}},kind,id,'pay',true);});
    return {...result,tenderedCents:parsed.reduce((n,p)=>n+p.tendered,0),changeCents:parsed.reduce((n,p)=>n+p.tendered-p.amount,0),paidCents:total};
  });
});
route('POST','/api/bank-statements',ctx=>gap.request(ctx,'bank-statement-import',()=>{
  const b=ctx.body,account=pickAccount({account:b.account});if(b.currency&&b.currency!=='CNY')fail('资金账户账单请按 CNY 金额导入');if(!Array.isArray(b.rows)||!b.rows.length||b.rows.length>10000)fail('账单需 1～10000 行');
  const imported=new Set(list('bankStatements').filter(s=>s.account===account.id).flatMap(s=>s.rows.map(x=>x.externalId)));
  const seen=new Set(),rows=b.rows.map((r,i)=>{
    if(!isDate(r.date)||r.date>today()||!['income','expense'].includes(r.type))fail(`第 ${i+1} 行日期或方向不正确`);
    const cents=gap.money.cents(r.amount);if(cents<=0)fail(`第 ${i+1} 行金额不正确`);
    const externalId=str(r.externalId,150);if(!externalId)fail(`第 ${i+1} 行请填写渠道流水号`);
    if(seen.has(externalId))fail('账单内渠道流水号重复');seen.add(externalId);
    if(imported.has(externalId))fail('渠道流水已导入：'+externalId,409);
    return {id:uid(),externalId,date:r.date,type:r.type,amountCents:cents,note:str(r.note,500),matches:[],status:'未匹配'};
  });
  const record={id:uid(),currency:'CNY',account:account.id,name:str(b.name,100),rows,creatorId:ctx.user.id,createdAt:new Date().toISOString(),version:1};put('bankStatements',record);audit(ctx,'导入资金账单',account.name+' '+rows.length+' 行');return record;
}),{perm:'finance'});
function uxStatementFlowCents(f) { return FX.convertCents(gap.money.cents(f.amount), FX.finance(fxSettings(), f), 'CNY', fxSettings()); }
function uxStatementView(s){return {...s,rows:s.rows.map(r=>{if(!r.matches?.length)return r;const flows=r.matches.map(id=>get('finance',id)),valid=flows.every(f=>f&&!f.nonCash&&f.account===s.account&&f.type===r.type)&&flows.reduce((n,f)=>n+uxStatementFlowCents(f),0)===r.amountCents;return {...r,status:valid?'已勾对':'待复核（原流水已变化）'};})};}
route('GET','/api/bank-statements/:id',ctx=>{
  const s=uxStatementView(get('bankStatements',ctx.params.id)||fail('账单不存在',404));
  const occupied=new Map();for(const t of list('bankStatements'))for(const r of t.rows)for(const id of r.matches||[])occupied.set(id,r.id);
  const rowId=ctx.query.get('rowId');
  if(ctx.query.get('summary')==='1')return s;
  const rows=rowId?s.rows.filter(r=>r.id===rowId):s.rows;
  if(!rows.length)fail('账单行不存在',404);
  const byType=new Map();
  for(const f of list('finance')){
    if(f.nonCash||f.account!==s.account)continue;
    if(!byType.has(f.type))byType.set(f.type,[]);
    byType.get(f.type).push({id:f.id,date:f.date,amount:f.amount,currency:FX.finance(fxSettings(),f),baseAmount:uxStatementFlowCents(f)/100,ref:f.ref,note:f.note});
  }
  const detailed=rowId||rows.length<=20;
  return {...s,rows:rows.map(r=>{
    if(!detailed)return r;
    const availableFlows=(byType.get(r.type)||[]).filter(f=>!occupied.has(f.id)||occupied.get(f.id)===r.id);
    return {...r,availableFlows,candidates:availableFlows.filter(f=>gap.money.cents(f.baseAmount)===r.amountCents&&f.date===r.date)};
  })};
},{perm:'finance'});
route('POST','/api/bank-statements/:id/match',ctx=>gap.request(ctx,'bank-statement-match:'+ctx.params.id,()=>{
  const s=get('bankStatements',ctx.params.id)||fail('账单不存在',404);uxVersion(s,ctx.body);const r=s.rows.find(x=>x.id===ctx.body.rowId)||fail('账单行不存在',404);
  const ids=ctx.body.financeIds;if(!Array.isArray(ids)||new Set(ids).size!==ids.length||ids.length>100)fail('匹配流水不正确');
  const flows=ids.map(id=>get('finance',id)||fail('资金流水不存在'));
  for(const f of flows) {
    if(f.nonCash||f.account!==s.account||f.type!==r.type)fail('资金账户或方向不一致');
    if(list('bankStatements').some(t=>t.rows.some(x=>x.id!==r.id&&x.matches.includes(f.id))))fail('资金流水已被其他账单行匹配',409);
  }
  if(ids.length&&flows.reduce((n,f)=>n+uxStatementFlowCents(f),0)!==r.amountCents)fail('匹配金额与渠道金额不一致');
  r.matches=ids;r.status=ids.length?'已勾对':'未匹配';r.checkedBy=ctx.user.id;s.version++;put('bankStatements',s);audit(ctx,'资金账单勾对',r.externalId+' '+ids.length+' 笔');return s;
}),{perm:'finance'});

/* ================= Staged transfers and stocktake tasks ================= */
function uxTransferAccess(ctx,id,action){
  const o=get('transferDocs',id)||fail('调拨单不存在',404);
  if(action==='receive')assertStoreAllowed(ctx,o.to,'在途调拨');
  else if(action)assertStoreAllowed(ctx,o.from,'在途调拨');
  else { const sc=userStoreScope(ctx); if(sc&&!sc.has(o.from)&&!sc.has(o.to))fail('无权操作其他门店的在途调拨',403); }
  ownDoc(ctx,o);if(o.mode!=='staged')fail('该单为即时调拨，请使用原流程');return o;
}
route('POST','/api/staged-transfers',ctx=>gap.request(ctx,'staged-transfer-create',()=>{
  const b=ctx.body,from=pickWh(b.from),to=pickWh(b.to);if(from===to||get('warehouses',from).archived||get('warehouses',to).archived||get('warehouses',from).systemTransit||get('warehouses',to).systemTransit)fail('调出、调入仓库不正确');
  assertStoreAllowed(ctx,from,'在途调拨');
  if(!isDate(b.date)||b.date>today()||b.date!==today()&&!ctx.perms.has('inv.backdate'))fail('调拨日期或补录权限不正确');
  const items=(b.items||[]).map(i=>{const p=get('products',i.productId)||fail('商品不存在');if(p.archived)fail('商品已停用');return {...unitQty(p,i),productId:p.id,note:str(i.note,500),serials:i.serials||[],receivedQty:0,returnedQty:0,lostQty:0};});
  if(!items.length||items.length>1000)fail('需 1～1000 行明细');
  const o={id:uid(),no:nextNo(TRANSFER),mode:'staged',version:1,from,to,date:b.date,items,status:'待调出',remark:str(b.remark,500),creatorId:ctx.user.id,creator:ctx.user.name,createdAt:new Date().toISOString(),events:[]};put('transferDocs',o);audit(ctx,'创建在途调拨',o.no);return maskTransfer(ctx,o);
}),{perm:'inv.transfer'});
route('POST','/api/staged-transfers/:id/:action',ctx=>{
  uxTransferAccess(ctx,ctx.params.id,ctx.params.action);
  return gap.request(ctx,'staged-transfer:'+ctx.params.id+':'+ctx.params.action,()=>{
    const o=uxTransferAccess(ctx,ctx.params.id,ctx.params.action),b=ctx.body,a=ctx.params.action;uxVersion(o,b);
    const stockCtx={...ctx,uxTransitId:o.id};
    if(a==='cancel'){if(o.status!=='待调出')fail('发出后的调拨应处理实收、退回或损耗，不能直接作废');o.status='已作废';}
    else if(a==='dispatch'){
      if(o.status!=='待调出')fail('仅待调出单可发出');if(!ctx.perms.has('inv.out')||needApprove('out')&&!ctx.perms.has('inv.approve'))fail('需要出库及对应审核权限',403);
      const transit='wt_'+o.id;put('warehouses',{id:transit,name:'在途 '+o.no,code:'TRANSIT-'+o.id,systemTransit:true,transferId:o.id});o.transitWh=transit;
      o.items.forEach(i=>{const p=get('products',i.productId);const sn=p.serial?cleanSerials(p,i.serials,i.qty):undefined;
        const moved=moveStock(stockCtx,p,-i.qty,'调拨出库',o.no,'发往在途仓',{wh:o.from,date:o.date,serials:sn});i.cost=moved.unit;i.batches=moved.alloc||[];i.serials=sn||[];
        moveStock(stockCtx,get('products',i.productId),i.qty,'调拨入库',o.no,'调拨在途',{wh:transit,date:o.date,price:moved.unit,alloc:moved.alloc,serials:sn});});o.status='在途';
    }else if(['receive','return','loss'].includes(a)){
      if(!['在途','部分收货'].includes(o.status))fail('调拨尚未发出或已结清');
      const dir=a==='receive'?'in':'out';if(!ctx.perms.has(a==='receive'?'inv.in':'inv.out')||needApprove(dir)&&!ctx.perms.has('inv.approve'))fail('需要对应出入库及审核权限',403);
      const reason=str(b.reason,500);if(a!=='receive'&&!reason)fail('退回或运输损耗必须填写差异原因');
      if(!Array.isArray(b.lines)||!b.lines.length||new Set(b.lines.map(l=>l.line)).size!==b.lines.length)fail('请填写不重复的处理明细');
      for(const r of b.lines){const i=o.items[r.line]||fail('调拨行不存在'),qty=round4(Number(r.qty)),left=round4(i.qty-i.receivedQty-i.returnedQty-i.lostQty),p=get('products',i.productId)||fail('商品不存在');
        if(!Number.isFinite(qty)||qty<=0||qty>left+1e-9||!p.dec&&!Number.isInteger(qty)&&(!i.rate||Math.abs(qty/i.rate-Math.round(qty/i.rate))>1e-8))fail('处理数量超过在途剩余量或格式错误');
        const sn=p.serial?cleanSerials(p,r.serials,qty):undefined;
        if(sn?.some(n=>!i.serials.includes(n)))fail('序列号不属于本调拨行',409);
        let alloc;
        if(p.batch){
          let skip=round4(i.receivedQty+i.returnedQty+i.lostQty), need=qty;
          alloc=[];
          for(const row of i.batches||[]){
            const used=Math.min(skip,row.qty);skip=round4(skip-used);
            const take=round4(Math.min(need,row.qty-used));
            if(take>0){alloc.push({...row,qty:take});need=round4(need-take);}
          }
          if(need||skip)fail('调拨批次不足，请核对原调出单',409);
        }
        const moved=moveStock(stockCtx,p,-qty,a==='loss'?'手工出库':'调拨出库',o.no,reason||'调拨实收',{wh:o.transitWh,serials:sn,alloc});
        if(a!=='loss')moveStock(stockCtx,get('products',i.productId),qty,'调拨入库',o.no,a==='receive'?'调拨实收':'调拨退回',{wh:a==='receive'?o.to:o.from,price:moved.unit,alloc:moved.alloc,serials:sn});
        i[a==='receive'?'receivedQty':a==='return'?'returnedQty':'lostQty']=round4(i[a==='receive'?'receivedQty':a==='return'?'returnedQty':'lostQty']+qty);
      }
      o.status=o.items.every(i=>Math.abs(i.qty-i.receivedQty-i.returnedQty-i.lostQty)<1e-8)?'已完成':'部分收货';
    }else fail('调拨动作不正确');
    o.version++;o.events.push({action:a,by:ctx.user.id,at:new Date().toISOString(),reason:str(b.reason,500),lines:b.lines||[]});put('transferDocs',o);audit(ctx,'在途调拨 '+a,o.no);return maskTransfer(ctx,o);
  });
},{perm:'inv.transfer'});
route('POST','/api/replenishment/transfers',ctx=>gap.request(ctx,'replenishment-transfer',()=>saveTransfer({...ctx,body:{...ctx.body,date:today(),remark:'由按仓补货建议生成；'+str(ctx.body.remark,400)}},true)),{perm:'inv.transfer'});
function uxCheckVisible(ctx,o){return pmBusinessVisible(ctx,o)&&(o.creatorId===ctx.user.id||ctx.perms.has('inv.others')||ctx.perms.has('inv.checkpost')||Object.values(o.assignments||{}).includes(ctx.user.id));}
function uxCountInput(ctx,o,lines){
  if(!Array.isArray(lines))fail('盘点明细不正确');
  const previous=new Map(o.lines.map(l=>[l.productId,l.counted]));
  for(const l of lines){const who=o.assignments?.[l.productId];if(who&&who!==ctx.user.id&&ctx.user.role!=='admin'&&o.creatorId!==ctx.user.id)fail('只能录入分配给自己的盘点商品',403);if(!o.lines.some(i=>i.productId===l.productId)&&(!l.add||!o.allowAdd||o.creatorId!==ctx.user.id&&ctx.user.role!=='admin'))fail('商品不在本次盘点范围，只有自由盘点制单人可添加');}
  applyCounts(o,lines);
  for(const l of o.lines)if(previous.get(l.productId)!==l.counted){l.countedBy=ctx.user.id;l.countedAt=new Date().toISOString();delete l.reviewedBy;delete l.reviewedCount;delete l.reviewNote;}
  o.version=(o.version||0)+1;
}
route('POST','/api/check-tasks/:id/import',ctx=>tx(()=>{
  const o=get('checkDocs',ctx.params.id)||fail('盘点单不存在',404);assertStoreAllowed(ctx,o.wh||o.storeId,'盘点单');if(!uxCheckVisible(ctx,o))fail('无权访问盘点单',403);if(o.status!=='盘点中')fail('仅盘点中单据可导入');if(ctx.body.version!=null&&ctx.body.version!==(o.version||0))fail('盘点单已变化，请刷新',409);
  const rows=ctx.body.rows;if(!Array.isArray(rows)||!rows.length||rows.length>10000)fail('实盘表需 1～10000 行');
  const ids=new Set(),lines=rows.map((r,k)=>{const p=list('products').find(p=>[p.id,p.sku,p.barcode].filter(Boolean).includes(String(r.code||'')))||fail(`第 ${k+1} 行商品不存在`);if(ids.has(p.id))fail(`第 ${k+1} 行商品重复，请先合并`);ids.add(p.id);const unit=String(r.unit||p.unit),rate=unit===p.unit?1:(p.units||[]).find(u=>u.name===unit)?.rate;if(!rate)fail(`第 ${k+1} 行单位不存在`);if(r.counted===''||r.counted==null)fail(`第 ${k+1} 行实盘数量未填写`);return {productId:p.id,counted:Number(r.counted)*rate};});
  uxCountInput(ctx,o,lines);put('checkDocs',o);audit(ctx,'导入实盘数量',o.no+' '+lines.length+' 行');return maskCheckDoc(ctx,o);
}),{perm:'inv.check'});
route('POST','/api/check-tasks/:id/review',ctx=>tx(()=>{
  const o=get('checkDocs',ctx.params.id)||fail('盘点单不存在',404);assertStoreAllowed(ctx,o.wh||o.storeId,'盘点单');if(!uxCheckVisible(ctx,o))fail('无权复盘',403);if(o.status!=='盘点中'||!o.reviewRequired)fail('该单无需复盘或已完成');
  if(ctx.body.version!==o.version)fail('实盘结果已变化，请刷新',409);const rows=ctx.body.lines;if(!Array.isArray(rows)||!rows.length||new Set(rows.map(x=>x.productId)).size!==rows.length)fail('复盘明细不正确');
  for(const r of rows){const l=o.lines.find(l=>l.productId===r.productId)||fail('商品不在盘点范围');if(l.counted==null)fail('请先完成初盘');if(l.countedBy===ctx.user.id)fail('复盘必须由其他人员进行',403);
    const next=Number(r.counted),reason=str(r.reason,500);if(next!==l.counted&&!reason)fail('复盘差异必须填写确认说明');
    const temporary={wh:o.wh,lines:[{...l}]};applyCounts(temporary,[{productId:l.productId,counted:next}]);
    l.reviews=[...(l.reviews||[]),{initial:l.counted,reviewed:temporary.lines[0].counted,by:ctx.user.id,reason,at:new Date().toISOString()}];l.counted=temporary.lines[0].counted;l.reviewedBy=ctx.user.id;l.reviewedCount=l.counted;l.reviewNote=reason;
  }
  o.version++;put('checkDocs',o);audit(ctx,'复盘确认',o.no);return maskCheckDoc(ctx,o);
}),{perm:'inv.checkpost'});

/* ================= Exchange workbench and local backup access ================= */
function uxExchange(ctx,id){const e=get('exchanges',id)||fail('换货记录不存在',404);const sale=get('sales',e.saleId),ret=get('salesReturns',e.returnId);if(!uxSaleVisible(ctx,sale)||!uxSaleVisible(ctx,ret))fail('无权访问换货记录',403);return {e,sale,ret};}
function uxExchangeView({e,sale,ret}){return {...e,saleStatus:sale.status,returnStatus:ret.status,saleDue:round2(orderTotal(sale)-(sale.received||0)),returnDue:round2(orderTotal(ret)-(ret.refunded||0)),difference:round2(orderTotal(sale)-(sale.received||0)-orderTotal(ret)+(ret.refunded||0))};}
route('POST','/api/exchanges',ctx=>gap.request(ctx,'exchange-create',()=>{
 const b=ctx.body,source=get('sales',b.sourceId)||fail('原销售单不存在',404);if(!uxSaleVisible(ctx,source))fail('无权访问来源销售',403);
 if(!['已发货','已完成'].includes(source.status))fail('请选择已发货销售单');if((source.received||0)+.001<orderTotal(source))fail('原单尚未结清，请先处理原单欠款或退货冲抵，再换货');
 const ret=b.returnId?get('salesReturns',b.returnId):saveOrder({...ctx,body:{...b.returnPayload,partyId:source.customerId,srcId:source.id,date:b.date||today()}},'salesReturn',null,true);
 if(!ret||ret.srcId!==source.id||ret.customerId!==source.customerId||ret.status==='已作废'||list('exchanges').some(e=>e.returnId===ret.id))fail('退货单来源不符、已作废或已用于换货');
 const sale=saveOrder({...ctx,body:{...b.salePayload,partyId:source.customerId,date:b.date||today()}},'sales',null,true),e={id:uid(),sourceId:source.id,sourceNo:source.no,customerId:source.customerId,returnId:ret.id,returnNo:ret.no,saleId:sale.id,saleNo:sale.no,date:b.date||today(),version:1,offset:0,creatorId:ctx.user.id,remark:str(b.remark,500)};
 put('exchanges',e);audit(ctx,'创建换货',ret.no+' → '+sale.no);return uxExchangeView({e,sale,ret});
}),{perm:'sales'});
route('GET','/api/exchanges/:id',ctx=>uxExchangeView(uxExchange(ctx,ctx.params.id)),{perm:'sales'});
route('POST','/api/exchanges/:id/settle',ctx=>{uxExchange(ctx,ctx.params.id);return gap.request(ctx,'exchange-settle:'+ctx.params.id,()=>{
 const {e,sale,ret}=uxExchange(ctx,ctx.params.id);uxVersion(e,ctx.body);if(ret.status!=='已入库'||!['已发货','已完成'].includes(sale.status))fail('请先完成退货入库及换出商品发货，再核销差额');
 const amount=round2(Math.min(orderTotal(sale)-(sale.received||0),orderTotal(ret)-(ret.refunded||0)));if(amount<=0)fail('没有可抵扣金额');
 sale.received=round2((sale.received||0)+amount);sale.offset=round2((sale.offset||0)+amount);ret.refunded=round2((ret.refunded||0)+amount);ret.offset=round2((ret.offset||0)+amount);e.offset=round2(e.offset+amount);e.version++;
 put('sales',sale);put('salesReturns',ret);put('exchanges',e);audit(ctx,'换货非现金抵扣',e.returnNo+' → '+e.saleNo+' '+amount);return uxExchangeView({e,sale,ret});
 });},{perm:'finance'});
function uxBackupFiles(){fs.mkdirSync(BACKUP_DIR,{recursive:true});return fs.readdirSync(BACKUP_DIR).filter(n=>/^(erp-\d{8}|pre-restore-\d+)\.db$/.test(n)).map(name=>{const f=path.join(BACKUP_DIR,name),s=fs.lstatSync(f);return s.isFile()&&!s.isSymbolicLink()?{name,size:s.size,modifiedAt:s.mtime.toISOString()}:null;}).filter(Boolean).sort((a,b)=>b.modifiedAt.localeCompare(a.modifiedAt));}
function uxBackupFile(name){if(!uxBackupFiles().some(f=>f.name===name))fail('备份不存在',404);return path.join(BACKUP_DIR,name);}
route('GET','/api/local-backups',()=>uxBackupFiles(),{admin:true});
route('POST','/api/local-backups',async()=>{await autoBackup(true);return uxBackupFiles();},{admin:true});
route('GET','/api/local-backups/:name/download',ctx=>({[RAW]:{type:'application/octet-stream',file:uxBackupFile(ctx.params.name),headers:{'Cache-Control':'no-store','Content-Length':fs.statSync(uxBackupFile(ctx.params.name)).size}}}),{admin:true});
route('POST','/api/local-backups/:name/restore',ctx=>{
 const from=uxBackupFile(ctx.params.name);if(ctx.body.confirm!==ctx.params.name)fail('请填写备份文件名确认覆盖恢复');const tmp=path.join(DATA_DIR,'local-restore-'+uid()+'.db');fs.copyFileSync(from,tmp);return pmRestoreDatabase(tmp,ctx);
},{admin:true});
function uxLandedCost(ctx,kind,items,old,src){
 const b=ctx.body;if(kind!=='purchase')return gap.priceOrder(ctx,kind,items,old,src);
 const amount=Number(b.landedCost??old?.landedCost??0),method=b.landedMethod||old?.landedMethod||'amount';if(!Number.isFinite(amount)||amount<0||!['amount','qty','line'].includes(method))fail('运杂费或分摊方式不正确');
 const cost=gap.money.cents(amount);if(cost&&(!seesCost(ctx.perms)))fail('登记入库运杂费需要成本权限',403);
 const data=gap.priceOrder(cost?{...ctx,body:{...b,taxMode:b.taxMode&&b.taxMode!=='legacy'?b.taxMode:'inclusive'}}:ctx,kind,items,old,src);
 if(cost){
  let splits;
  if(method==='line'){
   splits=items.map((i,k)=>{const raw=Number(b.items?.[k]?.freight??i.freight??0);if(!Number.isFinite(raw)||raw<0)fail(`第 ${k+1} 行运费不能为负数`);i.freight=round2(raw);return gap.money.cents(raw);});
   const lineSum=splits.reduce((s,v)=>s+v,0);
   if(Math.abs(lineSum-cost)>1)fail(`按行运费之和（${(lineSum/100).toFixed(2)}）与运杂费总额（${(cost/100).toFixed(2)}）不一致`);
  }
  else{const weights=items.map(i=>method==='qty'?Math.round(i.qty*10000):i.tax.grossCents);if(!weights.some(Boolean))fail('按金额分摊时商品金额不能全部为零');splits=gap.money.split(cost,weights);}
  const splitSum=splits.reduce((s,v)=>s+v,0);
  items.forEach((i,k)=>{i.tax.landedCents=splits[k];i.tax.grossCents+=splits[k];if(i.tax.netCents!=null)i.tax.netCents+=splits[k];i.tax.inventoryCents+=splits[k];});
  data.taxSummary.grossCents+=splitSum;if(data.taxSummary.netCents!=null)data.taxSummary.netCents+=splitSum;
 }
 return {...data,landedCost:cost/100,landedMethod:method};
}

function indexHtml() {
  if (INDEX_HTML) return INDEX_HTML;
  try { const sea = require('node:sea'); if (sea.isSea()) return (INDEX_HTML = sea.getAsset('index.html', 'utf8')); } catch (e) {}
  try { return (INDEX_HTML = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8')); } catch (e) {}
  return '<h1>x.erp 服务端运行中</h1>';
}
// 前端用到的第三方库随程序一起发布（图表、Excel 导入），不依赖外网
const VENDOR = ['chart.umd.min.js', 'xlsx.full.min.js', 'i18n.js', 'i18n-en.json', 'i18n-zh-TW.json', 'i18n-es.json'], vendorCache = {};
function vendorFile(p) {
  const name = p.startsWith('/vendor/') && p.slice(8);
  if (!VENDOR.includes(name)) return null;
  if (vendorCache[name]) return vendorCache[name];
  try { const sea = require('node:sea'); if (sea.isSea()) return (vendorCache[name] = Buffer.from(sea.getAsset('vendor/' + name))); } catch (e) {}
  try { return (vendorCache[name] = fs.readFileSync(path.join(__dirname, 'vendor', name))); } catch (e) { return null; }
}
const COMPRESSIBLE = /^(application\/json|text\/|application\/javascript)/;
function sendBody(res, status, body, headers) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
  const ae = String(res.req?.headers?.['accept-encoding'] || '');
  const type = String(headers['Content-Type'] || '');
  const enc = buf.length < 1024 || !COMPRESSIBLE.test(type) ? '' : /\bbr\b/.test(ae) ? 'br' : /\bgzip\b/.test(ae) ? 'gzip' : '';
  if (!enc) { res.writeHead(status, headers); return res.end(buf); }
  const done = (err, out) => {
    if (res.headersSent || res.destroyed) return;
    if (err) { res.writeHead(status, headers); return res.end(buf); }
    res.writeHead(status, { ...headers, 'Content-Encoding': enc, Vary: 'Accept-Encoding' }); res.end(out);
  };
  if (enc === 'br') zlib.brotliCompress(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length } }, done);
  else zlib.gzip(buf, { level: 6 }, done);
}
function send(res, status, obj) {
  sendBody(res, status, JSON.stringify(obj), { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', c => { size += c.length; if (size > (req.url === '/api/restore' ? 512 : 50) * 1024 * 1024) { reject(new HttpError('请求数据过大', 413)); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { const v = JSON.parse(Buffer.concat(chunks).toString('utf8')); resolve(v && typeof v === 'object' ? v : {}); }
      catch (e) { reject(new HttpError('请求数据格式错误')); }
    });
    req.on('error', reject);
  });
}
const server = http.createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); }
  catch (e) { res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Bad Request'); }
  if (url.pathname.startsWith('/api/open/')) return openApi.handle(req, res, url, clientIp(req));
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Plugin-Token');
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if (!url.pathname.startsWith('/api/')) {
    if (req.method === 'GET' && url.pathname === '/local/config') {
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(JSON.stringify({ client: false }));
    }
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      return sendBody(res, 200, DEMO ? indexHtml().replace('</head>', '<script>window.XERP_DEMO = 1;</script></head>') : indexHtml(), { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
    }
    const v = req.method === 'GET' && vendorFile(url.pathname);
    if (v) return sendBody(res, 200, v, { 'Content-Type': url.pathname.endsWith('.json')?'application/json; charset=utf-8':'text/javascript; charset=utf-8', 'Cache-Control': url.pathname.includes('i18n')?'no-cache':'public, max-age=604800' });
    res.writeHead(404); return res.end();
  }
  const ctx = { ip: clientIp(req), method: req.method, query: url.searchParams, headers: req.headers, body: {}, user: null, params: {}, perms: new Set() };
  try {
    const r = routes.find(x => x.method === req.method && x.re.test(url.pathname)) || fail('接口不存在', 404);
    if (demoBlocked(req.method, url.pathname)) fail('在线演示版不能使用这个功能（改密码、账号、推送、导入备份、留言、上传图片等），下载安装后就能用', 403);
    ctx.params = Object.fromEntries(Object.entries(url.pathname.match(r.re).groups || {}).map(([k, v]) => [k, decodeURIComponent(v)]));
    if (r.auth) {
      ctx.user = authUser(req) || fail('登录已过期，请重新登录', 401);
      if (r.admin && ctx.user.role !== 'admin') fail('需要管理员权限', 403);
      ctx.perms = effectivePerms(ctx.user);
    }
    if(r.raw)ctx.rawFile=await pmReadArchive(req);
    else if (req.method === 'POST' || req.method === 'PUT' || req.method === 'DELETE') ctx.body = await readBody(req);
    const need = typeof r.perm === 'function' ? r.perm(ctx) : r.perm;
    if (need && !ctx.perms.has(need)) fail(`没有权限：${PERM_LABEL[need] || need}${enabledModules().includes(PERM_MOD[need]) ? '' : '（该模块未启用）'}`, 403);
    uxRouteAccess(ctx,url.pathname);
    pmRouteAccess(ctx,url.pathname);
    const out = await pmContexts.run(ctx, () => r.handler(ctx));
    if((req.method==='PUT'&&url.pathname==='/api/settings')||(req.method==='POST'&&url.pathname==='/api/restore'))pmMigrateProjects();
    if (out && out[RAW]) {
      const R = out[RAW], H = { 'Content-Type': R.type, 'Cache-Control': 'private, max-age=31536000', ...(R.headers || {}) };
      if (R.file) { res.writeHead(200, H); const file = R.file, stream = fs.createReadStream(file); stream.on('error', () => res.destroy()); res.on('close', () => { stream.destroy(); if (R.temporary) try { fs.unlinkSync(file); } catch {} }); stream.pipe(res); return; }
      if (COMPRESSIBLE.test(String(R.type || ''))) return sendBody(res, 200, R.body, H);
      res.writeHead(200, H); return res.end(R.body);
    }
    send(res, 200, out === undefined ? { ok: true } : out);
  } catch (e) {
    const status = e.status || 500;
    if (status === 500) log('错误', req.method, url.pathname, e.stack || e.message);
    send(res, status, { error: status === 500 ? '服务器内部错误，请联系管理员查看日志' : e.message, ...(status !== 500 && e.extra ? e.extra : {}) });
  }
});
// 默认 0.0.0.0（老版本写进 config.json 的也是它）改成监听 ::，IPv4 和 IPv6 都能连；系统关了 IPv6 时退回只听 IPv4
const DUAL = !config.host || config.host === '0.0.0.0';
let listenHost = DUAL ? '::' : config.host;
server.on('error', e => {
  if (DUAL && listenHost === '::' && ['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EINVAL'].includes(e.code)) {
    log('本机没有启用 IPv6，改为只监听 IPv4'); listenHost = '0.0.0.0'; return server.listen(config.port, listenHost);
  }
  log(e.code === 'EADDRINUSE' ? `启动失败：端口 ${config.port} 已被占用，请修改 ${CONFIG_FILE} 中的 port` : '启动失败：' + e.message);
  process.exit(1);
});
server.listen(config.port, listenHost, () => {
  const nics = Object.values(os.networkInterfaces()).flat().filter(i => i && !i.internal);
  const ips = nics.filter(i => i.family === 'IPv4' || i.family === 4).map(i => i.address);
  // IPv6 只列公网 / 唯一本地地址，fe80 链路本地地址浏览器里要带网卡号，列出来也用不了
  if (listenHost === '::') ips.push(...nics.filter(i => (i.family === 'IPv6' || i.family === 6) && !/^fe80/i.test(i.address)).slice(0, 2).map(i => '[' + i.address + ']'));
  log(`x.erp 服务端 v${VERSION} 已启动`);
  log('数据目录：' + DATA_DIR);
  log('访问地址：' + ['127.0.0.1', ...ips].map(ip => `http://${ip}:${config.port}`).join('  '));
  setTimeout(autoBackup, 10e3);
  setInterval(autoBackup, 3600e3);
  setTimeout(cloudAutoTick, 5 * 60e3);
  setInterval(cloudAutoTick, 3600e3);
  setTimeout(cloudTunnelStart, 4e3);
  setInterval(notifyTick, 60e3);
  setInterval(trackTick, 5 * 60e3);
  setTimeout(statsTick, Number(process.env.XERP_STATS_DELAY) || 60e3);
  setInterval(statsTick, 3600e3);
  setTimeout(fbTick, 90e3);
  setInterval(fbTick, 3600e3);
});
const shutdown = () => { log('服务端停止'); try { db.close(); } catch (e) {} process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
const portalParent = Number(process.env.XERP_PORTAL_PARENT || 0);
if (portalParent > 0) {
  const parentCheck = setInterval(() => {
    try { process.kill(portalParent, 0); }
    catch (e) { clearInterval(parentCheck); log('网关已退出，账套服务自动停止'); shutdown(); }
  }, 5000);
  parentCheck.unref();
}
