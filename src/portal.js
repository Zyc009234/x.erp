// x.erp 多账套网关：全局账号 + 账套（每家公司一个独立实例/数据库）+ 登录后切换
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const crypto = require('node:crypto');
const { spawn, spawnSync } = require('node:child_process');
const { keyCompany, transportAllowed } = require('./open-api');
const { parseMinPwdLen, parseSessionDays, parseCorsConfig, applySecurityHeaders } = require('./security-config');
const { validatePathWithinRoot, validatePortalLedgers } = require('./ledger-paths');
const { DatabaseSync } = require('node:sqlite');

const argv = process.argv.slice(2);
const arg = (n, d) => { const i = argv.indexOf('--' + n); return i >= 0 && argv[i + 1] ? argv[i + 1] : d; };
const DATA_DIR = path.resolve(arg('data', process.env.ERP_DATA || path.join(process.env.ProgramData || os.homedir(), 'XERP')));
const PORT = +arg('port', process.env.ERP_PORTAL_PORT || 8686);
const BASE_PORT = Math.max(1, +arg('base-port', process.env.ERP_BASE_PORT || 9001));
const EXPLICIT_HOST = String(arg('host', process.env.ERP_HOST || '') || '').trim();
const SERVER = path.resolve(__dirname, 'server.js');
const MIN_PWD_LEN = parseMinPwdLen();
const SESSION_DAYS = parseSessionDays(process.env, 7);
const CORS_CFG = parseCorsConfig();
fs.mkdirSync(DATA_DIR, { recursive: true });
const log = (...m) => console.log(new Date().toLocaleString('zh-CN', { hour12: false }), ...m);

