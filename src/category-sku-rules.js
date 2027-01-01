'use strict';

const SKU_PREFIX_RE = /^[A-Za-z0-9_-]{1,16}$/;
const MAX_SKU_LEN = 64;
const MIN_DIGITS = 1;
const MAX_DIGITS = 12;
const MAX_RULES = 10000;
const VALID_MODES = new Set(['inherit', 'custom', 'none']);

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function conflictDomainKey(prefix, digits) {
  return `${String(prefix || '').trim().toLowerCase()}|${Number(digits)}`;
}

function maxSeqForDigits(digits) {
  const d = Math.round(Number(digits));
  if (!Number.isInteger(d) || d < MIN_DIGITS || d > MAX_DIGITS) return 0;
  return Math.pow(10, d) - 1;
}

function parseRuleSeqNum(code, prefix, digits) {
  if (!code || typeof code !== 'string') return 0;
  const p = String(prefix || '').trim();
  const d = Math.round(Number(digits));
  if (!p || !Number.isInteger(d) || d < MIN_DIGITS || d > MAX_DIGITS) return 0;
  const re = new RegExp(`^${escapeRegExp(p)}(\\d{${d}})$`, 'i');
  const m = re.exec(code.trim());
  if (!m) return 0;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

function normalizeUsedSkuList(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const x of raw) {
    if (typeof x !== 'string') continue;
    const s = x.trim();
    if (!s || s.length > MAX_SKU_LEN) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(s);
  }
  return out;
}

function recordUsedSkus(usedList, skus) {
  const list = Array.isArray(usedList) ? usedList : [];
  const seen = new Set(list.map(x => String(x || '').trim().toLowerCase()).filter(Boolean));
  let changed = false;
  let next = null;
  for (const raw of (Array.isArray(skus) ? skus : [skus])) {
    if (typeof raw !== 'string') continue;
    const s = raw.trim();
    if (!s || s.length > MAX_SKU_LEN) continue;
    const key = s.toLowerCase();
    if (seen.has(key)) continue;
    if (!next) next = list.slice();
    seen.add(key);
    next.push(s);
    changed = true;
  }
  return changed ? next : list;
}

function normalizeSingleRule(rawRule, opts = {}) {
  const {
    category = '',
    fail = msg => { const e = new Error(msg); e.status = 400; throw e; },
    warehouses = [],
    strictWh = true,
    checkWhAllowed = null,
    prevRule = null,
  } = opts;
  const label = category ? `分类「${category}」` : '分类';
  if (!rawRule || typeof rawRule !== 'object' || Array.isArray(rawRule)) {
    fail(`${label}编码规则格式不正确`);
  }
  const hasPrefix = typeof rawRule.prefix === 'string' && rawRule.prefix.trim() !== '';
  let skuMode = typeof rawRule.skuMode === 'string' ? rawRule.skuMode.trim() : '';
  if (!skuMode) skuMode = hasPrefix ? 'custom' : 'inherit';
  if (!VALID_MODES.has(skuMode)) fail(`${label}编码规则模式无效`);

  const hasWh = typeof rawRule.defaultWh === 'string' && rawRule.defaultWh.trim() !== '';
  let whMode = typeof rawRule.whMode === 'string' ? rawRule.whMode.trim() : '';
  if (!whMode) whMode = hasWh ? 'custom' : 'inherit';
  if (!VALID_MODES.has(whMode)) fail(`${label}默认仓库模式无效`);

  const out = { skuMode, whMode };

  if (skuMode === 'custom') {
    const prefix = String(rawRule.prefix ?? '').trim();
    if (!prefix) fail(`${label}启用自定义编码规则时必须填写前缀`);
    if (!SKU_PREFIX_RE.test(prefix)) {
      fail(`${label}编码前缀「${prefix}」格式不正确（仅限 1～16 位字母、数字、- 或 _）`);
    }
    const rawDigits = rawRule.digits === undefined || rawRule.digits === null || rawRule.digits === '' ? 6 : Number(rawRule.digits);
    const digits = Math.round(rawDigits);
    if (!Number.isInteger(rawDigits) || digits < MIN_DIGITS || digits > MAX_DIGITS) {
      fail(`${label}流水位数须为 ${MIN_DIGITS}～${MAX_DIGITS} 之间的整数`);
    }
    if (prefix.length + digits > MAX_SKU_LEN) {
      fail(`${label}前缀与流水位数之和不能超过 ${MAX_SKU_LEN} 位`);
    }
    const maxSeq = maxSeqForDigits(digits);
    const rawStart = rawRule.startNo === undefined || rawRule.startNo === null || rawRule.startNo === '' ? 1 : Number(rawRule.startNo);
    const startNo = Math.round(rawStart);
    if (!Number.isInteger(rawStart) || startNo < 1 || startNo > maxSeq) {
      fail(`${label}起始序号须为 1～${maxSeq} 之间的整数`);
    }
    out.prefix = prefix;
    out.digits = digits;
    out.startNo = startNo;
  }

  const whMap = new Map((Array.isArray(warehouses) ? warehouses : []).filter(w => w && w.id).map(w => [String(w.id), w]));
  if (rawRule.preserveWh && prevRule && prevRule.whMode === 'custom' && prevRule.defaultWh) {
    out.whMode = 'custom';
    out.defaultWh = prevRule.defaultWh;
  } else if (whMode === 'custom') {
    const wid = String(rawRule.defaultWh ?? '').trim();
    if (!wid) {
      if (strictWh) fail(`${label}启用自定义默认仓库时必须选择仓库`);
      out.whMode = 'inherit';
    } else {
      const w = whMap.get(wid);
      if (strictWh) {
        if (!w || w.systemTransit) fail(`${label}默认仓库不存在或不可用`, 400);
        if (w.archived) fail(`${label}默认仓库「${w.name || wid}」已停用，请先启用或改选其他仓库`, 400);
        const unchanged = prevRule && prevRule.whMode === 'custom' && prevRule.defaultWh === wid;
        if (!unchanged && typeof checkWhAllowed === 'function') checkWhAllowed(wid);
        out.defaultWh = wid;
      } else {
        if (!w || w.systemTransit) {
          out.whMode = 'inherit';
        } else {
          out.defaultWh = wid;
        }
      }
    }
  }

  if (out.skuMode === 'inherit' && out.whMode === 'inherit') return null;
  return out;
}

