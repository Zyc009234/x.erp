'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

function normForCompare(p) {
  const resolved = path.resolve(String(p || ''));
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function realpathWithMissingLeaf(targetPath) {
  let cur = path.resolve(String(targetPath || ''));
  const missing = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    missing.unshift(path.basename(cur));
    cur = parent;
  }
  const baseReal = fs.existsSync(cur) ? fs.realpathSync(cur) : cur;
  return missing.length ? path.join(baseReal, ...missing) : baseReal;
}

function isInsideDir(target, root) {
  const rel = path.relative(normForCompare(root), normForCompare(target));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function validatePathWithinRoot(candidatePath, rootDir, extraLexicalRoot = '') {
  if (!candidatePath || !String(candidatePath).trim()) {
    return { ok: false, code: 'EMPTY_PATH', reason: '目标路径为空', resolved: '', realResolved: '' };
  }
  if (!rootDir || !String(rootDir).trim()) {
    return { ok: false, code: 'EMPTY_ROOT', reason: '授权根目录为空', resolved: '', realResolved: '' };
  }
  const lexRoot = path.resolve(String(extraLexicalRoot || rootDir));
  let realRoot = path.resolve(String(rootDir));
  try { realRoot = fs.realpathSync(realRoot); } catch {}
  const resolved = path.resolve(String(candidatePath));
  const inLex = isInsideDir(resolved, lexRoot) || isInsideDir(resolved, realRoot) || isInsideDir(resolved, path.resolve(String(rootDir)));
  if (!inLex) {
    return { ok: false, code: 'PATH_ESCAPE', reason: `路径超出授权数据目录根目录 (${resolved})`, resolved, realResolved: '' };
  }
  let realResolved = '';
  try {
    realResolved = realpathWithMissingLeaf(resolved);
  } catch (e) {
    return { ok: false, code: 'PATH_RESOLVE_ERROR', reason: `无法解析真实路径: ${e.message}`, resolved, realResolved: '' };
  }
  if (!isInsideDir(realResolved, realRoot)) {
    return { ok: false, code: 'SYMLINK_ESCAPE', reason: `真实路径通过符号链接或重解析点超出授权数据目录根目录 (${realResolved})`, resolved, realResolved };
  }
  return { ok: true, code: 'OK', reason: '', resolved, realResolved };
}

function resolveRegisteredCompanyLedger(companyRow, dataDir, extraLexicalRoot = '') {
  const code = String(companyRow?.code || '').trim();
  const name = String(companyRow?.name || code).trim();
  const rawDir = String(companyRow?.dir || '').trim();
  const enabled = Number(companyRow?.enabled) !== 0;

  if (!code || !/^[a-z0-9_-]{1,32}$/i.test(code)) {
    return {
      ok: false, codeError: 'INVALID_CODE', code, name, enabled, rawDir,
      canonicalDir: '', dbPath: '', exists: false, reason: `账套编码「${code}」格式非法`,
    };
  }
  if (!rawDir) {
    return {
      ok: false, codeError: 'UNREGISTERED_DIR', code, name, enabled, rawDir,
      canonicalDir: '', dbPath: '', exists: false, reason: `账套 [${code}] 未登记数据目录，拒绝使用默认路径替代`,
    };
  }
  const dirCheck = validatePathWithinRoot(rawDir, dataDir, extraLexicalRoot);
  if (!dirCheck.ok) {
    return {
      ok: false, codeError: dirCheck.code, code, name, enabled, rawDir,
      canonicalDir: '', dbPath: path.join(path.resolve(rawDir), 'erp.db'), exists: false,
      reason: `账套 [${code}] 目录校验失败: ${dirCheck.reason}`,
    };
  }
  const dbCandidate = path.join(dirCheck.resolved, 'erp.db');
  const dbCheck = validatePathWithinRoot(dbCandidate, dataDir, extraLexicalRoot);
  if (!dbCheck.ok) {
    return {
      ok: false, codeError: dbCheck.code, code, name, enabled, rawDir,
      canonicalDir: dirCheck.realResolved, dbPath: dbCandidate, exists: false,
      reason: `账套 [${code}] 数据库路径校验失败: ${dbCheck.reason}`,
    };
  }
  const dbPath = dbCheck.realResolved;
  let exists = false;
  try {
    if (fs.existsSync(dbPath)) {
      const lst = fs.lstatSync(dbPath);
      if (lst.isSymbolicLink()) {
        const linkReal = fs.realpathSync(dbPath);
        if (!isInsideDir(linkReal, realpathWithMissingLeaf(dataDir))) {
          return {
            ok: false, codeError: 'SYMLINK_ESCAPE', code, name, enabled, rawDir,
            canonicalDir: dirCheck.realResolved, dbPath, exists: false,
            reason: `账套 [${code}] 数据库文件符号链接指向授权目录之外`,
          };
        }
      }
      const st = fs.statSync(dbPath);
      if (!st.isFile()) {
        return {
          ok: false, codeError: 'INVALID_DB_FILE', code, name, enabled, rawDir,
          canonicalDir: dirCheck.realResolved, dbPath, exists: false,
          reason: `账套 [${code}] 的 erp.db 不是普通文件`,
        };
      }
      exists = true;
    }
  } catch (e) {
    return {
      ok: false, codeError: 'PATH_RESOLVE_ERROR', code, name, enabled, rawDir,
      canonicalDir: dirCheck.realResolved, dbPath, exists: false,
      reason: `账套 [${code}] 数据库文件访问失败: ${e.message}`,
    };
  }
  return {
    ok: true, codeError: '', code, name, enabled, rawDir,
    canonicalDir: dirCheck.realResolved, dbPath, exists, reason: '',
  };
}

function validatePortalLedgers(companies, dataDir, { requireExistingForEnabled = true, extraLexicalRoot = '' } = {}) {
  const rows = Array.isArray(companies) ? companies : [];
  const entries = [];
  const violations = [];
  const seenByPath = new Map();

  for (const c of rows) {
    const res = resolveRegisteredCompanyLedger(c, dataDir, extraLexicalRoot);
    entries.push(res);
    if (!res.ok) {
      if (res.enabled || requireExistingForEnabled || res.codeError !== 'UNREGISTERED_DIR') {
        violations.push(res);
      }
      continue;
    }
    const normDb = normForCompare(res.dbPath);
    if (seenByPath.has(normDb)) {
      const dup = {
        ...res,
        ok: false,
        codeError: 'DUPLICATE_LEDGER_PATH',
        reason: `账套 [${res.code}] 与账套 [${seenByPath.get(normDb)}] 指向同一数据库文件 (${res.dbPath})`,
      };
      violations.push(dup);
    } else {
      seenByPath.set(normDb, res.code);
    }
    if (requireExistingForEnabled && res.enabled && !res.exists) {
      violations.push({
        ...res,
        ok: false,
        codeError: 'LEDGER_DB_MISSING',
        reason: `已启用账套 [${res.code}] 数据库文件缺失 (${res.dbPath})`,
      });
    }
  }
  return { ok: violations.length === 0, entries, violations };
}

function relocateCompanyDirWithConfirmation(regDb, companyRow, newDataDir, { expectedOldRoot, confirmRelocation = false, extraLexicalRoot = '' } = {}) {
  if (confirmRelocation !== true) {
    return { ok: false, code: 'RELOCATION_CONFIRM_REQUIRED', reason: '迁移账套登记路径必须显式确认（confirmRelocation: true）' };
  }
  if (!regDb || !companyRow || !companyRow.id || !companyRow.code) {
    return { ok: false, code: 'INVALID_ARGS', reason: '缺少账套登记信息' };
  }
  if (!expectedOldRoot || !String(expectedOldRoot).trim()) {
    return { ok: false, code: 'OLD_ROOT_REQUIRED', reason: '必须指定原授权根目录 expectedOldRoot' };
  }
  const rawDir = String(companyRow.dir || '').trim();
  if (!rawDir) {
    return { ok: false, code: 'UNREGISTERED_DIR', reason: `账套 [${companyRow.code}] 原登记目录为空，拒绝迁移` };
  }
  const oldRootReal = realpathWithMissingLeaf(expectedOldRoot);
  const oldDirCheck = validatePathWithinRoot(rawDir, expectedOldRoot, expectedOldRoot);
  if (!oldDirCheck.ok) {
    return { ok: false, code: 'OLD_DIR_OUTSIDE_ROOT', reason: `原登记目录不属于 expectedOldRoot: ${oldDirCheck.reason}` };
  }
  const rel = path.relative(normForCompare(oldRootReal), normForCompare(oldDirCheck.realResolved));
  const relOrig = path.relative(oldRootReal, oldDirCheck.realResolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, code: 'OLD_DIR_OUTSIDE_ROOT', reason: '无法安全计算账套相对路径' };
  }
  const newRootReal = realpathWithMissingLeaf(newDataDir);
  const targetDir = relOrig === '' ? newRootReal : path.join(newRootReal, relOrig);
  const targetCheck = validatePathWithinRoot(targetDir, newDataDir, extraLexicalRoot || newDataDir);
  if (!targetCheck.ok) {
    return { ok: false, code: targetCheck.code, reason: `目标目录校验失败: ${targetCheck.reason}` };
  }
  const targetDb = path.join(targetCheck.realResolved, 'erp.db');
  if (!fs.existsSync(targetDb) || !fs.statSync(targetDb).isFile()) {
    return { ok: false, code: 'TARGET_DB_MISSING', reason: `目标账套数据库不存在 (${targetDb})` };
  }
  let ro = null;
  try {
    ro = new DatabaseSync(targetDb, { readOnly: true });
    const chk = ro.prepare('PRAGMA integrity_check').get();
    if (!chk || chk.integrity_check !== 'ok') {
      return { ok: false, code: 'TARGET_DB_CORRUPT', reason: `目标账套数据库完整性校验失败` };
    }
  } catch (e) {
    return { ok: false, code: 'TARGET_DB_CORRUPT', reason: `无法校验目标账套数据库: ${e.message}` };
  } finally {
    try { if (ro) ro.close(); } catch {}
  }
  regDb.prepare('UPDATE companies SET dir = ? WHERE id = ?').run(targetCheck.realResolved, companyRow.id);
  return { ok: true, code: 'OK', oldDir: oldDirCheck.realResolved, newDir: targetCheck.realResolved, dbPath: targetDb };
}

module.exports = {
  normForCompare,
  realpathWithMissingLeaf,
  isInsideDir,
  validatePathWithinRoot,
  resolveRegisteredCompanyLedger,
  validatePortalLedgers,
  relocateCompanyDirWithConfirmation,
};