const reg = new DatabaseSync(path.join(DATA_DIR, 'registry.db'));
reg.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA busy_timeout = 5000;
  CREATE TABLE IF NOT EXISTS companies (id TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, name TEXT NOT NULL, dir TEXT NOT NULL, port INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1, is_demo INTEGER NOT NULL DEFAULT 0, created TEXT);
  CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, name TEXT, salt TEXT, hash TEXT, admin INTEGER NOT NULL DEFAULT 0, created TEXT);
  CREATE TABLE IF NOT EXISTS members (user_id TEXT NOT NULL, company_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user', PRIMARY KEY (user_id, company_id));
  CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL, company_id TEXT NOT NULL, company_token TEXT NOT NULL, expires INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS open_api_gateway_calls(id INTEGER PRIMARY KEY,time TEXT,request_id TEXT,path TEXT,ip TEXT,code TEXT);
  CREATE TABLE IF NOT EXISTS portal_meta (key TEXT PRIMARY KEY, value TEXT);
`);
try {
  const coCols = reg.prepare('PRAGMA table_info(companies)').all().map(r => r.name);
  if (!coCols.includes('is_demo')) {
    reg.exec('ALTER TABLE companies ADD COLUMN is_demo INTEGER NOT NULL DEFAULT 0');
  }
} catch (e) {}
const getPortalMeta = (key, def = null) => {
  const row = reg.prepare('SELECT value FROM portal_meta WHERE key = ?').get(key);
  return row ? row.value : def;
};
const setPortalMeta = (key, val) => reg.prepare('INSERT OR REPLACE INTO portal_meta (key, value) VALUES (?, ?)').run(key, String(val));
const DEPLOYMENT_ID_FILE = path.join(DATA_DIR, '.deployment-id');
const DEPLOYMENT_META_FILE = path.join(DATA_DIR, '.deployment-meta.json');
const DEPLOYMENT_MIGRATION_STATE_FILE = path.join(DATA_DIR, '.deployment-migration-state.json');
const RECOVERY_STATE_FILE = path.join(DATA_DIR, '.admin-recovery-state.json');
let PORTAL_DEPLOYMENT_UNCERTAIN = false;
let PORTAL_DEPLOYMENT_UNCERTAIN_REASON = '';
function portalHostFp() {
  let realDir = DATA_DIR;
  try { realDir = fs.realpathSync(DATA_DIR); } catch {}
  return crypto.createHash('sha256').update(`${os.hostname()}|${realDir}`).digest('hex');
}
function isPathInsidePortalRoot(targetDir, rootDir = DATA_DIR) {
  return validatePathWithinRoot(targetDir, rootDir).ok;
}
function writePortalDeploymentMeta(id) {
  try {
    fs.writeFileSync(DEPLOYMENT_META_FILE, JSON.stringify({ deploymentId: id, hostFp: portalHostFp(), updatedAt: new Date().toISOString() }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch {}
}
function readPortalMigrationState() {
  try {
    if (!fs.existsSync(DEPLOYMENT_MIGRATION_STATE_FILE)) return null;
    return JSON.parse(fs.readFileSync(DEPLOYMENT_MIGRATION_STATE_FILE, 'utf8'));
  } catch {
    return { phase: 'corrupt_state', error: '迁移状态文件无法解析' };
  }
}
function writePortalMigrationState(obj) {
  const tmp = DEPLOYMENT_MIGRATION_STATE_FILE + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, DEPLOYMENT_MIGRATION_STATE_FILE);
}
function removePortalMigrationStateStrict() {
  if (!fs.existsSync(DEPLOYMENT_MIGRATION_STATE_FILE)) return { ok: true, error: '' };
  try {
    fs.unlinkSync(DEPLOYMENT_MIGRATION_STATE_FILE);
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
  if (fs.existsSync(DEPLOYMENT_MIGRATION_STATE_FILE)) {
    return { ok: false, error: '迁移状态文件删除后仍存在' };
  }
  return { ok: true, error: '' };
}
function getPortalDeploymentId() {
  PORTAL_DEPLOYMENT_UNCERTAIN = false;
  PORTAL_DEPLOYMENT_UNCERTAIN_REASON = '';
  if (fs.existsSync(DEPLOYMENT_MIGRATION_STATE_FILE)) {
    PORTAL_DEPLOYMENT_UNCERTAIN = true;
    PORTAL_DEPLOYMENT_UNCERTAIN_REASON = '检测到未完成的部署身份迁移事务';
  }
  const curFp = portalHostFp();
  let meta = null;
  let metaCorrupt = false;
  try {
    if (fs.existsSync(DEPLOYMENT_META_FILE)) meta = JSON.parse(fs.readFileSync(DEPLOYMENT_META_FILE, 'utf8'));
  } catch {
    metaCorrupt = true;
  }
  let fromFile = '';
  try {
    if (fs.existsSync(DEPLOYMENT_ID_FILE)) {
      const raw = fs.readFileSync(DEPLOYMENT_ID_FILE, 'utf8').trim();
      if (/^[A-Za-z0-9_-]{8,64}$/.test(raw)) fromFile = raw;
      else if (raw) { PORTAL_DEPLOYMENT_UNCERTAIN = true; PORTAL_DEPLOYMENT_UNCERTAIN_REASON = '部署身份文件内容格式非法'; }
    }
  } catch {}
  const metaDbId = getPortalMeta('deploymentId', '');
  if (metaCorrupt) {
    PORTAL_DEPLOYMENT_UNCERTAIN = true;
    PORTAL_DEPLOYMENT_UNCERTAIN_REASON = '部署元数据文件损坏';
  } else if (meta && fromFile && meta.deploymentId && meta.deploymentId !== fromFile) {
    PORTAL_DEPLOYMENT_UNCERTAIN = true;
    PORTAL_DEPLOYMENT_UNCERTAIN_REASON = '部署身份文件与元数据不一致';
  } else if (metaDbId && fromFile && metaDbId !== fromFile) {
    PORTAL_DEPLOYMENT_UNCERTAIN = true;
    PORTAL_DEPLOYMENT_UNCERTAIN_REASON = '部署身份文件与门户数据库登记不一致';
  }
  const storedFp = meta?.hostFp || getPortalMeta('deploymentHostFp', '');
  if (meta && (!meta.hostFp || !meta.deploymentId)) {
    PORTAL_DEPLOYMENT_UNCERTAIN = true;
    PORTAL_DEPLOYMENT_UNCERTAIN_REASON = '部署元数据不完整，部署身份待管理员确认';
  }
  if (fromFile && !meta && !storedFp && process.env.XERP_CONFIRM_DEPLOYMENT_MIGRATION !== '1') {
    PORTAL_DEPLOYMENT_UNCERTAIN = true;
    PORTAL_DEPLOYMENT_UNCERTAIN_REASON = '缺少部署主机指纹元数据，部署身份待管理员确认';
  }
  if (fromFile && storedFp && storedFp !== curFp) {
    if (process.env.XERP_CONFIRM_DEPLOYMENT_MIGRATION === '1') {
      setPortalMeta('deploymentId', fromFile);
      setPortalMeta('deploymentHostFp', curFp);
      writePortalDeploymentMeta(fromFile);
      return fromFile;
    }
    const reid = 'dep_' + crypto.randomBytes(12).toString('hex');
    try { fs.writeFileSync(DEPLOYMENT_ID_FILE, reid + '\n', { encoding: 'utf8', mode: 0o600 }); } catch {}
    setPortalMeta('deploymentId', reid);
    setPortalMeta('deploymentHostFp', curFp);
    writePortalDeploymentMeta(reid);
    log('检测到部署目录位置/主机变化，已自动重新生成部署实例 ID（未显式确认迁移）');
    return reid;
  }
  if (fromFile) {
    if (PORTAL_DEPLOYMENT_UNCERTAIN) return fromFile;
    if (metaDbId !== fromFile) setPortalMeta('deploymentId', fromFile);
    if (getPortalMeta('deploymentHostFp', '') !== curFp) setPortalMeta('deploymentHostFp', curFp);
    if (!meta || meta.deploymentId !== fromFile || meta.hostFp !== curFp) writePortalDeploymentMeta(fromFile);
    return fromFile;
  }
  if (PORTAL_DEPLOYMENT_UNCERTAIN) return metaDbId || '';
  let id = metaDbId;
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(id) || (storedFp && storedFp !== curFp && process.env.XERP_CONFIRM_DEPLOYMENT_MIGRATION !== '1')) {
    id = 'dep_' + crypto.randomBytes(12).toString('hex');
  }
  try { fs.writeFileSync(DEPLOYMENT_ID_FILE, id + '\n', { encoding: 'utf8', mode: 0o600 }); } catch {}
  try { setPortalMeta('deploymentId', id); setPortalMeta('deploymentHostFp', curFp); } catch {}
  writePortalDeploymentMeta(id);
  return id;
}
let PORTAL_DEPLOYMENT_ID = getPortalDeploymentId();
function probeChildPing(port, timeout = 3000) {
  return new Promise(resolve => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/ping', timeout }, res => {
      let raw = '';
      res.on('data', d => { raw += d; });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve({ ok: false, reason: `HTTP ${res.statusCode}` });
        try {
          const j = JSON.parse(raw);
          resolve({ ok: true, data: j });
        } catch (e) {
          resolve({ ok: false, reason: 'JSON parse failed' });
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, reason: 'ping timeout' }); });
    req.on('error', e => resolve({ ok: false, reason: e.message }));
  });
}
async function setPortalDeploymentIdAndRestart(nextId) {
  if (!/^[A-Za-z0-9_-]{8,64}$/.test(String(nextId || ''))) {
    const err = new Error('部署身份格式不正确'); err.status = 400; throw err;
  }
  const clean = String(nextId).trim();
  const enabled = reg.prepare('SELECT * FROM companies WHERE enabled = 1').all();
  // I6/W2: 迁移前强制验证全部启用账套路径合法、无重复、数据库存在
  const ledgerCheck = validatePortalLedgers(enabled, DATA_DIR, { requireExistingForEnabled: true });
  if (!ledgerCheck.ok) {
    const err = new Error('存在异常或缺失的启用账套，已拒绝迁移部署身份：' + ledgerCheck.violations.map(v => v.reason).join('；'));
    err.status = 409;
    err.violations = ledgerCheck.violations;
    throw err;
  }
  const prevId = PORTAL_DEPLOYMENT_ID;
  const prevFp = getPortalMeta('deploymentHostFp', portalHostFp());
  const curFp = portalHostFp();
  const writeIdentityFiles = (id, fp) => {
    fs.writeFileSync(DEPLOYMENT_ID_FILE, id + '\n', { encoding: 'utf8', mode: 0o600 });
    setPortalMeta('deploymentId', id);
    setPortalMeta('deploymentHostFp', fp);
    fs.writeFileSync(DEPLOYMENT_META_FILE, JSON.stringify({ deploymentId: id, hostFp: fp, updatedAt: new Date().toISOString() }, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    PORTAL_DEPLOYMENT_ID = id;
  };
  writePortalMigrationState({
    phase: 'migrating',
    prevDeploymentId: prevId,
    prevHostFp: prevFp,
    targetDeploymentId: clean,
    targetHostFp: curFp,
    companies: enabled.map(c => c.code),
    startedAt: new Date().toISOString(),
  });
  const savedUncertain = PORTAL_DEPLOYMENT_UNCERTAIN;
  const savedUncertainReason = PORTAL_DEPLOYMENT_UNCERTAIN_REASON;
  const verifiedCompanies = [];
  let failedCompany = '';
  let failReason = '';
  try {
    PORTAL_DEPLOYMENT_UNCERTAIN = false;
    PORTAL_DEPLOYMENT_UNCERTAIN_REASON = '';
    writeIdentityFiles(clean, curFp);
    for (const c of enabled) {
      await stopCompany(c);
      startCompany(c);
      const ready = await waitCompany(c.port);
      if (!ready) { failedCompany = c.code; failReason = `账套 [${c.code}] 重启后未就绪`; throw new Error(failReason); }
      const ping = await probeChildPing(c.port);
      if (!ping.ok || ping.data?.deploymentId !== clean || ping.data?.deploymentIdentityCertain === false) {
        failedCompany = c.code;
        failReason = `账套 [${c.code}] 部署身份校验失败 (${ping.ok ? `actual=${ping.data?.deploymentId}, certain=${ping.data?.deploymentIdentityCertain}` : ping.reason})`;
        throw new Error(failReason);
      }
      verifiedCompanies.push(c.code);
    }
    const rmState = removePortalMigrationStateStrict();
    if (!rmState.ok) {
      try {
        writePortalMigrationState({
          phase: 'cleanup_failed',
          prevDeploymentId: prevId,
          targetDeploymentId: clean,
          verifiedCompanies,
          error: rmState.error,
          at: new Date().toISOString(),
        });
      } catch {}
      PORTAL_DEPLOYMENT_UNCERTAIN = true;
      PORTAL_DEPLOYMENT_UNCERTAIN_REASON = '部署身份迁移状态文件清理未确认';
      setupBlocked = true;
      setupBlockedReason = '部署身份迁移状态文件（.deployment-migration-state.json）清理未确认，已阻断服务以保护多账套一致性';
      const outErr = new Error(setupBlockedReason + (rmState.error ? `：${rmState.error}` : ''));
      outErr.status = 500;
      outErr.rolledBack = false;
      outErr.cleanupOk = false;
      outErr.startupBlocked = true;
      outErr.recoveryRequired = true;
      throw outErr;
    }
    return { ok: true, deploymentId: clean, verifiedCompanies, cleanupOk: true, startupBlocked: false };
  } catch (e) {
    // 异常一致性回滚：恢复旧部署身份并逐一校验全部启用账套恢复就绪
    writePortalMigrationState({
      phase: 'rolling_back',
      prevDeploymentId: prevId,
      prevHostFp: prevFp,
      targetDeploymentId: clean,
      failedCompany,
      reason: e.message,
      at: new Date().toISOString(),
    });
    const rollbackFailures = [];
    try {
      PORTAL_DEPLOYMENT_UNCERTAIN = savedUncertain;
      PORTAL_DEPLOYMENT_UNCERTAIN_REASON = savedUncertainReason;
      if (prevId) writeIdentityFiles(prevId, prevFp);
      for (const c of enabled) {
        await stopCompany(c);
        startCompany(c);
        const ready = await waitCompany(c.port);
        if (!ready) { rollbackFailures.push(`${c.code}:not_ready`); continue; }
        const ping = await probeChildPing(c.port);
        if (!ping.ok || (prevId && ping.data?.deploymentId !== prevId)) {
          rollbackFailures.push(`${c.code}:identity_mismatch`);
        }
      }
    } catch (rbErr) {
      rollbackFailures.push(`exception:${rbErr.message}`);
    }
    if (rollbackFailures.length === 0) {
      const rmState = removePortalMigrationStateStrict();
      if (!rmState.ok) {
        try {
          writePortalMigrationState({
            phase: 'rollback_cleanup_failed',
            prevDeploymentId: prevId,
            targetDeploymentId: clean,
            failedCompany,
            error: rmState.error,
            at: new Date().toISOString(),
          });
        } catch {}
        PORTAL_DEPLOYMENT_UNCERTAIN = true;
        PORTAL_DEPLOYMENT_UNCERTAIN_REASON = '部署身份回滚后迁移状态文件清理未确认';
        setupBlocked = true;
        setupBlockedReason = '部署身份迁移已回滚，但状态文件（.deployment-migration-state.json）清理未确认，已阻断服务以保护多账套一致性';
        const outErr = new Error(setupBlockedReason + (rmState.error ? `：${rmState.error}` : ''));
        outErr.status = 500;
        outErr.rolledBack = false;
        outErr.cleanupOk = false;
        outErr.startupBlocked = true;
        outErr.recoveryRequired = true;
        throw outErr;
      }
      const outErr = new Error(`部署身份迁移失败，已自动回滚至原身份：${e.message}`);
      outErr.status = 500;
      outErr.rolledBack = true;
      outErr.cleanupOk = true;
      outErr.startupBlocked = false;
      outErr.failedCompany = failedCompany;
      throw outErr;
    }
    writePortalMigrationState({
      phase: 'rollback_failed',
      prevDeploymentId: prevId,
      targetDeploymentId: clean,
      failedCompany,
      rollbackFailures,
      reason: e.message,
      at: new Date().toISOString(),
    });
    setupBlocked = true;
    setupBlockedReason = '部署身份迁移失败且自动回滚未全部就绪，已阻断服务以保护账套一致性，请核对 .deployment-migration-state.json';
    const outErr = new Error(setupBlockedReason);
    outErr.status = 500;
    outErr.rolledBack = false;
    outErr.recoveryRequired = true;
    outErr.rollbackFailures = rollbackFailures;
    throw outErr;
  }
}
const getAllowPublicIpv6 = () => getPortalMeta('allowPublicIpv6', '0') === '1';
let activeListenHost = EXPLICIT_HOST || (getAllowPublicIpv6() ? '::' : '0.0.0.0');
const portalNetworkStatus = () => {
  const allowPublicIpv6 = getAllowPublicIpv6();
  const activeIpv6 = activeListenHost === '::';
  return {
    allowPublicIpv6,
    activeListenHost,
    activeIpv6,
    restartRequired: !EXPLICIT_HOST && (allowPublicIpv6 !== activeIpv6),
    hostOverride: !!EXPLICIT_HOST,
    port: PORT,
    mode: 'portal',
  };
};
const now = () => Math.floor(Date.now() / 1000);
const uid = p => p + crypto.randomBytes(8).toString('hex');
const rnd = n => crypto.randomBytes(n).toString('hex');
const hashPwd = (pwd, salt = rnd(16)) => ({ salt, hash: crypto.scryptSync(String(pwd), salt, 64).toString('hex') });

function json(res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(obj));
}
function body(req) {
  return new Promise((ok, bad) => {
    const chunks=[];let size=0;
    req.on('data', c => { chunks.push(c);size+=c.length;if (size > 2e6) { bad(new Error('请求太大')); req.destroy(); } });
    req.on('end', () => { try { ok(size?JSON.parse(Buffer.concat(chunks).toString('utf8')):{}); } catch (e) { bad(new Error('请求格式不正确')); } });
    req.on('error', bad);
  });
}
const companyById = id => reg.prepare('SELECT * FROM companies WHERE id = ?').get(id);
const companyByCode = code => reg.prepare('SELECT * FROM companies WHERE code = ? AND enabled = 1').get(code);
const userByName = name => reg.prepare('SELECT * FROM users WHERE username = ?').get(name);
const memberOf = (uid, cid) => reg.prepare('SELECT * FROM members WHERE user_id = ? AND company_id = ?').get(uid, cid);
const canManage = (u, cid) => !!u.admin || (memberOf(u.id, cid) || {}).role === 'admin';
const memberships = uid => reg.prepare('SELECT c.* FROM members m JOIN companies c ON c.id = m.company_id WHERE m.user_id = ? AND c.enabled = 1').all(uid);
const companyDb = c => { const db = new DatabaseSync(path.join(c.dir, 'erp.db')); db.exec('PRAGMA busy_timeout=5000'); return db; };
const childOf = new Map();
let stopping = false;

function isUserDisabledInCompany(c, username) {
  if (!c || !username || !fs.existsSync(path.join(c.dir, 'erp.db'))) return false;
  const db = companyDb(c);
  try {
    const row = db.prepare('SELECT disabled FROM users WHERE username = ?').get(username);
    return !!(row && Number(row.disabled) !== 0);
  } catch {
    return false;
  } finally {
    db.close();
  }
}
function ensureCompanyUser(c, u, role, roleId = null, opts = {}) {
  const allowReenable = !!opts.allowReenable;
  const db = companyDb(c);
  try {
    const wantRole = role === 'admin' ? 'admin' : 'user';
    const validRoleId = wantRole === 'admin' ? null : (roleId && db.prepare('SELECT id FROM roles WHERE id = ?').get(roleId) ? roleId : null);
    let row = db.prepare('SELECT * FROM users WHERE username = ?').get(u.username);
    if (!row) {
      const id = uid('u');
      const p = (u.salt && u.hash) ? { salt: u.salt, hash: u.hash } : hashPwd(rnd(12));
      const staff = db.prepare("SELECT id FROM roles WHERE id = 'r_staff'").get();
      const targetRoleId = wantRole === 'admin' ? null : (validRoleId || (staff ? 'r_staff' : null));
      db.prepare('INSERT INTO users (id, username, name, role, role_id, salt, hash, created_at) VALUES (?,?,?,?,?,?,?,?)')
        .run(id, u.username, u.name || u.username, wantRole, targetRoleId, p.salt, p.hash, new Date().toISOString());
      row = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
    } else {
      if (Number(row.disabled) !== 0 && !allowReenable) {
        const err = new Error('该账号在当前账套中已禁用，无法登录或切换');
        err.status = 403;
        err.code = 'COMPANY_USER_DISABLED';
        throw err;
      }
      if (u.salt && u.hash && (row.salt !== u.salt || row.hash !== u.hash)) {
        db.prepare('UPDATE users SET salt = ?, hash = ? WHERE id = ?').run(u.salt, u.hash, row.id);
        row.salt = u.salt; row.hash = u.hash;
      }
      const nextRoleId = wantRole === 'admin' ? null : (validRoleId || row.role_id || (db.prepare("SELECT id FROM roles WHERE id = 'r_staff'").get() || {}).id || null);
      if (row.role !== wantRole || row.role_id !== nextRoleId || (allowReenable && row.disabled)) {
        db.prepare('UPDATE users SET role = ?, role_id = ?, disabled = ? WHERE id = ?').run(wantRole, nextRoleId, allowReenable ? 0 : row.disabled, row.id);
        row.role = wantRole; row.role_id = nextRoleId; if (allowReenable) row.disabled = 0;
      }
    }
    if (row.role !== 'admin' && !row.role_id) {
      const staff = db.prepare("SELECT id FROM roles WHERE id = 'r_staff'").get();
      if (staff) { db.prepare("UPDATE users SET role_id = 'r_staff' WHERE id = ?").run(row.id); row.role_id = 'r_staff'; }
    }
    return row;
  } finally { db.close(); }
}
function companyRolesAndUsers(c) {
  if (!c || !fs.existsSync(path.join(c.dir, 'erp.db'))) return { roles: [], usersByName: {} };
  const db = companyDb(c);
  try {
    const roles = db.prepare('SELECT id, name FROM roles ORDER BY rowid').all();
    const roleMap = Object.fromEntries(roles.map(r => [r.id, r.name]));
    const users = db.prepare('SELECT username, name, role, role_id, disabled FROM users WHERE disabled = 0').all();
    const usersByName = {};
    for (const u of users) {
      usersByName[u.username] = {
        name: u.name,
        role: u.role,
        roleId: u.role === 'admin' ? '__admin__' : (u.role_id || ''),
        roleName: u.role === 'admin' ? '管理员' : (roleMap[u.role_id] || '普通用户'),
      };
    }
    return { roles, usersByName };
  } catch (e) { return { roles: [], usersByName: {} }; }
  finally { db.close(); }
}
function syncCompanyMember(c, u, role, { disable = false, revoke = false, roleId = null } = {}) {
  if (!c || !u || !fs.existsSync(path.join(c.dir, 'erp.db'))) return;
  if (!disable) {
    try {
      const row = ensureCompanyUser(c, u, role, roleId, { allowReenable: true });
      if (revoke && row) {
        const db = companyDb(c);
        try { db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.id); } finally { db.close(); }
      }
    } catch (e) { log('同步账套成员权限失败', c.code, e.message); }
    return;
  }
  const db = companyDb(c);
  try {
    const row = db.prepare('SELECT * FROM users WHERE username = ?').get(u.username);
    if (!row) return;
    db.prepare('UPDATE users SET disabled = 1 WHERE id = ?').run(row.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.id);
  } catch (e) { log('同步账套成员权限失败', c.code, e.message); }
  finally { db.close(); }
}
function revokeCompanyToken(c, token) {
  if (!c || !token || !fs.existsSync(path.join(c.dir, 'erp.db'))) return;
  const db = companyDb(c);
  try { db.prepare('DELETE FROM sessions WHERE token = ?').run(token); }
  catch (e) {}
  finally { db.close(); }
}
function syncCompanyNameToDb(c, name) {
  const next = String(name || '').trim().slice(0, 40);
  if (!c || !next || !fs.existsSync(path.join(c.dir, 'erp.db'))) return;
  const db = companyDb(c);
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = 'settings'").get();
    const s = row ? JSON.parse(row.value) : {};
    if (s.company !== next) {
      s.company = next;
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('settings', ?)").run(JSON.stringify(s));
    }
  } catch (e) { log('同步公司名称到账套失败', c.code, e.message); }
  finally { db.close(); }
}
function syncCompanyNameFromDb(c) {
  if (!c || !fs.existsSync(path.join(c.dir, 'erp.db'))) return;
  const db = companyDb(c);
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = 'settings'").get();
    if (!row) return;
    const s = JSON.parse(row.value);
    const next = String(s.company || '').trim().slice(0, 40);
    if (next && next !== c.name) {
      reg.prepare('UPDATE companies SET name = ? WHERE id = ?').run(next, c.id);
    }
  } catch (e) { log('同步账套公司名称到注册表失败', c.code, e.message); }
  finally { db.close(); }
}
function mintCompanyToken(c, userId) {
  const db = companyDb(c);
  try {
    const t = rnd(32), exp = Date.now() + SESSION_DAYS * 864e5;
    db.prepare('INSERT INTO sessions (token, user_id, expires) VALUES (?,?,?)').run(t, userId, exp);
    return t;
  } finally { db.close(); }
}
const CHILD_EXEC_ARGS = process.execArgv.filter(a => a === '--experimental-sqlite');
function startCompany(c) {
  if (!c || !c.enabled || stopping) return;
  if (childOf.has(c.id)) return;
  const child = spawn(process.execPath, [...CHILD_EXEC_ARGS, SERVER, '--data', c.dir, '--port', String(c.port), '--host', '127.0.0.1'], {
    stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, XERP_PORTAL_CHILD: '1', XERP_COMPANY_CODE: c.code, XERP_PORTAL_PARENT: String(process.pid), XERP_DEPLOYMENT_ID: PORTAL_DEPLOYMENT_ID, ...(PORTAL_DEPLOYMENT_UNCERTAIN ? { XERP_DEPLOYMENT_UNCERTAIN: '1' } : { XERP_DEPLOYMENT_UNCERTAIN: '0' }) },
  });
  child.stdout.on('data', d => process.stdout.write(`[${c.code}] ${d}`));
  child.stderr.on('data', d => process.stderr.write(`[${c.code}] ${d}`));
  child.on('exit', code => {
    childOf.delete(c.id);
    log('账套进程退出', c.code, code);
    setTimeout(() => {
      const fresh = companyById(c.id);
      if (fresh && fresh.enabled) startCompany(fresh);
    }, 3000).unref?.();
  });
  childOf.set(c.id, child);
}
function stopCompany(c) {
  const child = c && childOf.get(c.id);
  if (!child) return Promise.resolve();
  return new Promise(resolve => {
    let done = false;
    const finish = () => { if (!done) { done = true; childOf.delete(c.id); resolve(); } };
    child.once('exit', finish);
    try { child.kill(); } catch (e) { finish(); }
    setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} finish(); }, 2500).unref?.();
  });
}
function stopChildren() {
  stopping = true;
  for (const child of childOf.values()) {
    try { child.kill(); } catch (e) {}
  }
  childOf.clear();
}
function waitCompany(port, timeout = 15000) {
  const deadline = Date.now() + timeout;
  return new Promise(resolve => {
    const attempt = () => {
      const sock = net.connect({ host: '127.0.0.1', port });
      let settled = false;
      const fail = () => {
        if (settled) return;
        settled = true;
        sock.destroy();
        if (Date.now() >= deadline) resolve(false);
        else setTimeout(attempt, 120);
      };
      sock.setTimeout(700);
      sock.once('connect', () => {
        if (settled) return;
        settled = true;
        sock.end();
        resolve(true);
      });
      sock.once('error', fail);
      sock.once('timeout', fail);
    };
    attempt();
  });
}
function initCompany(c, adminPwd, opts = {}) {
  fs.mkdirSync(c.dir, { recursive: true });
  const env = { ...process.env, XERP_COMPANY_CODE: c.code, XERP_COMPANY: c.name };
  if (opts && opts.isDemo) {
    delete env.XERP_NO_DEMO;
    delete env.XERP_REQUIRE_INIT_PASSWORD;
    delete env.XERP_ADMIN_PASSWORD;
    env.XERP_INIT_DEMO_LEDGER = '1';
    env.XERP_PORTAL_INIT_DEMO = '1';
  } else {
    env.XERP_NO_DEMO = '1';
    if (process.platform === 'win32' && arg('admin-password-file') && c.code === 'default') env.XERP_REQUIRE_INIT_PASSWORD = '1';
    if (adminPwd) env.XERP_ADMIN_PASSWORD = adminPwd;
  }
  const r = spawnSync(process.execPath, [...CHILD_EXEC_ARGS, SERVER, '--data', c.dir, '--port', String(c.port), '--init'], {
    stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', env,
  });
  if (r.status !== 0) {
    log('账套初始化失败', c.code, (r.stderr || '').trim().slice(0, 300));
    return false;
  }
  return true;
}
function syncUserHashesToCompany(c) {
  if (!c || !fs.existsSync(path.join(c.dir, 'erp.db'))) return;
  const admins = reg.prepare('SELECT * FROM users WHERE admin = 1').all();
  if (!admins.length) return;
  const cdb = companyDb(c);
  try {
    for (const u of admins) {
      const existing = cdb.prepare('SELECT id FROM users WHERE username = ?').get(u.username);
      if (existing) {
        cdb.prepare('UPDATE users SET salt = ?, hash = ?, name = ?, disabled = 0, role = ? WHERE id = ?')
          .run(u.salt, u.hash, u.name || u.username, 'admin', existing.id);
      } else {
        cdb.prepare('INSERT INTO users (id, username, name, role, salt, hash, disabled, created_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?)')
          .run(uid('u'), u.username, u.name || u.username, 'admin', u.salt, u.hash, new Date().toISOString());
      }
      reg.prepare('INSERT OR IGNORE INTO members (user_id, company_id, role) VALUES (?, ?, ?)')
        .run(u.id, c.id, 'admin');
    }
  } catch (e) {
    log('同步管理员账号到账套失败', c.code, e.message);
  } finally {
    cdb.close();
  }
}
async function callCompanyDemoApi(c, actor, method, apiPath, reqBody) {
  let ct = null;
  try {
    const cu = ensureCompanyUser(c, actor, 'admin', null, { allowReenable: true });
    ct = mintCompanyToken(c, cu.id);
    const resp = await fetch(`http://127.0.0.1:${c.port}${apiPath}`, {
      method,
      headers: {
        Authorization: 'Bearer ' + ct,
        ...(reqBody !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: reqBody !== undefined ? JSON.stringify(reqBody) : undefined,
      signal: AbortSignal.timeout(20000),
    });
    const data = await resp.json().catch(() => ({}));
    return { status: resp.status, data };
  } finally {
    if (ct) revokeCompanyToken(c, ct);
  }
}
const demoCompanyRow = () => reg.prepare("SELECT * FROM companies WHERE is_demo = 1 OR code = 'demo' ORDER BY is_demo DESC LIMIT 1").get();
const pubCoList = userId => memberships(userId).map(x => ({ code: x.code, name: x.name, isDemo: !!x.is_demo }));
function portFree(port) {
  return new Promise(resolve => {
    const probe = net.createServer();
    probe.unref();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}
async function nextPort(exceptId, preferredPort) {
  const used = new Set(reg.prepare('SELECT id, port FROM companies WHERE enabled = 1').all()
    .filter(c => c.id !== exceptId).map(c => c.port));
  used.add(PORT);
  if (preferredPort >= BASE_PORT && !used.has(preferredPort) && await portFree(preferredPort)) return preferredPort;
  const max = reg.prepare('SELECT MAX(port) AS p FROM companies').get().p || 0;
  let port = Math.max(BASE_PORT, max + 1);
  for (let i = 0; i < 500; i++, port++) {
    if (used.has(port)) continue;
    if (await portFree(port)) return port;
  }
  throw new Error('没有可用端口，请调整 --base-port');
}
function ensureDefaultCompany() {
  let c = reg.prepare("SELECT * FROM companies WHERE code = 'default'").get();
  if (!c) {
    const id = uid('co');
    reg.prepare('INSERT INTO companies (id, code, name, dir, port, enabled, created) VALUES (?,?,?,?,?,?,?)')
      .run(id, 'default', '默认公司', DATA_DIR, 9001, 1, new Date().toISOString());
    c = companyById(id);
  }
  return c;
}
function migrateDefaultUsers(c) {
  if (reg.prepare('SELECT COUNT(*) AS n FROM users').get().n) return;
  let db;
  try { db = companyDb(c); } catch (e) { return; }
  try {
    const users = db.prepare('SELECT * FROM users WHERE disabled = 0').all();
    for (const u of users) {
      const id = uid('gu');
      reg.prepare('INSERT INTO users (id, username, name, salt, hash, admin, created) VALUES (?,?,?,?,?,?,?)')
        .run(id, u.username, u.name || u.username, u.salt, u.hash, u.role === 'admin' ? 1 : 0, u.created_at || new Date().toISOString());
      reg.prepare('INSERT INTO members (user_id, company_id, role) VALUES (?,?,?)').run(id, c.id, u.role === 'admin' ? 'admin' : 'user');
    }
    if (users.length) log('已迁移全局账号', users.length, '个');
  } finally { db.close(); }
}
function syncCompanyUsers(c, liveMutation = false, actor = null, targetUsername = null, keepToken = null) {
  let db;
  try { db = companyDb(c); } catch (e) { return; }
  try {
    const rows = db.prepare('SELECT * FROM users WHERE disabled = 0').all();
    const keep = new Set();
    for (const u of rows) {
      keep.add(u.username);
      const role = u.role === 'admin' ? 'admin' : 'user';
      let g = userByName(u.username);
      if (!g) {
        const id = uid('gu');
        reg.prepare('INSERT INTO users (id, username, name, salt, hash, admin, created) VALUES (?,?,?,?,?,?,?)')
          .run(id, u.username, u.name || u.username, u.salt, u.hash, (c.code === 'default' && role === 'admin') ? 1 : 0, u.created_at || new Date().toISOString());
        g = { id, admin: (c.code === 'default' && role === 'admin') ? 1 : 0 };
        reg.prepare('INSERT INTO members (user_id, company_id, role) VALUES (?,?,?) ON CONFLICT(user_id, company_id) DO UPDATE SET role = excluded.role')
          .run(g.id, c.id, role);
      } else {
        const alreadyMember = !!memberOf(g.id, c.id);
        const otherCompanies = reg.prepare('SELECT COUNT(*) AS n FROM members WHERE user_id = ? AND company_id != ?').get(g.id, c.id).n;
        const isGlobalAdmin = !!g.admin;
        const actorIsGlobalAdmin = !!(actor && actor.admin);
        const actorIsSelf = !!(actor && actor.username === u.username);

        if (liveMutation) {
          // 仅允许更新本次明确操作的目标用户的全局密码，绝不顺带把同库其他用户的旧密码覆盖回全局库
          const isTarget = !!(targetUsername && u.username === targetUsername);
          const canUpdateGlobalPwd = isTarget && (actorIsGlobalAdmin || actorIsSelf || (!isGlobalAdmin && otherCompanies === 0 && alreadyMember));
          if (canUpdateGlobalPwd) {
            const pwdChanged = u.salt !== g.salt || u.hash !== g.hash;
            reg.prepare('UPDATE users SET name = ?, salt = ?, hash = ? WHERE id = ?')
              .run(u.name || g.name || u.username, u.salt, u.hash, g.id);
            if (pwdChanged) {
              if (keepToken && actorIsSelf) reg.prepare('DELETE FROM sessions WHERE user_id = ? AND token <> ?').run(g.id, keepToken);
              else reg.prepare('DELETE FROM sessions WHERE user_id = ?').run(g.id);
            }
          }
          if (alreadyMember || (isTarget && actorIsGlobalAdmin)) {
            reg.prepare('INSERT INTO members (user_id, company_id, role) VALUES (?,?,?) ON CONFLICT(user_id, company_id) DO UPDATE SET role = excluded.role')
              .run(g.id, c.id, role);
          }
        } else {
          reg.prepare('INSERT INTO members (user_id, company_id, role) VALUES (?,?,?) ON CONFLICT(user_id, company_id) DO UPDATE SET role = excluded.role')
            .run(g.id, c.id, role);
        }
      }
    }
    if (liveMutation) {
      const ms = reg.prepare('SELECT m.user_id, u.username FROM members m JOIN users u ON u.id = m.user_id WHERE m.company_id = ?').all(c.id);
      for (const m of ms) {
        if (!keep.has(m.username)) {
          reg.prepare('DELETE FROM members WHERE user_id = ? AND company_id = ?').run(m.user_id, c.id);
          reg.prepare('DELETE FROM sessions WHERE user_id = ? AND company_id = ?').run(m.user_id, c.id);
        }
      }
    }
  } catch (e) { log('同步账套账号失败', c.code, e.message); }
  finally { db.close(); }
}
function proxy(req, res, company, companyToken, onOk, extraHeaders = null) {
  const headers = { ...req.headers };
  // P1-I6: 剥离外部伪造的内部身份头，仅由可信网关注入必要头信息
  delete headers['x-xerp-deployment-id'];
  delete headers['x-xerp-company-code'];
  Object.assign(headers, { host: '127.0.0.1:' + company.port, 'x-xerp-client-ip': portalClientIp(req), ...(extraHeaders || {}) });
  if (companyToken) headers.authorization = 'Bearer ' + companyToken;
  const pr = http.request({ host: '127.0.0.1', port: company.port, path: req.url, method: req.method, headers }, r => {
    if (onOk && r.statusCode >= 200 && r.statusCode < 300) {
      try { onOk(); } catch (e) {}
    }
    res.writeHead(r.statusCode || 502, r.headers);
    r.pipe(res);
  });
  pr.on('error', () => {
    if (res.headersSent) return res.end();
    if (req.url.startsWith('/api/open/')) return json(res, 502, { request_id: crypto.randomUUID(), code: 'UPSTREAM_UNAVAILABLE', message: '账套服务暂不可用，请稍后重试', data: null, retryable: true });
    json(res, 502, { error: '账套服务未启动，请稍后重试' });
  });
  req.pipe(pr);
}
function sessionOf(req) {
  const t = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!t) return null;
  const s = reg.prepare('SELECT * FROM sessions WHERE token = ?').get(t);
  if (!s || s.expires < now()) return null;
  return s;
}
function loginPayload(user, c, companyUserId = null) {
  const list = memberships(user.id).filter(x => !isUserDisabledInCompany(x, user.username)).map(x => ({ code: x.code, name: x.name, isDemo: !!x.is_demo }));
  let mustChangePwd = false;
  try {
    const cdb = companyDb(c);
    try {
      const row = cdb.prepare("SELECT value FROM meta WHERE key = 'mustChangePwdUsers'").get();
      if (row?.value) {
        const map = JSON.parse(row.value) || {};
        if (companyUserId && map[companyUserId]) mustChangePwd = true;
        else {
          const cu = cdb.prepare('SELECT id FROM users WHERE username = ? AND disabled = 0').get(user.username);
          if (cu && map[cu.id]) mustChangePwd = true;
        }
      }
    } finally { cdb.close(); }
  } catch {}
  return { token: '', mustChangePwd, company: { code: c.code, name: c.name, isDemo: !!c.is_demo }, user: { username: user.username, name: user.name || user.username, admin: !!user.admin, ...(mustChangePwd ? { mustChangePwd: true } : {}) }, companies: list };
}

const loginFails = new Map();
const LOGIN_LIMIT = 8, LOGIN_LIMIT_USER = 20, LOGIN_WIN_MS = 15 * 60 * 1000, LOGIN_FAILS_MAX = 5000;
const TRUST_PROXY = process.env.XERP_TRUST_PROXY === '1';
function portalClientIp(req) {
  const peer = String(req.socket.remoteAddress || '').trim();
  const isLocalPeer = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';
  if (TRUST_PROXY && isLocalPeer && req.headers['x-forwarded-for']) {
    const parts = String(req.headers['x-forwarded-for']).split(',').map(s => s.trim()).filter(Boolean);
    if (parts.length) return parts[parts.length - 1];
  }
  return peer || 'unknown';
}
function checkPortalLoginLimit(key, max = LOGIN_LIMIT) {
  const rec = loginFails.get(key);
  if (!rec) return true;
  if (Date.now() > rec.until) { loginFails.delete(key); return true; }
  return rec.n < max;
}
function recordPortalLoginFail(key) {
  const t = Date.now(), rec = loginFails.get(key);
  if (!rec || t > rec.until) {
    if (loginFails.size >= LOGIN_FAILS_MAX) {
      for (const [k, v] of loginFails) if (t > v.until) loginFails.delete(k);
      while (loginFails.size >= LOGIN_FAILS_MAX) {
        const oldest = loginFails.keys().next().value;
        if (oldest === undefined) break;
        loginFails.delete(oldest);
      }
    }
    loginFails.set(key, { n: 1, until: t + LOGIN_WIN_MS });
  } else {
    rec.n++;
  }
}

let setupBlocked=false;
let setupBlockedReason='';
const server = http.createServer(async (req, res) => {
  applySecurityHeaders(req, res, CORS_CFG);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Plugin-Token');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
  if(setupBlocked){
    if(req.method==='GET'&&req.url==='/api/portal/info')return json(res,200,{portal:true,ready:false,companies:[]});
    return json(res,503,{error:setupBlockedReason||'管理员密码文件无效，请联系管理员查看日志'});
  }
  let url;
  try { url = new URL(req.url, 'http://localhost'); }
  catch (e) { res.writeHead(400, { 'Content-Type': 'text/plain' }); return res.end('bad url'); }
  const p = url.pathname;
  try {
    if (p.startsWith('/api/open/')) {
      const code = keyCompany(req.headers['x-xerp-key-id']);
      const company = code && companyByCode(code);
      if (!company || !transportAllowed(req)) {
        const requestId = crypto.randomUUID();
        const status = transportAllowed(req) ? 401 : 403, errorCode = status === 401 ? 'INVALID_CREDENTIAL' : 'HTTPS_REQUIRED';
        reg.prepare('INSERT INTO open_api_gateway_calls(time,request_id,path,ip,code) VALUES (?,?,?,?,?)').run(new Date().toISOString(), requestId, p.slice(0,300), String(req.socket.remoteAddress || ''), errorCode);
        reg.prepare('DELETE FROM open_api_gateway_calls WHERE time<?').run(new Date(Date.now() - 90 * 864e5).toISOString());
        return json(res, status, { request_id: requestId, code: errorCode, message: status === 401 ? '凭证无效或已过期' : '开放 API 需要 HTTPS', data: null });
      }
      startCompany(company);
      return proxy(req, res, company, null);
    }
    if (p === '/api/portal/info') {
      const list = reg.prepare('SELECT code, name FROM companies WHERE enabled = 1 ORDER BY created').all();
      return json(res, 200, { portal: true, multi: list.length > 1, hideCompanySelect: true, companies: [] });
    }
    if (p === '/api/portal/login' && req.method === 'POST') {
      const b = await body(req);
      const uname = String(b.username || '').trim();
      const unameKey = 'u|' + uname.toLowerCase();
      const limitKey = 'ip|' + portalClientIp(req) + '|' + uname.toLowerCase();
      if (!checkPortalLoginLimit(limitKey, LOGIN_LIMIT) || (uname && !checkPortalLoginLimit(unameKey, LOGIN_LIMIT_USER))) {
        return json(res, 429, { error: '登录失败次数过多，请 15 分钟后再试' });
      }
      const user = userByName(uname);
      if (!user) { recordPortalLoginFail(limitKey); if (uname) recordPortalLoginFail(unameKey); return json(res, 401, { error: '用户名或密码不正确，请核对账号与大小写，仍无法登录请联系管理员重置密码' }); }
      const a = Buffer.from(hashPwd(String(b.password || ''), user.salt).hash, 'hex'), h = Buffer.from(user.hash || '', 'hex');
      if (a.length !== h.length || !crypto.timingSafeEqual(a, h)) { recordPortalLoginFail(limitKey); if (uname) recordPortalLoginFail(unameKey); return json(res, 401, { error: '用户名或密码不正确，请核对账号与大小写，仍无法登录请联系管理员重置密码' }); }
      loginFails.delete(limitKey);
      if (uname) loginFails.delete(unameKey);
      let c;
      if (b.company) {
        c = companyByCode(String(b.company));
        if (!c) return json(res, 404, { error: '公司不存在或已停用，请核对公司代码或联系管理员启用' });
        if (isUserDisabledInCompany(c, user.username)) return json(res, 403, { error: '该账号在当前账套中已禁用，无法登录' });
      } else {
        const ms = memberships(user.id).filter(x => !isUserDisabledInCompany(x, user.username));
        const defCo = companyByCode('default');
        c = ms.find(x => x.code === 'default') || ms[0] || (user.admin && defCo && !isUserDisabledInCompany(defCo, user.username) ? defCo : null);
      }
      if (!c) {
        const anyDisabled = memberships(user.id).some(x => isUserDisabledInCompany(x, user.username)) || (user.admin && companyByCode('default') && isUserDisabledInCompany(companyByCode('default'), user.username));
        return json(res, 403, { error: anyDisabled ? '该账号在所属账套中已禁用，无法登录' : '当前账号暂无可访问的公司账套，请联系管理员分配' });
      }
      const m = memberOf(user.id, c.id);
      if (!m && !user.admin) return json(res, 403, { error: '这个账号没有加入该公司' });
      let cu;
      try { cu = ensureCompanyUser(c, user, m ? m.role : 'admin'); }
      catch (err) { if (err.code === 'COMPANY_USER_DISABLED') return json(res, 403, { error: err.message }); throw err; }
      const ct = mintCompanyToken(c, cu.id);
      const t = rnd(32);
      reg.prepare('INSERT INTO sessions (token, user_id, company_id, company_token, expires) VALUES (?,?,?,?,?)').run(t, user.id, c.id, ct, now() + SESSION_DAYS * 86400);
      const out = loginPayload(user, c, cu.id);
      out.token = t;
      return json(res, 200, out);
    }
    const sess = sessionOf(req);
    if (p === '/api/portal/open-api/logs' && req.method === 'GET') {
      if (!sess) return json(res, 401, { error: '登录已失效' });
      const user = reg.prepare('SELECT admin FROM users WHERE id=?').get(sess.user_id);
      if (!user?.admin) return json(res, 403, { error: '需要全局管理员权限' });
      return json(res, 200, reg.prepare('SELECT * FROM open_api_gateway_calls ORDER BY id DESC LIMIT 200').all());
    }
    if (p === '/api/portal/accounting/report' && req.method === 'GET') {
      if (!sess) return json(res,401,{error:'登录已失效'});
      const user=reg.prepare('SELECT * FROM users WHERE id=?').get(sess.user_id),codes=[...new Set((url.searchParams.get('companies')||'').split(',').filter(Boolean))],bookCode=url.searchParams.get('bookCode')||'';
      if(!codes.length||codes.length>20||!bookCode)return json(res,400,{error:'请选择 1～20 个公司及相同账簿编码'});
      const targets=[];for(const code of codes){const c=companyByCode(code);if(!c)return json(res,404,{error:'公司不存在或已停用，请核对公司代码或联系管理员启用'});const member=memberOf(user.id,c.id);if(!user.admin&&!member)return json(res,403,{error:'无权读取所选公司'});targets.push({c,member});}
      const rows=[];for(const {c,member} of targets){let token;try{
        if(!await waitCompany(c.port))throw new Error('账套服务暂不可用');
        const cu=ensureCompanyUser(c,user,member?.role||'admin');token=mintCompanyToken(c,cu.id);
        const read=async path=>{const response=await fetch('http://127.0.0.1:'+c.port+path,{headers:{Authorization:'Bearer '+token},signal:AbortSignal.timeout(10000)});const result=await response.json();if(!response.ok)throw new Error(result.error||'无权读取财务账簿');return result;};
        const books=await read('/api/accounting/books'),book=books.find(b=>b.code===bookCode);if(!book)throw new Error('该公司没有对应账簿');
        const query=new URLSearchParams();for(const k of ['from','to'])if(url.searchParams.get(k))query.set(k,url.searchParams.get(k));
        const report=await read('/api/accounting/books/'+encodeURIComponent(book.id)+'/report?'+query);rows.push({company:c.code,name:c.name,bookCode,report});
      }catch(error){rows.push({company:c.code,name:c.name,error:error.message});}finally{if(token)revokeCompanyToken(c,token);}}
      return json(res,200,{bookCode,rows,incomplete:rows.some(r=>r.error||r.report?.pending||r.report?.errors||r.report?.unprocessed),consolidated:false});
    }
    if (p === '/api/portal/switch' && req.method === 'POST') {
      if (!sess) return json(res, 401, { error: '登录已失效' });
      const b = await body(req);
      const user = reg.prepare('SELECT * FROM users WHERE id = ?').get(sess.user_id);
      const c = companyByCode(String(b.company || ''));
      if (!c) return json(res, 404, { error: '公司不存在' });
      const m = memberOf(user.id, c.id);
      if (!m && !user.admin) return json(res, 403, { error: '这个账号没有加入该公司' });
      if (isUserDisabledInCompany(c, user.username)) return json(res, 403, { error: '该账号在目标账套中已禁用，无法切换' });
      let cu;
      try { cu = ensureCompanyUser(c, user, m ? m.role : 'admin'); }
      catch (err) { if (err.code === 'COMPANY_USER_DISABLED') return json(res, 403, { error: err.message }); throw err; }
      const oldCompany = companyById(sess.company_id);
      if (oldCompany) revokeCompanyToken(oldCompany, sess.company_token);
      const ct = mintCompanyToken(c, cu.id);
      reg.prepare('UPDATE sessions SET company_id = ?, company_token = ? WHERE token = ?').run(c.id, ct, sess.token);
      const out = loginPayload(user, c);
      out.token = sess.token;
      return json(res, 200, out);
    }
    if (p === '/api/portal/logout' && req.method === 'POST') {
      if (sess) {
        revokeCompanyToken(companyById(sess.company_id), sess.company_token);
        reg.prepare('DELETE FROM sessions WHERE token = ?').run(sess.token);
      }
      return json(res, 200, { ok: true });
    }
    if (p === '/api/portal/deployment-identity' && req.method === 'GET') {
      if (!sess) return json(res, 401, { error: '登录已失效' });
      const me = reg.prepare('SELECT * FROM users WHERE id = ?').get(sess.user_id);
      if (!me || !me.admin) return json(res, 403, { error: '仅全局管理员可查看部署身份' });
      const companiesCount = reg.prepare('SELECT COUNT(*) AS n FROM companies WHERE enabled = 1').get().n;
      return json(res, 200, {
        deploymentId: PORTAL_DEPLOYMENT_ID,
        hostFp: portalHostFp(),
        companiesCount,
        identityUncertain: PORTAL_DEPLOYMENT_UNCERTAIN,
        uncertainReason: PORTAL_DEPLOYMENT_UNCERTAIN_REASON,
        migrationState: readPortalMigrationState(),
      });
    }
    if (p === '/api/portal/deployment-identity' && req.method === 'POST') {
      if (!sess) return json(res, 401, { error: '登录已失效' });
      const me = reg.prepare('SELECT * FROM users WHERE id = ?').get(sess.user_id);
      if (!me || !me.admin) return json(res, 403, { error: '仅全局管理员可变更部署身份' });
      const b = await body(req);
      if (b.confirm !== true) return json(res, 400, { error: '变更部署身份必须明确确认（confirm: true）' });
      const action = String(b.action || '');
      let nextId = '';
      if (action === 'reidentify') nextId = 'dep_' + crypto.randomBytes(12).toString('hex');
      else if (action === 'migrate') {
        nextId = String(b.targetDeploymentId || '').trim();
        if (!/^[A-Za-z0-9_-]{8,64}$/.test(nextId)) return json(res, 400, { error: '目标部署身份格式不正确' });
      } else {
        return json(res, 400, { error: '操作类型仅支持 reidentify 或 migrate' });
      }
      try {
        const resMig = await setPortalDeploymentIdAndRestart(nextId);
        return json(res, 200, { ok: true, deploymentId: resMig.deploymentId, verifiedCompanies: resMig.verifiedCompanies, action });
      } catch (migErr) {
        return json(res, migErr.status || 500, {
          error: migErr.message,
          rolledBack: !!migErr.rolledBack,
          cleanupOk: migErr.cleanupOk !== false,
          startupBlocked: !!migErr.startupBlocked,
          recoveryRequired: !!migErr.recoveryRequired,
          ...(migErr.failedCompany ? { failedCompany: migErr.failedCompany } : {}),
          ...(migErr.violations ? { violations: migErr.violations } : {}),
          ...(migErr.rollbackFailures ? { rollbackFailures: migErr.rollbackFailures } : {}),
        });
      }
    }
    if (p === '/api/portal/demo/status' && req.method === 'GET') {
      if (!sess) return json(res, 401, { error: '登录已失效' });
      const me = reg.prepare('SELECT * FROM users WHERE id = ?').get(sess.user_id);
      if (!me || !canManage(me, sess.company_id)) return json(res, 403, { error: '只有管理员能查看示例账套状态' });
      const curCo = companyById(sess.company_id);
      const demoCo = demoCompanyRow();
      const metaState = getPortalMeta('demo_ledger_state', demoCo ? (demoCo.enabled ? 'active' : 'cleared') : 'not_created');
      const clearedAt = getPortalMeta('demo_ledger_cleared_at', '');
      const lastBackupFile = getPortalMeta('demo_ledger_last_backup', '');
      const backupAvailable = !!(demoCo && lastBackupFile && /^pre-clear-demo-\d+\.db$/.test(lastBackupFile) && fs.existsSync(path.join(demoCo.dir, 'backups', lastBackupFile)));
      let childStatus = null;
      if (demoCo && demoCo.enabled) {
        try {
          const r = await callCompanyDemoApi(demoCo, me, 'GET', '/api/demo/status');
          if (r.status === 200) childStatus = r.data;
        } catch (e) {}
      }
      const effectiveState = childStatus ? childStatus.state : (demoCo && !demoCo.enabled ? 'cleared' : metaState);
      return json(res, 200, {
        portal: true,
        currentIsDemo: !!(curCo && curCo.is_demo),
        currentCompanyCode: curCo ? curCo.code : 'default',
        demoExists: !!demoCo,
        demoEnabled: !!(demoCo && demoCo.enabled),
        demoCode: demoCo ? demoCo.code : 'demo',
        demoName: demoCo ? demoCo.name : '示例账套',
        state: effectiveState,
        seededCount: childStatus ? (childStatus.seededCount || 0) : 0,
        seededAt: childStatus ? (childStatus.seededAt || '') : (getPortalMeta('demo_ledger_initialized_at', '') || ''),
        clearedAt: (childStatus && childStatus.clearedAt) || clearedAt || '',
        lastBackupFile: (childStatus && childStatus.lastBackupFile) || lastBackupFile || '',
        backupAvailable: !!(backupAvailable || childStatus?.backupAvailable),
        mixed: !!childStatus?.mixed,
        mixedSummary: childStatus?.mixedSummary || { mixed: false, addedCount: 0, modifiedCount: 0, extraImagesCount: 0, ecommerceCount: 0, totalMixed: 0, byCollection: [] },
        canClear: !!(demoCo && demoCo.enabled && childStatus && childStatus.canClear),
      });
    }
    if (p === '/api/portal/demo/clear' && req.method === 'POST') {
      if (!sess) return json(res, 401, { error: '登录已失效' });
      const me = reg.prepare('SELECT * FROM users WHERE id = ?').get(sess.user_id);
      if (!me || !canManage(me, sess.company_id)) return json(res, 403, { error: '只有管理员能清空示例数据' });
      const b = await body(req);
      if (b.confirm !== 'CLEAR_DEMO') return json(res, 400, { error: '请确认清空示例数据操作' });
      const demoCo = demoCompanyRow();
      if (!demoCo) return json(res, 404, { error: '未找到独立的示例账套' });
      if (!demoCo.is_demo) return json(res, 403, { error: '目标账套不是示例账套，禁止执行清空示例操作' });
      if (!demoCo.enabled) {
        return json(res, 200, { ok: true, alreadyCleared: true, clearedAt: getPortalMeta('demo_ledger_cleared_at', ''), backupFile: getPortalMeta('demo_ledger_last_backup', ''), companies: pubCoList(me.id) });
      }
      const clearRes = await callCompanyDemoApi(demoCo, me, 'POST', '/api/demo/clear', { confirm: 'CLEAR_DEMO' });
      if (clearRes.status !== 200) {
        return json(res, clearRes.status || 500, clearRes.data || { error: '清空示例数据失败' });
      }
      const backupFile = clearRes.data.backupFile || clearRes.data.lastBackupFile || '';
      const clearedAt = clearRes.data.clearedAt || new Date().toISOString();
      setPortalMeta('demo_ledger_state', 'cleared');
      setPortalMeta('demo_ledger_cleared_at', clearedAt);
      if (backupFile) setPortalMeta('demo_ledger_last_backup', backupFile);
      reg.prepare('UPDATE companies SET enabled = 0 WHERE id = ?').run(demoCo.id);
      let switchedToDefault = false;
      let nextCompanyPayload = null;
      const defCo = companyByCode('default');
      if (sess.company_id === demoCo.id && defCo) {
        const cu = ensureCompanyUser(defCo, me, memberOf(me.id, defCo.id)?.role || 'admin', null, { allowReenable: true });
        const ct = mintCompanyToken(defCo, cu.id);
        reg.prepare('UPDATE sessions SET company_id = ?, company_token = ? WHERE token = ?').run(defCo.id, ct, sess.token);
        switchedToDefault = true;
        nextCompanyPayload = { code: defCo.code, name: defCo.name, isDemo: !!defCo.is_demo };
      }
      reg.prepare('DELETE FROM sessions WHERE company_id = ?').run(demoCo.id);
      await stopCompany(demoCo);
      return json(res, 200, {
        ok: true,
        backupFile,
        clearedAt,
        switchedToDefault,
        ...(nextCompanyPayload ? { company: nextCompanyPayload } : {}),
        companies: pubCoList(me.id),
      });
    }
    if (p === '/api/portal/demo/enable' && req.method === 'POST') {
      if (!sess) return json(res, 401, { error: '登录已失效' });
      const me = reg.prepare('SELECT * FROM users WHERE id = ?').get(sess.user_id);
      if (!me || !canManage(me, sess.company_id)) return json(res, 403, { error: '只有管理员能启用示例账套' });
      let demoCo = demoCompanyRow();
      if (demoCo && !demoCo.is_demo) return json(res, 403, { error: '编码 demo 已被正式账套占用，无法创建示例账套' });
      if (!demoCo) {
        const id = uid('co');
        const dir = path.join(DATA_DIR, 'companies', 'demo');
        const port = await nextPort(null, BASE_PORT + 1);
        reg.prepare('INSERT INTO companies (id, code, name, dir, port, enabled, is_demo, created) VALUES (?,?,?,?,?,1,1,?)')
          .run(id, 'demo', '示例账套', dir, port, new Date().toISOString());
        demoCo = companyById(id);
        const okInit = initCompany(demoCo, '', { isDemo: true });
        if (!okInit) {
          reg.prepare('DELETE FROM companies WHERE id = ?').run(id);
          return json(res, 500, { error: '示例账套初始化失败，请查看服务器日志' });
        }
        syncUserHashesToCompany(demoCo);
        startCompany(demoCo);
        if (!await waitCompany(demoCo.port)) return json(res, 500, { error: '示例账套启动失败，请查看服务器日志' });
      } else if (!demoCo.enabled) {
        const port = await nextPort(demoCo.id, demoCo.port);
        reg.prepare('UPDATE companies SET enabled = 1, port = ? WHERE id = ?').run(port, demoCo.id);
        demoCo = companyById(demoCo.id);
        if (!fs.existsSync(path.join(demoCo.dir, 'erp.db'))) {
          initCompany(demoCo, '', { isDemo: true });
        }
        syncUserHashesToCompany(demoCo);
        startCompany(demoCo);
        if (!await waitCompany(demoCo.port)) return json(res, 500, { error: '示例账套启动失败，请查看服务器日志' });
        const enRes = await callCompanyDemoApi(demoCo, me, 'POST', '/api/demo/enable', {});
        if (enRes.status !== 200) {
          return json(res, enRes.status || 500, enRes.data || { error: '示例数据生成失败' });
        }
      } else {
        const enRes = await callCompanyDemoApi(demoCo, me, 'POST', '/api/demo/enable', {});
        if (enRes.status !== 200) {
          return json(res, enRes.status || 500, enRes.data || { error: '示例数据生成失败' });
        }
      }
      reg.prepare('INSERT OR IGNORE INTO members (user_id, company_id, role) VALUES (?,?,?)').run(me.id, demoCo.id, 'admin');
      setPortalMeta('demo_ledger_state', 'active');
      setPortalMeta('demo_ledger_code', demoCo.code);
      setPortalMeta('demo_ledger_initialized_at', new Date().toISOString());
      return json(res, 200, {
        ok: true,
        company: { code: demoCo.code, name: demoCo.name, isDemo: true },
        companies: pubCoList(me.id),
      });
    }
    const demoBackupMatch = /^\/api\/portal\/demo\/backup\/(pre-clear-demo-\d+\.db)$/.exec(p);
    if (demoBackupMatch && req.method === 'GET') {
      if (!sess) return json(res, 401, { error: '登录已失效' });
      const me = reg.prepare('SELECT * FROM users WHERE id = ?').get(sess.user_id);
      if (!me || !canManage(me, sess.company_id)) return json(res, 403, { error: '只有管理员能下载示例账套备份' });
      const demoCo = demoCompanyRow();
      if (!demoCo || !demoCo.is_demo) return json(res, 404, { error: '未找到示例账套备份' });
      const fname = demoBackupMatch[1];
      const bkpRoot = path.resolve(demoCo.dir, 'backups');
      const fullPath = path.resolve(bkpRoot, fname);
      if (!fullPath.startsWith(bkpRoot + path.sep) || !fs.existsSync(fullPath)) return json(res, 404, { error: '备份文件不存在' });
      const stat = fs.statSync(fullPath);
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': `attachment; filename="${fname}"`,
        'Content-Length': stat.size,
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
      });
      return fs.createReadStream(fullPath).pipe(res);
    }
    if (p === '/api/portal/demo/restore-backup' && req.method === 'POST') {
      if (!sess) return json(res, 401, { error: '登录已失效' });
      const me = reg.prepare('SELECT * FROM users WHERE id = ?').get(sess.user_id);
      if (!me || !canManage(me, sess.company_id)) return json(res, 403, { error: '只有管理员能恢复示例账套备份' });
      const b = await body(req);
      const fname = String(b.name || '');
      if (!/^pre-clear-demo-\d+\.db$/.test(fname) || b.confirm !== fname) return json(res, 400, { error: '请确认要恢复的示例账套备份文件名' });
      let demoCo = demoCompanyRow();
      if (!demoCo || !demoCo.is_demo) return json(res, 404, { error: '未找到示例账套' });
      const bkpRoot = path.resolve(demoCo.dir, 'backups');
      const fullPath = path.resolve(bkpRoot, fname);
      if (!fullPath.startsWith(bkpRoot + path.sep) || !fs.existsSync(fullPath)) return json(res, 404, { error: '备份文件不存在' });
      if (!demoCo.enabled) {
        const port = await nextPort(demoCo.id, demoCo.port);
        reg.prepare('UPDATE companies SET enabled = 1, port = ? WHERE id = ?').run(port, demoCo.id);
        demoCo = companyById(demoCo.id);
        startCompany(demoCo);
        if (!await waitCompany(demoCo.port)) return json(res, 500, { error: '示例账套启动失败，请查看服务器日志' });
      }
      const resRestore = await callCompanyDemoApi(demoCo, me, 'POST', `/api/local-backups/${encodeURIComponent(fname)}/restore`, { confirm: fname });
      if (resRestore.status !== 200) {
        return json(res, resRestore.status || 500, resRestore.data || { error: '恢复示例账套备份失败' });
      }
      syncUserHashesToCompany(demoCo);
      setPortalMeta('demo_ledger_state', 'active');
      return json(res, 200, {
        ok: true,
        company: { code: demoCo.code, name: demoCo.name, isDemo: true },
        companies: pubCoList(me.id),
      });
    }
    if (p === '/api/portal/companies' && req.method === 'GET') {
      if (!sess) return json(res, 401, { error: '登录已失效' });
      const me = reg.prepare('SELECT * FROM users WHERE id = ?').get(sess.user_id);
      const mine = memberOf(me.id, sess.company_id);
      if (!me.admin && (!mine || mine.role !== 'admin')) return json(res, 403, { error: '只有管理员能管理公司' });
      const allCos = reg.prepare('SELECT id, code, name, enabled, is_demo, created FROM companies ORDER BY created').all().map(c => ({ ...c, isDemo: !!c.is_demo }));
      const visible = me.admin ? allCos : allCos.filter(c => canManage(me, c.id));
      return json(res, 200, { companies: visible });
    }
    if (p === '/api/portal/companies' && req.method === 'POST') {
      if (!sess) return json(res, 401, { error: '登录已失效' });
      const me = reg.prepare('SELECT * FROM users WHERE id = ?').get(sess.user_id);
      const mine = memberOf(me.id, sess.company_id);
      if (!me.admin && (!mine || mine.role !== 'admin')) return json(res, 403, { error: '只有管理员能新建公司' });
      const b = await body(req);
      const name = String(b.name || '').trim(), code = String(b.code || '').trim().toLowerCase();
      if (!name) return json(res, 400, { error: '请填写公司名称' });
      if (!/^[a-z0-9_-]{2,20}$/.test(code)) return json(res, 400, { error: '公司编码只能是 2-20 位字母、数字、- 或 _' });
      if (companyByCode(code) || reg.prepare('SELECT 1 FROM companies WHERE code = ?').get(code)) return json(res, 409, { error: '公司编码已存在' });
      const id = uid('co'), dir = path.join(DATA_DIR, 'companies', code), port = await nextPort();
      reg.prepare('INSERT INTO companies (id, code, name, dir, port, enabled, created) VALUES (?,?,?,?,?,?,?)').run(id, code, name, dir, port, 1, new Date().toISOString());
      const c = companyById(id);
      initCompany(c);
      syncCompanyNameToDb(c, name);
      reg.prepare('INSERT INTO members (user_id, company_id, role) VALUES (?,?,?)').run(me.id, id, 'admin');
      startCompany(c);
      if (!await waitCompany(c.port)) return json(res, 500, { error: '新公司已创建，但账套服务启动失败，请查看服务器日志' });
      return json(res, 200, { ok: true, company: { id, code, name, isDemo: false }, companies: pubCoList(me.id) });
    }
    const coMatch = /^\/api\/portal\/companies\/([a-z0-9_-]{2,20})$/.exec(p);
    if (coMatch && req.method === 'PUT') {
      if (!sess) return json(res, 401, { error: '登录已失效' });
      const me = reg.prepare('SELECT * FROM users WHERE id = ?').get(sess.user_id);
      const c = reg.prepare('SELECT * FROM companies WHERE code = ?').get(coMatch[1]);
      if (!c) return json(res, 404, { error: '公司不存在' });
      if (!canManage(me, c.id)) return json(res, 403, { error: '只有管理员能管理公司' });
      const b = await body(req);
      const nextName = b.name != null ? String(b.name).trim().slice(0, 40) : c.name;
      if (!nextName) return json(res, 400, { error: '公司名称不能为空' });
      const nextEnabled = b.enabled != null ? (b.enabled ? 1 : 0) : c.enabled;
      if (c.code === 'default' && !nextEnabled) return json(res, 400, { error: '默认公司不能停用' });
      if (c.id === sess.company_id && !nextEnabled) return json(res, 400, { error: '不能停用当前正在使用的公司，请先切换到其他公司' });
      reg.prepare('UPDATE companies SET name = ?, enabled = ? WHERE id = ?').run(nextName, nextEnabled, c.id);
      const updated = companyById(c.id);
      syncCompanyNameToDb(updated, nextName);
      if (c.enabled && !nextEnabled) {
        reg.prepare('DELETE FROM sessions WHERE company_id = ?').run(c.id);
        await stopCompany(updated);
      } else if (!c.enabled && nextEnabled) {
        const port = await nextPort(updated.id, updated.port);
        if (port !== updated.port) {
          reg.prepare('UPDATE companies SET port = ? WHERE id = ?').run(port, updated.id);
          updated.port = port;
        }
        startCompany(updated);
        if (!await waitCompany(updated.port)) return json(res, 500, { error: '公司已启用，但账套服务启动失败' });
      }
      return json(res, 200, { ok: true, companies: pubCoList(me.id) });
    }
    if (coMatch && req.method === 'DELETE') {
      if (!sess) return json(res, 401, { error: '登录已失效' });
      const me = reg.prepare('SELECT * FROM users WHERE id = ?').get(sess.user_id);
      const c = reg.prepare('SELECT * FROM companies WHERE code = ?').get(coMatch[1]);
      if (!c) return json(res, 404, { error: '公司不存在' });
      if (!me.admin && !canManage(me, c.id)) return json(res, 403, { error: '只有管理员能删除公司' });
      if (c.code === 'default') return json(res, 400, { error: '默认公司不能删除' });
      if (c.id === sess.company_id) return json(res, 400, { error: '不能删除当前正在使用的公司，请先切换到其他公司' });
      if (c.is_demo && c.enabled) {
        const st = await callCompanyDemoApi(c, me, 'GET', '/api/demo/status');
        if (st.status === 200 && st.data?.mixed) {
          return json(res, 409, {
            error: '检测到示例账套中存在您新增或修改的记录，已禁止直接删除以防误删。请先导出备份或将业务数据迁移至正式账套。',
            code: 'DEMO_MIXED_USER_DATA',
            mixedSummary: st.data.mixedSummary,
          });
        }
      }
      reg.prepare('UPDATE companies SET enabled = 0 WHERE id = ?').run(c.id);
      reg.prepare('DELETE FROM sessions WHERE company_id = ?').run(c.id);
      reg.prepare('DELETE FROM members WHERE company_id = ?').run(c.id);
      await stopCompany(c);
      reg.prepare('DELETE FROM companies WHERE id = ?').run(c.id);
      if (c.is_demo) {
        setPortalMeta('demo_ledger_state', 'cleared');
        setPortalMeta('demo_ledger_cleared_at', new Date().toISOString());
      }
      const safeBase = path.resolve(DATA_DIR, 'companies') + path.sep;
      const targetDir = path.resolve(c.dir);
      if (targetDir.startsWith(safeBase)) {
        try { fs.rmSync(targetDir, { recursive: true, force: true }); } catch (e) {}
      }
      return json(res, 200, { ok: true, companies: pubCoList(me.id) });
    }
    if (p === '/api/portal/users' && req.method === 'GET') {
      if (!sess) return json(res, 401, { error: '登录已失效' });
      const me = reg.prepare('SELECT * FROM users WHERE id = ?').get(sess.user_id);
      const mine = memberOf(me.id, sess.company_id);
      if (!me.admin && (!mine || mine.role !== 'admin')) return json(res, 403, { error: '只有管理员能查看全局成员' });
      const manageableCos = reg.prepare('SELECT * FROM companies ORDER BY created').all().filter(c => canManage(me, c.id));
      const companyRoles = {}, companyUsersMap = {};
      for (const c of manageableCos) {
        try { syncCompanyUsers(c, false); } catch (e) {}
        const info = companyRolesAndUsers(c);
        companyRoles[c.code] = info.roles;
        companyUsersMap[c.code] = info.usersByName;
      }
      const users = reg.prepare('SELECT id, username, name, admin FROM users ORDER BY created').all();
      const mems = reg.prepare('SELECT m.user_id, m.company_id, c.code, m.role FROM members m JOIN companies c ON c.id = m.company_id').all();
      const byU = {};
      for (const m of mems) {
        if (!canManage(me, m.company_id)) continue;
        (byU[m.user_id] ||= {})[m.code] = m.role;
      }
      const visibleUsers = me.admin ? users : users.filter(u => u.id === me.id || Object.keys(byU[u.id] || {}).length > 0);
      return json(res, 200, {
        companyRoles,
        users: visibleUsers.map(u => {
          const companies = byU[u.id] || {};
          const companyRoleIds = {}, companyRoleNames = {};
          for (const [code, r] of Object.entries(companies)) {
            const cu = (companyUsersMap[code] || {})[u.username];
            companyRoleIds[code] = cu ? cu.roleId : (r === 'admin' ? '__admin__' : '');
            companyRoleNames[code] = cu ? cu.roleName : (r === 'admin' ? '管理员' : '普通用户');
          }
          return { username: u.username, name: u.name || u.username, admin: !!u.admin, companies, companyRoleIds, companyRoleNames };
        }),
      });
    }
    if (p === '/api/portal/members/batch' && req.method === 'POST') {
      if (!sess) return json(res, 401, { error: '登录已失效' });
      const me = reg.prepare('SELECT * FROM users WHERE id = ?').get(sess.user_id);
      const mine = memberOf(me.id, sess.company_id);
      if (!me.admin && (!mine || mine.role !== 'admin')) return json(res, 403, { error: '只有管理员能分配账套权限' });
      const b = await body(req);
      const username = String(b.username || '').trim();
      if (!/^[a-zA-Z0-9_.-]{2,32}$/.test(username)) return json(res, 400, { error: '用户名只能是 2-32 位字母、数字、. _ -' });
      let user = userByName(username);
      const isNewUser = !user;
      if (isNewUser) {
        const pwd = String(b.password || '');
        if (pwd.length < MIN_PWD_LEN) return json(res, 400, { error: `新账号需要设置至少 ${MIN_PWD_LEN} 位密码` });
      }
      const roleMode = b.role === 'admin' ? 'admin' : b.role === 'user' ? 'user' : 'keep';
      const companyRoleMap = b.companyRoles && typeof b.companyRoles === 'object' ? b.companyRoles : {};
      const wantCodes = new Set(Array.isArray(b.companies) ? b.companies.map(x => String(x || '').trim()) : []);
      const allCos = reg.prepare('SELECT * FROM companies').all().filter(c => canManage(me, c.id));
      const plan = [];
      for (const c of allCos) {
        const prev = user ? memberOf(user.id, c.id) : null;
        const want = wantCodes.has(c.code);
        if (want) {
          const rawRoleId = companyRoleMap[c.code] != null ? String(companyRoleMap[c.code]).trim() : '';
          let targetRole = roleMode === 'keep' ? (prev ? prev.role : 'user') : roleMode;
          let targetRoleId = null;
          if (rawRoleId === '__admin__') {
            targetRole = 'admin';
          } else if (rawRoleId) {
            targetRole = 'user';
            targetRoleId = rawRoleId;
          }
          if (prev && prev.role === 'admin' && targetRole !== 'admin') {
            const admins = reg.prepare("SELECT COUNT(*) AS n FROM members WHERE company_id = ? AND role = 'admin'").get(c.id).n;
            if (admins <= 1) return json(res, 400, { error: `公司「${c.name}」至少要保留一个管理员` });
          }
          plan.push({ c, action: 'upsert', targetRole, targetRoleId, demoted: !!(prev && prev.role === 'admin' && targetRole !== 'admin') });
        } else if (prev) {
          if (prev.role === 'admin') {
            const admins = reg.prepare("SELECT COUNT(*) AS n FROM members WHERE company_id = ? AND role = 'admin'").get(c.id).n;
            if (admins <= 1) return json(res, 400, { error: `公司「${c.name}」至少要保留一个管理员` });
          }
          plan.push({ c, action: 'remove' });
        }
      }
      reg.exec('BEGIN IMMEDIATE');
      try {
        if (isNewUser) {
          const hp = hashPwd(String(b.password || ''));
          reg.prepare('INSERT INTO users (id, username, name, salt, hash, admin, created) VALUES (?,?,?,?,?,0,?)')
            .run(uid('gu'), username, String(b.name || '').trim() || username, hp.salt, hp.hash, new Date().toISOString());
          user = userByName(username);
        }
        for (const step of plan) {
          if (step.action === 'upsert') {
            reg.prepare('INSERT INTO members (user_id, company_id, role) VALUES (?,?,?) ON CONFLICT(user_id, company_id) DO UPDATE SET role = excluded.role').run(user.id, step.c.id, step.targetRole);
            if (step.demoted) reg.prepare('DELETE FROM sessions WHERE user_id = ? AND company_id = ?').run(user.id, step.c.id);
          } else {
            reg.prepare('DELETE FROM members WHERE user_id = ? AND company_id = ?').run(user.id, step.c.id);
            reg.prepare('DELETE FROM sessions WHERE user_id = ? AND company_id = ?').run(user.id, step.c.id);
          }
        }
        reg.exec('COMMIT');
      } catch (e) {
        try { reg.exec('ROLLBACK'); } catch (x) {}
        throw e;
      }
      for (const step of plan) {
        if (step.action === 'upsert') syncCompanyMember(step.c, user, step.targetRole, { revoke: step.demoted, roleId: step.targetRoleId });
        else syncCompanyMember(step.c, user, 'user', { disable: true, revoke: true });
      }
      return json(res, 200, { ok: true });
    }
    if (p === '/api/portal/members' && req.method === 'GET') {
      if (!sess) return json(res, 401, { error: '登录已失效' });
      const me = reg.prepare('SELECT * FROM users WHERE id = ?').get(sess.user_id);
      const c = companyByCode(String(url.searchParams.get('company') || ''));
      if (!c) return json(res, 404, { error: '公司不存在' });
      if (!canManage(me, c.id)) return json(res, 403, { error: '只有管理员能管理成员' });
      try { syncCompanyUsers(c, false); } catch (e) {}
      const info = companyRolesAndUsers(c);
      const rows = reg.prepare('SELECT u.username, u.name, m.role FROM members m JOIN users u ON u.id = m.user_id WHERE m.company_id = ? ORDER BY m.rowid').all(c.id);
      const enriched = rows.map(r => {
        const cu = info.usersByName[r.username];
        return {
          username: r.username,
          name: (cu && cu.name) || r.name || r.username,
          role: r.role,
          roleId: cu ? cu.roleId : (r.role === 'admin' ? '__admin__' : ''),
          roleName: cu ? cu.roleName : (r.role === 'admin' ? '管理员' : '普通用户'),
        };
      });
      return json(res, 200, { members: enriched, roles: info.roles });
    }
    if (p === '/api/portal/members' && req.method === 'POST') {
      if (!sess) return json(res, 401, { error: '登录已失效' });
      const me = reg.prepare('SELECT * FROM users WHERE id = ?').get(sess.user_id);
      const b = await body(req);
      const c = companyByCode(String(b.company || ''));
      if (!c) return json(res, 404, { error: '公司不存在' });
      if (!canManage(me, c.id)) return json(res, 403, { error: '只有管理员能管理成员' });
      const username = String(b.username || '').trim();
      if (!/^[a-zA-Z0-9_.-]{2,32}$/.test(username)) return json(res, 400, { error: '用户名只能是 2-32 位字母、数字、. _ -' });
      let user = userByName(username);
      if (!user) {
        const pwd = String(b.password || '');
        if (pwd.length < MIN_PWD_LEN) return json(res, 400, { error: `新账号需要设置至少 ${MIN_PWD_LEN} 位密码` });
        const p = hashPwd(pwd);
        reg.prepare('INSERT INTO users (id, username, name, salt, hash, admin, created) VALUES (?,?,?,?,?,0,?)')
          .run(uid('gu'), username, String(b.name || '').trim() || username, p.salt, p.hash, new Date().toISOString());
        user = userByName(username);
      }
      const rawRoleId = b.roleId != null ? String(b.roleId).trim() : '';
      const role = (rawRoleId === '__admin__' || b.role === 'admin') ? 'admin' : 'user';
      const roleId = role === 'admin' ? null : (rawRoleId || null);
      const prev = memberOf(user.id, c.id);
      if (prev && prev.role === 'admin' && role !== 'admin') {
        const admins = reg.prepare("SELECT COUNT(*) AS n FROM members WHERE company_id = ? AND role = 'admin'").get(c.id).n;
        if (admins <= 1) return json(res, 400, { error: '公司至少要保留一个管理员' });
      }
      reg.prepare('INSERT INTO members (user_id, company_id, role) VALUES (?,?,?) ON CONFLICT(user_id, company_id) DO UPDATE SET role = excluded.role').run(user.id, c.id, role);
      const demoted = !!(prev && prev.role === 'admin' && role !== 'admin');
      syncCompanyMember(c, user, role, { revoke: demoted, roleId });
      if (demoted) reg.prepare('DELETE FROM sessions WHERE user_id = ? AND company_id = ?').run(user.id, c.id);
      return json(res, 200, { ok: true });
    }
    if (p === '/api/portal/members' && req.method === 'DELETE') {
      if (!sess) return json(res, 401, { error: '登录已失效' });
      const me = reg.prepare('SELECT * FROM users WHERE id = ?').get(sess.user_id);
      const c = companyByCode(String(url.searchParams.get('company') || ''));
      if (!c) return json(res, 404, { error: '公司不存在' });
      if (!canManage(me, c.id)) return json(res, 403, { error: '只有管理员能管理成员' });
      const u = userByName(String(url.searchParams.get('username') || ''));
      if (!u) return json(res, 404, { error: '账号不存在' });
      const target = memberOf(u.id, c.id);
      if (target && target.role === 'admin') {
        const admins = reg.prepare("SELECT COUNT(*) AS n FROM members WHERE company_id = ? AND role = 'admin'").get(c.id).n;
        if (admins <= 1) return json(res, 400, { error: '公司至少要保留一个管理员' });
      }
      reg.prepare('DELETE FROM members WHERE user_id = ? AND company_id = ?').run(u.id, c.id);
      reg.prepare('DELETE FROM sessions WHERE user_id = ? AND company_id = ?').run(u.id, c.id);
      syncCompanyMember(c, u, 'user', { disable: true, revoke: true });
      return json(res, 200, { ok: true });
    }
    const mPubShort = /^\/(r|q)\/([^/]+)\/([^/]+)(\/.*)?$/.exec(p);
    if (mPubShort) {
      const kind = mPubShort[1], cCode = decodeURIComponent(mPubShort[2]), tok = mPubShort[3], rest = mPubShort[4] || '';
      const target = companyByCode(cCode);
      if (!target || !target.enabled) {
        const msg = '链接不存在或账套已停用';
        if ((req.headers.accept || '').includes('application/json') || url.searchParams.get('format') === 'json') return json(res, 404, { error: msg });
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        return res.end(`<!doctype html><meta charset="utf-8"><title>404</title><p style="font-family:system-ui;padding:24px">${msg}</p>`);
      }
      const mappedPath = kind === 'r' ? `/api/public/repair-intake/${tok}${rest}` : `/api/public/quote/${tok}${rest}`;
      req.url = mappedPath + url.search;
      return proxy(req, res, target, null, null, { 'x-xerp-company-code': target.code });
    }
    const company = sess ? companyById(sess.company_id) : null;
    if (p.startsWith('/api/')) {
      const mPubScoped = /^\/api\/public\/c\/([^/]+)(\/.*)$/.exec(p);
      if (mPubScoped) {
        const cCode = decodeURIComponent(mPubScoped[1]);
        const target = companyByCode(cCode);
        if (!target || !target.enabled) return json(res, 404, { error: '账套不存在或已停用' });
        req.url = '/api/public' + mPubScoped[2] + url.search;
        return proxy(req, res, target, null, null, { 'x-xerp-company-code': target.code });
      }
      if (p.startsWith('/api/public/') && url.searchParams.has('c')) {
        const cCode = String(url.searchParams.get('c') || '').trim();
        const target = cCode ? companyByCode(cCode) : null;
        if (!target || !target.enabled) return json(res, 404, { error: '账套不存在或已停用' });
        return proxy(req, res, target, null, null, { 'x-xerp-company-code': target.code });
      }
      if (p === '/api/ping' || p.startsWith('/api/public/')) return proxy(req, res, company || ensureDefaultCompany(), null, null, null);
      if (p.startsWith('/api/plugin/') || p === '/api/ecommerce/plugin-ping' || p === '/api/ecommerce/plugin-import') {
        const hAuth = String(req.headers.authorization || '');
        const rawTok = String(req.headers['x-plugin-token'] || (hAuth.startsWith('Bearer xerp_pt_') ? hAuth.slice(7) : '')).trim();
        let target = company || ensureDefaultCompany();
        if (rawTok.startsWith('xerp_pt_')) {
          const h = crypto.createHash('sha256').update(rawTok).digest('hex');
          for (const c of reg.prepare('SELECT * FROM companies WHERE enabled = 1').all()) {
            if (!fs.existsSync(path.join(c.dir, 'erp.db'))) continue;
            const db = companyDb(c);
            try {
              const row = db.prepare("SELECT value FROM meta WHERE key = 'settings'").get();
              const s = row ? JSON.parse(row.value) : {};
              if (Array.isArray(s.pluginTokens) && s.pluginTokens.some(t => !t.revoked && t.hash === h)) { target = c; break; }
            } catch {} finally { db.close(); }
          }
        }
        return proxy(req, res, target, null);
      }
      if (!sess || !company) return json(res, 401, { error: '登录已失效，请重新登录' });
      if(req.headers['x-xerp-company'] && req.headers['x-xerp-company']!==encodeURIComponent(company.code))
        return json(res,409,{error:'其他页面已切换公司，请刷新并确认当前公司后重试'});
      const me = reg.prepare('SELECT * FROM users WHERE id = ?').get(sess.user_id);
      const m = me && memberOf(me.id, company.id);
      if (!me || (!m && !me.admin)) {
        revokeCompanyToken(company, sess.company_token);
        reg.prepare('DELETE FROM sessions WHERE token = ?').run(sess.token);
        return json(res, 401, { error: '登录已失效，请重新登录' });
      }
      if (p === '/api/settings/network' && (req.method === 'GET' || req.method === 'PUT')) {
        if (!me.admin) return json(res, 403, { error: '仅全局管理员可查看或修改网络监听设置' });
        if (req.method === 'GET') return json(res, 200, portalNetworkStatus());
        const b = await body(req);
        if (typeof b.allowPublicIpv6 !== 'boolean') return json(res, 400, { error: 'allowPublicIpv6 必须是布尔值' });
        setPortalMeta('allowPublicIpv6', b.allowPublicIpv6 ? '1' : '0');
        log('管理员 ' + me.username + (b.allowPublicIpv6 ? ' 开启了公网 IPv6 监听（重启后生效）' : ' 关闭了公网 IPv6 监听（重启后生效）'));
        return json(res, 200, { ok: true, ...portalNetworkStatus() });
      }
      const syncAuth = req.method !== 'GET' && (p === '/api/users' || p.startsWith('/api/users/') || p === '/api/password' || (req.method==='DELETE'&&p.startsWith('/api/employees/')&&url.searchParams.get('delUser')==='1'));
      if (req.method === 'POST' && p === '/api/users') {
        const b = await body(req);
        const newUname = String(b.username || '').trim();
        const existingG = newUname ? userByName(newUname) : null;
        if (!me.admin && existingG && (existingG.admin || !memberOf(existingG.id, company.id))) {
          return json(res, 409, { error: '该用户名已存在于其他账套，请更换用户名或联系全局管理员添加成员' });
        }
        const rawBuf = Buffer.from(JSON.stringify(b), 'utf8');
        const headers = { ...req.headers, host: '127.0.0.1:' + company.port, authorization: 'Bearer ' + sess.company_token, 'content-type': 'application/json', 'content-length': String(rawBuf.length) };
        const pr = http.request({ host: '127.0.0.1', port: company.port, path: req.url, method: req.method, headers }, r => {
          if (r.statusCode >= 200 && r.statusCode < 300) { try { syncCompanyUsers(company, true, me, newUname); } catch (e) {} }
          res.writeHead(r.statusCode || 502, r.headers);
          r.pipe(res);
        });
        pr.on('error', () => { if (!res.headersSent) json(res, 502, { error: '账套服务未启动，请稍后重试' }); else res.end(); });
        return pr.end(rawBuf);
      }
      let targetUname = null;
      if (syncAuth) {
        if (p === '/api/password') targetUname = me.username;
        else if (p.startsWith('/api/users/')) {
          const uidSeg = decodeURIComponent(p.split('/')[3] || '');
          try {
            const cdb = companyDb(company);
            try { const row = cdb.prepare('SELECT username FROM users WHERE id = ?').get(uidSeg); if (row) targetUname = row.username; }
            finally { cdb.close(); }
          } catch (e) {}
        }
      }
      const syncSettings = req.method === 'PUT' && p === '/api/settings';
      const onOk = (syncAuth || syncSettings) ? () => {
        if (syncAuth) syncCompanyUsers(company, true, me, targetUname, sess.token);
        if (syncSettings) syncCompanyNameFromDb(company);
      } : null;
      return proxy(req, res, company, sess.company_token, onOk);
    }
    return proxy(req, res, ensureDefaultCompany(), null);
  } catch (e) {
    json(res, 500, { error: e.message || '服务器错误' });
  }
});

