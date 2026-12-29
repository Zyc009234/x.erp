'use strict';
// Machine credentials are deliberately separate from human sessions and internal routes.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

class ApiError extends Error {
  constructor(code, message, status = 422, retryable = false) { super(message); Object.assign(this, { code, status, retryable }); }
}
const reject = (code, message, status, retryable) => { throw new ApiError(code, message, status, retryable); };
const hash = raw => crypto.createHash('sha256').update(raw).digest('hex');
const encode = s => encodeURIComponent(s).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
function canonicalTarget(target) {
  const rawPath = target.split('?')[0];
  if (/%2f|%5c|\\/i.test(rawPath)) reject('INVALID_PATH', '路径无效');
  const segments = rawPath.split('/').map(s => {
    let decoded; try { decoded = decodeURIComponent(s); } catch { reject('INVALID_PATH', '路径编码无效'); }
    if (decoded === '.' || decoded === '..') reject('INVALID_PATH', '路径无效');
    return encode(decoded);
  });
  const query = [...new URL(target, 'http://localhost').searchParams].sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
  return segments.join('/') + (query.length ? '?' + query.map(([k, v]) => encode(k) + '=' + encode(v)).join('&') : '');
}
function signingText(method, target, raw, timestamp, nonce, idempotencyKey, keyId) {
  return [method.toUpperCase(), canonicalTarget(target), hash(raw), timestamp, nonce, idempotencyKey || '', keyId].join('\n');
}
function sign(secret, ...args) { return crypto.createHmac('sha256', secret).update(signingText(...args)).digest('hex'); }
function keyCompany(keyId) {
  const m = /^xoa\.([A-Za-z0-9_-]{1,128})\.([a-f0-9]{32})$/.exec(String(keyId || ''));
  return m ? Buffer.from(m[1], 'base64url').toString('utf8') : null;
}
function transportAllowed(req) {
  const peer = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (peer === '127.0.0.1' || peer === '::1' || req.socket.encrypted) return true;
  const trusted = String(process.env.XERP_OPEN_TRUSTED_PROXY_IPS || '').split(',').map(s => s.trim()).filter(Boolean);
  return trusted.includes(peer) && req.headers['x-forwarded-proto'] === 'https';
}
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, stable(value[k])]));
  return value;
}
const digest = value => hash(JSON.stringify(stable(value)));
const text = (value, name, max = 128) => {
  if (typeof value !== 'string' || !value.trim() || value !== value.trim() || value.length > max) reject('INVALID_FIELD', name + ' 必须是有效字符串');
  return value;
};
const SCOPES = {
  'products.read': ['prod.view'], 'inventory.read': ['inv.view'],
  'customers.read': ['parties'], 'customers.write': ['parties'],
  'sales_orders.read': ['sales'], 'sales_orders.write': ['sales', 'inv.view', 'prod.view'],
  'order_status.read': ['sales'], 'events.order_paid.write': ['sales', 'inv.view', 'prod.view'],
};
const TABLES = ['open_apps', 'open_keys', 'open_nonces', 'open_rate_limits', 'open_calls', 'open_changes', 'open_idempotency', 'open_customers', 'open_events', 'open_orders', 'open_reservations'];