function cleanCategorySkuRules(rawMap, opts = {}) {
  const {
    categoryName = v => String(v || '').trim(),
    fail = msg => { const e = new Error(msg); e.status = 400; throw e; },
    warehouses = [],
    strictWh = true,
    checkWhAllowed = null,
    prevRules = null,
  } = opts;
  if (rawMap === null || rawMap === undefined) return {};
  if (typeof rawMap !== 'object' || Array.isArray(rawMap)) fail('商品分类编码规则格式不正确');
  const entries = Object.entries(rawMap);
  if (entries.length > MAX_RULES) fail(`商品分类编码规则最多支持 ${MAX_RULES} 条`);
  const prev = prevRules && typeof prevRules === 'object' && !Array.isArray(prevRules) ? prevRules : {};
  const next = {};
  for (const [rawKey, rawRule] of entries) {
    if (!rawRule || typeof rawRule !== 'object' || Array.isArray(rawRule)) {
      if (strictWh) fail(`分类「${rawKey}」编码规则格式不正确`);
      continue;
    }
    let key;
    try {
      key = categoryName(rawKey, false);
    } catch (e) {
      if (strictWh) fail(`分类「${rawKey}」：${e.message}`);
      continue;
    }
    if (!key) continue;
    const cleaned = normalizeSingleRule(rawRule, {
      category: key,
      fail,
      warehouses,
      strictWh,
      checkWhAllowed,
      prevRule: prev[key] || null,
    });
    if (cleaned) next[key] = cleaned;
  }
  return next;
}

