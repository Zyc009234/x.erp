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

let ledgerPaths;
try {
  ledgerPaths = require('./ledger-paths.js');
} catch {
  ledgerPaths = require('../src/ledger-paths.js');
}

const RECOVERY_MIN_PWD_FLOOR = 12;
const FORBIDDEN_ARGV_FLAGS = ['--password', '-p', '--new-password'];
const RECOVERY_STATE_FILENAME = '.admin-recovery-state.json';
const MIGRATION_STATE_FILENAME = '.deployment-migration-state.json';
const RECOVERY_TMP_PREFIX = '.recovery-tmp-';

function getRecoveryStatePath(dataDir) {
  return path.join(path.resolve(dataDir), RECOVERY_STATE_FILENAME);
}

function getRealRoot(dir) {
  const resolved = path.resolve(dir);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isPathWithinRoot(candidatePath, realRoot) {
  return ledgerPaths.isInsideDir(candidatePath, realRoot);
}

function resolveDeepestExistingRealPath(targetPath) {
  return ledgerPaths.realpathWithMissingLeaf(targetPath);
}

// W2 + W3: 与 src/portal.js 共享同一套规范化账套路径校验规则
function validatePathWithinRoot(candidatePath, realRoot, lexicalRoot = '') {
  return ledgerPaths.validatePathWithinRoot(candidatePath, realRoot, lexicalRoot);
}

function fsyncFile(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    fs.fsyncSync(fd);
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

function fsyncDir(dirPath) {
  let fd;
  try {
    fd = fs.openSync(dirPath, 'r');
    fs.fsyncSync(fd);
  } catch {
    // Some platforms (notably Windows NTFS) do not support fsync on directory fds
  } finally {
    if (fd !== undefined) try { fs.closeSync(fd); } catch {}
  }
}

function computeDbStateDigest(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const parts = [];
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map(r => r.name);
    parts.push('tables:' + tables.join(','));
    for (const tbl of tables) {
      try {
        const cnt = db.prepare(`SELECT COUNT(*) AS n FROM "${String(tbl).replace(/"/g, '""')}"`).get().n;
        parts.push(`cnt:${tbl}=${cnt}`);
      } catch {}
    }
    if (tables.includes('users')) {
      const cols = new Set(db.prepare('PRAGMA table_info(users)').all().map(c => c.name));
      const selCols = ['id', 'username', 'salt', 'hash', ...(cols.has('role') ? ['role'] : []), ...(cols.has('disabled') ? ['disabled'] : []), ...(cols.has('admin') ? ['admin'] : [])];
      const rows = db.prepare(`SELECT ${selCols.join(', ')} FROM users ORDER BY username, id`).all();
      parts.push('users:' + JSON.stringify(rows));
    }
    if (tables.includes('sessions')) {
      const sRows = db.prepare('SELECT COUNT(*) AS n FROM sessions').get().n;
      parts.push('sessions:' + sRows);
    }
    return crypto.createHash('sha256').update(parts.join('\n')).digest('hex');
  } finally {
    db.close();
  }
}

function writeAtomicJsonFile(filePath, obj, mode = 0o600, opts = {}) {
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  const data = JSON.stringify(obj, null, 2) + '\n';
  const fd = fs.openSync(tmpPath, 'w', mode);
  try {
    fs.writeFileSync(fd, data, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmpPath, filePath);
  try { fs.chmodSync(filePath, mode); } catch {}
  fsyncDir(path.dirname(filePath));
  if (opts.verifyAcl) {
    restrictPathToAdminOnly(filePath, { isDir: false, aclHook: opts.aclHook, aclVerifyHook: opts.aclVerifyHook });
  }
}

function readRecoveryState(dataDir) {
  const statePath = getRecoveryStatePath(dataDir);
  if (!fs.existsSync(statePath)) return null;
  try {
    const raw = fs.readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw);
    return { path: statePath, valid: true, state: parsed };
  } catch (e) {
    return { path: statePath, valid: false, error: `事务状态文件无法解析: ${e.message}`, state: null };
  }
}

// W6: 尽力清零并递归删除敏感临时文件/目录，且强制校验确实已不存在
function secureDeleteAndVerify(filePath, opts = {}) {
  if (!filePath || !fs.existsSync(filePath)) return true;
  if (typeof opts.unlinkHook === 'function') {
    opts.unlinkHook(filePath);
    if (fs.existsSync(filePath)) {
      throw new RecoveryError('CLEANUP_FAILED', `临时敏感文件未能确认删除: ${path.basename(filePath)}`);
    }
    return true;
  }
  const zeroFile = fp => {
    try {
      const st = fs.lstatSync(fp);
      if (st.isFile() && st.size > 0 && st.size <= 1024 * 1024) {
        const fd = fs.openSync(fp, 'r+');
        try {
          fs.writeSync(fd, Buffer.alloc(st.size, 0), 0, st.size, 0);
          try { fs.fsyncSync(fd); } catch {}
        } finally {
          fs.closeSync(fd);
        }
      }
    } catch {}
    try {
      fs.unlinkSync(fp);
    } catch (e) {
      throw new RecoveryError('CLEANUP_FAILED', `临时敏感文件删除失败（${path.basename(fp)}）: ${e.message}`);
    }
    if (fs.existsSync(fp)) {
      throw new RecoveryError('CLEANUP_FAILED', `临时敏感文件删除后仍存在（${path.basename(fp)}）`);
    }
  };
  const stTop = fs.lstatSync(filePath);
  if (stTop.isDirectory()) {
    for (const ent of fs.readdirSync(filePath, { withFileTypes: true })) {
      const child = path.join(filePath, ent.name);
      if (ent.isDirectory()) secureDeleteAndVerify(child, opts);
      else zeroFile(child);
    }
    try {
      fs.rmSync(filePath, { recursive: true, force: true });
    } catch (e) {
      throw new RecoveryError('CLEANUP_FAILED', `临时敏感目录删除失败（${path.basename(filePath)}）: ${e.message}`);
    }
    if (fs.existsSync(filePath)) {
      throw new RecoveryError('CLEANUP_FAILED', `临时敏感目录删除后仍存在（${path.basename(filePath)}）`);
    }
    return true;
  }
  zeroFile(filePath);
  return true;
}

// P2-W7: 校验最终生效的访问控制策略（Windows 验证 Get-Acl 保护继承关闭、所有者、拒绝 Deny/继承 ACE、目录 OI+CI 继承并递归校验全部后代；POSIX 递归校验非符号链接、属主及 0700/0600）
function verifyPathAdminOnlyAcl(targetPath, { isDir = false, aclVerifyHook = null } = {}) {
  if (typeof aclVerifyHook === 'function') {
    const res = aclVerifyHook(targetPath, { isDir });
    if (res === false) {
      throw new RecoveryError('ACL_VERIFY_FAILED', `最终有效访问控制策略校验未通过: ${path.basename(targetPath)}`);
    }
    return true;
  }
  if (process.platform === 'win32') {
    const escaped = String(targetPath).replace(/'/g, "''");
    const psCmd = [
      `$allowed = @('S-1-5-32-544','S-1-5-18');`,
      `function Check-One($p, $expectDir, $isRoot) {`,
      `  $item = Get-Item -LiteralPath $p -Force -ErrorAction Stop;`,
      `  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { exit 9 };`,
      `  $acl = Get-Acl -LiteralPath $p -ErrorAction Stop;`,
      `  if ($isRoot -and (-not $acl.AreAccessRulesProtected)) { exit 2 };`,
      `  $ownerSid = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value;`,
      `  if ($allowed -notcontains $ownerSid) { exit 6 };`,
      `  $seen = @{};`,
      `  foreach ($r in $acl.Access) {`,
      `    if ($isRoot -and $r.IsInherited) { exit 7 };`,
      `    if ($r.AccessControlType -eq 'Deny') { exit 8 };`,
      `    try { $sid = $r.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } catch { exit 3 };`,
      `    if ($allowed -notcontains $sid) { exit 4 };`,
      `    $isFull = ($r.AccessControlType -eq 'Allow' -and (($r.FileSystemRights -band [Security.AccessControl.FileSystemRights]::FullControl) -eq [Security.AccessControl.FileSystemRights]::FullControl));`,
      `    if ($expectDir) {`,
      `      $inhOk = (($r.InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ContainerInherit) -ne 0) -and (($r.InheritanceFlags -band [Security.AccessControl.InheritanceFlags]::ObjectInherit) -ne 0) -and ($r.PropagationFlags -eq [Security.AccessControl.PropagationFlags]::None);`,
      `      if ($isFull -and $inhOk) { $seen[$sid] = $true }`,
      `    } else {`,
      `      if ($isFull) { $seen[$sid] = $true }`,
      `    }`,
      `  };`,
      `  if (-not ($seen.ContainsKey('S-1-5-32-544') -and $seen.ContainsKey('S-1-5-18'))) { exit 5 };`,
      `};`,
      `Check-One '${escaped}' ${isDir ? '$true' : '$false'} $true;`,
      ...(isDir ? [
        `Get-ChildItem -LiteralPath '${escaped}' -Recurse -Force -ErrorAction Stop | ForEach-Object { Check-One $_.FullName $_.PSIsContainer $false };`,
      ] : []),
      `exit 0`,
    ].join(' ');
    try {
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psCmd], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      throw new RecoveryError('ACL_VERIFY_FAILED', `NTFS 有效 ACL/所有者/后代继承校验失败（${path.basename(targetPath)}）: ${e.message}`);
    }
    return true;
  }
  const checkPosixOne = (fp) => {
    const lst = fs.lstatSync(fp);
    if (lst.isSymbolicLink()) throw new Error(`目标路径不能为符号链接 (${path.basename(fp)})`);
    if (typeof process.getuid === 'function' && lst.uid !== process.getuid()) {
      throw new Error(`属主不匹配 (${path.basename(fp)}: ${lst.uid} !== ${process.getuid()})`);
    }
    const actual = lst.mode & 0o777;
    if ((actual & 0o077) !== 0) {
      throw new Error(`权限位仍对组/其他用户开放 (${path.basename(fp)}: ${actual.toString(8)})`);
    }
    if (lst.isDirectory()) {
      for (const ent of fs.readdirSync(fp, { withFileTypes: true })) {
        checkPosixOne(path.join(fp, ent.name));
      }
    }
  };
  try {
    checkPosixOne(targetPath);
  } catch (e) {
    throw new RecoveryError('ACL_VERIFY_FAILED', `有效访问控制策略校验失败（${path.basename(targetPath)}）: ${e.message}`);
  }
  return true;
}

// W7 + P2-W7: 在写入任何备份数据或凭据之前先收紧目录/文件权限并验证最终生效 ACL；失败即中止并清理
function restrictPathToAdminOnly(targetPath, { isDir = false, aclHook = null, aclVerifyHook = null } = {}) {
  if (typeof aclHook === 'function') {
    const res = aclHook(targetPath, { isDir });
    if (res === false) {
      throw new RecoveryError('ACL_PROTECT_FAILED', `无法收紧敏感路径访问权限: ${path.basename(targetPath)}`);
    }
    return verifyPathAdminOnlyAcl(targetPath, { isDir, aclVerifyHook });
  }
  if (process.platform === 'win32') {
    const grant = isDir
      ? ['*S-1-5-32-544:(OI)(CI)F', '*S-1-5-18:(OI)(CI)F']
      : ['*S-1-5-32-544:F', '*S-1-5-18:F'];
    try {
      const ownerArgs = isDir
        ? [targetPath, '/setowner', '*S-1-5-32-544', '/T', '/L']
        : [targetPath, '/setowner', '*S-1-5-32-544', '/L'];
      execFileSync('icacls.exe', ownerArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
      execFileSync('icacls.exe', [targetPath, '/inheritance:r', '/grant:r', ...grant], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (e) {
      throw new RecoveryError('ACL_PROTECT_FAILED', `icacls 收紧权限失败（${path.basename(targetPath)}）: ${e.message}`);
    }
    return verifyPathAdminOnlyAcl(targetPath, { isDir, aclVerifyHook });
  }
  try {
    const wantMode = isDir ? 0o700 : 0o600;
    fs.chmodSync(targetPath, wantMode);
  } catch (e) {
    throw new RecoveryError('ACL_PROTECT_FAILED', `收紧权限失败（${path.basename(targetPath)}）: ${e.message}`);
  }
  return verifyPathAdminOnlyAcl(targetPath, { isDir, aclVerifyHook });
}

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
    this.dbRolledBack = extra.dbRolledBack !== undefined ? !!extra.dbRolledBack : this.rolledBack;
    this.cleanupOk = extra.cleanupOk;
    this.startupBlocked = extra.startupBlocked;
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
  const realDataDir = getRealRoot(resolved);
  const registryPath = path.join(resolved, 'registry.db');
  const rootDbPath = path.join(resolved, 'erp.db');
  const companiesDir = path.join(resolved, 'companies');
  const diskCompanies = [];
  if (fs.existsSync(companiesDir)) {
    try {
      for (const ent of fs.readdirSync(companiesDir, { withFileTypes: true })) {
        if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
        const p = path.join(companiesDir, ent.name, 'erp.db');
        if (!fs.existsSync(p)) continue;
        const v = validatePathWithinRoot(p, realDataDir, resolved);
        diskCompanies.push({
          code: ent.name,
          dbPath: v.ok ? v.realResolved : path.resolve(p),
          pathViolation: !v.ok,
          pathError: v.ok ? '' : v.reason,
        });
      }
    } catch {
      // handled later during permission checks
    }
  }
  return {
    dataDir: resolved,
    realDataDir,
    registryPath,
    hasRegistry: fs.existsSync(registryPath),
    rootDbPath,
    hasRootDb: fs.existsSync(rootDbPath),
    diskCompanies,
  };
}

function readLedgerSnapshot(ledger) {
  if (ledger.pathViolation) {
    return {
      code: ledger.code,
      name: ledger.name || ledger.code,
      dir: ledger.dir,
      dbPath: ledger.dbPath,
      enabled: !!ledger.enabled,
      legacy: !!ledger.legacy,
      orphan: !!ledger.orphan,
      exists: false,
      missing: false,
      pathViolation: true,
      integrityOk: false,
      error: ledger.pathError || '账套路径超出授权数据目录根目录',
      users: [],
      sessionsByUserId: {},
    };
  }
  const info = {
    code: ledger.code,
    name: ledger.name || ledger.code,
    dir: ledger.dir,
    dbPath: ledger.dbPath,
    enabled: !!ledger.enabled,
    legacy: !!ledger.legacy,
    orphan: !!ledger.orphan,
    exists: fs.existsSync(ledger.dbPath),
    missing: false,
    pathViolation: false,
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

function scanRecoveryTmpPaths(dataDir) {
  let entries;
  try {
    entries = fs.readdirSync(dataDir, { withFileTypes: true });
  } catch (e) {
    throw new RecoveryError('CLEANUP_SCAN_FAILED', `无法扫描数据目录遗留临时凭据（.recovery-tmp-*）: ${e.message}`);
  }
  return entries
    .filter(ent => ent.name.startsWith(RECOVERY_TMP_PREFIX))
    .map(ent => path.join(dataDir, ent.name));
}

function inspectDataDir(dataDir, opts = {}) {
  const minPwdLen = getRecoveryMinPwdLen(opts.env || process.env);
  const disc = discoverLedgerFiles(dataDir);
  const pendingStateInfo = readRecoveryState(disc.dataDir);
  const migrationStateExists = fs.existsSync(path.join(disc.dataDir, MIGRATION_STATE_FILENAME));
  let leftoverTmpDirs = [];
  let tmpScanError = '';
  try {
    leftoverTmpDirs = scanRecoveryTmpPaths(disc.dataDir).map(p => path.basename(p));
  } catch (e) {
    tmpScanError = e.message;
  }
  const hasBlockers = !!pendingStateInfo || migrationStateExists || leftoverTmpDirs.length > 0 || !!tmpScanError;
  if (!disc.hasRegistry && !disc.hasRootDb && disc.diskCompanies.length === 0) {
    const errors = [];
    if (pendingStateInfo) {
      errors.push(pendingStateInfo.valid
        ? `检测到未完成的管理员密码恢复事务状态（${RECOVERY_STATE_FILENAME}: ${pendingStateInfo.state?.status || 'unknown'}），已禁止继续启动或恢复`
        : pendingStateInfo.error);
    }
    if (migrationStateExists) {
      errors.push(`检测到未完成的部署身份迁移事务状态（${MIGRATION_STATE_FILENAME}），已禁止继续启动或恢复`);
    }
    if (leftoverTmpDirs.length) {
      errors.push(`检测到未清理的临时凭据目录（${leftoverTmpDirs.join(', ')}），已禁止继续启动或恢复`);
    }
    if (tmpScanError) errors.push(tmpScanError);
    return {
      ok: !hasBlockers,
      hasExistingData: false,
      mode: 'fresh',
      dataDir: disc.dataDir,
      minPwdLen,
      defaultUsername: '',
      activeAdmins: [],
      disabledAdmins: [],
      ledgers: [],
      pendingRecovery: pendingStateInfo ? { exists: true, valid: pendingStateInfo.valid, status: pendingStateInfo.state?.status || 'corrupt', backupDir: pendingStateInfo.state?.backupDir || '' } : null,
      migrationStateExists,
      leftoverTmpDirs,
      integrityOk: !hasBlockers,
      errors,
    };
  }

  const errors = [];
  if (pendingStateInfo) {
    errors.push(pendingStateInfo.valid
      ? `检测到未完成的管理员密码恢复事务状态（${RECOVERY_STATE_FILENAME}: ${pendingStateInfo.state?.status || 'unknown'}），请先执行 rollback 恢复备份后再操作`
      : pendingStateInfo.error);
  }
  if (migrationStateExists) {
    errors.push(`检测到未完成的部署身份迁移事务状态（${MIGRATION_STATE_FILENAME}），已禁止启动或继续恢复`);
  }
  if (leftoverTmpDirs.length) {
    errors.push(`检测到未清理的临时凭据目录（${leftoverTmpDirs.join(', ')}），已禁止启动或继续恢复`);
  }
  if (tmpScanError) errors.push(tmpScanError);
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
      // P1-W2: 与 src/portal.js 共享 validatePortalLedgers，严格拒绝空 dir、路径越界、重复登记和启用账套缺库
      const sharedCheck = ledgerPaths.validatePortalLedgers(companies, disc.realDataDir, {
        requireExistingForEnabled: true,
        extraLexicalRoot: disc.dataDir,
      });
      const violationByCode = new Map();
      for (const v of sharedCheck.violations) {
        if (!violationByCode.has(v.code)) violationByCode.set(v.code, v);
      }
      for (const c of companies) {
        const code = String(c.code || '');
        const rawDir = String(c.dir || '');
        const enabled = Number(c.enabled) !== 0;
        const resolvedEntry = sharedCheck.entries.find(e => e.code === code) || null;
        const violation = violationByCode.get(code) || null;
        if (violation && violation.codeError !== 'LEDGER_DB_MISSING') {
          rawLedgers.push({
            code,
            name: String(c.name || code),
            dir: rawDir,
            dbPath: violation.dbPath || (rawDir ? path.resolve(rawDir, 'erp.db') : ''),
            enabled,
            legacy: false,
            orphan: false,
            pathViolation: true,
            pathError: violation.reason,
          });
          continue;
        }
        const dbPath = resolvedEntry?.dbPath || (rawDir ? path.resolve(rawDir, 'erp.db') : '');
        seenDbPaths.add(dbPath);
        rawLedgers.push({
          code,
          name: String(c.name || code),
          dir: dbPath ? path.dirname(dbPath) : rawDir,
          dbPath,
          enabled,
          legacy: false,
          orphan: false,
          pathViolation: false,
          pathError: '',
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
      pathViolation: !!dc.pathViolation,
      pathError: dc.pathError ? `账套目录 [${dc.code}] 路径校验失败: ${dc.pathError}` : '',
    });
  }

  const ledgers = rawLedgers.map(readLedgerSnapshot);
  for (const l of ledgers) {
    if (l.pathViolation) {
      errors.push(l.error || `[${l.code}] 账套路径超出授权数据目录根目录`);
      continue;
    }
    // W2: 已启用的公司数据库缺失时，预检绝不得报告完整
    if (l.enabled && !l.orphan && !l.exists) {
      l.missing = true;
      l.integrityOk = false;
      l.error = `已启用账套 [${l.code}] 数据库文件缺失`;
      errors.push(l.error);
      continue;
    }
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

  const integrityOk = errors.length === 0
    && !pendingStateInfo
    && (registryInfo ? registryInfo.integrityOk : true)
    && ledgers.every(l => !l.pathViolation && !(l.enabled && !l.orphan && !l.exists) && (!l.exists || l.integrityOk));

  return {
    ok: integrityOk && activeAdmins.length > 0,
    hasExistingData: true,
    mode,
    dataDir: disc.dataDir,
    minPwdLen,
    defaultUsername,
    activeAdmins,
    disabledAdmins,
    pendingRecovery: pendingStateInfo ? { exists: true, valid: pendingStateInfo.valid, status: pendingStateInfo.state?.status || 'corrupt', backupDir: pendingStateInfo.state?.backupDir || '' } : null,
    migrationStateExists,
    leftoverTmpDirs,
    tmpScanError,
    ledgers: ledgers.map(l => ({
      code: l.code,
      name: l.name,
      dbPath: l.dbPath,
      enabled: l.enabled,
      legacy: l.legacy,
      orphan: l.orphan,
      exists: l.exists,
      missing: !!l.missing,
      pathViolation: !!l.pathViolation,
      integrityOk: l.integrityOk,
      error: l.error,
    })),
    integrityOk,
    errors,
    _internal: {
      realDataDir: disc.realDataDir,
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
  const realDataDir = inspection._internal.realDataDir || getRealRoot(dataDir);
  for (const l of inspection._internal.fullLedgers) {
    if (l.pathViolation) {
      throw new RecoveryError('LEDGER_PATH_OUTSIDE_ROOT', l.error || `账套 [${l.code}] 路径超出授权数据目录根目录`);
    }
    if (l.enabled && !l.orphan && !l.exists) {
      throw new RecoveryError('LEDGER_DB_MISSING', l.error || `已启用账套 [${l.code}] 数据库文件缺失`);
    }
    if (l.exists) {
      const checkDb = validatePathWithinRoot(l.dbPath, realDataDir, dataDir);
      if (!checkDb.ok) {
        throw new RecoveryError('LEDGER_PATH_OUTSIDE_ROOT', `账套 [${l.code}] 路径超出授权数据目录根目录: ${checkDb.reason}`);
      }
      dbTargets.push({ key: `company-${l.code}`, code: l.code, livePath: checkDb.realResolved });
    }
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

function createConsistentBackup(dbTargets, dataDir, meta, opts = {}) {
  const backupRoot = path.join(dataDir, 'backups');
  fs.mkdirSync(backupRoot, { recursive: true });
  const backupDir = path.join(backupRoot, `admin-recovery-${safeTimestamp()}-${crypto.randomBytes(2).toString('hex')}`);
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  // W7 + P2-W7: 在写入任何备份数据库或清单文件前先收紧并验证最终生效 ACL；失败即销毁目录并中止
  try {
    restrictPathToAdminOnly(backupDir, { isDir: true, aclHook: opts.aclHook, aclVerifyHook: opts.aclVerifyHook });
  } catch (e) {
    try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
    throw e;
  }

  const files = [];
  for (const t of dbTargets) {
    const safeFile = t.key.replace(/[^A-Za-z0-9_.-]/g, '_') + '.db';
    const backupPath = path.join(backupDir, safeFile);
    let db;
    try {
      db = new DatabaseSync(t.livePath);
      db.exec('PRAGMA busy_timeout = 3000;');
      const cp = db.prepare('PRAGMA wal_checkpoint(TRUNCATE);').get();
      if (cp && Number(cp.busy) !== 0) {
        throw new RecoveryError('DB_LOCKED', `数据库 [${t.code}] WAL 检查点被占用，请确认服务已完全停止`);
      }
      db.exec(`VACUUM INTO ${sqlQuote(backupPath)};`);
    } finally {
      try { if (db) db.close(); } catch {}
    }
    fsyncFile(backupPath);
    if (process.platform !== 'win32') {
      try { fs.chmodSync(backupPath, 0o600); } catch {}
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
      preStateDigest: computeDbStateDigest(backupPath),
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
  const manifestPath = path.join(backupDir, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), { encoding: 'utf8', mode: 0o600 });
  fsyncFile(manifestPath);
  try {
    restrictPathToAdminOnly(manifestPath, { isDir: false, aclHook: opts.aclHook, aclVerifyHook: opts.aclVerifyHook });
  } catch (e) {
    try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
    throw e;
  }
  fsyncDir(backupDir);
  // P2-W7: 全部备份库与 manifest.json 实际写入完成后，再次校验目录与全部已创建后代的最终有效访问控制策略及继承；失败即销毁备份目录并中止
  try {
    verifyPathAdminOnlyAcl(backupDir, { isDir: true, aclVerifyHook: opts.aclVerifyHook });
  } catch (e) {
    try { fs.rmSync(backupDir, { recursive: true, force: true }); } catch {}
    throw e;
  }
  const manifestSha256 = sha256File(manifestPath);
  return { backupDir, manifest, manifestPath, manifestSha256 };
}

function rollbackAll(manifest, opts = {}) {
  if (!manifest || !Array.isArray(manifest.files)) return { ok: false, failedTargets: ['manifest'] };
  const failedTargets = [];
  for (const f of manifest.files) {
    try {
      if (!fs.existsSync(f.backupPath)) { failedTargets.push(`${f.code}:backup_missing`); continue; }
      const bHash = sha256File(f.backupPath);
      if (bHash !== f.sha256) { failedTargets.push(`${f.code}:backup_sha_mismatch`); continue; }
      // P1-W4: 必须删除并校验 -wal/-shm/-journal 辅助文件全部不存在
      let auxFailed = false;
      for (const suffix of ['-wal', '-shm', '-journal']) {
        const side = f.livePath + suffix;
        if (!fs.existsSync(side)) continue;
        try { fs.unlinkSync(side); } catch { auxFailed = true; }
        if (fs.existsSync(side)) auxFailed = true;
      }
      if (auxFailed) { failedTargets.push(`${f.code}:aux_cleanup_failed`); continue; }
      const tmpRestore = f.livePath + '.rollback-tmp';
      fs.copyFileSync(f.backupPath, tmpRestore);
      fsyncFile(tmpRestore);
      const rHash = sha256File(tmpRestore);
      if (rHash !== f.sha256) {
        try { fs.unlinkSync(tmpRestore); } catch {}
        failedTargets.push(`${f.code}:tmp_sha_mismatch`);
        continue;
      }
      fs.renameSync(tmpRestore, f.livePath);
      fsyncDir(path.dirname(f.livePath));
      if (sha256File(f.livePath) !== f.sha256) { failedTargets.push(`${f.code}:live_sha_mismatch`); continue; }
      const verifyDb = new DatabaseSync(f.livePath, { readOnly: true });
      try {
        const ic = checkIntegrity(verifyDb, false);
        if (!ic.ok) { failedTargets.push(`${f.code}:integrity_failed`); continue; }
      } finally {
        verifyDb.close();
      }
      if (f.preStateDigest && computeDbStateDigest(f.livePath) !== f.preStateDigest) {
        failedTargets.push(`${f.code}:state_digest_mismatch`);
        continue;
      }
    } catch (e) {
      failedTargets.push(`${f.code}:${e.message || 'error'}`);
    }
  }
  const ok = failedTargets.length === 0;
  return opts.detailed ? { ok, failedTargets } : ok;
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
  if (inspection.pendingRecovery && inspection.pendingRecovery.exists) {
    throw new RecoveryError('RECOVERY_IN_PROGRESS', `检测到未完成的管理员密码恢复事务（${inspection.pendingRecovery.status}），请先执行 rollback 恢复备份后再试`, { cleanupOk: true, startupBlocked: true });
  }
  if (inspection.migrationStateExists) {
    throw new RecoveryError('MIGRATION_IN_PROGRESS', `检测到未完成的部署身份迁移事务（${MIGRATION_STATE_FILENAME}），已禁止执行密码恢复`, { cleanupOk: true, startupBlocked: true });
  }
  if (inspection.tmpScanError) {
    throw new RecoveryError('CLEANUP_SCAN_FAILED', inspection.tmpScanError, { cleanupOk: false, startupBlocked: true });
  }
  if (!inspection.hasExistingData) {
    throw new RecoveryError('NO_EXISTING_DATA', '未检测到已有业务数据，无需执行恢复');
  }
  if (inspection.ledgers.some(l => l.pathViolation)) {
    const pv = inspection.ledgers.find(l => l.pathViolation);
    throw new RecoveryError('LEDGER_PATH_OUTSIDE_ROOT', pv.error || `账套 [${pv.code}] 路径超出授权数据目录根目录`);
  }
  if (inspection.ledgers.some(l => l.enabled && !l.orphan && !l.exists)) {
    const miss = inspection.ledgers.find(l => l.enabled && !l.orphan && !l.exists);
    throw new RecoveryError('LEDGER_DB_MISSING', miss.error || `已启用账套 [${miss.code}] 数据库文件缺失`);
  }
  // 遗留 .recovery-tmp-* 目录由 inspectDataDir 标记 integrityOk=false 以阻止正常启动；applyAdminRecovery 在第 4 步负责统一清理并在失败时 fail-closed 保留 cleanup_failed 状态
  const nonTmpErrors = inspection.errors.filter(e => !e.includes('未清理的临时凭据目录'));
  if (nonTmpErrors.length > 0) {
    throw new RecoveryError('DB_CORRUPT', `现有数据库完整性异常：${nonTmpErrors.join('；')}`);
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

  // 一致性备份（先收紧并校验最终 ACL，再写入备份数据并 fsync）
  const { backupDir, manifest, manifestPath, manifestSha256 } = createConsistentBackup(dbTargets, dataDir, {
    username: targetUsername,
    actor,
    mode: inspection.mode,
  }, { aclHook: options.aclHook, aclVerifyHook: options.aclVerifyHook });

  // W4: 写入任何数据库前，先原子持久化事务状态文件（不含任何密码，含 manifestSha256 校验值）
  const statePath = getRecoveryStatePath(dataDir);
  const recoveryState = {
    version: 2,
    status: 'in_progress',
    phase: 'applying',
    startedAt: new Date().toISOString(),
    username: targetUsername,
    actor,
    mode: inspection.mode,
    backupDir,
    manifestPath,
    manifestSha256,
    affectedTargets: dbTargets.map(t => t.code),
  };
  writeAtomicJsonFile(statePath, recoveryState, 0o600, {
    verifyAcl: true,
    aclHook: options.aclHook,
    aclVerifyHook: options.aclVerifyHook,
  });

  if (options.faultInjectAfterStateWrite) {
    // 模拟进程在中途被强杀：保留 .admin-recovery-state.json，不走正常回滚
    throw new RecoveryError('SIMULATED_CRASH', '模拟恢复中途异常终止（保留事务状态文件）', { backupDir });
  }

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

    // 4. 全部校验通过后，清理遗留的一次性初始密码文件及 .recovery-tmp-* 临时凭据目录（W6：删除失败必抛错并触发回滚，绝不谎报成功）
    const stalePaths = [
      path.join(dataDir, 'admin-password.txt'),
      path.join(dataDir, 'admin-password'),
      path.join(dataDir, 'initial-admin-password.txt'),
      ...updatedActiveLedgerPaths.map(l => path.join(path.dirname(l.dbPath), 'initial-admin-password.txt')),
    ];
    for (const tmpDirPath of scanRecoveryTmpPaths(dataDir)) {
      stalePaths.push(tmpDirPath);
    }
    for (const sf of new Set(stalePaths)) {
      if (fs.existsSync(sf)) {
        secureDeleteAndVerify(sf, { unlinkHook: options.cleanupUnlinkHook });
      }
    }

    // 5. 所有校验与临时敏感文件清理均已确认成功后，原子移除事务状态文件
    if (options.faultInjectStateUnlink) {
      throw new RecoveryError('STATE_CLEANUP_FAILED', '模拟事务状态文件删除失败');
    }
    secureDeleteAndVerify(statePath, { unlinkHook: options.stateUnlinkHook });

    return {
      ok: true,
      mode: inspection.mode,
      username: targetUsername,
      affectedLedgers,
      skippedDisabledLedgers,
      revokedSessions,
      backupDir,
      verified: true,
      cleanupOk: true,
      startupBlocked: false,
    };
  } catch (err) {
    if (err instanceof RecoveryError && err.code === 'SIMULATED_CRASH') {
      throw err;
    }
    const isCleanupErr = err instanceof RecoveryError && (err.code === 'CLEANUP_FAILED' || err.code === 'CLEANUP_SCAN_FAILED' || err.code === 'STATE_CLEANUP_FAILED');
    const rbRes = rollbackAll(manifest, { detailed: true });
    const rolledBack = rbRes.ok;
    let stateCleared = false;
    // P1-W6: 若本身为清理失败，强制保留事务状态文件并阻断启动，绝不报可正常启动
    if (rolledBack && !isCleanupErr) {
      try {
        secureDeleteAndVerify(statePath);
        stateCleared = true;
      } catch {
        stateCleared = false;
      }
    }
    if (!stateCleared) {
      try {
        writeAtomicJsonFile(statePath, {
          ...recoveryState,
          status: isCleanupErr ? 'cleanup_failed' : (rolledBack ? 'state_cleanup_failed' : 'rollback_failed'),
          failedTargets: rbRes.failedTargets || [],
          failedAt: new Date().toISOString(),
          code: err instanceof RecoveryError ? err.code : 'RECOVERY_FAILED',
        }, 0o600);
      } catch {}
    }
    const cleanupOk = !isCleanupErr && stateCleared;
    const startupBlocked = !(rolledBack && cleanupOk);
    const msg = err instanceof RecoveryError ? err.message : `恢复过程中发生错误: ${err.message}`;
    const code = err instanceof RecoveryError ? err.code : 'RECOVERY_FAILED';
    throw new RecoveryError(
      code,
      rolledBack && cleanupOk
        ? `${msg}（已自动回滚全部数据库至恢复前备份）`
        : `${msg}（警告：事务状态文件已保留以阻止启动，请执行 rollback 或核对备份目录: ${backupDir}）`,
      { rolledBack: rolledBack && stateCleared, dbRolledBack: rolledBack, cleanupOk, startupBlocked, backupDir, exitCode: err.exitCode || 1 }
    );
  }
}

// W4 + P1-W4: 针对中断/回滚失败残留的 .admin-recovery-state.json 执行离线全量回滚（含 manifest 完整性、辅助文件清理、数据摘要校验）
function rollbackPendingRecovery(options = {}) {
  const dataDir = path.resolve(String(options.dataDir || ''));
  if (!dataDir) throw new RecoveryError('INVALID_DATA_DIR', '未指定数据目录');
  if (!checkLocalAdminPrivilege(options)) {
    throw new RecoveryError('NOT_LOCAL_ADMIN', '仅本机 Windows 管理员可执行恢复事务回滚', { exitCode: 5 });
  }
  if (isServiceRunning(options)) {
    throw new RecoveryError('SERVICE_RUNNING', '检测到 x.erp 服务仍在运行，请先停止服务后再执行回滚');
  }
  const stateInfo = readRecoveryState(dataDir);
  if (!stateInfo) {
    return { ok: true, rolledBack: false, backupDir: '', message: '未检测到未完成的恢复事务状态文件' };
  }
  if (!stateInfo.valid || !stateInfo.state?.manifestPath) {
    throw new RecoveryError('INVALID_RECOVERY_STATE', stateInfo.error || '恢复事务状态文件缺少有效备份清单路径');
  }
  const realDataDir = getRealRoot(dataDir);
  const checkManifest = validatePathWithinRoot(stateInfo.state.manifestPath, realDataDir, dataDir);
  if (!checkManifest.ok || !fs.existsSync(checkManifest.realResolved)) {
    throw new RecoveryError('MANIFEST_INVALID', '备份清单路径无效或超出授权数据目录');
  }
  if (stateInfo.state.manifestSha256 && sha256File(checkManifest.realResolved) !== stateInfo.state.manifestSha256) {
    throw new RecoveryError('MANIFEST_TAMPERED', '备份清单 SHA-256 校验失败，已保留事务状态文件并拒绝盲目回滚', { rolledBack: false, backupDir: stateInfo.state.backupDir || '' });
  }
  const manifest = JSON.parse(fs.readFileSync(checkManifest.realResolved, 'utf8'));
  const rbRes = rollbackAll(manifest, { detailed: true });
  if (!rbRes.ok) {
    try {
      writeAtomicJsonFile(stateInfo.path, {
        ...stateInfo.state,
        status: 'rollback_failed',
        failedTargets: rbRes.failedTargets,
        lastRollbackAttemptAt: new Date().toISOString(),
      }, 0o600);
    } catch {}
    throw new RecoveryError('ROLLBACK_FAILED', `回滚备份失败（${rbRes.failedTargets.join(', ')}），已保留事务状态文件以阻止启动（备份目录: ${stateInfo.state.backupDir || ''}）`, { rolledBack: false, backupDir: stateInfo.state.backupDir || '' });
  }
  // P1-W6: 回滚后仍须实际扫描并确认遗留敏感临时文件/目录全部清理成功，扫描或清理失败均保留事务状态文件并阻断启动
  const stalePaths = [path.join(dataDir, 'admin-password.txt')];
  try {
    for (const tmpDirPath of scanRecoveryTmpPaths(dataDir)) {
      stalePaths.push(tmpDirPath);
    }
  } catch (scanErr) {
    try {
      writeAtomicJsonFile(stateInfo.path, {
        ...stateInfo.state,
        status: 'cleanup_failed',
        code: 'CLEANUP_SCAN_FAILED',
        lastRollbackAttemptAt: new Date().toISOString(),
      }, 0o600);
    } catch {}
    throw new RecoveryError(
      'CLEANUP_SCAN_FAILED',
      `${scanErr.message}（数据库已回滚，但无法确认临时敏感目录已全部清理，仍保留事务状态文件并阻止启动）`,
      { rolledBack: false, dbRolledBack: true, cleanupOk: false, startupBlocked: true, backupDir: stateInfo.state.backupDir || '' }
    );
  }
  for (const sf of new Set(stalePaths)) {
    if (fs.existsSync(sf)) {
      try {
        secureDeleteAndVerify(sf, { unlinkHook: options.cleanupUnlinkHook });
      } catch (cleanupErr) {
        try {
          writeAtomicJsonFile(stateInfo.path, {
            ...stateInfo.state,
            status: 'cleanup_failed',
            code: 'CLEANUP_FAILED',
            lastRollbackAttemptAt: new Date().toISOString(),
          }, 0o600);
        } catch {}
        throw new RecoveryError(
          'CLEANUP_FAILED',
          `${cleanupErr.message}（数据库已回滚，但因临时敏感文件清理失败仍保留事务状态文件并阻止启动）`,
          { rolledBack: false, dbRolledBack: true, cleanupOk: false, startupBlocked: true, backupDir: stateInfo.state.backupDir || '' }
        );
      }
    }
  }
  secureDeleteAndVerify(stateInfo.path);
  return {
    ok: true,
    rolledBack: true,
    cleanupOk: true,
    startupBlocked: false,
    backupDir: stateInfo.state.backupDir || '',
    restoredCount: Array.isArray(manifest.files) ? manifest.files.length : 0,
    verified: true,
  };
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
    `PENDING_RECOVERY=${res.pendingRecovery && res.pendingRecovery.exists ? '1' : '0'}`,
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
    `CLEANUP_OK=${res.cleanupOk === false ? '0' : '1'}`,
    `STARTUP_BLOCKED=${res.startupBlocked ? '1' : '0'}`,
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
    if (cmd === 'rollback') {
      if (!opts.dataDir) throw new RecoveryError('INVALID_DATA_DIR', '请通过 --data 指定数据目录');
      const res = rollbackPendingRecovery({ dataDir: opts.dataDir, appDir: opts.appDir || '' });
      writeOut(res, false);
      process.exitCode = 0;
      return;
    }
    throw new RecoveryError('UNKNOWN_COMMAND', '用法: win-admin-recovery.js <inspect|apply|rollback> --data <dir> [--format json|kv]');
  } catch (e) {
    const errObj = {
      ok: false,
      code: e instanceof RecoveryError ? e.code : 'ERROR',
      error: e.message || String(e),
      rolledBack: e instanceof RecoveryError ? !!e.rolledBack : false,
      cleanupOk: e instanceof RecoveryError && e.cleanupOk !== undefined ? !!e.cleanupOk : (e instanceof RecoveryError ? e.code !== 'CLEANUP_FAILED' && e.code !== 'STATE_CLEANUP_FAILED' : false),
      startupBlocked: e instanceof RecoveryError && e.startupBlocked !== undefined ? !!e.startupBlocked : true,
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
  RECOVERY_STATE_FILENAME,
  getRecoveryStatePath,
  getRecoveryMinPwdLen,
  validatePathWithinRoot,
  relocateCompanyDirWithConfirmation: ledgerPaths.relocateCompanyDirWithConfirmation,
  restrictPathToAdminOnly,
  verifyPathAdminOnlyAcl,
  computeDbStateDigest,
  secureDeleteAndVerify,
  hashPwd,
  checkPwd,
  RecoveryError,
  inspectDataDir,
  publicInspectResult,
  checkLocalAdminPrivilege,
  verifyServiceAndPermissions,
  createConsistentBackup,
  rollbackAll,
  rollbackPendingRecovery,
  applyAdminRecovery,
  formatInspectKv,
  formatApplyKv,
  hasForbiddenPasswordArg,
};