function resetAdminPassword(pwd) {
  if (!pwd || pwd.length < MIN_PWD_LEN) throw Error(`管理员密码长度不足（当前安全策略要求至少 ${MIN_PWD_LEN} 位），已保留初始化文件`);
  const p = hashPwd(pwd);
  const adm = userByName('admin');
  let changed = false, failed=false;
  if (adm) {
    reg.prepare('UPDATE users SET salt = ?, hash = ? WHERE id = ?').run(p.salt, p.hash, adm.id);
    reg.prepare('DELETE FROM sessions WHERE user_id = ?').run(adm.id);
    changed = true;
  }
  for (const c of reg.prepare('SELECT * FROM companies WHERE enabled = 1').all()) {
    if (!fs.existsSync(path.join(c.dir, 'erp.db'))) continue;
    const db = companyDb(c);
    try {
      const row = db.prepare("SELECT id FROM users WHERE username = 'admin' AND disabled = 0").get();
      if (row) {
        db.prepare('UPDATE users SET salt = ?, hash = ? WHERE id = ?').run(p.salt, p.hash, row.id);
        db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.id);
        changed = true;
      }
    } catch (e) { failed=true; log('重置账套管理员密码失败', c.code, e.message); }
    finally { db.close(); }
  }
  if(failed||!changed)throw Error('管理员密码未完全更新，请核对日志后重试，初始化文件已保留');
  if (changed) log('已按安装向导重置管理员 admin 密码');
}