function resolveCategoryRule(rulesMap, categoryPath, categoryNameFn) {
  const empty = {
    category: '',
    matched: false,
    prefix: '',
    digits: 0,
    startNo: 1,
    sourceCategory: '',
    inherited: false,
    domainKey: '',
    disabledBy: '',
    defaultWh: '',
    whSourceCategory: '',
    whInherited: false,
    whDisabledBy: '',
  };
  if (!rulesMap || typeof rulesMap !== 'object' || Array.isArray(rulesMap)) return empty;
  const raw = String(categoryPath || '').trim();
  if (!raw) return empty;
  let normPath = raw;
  if (typeof categoryNameFn === 'function') {
    try { normPath = categoryNameFn(raw, true); } catch { normPath = raw; }
  }
  if (!normPath) return empty;
  const parts = normPath.split('/').map(x => x.trim()).filter(Boolean);
  if (!parts.length) return empty;
  const out = { ...empty, category: normPath };
  let skuResolved = false;
  let whResolved = false;
  for (let i = parts.length; i >= 1; i--) {
    const anc = parts.slice(0, i).join('/');
    const rule = rulesMap[anc];
    if (!rule || typeof rule !== 'object') continue;
    if (!skuResolved) {
      const mode = rule.skuMode || (rule.prefix ? 'custom' : 'inherit');
      if (mode === 'custom' && typeof rule.prefix === 'string' && SKU_PREFIX_RE.test(rule.prefix.trim())) {
        const prefix = rule.prefix.trim();
        const digits = Math.min(MAX_DIGITS, Math.max(MIN_DIGITS, Math.round(Number(rule.digits) || 6)));
        const maxSeq = maxSeqForDigits(digits);
        const startNo = Math.min(maxSeq, Math.max(1, Math.round(Number(rule.startNo) || 1)));
        out.matched = true;
        out.prefix = prefix;
        out.digits = digits;
        out.startNo = startNo;
        out.sourceCategory = anc;
        out.inherited = anc !== normPath;
        out.domainKey = conflictDomainKey(prefix, digits);
        skuResolved = true;
      } else if (mode === 'none') {
        out.disabledBy = anc;
        skuResolved = true;
      }
    }
    if (!whResolved) {
      const wMode = rule.whMode || (rule.defaultWh ? 'custom' : 'inherit');
      if (wMode === 'custom' && typeof rule.defaultWh === 'string' && rule.defaultWh.trim()) {
        out.defaultWh = rule.defaultWh.trim();
        out.whSourceCategory = anc;
        out.whInherited = anc !== normPath;
        whResolved = true;
      } else if (wMode === 'none') {
        out.whDisabledBy = anc;
        whResolved = true;
      }
    }
    if (skuResolved && whResolved) break;
  }
  return out;
}

function sanitizeCategorySkuRulesForScope(rulesMap, visibleWhSet) {
  if (!rulesMap || typeof rulesMap !== 'object' || Array.isArray(rulesMap)) return {};
  const out = {};
  for (const [k, r] of Object.entries(rulesMap)) {
    if (!r || typeof r !== 'object') continue;
    const copy = { ...r };
    if (visibleWhSet && copy.whMode === 'custom' && copy.defaultWh && !visibleWhSet.has(String(copy.defaultWh))) {
      copy.whMode = 'inherit';
      delete copy.defaultWh;
      copy.defaultWhHidden = true;
    }
    out[k] = copy;
  }
  return out;
}

function computeNextCategorySku({
  rule,
  products = [],
  codesOf = p => [p?.sku, p?.barcode, ...(p?.units || []).map(u => u?.barcode)].filter(Boolean),
  usedProductSkus = [],
  productSkuSeq = {},
  extraUsedLower = null,
  count = 1,
}) {
  if (!rule || !rule.matched || !rule.prefix || !rule.digits) {
    return { ok: false, overflow: false, message: '未命中有效的商品分类编码规则' };
  }
  const need = Math.max(1, Math.min(200, Math.round(Number(count) || 1)));
  const maxForDigits = maxSeqForDigits(rule.digits);
  const takenLower = new Set();
  let hi = Math.max((Number(rule.startNo) || 1) - 1, Number(productSkuSeq?.[rule.domainKey]) || 0);

  for (const p of products) {
    if (!p) continue;
    if (p.sku) {
      const seqN = parseRuleSeqNum(String(p.sku), rule.prefix, rule.digits);
      if (seqN > hi) hi = seqN;
    }
    for (const c of codesOf(p)) {
      if (c) takenLower.add(String(c).trim().toLowerCase());
    }
  }
  for (const s of (Array.isArray(usedProductSkus) ? usedProductSkus : [])) {
    if (!s) continue;
    const strVal = String(s).trim();
    if (!strVal) continue;
    takenLower.add(strVal.toLowerCase());
    const seqN = parseRuleSeqNum(strVal, rule.prefix, rule.digits);
    if (seqN > hi) hi = seqN;
  }
  if (extraUsedLower) {
    for (const s of extraUsedLower) {
      if (!s) continue;
      const lv = String(s).trim().toLowerCase();
      if (!lv) continue;
      takenLower.add(lv);
      const seqN = parseRuleSeqNum(lv, rule.prefix, rule.digits);
      if (seqN > hi) hi = seqN;
    }
  }

  const maxCode = rule.prefix + '9'.repeat(rule.digits);
  const skus = [];
  let n = hi + 1;
  let lastNum = hi;
  for (let i = 0; i < need; i++) {
    while (n <= maxForDigits && takenLower.has((rule.prefix + String(n).padStart(rule.digits, '0')).toLowerCase())) {
      n++;
    }
    if (n > maxForDigits) {
      return {
        ok: false,
        overflow: true,
        maxCode,
        message: `分类「${rule.sourceCategory || rule.category}」编码规则（前缀 ${rule.prefix} + ${rule.digits} 位）流水号已达上限（${maxCode}），${need > 1 ? `无法一次分配 ${need} 个编码；` : '无法继续自动编号；'}请调整位数或前缀，或手动填写编码`,
      };
    }
    const cand = rule.prefix + String(n).padStart(rule.digits, '0');
    skus.push(cand);
    takenLower.add(cand.toLowerCase());
    lastNum = n;
    n++;
  }
  return {
    ok: true,
    skus,
    nextSku: skus[0],
    lastNum,
    domainKey: rule.domainKey,
    maxCode,
  };
}

