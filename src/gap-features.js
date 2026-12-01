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
  const builtInReasons = ['质量问题','错发错购','运输损坏','其他'].map((name,i) => ({id:'rr' + i,code:'R' + i,name,kind:'both',enabled:true,requiredNote:i === 3,version:1}));
  const reasons = () => { const saved = list('returnReasons'); return [...builtInReasons.filter(x => !saved.some(y => y.id === x.id)), ...saved]; };
  function cleanReason(raw, kind, required = false) {
    if (!raw?.reasonId) { if (required) fail('请填写退货原因'); return null; }
    const r = reasons().find(r => r.id === raw.reasonId && r.enabled && (r.kind === 'both' || r.kind === kind));
    if (!r) fail('退货原因不存在、已停用或不适用');
    const note = str(raw.reasonNote, 500); if(r.requiredNote && !note) fail('该退货原因必须填写说明');
    return {reasonId:r.id,reasonCode:r.code,reasonName:r.name,reasonNote:note};
  }
  function returnReasons(ctx, kind, items, old) {
    const b = ctx.body, enabled = b.reasonVersion === 1 || old?.reasonVersion === 1;
    const head = b.reasonId !== undefined ? cleanReason(b, kind) : old?.returnReason || null;
    items.forEach((it,i) => { const raw = b.items[i]; const prior = old?.items.find(x => raw.lineId ? x.lineId === raw.lineId : x.productId === it.productId); it.returnReason = raw.reasonId ? cleanReason(raw,kind) : head || prior?.returnReason || null; });
    return { ...(enabled ? {reasonVersion:1} : {}), returnReason:head };
  }
  route('GET','/api/return-reasons',() => reasons());
  const saveReason = ctx => tx(() => {
    const old = ctx.params.id ? reasons().find(x => x.id === ctx.params.id) || fail('原因不存在',404) : null, b = ctx.body;
    if(old && b.version !== old.version) fail('原因已变化',409);
    const r = {...old,id:old?.id || uid(),code:old?.code || str(b.code,40),name:str(b.name ?? old?.name,60),kind:b.kind || old?.kind || 'both',enabled:b.enabled ?? old?.enabled ?? true,requiredNote:b.requiredNote ?? old?.requiredNote ?? false,version:(old?.version || 0)+1};
    if(!r.code || !r.name || !['both','salesReturn','purchaseReturn'].includes(r.kind) || reasons().some(x=>x.id!==r.id && x.code===r.code)) fail('原因编码、名称或适用范围不正确');
    put('returnReasons',r);audit(ctx,'配置退货原因',r.code);return r;
  });
  route('POST','/api/return-reasons',saveReason,{admin:true});
  route('PUT','/api/return-reasons/:id',saveReason,{admin:true});
  route('POST','/api/returns/:kind/:id/reason',ctx => tx(() => {
    const col = {salesReturn:'salesReturns',purchaseReturn:'purchaseReturns'}[ctx.params.kind] || fail('退货类型错误');
    const o = get(col,ctx.params.id) || fail('退货单不存在',404);d.orderAccess(ctx,ctx.params.kind,o);
    if(o.status === '已作废') fail('作废单不可更正');
    if((ctx.body.version ?? 0) !== (o.version ?? 0)) fail('单据已变化',409);
    const note = str(ctx.body.correctionNote,500) || fail('请填写更正理由');
    const before = o.items.map(i=>i.returnReason), reason = cleanReason(ctx.body,ctx.params.kind,true);
    o.items.forEach((i,k) => {i.returnReason = ctx.body.lines?.[k]?.reasonId ? cleanReason(ctx.body.lines[k],ctx.params.kind,true) : reason;});
    o.returnReason=reason;o.reasonVersion=1;o.reasonCorrections=[...(o.reasonCorrections||[]),{at:new Date().toISOString(),by:ctx.user.id,note,before,after:o.items.map(i=>i.returnReason)}];
    put(col,o);audit(ctx,'更正退货原因',o.no);return o;
  }),{perm:ctx=>ctx.params.kind === 'salesReturn' ? 'sales' : 'purchase'});
  route('GET','/api/return-reason-report',ctx => {
    const out = new Map();
    for(const kind of ['salesReturn','purchaseReturn']) { if(!ctx.perms.has(kind === 'salesReturn' ? 'sales' : 'purchase'))continue;
      for(const o of list(kind === 'salesReturn' ? 'salesReturns' : 'purchaseReturns').filter(o=>o.status!=='已作废' && d.businessVisible(ctx,o))) {
        if(kind==='salesReturn' && !d.customerVisible(ctx,o))continue;
        if(ctx.query.get('from') && o.date<ctx.query.get('from') || ctx.query.get('to') && o.date>ctx.query.get('to'))continue;
        for(const i of o.items){const key=kind+':'+(i.returnReason?.reasonId || 'legacy');const r=out.get(key)||{kind,reasonId:i.returnReason?.reasonId||'',name:i.returnReason?.reasonName||'历史未记录',qty:0,amount:0};r.qty+=i.qty;r.amount+=i.qty*i.price-(i.lineDiscount||0);out.set(key,r);}
      }
    } return [...out.values()];
  });
  const money = require('./tax-money');
  function priceOrder(ctx,kind,items,old,src) {
    const b=ctx.body, discount=kind.endsWith('Return')?0:money.cents(b.discount||0);
    let active=old?.pricingVersion===1 || b.taxMode && b.taxMode!=='legacy' || b.items.some(i=>i.taxMode && i.taxMode!=='legacy' || i.taxRate!=null && i.taxRate!=='');
    if(src?.pricingVersion===1)active=true;
    if(!active)return {};
    if(old?.ecommerceOrderId && (b.taxMode && b.taxMode!=='legacy' || b.items.some(i=>i.taxRate!=null)))fail('平台来源税价需走核对，不能直接改价',409);
    const weights=items.map((i,k)=>{
      const raw=b.items[k], prev=old?.items.find((l,n)=>raw.lineId?l.lineId===raw.lineId:n===k);
      let r,mode,category,deductible;
      if(src?.pricingVersion===1){
        const matching=src.items.filter(l=>l.productId===i.productId), sl=Number.isInteger(raw.srcLine)?src.items[raw.srcLine]:matching.length===1?matching[0]:null;
        if(!sl?.tax)fail('同商品多税价行退货必须选择原单行');
        i.srcLine=src.items.indexOf(sl);i.sourceLineId=sl.lineId;
        const used=list(kind==='salesReturn'?'salesReturns':'purchaseReturns').filter(o=>o.id!==old?.id&&o.srcId===src.id&&o.status!=='已作废').flatMap(o=>o.items).filter(x=>x.srcLine===i.srcLine);
        const usedQty=used.reduce((a,x)=>a+x.qty,0)+items.slice(0,k).filter(x=>x.srcLine===i.srcLine).reduce((a,x)=>a+x.qty,0);
        if(usedQty+i.qty>sl.qty+1e-8)fail('退货超过原单行数量');
        const take=key=>money.portion(sl.tax[key]||0,usedQty+i.qty,sl.qty)-money.portion(sl.tax[key]||0,usedQty,sl.qty);
        i.tax={...sl.tax,grossCents:take('grossCents'),netCents:sl.tax.netCents==null?null:take('netCents'),deductibleCents:take('deductibleCents'),inventoryCents:take('inventoryCents')};
        i.tax.taxCents=i.tax.netCents==null?null:i.tax.grossCents-i.tax.netCents;
        i.price=i.tax.grossCents/100/i.qty;i.lineDiscount=0;i.cost=kind==='purchaseReturn'?i.tax.inventoryCents/100/i.qty:i.cost;
        if(i.rate)i.uprice=i.price*i.rate;return i.tax.grossCents;
      }
      r=raw.taxRate===undefined?prev?.tax?.rateBps??null:money.rate(raw.taxRate);mode=raw.taxMode||b.taxMode||'inclusive';category=raw.taxCategory||prev?.tax?.category||'normal';deductible=raw.deductible??prev?.tax?.deductible??false;
      if(!['inclusive','exclusive'].includes(mode)||!['normal','zero','exempt','unknown'].includes(category))fail('税务口径不正确');
      if(category==='exempt'||category==='zero')r=0;if(category==='unknown')r=null;
      if(mode==='exclusive' && r==null)fail('未税录入须明确税率');
      const price=money.grossUnit(raw.price,mode,r);i.price=price/(i.rate||1);if(i.rate)i.uprice=price;
      const gross=money.amount(raw.qty,price)-money.cents(raw.lineDiscount||0);if(gross<0)fail('行金额不能为负');
      i.tax=money.parts(gross,r,kind.startsWith('purchase')&&deductible,category);i.tax.inputMode=mode;i.tax.inputPrice=String(raw.price);
      return gross;
    });
    if(!src?.pricingVersion){
      const ds=money.split(discount,weights);items.forEach((i,k)=>{i.tax={...i.tax,...money.parts(weights[k]-ds[k],i.tax.rateBps,i.tax.deductible,i.tax.category),discountCents:ds[k]};});
    }
    const gross=items.reduce((a,i)=>a+i.tax.grossCents,0), known=items.every(i=>i.tax.netCents!=null), ship=kind==='sales'?money.cents(b.shippingFee??old?.shippingFee??0):0;
    const shipRate=b.shippingTaxRate===undefined?old?.shippingTax?.rateBps??null:money.rate(b.shippingTaxRate),shippingTax=money.parts(ship,shipRate);
    return {pricingVersion:1,taxSummary:{grossCents:gross+ship,netCents:known&&(!ship||shipRate!=null)?items.reduce((a,i)=>a+i.tax.netCents,0)+(ship?shippingTax.netCents:0):null,taxCents:known&&(!ship||shipRate!=null)?items.reduce((a,i)=>a+i.tax.taxCents,0)+(ship?shippingTax.taxCents:0):null},...(kind==='sales'?{shippingTax}:{})};
  }
  function taxPortion(o,line,qty,kind,exclude) {
    if(!line?.tax)return null;
    const index=o.items.indexOf(line), docs=list('stockDocs').filter(x=>x.id!==exclude&&x.srcOrderId===o.id&&['正常','待审核'].includes(x.status));
    const prior=docs.flatMap(x=>x.items||[]).filter(x=>x.sourceLine===index), used=prior.reduce((a,x)=>a+x.qty,0);
    if(used+qty>line.qty+1e-8)fail('税价明细不允许超量履约');
    const out={...line.tax};
    for(const key of ['grossCents','netCents','taxCents','deductibleCents','inventoryCents'])out[key]=line.tax[key]==null?null:money.portion(line.tax[key],used+qty,line.qty)-money.portion(line.tax[key],used,line.qty);
    out.taxCents=out.netCents==null?null:out.grossCents-out.netCents;
    return out;
  }
  return { cleanCustom, maskCustom, fields, hash, reasons, returnReasons, priceOrder:(...a)=>{try{return priceOrder(...a);}catch(e){if(e.status)throw e;fail(e.message);}}, taxPortion, money };
};