function createOpenApi(deps) {
  const { db, route, tx, get, list, getMeta, effectivePerms, audit, dataDir } = deps;
  const company = process.env.XERP_COMPANY_CODE || 'default';
  let restoring = false;
  db.exec(`
    CREATE TABLE IF NOT EXISTS open_apps(id TEXT PRIMARY KEY,name TEXT NOT NULL,role_id TEXT NOT NULL,policy TEXT NOT NULL,enabled INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS open_keys(id TEXT PRIMARY KEY,app_id TEXT NOT NULL,secret TEXT NOT NULL,scopes TEXT NOT NULL,expires INTEGER NOT NULL,revoked INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS open_nonces(key_id TEXT NOT NULL,nonce TEXT NOT NULL,expires INTEGER NOT NULL,PRIMARY KEY(key_id,nonce));
    CREATE TABLE IF NOT EXISTS open_rate_limits(bucket TEXT PRIMARY KEY,n INTEGER NOT NULL,expires INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS open_calls(id INTEGER PRIMARY KEY,time TEXT NOT NULL,request_id TEXT NOT NULL,app_id TEXT,key_id TEXT,method TEXT,path TEXT,ip TEXT,status INTEGER,code TEXT,duration_ms INTEGER);
    CREATE TABLE IF NOT EXISTS open_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT,col TEXT NOT NULL,entity_id TEXT NOT NULL,deleted INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS idx_open_changes_col ON open_changes(col,seq);
    CREATE TABLE IF NOT EXISTS open_idempotency(app_id TEXT NOT NULL,route TEXT NOT NULL,key TEXT NOT NULL,hash TEXT NOT NULL,response TEXT NOT NULL,status INTEGER NOT NULL,PRIMARY KEY(app_id,route,key));
    CREATE TABLE IF NOT EXISTS open_customers(app_id TEXT NOT NULL,external_id TEXT NOT NULL,customer_id TEXT NOT NULL,PRIMARY KEY(app_id,external_id));
    CREATE TABLE IF NOT EXISTS open_events(id TEXT PRIMARY KEY,app_id TEXT NOT NULL,key_id TEXT NOT NULL,shop_id TEXT NOT NULL,event_id TEXT NOT NULL,hash TEXT NOT NULL,payload TEXT NOT NULL,status TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,next_at INTEGER NOT NULL DEFAULT 0,lease_until INTEGER NOT NULL DEFAULT 0,code TEXT,result TEXT,created_at TEXT NOT NULL,UNIQUE(app_id,shop_id,event_id));
    CREATE TABLE IF NOT EXISTS open_orders(id TEXT PRIMARY KEY,app_id TEXT NOT NULL,shop_id TEXT NOT NULL,external_id TEXT NOT NULL,hash TEXT,ec_order_id TEXT,sale_id TEXT,state TEXT NOT NULL,source_version INTEGER NOT NULL DEFAULT 0,UNIQUE(shop_id,external_id));
    CREATE TABLE IF NOT EXISTS open_reservations(id TEXT PRIMARY KEY,source_type TEXT NOT NULL,source_id TEXT NOT NULL,line_id TEXT NOT NULL,product_id TEXT NOT NULL,warehouse_id TEXT NOT NULL,qty REAL NOT NULL,remaining REAL NOT NULL,status TEXT NOT NULL,UNIQUE(source_type,source_id,line_id));
    CREATE INDEX IF NOT EXISTS idx_open_reserved ON open_reservations(product_id,warehouse_id,status);
  `);
  db.prepare("INSERT OR IGNORE INTO roles(id,name,descr,perms,builtin,sort,created_at) VALUES ('r_open_api','开放接口服务','机器身份专用，无登录密码',?,1,99,?)")
    .run(JSON.stringify(['prod.view', 'inv.view', 'sales', 'parties']), new Date().toISOString());
  if (!db.prepare('SELECT 1 FROM open_changes LIMIT 1').get()) {
    for (const p of list('products')) changed('products', p.id);
  }
  let master;
  function masterKey() {
    if (master) return master;
    const filename = path.join(dataDir, 'open-api-master.key');
    if (!fs.existsSync(filename)) {
      if (db.prepare('SELECT 1 FROM open_keys LIMIT 1').get()) reject('MASTER_KEY_MISSING', '开放 API 主密钥缺失，需恢复密钥文件', 503);
      try { fs.writeFileSync(filename, crypto.randomBytes(32), { flag: 'wx', mode: 0o600 }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    master = fs.readFileSync(filename);
    if (master.length !== 32) reject('MASTER_KEY_INVALID', '开放 API 主密钥格式错误', 503);
    return master;
  }
  function encrypt(secret) {
    const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', masterKey(), iv);
    const bytes = Buffer.concat([cipher.update(secret, 'utf8'), cipher.final()]);
    return [iv, cipher.getAuthTag(), bytes].map(b => b.toString('base64url')).join('.');
  }
  function decrypt(secret) {
    const [iv, tag, bytes] = secret.split('.').map(s => Buffer.from(s, 'base64url'));
    const cipher = crypto.createDecipheriv('aes-256-gcm', masterKey(), iv); cipher.setAuthTag(tag);
    return Buffer.concat([cipher.update(bytes), cipher.final()]).toString('utf8');
  }
  function changed(col, id, deleted = false) {
    if (!restoring && ['products', 'inventory', 'sales', 'customers'].includes(col)) db.prepare('INSERT INTO open_changes(col,entity_id,deleted) VALUES (?,?,?)').run(col, id, +deleted);
  }
  function appById(id) { return db.prepare('SELECT * FROM open_apps WHERE id=?').get(id) || reject('APP_NOT_FOUND', '应用不存在', 404); }
  function policyOf(app) { return JSON.parse(app.policy); }
  function stringList(v, name, allowed) {
    if (!Array.isArray(v) || v.length > 1000 || v.some(s => typeof s !== 'string' || !s || s.length > 128 || (allowed && !allowed.includes(s)))) reject('INVALID_POLICY', name + ' 无效');
    return [...new Set(v)];
  }
  function cleanPolicy(b) {
    const p = { scopes: stringList(b.scopes, 'scopes', Object.keys(SCOPES)), shopIds: stringList(b.shopIds, 'shopIds'), warehouseIds: stringList(b.warehouseIds, 'warehouseIds'), productIds: stringList(b.productIds, 'productIds') };
    for (const id of p.shopIds) if (!db.prepare('SELECT 1 FROM ec_shops WHERE id=?').get(id)) reject('INVALID_POLICY', '店铺不存在');
    for (const id of p.warehouseIds) if (!get('warehouses', id)) reject('INVALID_POLICY', '仓库不存在');
    for (const id of p.productIds) if (id !== '*' && !get('products', id)) reject('INVALID_POLICY', '商品不存在');
    return p;
  }
  const publicApp = app => ({ id: app.id, name: app.name, roleId: app.role_id, enabled: !!app.enabled, ...policyOf(app), company });
  const admin = { admin: true };
  route('GET', '/api/integrations/apps', () => db.prepare('SELECT * FROM open_apps ORDER BY created_at,id').all().map(publicApp), admin);
  route('POST', '/api/integrations/apps', ctx => tx(() => {
    const b = ctx.body, id = crypto.randomUUID(), name = text(b.name, 'name', 80), policy = cleanPolicy(b);
    const roleId = b.roleId || 'r_open_api';
    if (!db.prepare('SELECT 1 FROM roles WHERE id=?').get(roleId)) reject('INVALID_ROLE', '服务角色不存在');
    db.prepare('INSERT INTO open_apps(id,name,role_id,policy,created_at) VALUES (?,?,?,?,?)').run(id, name, roleId, JSON.stringify(policy), new Date().toISOString());
    audit(ctx, '创建 API 应用', id); return publicApp(appById(id));
  }), admin);
  route('PUT', '/api/integrations/apps/:id', ctx => tx(() => {
    const app = appById(ctx.params.id), b = ctx.body, policy = cleanPolicy({ ...policyOf(app), ...b });
    const roleId = b.roleId || app.role_id;
    if (!db.prepare('SELECT 1 FROM roles WHERE id=?').get(roleId)) reject('INVALID_ROLE', '服务角色不存在');
    db.prepare('UPDATE open_apps SET name=?,role_id=?,policy=?,enabled=? WHERE id=?').run(b.name ? text(b.name, 'name', 80) : app.name, roleId, JSON.stringify(policy), b.enabled == null ? app.enabled : +!!b.enabled, app.id);
    audit(ctx, '修改 API 应用', app.id); return publicApp(appById(app.id));
  }), admin);
  route('GET', '/api/integrations/apps/:id/keys', ctx => {
    appById(ctx.params.id);
    return db.prepare('SELECT id,app_id,scopes,expires,revoked,created_at FROM open_keys WHERE app_id=? ORDER BY created_at').all(ctx.params.id).map(k => ({ ...k, scopes: JSON.parse(k.scopes) }));
  }, admin);
  route('POST', '/api/integrations/apps/:id/keys', ctx => tx(() => {
    const app = appById(ctx.params.id), scopes = stringList(ctx.body.scopes ?? policyOf(app).scopes, 'scopes', policyOf(app).scopes);
    if (!app.enabled) reject('APP_DISABLED', '应用已停用', 403);
    const days = ctx.body.days ?? 90;
    if (!Number.isInteger(days) || days < 1 || days > 365) reject('INVALID_EXPIRY', '有效期应为 1–365 天');
    const keyId = 'xoa.' + Buffer.from(company).toString('base64url') + '.' + crypto.randomBytes(16).toString('hex'), secret = crypto.randomBytes(32).toString('base64url');
    const expires = Date.now() + days * 864e5;
    db.prepare('INSERT INTO open_keys(id,app_id,secret,scopes,expires,created_at) VALUES (?,?,?,?,?,?)').run(keyId, app.id, encrypt(secret), JSON.stringify(scopes), expires, new Date().toISOString());
    audit(ctx, '签发 API 密钥', keyId); return { keyId, secret, expires, scopes, company };
  }), admin);
  route('DELETE', '/api/integrations/apps/:id/keys/:keyId', ctx => {
    const r = db.prepare('UPDATE open_keys SET revoked=1 WHERE id=? AND app_id=?').run(ctx.params.keyId, ctx.params.id);
    if (!r.changes) reject('KEY_NOT_FOUND', '密钥不存在', 404);
    audit(ctx, '吊销 API 密钥', ctx.params.keyId); return { ok: true };
  }, admin);
  route('GET', '/api/integrations/logs', ctx => {
    const limit = Math.min(1000, Math.max(1, Number(ctx.query.get('limit')) || 100));
    return db.prepare('SELECT * FROM open_calls WHERE (? IS NULL OR app_id=?) ORDER BY id DESC LIMIT ?').all(ctx.query.get('appId'), ctx.query.get('appId'), limit);
  }, admin);

  function serviceContext(app, key) {
    if (!app.enabled || !key || key.revoked || key.expires <= Date.now() || keyCompany(key.id) !== company) reject('INVALID_CREDENTIAL', '凭证无效或已过期', 401);
    const user = { id: 'open:' + app.id, role: 'user', role_id: app.role_id, name: 'API ' + app.name, username: 'open:' + app.id };
    const policy = policyOf(app), perms = effectivePerms(user), scopes = JSON.parse(key.scopes).filter(s => policy.scopes.includes(s));
    const customerIds = new Set(db.prepare('SELECT customer_id FROM open_customers WHERE app_id=?').all(app.id).map(r => r.customer_id));
    for (const shopId of policy.shopIds) { const shop = db.prepare('SELECT customer_id FROM ec_shops WHERE id=?').get(shopId); if (shop) customerIds.add(shop.customer_id); }
    return { user, perms, openApp: app.id, openCustomerIds: customerIds, app, key, policy, scopes, ip: '' };
  }
  function requireScope(ctx, scope) {
    if (!ctx.scopes.includes(scope) || SCOPES[scope].some(p => !ctx.perms.has(p))) reject('SCOPE_DENIED', '权限或模块未授权', 403);
  }
  function productAllowed(ctx, id) { return ctx.policy.productIds.includes('*') || ctx.policy.productIds.includes(id); }
  function shopFor(ctx, id) {
    if (!ctx.policy.shopIds.includes(id)) reject('SHOP_DENIED', '店铺未授权', 403);
    const s = db.prepare('SELECT * FROM ec_shops WHERE id=? AND enabled=1').get(id) || reject('SHOP_DISABLED', '店铺不可用', 403);
    if (!ctx.policy.warehouseIds.includes(s.warehouse_id)) reject('WAREHOUSE_DENIED', '默认仓库未授权', 403);
    const uws = typeof deps.userWhScope === 'function' ? deps.userWhScope(ctx) : null;
    if (uws && !uws.has(s.warehouse_id)) reject('WAREHOUSE_DENIED', '账号未授权该默认仓库', 403);
    return s;
  }
  function productView(p) { return { id: p.id, sku: p.sku, barcode: p.barcode || '', name: p.name, spec: p.spec || '', unit: p.unit, units: (p.units || []).map(u => ({ name: u.name, rate: u.rate })) }; }
  const providers = new Map();
  function registerReservationProvider(name, provider) {
    if (providers.has(name) || typeof provider.reserved !== 'function') throw new Error('Invalid reservation provider');
    providers.set(name, provider);
  }
  function reserved(productId, wh, owner) {
    let qty = db.prepare("SELECT COALESCE(SUM(remaining),0) n FROM open_reservations WHERE product_id=? AND warehouse_id=? AND status='active' AND NOT(source_type=? AND source_id=?)").get(productId, wh, owner?.type || '', owner?.id || '').n;
    for (const provider of providers.values()) {
      const n = provider.reserved(productId, wh, owner);
      if (!Number.isFinite(n) || n < 0) throw new Error('Invalid reservation quantity');
      qty += n;
    }
    return Math.round(qty * 1e4) / 1e4;
  }
  function stockAvailability(p, wh, owner) {
    const onHand = deps.whQty(p, wh), held = reserved(p.id, wh, owner), safety = p.safety || 0;
    const available = Math.max(0, Math.round((onHand - held - safety) * 1e4) / 1e4);
    return { onHand, reserved: held, safety, available };
  }
  function inventoryView(ctx, p, wh) {
    if (!productAllowed(ctx, p.id) || !ctx.policy.warehouseIds.includes(wh)) reject('INVENTORY_DENIED', '库存范围未授权', 403);
    const uws = typeof deps.userWhScope === 'function' ? deps.userWhScope(ctx) : null;
    if (uws && !uws.has(wh)) reject('INVENTORY_DENIED', '账号未授权该仓库', 403);
    if (!get('warehouses', wh)) reject('WAREHOUSE_NOT_FOUND', '仓库不存在', 404);
    return { productId: p.id, warehouseId: wh, unit: p.unit, ...stockAvailability(p, wh), version: db.prepare("SELECT COALESCE(MAX(seq),0) n FROM open_changes WHERE entity_id=? AND col IN ('products','inventory')").get(p.id).n };
  }
  function readLimit(query) {
    const n = Number(query.get('limit') || 100);
    if (!Number.isSafeInteger(n) || n < 1 || n > 100) reject('INVALID_LIMIT', 'limit 应为 1–100');
    return n;
  }
  function products(ctx, query) {
    const limit = readLimit(query), after = query.get('after'), watermark = db.prepare('SELECT COALESCE(MAX(seq),0) n FROM open_changes').get().n;
    if (after !== null) {
      const n = Number(after); if (!Number.isSafeInteger(n) || n < 0) reject('INVALID_CURSOR', '游标无效');
      const changes = db.prepare("SELECT * FROM open_changes WHERE col='products' AND seq>? ORDER BY seq LIMIT ?").all(n, limit);
      return { items: changes.filter(r => productAllowed(ctx, r.entity_id)).map(r => ({ seq: r.seq, id: r.entity_id, deleted: !!r.deleted || !get('products', r.entity_id), product: r.deleted ? null : (get('products', r.entity_id) ? productView(get('products', r.entity_id)) : null) })), next: changes.at(-1)?.seq ?? n, watermark };
    }
    const ids=ctx.policy.productIds,sku=query.get('sku')||'';
    const all=db.prepare("SELECT data FROM docs WHERE col='products' AND id>? AND (? OR id IN (SELECT value FROM json_each(?))) AND (?='' OR json_extract(data,'$.sku')=?) ORDER BY id LIMIT ?")
      .all(query.get('cursor')||'',ids.includes('*')?1:0,JSON.stringify(ids),sku,sku,limit+1).map(r=>JSON.parse(r.data));
    return { items: all.slice(0, limit).map(productView), next: all.length > limit ? all[limit - 1].id : null, watermark };
  }
  function throttle(bucket, limit) {
    const minute = Math.floor(Date.now() / 60000), id = bucket + ':' + minute;
    const r = db.prepare('INSERT INTO open_rate_limits(bucket,n,expires) VALUES (?,1,?) ON CONFLICT(bucket) DO UPDATE SET n=n+1 RETURNING n').get(id, Date.now() + 120000);
    if (r.n > limit) reject('RATE_LIMITED', '请求过于频繁', 429, true);
  }
  async function rawBody(req) {
    const chunks = []; let size = 0;
    for await (const chunk of req) { size += chunk.length; if (size > 1024 * 1024) reject('BODY_TOO_LARGE', '请求不能超过 1 MiB', 413); chunks.push(chunk); }
    return Buffer.concat(chunks);
  }
  function logCall(req, ctx, requestId, status, code, started) {
    db.prepare('INSERT INTO open_calls(time,request_id,app_id,key_id,method,path,ip,status,code,duration_ms) VALUES (?,?,?,?,?,?,?,?,?,?)').run(new Date().toISOString(), requestId, ctx?.app.id || null, ctx?.key.id || null, req.method, new URL(req.url, 'http://localhost').pathname.slice(0, 300), ctx?.ip || String(req.socket.remoteAddress || ''), status, code, Date.now() - started);
  }
  function send(res, status, requestId, code, message, data, retryable = false) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'X-Request-Id': requestId, ...(status === 429 ? { 'Retry-After': '60' } : {}) });
    res.end(JSON.stringify({ request_id: requestId, code, message, data, ...(retryable ? { retryable: true } : {}) }));
  }
  async function handle(req, res, url, ip) {
    const started = Date.now(), requestId = crypto.randomUUID(); let ctx, status = 200, code = 'OK';
    try {
      if (!transportAllowed(req)) reject('HTTPS_REQUIRED', '开放 API 需要 HTTPS', 403);
      if (!url.pathname.startsWith('/api/open/v1/')) reject('NOT_FOUND', 'API 版本不存在', 404);
      throttle('ip:' + ip, 1200);
      const keyId = req.headers['x-xerp-key-id'], timestamp = req.headers['x-xerp-timestamp'], nonce = req.headers['x-xerp-nonce'], signature = req.headers['x-xerp-signature'];
      if (keyCompany(keyId) !== company || !/^\d{10}$/.test(timestamp || '') || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300 || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce || '') || !/^[a-f0-9]{64}$/.test(signature || '')) reject('INVALID_CREDENTIAL', '凭证无效或已过期', 401);
      const key = db.prepare('SELECT * FROM open_keys WHERE id=?').get(keyId);
      if (!key) reject('INVALID_CREDENTIAL', '凭证无效或已过期', 401);
      ctx = serviceContext(appById(key.app_id), key); ctx.ip = ip;
      const raw = await rawBody(req), idem = req.headers['idempotency-key'] || '';
      const expected = sign(decrypt(key.secret), req.method, req.url, raw, timestamp, nonce, idem, keyId);
      if (!crypto.timingSafeEqual(Buffer.from(expected, 'hex'), Buffer.from(signature, 'hex'))) reject('INVALID_SIGNATURE', '签名校验失败', 401);
      // Reading the body yields to other requests. Re-check revocation and policy
      // before any authenticated read or business transaction begins.
      ctx = serviceContext(appById(key.app_id), db.prepare('SELECT * FROM open_keys WHERE id=?').get(keyId)); ctx.ip = ip;
      if (!db.prepare('INSERT OR IGNORE INTO open_nonces(key_id,nonce,expires) VALUES (?,?,?)').run(keyId, nonce, Date.now() + 610000).changes) reject('REPLAY_DETECTED', '请求已使用，请更新 nonce', 401);
      throttle('app:' + ctx.app.id, 600);
      if (req.method === 'POST' && !/^[A-Za-z0-9._:-]{1,128}$/.test(idem)) reject('IDEMPOTENCY_REQUIRED', 'POST 需要有效 Idempotency-Key');
      let body = {};
      if (raw.length) {
        if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers['content-type'] || ''))) reject('INVALID_CONTENT_TYPE', '需要 application/json', 415);
        try { body = JSON.parse(raw.toString('utf8')); } catch { reject('INVALID_JSON', 'JSON 格式错误'); }
        if (!body || typeof body !== 'object' || Array.isArray(body)) reject('INVALID_JSON', 'JSON 必须是对象');
      }
      const target = url.pathname.slice('/api/open/v1'.length);
      let result;
      if (req.method === 'GET' && (target === '/products' || /^\/products\/[^/]+$/.test(target))) {
        requireScope(ctx, 'products.read');
        if (target === '/products') result = products(ctx, url.searchParams);
        else { const id = decodeURIComponent(target.split('/')[2]); if (!productAllowed(ctx, id)) reject('PRODUCT_DENIED', '商品未授权', 403); const p = get('products', id) || reject('NOT_FOUND', '商品不存在', 404); result = productView(p); }
      } else if ((req.method === 'GET' && target === '/inventory') || (req.method === 'POST' && target === '/inventory/query')) {
        requireScope(ctx, 'inventory.read');
        const wh = req.method === 'GET' ? url.searchParams.get('warehouseId') : body.warehouseId;
        text(wh, 'warehouseId');
        let ids = req.method === 'GET' ? url.searchParams.getAll('productId') : body.productIds;
        if (req.method === 'GET' && !ids.length) ids = list('products').filter(p => productAllowed(ctx, p.id)).slice(0, 100).map(p => p.id);
        if (!Array.isArray(ids) || ids.length > 100 || ids.some(id => typeof id !== 'string')) reject('INVALID_PRODUCTS', '一次最多查询 100 个商品');
        if (!ctx.policy.warehouseIds.includes(wh)) reject('WAREHOUSE_DENIED', '仓库未授权', 403);
        result = { items: ids.map(id => inventoryView(ctx, get('products', id) || reject('NOT_FOUND', '商品不存在', 404), wh)) };
      } else {
        result = businessRequest(ctx, req.method, target, url.searchParams, body, idem);
        status = result.httpStatus; result = result.data;
      }
      send(res, status, requestId, code, '成功', result);
    } catch (e) {
      status = e.status === 400 ? 422 : e.status || 500; code = e.code?.startsWith('ERR_') ? 'INTERNAL_ERROR' : e.code || (status === 500 ? 'INTERNAL_ERROR' : 'BUSINESS_ERROR');
      send(res, status, requestId, code, status === 500 ? '服务器内部错误' : e.message, null, e.retryable || status >= 500);
    } finally {
      try { logCall(req, ctx, requestId, status, code, started); }
      catch { deps.log?.('开放 API 调用日志写入失败', requestId, status, code); }
    }
  }
  function cents(v, name, fallback) {
    if (v === undefined && fallback !== undefined) return fallback;
    if (!Number.isSafeInteger(v) || v < 0 || v > 1e12) reject('INVALID_MONEY', name + ' 必须为非负整数分');
    return v;
  }
  function normalizedOrder(raw) {
    const externalOrderId = text(raw.externalOrderId, 'externalOrderId');
    const currency=require('./currency').sales(getMeta('settings',{}));
    if (raw.currency !== currency) reject('UNSUPPORTED_CURRENCY', '销售订单币种须为 '+currency+'，接口不自动换算金额');
    if ((raw.paymentStatus && raw.paymentStatus !== 'paid') || (raw.fulfillmentStatus && raw.fulfillmentStatus !== 'unshipped') || (raw.afterSaleStatus && raw.afterSaleStatus !== 'none')) reject('UNSUPPORTED_ORDER_STATE', '仅自动接收已付、未发货且无售后的订单', 409);
    const paidAt = text(raw.paidAt, 'paidAt', 40);
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(Z|[+-]\d\d:\d\d)$/.test(paidAt) || !Number.isFinite(Date.parse(paidAt))) reject('INVALID_PAID_AT', 'paidAt 需要带时区 ISO 8601');
    const [year, month, day] = paidAt.slice(0, 10).split('-').map(Number);
    if (month < 1 || month > 12 || day < 1 || day > new Date(Date.UTC(year, month, 0)).getUTCDate() || Number(paidAt.slice(11, 13)) > 23 || Number(paidAt.slice(14, 16)) > 59 || Number(paidAt.slice(17, 19)) > 59) reject('INVALID_PAID_AT', '付款日期或时间不存在');
    if (!Array.isArray(raw.items) || !raw.items.length || raw.items.length > 100) reject('INVALID_ITEMS', '需要 1–100 条完整商品明细');
    const seen = new Set();
    const items = raw.items.map(l => {
      const lineId = text(l.lineId, 'lineId');
      if (seen.has(lineId)) reject('DUPLICATE_LINE', '明细 ID 重复'); seen.add(lineId);
      if (typeof l.qty !== 'number' || !Number.isFinite(l.qty) || l.qty <= 0 || l.qty > 1e8 || Math.abs(l.qty * 1e4 - Math.round(l.qty * 1e4)) > 1e-6) reject('INVALID_QUANTITY', '数量必须为最多四位小数的正数');
      const externalSkuId = l.externalSkuId == null ? '' : text(l.externalSkuId, 'externalSkuId');
      const merchantSku = l.merchantSku == null ? '' : text(l.merchantSku, 'merchantSku');
      if (!externalSkuId && !merchantSku) reject('SKU_REQUIRED', '需要规格 ID 或商家 SKU');
      const price = cents(l.unitPriceCents, 'unitPriceCents'), discount = cents(l.lineDiscountCents, 'lineDiscountCents', 0);
      const gross = lineGrossCents(l.qty, price);
      if (!Number.isSafeInteger(gross) || discount > gross) reject('INVALID_MONEY', '行优惠超出商品金额');
      return { lineId, externalSkuId, merchantSku, qty: l.qty, unit: l.unit == null ? '' : text(l.unit, 'unit', 10), unitPriceCents: price, lineDiscountCents: discount };
    }).sort((a, b) => a.lineId < b.lineId ? -1 : 1);
    const discountCents = cents(raw.discountCents, 'discountCents', 0), shippingFeeCents = cents(raw.shippingFeeCents, 'shippingFeeCents', 0), paidAmountCents = cents(raw.paidAmountCents, 'paidAmountCents');
    const subtotal = items.reduce((s, i) => s + lineGrossCents(i.qty, i.unitPriceCents) - i.lineDiscountCents, 0);
    if (discountCents > subtotal || subtotal - discountCents + shippingFeeCents !== paidAmountCents) reject('AMOUNT_MISMATCH', '实付金额与订单明细不一致');
    const receiver = deps.ecReceiver(raw.receiver);
    text(receiver.name, 'receiver.name', 100); text(receiver.phone, 'receiver.phone', 40); text(receiver.address, 'receiver.address', 200);
    if (raw.orderType && raw.orderType !== 'physical') reject('UNSUPPORTED_ORDER_TYPE', '仅支持普通实物订单');
    return { externalOrderId, currency, paidAt, items, discountCents, shippingFeeCents, paidAmountCents, receiver };
  }
  function lineGrossCents(qty, price) { return Number((BigInt(Math.round(qty * 10000)) * BigInt(price) + 5000n) / 10000n); }
  function resolveLines(ctx, shop, n) {
    return n.items.map(l => {
      const mapping = db.prepare('SELECT * FROM ec_sku_mappings WHERE shop_id=? AND external_sku_key=?').get(shop.id, l.externalSkuId ? 'sku:' + l.externalSkuId : 'code:' + l.merchantSku);
      let p;
      if (mapping) p = get('products', mapping.product_id);
      else if (l.merchantSku) { const matches = list('products').filter(p => p.sku === l.merchantSku); if (matches.length === 1) p = matches[0]; }
      if (!p) reject('SKU_UNMAPPED', '存在未映射的商品规格', 409);
      if (!productAllowed(ctx, p.id)) reject('PRODUCT_DENIED', '商品未授权', 403);
      if (p.batch || p.serial) reject('UNSUPPORTED_PRODUCT', '首版不自动接收批次或序列号商品', 409);
      const unit = mapping?.unit || l.unit || p.unit;
      if (mapping && l.unit && l.unit !== mapping.unit) reject('UNIT_MISMATCH', '来源单位与映射单位不一致', 409);
      const rate = unit === p.unit ? 1 : (p.units || []).find(u => u.name === unit)?.rate;
      if (!rate || (mapping && Math.abs(rate - mapping.rate) > 1e-8)) reject('MAPPING_CHANGED', '商品单位换算已变化，请重新确认映射', 409);
      let qty;
      try { qty = deps.unitQty(p, { qty: l.qty, unit }).qty; } catch { reject('INVALID_QUANTITY', '录入数量不符合商品单位规则（小数商品最多两位小数）'); }
      if (Math.abs(qty - l.qty * rate) > 1e-8) reject('INVALID_QUANTITY', '换算数量不能超过四位小数');
      return { ...l, productId: p.id, unit, rate, baseQty: qty, mappingVersion: mapping?.version || 0 };
    });
  }
  function orderRecord(ctx, id) {
    const o = db.prepare('SELECT * FROM open_orders WHERE (id=? OR sale_id=?) AND app_id=?').get(id, id, ctx.app.id) || reject('NOT_FOUND', '订单不存在', 404);
    shopFor(ctx, o.shop_id); return o;
  }
  function orderView(ctx, record) {
    const sale = record.sale_id && get('sales', record.sale_id);
    if (sale && sale.items.some(i => !productAllowed(ctx, i.productId))) reject('PRODUCT_DENIED', '订单商品已超出授权范围', 403);
    const ec = record.ec_order_id && db.prepare('SELECT normalized_data FROM ec_orders WHERE id=?').get(record.ec_order_id);
    const source = ec ? JSON.parse(ec.normalized_data) : null;
    return { id: record.id, shopId: record.shop_id, externalOrderId: record.external_id, saleId: record.sale_id, saleNo: sale?.no || null,
      processingStatus: record.state, paymentStatus: source ? 'paid' : 'unknown', erpReceivedCents: sale ? Math.round((sale.received || 0) * 100) : 0,
      fulfillmentStatus: sale?.status || 'missing', paidAmountCents: source?.paidAmountCents ?? null,
      discountCents: source?.discountCents ?? null, shippingFeeCents: source?.shippingFeeCents ?? null,
      items: (sale?.items || []).map(i => ({ lineId: i.externalLineId, productId: i.productId, qty: i.qty, unit: get('products', i.productId)?.unit, lineAmountCents: Math.round(i.qty * i.price * 100) - Math.round((i.lineDiscount || 0) * 100), fulfilledQty: i.fulfilledQty || 0, pendingQty: i.pendingQty || 0 })),
      reservations: db.prepare('SELECT product_id AS productId,warehouse_id AS warehouseId,qty,remaining,status FROM open_reservations WHERE source_type=? AND source_id=?').all('sale', record.sale_id || '') };
  }
  function createOrder(ctx, shopId, raw, version = 0) {
    const shop = shopFor(ctx, shopId), n = normalizedOrder(raw), sourceHash = digest(n);
    const existing = db.prepare('SELECT * FROM open_orders WHERE shop_id=? AND external_id=?').get(shop.id, n.externalOrderId);
    if (existing) {
      if (existing.app_id !== ctx.app.id) reject('ORDER_OWNED_BY_OTHER_APP', '订单属于其他接入应用', 409);
      if (existing.state !== 'accepted') reject('ORDER_FROZEN', '订单已关闭或冻结，不能重新接单', 409);
      if (existing.hash !== sourceHash) reject('ORDER_CONFLICT', '同一订单身份的内容不同', 409);
      return { ...orderView(ctx, existing), existing: true };
    }
    const checkoutId = deps.ecCheckout(shop, n.externalOrderId);
    // Preserved sales identities and legacy file imports must never be overwritten.
    if (db.prepare('SELECT 1 FROM ec_orders WHERE platform=? AND external_shop_id=? AND external_order_id=?').get(shop.platform, shop.external_shop_id, n.externalOrderId) || list('sales').some(s => s.checkoutId === checkoutId)) reject('ORDER_ALREADY_IMPORTED', '已有来源订单或销售单，需人工核对关联', 409);
    const lines = resolveLines(ctx, shop, n), totals = new Map();
    for (const l of lines) totals.set(l.productId, deps.round4((totals.get(l.productId) || 0) + l.baseQty));
    for (const [id, qty] of totals) if (inventoryView(ctx, get('products', id), shop.warehouse_id).available + 1e-8 < qty) reject('INSUFFICIENT_STOCK', '可售库存不足', 409);
    const sale = deps.saveOrder({ ...ctx, body: { partyId: shop.customer_id, date: deps.today(), checkoutId, receiver: n.receiver,
      address: [n.receiver.province, n.receiver.city, n.receiver.district, n.receiver.address].filter(Boolean).join(''), shippingFee: n.shippingFeeCents / 100, discount: n.discountCents / 100,
      remark: shop.platform + ' ' + shop.name + ' / ' + n.externalOrderId,
      items: lines.map(l => ({ productId: l.productId, qty: l.qty, unit: l.unit, price: l.unitPriceCents / 100, lineDiscount: l.lineDiscountCents / 100 })) } }, 'sales', null, true);
    const full = get('sales', sale.id);
    if (Math.round(deps.orderTotal(full) * 100) !== n.paidAmountCents) reject('AMOUNT_MISMATCH', 'ERP 单位换算后金额不一致', 409);
    const ecId = crypto.randomUUID(), id = crypto.randomUUID(), now = new Date().toISOString();
    full.wh = shop.warehouse_id; full.ecommerceOrderId = ecId; full.ecommerceSourceHash = sourceHash;
    full.ecommerceSource = { platform: shop.platform, shopId: shop.id, externalShopId: shop.external_shop_id, orderId: n.externalOrderId, paidAt: n.paidAt, appId: ctx.app.id };
    full.items.forEach((i, k) => { i.externalLineId = lines[k].lineId; }); deps.put('sales', full);
    db.prepare('INSERT INTO ec_orders(id,shop_id,platform,external_shop_id,external_order_id,source_updated_at,source_hash,raw_data,normalized_data,status,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(ecId, shop.id, shop.platform, shop.external_shop_id, n.externalOrderId, n.paidAt, sourceHash, JSON.stringify(raw), JSON.stringify(n), 'imported', now);
    db.prepare('INSERT INTO ec_sales_links(id,order_id,split_key,sale_id,line_allocations,created_at) VALUES (?,?,?,?,?,?)')
      .run(crypto.randomUUID(), ecId, 'main', sale.id, JSON.stringify(lines.map((l, k) => ({ externalLineId: l.lineId, saleLine: k, qty: l.qty, baseQty: l.baseQty, mappingVersion: l.mappingVersion }))), now);
    db.prepare('INSERT INTO open_orders(id,app_id,shop_id,external_id,hash,ec_order_id,sale_id,state,source_version) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, ctx.app.id, shop.id, n.externalOrderId, sourceHash, ecId, sale.id, 'accepted', version);
    for (const l of lines) {
      db.prepare('INSERT INTO open_reservations(id,source_type,source_id,line_id,product_id,warehouse_id,qty,remaining,status) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(crypto.randomUUID(), 'sale', sale.id, l.lineId, l.productId, shop.warehouse_id, l.baseQty, l.baseQty, 'active');
      changed('inventory', l.productId);
    }
    audit(ctx, 'API 接收订单', id); return orderView(ctx, orderRecord(ctx, id));
  }
  function withIdempotency(ctx, target, body, key, work) {
    return tx(() => {
      const bodyHash = digest(body), old = db.prepare('SELECT * FROM open_idempotency WHERE app_id=? AND route=? AND key=?').get(ctx.app.id, target, key);
      if (old) { if (old.hash !== bodyHash) reject('IDEMPOTENCY_CONFLICT', '幂等键已用于其他内容', 409); const saved = JSON.parse(old.response); if (saved.saleId || saved.result?.saleId) orderView(ctx, orderRecord(ctx, saved.saleId || saved.result.saleId)); return { httpStatus: old.status, data: saved }; }
      const result = work();
      db.prepare('INSERT INTO open_idempotency(app_id,route,key,hash,response,status) VALUES (?,?,?,?,?,?)').run(ctx.app.id, target, key, bodyHash, JSON.stringify(result.data), result.httpStatus);
      return result;
    });
  }
  function eventView(e, ctx) {
    const result = e.result ? JSON.parse(e.result) : null;
    if (ctx && result?.saleId) orderView(ctx, orderRecord(ctx, result.saleId));
    return { id: e.id, eventId: e.event_id, shopId: e.shop_id, status: e.status, attempts: e.attempts, code: e.code, result };
  }
  function acceptEvent(ctx, body) {
    const shop = shopFor(ctx, text(body.shopId, 'shopId'));
    if (shop.platform !== 'crmeb') reject('PLATFORM_MISMATCH', 'CRMEB 事件需要 CRMEB 店铺');
    const eventId = text(body.eventId, 'eventId'), type = body.type;
    if (!['order.paid', 'order.closed', 'order.refund'].includes(type)) reject('UNSUPPORTED_EVENT', '事件类型不支持');
    if (!body.order || typeof body.order !== 'object' || Array.isArray(body.order)) reject('INVALID_ORDER', '缺少订单快照');
    text(body.order.externalOrderId, 'externalOrderId');
    if (!Number.isSafeInteger(body.sourceVersion) || body.sourceVersion < 1) reject('INVALID_VERSION', 'sourceVersion 需要正整数');
    const old = db.prepare('SELECT * FROM open_events WHERE app_id=? AND shop_id=? AND event_id=?').get(ctx.app.id, shop.id, eventId), bodyHash = digest(body);
    if (old) { if (old.hash !== bodyHash) reject('EVENT_CONFLICT', '相同事件 ID 的内容不一致', 409); return eventView(old, ctx); }
    const id = crypto.randomUUID();
    db.prepare('INSERT INTO open_events(id,app_id,key_id,shop_id,event_id,hash,payload,status,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
      .run(id, ctx.app.id, ctx.key.id, shop.id, eventId, bodyHash, JSON.stringify(body), 'queued', new Date().toISOString());
    audit(ctx, 'API 接收事件', id); return eventView(db.prepare('SELECT * FROM open_events WHERE id=?').get(id));
  }
  const customerView = c => ({ id: c.id, name: c.name, contact: c.contact || '', phone: c.phone || '', address: c.address || '' });
  function businessRequest(ctx, method, target, query, body, idem) {
    if (method === 'GET' && target === '/customers') {
      requireScope(ctx, 'customers.read');
      const externalId = query.get('externalId');
      let ids = [...ctx.openCustomerIds];
      if (externalId) ids = db.prepare('SELECT customer_id FROM open_customers WHERE app_id=? AND external_id=?').all(ctx.app.id, externalId).map(r => r.customer_id);
      const limit = readLimit(query), cursor = query.get('cursor') || '';
      const rows = ids.sort().filter(id => id > cursor).map(id => get('customers', id)).filter(Boolean);
      return { httpStatus: 200, data: { items: rows.slice(0, limit).map(customerView), next: rows.length > limit ? rows[limit - 1].id : null } };
    }
    if (method === 'POST' && target === '/customers') {
      requireScope(ctx, 'customers.write');
      return withIdempotency(ctx, target, body, idem, () => {
        const externalId = text(body.externalId, 'externalId'), name = text(body.name, 'name', 200);
        const existing = db.prepare('SELECT customer_id FROM open_customers WHERE app_id=? AND external_id=?').get(ctx.app.id, externalId);
        if (existing) return { httpStatus: 200, data: customerView(get('customers', existing.customer_id) || reject('CUSTOMER_MISSING', '关联客户已删除', 409)) };
        const fields = { name };
        for (const k of ['contact', 'phone', 'address']) if (body[k] !== undefined) fields[k] = text(body[k], k, k === 'phone' ? 40 : 200);
        const c = deps.saveEntity({ ...ctx, body: fields }, 'customers', null, true);
        db.prepare('INSERT INTO open_customers(app_id,external_id,customer_id) VALUES (?,?,?)').run(ctx.app.id, externalId, c.id);
        return { httpStatus: 201, data: customerView(c) };
      });
    }
    if (method === 'POST' && target === '/sales-orders') {
      requireScope(ctx, 'sales_orders.write');
      shopFor(ctx, text(body.shopId, 'shopId')); normalizedOrder(body);
      return withIdempotency(ctx, target, body, idem, () => { const order = createOrder(ctx, body.shopId, body); return { httpStatus: order.existing ? 200 : 201, data: order }; });
    }
    if (method === 'POST' && target === '/integrations/crmeb/events') {
      requireScope(ctx, 'events.order_paid.write'); shopFor(ctx, text(body.shopId, 'shopId'));
      return withIdempotency(ctx, target, body, idem, () => ({ httpStatus: 202, data: acceptEvent(ctx, body) }));
    }
    const eventMatch = /^\/events\/([^/]+)$/.exec(target);
    if (method === 'GET' && eventMatch) {
      requireScope(ctx, 'order_status.read');
      const e = db.prepare('SELECT * FROM open_events WHERE id=? AND app_id=?').get(decodeURIComponent(eventMatch[1]), ctx.app.id) || reject('NOT_FOUND', '事件不存在', 404);
      shopFor(ctx, e.shop_id); return { httpStatus: 200, data: eventView(e, ctx) };
    }
    if (method === 'GET' && target === '/sales-orders') {
      requireScope(ctx, 'sales_orders.read'); const limit = readLimit(query), cursor = query.get('cursor') || '';
      if (query.has('shopId')) shopFor(ctx, query.get('shopId'));
      const predicates=['app_id=?','id>?','shop_id IN (SELECT value FROM json_each(?))'],args=[ctx.app.id,cursor,JSON.stringify(ctx.policy.shopIds)];
      for(const [name,column] of [['shopId','shop_id'],['externalOrderId','external_id'],['status','state']])if(query.get(name)){predicates.push(column+'=?');args.push(query.get(name));}
      const rows=db.prepare('SELECT * FROM open_orders WHERE '+predicates.join(' AND ')+' ORDER BY id LIMIT ?').all(...args,limit+1);
      return { httpStatus: 200, data: { items: rows.slice(0, limit).map(o => orderView(ctx, o)), next: rows.length > limit ? rows[limit - 1].id : null } };
    }
    const orderMatch = /^\/sales-orders\/([^/]+)(\/status)?$/.exec(target);
    if(method==='GET'&&orderMatch){
      requireScope(ctx,orderMatch[2]?'order_status.read':'sales_orders.read');
      const data=orderView(ctx,orderRecord(ctx,decodeURIComponent(orderMatch[1])));
      if(orderMatch[2]){
        delete data.paidAmountCents;delete data.discountCents;delete data.shippingFeeCents;
        for(const line of data.items)delete line.lineAmountCents;
      }
      return {httpStatus:200,data};
    }
    reject('NOT_FOUND', '接口不存在', 404);
  }
  function guardStock(ctx, p, wh, qty) {
    const owner = ctx.reservationOwner;
    if (owner?.type === 'sale') guardFulfillment(get('sales', owner.id), wh);
    const held = reserved(p.id, wh, owner);
    if (held > 0 && deps.whQty(p, wh) - held + 1e-8 < qty) reject('STOCK_RESERVED', '库存已被其他业务预占', 409);
  }
  function fulfillmentPolicy(sale) {
    const order = sale && db.prepare('SELECT state FROM open_orders WHERE sale_id=?').get(sale.id);
    return order ? { external: true, warehouseId: sale.wh, overTolerancePct: 0, frozen: order.state !== 'accepted' } : null;
  }
  function guardFulfillment(sale, wh) {
    const policy = fulfillmentPolicy(sale);
    if (!policy) return;
    if (policy.frozen) reject('ORDER_FROZEN', '来源订单已冻结，需人工核对', 409);
    if (policy.warehouseId !== wh) reject('RESERVATION_WAREHOUSE', '电商订单必须在预占仓库出库', 409);
    // allowOver is a client preference, not evidence of an over-delivery. Source quantities are checked by the server.
  }
  function consumeReservation(ctx, p, wh, qty) {
    const owner = ctx.reservationOwner; if (!owner) return;
    let left = qty;
    for (const row of db.prepare("SELECT * FROM open_reservations WHERE source_type=? AND source_id=? AND product_id=? AND warehouse_id=? AND status='active' ORDER BY line_id").all(owner.type, owner.id, p.id, wh)) {
      const take = Math.min(left, row.remaining), remaining = deps.round4(row.remaining - take);
      db.prepare('UPDATE open_reservations SET remaining=?,status=? WHERE id=?').run(remaining, remaining > 0 ? 'active' : 'consumed', row.id); left -= take;
    }
    changed('inventory', p.id);
  }
  function saleChanged(sale) {
    if (restoring || !sale?.id) return;
    const order = db.prepare('SELECT * FROM open_orders WHERE sale_id=?').get(sale.id); if (!order) return;
    const old = get('sales', sale.id);
    const identity = o => ({ customerId: o.customerId, discount: o.discount || 0, shippingFee: o.shippingFee || 0,
      items: (o.items || []).map(i => [i.productId, i.externalLineId, i.qty, i.price, i.lineDiscount || 0]) });
    if (old && sale.items && digest(identity(old)) !== digest(identity(sale))) reject('EXTERNAL_ORDER_IMMUTABLE', '电商来源商品与金额不能直接修改，请走异常处理', 409);
    const rows = db.prepare("SELECT * FROM open_reservations WHERE source_type='sale' AND source_id=?").all(sale.id);
    const adjustments = rows.map(row => {
      const line = sale.items?.find(i => i.externalLineId === row.line_id);
      const remaining = sale.status === '已作废' || order.state !== 'accepted' || sale.earlyClosed ? 0 : deps.round4(Math.max(0, (line?.qty || 0) - (line?.fulfilledQty || 0)));
      return { row, remaining };
    });
    const deltas = new Map();
    for (const { row, remaining } of adjustments) {
      const key = JSON.stringify([row.product_id, row.warehouse_id]);
      deltas.set(key, deps.round4((deltas.get(key) || 0) + remaining - (row.status === 'active' ? row.remaining : 0)));
    }
    for (const [key, delta] of deltas) {
      if (delta <= 0) continue;
      const [productId, wh] = JSON.parse(key);
      if (stockAvailability(get('products', productId), wh).available + 1e-8 < delta)
        reject('RESERVATION_CONFLICT', '恢复预占失败，库存不足', 409);
    }
    for (const { row, remaining } of adjustments) {
      db.prepare('UPDATE open_reservations SET remaining=?,status=? WHERE id=?').run(remaining, remaining > 0 ? 'active' : sale.status === '已作废' || order.state !== 'accepted' ? 'released' : 'consumed', row.id);
      changed('inventory', row.product_id);
    }
    if (sale.status === '已作废') db.prepare("UPDATE open_orders SET state='cancelled' WHERE id=?").run(order.id);
  }
  function closeOrder(ctx, event) {
    const shop = shopFor(ctx, event.shopId), externalId = text(event.order.externalOrderId, 'externalOrderId');
    let order = db.prepare('SELECT * FROM open_orders WHERE shop_id=? AND external_id=?').get(shop.id, externalId);
    if (order && order.app_id !== ctx.app.id) reject('ORDER_OWNED_BY_OTHER_APP', '订单属于其他应用', 409);
    if (!order) {
      const id = crypto.randomUUID(); db.prepare("INSERT INTO open_orders(id,app_id,shop_id,external_id,state,source_version) VALUES (?,?,?,?,'frozen',?)").run(id, ctx.app.id, shop.id, externalId, event.sourceVersion);
      order = db.prepare('SELECT * FROM open_orders WHERE id=?').get(id);
    } else db.prepare("UPDATE open_orders SET state='frozen',source_version=MAX(source_version,?) WHERE id=?").run(event.sourceVersion, order.id);
    for (const r of db.prepare("SELECT * FROM open_reservations WHERE source_type='sale' AND source_id=?").all(order.sale_id || '')) { db.prepare("UPDATE open_reservations SET remaining=0,status='released' WHERE id=?").run(r.id); changed('inventory', r.product_id); }
    audit(ctx, '冻结电商订单', order.id); return { ...orderView(ctx, { ...order, state: 'frozen' }), manualReview: true };
  }
  function processEvents() {
    for (let i = 0; i < 50; i++) {
      const event = tx(() => {
        const row = db.prepare("SELECT * FROM open_events WHERE ((status IN ('queued','retry') AND next_at<=?) OR (status='processing' AND lease_until<?)) ORDER BY created_at,id LIMIT 1").get(Date.now(), Date.now());
        if (!row) return null;
        db.prepare("UPDATE open_events SET status='processing',lease_until=?,attempts=attempts+1 WHERE id=?").run(Date.now() + 5000, row.id); return row;
      });
      if (!event) break;
      try {
        tx(() => {
          const key = db.prepare('SELECT * FROM open_keys WHERE id=?').get(event.key_id), ctx = serviceContext(appById(event.app_id), key);
          requireScope(ctx, 'events.order_paid.write');
          const body = JSON.parse(event.payload);
          const result = body.type === 'order.paid' ? createOrder(ctx, event.shop_id, body.order, body.sourceVersion) : closeOrder(ctx, body);
          db.prepare("UPDATE open_events SET status='succeeded',lease_until=0,code=NULL,result=? WHERE id=?").run(JSON.stringify(result), event.id);
        });
      } catch (e) {
        const permission = [401, 403].includes(e.status), temporary = !e.status || e.status >= 500;
        const status = permission ? 'paused' : temporary && event.attempts < 7 ? 'retry' : 'blocked';
        db.prepare('UPDATE open_events SET status=?,lease_until=0,code=?,next_at=? WHERE id=?').run(status, e.code?.startsWith('ERR_') ? 'INTERNAL_ERROR' : e.code || 'BUSINESS_ERROR', Date.now() + Math.min(60000, 1000 * 2 ** event.attempts), event.id);
      }
    }
  }
  route('GET', '/api/integrations/events', () => db.prepare('SELECT * FROM open_events ORDER BY created_at DESC LIMIT 200').all().map(e => eventView(e)), admin);
  route('POST', '/api/integrations/events/:id/replay', ctx => tx(() => {
    const event = db.prepare('SELECT * FROM open_events WHERE id=?').get(ctx.params.id) || reject('NOT_FOUND', '事件不存在', 404);
    if (!['blocked', 'paused', 'retry'].includes(event.status)) reject('EVENT_NOT_REPLAYABLE', '事件当前不可重放', 409);
    const key = ctx.body.keyId ? db.prepare('SELECT * FROM open_keys WHERE id=? AND app_id=?').get(ctx.body.keyId, event.app_id) : db.prepare('SELECT * FROM open_keys WHERE app_id=? AND revoked=0 AND expires>? ORDER BY created_at DESC LIMIT 1').get(event.app_id, Date.now());
    const service = serviceContext(appById(event.app_id), key); requireScope(service, 'events.order_paid.write'); shopFor(service, event.shop_id);
    db.prepare("UPDATE open_events SET key_id=?,status='queued',attempts=0,next_at=0,lease_until=0,code=NULL WHERE id=?").run(key.id, event.id);
    audit(ctx, '重放 API 事件', event.id); return { id: event.id, status: 'queued' };
  }), admin);
  let lastCleanup = 0;
  function tick() {
    processEvents();
    if (Date.now() - lastCleanup < 60000) return;
    lastCleanup = Date.now();
    db.prepare('DELETE FROM open_nonces WHERE expires<?').run(Date.now());
    db.prepare('DELETE FROM open_rate_limits WHERE expires<?').run(Date.now());
    db.prepare("DELETE FROM open_calls WHERE time<?").run(new Date(Date.now() - 90 * 864e5).toISOString());
  }
  function backup() { return Object.fromEntries(TABLES.filter(t => !['open_nonces', 'open_rate_limits', 'open_calls'].includes(t)).map(t => [t, db.prepare(`SELECT * FROM ${t}`).all()])); }
  function restore(data) {
    restoring = true;
    try {
      for (const table of [...TABLES].reverse()) db.exec(`DELETE FROM ${table}`);
      for (const table of TABLES) {
        const rows = data?.[table] || [];
        if (!Array.isArray(rows)) reject('INVALID_BACKUP', 'API 备份格式错误');
        const cols = db.prepare(`PRAGMA table_info(${table})`).all().map(c => c.name);
        const ins = db.prepare(`INSERT INTO ${table}(${cols.join(',')}) VALUES(${cols.map(() => '?').join(',')})`);
        for (const row of rows) ins.run(...cols.map(k => row[k] ?? null));
      }
      const invalid = () => reject('INVALID_BACKUP', 'API 备份关联或预占数量无效');
      for (const key of db.prepare('SELECT * FROM open_keys').all()) {
        if (!db.prepare('SELECT 1 FROM open_apps WHERE id=?').get(key.app_id) || !Number.isSafeInteger(key.expires)) invalid();
      }
      for (const event of db.prepare('SELECT * FROM open_events').all()) {
        if (!db.prepare('SELECT 1 FROM open_apps WHERE id=?').get(event.app_id) || !db.prepare('SELECT 1 FROM ec_shops WHERE id=?').get(event.shop_id) || !['queued','processing','retry','blocked','paused','succeeded'].includes(event.status)) invalid();
      }
      for (const order of db.prepare('SELECT * FROM open_orders').all()) {
        if (!db.prepare('SELECT 1 FROM open_apps WHERE id=?').get(order.app_id) || !db.prepare('SELECT 1 FROM ec_shops WHERE id=?').get(order.shop_id) || (order.ec_order_id && !db.prepare('SELECT 1 FROM ec_orders WHERE id=?').get(order.ec_order_id))) invalid();
      }
      for (const r of db.prepare('SELECT * FROM open_reservations').all()) {
        if (!Number.isFinite(r.qty) || r.qty <= 0 || !Number.isFinite(r.remaining) || r.remaining < 0 || r.remaining > r.qty || !['active','consumed','released'].includes(r.status) || !get('products', r.product_id) || !get('warehouses', r.warehouse_id) || (r.source_type === 'sale' && !db.prepare('SELECT 1 FROM open_orders WHERE sale_id=?').get(r.source_id))) invalid();
      }
      // Restored credentials and queued work require explicit administrator review.
      db.exec('UPDATE open_apps SET enabled=0; UPDATE open_keys SET revoked=1');
    } finally { restoring = false; }
    for (const p of list('products')) changed('products', p.id);
  }
  return { beginRestore: () => { restoring = true; }, endRestore: () => { restoring = false; }, handle, changed, guardStock, fulfillmentPolicy, guardFulfillment, consumeReservation, saleChanged, reserved, stockAvailability, registerReservationProvider, backup, restore, tick, tables: TABLES };
}
module.exports = { createOpenApi, canonicalTarget, signingText, sign, keyCompany, transportAllowed, digest, ApiError };
