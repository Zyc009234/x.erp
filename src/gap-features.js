'use strict';
// Additive business features. All mutations share the host SQLite transaction and authorization.
exports.createGapFeatures = function (d) {
  const { db, route, tx, get, list, put, getMeta, setMeta, uid, fail, audit, str } = d;
  const hash = value => require('node:crypto').createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const allowed = (ctx, key) => !key || ctx.user?.role === 'admin' || ctx.perms.has(key);
  const fields = () => list('productFields').sort((a, b) => a.sort - b.sort);
  function valueOf(f, v) {
    if (v === null || v === '') return null;
    if (f.type === 'text') { if (typeof v !== 'string' || v.length > 500) fail(f.name + '须为不超过 500 字的文本'); return v.trim(); }
    if (f.type === 'number') { if (v === '' || !Number.isFinite(Number(v))) fail(f.name + '须为数字'); const n = Number(v); if ((f.min != null && n < f.min) || (f.max != null && n > f.max)) fail(f.name + '超出范围'); return n; }
    if (f.type === 'date') { if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || new Date(v + 'T00:00:00Z').toISOString().slice(0, 10) !== v) fail(f.name + '日期不正确'); return v; }
    if (f.type === 'boolean') { if (typeof v !== 'boolean') fail(f.name + '须为布尔值'); return v; }
    const one = x => { if (!f.options.some(o => o.id === x && o.enabled !== false)) fail(f.name + '选项不存在或已停用'); return x; };
    if (f.type === 'select') return one(v);
    if (!Array.isArray(v) || v.length > 100) fail(f.name + '须为选项数组');
    return [...new Set(v.map(one))];
  }
  function cleanCustom(ctx, body, old) {
    const defs = fields(), out = { ...(old?.customValues || {}) }, supplied = body.customValues;
    if (supplied != null && (typeof supplied !== 'object' || Array.isArray(supplied))) fail('扩展字段格式不正确');
    for (const [id, value] of Object.entries(supplied || {})) {
      const f = defs.find(x => x.id === id);
      if (!f || !f.enabled) fail('未知或停用的商品字段：' + id);
      if (!allowed(ctx, f.writePerm) || !allowed(ctx, f.readPerm)) fail('无权修改字段：' + f.name, 403);
      out[id] = valueOf(f, value);
    }
    for (const f of defs.filter(f => f.enabled)) {
      if (!old && !(f.id in out) && f.defaultValue != null) out[f.id] = valueOf(f, f.defaultValue);
      if (f.required && (!old || Object.hasOwn(supplied || {}, f.id)) && (out[f.id] == null || out[f.id] === '' || Array.isArray(out[f.id]) && !out[f.id].length)) fail('请填写' + f.name);
    }
    return out;
  }
  function maskCustom(ctx, p) {
    const defs = fields();
    return { ...p, customValues: Object.fromEntries(Object.entries(p.customValues || {}).filter(([id]) => { const f = defs.find(x => x.id === id); return f && allowed(ctx, f.readPerm); })) };
  }
  route('GET', '/api/product-fields', ctx => fields().filter(f => allowed(ctx, f.readPerm)), { perm: 'prod.view' });
  function saveField(ctx, id) {
    return tx(() => {
      const old = id ? get('productFields', id) || fail('字段不存在', 404) : null, b = ctx.body;
      if (old && b.version !== old.version) fail('字段已变化，请刷新', 409);
      const f = { ...old, id: old?.id || uid(), code: str(b.code ?? old?.code, 40), name: str(b.name ?? old?.name, 60), type: b.type || old?.type || 'text',
        unit: str(b.unit ?? old?.unit, 20), required: b.required ?? old?.required ?? false, enabled: b.enabled ?? old?.enabled ?? true,
        sort: Number(b.sort ?? old?.sort ?? 0), readPerm: str(b.readPerm ?? old?.readPerm, 40), writePerm: str(b.writePerm ?? old?.writePerm, 40),
        min: b.min ?? old?.min ?? null, max: b.max ?? old?.max ?? null, options: b.options ?? old?.options ?? [], defaultValue: b.defaultValue ?? old?.defaultValue ?? null, version: (old?.version || 0) + 1 };
      if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(f.code) || !f.name) fail('字段编码须为字母开头的字母数字下划线，并填写名称');
      if (!['text', 'number', 'date', 'select', 'multiselect', 'boolean'].includes(f.type)) fail('不支持的字段类型');
      if (old && (f.code !== old.code || f.type !== old.type)) fail('字段编码和类型不可改变');
      if (fields().some(x => x.id !== id && (x.code === f.code || x.name === f.name))) fail('字段编码或名称重复');
      for (const k of ['readPerm', 'writePerm']) if (f[k] && !d.permKeys.includes(f[k])) fail('未知字段权限');
      if (!Number.isFinite(f.sort) || !Array.isArray(f.options) || f.options.length > 100) fail('字段配置不正确');
      if (f.min != null && !Number.isFinite(Number(f.min)) || f.max != null && !Number.isFinite(Number(f.max)) || f.min != null && f.max != null && +f.min > +f.max) fail('数值范围不正确');
      f.options = f.options.map(o => ({ id: str(o.id, 40), name: str(o.name, 60), enabled: o.enabled !== false }));
      if (f.options.some(o => !/^[\w-]{1,40}$/.test(o.id) || !o.name) || new Set(f.options.map(o => o.id)).size !== f.options.length) fail('选项编码重复或格式错误');
      if (old && old.options.some(o => !f.options.some(x => x.id === o.id))) fail('已有选项只能停用，不能删除');
      if (f.defaultValue != null) f.defaultValue = valueOf(f, f.defaultValue);
      put('productFields', f); audit(ctx, '配置商品字段', f.code); return f;
    });
  }
  route('POST', '/api/product-fields', ctx => saveField(ctx), { admin: true, perm: 'prod.edit' });
  route('PUT', '/api/product-fields/:id', ctx => saveField(ctx, ctx.params.id), { admin: true, perm: 'prod.edit' });
  return { cleanCustom, maskCustom, fields, hash };
};
