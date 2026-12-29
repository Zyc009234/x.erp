'use strict';

const DEFAULT_SCRAP_CONFIG = {
  enabled: false,
  categories: ['金属废料', '机电旧件', '包材耗材废品', '报废设备'],
  sources: ['领用退旧', '报废转入', '资产退役', '生产边角料'],
  disposalMethods: ['回收变卖', '返修再利用', '委外拆解', '无害化报废'],
  valuationMode: 'zero', // 'zero' | 'residual' | 'weight'
  requireApproval: true,
  allowDisposeWithoutReceipt: false,
};

const DEFAULT_SPECIAL_CONFIG = {
  enabled: false,
  mode: 'tag', // 'warehouse' | 'category' | 'tag'
  tags: ['专项资金', '应急储备', '项目专用'],
  designatedWhIds: [],
  designatedCategories: [],
  requireTagOnSpecialWh: false,
  separateSummary: true,
};

function createSpecialMaterials(deps) {
  const {
    route, tx, get, list, put, del, getMeta, setMeta, uid, fail, audit, str,
    today, isDate, round2, round4, DEFAULT_WH,
    userStoreScope, assertWhAllowed, seesCost, computeMaterialSummary, prepareMaterialData,
  } = deps;

  const getWhScope = ctx => (deps.userWhScope ? deps.userWhScope(ctx) : userStoreScope(ctx));
  const checkWh = (ctx, whId, label) => {
    if (assertWhAllowed) return assertWhAllowed(ctx, whId, label);
    const sc = getWhScope(ctx);
    if (!sc) return;
    if (sc.size === 0 || !whId || !sc.has(whId)) fail(`无权操作其他门店或未授权仓库的${label}`, 403);
  };
  const cleanStrList = (arr, fallback, maxLen = 40, maxCount = 50) => {
    if (!Array.isArray(arr)) return [...fallback];
    const out = [...new Set(arr.map(x => str(x, maxLen)).filter(Boolean))].slice(0, maxCount);
    return out;
  };

  function getScrapConfig() {
    const raw = (getMeta('settings', {}) || {}).scrapMaterialConfig;
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_SCRAP_CONFIG, categories: [...DEFAULT_SCRAP_CONFIG.categories], sources: [...DEFAULT_SCRAP_CONFIG.sources], disposalMethods: [...DEFAULT_SCRAP_CONFIG.disposalMethods] };
    return {
      enabled: !!raw.enabled,
      categories: cleanStrList(raw.categories, DEFAULT_SCRAP_CONFIG.categories),
      sources: cleanStrList(raw.sources, DEFAULT_SCRAP_CONFIG.sources),
      disposalMethods: cleanStrList(raw.disposalMethods, DEFAULT_SCRAP_CONFIG.disposalMethods),
      valuationMode: ['zero', 'residual', 'weight'].includes(raw.valuationMode) ? raw.valuationMode : 'zero',
      requireApproval: raw.requireApproval !== false,
      allowDisposeWithoutReceipt: !!raw.allowDisposeWithoutReceipt,
    };
  }

  function getSpecialConfig() {
    const raw = (getMeta('settings', {}) || {}).specialMaterialConfig;
    if (!raw || typeof raw !== 'object') return { ...DEFAULT_SPECIAL_CONFIG, tags: [...DEFAULT_SPECIAL_CONFIG.tags], designatedWhIds: [], designatedCategories: [] };
    return {
      enabled: !!raw.enabled,
      mode: ['warehouse', 'category', 'tag'].includes(raw.mode) ? raw.mode : 'tag',
      tags: cleanStrList(raw.tags, DEFAULT_SPECIAL_CONFIG.tags),
      designatedWhIds: cleanStrList(raw.designatedWhIds, [], 64, 100),
      designatedCategories: cleanStrList(raw.designatedCategories, [], 130, 200),
      requireTagOnSpecialWh: !!raw.requireTagOnSpecialWh,
      separateSummary: raw.separateSummary !== false,
    };
  }

  function fmtUnitSplit(rows, field) {
    const m = new Map();
    for (const r of (rows || [])) {
      const u = String(r.unit || '件').trim() || '件';
      const q = round4((m.get(u) || 0) + (+r[field] || 0));
      if (Math.abs(q) > 1e-8) m.set(u, q);
      else m.delete(u);
    }
    const entries = [...m.entries()].sort((a, b) => a[0].localeCompare(b[0], 'zh-CN'));
    if (!entries.length) return { mixed: false, units: [], text: '0', num: 0, breakdown: [] };
    if (entries.length === 1) return { mixed: false, units: [entries[0][0]], text: `${round4(entries[0][1])} ${entries[0][0]}`, num: round4(entries[0][1]), breakdown: [{ unit: entries[0][0], qty: round4(entries[0][1]) }] };
    return { mixed: true, units: entries.map(([u]) => u), text: entries.map(([u, q]) => `${round4(q)} ${u}`).join(' / '), num: null, breakdown: entries.map(([u, q]) => ({ unit: u, qty: round4(q) })) };
  }

  function maskScrap(ctx, rec) {
    if (!rec) return rec;
    if (seesCost(ctx.perms)) return rec;
    const { unitValue: _u, totalValue: _t, disposalIncome: _d, ...rest } = rec;
    return rest;
  }

  function activeScrapRecords() {
    return list('scrapRecords').filter(r => r && r.status === '已生效');
  }

  function refInRemainingQty(inRec, excludeId = '') {
    const used = list('scrapRecords')
      .filter(r => r && r.id !== excludeId && r.dir === 'dispose' && r.refInId === inRec.id && ['待审核', '已生效'].includes(r.status))
      .reduce((s, r) => s + (+r.qty || 0), 0);
    return round4((+inRec.qty || 0) - used);
  }

  function poolRemainingQty(wh, category, itemName, unit, excludeId = '') {
    let inQ = 0, outQ = 0;
    for (const r of list('scrapRecords')) {
      if (!r || r.id === excludeId) continue;
      if ((r.wh || DEFAULT_WH) !== wh) continue;
      if ((r.category || '') !== category || (r.itemName || '') !== itemName || (r.unit || '件') !== unit) continue;
      if (r.dir === 'in' && r.status === '已生效') inQ += (+r.qty || 0);
      if (r.dir === 'dispose' && ['待审核', '已生效'].includes(r.status)) outQ += (+r.qty || 0);
    }
    return round4(inQ - outQ);
  }

  function validateStockDocSpecialTag(wh, bodyTag) {
    const cfg = getSpecialConfig();
    const tag = str(bodyTag, 40);
    if (cfg.enabled && cfg.mode === 'warehouse' && cfg.requireTagOnSpecialWh && cfg.designatedWhIds.includes(wh) && !tag) {
      fail('所选仓库已设为专项物资专用仓，请填写「专项标签」；如需调整规则，请管理员前往「系统设置 → 废旧与专项物资配置」修改', 400);
    }
    return tag;
  }

  // ---------- #156 配置接口 ----------
  route('GET', '/api/settings/scrap-config', () => getScrapConfig());
  route('PUT', '/api/settings/scrap-config', ctx => tx(() => {
    const b = ctx.body || {};
    const cur = getScrapConfig();
    const next = {
      enabled: 'enabled' in b ? !!b.enabled : cur.enabled,
      categories: 'categories' in b ? cleanStrList(b.categories, cur.categories) : cur.categories,
      sources: 'sources' in b ? cleanStrList(b.sources, cur.sources) : cur.sources,
      disposalMethods: 'disposalMethods' in b ? cleanStrList(b.disposalMethods, cur.disposalMethods) : cur.disposalMethods,
      valuationMode: 'valuationMode' in b ? (['zero', 'residual', 'weight'].includes(b.valuationMode) ? b.valuationMode : fail('不支持的计价口径，可选 zero / residual / weight', 400)) : cur.valuationMode,
      requireApproval: 'requireApproval' in b ? !!b.requireApproval : cur.requireApproval,
      allowDisposeWithoutReceipt: 'allowDisposeWithoutReceipt' in b ? !!b.allowDisposeWithoutReceipt : cur.allowDisposeWithoutReceipt,
    };
    if (next.enabled && !next.categories.length) fail('开启废旧物资管理时请至少保留一个废旧类别', 400);
    if (next.enabled && !next.sources.length) fail('开启废旧物资管理时请至少保留一个入账来源', 400);
    if (next.enabled && !next.disposalMethods.length) fail('开启废旧物资管理时请至少保留一种处置方式', 400);
    const s = getMeta('settings', {});
    s.scrapMaterialConfig = next;
    setMeta('settings', s);
    audit(ctx, '更新废旧物资配置', `启用=${next.enabled ? '是' : '否'} 计价=${next.valuationMode} 需审核=${next.requireApproval ? '是' : '否'}`);
    return next;
  }), { admin: true });

  // ---------- #156 台账 CRUD / 审批 / 作废 / 汇总 ----------
  route('GET', '/api/scrap-records', ctx => {
    const q = ctx.query || new URLSearchParams();
    const scope = getWhScope(ctx);
    const dir = str(q.get('dir'), 16);
    const status = str(q.get('status'), 16);
    const wh = str(q.get('wh'), 64);
    const category = str(q.get('category'), 40);
    const from = str(q.get('from'), 10);
    const to = str(q.get('to'), 10);
    if (wh && scope && !scope.has(wh)) fail('无权查看未授权仓库的废旧物资台账', 403);
    return list('scrapRecords')
      .filter(r => {
        if (!r) return false;
        const rWh = r.wh || DEFAULT_WH;
        if (scope && !scope.has(rWh)) return false;
        if (wh && rWh !== wh) return false;
        if (dir && r.dir !== dir) return false;
        if (status && r.status !== status) return false;
        if (category && r.category !== category) return false;
        if (from && r.date < from) return false;
        if (to && r.date > to) return false;
        return true;
      })
      .sort((a, b) => (b.date || '').localeCompare(a.date || '') || String(b.createdAt || '').localeCompare(String(a.createdAt || '')))
      .map(r => maskScrap(ctx, r));
  }, { perm: ctx => ctx.perms.has('inv.view') ? 'inv.view' : ctx.perms.has('inv.in') ? 'inv.in' : 'inv.out' });

  route('POST', '/api/scrap-records', ctx => tx(() => {
    const cfg = getScrapConfig();
    if (!cfg.enabled) fail('「废旧物资管理」未启用，请管理员前往「系统设置 → 废旧与专项物资配置」开启并配置类别与计价口径', 400);
    const b = ctx.body || {};
    const idem = str(b.idempotencyKey, 100);
    if (idem) {
      const existing = list('scrapRecords').find(r => r && r.idempotencyKey === idem && r.creatorId === ctx.user.id);
      if (existing) return maskScrap(ctx, existing);
    }
    const dir = b.dir === 'dispose' ? 'dispose' : (b.dir === 'in' ? 'in' : fail('台账方向须为 in（收旧入账）或 dispose（处置核销）', 400));
    const needPerm = dir === 'in' ? 'inv.in' : 'inv.out';
    if (!ctx.perms.has(needPerm) && ctx.user.role !== 'admin') fail(`没有权限：${dir === 'in' ? '入库' : '出库'}`, 403);
    const wh = str(b.wh, 64) || DEFAULT_WH;
    const whObj = get('warehouses', wh) || fail('仓库不存在', 400);
    if (whObj.archived || whObj.systemTransit) fail('不能在停用仓或系统在途仓登记废旧物资', 400);
    checkWh(ctx, wh, '废旧物资台账');
    const date = isDate(b.date) ? b.date : today();
    if (date > today()) fail('登记日期不能晚于今天', 400);
    const category = str(b.category, 40) || fail('请选择废旧物资类别', 400);
    if (cfg.categories.length && !cfg.categories.includes(category)) fail(`废旧类别「${category}」不在当前配置中，请管理员到「系统设置 → 废旧与专项物资配置」维护`, 400);
    const itemName = str(b.itemName, 120) || fail('请填写废旧物资名称', 400);
    const unit = str(b.unit, 20) || (cfg.valuationMode === 'weight' ? 'kg' : '件');
    const qty = round4(Number(b.qty));
    if (!Number.isFinite(qty) || qty <= 0) fail('数量必须大于 0', 400);
    const weightKg = b.weightKg != null && b.weightKg !== '' ? round4(Number(b.weightKg)) : 0;
    if (!Number.isFinite(weightKg) || weightKg < 0) fail('重量不能为负数', 400);
    if (cfg.valuationMode === 'weight' && weightKg <= 0 && !['kg', '千克', '公斤', '吨', 'g'].includes(unit.toLowerCase())) {
      fail('当前废旧计价口径为「按重量计价」，请填写大于 0 的重量（kg）或改用重量单位', 400);
    }

    let source = '', disposalMethod = '', refInId = '';
    if (dir === 'in') {
      source = str(b.source, 40) || cfg.sources[0] || '';
      if (cfg.sources.length && source && !cfg.sources.includes(source)) fail(`入账来源「${source}」不在当前配置中，请管理员到「系统设置 → 废旧与专项物资配置」维护`, 400);
    } else {
      disposalMethod = str(b.disposalMethod, 40) || cfg.disposalMethods[0] || '';
      if (cfg.disposalMethods.length && disposalMethod && !cfg.disposalMethods.includes(disposalMethod)) fail(`处置方式「${disposalMethod}」不在当前配置中，请管理员到「系统设置 → 废旧与专项物资配置」维护`, 400);
      refInId = str(b.refInId, 64);
      if (refInId) {
        const inRec = get('scrapRecords', refInId) || fail('关联的废旧入账单不存在', 404);
        if (inRec.dir !== 'in' || inRec.status !== '已生效') fail('关联的废旧入账单尚未生效或已作废，不能处置', 409);
        checkWh(ctx, inRec.wh || DEFAULT_WH, '关联废旧入账单');
        if ((inRec.wh || DEFAULT_WH) !== wh) fail('处置仓库必须与关联废旧入账单一致', 400);
        if (inRec.category !== category || inRec.itemName !== itemName || inRec.unit !== unit) {
          fail(`处置物资信息（${category} · ${itemName} · ${unit}）必须与关联入账单（${inRec.category} · ${inRec.itemName} · ${inRec.unit}）一致`, 400);
        }
        const refRem = refInRemainingQty(inRec);
        const poolRem = poolRemainingQty(inRec.wh || DEFAULT_WH, inRec.category, inRec.itemName, inRec.unit);
        const avail = Math.min(refRem, poolRem);
        if (qty > avail + 1e-6) fail(`超出可处置余额（剩余 ${Math.max(0, avail)} ${inRec.unit}，本次 ${qty} ${unit}）`, 409);
      } else if (!cfg.allowDisposeWithoutReceipt) {
        const rem = poolRemainingQty(wh, category, itemName, unit);
        if (qty > rem + 1e-6) fail(`当前「${category} · ${itemName}」可处置废旧余额不足（可用 ${Math.max(0, rem)} ${unit}，本次 ${qty} ${unit}）；请先登记收旧入账，或由管理员在「系统设置 → 废旧与专项物资配置」开启「允许无入账直接处置」`, 409);
      }
    }

    const canC = seesCost(ctx.perms) || ctx.user.role === 'admin';
    let unitValue = 0, totalValue = 0, disposalIncome = 0;
    if (canC && cfg.valuationMode !== 'zero') {
      unitValue = round4(Math.max(0, Number(b.unitValue) || 0));
      const base = cfg.valuationMode === 'weight' ? (weightKg > 0 ? weightKg : qty) : qty;
      totalValue = b.totalValue != null && b.totalValue !== '' ? round2(Math.max(0, Number(b.totalValue) || 0)) : round2(base * unitValue);
    }
    if (canC && dir === 'dispose') disposalIncome = round2(Math.max(0, Number(b.disposalIncome) || 0));

    const productId = str(b.productId, 64);
    const prod = productId ? get('products', productId) : null;
    const status = cfg.requireApproval ? '待审核' : '已生效';
    const noPrefix = dir === 'in' ? 'FJ' : 'CZ';
    const seq = list('scrapRecords').filter(r => r && r.dir === dir && r.date === date).length + 1;
    const no = `${noPrefix}${date.replace(/-/g, '')}${String(seq).padStart(3, '0')}`;
    const rec = {
      id: uid(), no, dir, date, wh, storeId: wh,
      category, source, disposalMethod, refInId,
      productId: prod ? prod.id : productId,
      productNameSnapshot: prod ? prod.name : itemName,
      itemName, spec: str(b.spec, 80), unit, qty, weightKg,
      valuationMode: cfg.valuationMode, unitValue, totalValue, disposalIncome,
      recipient: str(b.recipient, 80), remark: str(b.remark, 500),
      status, ...(idem ? { idempotencyKey: idem } : {}),
      creatorId: ctx.user.id, creator: ctx.user.name, createdAt: new Date().toISOString(),
      ...(status === '已生效' ? { approvedAt: new Date().toISOString(), approver: ctx.user.name } : {}),
    };
    put('scrapRecords', rec);
    audit(ctx, dir === 'in' ? '登记废旧收旧' : '登记废旧处置', `${no} ${category} ${itemName} ${qty}${unit}`);
    return maskScrap(ctx, rec);
  }));

  route('POST', '/api/scrap-records/:id/approve', ctx => tx(() => {
    const rec = get('scrapRecords', ctx.params.id) || fail('废旧台账记录不存在', 404);
    checkWh(ctx, rec.wh || DEFAULT_WH, '废旧物资台账');
    if (rec.status !== '待审核') fail(`当前状态为「${rec.status}」，不能审核`, 409);
    const cfg = getScrapConfig();
    if (rec.dir === 'dispose') {
      if (rec.refInId) {
        const inRec = get('scrapRecords', rec.refInId);
        if (!inRec || inRec.status !== '已生效') fail('关联入账单已失效，请驳回此处置单', 409);
        const refRem = refInRemainingQty(inRec, rec.id);
        const poolRem = poolRemainingQty(inRec.wh || DEFAULT_WH, inRec.category, inRec.itemName, inRec.unit, rec.id);
        const avail = Math.min(refRem, poolRem);
        if (rec.qty > avail + 1e-6) fail(`可处置废旧余额不足（剩余 ${Math.max(0, avail)} ${inRec.unit}，本次 ${rec.qty}），无法审核通过`, 409);
      } else if (!cfg.allowDisposeWithoutReceipt) {
        const rem = poolRemainingQty(rec.wh || DEFAULT_WH, rec.category, rec.itemName, rec.unit, rec.id);
        if (rec.qty > rem + 1e-6) fail(`废旧余额不足（可用 ${Math.max(0, rem)}，本次 ${rec.qty}），无法审核通过`, 409);
      }
    }
    const b = ctx.body || {};
    const canC = seesCost(ctx.perms) || ctx.user.role === 'admin';
    let { unitValue, totalValue, disposalIncome } = rec;
    if (canC && cfg.valuationMode !== 'zero' && (b.unitValue !== undefined || b.totalValue !== undefined)) {
      unitValue = b.unitValue !== undefined ? round4(Math.max(0, Number(b.unitValue) || 0)) : unitValue;
      const base = cfg.valuationMode === 'weight' ? (rec.weightKg > 0 ? rec.weightKg : rec.qty) : rec.qty;
      totalValue = b.totalValue != null && b.totalValue !== '' ? round2(Math.max(0, Number(b.totalValue) || 0)) : round2(base * unitValue);
    }
    if (canC && rec.dir === 'dispose' && b.disposalIncome !== undefined) {
      disposalIncome = round2(Math.max(0, Number(b.disposalIncome) || 0));
    }
    const next = { ...rec, unitValue, totalValue, disposalIncome, status: '已生效', approver: ctx.user.name, approvedAt: new Date().toISOString() };
    put('scrapRecords', next);
    audit(ctx, '审核通过废旧台账', rec.no);
    return maskScrap(ctx, next);
  }), { perm: 'inv.approve' });

  route('POST', '/api/scrap-records/:id/reject', ctx => tx(() => {
    const rec = get('scrapRecords', ctx.params.id) || fail('废旧台账记录不存在', 404);
    checkWh(ctx, rec.wh || DEFAULT_WH, '废旧物资台账');
    if (rec.status !== '待审核') fail(`当前状态为「${rec.status}」，不能驳回`, 409);
    const reason = str((ctx.body || {}).reason, 200) || fail('请填写驳回原因', 400);
    const next = { ...rec, status: '已驳回', approver: ctx.user.name, approvedAt: new Date().toISOString(), rejectReason: reason };
    put('scrapRecords', next);
    audit(ctx, '驳回废旧台账', `${rec.no} ${reason}`);
    return maskScrap(ctx, next);
  }), { perm: 'inv.approve' });

  route('POST', '/api/scrap-records/:id/void', ctx => tx(() => {
    const rec = get('scrapRecords', ctx.params.id) || fail('废旧台账记录不存在', 404);
    checkWh(ctx, rec.wh || DEFAULT_WH, '废旧物资台账');
    const needPerm = rec.dir === 'in' ? 'inv.in' : 'inv.out';
    if (!ctx.perms.has(needPerm) && !ctx.perms.has('inv.approve') && ctx.user.role !== 'admin') fail('没有作废权限', 403);
    if (rec.status === '已作废') return maskScrap(ctx, rec);
    if (rec.dir === 'in') {
      const linked = list('scrapRecords').filter(r => r && r.dir === 'dispose' && r.refInId === rec.id && ['待审核', '已生效'].includes(r.status));
      if (linked.length) fail(`该收旧入账单已关联 ${linked.length} 笔有效处置记录，请先作废处置记录`, 409);
      const net = poolRemainingQty(rec.wh || DEFAULT_WH, rec.category, rec.itemName, rec.unit, rec.id);
      if (net < -1e-6) fail('作废该入账单会导致废旧结存为负，请先作废对应处置记录', 409);
    }
    const next = { ...rec, status: '已作废', voidBy: ctx.user.name, voidAt: new Date().toISOString(), voidReason: str((ctx.body || {}).reason, 200) };
    put('scrapRecords', next);
    audit(ctx, '作废废旧台账', rec.no);
    return maskScrap(ctx, next);
  }), { perm: ctx => ctx.perms.has('inv.approve') ? 'inv.approve' : (ctx.perms.has('inv.in') ? 'inv.in' : 'inv.out') });

  route('GET', '/api/scrap-records/summary', ctx => {
    const q = ctx.query || new URLSearchParams();
    const scope = getWhScope(ctx);
    const wh = str(q.get('wh'), 64);
    const from = str(q.get('from'), 10);
    const to = str(q.get('to'), 10);
    if (wh && scope && !scope.has(wh)) fail('无权查看未授权仓库的废旧汇总', 403);
    const canC = seesCost(ctx.perms) || ctx.user.role === 'admin';
    const recs = activeScrapRecords().filter(r => {
      const rWh = r.wh || DEFAULT_WH;
      if (scope && !scope.has(rWh)) return false;
      if (wh && rWh !== wh) return false;
      if (from && r.date < from) return false;
      if (to && r.date > to) return false;
      return true;
    });
    const inRows = recs.filter(r => r.dir === 'in');
    const dispRows = recs.filter(r => r.dir === 'dispose');
    const byCatMap = new Map();
    for (const r of recs) {
      const k = r.category || '未分类';
      const g = byCatMap.get(k) || { category: k, inRows: [], dispRows: [], inVal: 0, dispVal: 0, dispIncome: 0, inWeight: 0, dispWeight: 0 };
      if (r.dir === 'in') { g.inRows.push(r); g.inVal += (+r.totalValue || 0); g.inWeight += (+r.weightKg || 0); }
      else { g.dispRows.push(r); g.dispVal += (+r.totalValue || 0); g.dispIncome += (+r.disposalIncome || 0); g.dispWeight += (+r.weightKg || 0); }
      byCatMap.set(k, g);
    }
    const buildOnHand = (ins, outs) => {
      const m = new Map();
      for (const r of ins) { const u = r.unit || '件'; m.set(u, round4((m.get(u) || 0) + (+r.qty || 0))); }
      for (const r of outs) { const u = r.unit || '件'; m.set(u, round4((m.get(u) || 0) - (+r.qty || 0))); }
      return fmtUnitSplit([...m.entries()].map(([unit, qty]) => ({ unit, qty })), 'qty');
    };
    const byCategory = [...byCatMap.values()].map(g => ({
      category: g.category,
      inCount: g.inRows.length,
      disposeCount: g.dispRows.length,
      inQty: fmtUnitSplit(g.inRows, 'qty'),
      disposeQty: fmtUnitSplit(g.dispRows, 'qty'),
      onHandQty: buildOnHand(g.inRows, g.dispRows),
      inWeightKg: round4(g.inWeight),
      disposeWeightKg: round4(g.dispWeight),
      residualValue: canC ? round2(g.inVal - g.dispVal) : null,
      disposalIncome: canC ? round2(g.dispIncome) : null,
    }));
    return {
      config: getScrapConfig(),
      canCost: canC,
      totals: {
        inCount: inRows.length,
        disposeCount: dispRows.length,
        inQty: fmtUnitSplit(inRows, 'qty'),
        disposeQty: fmtUnitSplit(dispRows, 'qty'),
        onHandQty: buildOnHand(inRows, dispRows),
        residualValue: canC ? round2(inRows.reduce((s, r) => s + (+r.totalValue || 0), 0) - dispRows.reduce((s, r) => s + (+r.totalValue || 0), 0)) : null,
        disposalIncome: canC ? round2(dispRows.reduce((s, r) => s + (+r.disposalIncome || 0), 0)) : null,
      },
      byCategory,
    };
  }, { perm: 'inv.view' });

  // ---------- #157 专项物资配置与汇总 ----------
  route('GET', '/api/settings/special-material-config', () => getSpecialConfig());
  route('PUT', '/api/settings/special-material-config', ctx => tx(() => {
    const b = ctx.body || {};
    const cur = getSpecialConfig();
    const next = {
      enabled: 'enabled' in b ? !!b.enabled : cur.enabled,
      mode: 'mode' in b ? (['warehouse', 'category', 'tag'].includes(b.mode) ? b.mode : fail('专项核算方式须为 warehouse / category / tag', 400)) : cur.mode,
      tags: 'tags' in b ? cleanStrList(b.tags, cur.tags) : cur.tags,
      designatedWhIds: 'designatedWhIds' in b ? cleanStrList(b.designatedWhIds, cur.designatedWhIds, 64, 100) : cur.designatedWhIds,
      designatedCategories: 'designatedCategories' in b ? cleanStrList(b.designatedCategories, cur.designatedCategories, 130, 200) : cur.designatedCategories,
      requireTagOnSpecialWh: 'requireTagOnSpecialWh' in b ? !!b.requireTagOnSpecialWh : cur.requireTagOnSpecialWh,
      separateSummary: 'separateSummary' in b ? !!b.separateSummary : cur.separateSummary,
    };
    const validWhIds = new Set(list('warehouses').map(w => w.id));
    for (const wid of next.designatedWhIds) {
      if (!validWhIds.has(wid)) fail(`指定的专项仓库「${wid}」不存在`, 400);
    }
    const s = getMeta('settings', {});
    s.specialMaterialConfig = next;
    setMeta('settings', s);
    audit(ctx, '更新专项物资配置', `启用=${next.enabled ? '是' : '否'} 模式=${next.mode}`);
    return next;
  }), { admin: true });

  route('GET', '/api/reports/special-material-summary', ctx => {
    const cfg = getSpecialConfig();
    const q = ctx.query || new URLSearchParams();
    const from = str(q.get('from'), 10) || (today().slice(0, 7) + '-01');
    const to = str(q.get('to'), 10) || today();
    const wh = str(q.get('wh'), 64);
    const specialTag = str(q.get('specialTag'), 40);
    const filterScope = ['special_only', 'normal_only', 'all'].includes(q.get('scope')) ? q.get('scope') : 'all';
    const prodMap = new Map(list('products').map(p => [p.id, p]));
    const designatedWhSet = new Set(cfg.designatedWhIds || []);
    const designatedCatList = cfg.designatedCategories || [];
    const matchesCat = cat => {
      const c = String(cat || '').trim();
      if (!c) return false;
      return designatedCatList.some(dc => c === dc || c.startsWith(dc + '/'));
    };
    const isNonZeroRow = r => Math.abs(+r.beginQ || 0) > 1e-8 || Math.abs(+r.inQ || 0) > 1e-8 || Math.abs(+r.outQ || 0) > 1e-8 || Math.abs(+r.endQ || 0) > 1e-8;
    const preloaded = prepareMaterialData ? prepareMaterialData(ctx) : null;
    const scope = getWhScope(ctx);
    let baseCanCost = true;
    let enriched = [];

    if (cfg.mode === 'warehouse' && !wh) {
      const authWhIds = list('warehouses')
        .filter(w => w && !w.systemTransit && (!scope || scope.has(w.id)))
        .map(w => w.id);
      const specialWhIds = authWhIds.filter(id => designatedWhSet.has(id));
      const normalWhIds = authWhIds.filter(id => !designatedWhSet.has(id));
      const spBase = specialWhIds.length ? computeMaterialSummary(ctx, { from, to, whIds: specialWhIds, whKind: 'all', ...(preloaded ? { preloaded } : {}) }) : null;
      const nmBase = normalWhIds.length ? computeMaterialSummary(ctx, { from, to, whIds: normalWhIds, whKind: 'all', ...(preloaded ? { preloaded } : {}) }) : null;
      const allBase = authWhIds.length ? computeMaterialSummary(ctx, { from, to, whIds: authWhIds, whKind: 'all', ...(preloaded ? { preloaded } : {}) }) : null;
      baseCanCost = allBase ? allBase.canCost : (spBase ? spBase.canCost : (nmBase ? nmBase.canCost : seesCost(ctx.perms)));
      if (spBase) {
        for (const r of spBase.rows) {
          if (!isNonZeroRow(r)) continue;
          const p = prodMap.get(r.productId);
          const pTag = str(p?.specialTag, 40);
          enriched.push({ ...r, isSpecial: true, specialTag: pTag || '专项仓库', partition: 'special' });
        }
      }
      if (nmBase) {
        for (const r of nmBase.rows) {
          if (!isNonZeroRow(r)) continue;
          enriched.push({ ...r, isSpecial: false, specialTag: '', partition: 'normal' });
        }
      }
      var unionRowsForReconcile = allBase ? allBase.rows.filter(isNonZeroRow) : [];
    } else {
      const base = computeMaterialSummary(ctx, { from, to, wh, whKind: 'all', ...(preloaded ? { preloaded } : {}) });
      baseCanCost = base.canCost;
      enriched = base.rows.map(r => {
        const p = prodMap.get(r.productId);
        const pTag = str(p?.specialTag, 40);
        let isSpecial = false;
        let tagLabel = pTag;
        if (cfg.mode === 'warehouse') {
          isSpecial = designatedWhSet.has(wh);
          if (!isSpecial) tagLabel = '';
          else if (!tagLabel) tagLabel = '专项仓库';
        } else if (cfg.mode === 'category') {
          isSpecial = matchesCat(r.resolvedCategory || r.category);
          if (!tagLabel && isSpecial) tagLabel = r.topCategory || '专项分类';
        } else {
          isSpecial = !!pTag;
        }
        return { ...r, isSpecial, specialTag: tagLabel };
      });
    }

    const filtered = enriched.filter(r => {
      if (filterScope === 'special_only' && !r.isSpecial) return false;
      if (filterScope === 'normal_only' && r.isSpecial) return false;
      if (specialTag && r.specialTag !== specialTag) return false;
      return true;
    });

    const mkSub = rows => ({
      itemCount: rows.length,
      beginQ: fmtUnitSplit(rows, 'beginQ'),
      inQ: fmtUnitSplit(rows, 'inQ'),
      outQ: fmtUnitSplit(rows, 'outQ'),
      endQ: fmtUnitSplit(rows, 'endQ'),
      beginA: baseCanCost ? round2(rows.reduce((s, r) => s + (+r.beginA || 0), 0)) : null,
      inA: baseCanCost ? round2(rows.reduce((s, r) => s + (+r.inA || 0), 0)) : null,
      outA: baseCanCost ? round2(rows.reduce((s, r) => s + (+r.outA || 0), 0)) : null,
      endA: baseCanCost ? round2(rows.reduce((s, r) => s + (+r.endA || 0), 0)) : null,
    });

    const tagMap = new Map();
    for (const r of filtered.filter(x => x.isSpecial)) {
      const k = r.specialTag || '未标注专项';
      const arr = tagMap.get(k) || [];
      arr.push(r);
      tagMap.set(k, arr);
    }
    const byTag = [...tagMap.entries()].map(([tag, rows]) => ({ tag, ...mkSub(rows) }));
    const specialTotal = mkSub(enriched.filter(x => x.isSpecial));
    const normalTotal = mkSub(enriched.filter(x => !x.isSpecial));
    const isUnionMode = cfg.mode === 'warehouse' && !wh;
    const reconciledTotal = isUnionMode ? mkSub(unionRowsForReconcile || []) : mkSub(enriched);
    const diffUnitSplit = (aSplit, bSplit, cSplit) => {
      const m = new Map();
      const add = (sp, sign) => {
        const listSp = Array.isArray(sp?.breakdown) ? sp.breakdown : [];
        for (const b of listSp) {
          const u = String(b.unit || '件');
          m.set(u, round4((m.get(u) || 0) + sign * (+b.qty || 0)));
        }
      };
      add(aSplit, 1); add(bSplit, 1); add(cSplit, -1);
      const breakdown = [...m.entries()].filter(([, q]) => Math.abs(q) > 1e-8).map(([unit, qty]) => ({ unit, qty }));
      return { breakdown, text: breakdown.length ? breakdown.map(x => `${x.qty}${x.unit}`).join(' + ') : '0' };
    };
    const internalTransferOffset = isUnionMode ? {
      inQ: diffUnitSplit(specialTotal.inQ, normalTotal.inQ, reconciledTotal.inQ),
      outQ: diffUnitSplit(specialTotal.outQ, normalTotal.outQ, reconciledTotal.outQ),
      inA: baseCanCost ? round2((specialTotal.inA || 0) + (normalTotal.inA || 0) - (reconciledTotal.inA || 0)) : null,
      outA: baseCanCost ? round2((specialTotal.outA || 0) + (normalTotal.outA || 0) - (reconciledTotal.outA || 0)) : null,
    } : null;
    return {
      config: cfg,
      from, to, wh, scope: filterScope, specialTag,
      canCost: baseCanCost,
      reconciledTotal,
      specialTotal,
      normalTotal,
      ...(isUnionMode ? { partitionSumTotal: mkSub(enriched), internalTransferOffset } : {}),
      filteredTotal: mkSub(filtered),
      byTag,
      rows: filtered,
    };
  }, { perm: 'inv.view' });

  return { getScrapConfig, getSpecialConfig, validateStockDocSpecialTag, maskScrap };
}

module.exports = { createSpecialMaterials, DEFAULT_SCRAP_CONFIG, DEFAULT_SPECIAL_CONFIG };