function secureRemoveSecretPath(targetPath) {
  if (!targetPath || !fs.existsSync(targetPath)) return true;
  const zeroFile = fp => {
    try {
      const st = fs.lstatSync(fp);
      if (st.isFile() && st.size > 0 && st.size <= 1024 * 1024) {
        const fd = fs.openSync(fp, 'r+');
        try { fs.writeSync(fd, Buffer.alloc(st.size, 0), 0, st.size, 0); try { fs.fsyncSync(fd); } catch {} } finally { fs.closeSync(fd); }
      }
    } catch {}
    try { fs.unlinkSync(fp); } catch (e) { log('删除敏感临时文件失败', path.basename(fp), e.message); }
    return !fs.existsSync(fp);
  };
  try {
    const st = fs.lstatSync(targetPath);
    if (st.isDirectory()) {
      for (const ent of fs.readdirSync(targetPath, { withFileTypes: true })) {
        const child = path.join(targetPath, ent.name);
        if (ent.isDirectory()) secureRemoveSecretPath(child);
        else zeroFile(child);
      }
      fs.rmSync(targetPath, { recursive: true, force: true });
      return !fs.existsSync(targetPath);
    }
    return zeroFile(targetPath);
  } catch (e) {
    log('清理敏感临时路径失败', path.basename(targetPath), e.message);
    return !fs.existsSync(targetPath);
  }
}

