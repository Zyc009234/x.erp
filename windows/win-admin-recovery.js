'use strict';

// x.erp Windows 安装器：保留数据恢复管理员密码（纯本机离线 CLI，零远程接口）
// 仅在停服后由安装器以本机 Windows 管理员权限调用，密码仅通过 stdin 传入，严禁通过命令行参数传密或写入日志。

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { DatabaseSync } = require('node:sqlite');

let parseMinPwdLen;
try {
  ({ parseMinPwdLen } = require('./security-config.js'));
} catch {
  ({ parseMinPwdLen } = require('../src/security-config.js'));
}

const RECOVERY_MIN_PWD_FLOOR = 12;
const FORBIDDEN_ARGV_FLAGS = ['--password', '-p', '--new-password'];

function getRecoveryMinPwdLen(env = process.env) {
  return Math.max(RECOVERY_MIN_PWD_FLOOR, parseMinPwdLen(env));
}

function hashPwd(pwd, salt = crypto.randomBytes(16).toString('hex')) {
  return { salt, hash: crypto.scryptSync(String(pwd), salt, 64).toString('hex') };
}

function checkPwd(userRow, pwd) {
  if (!userRow || !userRow.salt || !userRow.hash) return false;
  const a = Buffer.from(hashPwd(pwd, userRow.salt).hash, 'hex');
  const b = Buffer.from(String(userRow.hash), 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

class RecoveryError extends Error {
  constructor(code, message, extra = {}) {
    super(message);
    this.name = 'RecoveryError';
    this.code = code;
    this.rolledBack = !!extra.rolledBack;
    this.backupDir = extra.backupDir || '';
    this.exitCode = extra.exitCode || 1;
  }
}

function safeTimestamp() {
  const d = new Date();
  const pad = (n, l = 2) => String(n).padStart(l, '0');
  return (
    d.getFullYear() +
    pad(d.getMonth() + 1) +
    pad(d.getDate()) +
    '-' +
    pad(d.getHours()) +
    pad(d.getMinutes()) +
    pad(d.getSeconds()) +
    '-' +
    pad(d.getMilliseconds(), 3)
  );
}

function sha256File(filePath) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(filePath));
  return h.digest('hex');
}