function migrateCategorySkuRules(rulesMap, mappingsMap, deletedSet) {
  const src = rulesMap && typeof rulesMap === 'object' && !Array.isArray(rulesMap) ? rulesMap : {};
  const next = { ...src };
  let migrated = 0;
  let keptTarget = 0;
  let removed = 0;
  if (deletedSet && deletedSet.size) {
    for (const delKey of deletedSet) {
      if (Object.prototype.hasOwnProperty.call(next, delKey)) {
        delete next[delKey];
        removed++;
      }
    }
  }
  if (mappingsMap && mappingsMap.size) {
    const staged = [];
    for (const [from, to] of mappingsMap.entries()) {
      if (!from || !to || from === to) continue;
      if (Object.prototype.hasOwnProperty.call(next, from)) {
        staged.push([from, to, next[from]]);
        delete next[from];
      }
    }
    for (const [, to, rule] of staged) {
      if (Object.prototype.hasOwnProperty.call(next, to)) {
        keptTarget++;
      } else {
        next[to] = rule;
        migrated++;
      }
    }
  }
  return { rules: next, migrated, keptTarget, removed };
}

function clearWarehouseFromCategoryRules(rulesMap, warehouseId) {
  const src = rulesMap && typeof rulesMap === 'object' && !Array.isArray(rulesMap) ? rulesMap : {};
  const wid = String(warehouseId || '').trim();
  if (!wid) return { rules: src, changed: 0 };
  const next = {};
  let changed = 0;
  for (const [k, r] of Object.entries(src)) {
    if (!r || typeof r !== 'object') continue;
    if (r.whMode === 'custom' && String(r.defaultWh || '') === wid) {
      changed++;
      const copy = { ...r, whMode: 'inherit' };
      delete copy.defaultWh;
      if (copy.skuMode === 'inherit' && copy.whMode === 'inherit') continue;
      next[k] = copy;
    } else {
      next[k] = r;
    }
  }
  return { rules: next, changed };
}

function listSharedDomains(rulesMap, allCategories = [], categoryNameFn = null) {
  const map = {};
  if (!rulesMap || typeof rulesMap !== 'object') return map;
  const catSet = new Set();
  for (const k of Object.keys(rulesMap)) if (k) catSet.add(k);
  for (const c of allCategories) if (c) catSet.add(c);
  for (const c of catSet) {
    const res = resolveCategoryRule(rulesMap, c, categoryNameFn);
    if (!res.matched || !res.domainKey) continue;
    if (!map[res.domainKey]) map[res.domainKey] = [];
    if (!map[res.domainKey].includes(res.category)) map[res.domainKey].push(res.category);
  }
  for (const k of Object.keys(map)) {
    map[k].sort((a, b) => a.localeCompare(b, 'zh-CN'));
  }
  return map;
}

module.exports = {
  SKU_PREFIX_RE,
  MAX_SKU_LEN,
  MIN_DIGITS,
  MAX_DIGITS,
  MAX_RULES,
  conflictDomainKey,
  maxSeqForDigits,
  parseRuleSeqNum,
  normalizeUsedSkuList,
  recordUsedSkus,
  normalizeSingleRule,
  cleanCategorySkuRules,
  resolveCategoryRule,
  sanitizeCategorySkuRulesForScope,
  computeNextCategorySku,
  migrateCategorySkuRules,
  clearWarehouseFromCategoryRules,
  listSharedDomains,
};