async function boot() {
  if (fs.existsSync(RECOVERY_STATE_FILE)) {
    setupBlockedReason = '检测到未完成或失败的管理员密码恢复事务（.admin-recovery-state.json），已禁止启动服务以保护多账套数据一致性，请先完成回滚或检查备份';
    log(setupBlockedReason);
    setupBlocked = true;
    return listenPortal();
  }
  if (fs.existsSync(DEPLOYMENT_MIGRATION_STATE_FILE)) {
    setupBlockedReason = '检测到未完成或失败的部署身份迁移事务（.deployment-migration-state.json），已禁止启动服务以保护多账套一致性，请核对事务状态后恢复';
    log(setupBlockedReason);
    setupBlocked = true;
    return listenPortal();
  }
  // W6: 初始化/启动任何账套前先检查并清理残留 .recovery-tmp-* 目录；清理失败立即阻断启动（503）
  try {
    const tmpLeftover = [];
    for (const ent of fs.readdirSync(DATA_DIR, { withFileTypes: true })) {
      if (ent.name.startsWith('.recovery-tmp-')) {
        const full = path.join(DATA_DIR, ent.name);
        if (!secureRemoveSecretPath(full)) tmpLeftover.push(ent.name);
      }
    }
    if (tmpLeftover.length) {
      setupBlockedReason = '残留临时凭据目录清理失败，已禁止启动服务以免泄露敏感凭据';
      log(setupBlockedReason, tmpLeftover.join(', '));
      setupBlocked = true;
      return listenPortal();
    }
  } catch (e) {
    setupBlockedReason = '无法扫描或清理残留临时凭据目录，已禁止启动服务';
    log(setupBlockedReason, e.message);
    setupBlocked = true;
    return listenPortal();
  }
  const existingUserCount = reg.prepare('SELECT COUNT(*) AS n FROM users').get().n;
  const existingCompanyCount = reg.prepare('SELECT COUNT(*) AS n FROM companies').get().n;
  const hadLegacyStandaloneDb = fs.existsSync(path.join(DATA_DIR, 'erp.db'));
  const savedDemoState = getPortalMeta('demo_ledger_state', null);
  const isFreshPortalInstall = existingUserCount === 0 && existingCompanyCount === 0 && !hadLegacyStandaloneDb && !savedDemoState;
  const def = ensureDefaultCompany();
  if (!isPathInsidePortalRoot(def.dir)) {
    setupBlockedReason = '默认账套路径超出授权数据目录根目录，已禁止启动服务';
    log(setupBlockedReason, def.code);
    setupBlocked = true;
    return listenPortal();
  }
  if (existingUserCount > 0) {
    const enabled = reg.prepare('SELECT * FROM companies WHERE enabled = 1').all();
    const check = validatePortalLedgers(enabled, DATA_DIR, { requireExistingForEnabled: true });
    if (!check.ok) {
      setupBlockedReason = check.violations.map(v => v.reason).join('；') + '，已禁止启动服务以防数据不一致';
      log(setupBlockedReason);
      setupBlocked = true;
      return listenPortal();
    }
  }
  let adminPwd = '', pwdReadErr = false;
  const pwdFiles = [arg('admin-password-file'), path.join(DATA_DIR, 'admin-password'), path.join(DATA_DIR, 'admin-password.txt')];
  for (const f of pwdFiles) {
    if (f && fs.existsSync(f)) {
      try { adminPwd = fs.readFileSync(f, 'utf8').replace(/^\uFEFF/, '').replace(/[\r\n]+$/, ''); }
      catch (e) { pwdReadErr = true; log('读取管理员初始密码文件失败', path.basename(f), e.message); }
      break;
    }
  }
  if(pwdReadErr||(adminPwd.length<MIN_PWD_LEN&&pwdFiles.some(f=>f&&fs.existsSync(f)))){
    setupBlockedReason = '管理员密码文件无效，请联系管理员查看日志';
    log(`管理员密码文件无效（当前安全策略要求至少 ${MIN_PWD_LEN} 位），已保留密码文件并停止启动`);
    // Provide diagnostics without initializing any database or enabling login.
    setupBlocked=true;
    return listenPortal();
  }
  const initOk = initCompany(def, adminPwd);
  if(!initOk)throw Error('默认账套初始化失败，已保留密码文件');
  migrateDefaultUsers(def);
  if (adminPwd.length >= MIN_PWD_LEN) resetAdminPassword(adminPwd);
  // W6: 清理所有临时凭据文件及残留 .recovery-tmp-* 目录，任何清理失败立即阻断启动（503）
  if (!pwdReadErr && initOk) {
    const leftover = [];
    for (const f of new Set(pwdFiles.filter(Boolean))) {
      if (!fs.existsSync(f)) continue;
      if (!secureRemoveSecretPath(f)) leftover.push(path.basename(f));
    }
    try {
      for (const ent of fs.readdirSync(DATA_DIR, { withFileTypes: true })) {
        if (ent.name.startsWith('.recovery-tmp-')) {
          const full = path.join(DATA_DIR, ent.name);
          if (!secureRemoveSecretPath(full)) leftover.push(ent.name);
        }
      }
    } catch (e) {
      leftover.push('.recovery-tmp-scan-error');
    }
    if (leftover.length) {
      setupBlockedReason = '临时管理员密码文件或凭据目录清理失败，已禁止启动服务以免泄露敏感凭据';
      log(setupBlockedReason, leftover.join(', '));
      setupBlocked = true;
      return listenPortal();
    }
  }
  if (isFreshPortalInstall && process.env.XERP_NO_DEMO_LEDGER !== '1') {
    try {
      const demoId = uid('co');
      const demoDir = path.join(DATA_DIR, 'companies', 'demo');
      const demoPort = await nextPort(null, BASE_PORT + 1);
      reg.prepare('INSERT INTO companies (id, code, name, dir, port, enabled, is_demo, created) VALUES (?,?,?,?,?,1,1,?)')
        .run(demoId, 'demo', '示例账套', demoDir, demoPort, new Date().toISOString());
      const demoCo = companyById(demoId);
      const demoInitOk = initCompany(demoCo, '', { isDemo: true });
      if (demoInitOk) {
        syncUserHashesToCompany(demoCo);
        setPortalMeta('demo_ledger_state', 'active');
        setPortalMeta('demo_ledger_code', 'demo');
        setPortalMeta('demo_ledger_initialized_at', new Date().toISOString());
        log('首次安装：已创建独立「示例账套」（正式账套保持干净为空）');
      } else {
        reg.prepare('DELETE FROM companies WHERE id = ?').run(demoId);
        setPortalMeta('demo_ledger_state', 'init_failed');
        log('首次安装：示例账套初始化失败，正式账套正常运行');
      }
    } catch (e) {
      log('首次安装：创建示例账套异常（正式账套不受影响）', e.message);
    }
  } else if (!savedDemoState) {
    setPortalMeta('demo_ledger_state', 'existing_skipped');
  }
  const enabledAll = reg.prepare('SELECT * FROM companies WHERE enabled = 1').all();
  const postCheck = validatePortalLedgers(enabledAll, DATA_DIR, { requireExistingForEnabled: false });
  if (!postCheck.ok) {
    setupBlockedReason = postCheck.violations.map(v => v.reason).join('；') + '，已禁止启动服务';
    log(setupBlockedReason);
    setupBlocked = true;
    return listenPortal();
  }
  for (const c of enabledAll) {
    if (c.id !== def.id && !fs.existsSync(path.join(c.dir, 'erp.db'))) initCompany(c);
    if (!fs.existsSync(path.join(c.dir, 'erp.db'))) {
      setupBlockedReason = `已启用账套 [${c.code}] 数据库文件缺失，已禁止启动服务以防数据不一致`;
      log(setupBlockedReason);
      setupBlocked = true;
      return listenPortal();
    }
    const port = await nextPort(c.id, c.port);
    if (port !== c.port) {
      reg.prepare('UPDATE companies SET port = ? WHERE id = ?').run(port, c.id);
      c.port = port;
    }
    startCompany(c);
    const ready = await waitCompany(c.port);
    if (!ready) {
      setupBlockedReason = `已启用账套 [${c.code}] 启动超时或未就绪，已阻断对外服务`;
      log(setupBlockedReason);
      setupBlocked = true;
      return listenPortal();
    }
    syncCompanyUsers(c, false);
  }
  listenPortal();
}
function listenPortal(){
  // 默认仅监听 IPv4（0.0.0.0），不暴露公网 IPv6；仅在管理员显式开启或指定 --host/ERP_HOST 时监听 ::
  let listenHost = EXPLICIT_HOST || (getAllowPublicIpv6() ? '::' : '0.0.0.0');
  activeListenHost = listenHost;
  server.on('error', e => {
    if (!EXPLICIT_HOST && listenHost === '::' && ['EAFNOSUPPORT', 'EADDRNOTAVAIL', 'EINVAL'].includes(e.code)) {
      log('本机没有启用 IPv6，网关改为只监听 IPv4');
      listenHost = '0.0.0.0';
      activeListenHost = listenHost;
      return server.listen(PORT, listenHost);
    }
    log(e.code === 'EADDRINUSE' ? `启动失败：网关端口 ${PORT} 已被占用` : '启动失败：' + e.message);
    process.exit(1);
  });
  server.listen(PORT, listenHost, () => {
    activeListenHost = listenHost;
    log('x.erp 网关已启动（' + (listenHost === '::' ? 'IPv4/IPv6 双栈，公网 IPv6 已开启' : '仅 IPv4 ' + listenHost + '，公网 IPv6 已关闭') + '），端口 ' + PORT + '，账套端口从 ' + BASE_PORT + ' 起');
  });
}
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  try {
    process.on(sig, () => {
      log('网关停止');
      stopChildren();
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 1000).unref();
    });
  } catch (e) {}
}
boot().catch(e => { log('启动失败：' + e.message); process.exit(1); });