function sqlQuote(str) {
  return "'" + String(str).replace(/'/g, "''") + "'";
}

function tableExists(db, name) {
  const row = db.prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  return !!(row && row.ok);
}

function checkIntegrity(db, quick = false) {
  const pragma = quick ? 'PRAGMA integrity_check(1)' : 'PRAGMA integrity_check';
  const rows = db.prepare(pragma).all();
  if (!rows.length) return { ok: false, message: '空校验结果' };
  const msgs = rows.map(r => String(Object.values(r)[0] || ''));
  const ok = msgs.length === 1 && msgs[0].toLowerCase() === 'ok';
  return { ok, message: ok ? 'ok' : msgs.slice(0, 3).join('; ') };
}

function discoverLedgerFiles(dataDir) {
  const resolved = path.resolve(dataDir);
  const registryPath = path.join(resolved, 'registry.db');
  const rootDbPath = path.join(resolved, 'erp.db');
  const companiesDir = path.join(resolved, 'companies');
  const diskCompanies = [];
  if (fs.existsSync(companiesDir)) {
    try {
      for (const ent of fs.readdirSync(companiesDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const p = path.join(companiesDir, ent.name, 'erp.db');
        if (fs.existsSync(p)) diskCompanies.push({ code: ent.name, dbPath: p });
      }
    } catch {
      // handled later during permission checks
    }
  }
  return {
    dataDir: resolved,
    registryPath,
    hasRegistry: fs.existsSync(registryPath),
    rootDbPath,
    hasRootDb: fs.existsSync(rootDbPath),
    diskCompanies,
  };
}

function readLedgerSnapshot(ledger) {
  const info = {
    code: ledger.code,
    name: ledger.name || ledger.code,
    dir: ledger.dir,
    dbPath: ledger.dbPath,
    enabled: !!ledger.enabled,
    legacy: !!ledger.legacy,
    orphan: !!ledger.orphan,
    exists: fs.existsSync(ledger.dbPath),
    integrityOk: true,
    error: '',
    users: [],
    sessionsByUserId: {},
  };
  if (!info.exists) return info;

  let db;
  try {
    db = new DatabaseSync(info.dbPath, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 3000;');
    const ic = checkIntegrity(db, false);
    info.integrityOk = ic.ok;
    if (!ic.ok) info.error = `数据库完整性校验失败: ${ic.message}`;

    if (tableExists(db, 'meta')) {
      const sRow = db.prepare("SELECT value FROM meta WHERE key = 'settings'").get();
      if (sRow && sRow.value) {
        try {
          const parsed = JSON.parse(sRow.value);
          const cname = String(parsed.company || '').trim();
          if (cname && (!ledger.name || ledger.name === ledger.code)) info.name = cname;
        } catch {}
      }
    }
    if (tableExists(db, 'users')) {
      info.users = db
        .prepare('SELECT id, username, name, role, disabled FROM users ORDER BY rowid')
        .all()
        .map(u => ({
          id: String(u.id),
          username: String(u.username),
          name: String(u.name || u.username),
          role: String(u.role || 'user'),
          disabled: Number(u.disabled) !== 0 ? 1 : 0,
        }));
    }
    if (tableExists(db, 'sessions')) {
      const rows = db.prepare('SELECT user_id, COUNT(*) AS n FROM sessions GROUP BY user_id').all();
      for (const r of rows) info.sessionsByUserId[String(r.user_id)] = Number(r.n) || 0;
    }
  } catch (e) {
    info.integrityOk = false;
    info.error = `读取账套数据库失败: ${e.message}`;
  } finally {
    try { if (db) db.close(); } catch {}
  }
  return info;
}

function inspectDataDir(dataDir, opts = {}) {
  const minPwdLen = getRecoveryMinPwdLen(opts.env || process.env);
  const disc = discoverLedgerFiles(dataDir);
  if (!disc.hasRegistry && !disc.hasRootDb && disc.diskCompanies.length === 0) {
    return {
      ok: true,
      hasExistingData: false,
      mode: 'fresh',
      dataDir: disc.dataDir,
      minPwdLen,
      defaultUsername: '',
      activeAdmins: [],
      disabledAdmins: [],
      ledgers: [],
      integrityOk: true,
      errors: [],
    };
  }

  const errors = [];
  let registryInfo = null;
  const rawLedgers = [];
  const seenDbPaths = new Set();

  if (disc.hasRegistry) {
    let reg;
    try {
      reg = new DatabaseSync(disc.registryPath, { readOnly: true });
      reg.exec('PRAGMA busy_timeout = 3000;');
      const ic = checkIntegrity(reg, false);
      if (!ic.ok) errors.push(`registry.db 完整性校验失败: ${ic.message}`);
      const companies = tableExists(reg, 'companies')
        ? reg.prepare('SELECT id, code, name, dir, enabled FROM companies ORDER BY created, rowid').all()
        : [];
      const regUsers = tableExists(reg, 'users')
        ? reg.prepare('SELECT id, username, name, admin FROM users ORDER BY created, rowid').all()
        : [];
      const regSessionsByUser = {};
      if (tableExists(reg, 'sessions')) {
        for (const r of reg.prepare('SELECT user_id, COUNT(*) AS n FROM sessions GROUP BY user_id').all()) {
          regSessionsByUser[String(r.user_id)] = Number(r.n) || 0;
        }
      }
      registryInfo = {
        dbPath: disc.registryPath,
        integrityOk: ic.ok,
        error: ic.ok ? '' : `registry.db 完整性校验失败: ${ic.message}`,
        users: regUsers.map(u => ({
          id: String(u.id),
          username: String(u.username),
          name: String(u.name || u.username),
          admin: Number(u.admin) !== 0 ? 1 : 0,
        })),
        sessionsByUserId: regSessionsByUser,
      };
      for (const c of companies) {
        const code = String(c.code || '');
        const rawDir = String(c.dir || '');
        let dbPath = rawDir ? path.join(rawDir, 'erp.db') : '';
        if (!dbPath || !fs.existsSync(dbPath)) {
          const fallback = code === 'default'
            ? disc.rootDbPath
            : path.join(disc.dataDir, 'companies', code, 'erp.db');
          if (fs.existsSync(fallback)) dbPath = fallback;
        }
        const resolvedDb = dbPath ? path.resolve(dbPath) : '';
        if (resolvedDb) seenDbPaths.add(resolvedDb);
        rawLedgers.push({
          code,
          name: String(c.name || code),
          dir: resolvedDb ? path.dirname(resolvedDb) : rawDir,
          dbPath: resolvedDb,
          enabled: Number(c.enabled) !== 0,
          legacy: false,
          orphan: false,
        });
      }
    } catch (e) {
      const msg = `读取 registry.db 失败: ${e.message}`;
      errors.push(msg);
      registryInfo = {
        dbPath: disc.registryPath,
        integrityOk: false,
        error: msg,
        users: [],
        sessionsByUserId: {},
      };
    } finally {
      try { if (reg) reg.close(); } catch {}
    }
  } else if (disc.hasRootDb) {
    seenDbPaths.add(path.resolve(disc.rootDbPath));
    rawLedgers.push({
      code: 'default',
      name: '默认公司',
      dir: disc.dataDir,
      dbPath: path.resolve(disc.rootDbPath),
      enabled: true,
      legacy: true,
      orphan: false,
    });
  }

  for (const dc of disc.diskCompanies) {
    const rp = path.resolve(dc.dbPath);
    if (seenDbPaths.has(rp)) continue;
    seenDbPaths.add(rp);
    rawLedgers.push({
      code: dc.code,
      name: dc.code,
      dir: path.dirname(rp),
      dbPath: rp,
      enabled: false,
      legacy: false,
      orphan: true,
    });
  }

  const ledgers = rawLedgers.map(readLedgerSnapshot);
  for (const l of ledgers) {
    if (l.exists && !l.integrityOk && l.error) errors.push(`[${l.code}] ${l.error}`);
  }

  const mode = disc.hasRegistry ? 'portal' : 'legacy';
  const activeAdmins = [];
  const disabledAdmins = [];
  const disabledSeen = new Set();

  if (mode === 'legacy') {
    const mainLedger = ledgers.find(l => l.legacy) || ledgers[0];
    if (mainLedger) {
      for (const u of mainLedger.users) {
        if (u.role !== 'admin') continue;
        if (u.disabled) {
          disabledAdmins.push({ username: u.username, name: u.name, ledgers: [mainLedger.code] });
          disabledSeen.add(u.username);
        } else {
          activeAdmins.push({
            username: u.username,
            name: u.name,
            isGlobalAdmin: false,
            affectedLedgers: [mainLedger.code],
            disabledLedgers: [],
            nonAdminLedgers: [],
            sessionCount: mainLedger.sessionsByUserId[u.id] || 0,
          });
        }
      }
    }
  } else if (registryInfo) {
    for (const gu of registryInfo.users) {
      if (!gu.admin) continue;
      const activeLedgers = [];
      const disabledLedgers = [];
      const nonAdminLedgers = [];
      let sessionCount = registryInfo.sessionsByUserId[gu.id] || 0;
      for (const l of ledgers) {
        if (!l.exists) continue;
        const row = l.users.find(u => u.username === gu.username);
        if (!row) continue;
        sessionCount += l.sessionsByUserId[row.id] || 0;
        if (row.disabled) disabledLedgers.push(l.code);
        else if (row.role === 'admin') activeLedgers.push(l.code);
        else nonAdminLedgers.push(l.code);
      }
      if (disabledLedgers.length > 0 && activeLedgers.length === 0) {
        disabledAdmins.push({ username: gu.username, name: gu.name, ledgers: disabledLedgers });
        disabledSeen.add(gu.username);
      } else {
        activeAdmins.push({
          username: gu.username,
          name: gu.name,
          isGlobalAdmin: true,
          affectedLedgers: ['registry', ...activeLedgers],
          disabledLedgers,
          nonAdminLedgers,
          sessionCount,
        });
      }
    }
    // 补充账套内单独存在的禁用管理员（方便明确展示，绝不隐式启用）
    for (const l of ledgers) {
      if (!l.exists) continue;
      for (const u of l.users) {
        if (u.role === 'admin' && u.disabled && !disabledSeen.has(u.username)) {
          disabledSeen.add(u.username);
          const allDis = ledgers
            .filter(x => x.exists && x.users.some(y => y.username === u.username && y.disabled))
            .map(x => x.code);
          disabledAdmins.push({ username: u.username, name: u.name, ledgers: allDis });
        }
      }
    }
  }

  const defaultUsername = activeAdmins.some(a => a.username === 'admin')
    ? 'admin'
    : (activeAdmins[0]?.username || '');

  const integrityOk = errors.length === 0 && (registryInfo ? registryInfo.integrityOk : true) && ledgers.every(l => !l.exists || l.integrityOk);

  return {
    ok: integrityOk && activeAdmins.length > 0,
    hasExistingData: true,
    mode,
    dataDir: disc.dataDir,
    minPwdLen,
    defaultUsername,
    activeAdmins,
    disabledAdmins,
    ledgers: ledgers.map(l => ({
      code: l.code,
      name: l.name,
      dbPath: l.dbPath,
      enabled: l.enabled,
      legacy: l.legacy,
      orphan: l.orphan,
      exists: l.exists,
      integrityOk: l.integrityOk,
      error: l.error,
    })),
    integrityOk,
    errors,
    _internal: {
      registryPath: disc.hasRegistry ? disc.registryPath : '',
      registryInfo,
      fullLedgers: ledgers,
    },
  };
}

function publicInspectResult(result) {
  const { _internal, ...pub } = result;
  pub.ledgers = (pub.ledgers || []).map(({ dbPath, ...rest }) => rest);
  return pub;
}

function checkLocalAdminPrivilege(opts = {}) {
  if (typeof opts.isPrivileged === 'boolean') return opts.isPrivileged;
  if (process.env.XERP_RECOVERY_SIMULATE_NON_ADMIN === '1') return false;
  if (process.platform === 'win32') {
    try {
      const out = execFileSync('whoami', ['/groups'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
      if (out.includes('S-1-5-18')) return true;
      // Builtin Administrators (S-1-5-32-544) enabled group
      if (/S-1-5-32-544/i.test(out) && !/S-1-5-32-544[^\r\n]*Deny/i.test(out)) return true;
    } catch {}
    try {
      execFileSync('net', ['session'], { stdio: ['ignore', 'ignore', 'ignore'] });
      return true;
    } catch {
      return false;
    }
  }
  if (opts.requirePrivilegeCheck) return false;
  return true;
}

function isServiceRunning(opts = {}) {
  if (typeof opts.serviceRunning === 'boolean') return opts.serviceRunning;
  if (process.platform === 'win32' && opts.appDir) {
    const cleanDir = path.resolve(opts.appDir).replace(/'/g, "''");
    const cmd = `Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.ProcessId -ne ${process.pid} -and $_.ExecutablePath -and $_.ExecutablePath.StartsWith('${cleanDir}', [StringComparison]::OrdinalIgnoreCase) } | Select-Object -First 1 -ExpandProperty ProcessId`;
    try {
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      return !!out;
    } catch {
      return false;
    }
  }
  return false;
}

function verifyServiceAndPermissions(inspection, opts = {}) {
  if (isServiceRunning(opts)) {
    throw new RecoveryError('SERVICE_RUNNING', '检测到 x.erp 服务仍在运行，请先停止服务后再执行管理员密码恢复');
  }
  const dataDir = inspection.dataDir;
  const checkRW = (target, label) => {
    try {
      fs.accessSync(target, fs.constants.R_OK | fs.constants.W_OK);
    } catch (e) {
      throw new RecoveryError('PERMISSION_DENIED', `缺少读写权限（${label}）: ${e.message}`);
    }
  };
  checkRW(dataDir, '数据目录');
  const backupRoot = path.join(dataDir, 'backups');
  if (fs.existsSync(backupRoot)) checkRW(backupRoot, '备份目录');

  const dbTargets = [];
  if (inspection._internal.registryPath) {
    dbTargets.push({ key: 'registry', code: 'registry', livePath: inspection._internal.registryPath });
  }
  for (const l of inspection._internal.fullLedgers) {
    if (l.exists) dbTargets.push({ key: `company-${l.code}`, code: l.code, livePath: l.dbPath });
  }

  for (const t of dbTargets) {
    checkRW(path.dirname(t.livePath), `${t.code} 目录`);
    checkRW(t.livePath, `${t.code} 数据库`);
    let db;
    try {
      db = new DatabaseSync(t.livePath);
      db.exec('PRAGMA busy_timeout = 1500;');
      const ic = checkIntegrity(db, false);
      if (!ic.ok) {
        throw new RecoveryError('DB_CORRUPT', `数据库 [${t.code}] 完整性校验失败: ${ic.message}`);
      }
      db.exec('BEGIN IMMEDIATE;');
      db.exec('ROLLBACK;');
    } catch (e) {
      if (e instanceof RecoveryError) throw e;
      if (/locked|busy/i.test(String(e.message || ''))) {
        throw new RecoveryError('DB_LOCKED', `数据库 [${t.code}] 当前被占用锁定，请确认服务已完全停止: ${e.message}`);
      }
      throw new RecoveryError('DB_CHECK_FAILED', `数据库 [${t.code}] 预检失败: ${e.message}`);
    } finally {
      try { if (db) db.close(); } catch {}
    }
  }
  return dbTargets;
}

function createConsistentBackup(dbTargets, dataDir, meta) {
  const backupRoot = path.join(dataDir, 'backups');
  fs.mkdirSync(backupRoot, { recursive: true });
  const backupDir = path.join(backupRoot, `admin-recovery-${safeTimestamp()}-${crypto.randomBytes(2).toString('hex')}`);
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });

  const files = [];
  for (const t of dbTargets) {
    const safeFile = t.key.replace(/[^A-Za-z0-9_.-]/g, '_') + '.db';
    const backupPath = path.join(backupDir, safeFile);
    let db;
    try {
      db = new DatabaseSync(t.livePath);
      db.exec('PRAGMA busy_timeout = 3000;');
      try { db.exec('PRAGMA wal_checkpoint(TRUNCATE);'); } catch {}
      db.exec(`VACUUM INTO ${sqlQuote(backupPath)};`);
    } finally {
      try { if (db) db.close(); } catch {}
    }
    let verifyDb;
    try {
      verifyDb = new DatabaseSync(backupPath, { readOnly: true });
      const ic = checkIntegrity(verifyDb, false);
      if (!ic.ok) {
        throw new RecoveryError('BACKUP_VERIFY_FAILED', `备份文件 [${t.code}] 完整性校验失败: ${ic.message}`);
      }
    } finally {
      try { if (verifyDb) verifyDb.close(); } catch {}
    }
    const stat = fs.statSync(backupPath);
    files.push({
      key: t.key,
      code: t.code,
      livePath: t.livePath,
      backupPath,
      sha256: sha256File(backupPath),
      bytes: stat.size,
    });
  }

  const manifest = {
    createdAt: new Date().toISOString(),
    username: meta.username,
    actor: meta.actor,
    mode: meta.mode,
    files,
  };
  fs.writeFileSync(path.join(backupDir, 'manifest.json'), JSON.stringify(manifest, null, 2), { encoding: 'utf8', mode: 0o600 });
  return { backupDir, manifest };
}

function rollbackAll(manifest) {
  if (!manifest || !Array.isArray(manifest.files)) return false;
  let allOk = true;
  for (const f of manifest.files) {
    try {
      if (!fs.existsSync(f.backupPath)) { allOk = false; continue; }
      const bHash = sha256File(f.backupPath);
      if (bHash !== f.sha256) { allOk = false; continue; }
      for (const suffix of ['-wal', '-shm']) {
        const side = f.livePath + suffix;
        if (fs.existsSync(side)) {
          try { fs.unlinkSync(side); } catch {}
        }
      }
      const tmpRestore = f.livePath + '.rollback-tmp';
      fs.copyFileSync(f.backupPath, tmpRestore);
      const rHash = sha256File(tmpRestore);
      if (rHash !== f.sha256) {
        try { fs.unlinkSync(tmpRestore); } catch {}
        allOk = false;
        continue;
      }
      fs.renameSync(tmpRestore, f.livePath);
      const verifyDb = new DatabaseSync(f.livePath, { readOnly: true });
      try {
        const ic = checkIntegrity(verifyDb, false);
        if (!ic.ok) allOk = false;
      } finally {
        verifyDb.close();
      }
    } catch {
      allOk = false;
    }
  }
  return allOk;
}

function clearMustChangePwd(db, userId) {
  if (!tableExists(db, 'meta')) return;
  const row = db.prepare("SELECT value FROM meta WHERE key = 'mustChangePwdUsers'").get();
  if (!row || !row.value) return;
  try {
    const map = JSON.parse(row.value) || {};
    if (map && Object.prototype.hasOwnProperty.call(map, userId)) {
      delete map[userId];
      db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('mustChangePwdUsers', ?)").run(JSON.stringify(map));
    }
  } catch {}
}

function writeAuditEntry(db, username, action, detail) {
  if (!tableExists(db, 'audit')) return;
  db.prepare('INSERT INTO audit (time, username, action, detail, ip) VALUES (?, ?, ?, ?, ?)')
    .run(new Date().toISOString(), username, action, String(detail).slice(0, 300), 'local-installer');
}

function applyAdminRecovery(options = {}) {
  const dataDir = path.resolve(String(options.dataDir || ''));
  const targetUsername = String(options.username || '').trim();
  const password = options.password === undefined || options.password === null ? '' : String(options.password);
  const actor = String(options.actor || 'local-admin').trim() || 'local-admin';
  const env = options.env || process.env;
  const minPwdLen = getRecoveryMinPwdLen(env);

  if (!dataDir) {
    throw new RecoveryError('INVALID_DATA_DIR', '未指定数据目录');
  }
  if (!checkLocalAdminPrivilege(options)) {
    throw new RecoveryError('NOT_LOCAL_ADMIN', '仅本机 Windows 管理员可执行保留数据恢复管理员密码', { exitCode: 5 });
  }
  if (options.confirmLocalAdmin !== true) {
    throw new RecoveryError('CONFIRMATION_REQUIRED', '必须显式确认本机管理员身份及会话失效提示后才能执行恢复');
  }
  if (!targetUsername) {
    throw new RecoveryError('TARGET_REQUIRED', '未指定要恢复的管理员账号');
  }
  if (password.trim().length === 0 || password.length < minPwdLen) {
    throw new RecoveryError('WEAK_PASSWORD', `新管理员密码长度不足或全为空白（当前安全策略要求至少 ${minPwdLen} 位）`);
  }

  const inspection = inspectDataDir(dataDir, { env });
  if (!inspection.hasExistingData) {
    throw new RecoveryError('NO_EXISTING_DATA', '未检测到已有业务数据，无需执行恢复');
  }
  if (!inspection.integrityOk) {
    throw new RecoveryError('DB_CORRUPT', `现有数据库完整性异常：${inspection.errors.join('；')}`);
  }

  // 校验目标管理员资格与禁用规则（绝不隐式重新启用禁用账号）
  if (inspection.mode === 'legacy') {
    const mainLedger = inspection._internal.fullLedgers.find(l => l.legacy) || inspection._internal.fullLedgers[0];
    const row = mainLedger ? mainLedger.users.find(u => u.username === targetUsername) : null;
    if (!row) throw new RecoveryError('TARGET_NOT_FOUND', `未找到管理员账号: ${targetUsername}`);
    if (row.role !== 'admin') throw new RecoveryError('TARGET_NOT_ADMIN', `账号 ${targetUsername} 不是管理员，不允许通过安装器重置`);
    if (row.disabled) throw new RecoveryError('TARGET_DISABLED', `目标管理员账号 ${targetUsername} 已禁用，安装器不会隐式重新启用禁用账号`);
  } else {
    const regInfo = inspection._internal.registryInfo;
    const gRow = regInfo ? regInfo.users.find(u => u.username === targetUsername) : null;
    if (!gRow) throw new RecoveryError('TARGET_NOT_FOUND', `未在全局账号表中找到账号: ${targetUsername}`);
    if (!gRow.admin) throw new RecoveryError('TARGET_NOT_ADMIN', `账号 ${targetUsername} 不是全局管理员，不允许通过安装器重置`);
    const isDisabledAll = inspection.disabledAdmins.some(a => a.username === targetUsername)
      && !inspection.activeAdmins.some(a => a.username === targetUsername);
    if (isDisabledAll) {
      throw new RecoveryError('TARGET_DISABLED', `目标管理员账号 ${targetUsername} 在所有账套中均已禁用，安装器不会隐式重新启用禁用账号`);
    }
  }

  // 停服、读写权限、锁与完整完整性预检
  const dbTargets = verifyServiceAndPermissions(inspection, options);

  // 一致性备份
  const { backupDir, manifest } = createConsistentBackup(dbTargets, dataDir, {
    username: targetUsername,
    actor,
    mode: inspection.mode,
  });

  const { salt, hash } = hashPwd(password);
  const affectedLedgers = [];
  const skippedDisabledLedgers = [];
  const updatedActiveLedgerPaths = [];
  let revokedSessions = 0;

  try {
    // 1. 多账套全局注册库
    if (inspection.mode === 'portal' && inspection._internal.registryPath) {
      const reg = new DatabaseSync(inspection._internal.registryPath);
      try {
        reg.exec('PRAGMA busy_timeout = 3000;');
        reg.exec('BEGIN IMMEDIATE;');
        const uRow = reg.prepare('SELECT id, admin FROM users WHERE username = ?').get(targetUsername);
        if (!uRow || Number(uRow.admin) === 0) {
          throw new RecoveryError('TARGET_NOT_ADMIN', `全局管理员账号状态异常: ${targetUsername}`);
        }
        reg.prepare('UPDATE users SET salt = ?, hash = ? WHERE id = ?').run(salt, hash, uRow.id);
        if (tableExists(reg, 'sessions')) {
          const info = reg.prepare('DELETE FROM sessions WHERE user_id = ?').run(uRow.id);
          revokedSessions += Number(info.changes) || 0;
        }
        reg.exec('CREATE TABLE IF NOT EXISTS portal_meta (key TEXT PRIMARY KEY, value TEXT);');
        reg.prepare("INSERT OR REPLACE INTO portal_meta (key, value) VALUES ('lastAdminRecovery', ?)").run(
          JSON.stringify({
            time: new Date().toISOString(),
            username: targetUsername,
            actor,
            backupDir,
          })
        );
        reg.exec('COMMIT;');
        affectedLedgers.push('registry');
      } catch (e) {
        try { reg.exec('ROLLBACK;'); } catch {}
        throw e;
      } finally {
        reg.close();
      }
    }

    // 2. 各账套数据库
    for (const ledger of inspection._internal.fullLedgers) {
      if (!ledger.exists) continue;
      if (options.faultInjectOnLedgerCode && options.faultInjectOnLedgerCode === ledger.code) {
        throw new Error(`SIMULATED_LEDGER_FAILURE:${ledger.code}`);
      }
      const db = new DatabaseSync(ledger.dbPath);
      let wrote = false;
      try {
        db.exec('PRAGMA busy_timeout = 3000;');
        db.exec('BEGIN IMMEDIATE;');
        if (!tableExists(db, 'users')) {
          db.exec('ROLLBACK;');
          continue;
        }
        const row = db.prepare('SELECT id, role, disabled FROM users WHERE username = ?').get(targetUsername);
        if (!row) {
          db.exec('ROLLBACK;');
          continue;
        }
        if (Number(row.disabled) !== 0) {
          // 禁用账号：绝不重新启用、绝不修改 salt/hash，仅清理残留会话
          let cleaned = 0;
          if (tableExists(db, 'sessions')) {
            const r = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.id);
            cleaned = Number(r.changes) || 0;
            revokedSessions += cleaned;
          }
          if (cleaned > 0) {
            writeAuditEntry(db, targetUsername, '安装器重置管理员密码跳过禁用账号', `本机管理员(${actor})重置时保持禁用状态不变，已清理残留会话`);
            db.exec('COMMIT;');
            wrote = true;
          } else {
            db.exec('ROLLBACK;');
          }
          skippedDisabledLedgers.push(ledger.code);
          continue;
        }
        if (String(row.role) === 'admin') {
          db.prepare("UPDATE users SET salt = ?, hash = ? WHERE id = ? AND role = 'admin' AND disabled = 0")
            .run(salt, hash, row.id);
          if (tableExists(db, 'sessions')) {
            const r = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.id);
            revokedSessions += Number(r.changes) || 0;
          }
          clearMustChangePwd(db, row.id);
          writeAuditEntry(db, targetUsername, '安装器重置管理员密码', `本机管理员(${actor})通过安装器保留数据重置密码，已吊销旧会话`);
          db.exec('COMMIT;');
          wrote = true;
          affectedLedgers.push(ledger.code);
          updatedActiveLedgerPaths.push(ledger);
        } else {
          // 非管理员行：不提权、不改密码，仅吊销残留会话
          if (tableExists(db, 'sessions')) {
            const r = db.prepare('DELETE FROM sessions WHERE user_id = ?').run(row.id);
            const cleaned = Number(r.changes) || 0;
            revokedSessions += cleaned;
            if (cleaned > 0) {
              db.exec('COMMIT;');
              wrote = true;
            } else {
              db.exec('ROLLBACK;');
            }
          } else {
            db.exec('ROLLBACK;');
          }
        }
      } catch (e) {
        if (!wrote) {
          try { db.exec('ROLLBACK;'); } catch {}
        }
        throw e;
      } finally {
        db.close();
      }
    }

    if (options.faultInjectBeforeVerify) {
      throw new Error('SIMULATED_VERIFY_FAILURE');
    }

    // 3. 写入后校验（仍在 try 内，任一校验失败触发全量回滚）
    if (inspection.mode === 'portal' && inspection._internal.registryPath) {
      const reg = new DatabaseSync(inspection._internal.registryPath, { readOnly: true });
      try {
        const ic = checkIntegrity(reg, false);
        if (!ic.ok) throw new Error(`registry.db 写入后校验失败: ${ic.message}`);
        const uRow = reg.prepare('SELECT id, salt, hash FROM users WHERE username = ?').get(targetUsername);
        if (!checkPwd(uRow, password)) throw new Error('registry.db 新密码校验失败');
        if (tableExists(reg, 'sessions')) {
          const left = reg.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(uRow.id).n;
          if (left !== 0) throw new Error('registry.db 旧会话未完全失效');
        }
      } finally {
        reg.close();
      }
    }

    for (const ledger of updatedActiveLedgerPaths) {
      const db = new DatabaseSync(ledger.dbPath, { readOnly: true });
      try {
        const ic = checkIntegrity(db, false);
        if (!ic.ok) throw new Error(`账套 [${ledger.code}] 写入后校验失败: ${ic.message}`);
        const row = db.prepare('SELECT id, salt, hash, disabled FROM users WHERE username = ?').get(targetUsername);
        if (!row || Number(row.disabled) !== 0 || !checkPwd(row, password)) {
          throw new Error(`账套 [${ledger.code}] 新密码校验失败`);
        }
        if (tableExists(db, 'sessions')) {
          const left = db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(row.id).n;
          if (left !== 0) throw new Error(`账套 [${ledger.code}] 旧会话未完全失效`);
        }
      } finally {
        db.close();
      }
    }

    for (const code of skippedDisabledLedgers) {
      const ledger = inspection._internal.fullLedgers.find(l => l.code === code);
      if (!ledger || !ledger.exists) continue;
      const db = new DatabaseSync(ledger.dbPath, { readOnly: true });
      try {
        const row = db.prepare('SELECT id, disabled FROM users WHERE username = ?').get(targetUsername);
        if (!row || Number(row.disabled) === 0) throw new Error(`账套 [${code}] 禁用账号状态异常变化`);
        if (tableExists(db, 'sessions')) {
          const left = db.prepare('SELECT COUNT(*) AS n FROM sessions WHERE user_id = ?').get(row.id).n;
          if (left !== 0) throw new Error(`账套 [${code}] 禁用账号残留会话未清理`);
        }
      } finally {
        db.close();
      }
    }

    // 4. 全部校验通过后，清理遗留的一次性初始密码文件
    const staleFiles = [
      path.join(dataDir, 'admin-password.txt'),
      path.join(dataDir, 'admin-password'),
      path.join(dataDir, 'initial-admin-password.txt'),
      ...updatedActiveLedgerPaths.map(l => path.join(path.dirname(l.dbPath), 'initial-admin-password.txt')),
    ];
    for (const sf of new Set(staleFiles)) {
      if (fs.existsSync(sf)) {
        try { fs.unlinkSync(sf); } catch {}
      }
    }

    return {
      ok: true,
      mode: inspection.mode,
      username: targetUsername,
      affectedLedgers,
      skippedDisabledLedgers,
      revokedSessions,
      backupDir,
      verified: true,
    };
  } catch (err) {
    const rolledBack = rollbackAll(manifest);
    const msg = err instanceof RecoveryError ? err.message : `恢复过程中发生错误: ${err.message}`;
    const code = err instanceof RecoveryError ? err.code : 'RECOVERY_FAILED';
    throw new RecoveryError(
      code,
      rolledBack ? `${msg}（已自动回滚全部数据库至恢复前备份）` : `${msg}（警告：自动回滚未完全成功，请使用备份目录手动核对: ${backupDir}）`,
      { rolledBack, backupDir, exitCode: err.exitCode || 1 }
    );
  }
}

function sanitizeKvValue(val) {
  return String(val === undefined || val === null ? '' : val).replace(/[\r\n]+/g, ' ').trim();
}

function formatInspectKv(res) {
  const lines = [
    `OK=${res.ok ? '1' : '0'}`,
    `HAS_EXISTING_DATA=${res.hasExistingData ? '1' : '0'}`,
    `MODE=${sanitizeKvValue(res.mode)}`,
    `MIN_PWD_LEN=${res.minPwdLen}`,
    `DEFAULT_USER=${sanitizeKvValue(res.defaultUsername)}`,
    `ACTIVE_ADMINS=${sanitizeKvValue(res.activeAdmins.map(a => a.username).join(','))}`,
    `DISABLED_ADMINS=${sanitizeKvValue(res.disabledAdmins.map(a => a.username).join(','))}`,
    `INTEGRITY_OK=${res.integrityOk ? '1' : '0'}`,
    `ERROR=${sanitizeKvValue(res.errors.join('；'))}`,
  ];
  const summary = [];
  if (!res.hasExistingData) {
    summary.push('未检测到已有业务数据。');
  } else {
    summary.push(`数据模式：${res.mode === 'portal' ? '多账套网关' : '单账套旧版数据库'}`);
    summary.push(`检测账套：${res.ledgers.map(l => `${l.name}(${l.code}${l.enabled ? '' : ',已停用'})`).join('、') || '无'}`);
    if (res.activeAdmins.length) {
      summary.push('可恢复管理员：' + res.activeAdmins.map(a => `${a.username}(影响:${a.affectedLedgers.join('/')}, 旧会话:${a.sessionCount}条)`).join('；'));
    } else {
      summary.push('可恢复管理员：无（所有管理员可能均已禁用或数据库异常）');
    }
    if (res.disabledAdmins.length) {
      summary.push('已禁用管理员（不会隐式重新启用）：' + res.disabledAdmins.map(a => `${a.username}[${a.ledgers.join('/')}]`).join('；'));
    }
    if (res.activeAdmins.some(a => a.disabledLedgers && a.disabledLedgers.length)) {
      const notes = res.activeAdmins
        .filter(a => a.disabledLedgers.length)
        .map(a => `${a.username} 在 ${a.disabledLedgers.join('/')} 中已禁用，恢复时将保持禁用`);
      summary.push('提示：' + notes.join('；'));
    }
    summary.push('安全说明：重置前自动生成一致性备份；仅重置所选管理员密码并吊销旧会话，其他账号、角色、商品、单据、库存、附件、备份及授权状态完整保留。');
    if (res.errors.length) summary.push('检测异常：' + res.errors.join('；'));
  }
  lines.push(`SUMMARY_COUNT=${summary.length}`);
  summary.forEach((s, i) => lines.push(`SUMMARY_${i + 1}=${sanitizeKvValue(s)}`));
  return lines.join('\n') + '\n';
}

function formatApplyKv(res) {
  return [
    `OK=${res.ok ? '1' : '0'}`,
    `MODE=${sanitizeKvValue(res.mode)}`,
    `USERNAME=${sanitizeKvValue(res.username)}`,
    `AFFECTED_LEDGERS=${sanitizeKvValue((res.affectedLedgers || []).join(','))}`,
    `SKIPPED_DISABLED_LEDGERS=${sanitizeKvValue((res.skippedDisabledLedgers || []).join(','))}`,
    `REVOKED_SESSIONS=${res.revokedSessions || 0}`,
    `BACKUP_DIR=${sanitizeKvValue(res.backupDir)}`,
    `VERIFIED=${res.verified ? '1' : '0'}`,
    `ROLLED_BACK=${res.rolledBack ? '1' : '0'}`,
    `CODE=${sanitizeKvValue(res.code || '')}`,
    `ERROR=${sanitizeKvValue(res.error || '')}`,
  ].join('\n') + '\n';
}

function hasForbiddenPasswordArg(argv) {
  return argv.some(a => FORBIDDEN_ARGV_FLAGS.some(f => a === f || a.startsWith(f + '=')));
}

function parseCliArgs(argv) {
  const cmd = argv[0] || '';
  const opts = { format: 'json', confirmLocalAdmin: false, passwordStdin: false };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--data' && argv[i + 1]) opts.dataDir = argv[++i];
    else if (a === '--username' && argv[i + 1]) opts.username = argv[++i];
    else if (a === '--actor' && argv[i + 1]) opts.actor = argv[++i];
    else if (a === '--app-dir' && argv[i + 1]) opts.appDir = argv[++i];
    else if (a === '--format' && argv[i + 1]) opts.format = argv[++i];
    else if (a === '--json') opts.format = 'json';
    else if (a === '--confirm-local-admin') opts.confirmLocalAdmin = true;
    else if (a === '--password-stdin') opts.passwordStdin = true;
  }
  return { cmd, opts };
}

function runCli(argv = process.argv.slice(2)) {
  if (hasForbiddenPasswordArg(argv)) {
    const errObj = { ok: false, code: 'PASSWORD_VIA_ARGV_FORBIDDEN', error: '禁止通过命令行参数传递密码，请使用 --password-stdin 安全输入', rolledBack: false, backupDir: '' };
    process.stdout.write(JSON.stringify(errObj) + '\n');
    process.exitCode = 2;
    return;
  }

  const { cmd, opts } = parseCliArgs(argv);
  const writeOut = (obj, isInspect = false) => {
    if (opts.format === 'kv') {
      process.stdout.write(isInspect ? formatInspectKv(obj) : formatApplyKv(obj));
    } else {
      process.stdout.write(JSON.stringify(obj) + '\n');
    }
  };

  try {
    if (cmd === 'inspect') {
      if (!opts.dataDir) throw new RecoveryError('INVALID_DATA_DIR', '请通过 --data 指定数据目录');
      const full = inspectDataDir(opts.dataDir);
      const pub = publicInspectResult(full);
      writeOut(pub, true);
      process.exitCode = 0;
      return;
    }
    if (cmd === 'apply') {
      if (!opts.passwordStdin) {
        throw new RecoveryError('STDIN_REQUIRED', '必须使用 --password-stdin 通过标准输入安全传入新密码');
      }
      const rawStdin = fs.readFileSync(0, 'utf8').replace(/^\uFEFF/, '').replace(/[\r\n]+$/, '');
      const res = applyAdminRecovery({
        dataDir: opts.dataDir,
        username: opts.username || 'admin',
        password: rawStdin,
        actor: opts.actor || 'local-admin',
        appDir: opts.appDir || '',
        confirmLocalAdmin: opts.confirmLocalAdmin,
      });
      writeOut(res, false);
      process.exitCode = 0;
      return;
    }
    throw new RecoveryError('UNKNOWN_COMMAND', '用法: win-admin-recovery.js <inspect|apply> --data <dir> [--format json|kv]');
  } catch (e) {
    const errObj = {
      ok: false,
      code: e instanceof RecoveryError ? e.code : 'ERROR',
      error: e.message || String(e),
      rolledBack: e instanceof RecoveryError ? !!e.rolledBack : false,
      backupDir: e instanceof RecoveryError ? (e.backupDir || '') : '',
    };
    writeOut(errObj, false);
    process.exitCode = e instanceof RecoveryError ? e.exitCode : 1;
  }
}

if (require.main === module) {
  runCli();
}

module.exports = {
  RECOVERY_MIN_PWD_FLOOR,
  getRecoveryMinPwdLen,
  hashPwd,
  checkPwd,
  RecoveryError,
  inspectDataDir,
  publicInspectResult,
  checkLocalAdminPrivilege,
  verifyServiceAndPermissions,
  createConsistentBackup,
  rollbackAll,
  applyAdminRecovery,
  formatInspectKv,
  formatApplyKv,
  hasForbiddenPasswordArg,
};
