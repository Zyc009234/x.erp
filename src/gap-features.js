'use strict';
// Additive business features. All mutations share the host SQLite transaction and authorization.
const contractRich = require('./contract-richtext');
exports.createGapFeatures = function (d) {
  const { db, route, tx, get, list, put, getMeta, setMeta, uid, fail, audit, str } = d;
  const hash = value => require('node:crypto').createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const allowed = (ctx, key) => !key || ctx.user?.role === 'admin' || ctx.perms.has(key);
  const fields = () => list('productFields').sort((a, b) => a.sort - b.sort);
  function valueOf(f, v, previous) {
    if (v === null || v === '') return null;
    if (f.type === 'text') { if (typeof v !== 'string' || v.length > 500) fail(f.name + '须为不超过 500 字的文本'); return v.trim(); }
    if (f.type === 'number') { if (v === '' || !Number.isFinite(Number(v))) fail(f.name + '须为数字'); const n = Number(v); if ((f.min != null && n < f.min) || (f.max != null && n > f.max)) fail(f.name + '超出范围'); return n; }
    if (f.type === 'date') { if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || !Number.isFinite(Date.parse(v + 'T00:00:00Z')) || new Date(v + 'T00:00:00Z').toISOString().slice(0, 10) !== v) fail(f.name + '日期不正确'); return v; }
    if (f.type === 'boolean') { if (typeof v !== 'boolean') fail(f.name + '须为布尔值'); return v; }
    const kept=Array.isArray(previous)?previous:[previous];
    const one = x => { if (!f.options.some(o => o.id === x && (o.enabled !== false||kept.includes(x)))) fail(f.name + '选项不存在或已停用'); return x; };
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
      out[id] = valueOf(f, value,old?.customValues?.[id]);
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
        min: Object.hasOwn(b,'min')?b.min:old?.min??null, max: Object.hasOwn(b,'max')?b.max:old?.max??null, options: b.options ?? old?.options ?? [], defaultValue: Object.hasOwn(b,'defaultValue')?b.defaultValue:old?.defaultValue??null, version: (old?.version || 0) + 1 };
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
    put(col,o);audit(ctx,'更正退货原因',o.no);return d.maskOrder(ctx,ctx.params.kind,o);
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
  const parseGapSrcLine = v => {
    if (v === undefined || v === null || v === '') return null;
    if (typeof v === 'number') return (Number.isInteger(v) && v >= 0) ? v : NaN;
    if (typeof v === 'string') {
      const s = v.trim();
      if (!s) return null;
      return /^\d+$/.test(s) ? Number(s) : NaN;
    }
    return NaN;
  };
  function priceOrder(ctx,kind,items,old,src) {
    const b=ctx.body, discount=kind.endsWith('Return')?0:money.cents(b.discount||0);
    let active=old?.pricingVersion===1 || b.taxMode && b.taxMode!=='legacy' || b.items.some(i=>i.taxMode && i.taxMode!=='legacy' || i.taxRate!=null && i.taxRate!=='');
    const srcHasTax=src?.pricingVersion===1 || (kind==='purchaseReturn' && Array.isArray(src?.items) && src.items.some(l=>l.tax));
    if(srcHasTax)active=true;
    if(!active)return {};
    if(old?.ecommerceOrderId && (b.taxMode && b.taxMode!=='legacy' || b.items.some(i=>i.taxRate!=null)))fail('平台来源税价需走核对，不能直接改价',409);
    const weights=items.map((i,k)=>{
      const raw=b.items[k], prev=old?.items.find((l,n)=>raw.lineId?l.lineId===raw.lineId:n===k);
      let r,mode,category,deductible;
      if(srcHasTax){
        const matching=src.items.filter(l=>l.productId===i.productId);
        const rawSlIdx=parseGapSrcLine(raw.srcLine);
        if(Number.isNaN(rawSlIdx))fail('退货来源行与商品不匹配');
        const sl=rawSlIdx!==null?src.items[rawSlIdx]:(matching.length===1?matching[0]:null);
        if(rawSlIdx!==null&&(!sl||sl.productId!==i.productId))fail('退货来源行与商品不匹配');
        if(!sl?.tax)fail('同商品多税价行退货必须选择原单行');
        i.srcLine=src.items.indexOf(sl);i.sourceLineId=sl.lineId;
        const priorReturns=list(kind==='salesReturn'?'salesReturns':'purchaseReturns').filter(o=>o.id!==old?.id&&o.srcId===src.id&&o.status!=='已作废');
        const priorUsedItems=[];
        for(const po of priorReturns){
          for(const x of po.items||[]){
            if(x.productId!==i.productId)continue;
            let xLineIdx=parseGapSrcLine(x.srcLine);
            if(xLineIdx===null||Number.isNaN(xLineIdx)){
              if(x.sourceLineId){
                const idxById=src.items.findIndex(l=>l.lineId===x.sourceLineId&&l.productId===i.productId);
                if(idxById>=0)xLineIdx=idxById;
              }else if(matching.length===1){
                xLineIdx=i.srcLine;
              }
            }
            if(matching.length>1&&(xLineIdx===null||Number.isNaN(xLineIdx))){
              fail(`原单 ${src.no} 的商品存在多条税价明细行且已有历史退货单（${po.no||po.id}）缺少原单行标识，已阻断后续退货，请先人工核对`,409);
            }
            if(xLineIdx===i.srcLine)priorUsedItems.push(x);
          }
        }
        const usedQty=priorUsedItems.reduce((a,x)=>a+x.qty,0)+items.slice(0,k).filter(x=>x.srcLine===i.srcLine).reduce((a,x)=>a+x.qty,0);
        if(usedQty+i.qty>sl.qty+1e-8)fail('退货超过原单行数量');
        const take=key=>money.portion(sl.tax[key]||0,usedQty+i.qty,sl.qty)-money.portion(sl.tax[key]||0,usedQty,sl.qty);
        const fullInv=take('inventoryCents');
        let refundGross=0, excludedFreightCents=0, retLandedCents=0, retFreightByLeg=[];
        if(kind==='purchaseReturn'){
          // B05（Zao口径#2）：裸货款与每段运费各自独立按累计份额分币，再按退货模式相加，保证退款永不低于裸货款
          const slLanded=sl.tax.landedCents||0;
          const bareGoodsTotalCents=Math.max(0,(sl.tax.grossCents||0)-slLanded);
          const bareGoodsCents=money.portion(bareGoodsTotalCents,usedQty+i.qty,sl.qty)-money.portion(bareGoodsTotalCents,usedQty,sl.qty);
          let supRefundCents=0, carrierPartCents=0;
          if(Array.isArray(sl.freightByLeg)&&sl.freightByLeg.length){
            retFreightByLeg=sl.freightByLeg.map(lg=>{
              const lgCents=Number(lg.cents)||Math.round((Number(lg.amount)||0)*100);
              const c=money.portion(lgCents,usedQty+i.qty,sl.qty)-money.portion(lgCents,usedQty,sl.qty);
              if((lg.settlementParty||'carrier')==='supplier')supRefundCents+=c;
              else carrierPartCents+=c;
              return {...lg,cents:c,amount:+(c/100).toFixed(2)};
            });
          }else{
            const supTotal=(src.landedSupplierCny>0&&!(src.landedCarrierCny>0))?slLanded:0;
            const carrierTotal=Math.max(0,slLanded-supTotal);
            if(supTotal>0)supRefundCents=money.portion(supTotal,usedQty+i.qty,sl.qty)-money.portion(supTotal,usedQty,sl.qty);
            if(carrierTotal>0)carrierPartCents=money.portion(carrierTotal,usedQty+i.qty,sl.qty)-money.portion(carrierTotal,usedQty,sl.qty);
          }
          retLandedCents=supRefundCents+carrierPartCents;
          const refundMode = ['none','supplier_leg','all'].includes(b.freightRefundMode)
            ? b.freightRefundMode
            : (b.refundCarrierFreight===true?'all':(b.refundFreight===true?'supplier_leg':((b.refundFreight===false||b.refundCarrierFreight===false)?'none':(['none','supplier_leg','all'].includes(old?.freightRefundMode)?old.freightRefundMode:'none'))));
          if(refundMode==='none'){
            refundGross=bareGoodsCents;
            excludedFreightCents=retLandedCents;
            delete i.carrierFreightRecoverable;
          }else{
            refundGross=bareGoodsCents+supRefundCents;
            excludedFreightCents=carrierPartCents;
            if(refundMode==='all'&&carrierPartCents>0){
              i.carrierFreightRecoverable=+(carrierPartCents/100).toFixed(2);
            }else{
              delete i.carrierFreightRecoverable;
            }
          }
        }else{
          refundGross=take('grossCents');
          retLandedCents=take('landedCents');
        }
        const refundParts=excludedFreightCents>0
          ? money.parts(refundGross,sl.tax.rateBps,sl.tax.deductible,sl.tax.category)
          : {grossCents:refundGross,netCents:sl.tax.netCents==null?null:take('netCents'),taxCents:null,deductibleCents:take('deductibleCents')};
        i.tax={...sl.tax,discountCents:0,landedCents:retLandedCents,...(retFreightByLeg.length?{freightByLeg:retFreightByLeg}:{}),grossCents:refundGross,netCents:refundParts.netCents,deductibleCents:refundParts.deductibleCents,inventoryCents:fullInv};
        if(retFreightByLeg.length)i.freightByLeg=retFreightByLeg;
        i.tax.taxCents=i.tax.netCents==null?null:i.tax.grossCents-i.tax.netCents;i.tax.deductibleCents=i.tax.deductible?(i.tax.taxCents||0):0;i.tax.inventoryCents=excludedFreightCents>0?fullInv:(i.tax.grossCents-i.tax.deductibleCents);
        i.price=i.tax.grossCents/100/i.qty;i.lineDiscount=0;i.cost=kind==='purchaseReturn'?i.tax.inventoryCents/100/i.qty:i.cost;
        if(excludedFreightCents>0)i.carrierFreightUnrefunded=+(excludedFreightCents/100).toFixed(2);
        else delete i.carrierFreightUnrefunded;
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
    const freightWeights=items.map(i=>i.tax.grossCents);const fw=freightWeights.some(Boolean)?freightWeights:items.map(()=>1);const fg=money.split(ship,fw),fn=shipRate==null?items.map(()=>null):money.split(shippingTax.netCents,fw);items.forEach((i,k)=>{i.tax.freightGrossCents=fg[k];i.tax.freightNetCents=fn[k];});
    return {pricingVersion:1,taxSummary:{grossCents:gross+ship,netCents:known&&(!ship||shipRate!=null)?items.reduce((a,i)=>a+i.tax.netCents,0)+(ship?shippingTax.netCents:0):null,taxCents:known&&(!ship||shipRate!=null)?items.reduce((a,i)=>a+i.tax.taxCents,0)+(ship?shippingTax.taxCents:0):null},...(kind==='sales'?{shippingTax}:{})};
  }
  function taxPortion(o,line,qty,kind,exclude,currentQty=0,currentLegMap=null,currentLandedCents=null) {
    if(!line?.tax)return null;
    const index=o.items.indexOf(line), docs=list('stockDocs').filter(x=>x.id!==exclude&&x.srcOrderId===o.id&&['正常','待审核'].includes(x.status));
    const prior=docs.flatMap(x=>x.items||[]).filter(x=>x.sourceLineId?x.sourceLineId===line.lineId:x.sourceLine===index), used=prior.reduce((a,x)=>a+(x.bundleProductId?(+x.bundleQty||0):x.qty),0)+currentQty;
    if(used+qty>line.qty+1e-8)fail('税价明细不允许超量履约');
    const out={...line.tax,inputUnitRate:money.snapshotRate(line)};
    for(const key of ['grossCents','netCents','taxCents','deductibleCents','inventoryCents','freightGrossCents','freightNetCents','landedCents'])out[key]=line.tax[key]==null?null:money.portion(line.tax[key],used+qty,line.qty)-money.portion(line.tax[key],used,line.qty);
    // H08：按剩余有效单据实摊分值倒算余差，作废早期入库后最后一批保证结清每一分且不超摊
    const isFinal=used+qty>=line.qty-1e-8;
    const remQty=Math.max(qty,line.qty-used);
    if(Array.isArray(line.freightByLeg)&&line.freightByLeg.length){
      const priorLegMap=new Map();
      for(const pi of prior){
        const pf=Array.isArray(pi.tax?.freightByLeg)?pi.tax.freightByLeg:(Array.isArray(pi.freightByLeg)?pi.freightByLeg:[]);
        for(const lg of pf)priorLegMap.set(lg.legId,(priorLegMap.get(lg.legId)||0)+(Number(lg.cents)||0));
      }
      if(currentLegMap){
        for(const [lid,c] of currentLegMap.entries())priorLegMap.set(lid,(priorLegMap.get(lid)||0)+c);
      }
      const remByLeg=line.freightByLeg.map(lg=>Math.max(0,(Number(lg.cents)||Math.round((Number(lg.amount)||0)*100))-(priorLegMap.get(lg.legId)||0)));
      const remSum=remByLeg.reduce((a,b)=>a+b,0);
      let allocs;
      if(isFinal){
        allocs=remByLeg;
      }else{
        const targetCents=remSum>0?Math.min(remSum,money.portion(remSum,qty,remQty)):0;
        allocs=targetCents>0?money.split(targetCents,remByLeg):line.freightByLeg.map(()=>0);
      }
      const landedTarget=allocs.reduce((a,b)=>a+b,0);
      const landedDiff=landedTarget-(Number(out.landedCents)||0);
      if(landedDiff!==0){
        out.landedCents=landedTarget;
        out.grossCents=Math.max(0,(out.grossCents||0)+landedDiff);
        if(out.netCents!=null)out.netCents=Math.max(0,out.netCents+landedDiff);
      }
      out.freightByLeg=line.freightByLeg.map((lg,idx)=>{
        const c=allocs[idx]||0;
        return {...lg,cents:c,amount:+(c/100).toFixed(2)};
      });
    }else if(line.tax.landedCents!=null){
      const priorLanded=prior.reduce((a,pi)=>a+(Number(pi.tax?.landedCents)||0),0)+(currentLandedCents!=null?currentLandedCents:0);
      const remLanded=Math.max(0,(Number(line.tax.landedCents)||0)-priorLanded);
      const landedTarget=isFinal?remLanded:Math.min(remLanded,money.portion(remLanded,qty,remQty));
      const landedDiff=landedTarget-(Number(out.landedCents)||0);
      if(landedDiff!==0){
        out.landedCents=landedTarget;
        out.grossCents=Math.max(0,(out.grossCents||0)+landedDiff);
        if(out.netCents!=null)out.netCents=Math.max(0,out.netCents+landedDiff);
      }
    }
    out.taxCents=out.netCents==null?null:out.grossCents-out.netCents;out.deductibleCents=out.deductible?(out.taxCents||0):0;out.inventoryCents=out.grossCents-out.deductibleCents;
    return out;
  }
  function request(ctx,scope,work) {
    const key=str(ctx.body.idempotencyKey,100);if(key.length<8)fail('需要 8～100 位幂等键');
    const id=hash([ctx.user.id,scope,key]), digest=hash(ctx.body);
    return tx(()=>{
      const old=get('gapRequests',id);
      if(old){
        if(old.hash!==digest)fail('幂等键内容冲突',409);
        const r=old.result;
        if(r?.sourceSnapshot){const sale=get('sales',r.orderId);if(!sale||!d.customerVisible(ctx,sale)||!d.businessVisible(ctx,sale))fail('来源访问权限已变化',403);return maskContract(ctx,r);}
        if(r?.customerId&&(!d.customerVisible(ctx,r)||!d.businessVisible(ctx,r)))fail('客户访问权限已变化',403);
        if(scope.startsWith('purchase-request-save')||scope.startsWith('purchase-request-action')){const current=get('purchaseRequests',r.id);if(!current||!requestVisible(ctx,current))fail('申请访问权限已变化',403);return reqView(ctx,current);}
        if(scope==='purchase-request-convert'&&r){
          const reqIds=[...new Set([...(Array.isArray(old.sourceRequestIds)?old.sourceRequestIds:[]),...((ctx.body?.sources||[]).map(s=>s?.requestId).filter(Boolean))])];
          const ids=[...new Set([...(Array.isArray(old.orderIds)?old.orderIds:[]),...((r.orders||[r]).map(po=>po?.id).filter(Boolean))])];
          const loadedOrders=ids.map(oid=>{const cur=get('purchases',oid);if(!cur)fail('关联采购单已不存在',404);return cur;});
          for(const cur of loadedOrders){
            for(const l of (cur.purchaseRequestSources||[]))if(l?.requestId&&!reqIds.includes(l.requestId))reqIds.push(l.requestId);
          }
          for(const rid of reqIds){
            const req=get('purchaseRequests',rid);
            if(!req||!requestVisible(ctx,req))fail('来源采购申请访问权限已变化，请切回有权限的门店或联系管理员核对权限',403);
          }
          for(const cur of loadedOrders){
            const allowed=d.canViewOrder?d.canViewOrder(ctx,'purchase',cur):(!d.userStoreScope?.(ctx)||d.userStoreScope(ctx).has(cur.storeId||cur.wh||''));
            if(!allowed)fail('当前账号无权查看原转单生成的采购单，请切回有权限的门店或联系管理员核对权限',403);
          }
          const orders=loadedOrders.map(cur=>d.maskOrder?d.maskOrder(ctx,'purchase',cur):cur);
          return orders.length===1?{...orders[0],orders,count:1}:{...orders[0],no:orders.map(x=>x.no).join('、'),orders,count:orders.length};
        }
        if(scope.startsWith('po-receive:')&&r){
          const poId=scope.slice('po-receive:'.length);
          const curPo=get('purchases',poId);
          if(!curPo)fail('关联采购单已不存在',404);
          const poAllowed=d.canViewOrder?d.canViewOrder(ctx,'purchase',curPo):(!d.userStoreScope?.(ctx)||d.userStoreScope(ctx).has(curPo.storeId||curPo.wh||''));
          if(!poAllowed)fail('当前账号无权查看原收货关联的采购单，请切回有权限的门店或联系管理员核对权限',403);
          let curDoc=null;
          if(r?.doc?.id){
            curDoc=get('stockDocs',r.doc.id);
            if(!curDoc)fail('关联入库单已不存在',404);
            const docScope=d.userStoreScope?d.userStoreScope(ctx):null;
            if(docScope&&!docScope.has(curDoc.storeId||curDoc.wh||''))fail('当前账号无权查看原收货生成的入库单，请切回有权限的门店或联系管理员核对权限',403);
          }
          return {...r,order:d.maskOrder?d.maskOrder(ctx,'purchase',curPo):curPo,doc:curDoc?(d.maskStockDoc?d.maskStockDoc(ctx,curDoc):curDoc):null};
        }
        if(scope.startsWith('sales-direct-po:')&&r){
          const saleId=scope.slice('sales-direct-po:'.length);
          const curSale=get('sales',saleId);
          if(curSale){
            const sAllowed=d.canViewOrder?d.canViewOrder(ctx,'sales',curSale):(d.customerVisible(ctx,curSale)&&d.businessVisible(ctx,curSale));
            if(!sAllowed)fail('当前账号无权查看来源销售单，请切回有权限的门店或联系管理员核对权限',403);
          }
          const poId=r?.order?.id||r?.id;
          const curPo=poId?get('purchases',poId):null;
          if(!curPo)fail('关联采购单已不存在',404);
          const poAllowed=d.canViewOrder?d.canViewOrder(ctx,'purchase',curPo):(!d.userStoreScope?.(ctx)||d.userStoreScope(ctx).has(curPo.storeId||curPo.wh||''));
          if(!poAllowed)fail('当前账号无权查看原直转生成的采购单，请切回有权限的门店或联系管理员核对权限',403);
          const maskedPo=d.maskOrder?d.maskOrder(ctx,'purchase',curPo):curPo;
          return r.order?{...r,order:maskedPo}:maskedPo;
        }
        if((scope.startsWith('order-batch:')||scope.startsWith('mixed-payment:'))&&r){
          const parts=scope.split(':');
          const kind=parts[1];
          const col=kind==='purchase'?'purchases':(kind==='sales'?'sales':'');
          const oid=parts[scope.startsWith('order-batch:')?3:2]||r?.id;
          if(col&&oid){
            const cur=get(col,oid);
            if(!cur)fail('关联订单已不存在',404);
            const allowed=d.canViewOrder?d.canViewOrder(ctx,kind,cur):(!d.userStoreScope?.(ctx)||d.userStoreScope(ctx).has(cur.storeId||cur.wh||''));
            if(!allowed)fail('当前账号无权查看原操作关联的订单，请切回有权限的门店或联系管理员核对权限',403);
            const masked=d.maskOrder?d.maskOrder(ctx,kind,cur):cur;
            return scope.startsWith('mixed-payment:')?{...r,...masked}:masked;
          }
        }
        if(scope==='sales-save-and-ship'&&r?.id){
          const cur=get('sales',r.id);
          if(!cur)fail('关联销售单已不存在',404);
          const allowed=d.canViewOrder?d.canViewOrder(ctx,'sales',cur):(d.customerVisible(ctx,cur)&&d.businessVisible(ctx,cur));
          if(!allowed)fail('当前账号无权查看原发货关联的销售单，请切回有权限的门店或联系管理员核对权限',403);
          const masked=d.maskOrder?d.maskOrder(ctx,'sales',cur):cur;
          return {...masked,...(r.lastStockDocId?{lastStockDocId:r.lastStockDocId}:{}),...(r.lastStockDocStatus?{lastStockDocStatus:r.lastStockDocStatus}:{})};
        }
        return r;
      }
      const result=work();
      const extra={};
      if(scope==='purchase-request-convert'&&result){
        extra.orderIds=(result.orders||[result]).map(po=>po?.id).filter(Boolean);
        extra.sourceRequestIds=[...new Set((ctx.body?.sources||[]).map(s=>s?.requestId).filter(Boolean))];
      }
      put('gapRequests',{id,hash:digest,result,scope,userId:ctx.user.id,at:new Date().toISOString(),...extra});
      return result;
    });
  }
  function checkVersion(o,b){if(b.version!==o.version)fail('记录已变化，请刷新',409);}
  const reqPerm=ctx=>ctx.perms.has('purchase')?'purchase':ctx.perms.has('purchase.request.approve')?'purchase.request.approve':'purchase.request';
  const reqCreatePerm=ctx=>ctx.perms.has('purchase')?'purchase':'purchase.request';
  function requestVisible(ctx,o){
    const scope=d.userStoreScope?d.userStoreScope(ctx):null;
    if(scope){
      const du=o.demandUnitId?get('demandUnits',o.demandUnitId):null;
      const stId=o.salesSource?.wh||du?.storeId||o.storeId||o.wh||'';
      if(stId){
        if(!scope.has(stId))return false;
      }else{
        const itemStores=(o.items||[]).map(it=>it.demandUnitId?get('demandUnits',it.demandUnitId)?.storeId:'').filter(Boolean);
        if(!itemStores.length)return false;
        if(itemStores.some(s=>!scope.has(s)))return false;
      }
      for(const it of (o.items||[])){
        const lDu=it.demandUnitId?get('demandUnits',it.demandUnitId):null;
        if(lDu?.storeId&&!scope.has(lDu.storeId))return false;
      }
    }
    return d.businessVisible(ctx,o)&&(ctx.perms.has('purchase')||o.creatorId===ctx.user.id||o.steps?.some(s=>s.approvers.includes(ctx.user.username)));
  }
  function reqRecord(ctx,id){const o=get('purchaseRequests',id)||fail('申请不存在',404);if(!requestVisible(ctx,o))fail('无权查看采购申请',403);return o;}
  function usedRequest(id,line){return list('purchaseRequestLinks').filter(l=>{const po=get('purchases',l.purchaseId);return l.requestId===id&&l.requestLineId===line&&po&&po.status!=='已作废';}).reduce((a,l)=>a+l.qty,0);}
  function arrivedForLine(id,line){
    const links=list('planReceiptLinks').filter(l=>l.requestId===id&&l.requestLineId===line);
    let net=0,over=0;
    for(const l of links){net+=(+l.qty||0);over+=(+l.overQty||0);}
    return {arrived:Math.max(0,+(net.toFixed(4))),over:Math.max(0,+(over.toFixed(4))),links};
  }
  function reqView(ctx,o){
    const showPrice=d.canSeeRequestPrice?d.canSeeRequestPrice(ctx):true;
    const du=o.demandUnitId?get('demandUnits',o.demandUnitId):null;
    const refSup=o.refSupplierId?(get('suppliers',o.refSupplierId)||get('customers',o.refSupplierId)):null;
    const headerDuName=du?du.name:(o.demandUnitName||o.dept||'');
    return {
      ...o,
      ...(!showPrice?{priceHidden:true}:{}),
      demandUnitName:headerDuName,
      demandUnitCode:du?du.code:(o.demandUnitCode||''),
      demandUnitDisabled:!!(du&&du.enabled===false),
      refSupplierName:refSup?refSup.name:(o.refSupplierName||''),
      execution:o.closed?'关闭':o.items.every(i=>usedRequest(o.id,i.lineId)>=i.qty-1e-8)?'全部转':o.items.some(i=>usedRequest(o.id,i.lineId)>0)?'部分转':'未转',
      items:o.items.map(i=>{
        const allocatedQty=usedRequest(o.id,i.lineId);
        const ar=arrivedForLine(o.id,i.lineId);
        const arrivedQty=Math.min(i.qty,ar.arrived);
        const iDu=i.demandUnitId?get('demandUnits',i.demandUnitId):null;
        const iSup=i.supplierId?(get('suppliers',i.supplierId)||get('customers',i.supplierId)):null;
        const baseItem=showPrice?i:(()=>{const {estimatedPrice:_ep,baseEstimatedPrice:_bep,estimatedTax:_et,taxMode:_tm,taxRate:_tr,deductible:_dd,...rest}=i;return {...rest,estimatedPrice:null,baseEstimatedPrice:null,estimatedTax:null};})();
        return {
          ...baseItem,
          demandUnitName:iDu?iDu.name:(i.demandUnitName||headerDuName),
          demandUnitCode:iDu?iDu.code:(i.demandUnitCode||(du?du.code:'')),
          demandUnitDisabled:!!(iDu&&iDu.enabled===false),
          refSupplierName:iSup?iSup.name:(i.refSupplierName||''),
          origQty:i.origQty??i.qty,
          planMonth:i.planMonth||String(o.date||'').slice(0,7),
          allocatedQty,
          remainingQty:Math.max(0,+(i.qty-allocatedQty).toFixed(4)),
          arrivedQty,
          overQty:ar.over,
          remainingArrivalQty:Math.max(0,+(i.qty-arrivedQty).toFixed(4)),
          lineArrivalRate:i.qty>0?+(arrivedQty/i.qty).toFixed(4):0,
        };
      })
    };
  }
  function estimateTax(i,price){try{if(!i.taxMode||i.taxMode==='legacy'||price==null)return null;if(!['inclusive','exclusive'].includes(i.taxMode))fail('估算计价口径不正确');const r=money.rate(i.taxRate);if(i.taxMode==='exclusive'&&r==null)fail('未税估算须明确税率');return money.parts(money.amount(i.qty,money.grossUnit(price,i.taxMode,r)),r,!!i.deductible);}catch(e){if(e.status)throw e;fail(e.message);}}
  function salesRequestPreview(ctx, orderId, wh, excludeId) {
    const sale=get('sales',orderId)||fail('销售单不存在',404), covered={};
    for(const o of list('purchaseRequests').filter(o=>o.salesSource?.orderId===sale.id&&o.salesSource.wh===wh&&!['取消','驳回'].includes(o.status))){
      for(const i of o.items){
        const links=list('purchaseRequestLinks').filter(l=>l.requestId===o.id&&l.requestLineId===i.lineId);
        let allocated=0,received=0;
        for(const l of links){const po=get('purchases',l.purchaseId),line=po?.items.find(x=>x.lineId===l.purchaseLineId);if(!po||po.status==='已作废'||!line)continue;
          allocated+=l.qty;received+=Math.min(l.qty,line.fulfilledQty??(po.status==='已入库'?line.qty:0));}
        const qty=o.id===excludeId||o.closed?allocated:i.qty;
        covered[i.sourceLineId]=(covered[i.sourceLineId]||0)+Math.max(0,qty-received);
      }
    }
    const items=d.salesShortageDemand(ctx,sale,wh,covered);
    return {orderId:sale.id,orderNo:sale.no,wh,items};
  }
  function checkSalesRequest(ctx,b,old) {
    if(old?.salesSource&&b.salesSource&&(old.salesSource.orderId!==b.salesSource.orderId||old.salesSource.wh!==b.salesSource.wh))fail('不能修改申请的来源销售单或仓库',409);
    const source=old?.salesSource||b.salesSource;if(!source)return null;
    if(!source.orderId||!source.wh)fail('请指定来源销售单和需求仓库');
    const preview=salesRequestPreview(ctx,source.orderId,source.wh,old?.id),seen=new Set();
    for(const [k,i] of (b.items||[]).entries()){
      const sourceLineId=i.sourceLineId||old?.items[k]?.sourceLineId, current=preview.items.find(x=>x.sourceLineId===sourceLineId);
      if(!current||current.productId!==i.productId||seen.has(sourceLineId))fail('来源行已变化、重复或缺口已有申请，请重新核对',409);
      seen.add(sourceLineId);
      const qty=d.unitQty(get('products',i.productId),i).qty;
      if(qty>current.qty+1e-8)fail('申请数量超过当前销售缺口，请重新核对',409);
      i.sourceLineId=sourceLineId;i.sourceLine=current.sourceLine;
    }
    return {orderId:preview.orderId,orderNo:preview.orderNo,wh:preview.wh};
  }
  route('GET','/api/orders/sales/:id/shortages',ctx=>salesRequestPreview(ctx,ctx.params.id,str(ctx.query.get('wh'),80)),{perm:reqCreatePerm});
  route('POST','/api/orders/sales/:id/purchase-requests',ctx=>{
    if(ctx.body.salesSource?.orderId&&ctx.body.salesSource.orderId!==ctx.params.id)fail('来源销售单不一致');
    return saveRequest({...ctx,body:{...ctx.body,salesSource:{orderId:ctx.params.id,wh:str(ctx.body.wh,80)}}});
  },{perm:reqCreatePerm});
  function saveRequest(ctx,id,noTx=false){const run=()=>{
    const b=ctx.body,old=id?reqRecord(ctx,id):null;if(old){checkVersion(old,b);if(old.creatorId!==ctx.user.id||!['草稿','驳回','撤回'].includes(old.status)||old.items.some(i=>usedRequest(old.id,i.lineId)>0))fail('申请当前不可修改',409);}
    if(b.projectId)d.projectAccess(ctx,b.projectId);
    const scope=d.userStoreScope?d.userStoreScope(ctx):null;
    let demandUnitId=str(b.demandUnitId,64), demandUnitName='', demandUnitCode='';
    if(demandUnitId){
      const du=get('demandUnits',demandUnitId)||fail('所选需求单位不存在');
      if(du.storeId&&scope&&!scope.has(du.storeId))fail('无权选择其他门店的需求单位',403);
      if(du.enabled===false&&(!old||old.demandUnitId!==du.id))fail(`需求单位「${du.name}」已停用，请选择启用的需求单位`,409);
      demandUnitName=du.name; demandUnitCode=du.code||'';
    }
    let refSupplierId=str(b.refSupplierId,64), refSupplierName='';
    if(refSupplierId){
      const rs=get('suppliers',refSupplierId)||get('customers',refSupplierId)||fail('参考供应商不存在');
      refSupplierName=rs.name||'';
    }
    const salesSource=checkSalesRequest(ctx,b,old);
    const reqDate=b.date||d.today();
    const defaultPlanMonth=str(b.planMonth,7)||String(reqDate).slice(0,7);
    const allowPrice=d.canSeeRequestPrice?d.canSeeRequestPrice(ctx):true;
    const seenLineIds=new Set();
    const items=(b.items||[]).map((i,k)=>{
      const p=get('products',i.productId)||fail('请选择已建档商品');
      const l=d.unitQty(p,i);
      const rawLineId=str(i.lineId,64);
      const oldLine=rawLineId?old?.items?.find(x=>x.lineId===rawLineId):null;
      let estimatedPrice=null, baseEstimatedPrice=null, taxMode='legacy', taxRate='', deductible=false, estimatedTax=null;
      if(allowPrice){
        estimatedPrice=i.estimatedPrice==null||i.estimatedPrice===''?null:Number(i.estimatedPrice);
        if(estimatedPrice!=null&&(!Number.isFinite(estimatedPrice)||estimatedPrice<0))fail('估算单价不正确');
        baseEstimatedPrice=estimatedPrice==null?null:+(estimatedPrice/(l.rate||1)).toFixed(6);
        taxMode=i.taxMode||'legacy';
        taxRate=i.taxRate??'';
        deductible=!!i.deductible;
        estimatedTax=estimateTax({...i,taxMode,taxRate,deductible},estimatedPrice);
      }else if(oldLine&&oldLine.productId===p.id){
        // 无价格权限用户编辑历史有价申请时，绝不覆盖或清零原有估算单价与税价
        const oldRate=Number(oldLine.rate)||1, curRate=Number(l.rate)||1;
        baseEstimatedPrice=oldLine.baseEstimatedPrice!=null?oldLine.baseEstimatedPrice:(oldLine.estimatedPrice!=null?+(oldLine.estimatedPrice/oldRate).toFixed(6):null);
        estimatedPrice=baseEstimatedPrice!=null?+(baseEstimatedPrice*curRate).toFixed(6):(oldLine.estimatedPrice??null);
        taxMode=oldLine.taxMode||'legacy';
        taxRate=oldLine.taxRate??'';
        deductible=!!oldLine.deductible;
        estimatedTax=estimateTax({qty:l.qty,taxMode,taxRate,deductible},estimatedPrice);
      }
      // F08：原需求数量默认取实际录入的包装数量（l.uqty），避免手工申请 2 箱被放大成 20 箱
      const origQtyRaw=i.origQty==null||i.origQty===''?(l.uqty??l.qty):Number(i.origQty);
      if(!Number.isFinite(origQtyRaw)||origQtyRaw<=0)fail('原需求数量不正确');
      const pm=str(i.planMonth,7)||defaultPlanMonth;
      if(pm&&!/^\d{4}-(0[1-9]|1[0-2])$/.test(pm))fail('计划月份格式应为 YYYY-MM（月份 01～12）');
      let lineDuId=str(i.demandUnitId,64)||demandUnitId, lineDuName=demandUnitName, lineDuCode=demandUnitCode;
      if(i.demandUnitId&&str(i.demandUnitId,64)!==demandUnitId){
        const ldu=get('demandUnits',lineDuId)||fail('申请行所选需求单位不存在');
        if(ldu.storeId&&scope&&!scope.has(ldu.storeId))fail('无权选择其他门店的需求单位',403);
        if(ldu.enabled===false&&(!oldLine||oldLine.demandUnitId!==ldu.id))fail(`需求单位「${ldu.name}」已停用，请选择启用的需求单位`,409);
        lineDuName=ldu.name; lineDuCode=ldu.code||'';
      }
      const supId=str(i.supplierId,64);
      const supRec=supId?(get('suppliers',supId)||get('customers',supId)):null;
      if(rawLineId&&seenLineIds.has(rawLineId))fail('申请明细行 ID 重复，请刷新后重试',400);
      const finalLineId=rawLineId||uid();
      seenLineIds.add(finalLineId);
      return {...(salesSource?{sourceLineId:i.sourceLineId,sourceLine:i.sourceLine}:{}),lineId:finalLineId,productId:p.id,unit:l.unit,rate:l.rate||1,qty:l.qty,uqty:l.uqty||l.qty,origQty:origQtyRaw,planMonth:pm,demandUnitId:lineDuId,demandUnitName:lineDuName,demandUnitCode:lineDuCode,estimatedPrice,baseEstimatedPrice,taxMode,taxRate,deductible,estimatedTax,supplierId:supId,refSupplierName:supRec?supRec.name:'',note:str(i.note,500),unitSnapshot:{unit:p.unit,rate:l.rate||1}};
    });
    if(!items.length)fail('请至少填写一个申请行');
    const deptText=demandUnitName||str(b.dept,60);
    const reqStoreId=salesSource?.wh||str(b.storeId||b.wh,64)||old?.storeId||(demandUnitId?get('demandUnits',demandUnitId)?.storeId:'')||(d.defaultStoreFor?d.defaultStoreFor(ctx):'');
    const o={...old,...(salesSource?{salesSource,wh:salesSource.wh}:{}),...(reqStoreId?{storeId:reqStoreId}:{}),id:old?.id||uid(),no:old?.no||d.nextNo({col:'purchaseRequests',prefix:'PR'}),creatorId:old?.creatorId||ctx.user.id,applicant:old?.applicant||ctx.user.name,dept:deptText,demandUnitId,demandUnitName,demandUnitCode,refSupplierId,refSupplierName,planMonth:defaultPlanMonth,date:reqDate,needDate:str(b.needDate,10),purpose:str(b.purpose,500)||fail('请填写用途'),projectId:str(b.projectId,80),taskId:str(b.taskId,80),items,status:'草稿',version:(old?.version||0)+1,approvers:b.approvers||old?.approvers||[],history:old?.history||[]};
    if(!d.isDate(o.date)||o.needDate&&!d.isDate(o.needDate))fail('申请日期错误');
    put('purchaseRequests',o);audit(ctx,'保存采购申请',o.no);return reqView(ctx,o);
  };return noTx?run():request(ctx,'purchase-request-save:'+id,run);}
  route('GET','/api/purchase-requests',ctx=>list('purchaseRequests').filter(o=>requestVisible(ctx,o)).map(o=>reqView(ctx,o)),{perm:reqPerm});
  route('GET','/api/purchase-requests/:id',ctx=>reqView(ctx,reqRecord(ctx,ctx.params.id)),{perm:reqPerm});
  route('POST','/api/purchase-requests',ctx=>saveRequest(ctx),{perm:reqCreatePerm});
  function parsePrImportRows(ctx, rawRows) {
    if (!Array.isArray(rawRows) || !rawRows.length) fail('没有可导入的需求行');
    if (rawRows.length > 5000) fail('一次最多导入 5000 行');
    const scope = d.userStoreScope ? d.userStoreScope(ctx) : null;
    const allowPrice = d.canSeeRequestPrice ? d.canSeeRequestPrice(ctx) : true;
    const products = list('products');
    const demandUnits = list('demandUnits');
    const duLookup = new Map();
    for (const u of demandUnits) {
      if (u.code) duLookup.set(String(u.code).trim().toLowerCase(), u);
      if (u.name) duLookup.set(String(u.name).trim().toLowerCase(), u);
      for (const al of (u.aliases || [])) duLookup.set(String(al).trim().toLowerCase(), u);
    }
    const supPool = [...list('suppliers'), ...list('customers')];
    const bySup = new Map(supPool.map(s => [String(s.name || '').trim().toLowerCase(), s]));
    const batchSeen = { byKey: new Map(), byNameSpec: new Map() };
    let detectedDemandUnitId = '', detectedRefSupId = '';
    const parsed = [];
    rawRows.forEach((raw, idx) => {
      const rowNo = Number.isInteger(raw?._row) ? raw._row : idx + 2;
      const sku = str(raw?.sku, 64);
      const barcode = str(raw?.barcode, 64);
      const name = str(raw?.name, 100);
      const spec = str(raw?.spec, 80);
      const category = str(raw?.category, 80);
      const unit = str(raw?.unit, 20);
      const duText = str(raw?.demandUnitText ?? raw?.duName ?? raw?.demandUnit, 80);
      const supName = str(raw?.supplierText ?? raw?.supName ?? raw?.supplier, 100);
      const note = str(raw?.note, 500);
      const planMonth = str(raw?.planMonth, 7).replace(/\//g, '-');
      const priceRaw = allowPrice && raw?.price !== '' && raw?.price != null ? raw.price : null;
      const price = priceRaw === null ? null : Number(priceRaw);
      const qty = Number(raw?.qty);
      const origQtyRaw = raw?.origQty === '' || raw?.origQty == null ? qty : Number(raw.origQty);
      const errs = [];
      const cls = d.classifyImportProduct({ sku, barcode, name, spec, category, unit, price: price === null ? 0 : price }, { allowAutoCreate: true, batchSeen, products });
      if (cls.status === 'error') errs.push(cls.reason);
      const du = duText ? duLookup.get(duText.toLowerCase()) : null;
      if (duText && !du && demandUnits.length) errs.push(`需求单位「${duText}」未建档`);
      else if (du && du.enabled === false) errs.push(`需求单位「${du.name}」已停用`);
      else if (du && du.storeId && scope && !scope.has(du.storeId)) errs.push(`无权选择其他门店需求单位「${du.name}」`);
      if (du && !detectedDemandUnitId) detectedDemandUnitId = du.id;
      if (planMonth && !/^\d{4}-(0[1-9]|1[0-2])$/.test(planMonth)) errs.push('计划月份应为 YYYY-MM（月份 01～12）');
      const sup = supName ? bySup.get(supName.toLowerCase()) : null;
      if (sup && !detectedRefSupId) detectedRefSupId = sup.id;
      if (!Number.isFinite(qty) || qty <= 0) errs.push('需求数量无效');
      if (!Number.isFinite(origQtyRaw) || origQtyRaw <= 0) errs.push('原需求数量无效');
      if (price !== null && (!Number.isFinite(price) || price < 0)) errs.push('单价无效');
      const p = cls.status === 'matched' ? cls.product : null;
      parsed.push({
        rowNo, sku: sku || p?.sku || '', barcode, name: name || p?.name || '',
        spec: spec || p?.spec || '', category: category || p?.category || '',
        unit: unit || p?.unit || cls.candidate?.unit || '',
        qty, origQty: origQtyRaw, price: allowPrice ? price : null,
        planMonth, duId: du ? du.id : '', duName: du ? du.name : duText,
        supId: sup ? sup.id : '', supName: sup ? sup.name : supName, note,
        status: errs.length ? 'error' : cls.status,
        dedupKey: cls.dedupKey || '', candidate: cls.candidate || null, product: p, errs
      });
    });
    const missingProducts = [...batchSeen.byKey.entries()].map(([dedupKey, c]) => ({ dedupKey, ...c }));
    const distinctDemandUnits = [...new Set(parsed.filter(r => r.duId).map(r => r.duId))];
    return { parsed, missingProducts, detectedDemandUnitId, detectedRefSupId, distinctDemandUnits };
  }
  route('POST','/api/purchase-requests/import/preview',ctx=>{
    const { parsed, missingProducts, detectedDemandUnitId, detectedRefSupId, distinctDemandUnits } = parsePrImportRows(ctx, ctx.body?.rows);
    const canAutoCreate = ctx.perms.has('prod.edit') || ctx.user.role === 'admin';
    const rows = parsed.map(({ product, candidate, ...rest }) => rest);
    return {
      rows, missingProducts, canAutoCreate, detectedDemandUnitId, detectedRefSupId, distinctDemandUnits,
      summary: {
        total: rows.length,
        matched: rows.filter(x => x.status === 'matched').length,
        missing: rows.filter(x => x.status === 'missing').length,
        error: rows.filter(x => x.status === 'error').length,
        newProductCount: missingProducts.length
      }
    };
  },{perm:reqCreatePerm});
  route('POST','/api/purchase-requests/import',ctx=>request(ctx,'pr-import',()=>{
    const b = ctx.body || {};
    const purpose = str(b.purpose, 500) || fail('请填写采购用途');
    const autoCreateMissing = !!b.autoCreateMissing;
    const splitByUnit = !!b.splitByUnit;
    const fallbackDuId = str(b.defaultDemandUnitId, 64);
    const needDate = str(b.needDate, 10);
    const { parsed, detectedRefSupId } = parsePrImportRows(ctx, b.rows);
    const firstErr = parsed.find(r => r.errs.length);
    if (firstErr) fail(`第 ${firstErr.rowNo} 行：${firstErr.errs[0]}`);
    const missingRows = parsed.filter(r => r.status === 'missing');
    if (missingRows.length && !autoCreateMissing) {
      fail(`第 ${missingRows[0].rowNo} 行：商品「${missingRows[0].sku || missingRows[0].name || '空'}」未建档；请先建档或勾选「自动新建未建档商品」`);
    }
    if (missingRows.length && !ctx.perms.has('prod.edit') && ctx.user.role !== 'admin') {
      fail('没有编辑商品权限，无法自动新建未建档商品', 403);
    }
    const createdByKey = new Map();
    const createdProducts = [];
    const allowPrice = d.canSeeRequestPrice ? d.canSeeRequestPrice(ctx) : true;
    const items = parsed.map(r => {
      let p = r.product;
      if (!p && r.status === 'missing') {
        if (createdByKey.has(r.dedupKey)) p = createdByKey.get(r.dedupKey);
        else {
          p = d.createImportedProduct(ctx, r.candidate);
          createdByKey.set(r.dedupKey, p);
          createdProducts.push({ id: p.id, sku: p.sku, name: p.name, spec: p.spec || '', supplierPrice: p.supplierPrice || 0 });
        }
      }
      if (!p) fail(`第 ${r.rowNo} 行：商品不存在`);
      return {
        productId: p.id, unit: r.unit || p.unit, qty: r.qty, origQty: r.origQty,
        ...(r.planMonth ? { planMonth: r.planMonth } : {}),
        demandUnitId: r.duId || fallbackDuId, _duName: r.duName,
        ...(allowPrice ? { estimatedPrice: r.price } : {}),
        supplierId: r.supId || '', note: r.note || ''
      };
    });
    const refSupplierId = str(b.refSupplierId, 64) || detectedRefSupId;
    const saveOne = (duId, grpPurpose, grpItems) => saveRequest({
      ...ctx,
      body: { purpose: grpPurpose, demandUnitId: duId, refSupplierId, needDate, items: grpItems.map(({ _duName, ...x }) => x) }
    }, null, true);
    const createdReqs = [];
    if (splitByUnit) {
      const groups = new Map();
      for (const it of items) {
        const k = it.demandUnitId || '__none__';
        const arr = groups.get(k) || []; arr.push(it); groups.set(k, arr);
      }
      for (const [k, arr] of groups.entries()) {
        const duId = k === '__none__' ? '' : k;
        const duName = arr[0]._duName || (duId ? (get('demandUnits', duId)?.name || '') : '');
        createdReqs.push(saveOne(duId, duName ? `${purpose}（${duName}）` : purpose, arr));
      }
    } else {
      const distinctDus = [...new Set(items.map(x => x.demandUnitId).filter(Boolean))];
      const singleDu = distinctDus.length === 1 ? distinctDus[0] : fallbackDuId;
      createdReqs.push(saveOne(singleDu, purpose, items));
    }
    audit(ctx, '导入需求表生成采购申请', `${createdReqs.map(x => x.no).join('、')}${createdProducts.length ? `，新建商品 ${createdProducts.length} 个` : ''}`);
    return { count: createdReqs.length, requests: createdReqs, numbers: createdReqs.map(x => x.no), createdProducts };
  }),{perm:reqCreatePerm});
  route('PUT','/api/purchase-requests/:id',ctx=>saveRequest(ctx,ctx.params.id),{perm:reqCreatePerm});
  route('DELETE','/api/purchase-requests/:id',ctx=>tx(()=>{
    const o=reqRecord(ctx,ctx.params.id);
    if(o.creatorId!==ctx.user.id&&!ctx.perms.has('purchase')&&ctx.user.role!=='admin')fail('无权删除该采购申请',403);
    if(o.status!=='取消')fail('只有已取消的采购申请可以删除，请先点击「取消申请」',409);
    if(o.items.some(i=>usedRequest(o.id,i.lineId)>0))fail('该采购申请已关联采购单，不能删除',409);
    if(o.items.some(i=>{const ar=arrivedForLine(o.id,i.lineId);return ar.arrived>1e-6||ar.over>1e-6;}))fail('该采购申请存在入库核销记录，不能删除',409);
    d.del('purchaseRequests',o.id);
    audit(ctx,'删除已取消采购申请',o.no);
    return {ok:true};
  }),{perm:reqCreatePerm});
  route('POST','/api/purchase-requests/:id/actions/:action',ctx=>request(ctx,'purchase-request-action:'+ctx.params.id+':'+ctx.params.action,()=>{
    const b=ctx.body,o=reqRecord(ctx,ctx.params.id),a=ctx.params.action;checkVersion(o,b);
    if(a==='submit'){
      if(o.creatorId!==ctx.user.id||!['草稿','驳回','撤回'].includes(o.status))fail('不能提交申请');
      if(o.salesSource)checkSalesRequest(ctx,{...o,items:o.items.map(i=>({...i,qty:i.uqty||i.qty}))},o);
      const prCfg=d.getPrFlowConfig?d.getPrFlowConfig():{fixedMode:false,steps:getMeta('settings',{}).purchaseRequestFlow||[],fallbackSteps:[]};
      if(prCfg.fixedMode&&Array.isArray(b.steps)&&b.steps.length>0)fail('已启用采购申请固定审批模式，申请人不可自行指定或修改审批人',400);
      const manualSteps=prCfg.fixedMode?[]:(Array.isArray(b.steps)&&b.steps.length?b.steps:[]);
      const resolved=d.resolvePrStepsForApplicant?d.resolvePrStepsForApplicant(prCfg,ctx.user.username,manualSteps):{ok:false,error:'审批流程解析器不可用'};
      if(!resolved.ok)fail(resolved.error||'无法确定有效审批人',400);
      o.steps=resolved.steps.map(s=>({name:s.name,mode:s.mode==='any'?'any':'all',approvers:[...s.approvers],status:'待审批',acted:[],...(Array.isArray(s.substitutions)&&s.substitutions.length?{substitutions:s.substitutions}:{})}));
      // 纵深防御：提交落盘前再次确认不存在空节点、无权限审批人或自审
      if(!o.steps.length||o.steps.some(s=>!s.approvers.length))fail('审批流程为空，无法提交');
      const invalid=o.steps.flatMap(s=>s.approvers).find(u=>!d.canApproveRequest(u));if(invalid)fail('审批人缺少采购申请权限：'+invalid);
      if(o.steps.some(s=>s.approvers.includes(ctx.user.username)))fail('申请人不能审批本人申请');
      o.approvalMode=prCfg.fixedMode?'fixed':'default';
      o.approvalSnapshot={
        fixedMode:!!prCfg.fixedMode,
        usedFallbackFlow:!!resolved.usedFallbackFlow,
        fallbackReason:resolved.fallbackReason||'',
        substitutions:Array.isArray(resolved.substitutions)?resolved.substitutions:[],
        resolvedAt:new Date().toISOString(),
      };
      o.status='待审';o.current=0;
    }else if(a==='approve'||a==='reject'){
      if(!ctx.perms.has('purchase.request.approve'))fail('没有采购申请审批权限',403);
      const st=o.steps?.[o.current];if(o.status!=='待审'||o.creatorId===ctx.user.id||!st?.approvers.includes(ctx.user.username))fail('无权审批此节点，请联系当前节点审批人，申请人不能自审',403);
      if(a==='reject'){if(!str(b.reason,500))fail('请填写驳回理由');o.status='驳回';}
      else{st.acted=st.acted||[];if(!st.acted.includes(ctx.user.username))st.acted.push(ctx.user.username);if(st.mode==='any'||st.approvers.every(x=>st.acted.includes(x))){st.status='已批准';o.current++;if(o.current===o.steps.length)o.status='批准';}}
    }else if(a==='withdraw'){if(o.creatorId!==ctx.user.id||o.status!=='待审')fail('不能撤回');o.status='撤回';}
    else if(a==='close'){if(!ctx.perms.has('purchase')||o.status!=='批准'||!str(b.reason,500))fail('需采购权限、批准状态和关闭原因');o.closed=true;}
    else if(a==='cancel'){if(o.creatorId!==ctx.user.id&&!ctx.perms.has('purchase'))fail('无权取消',403);if(o.items.some(i=>usedRequest(o.id,i.lineId)>0))fail('已转采购申请请关闭余量');if(o.items.some(i=>{const ar=arrivedForLine(o.id,i.lineId);return ar.arrived>1e-6||ar.over>1e-6;}))fail('该采购申请已有入库核销记录，不能直接取消；请先作废/冲回关联入库单或关闭余量',409);o.status='取消';}
    else fail('不支持的动作');
    o.version++;o.history.push({action:a,by:ctx.user.id,at:new Date().toISOString(),reason:str(b.reason,500)});put('purchaseRequests',o);audit(ctx,'采购申请'+a,o.no);return reqView(ctx,o);
  }),{perm:reqPerm});
  route('GET','/api/purchase-request-flow',ctx=>{
    const config=d.getPrFlowConfig?d.getPrFlowConfig():{fixedMode:false,steps:[],fallbackSteps:[],updatedAt:'',updatedBy:''};
    const forApplicant=d.resolvePrStepsForApplicant?d.resolvePrStepsForApplicant(config,ctx.user.username,[]):{ok:false,error:'审批流程解析器不可用'};
    const base={config,forApplicant};
    if(ctx.user.role==='admin'){
      base.status=d.inspectPrFlow?d.inspectPrFlow(config,ctx.user.username):null;
      base.eligibleApprovers=d.eligiblePrApprovers?d.eligiblePrApprovers():[];
    }
    return base;
  },{perm:reqPerm});
  route('PUT','/api/purchase-request-flow',ctx=>tx(()=>{
    const b=ctx.body||{};
    const prev=d.getPrFlowConfig?d.getPrFlowConfig():{fixedMode:false,steps:[],fallbackSteps:[]};
    const hasFixedFlag=Object.prototype.hasOwnProperty.call(b,'fixedMode');
    const fixedMode=hasFixedFlag?!!b.fixedMode:!!prev.fixedMode;
    const rawCfg=d.normalizePrFlowConfig({
      fixedMode,
      steps:Array.isArray(b.steps)?b.steps:[],
      fallbackSteps:Array.isArray(b.fallbackSteps)?b.fallbackSteps:(hasFixedFlag?[]:prev.fallbackSteps||[]),
      updatedAt:new Date().toISOString(),
      updatedBy:ctx.user.username,
    });
    if(fixedMode){
      if(!rawCfg.steps.length)fail('启用固定人员审批模式时，请至少配置 1 个审批节点');
      if(rawCfg.steps.some(s=>!s.approvers.length))fail('每个固定审批节点至少需要配置 1 位审批人');
    }else if(!hasFixedFlag&&!rawCfg.steps.length){
      fail('审批流程为空');
    }
    const checkUsers=(list,label)=>{
      for(const s of list){
        if(!s.approvers.length)fail(`${label}节点「${s.name}」至少需要配置 1 位审批人`);
        for(const u of s.approvers){
          const diag=d.diagnosePrApprover?d.diagnosePrApprover(u):{valid:d.canApproveRequest(u),reason:'缺少采购申请审批权限'};
          if(!diag.valid)fail(`${label}节点「${s.name}」审批人 ${u} 不可用：${diag.reason}`);
        }
        for(const u of (s.backups||[])){
          const diag=d.diagnosePrApprover?d.diagnosePrApprover(u):{valid:d.canApproveRequest(u),reason:'缺少采购申请审批权限'};
          if(!diag.valid)fail(`${label}节点「${s.name}」备用审批人 ${u} 不可用：${diag.reason}`);
        }
      }
    };
    checkUsers(rawCfg.steps,'主流程');
    checkUsers(rawCfg.fallbackSteps,'备用流程');
    const syncedSteps=rawCfg.steps.map(s=>({name:s.name,approvers:[...s.approvers],mode:s.mode,status:'待审批',acted:[]}));
    const cur=getMeta('settings',{});
    setMeta('settings',{...cur,purchaseRequestFlowConfig:rawCfg,purchaseRequestFlow:syncedSteps});
    audit(ctx,'修改采购申请审批流程',`${fixedMode?'固定人员模式':'默认推荐模式'} · 主流程 ${rawCfg.steps.length} 级 · 备用流程 ${rawCfg.fallbackSteps.length} 级`);
    const status=d.inspectPrFlow?d.inspectPrFlow(rawCfg,ctx.user.username):null;
    return {ok:true,config:rawCfg,steps:syncedSteps,status};
  }),{admin:true,perm:'purchase'});
  route('POST','/api/purchase-requests/convert',ctx=>request(ctx,'purchase-request-convert',()=>{
    const b=ctx.body||{},sources=b.sources;if(!Array.isArray(sources)||!sources.length)fail('请选择需要转采购的申请行');
    const confirmMode=!!b.confirmMode;
    const defaultSupId=str(b.supplierId,64);
    const defaultCurrency=str(b.currency,8).toUpperCase()||(d.fxSettings&&d.FX?d.FX.kind(d.fxSettings(),'purchase'):'CNY')||'CNY';
    const defaultWh=str(b.wh||b.storeId,64);
    const defaultFxRate=b.exchangeRateSnapshot!=null&&b.exchangeRateSnapshot!==''?Number(b.exchangeRateSnapshot):null;
    if(defaultFxRate!=null&&(!Number.isFinite(defaultFxRate)||defaultFxRate<=0))fail('本批汇率必须为大于 0 的数字');
    const batchId=str(b.batchId,64);
    const orderDate=b.date&&d.isDate(b.date)?b.date:d.today();
    const groups=new Map(), seen=new Set();
    const whLabel=id=>get('warehouses',id)?.name||id;
    const planWhOf=(o,i)=>{
      const lDu=i?.demandUnitId?get('demandUnits',i.demandUnitId):null;
      const hDu=o?.demandUnitId?get('demandUnits',o.demandUnitId):null;
      return o?.salesSource?.wh||lDu?.storeId||hDu?.storeId||o?.storeId||o?.wh||'';
    };
    const isMultiSplit=sources.some(x=>x.supplierId&&defaultSupId&&str(x.supplierId,64)!==defaultSupId)||new Set(sources.map(x=>str(x.supplierId,64)||defaultSupId)).size>1||new Set(sources.map(x=>str(x.currency,8).toUpperCase()||defaultCurrency)).size>1||new Set(sources.map(x=>{const ro=get('purchaseRequests',x.requestId);const ri=ro?.items?.find(it=>it.lineId===x.lineId);return planWhOf(ro,ri)||str(x.wh||x.storeId,64)||defaultWh;})).size>1;
    for(const x of sources){
      const o=reqRecord(ctx,x.requestId);
      if(o.status!=='批准'||o.closed)fail(`申请 ${o.no} 未批准或已关闭，不能转采购`);
      if(x.version!==o.version)fail(`申请 ${o.no} 已发生变化，请刷新后重试`,409);
      if(o.projectId)d.projectAccess(ctx,o.projectId);
      if(o.salesSource){const sale=get('sales',o.salesSource.orderId);if(!sale||!['待审核','待发货'].includes(sale.status)||sale.earlyClosed)fail('来源销售单已结束或作废，不能继续采购',409);}
      const i=o.items.find(it=>it.lineId===x.lineId)||fail('申请行不存在');
      const qty=Number(x.qty);
      const k=o.id+':'+i.lineId;if(seen.has(k))fail('重复选择同一申请行，请检查后重试');seen.add(k);
      if(!Number.isFinite(qty)||qty<=0||qty+usedRequest(o.id,i.lineId)>i.qty+1e-8)fail(`申请 ${o.no} 转采购数量超过剩余可转数量，请调整数量`);
      if(o.salesSource){const preview=salesRequestPreview({...ctx,salesRequestSource:o.salesSource.orderId},o.salesSource.orderId,o.salesSource.wh,o.id);const current=preview.items.find(s=>s.sourceLineId===i.sourceLineId&&s.productId===i.productId);if(!current||qty>current.qty+1e-8)fail('申请数量超过当前销售缺口，请重新核对',409);}
      const p=get('products',i.productId)||fail('申请商品已删除，请先恢复或关闭该申请行');
      if(i.unit&&i.unit!==p.unit&&!p.units?.some(u=>u.name===i.unit&&u.rate===i.rate))fail('申请单位换算已变化，请重新核对',409);
      const lineSupId=str(x.supplierId,64)||defaultSupId;
      const supplier=lineSupId?(get('suppliers',lineSupId)||get('customers',lineSupId)):null;
      if(!supplier)fail(`请为「${p.name}」选择有效的供应商`);
      const lineCurrency=str(x.currency,8).toUpperCase()||defaultCurrency;
      if(lineCurrency&&lineCurrency!=='CNY')fail('当前版本采购单仅支持人民币（CNY）记账；外币运费请在合批「登记一段运费」中选择原币种与汇率快照',400);
      const planWh=planWhOf(o,i);
      const requestedWh=str(x.wh||x.storeId,64)||defaultWh||'';
      if(planWh&&requestedWh&&requestedWh!==planWh){
        fail(`申请 ${o.no} 归属仓库「${whLabel(planWh)}」，不能转成仓库「${whLabel(requestedWh)}」的采购单（避免入库时跨仓核销被拒）；请将目标仓库改为「${whLabel(planWh)}」或留空按申请归属分仓转采购`,400);
      }
      const lineWh=planWh||requestedWh||'';
      if(lineWh&&d.userStoreScope){
        const sc=d.userStoreScope(ctx);
        if(sc&&!sc.has(lineWh))fail(`无权向仓库「${whLabel(lineWh)}」转采购单`,403);
      }
      const candidates=[{name:i.unit||p.unit,rate:i.rate},{name:p.unit,rate:1},...(p.units||[])];let converted;
      for(const u of candidates){const n=+(qty/u.rate).toFixed(8);try{const checked=d.unitQty(p,{unit:u.name,qty:n});if(Math.abs(checked.qty-qty)<1e-8){converted={unit:u.name,rate:u.rate,qty:n};break;}}catch{}}
      if(!converted)fail(`「${p.name}」本次数量不能用商品可用单位精确表示，请调整数量`);
      let finalPrice, priceSource=str(x.priceSource,32)||'manual', zeroPriceReason=str(x.zeroPriceReason,120);
      const hasExplicitPrice=confirmMode||('price' in x);
      const explicitPriceUnit=str(x.priceUnit||'',32);
      const priceIsBaseUnit=x.priceMode==='base'||(explicitPriceUnit&&explicitPriceUnit===p.unit)||(confirmMode&&x.priceMode!=='pack'&&explicitPriceUnit!==converted.unit);
      if(hasExplicitPrice){
        if(x.price===''||x.price==null)fail(`请先确认「${p.name}」的供应商单价后再转采购；如为真实赠品请填 0 并填写零价原因`);
        const rawInputPrice=Number(x.price);
        if(!Number.isFinite(rawInputPrice)||rawInputPrice<0)fail(`「${p.name}」采购单价格式不正确`);
        if(+rawInputPrice.toFixed(4)===0&&!zeroPriceReason)fail(`「${p.name}」单价为 0，请勾选并填写零价原因（如供应商赠品、样品），避免误生成零价采购单`);
        finalPrice=priceIsBaseUnit&&converted.rate!==1?+(rawInputPrice*converted.rate).toFixed(6):rawInputPrice;
      }else{
        const q=d.purchaseBareQuote?d.purchaseBareQuote(ctx,p.id,supplier.id,converted.unit):null;
        if(q&&q.suggestedPrice!=null){finalPrice=q.suggestedPrice;priceSource=q.priceSource;}
        else if(i.estimatedPrice!=null){finalPrice=+(i.estimatedPrice/i.rate*converted.rate).toFixed(4);priceSource='request_estimate';}
        else{fail(`「${p.name}」暂无供应商报价，请先确认供应商单价后再转采购；如为真实赠品请显式填 0 并填写零价原因`);}
        if(+Number(finalPrice).toFixed(4)===0&&!zeroPriceReason)fail(`「${p.name}」单价为 0，请填写零价原因（如供应商赠品、样品），避免误生成零价采购单`);
      }
      const baseUnitPriceCheck=+(finalPrice/(converted.rate||1)).toFixed(6);
      if(+baseUnitPriceCheck.toFixed(4)===0&&!zeroPriceReason)fail(`「${p.name}」折算基础单价为 0，请填写零价原因（如供应商赠品、样品）`);
      if(Math.abs(converted.qty*finalPrice-qty*baseUnitPriceCheck)>0.02)fail(`「${p.name}」包装单位换算后货款不一致，请重新核对数量与单价`);
      const lineFreight=x.freight===''||x.freight==null?0:Number(x.freight);
      if(!Number.isFinite(lineFreight)||lineFreight<0)fail(`「${p.name}」预估运费不能为负数`);
      const lineFx=x.exchangeRateSnapshot!=null&&x.exchangeRateSnapshot!==''?Number(x.exchangeRateSnapshot):defaultFxRate;
      if(lineFx!=null&&(!Number.isFinite(lineFx)||lineFx<=0))fail(`「${p.name}」汇率必须大于 0`);
      const gKey=`${supplier.id}|${lineCurrency}|${lineWh}`;
      if(!groups.has(gKey))groups.set(gKey,{supplier,currency:lineCurrency,wh:lineWh,fxRate:lineFx,items:[],links:[],needDates:[],reqNos:new Set()});
      const g=groups.get(gKey);
      if(o.needDate)g.needDates.push(o.needDate);
      g.reqNos.add(o.no);
      const taxMode=x.taxMode||(i.taxMode&&i.taxMode!=='legacy'?i.taxMode:'');
      const taxRate=x.taxRate!==undefined?x.taxRate:i.taxRate;
      const deductible=x.deductible!==undefined?!!x.deductible:!!i.deductible;
      g.items.push({
        productId:i.productId,unit:converted.unit,qty:converted.qty,price:finalPrice,
        supplierUnitPrice:+(finalPrice/(converted.rate||1)).toFixed(6),
        priceSource,salePriceSnapshot:p.price!=null?+Number(p.price).toFixed(4):null,
        ...(zeroPriceReason?{zeroPriceReason}:{}),
        ...(lineFreight>0?{freight:+lineFreight.toFixed(2)}:{}),
        ...(taxMode&&taxMode!=='legacy'?{taxMode,taxRate,deductible}:{}),
        ...(x.note!=null?{note:str(x.note,500)}:(i.note?{note:i.note}:{})),
      });
      g.links.push({requestId:o.id,requestLineId:i.lineId,qty,projectId:o.projectId,salesWh:o.salesSource?.wh||'',planWh});
    }
    if(!isMultiSplit){
      const salesWhs=[...new Set([...groups.values()].flatMap(g=>g.links.map(l=>l.salesWh)).filter(Boolean))];
      if(salesWhs.length>1)fail('需求仓库不同，请分仓转采购');
    }
    const created=[];
    for(const g of groups.values()){
      const needDates=g.needDates.sort();
      const expDate=b.expectedDate&&d.isDate(b.expectedDate)?b.expectedDate:(needDates.length?(needDates[0]<orderDate?orderDate:needDates[0]):'');
      const baseRemark='来源采购申请 '+[...g.reqNos].join('、');
      const remark=str(b.remark,300)?`${str(b.remark,300)}（${baseRemark}）`:baseRemark;
      const po=d.saveOrder({...ctx,body:{
        partyId:g.supplier.id,date:orderDate,expectedDate:expDate,remark,items:g.items,
        ...(batchId?{batchId}:{}),
        ...(g.wh?{storeId:g.wh}:{}),
        ...(g.currency?{currency:g.currency}:{}),
        ...(g.fxRate!=null?{exchangeRateSnapshot:g.fxRate}:{}),
        requireZeroPriceReason:true,
      }},'purchase',null,true);
      const full=get('purchases',po.id);
      const salesWh=g.links.map(l=>l.planWh||l.salesWh).find(Boolean)||g.wh;
      if(salesWh)full.demandWh=salesWh;
      const duIds=[],duNames=[];
      for(const l of g.links){
        const r=get('purchaseRequests',l.requestId);if(!r)continue;
        const line=r.items?.find(x=>x.lineId===l.requestLineId);
        const duId=line?.demandUnitId||r.demandUnitId||'';
        const nm=(duId?get('demandUnits',duId)?.name:null)||line?.demandUnitName||r.demandUnitName||r.dept||'';
        if(duId&&!duIds.includes(duId))duIds.push(duId);
        if(nm&&!duNames.includes(nm))duNames.push(nm);
      }
      if(duIds.length===1)full.demandUnitId=duIds[0];
      if(duIds.length)full.demandUnitIds=duIds;
      if(duNames.length)full.demandUnitName=duNames.join('、');
      full.purchaseRequestSources=g.links.map(({salesWh:_sw,planWh:_pw,...l})=>l);
      put('purchases',full);
      g.links.forEach((l,k)=>{
        put('purchaseRequestLinks',{id:uid(),requestId:l.requestId,requestLineId:l.requestLineId,qty:l.qty,projectId:l.projectId,purchaseId:po.id,purchaseLineId:full.items[k].lineId});
        if(l.projectId)d.linkPurchaseProject(ctx,full,k,l.projectId,l.qty);
      });
      audit(ctx,'采购申请转采购',po.no);
      created.push(d.maskOrder(ctx,'purchase',get('purchases',po.id)));
    }
    if(created.length===1)return {...created[0],orders:created,count:1};
    return {...created[0],no:created.map(x=>x.no).join('、'),orders:created,count:created.length};
  }),{perm:'purchase'});
  route('POST','/api/projects/:id/purchase-requests',ctx=>request(ctx,'project-purchase-request:'+ctx.params.id,()=>{
    d.projectAccess(ctx,ctx.params.id);const rows=d.shortages(ctx).filter(r=>r.shortage>0);if(!rows.length)fail('没有缺料');
    const outstanding=list('purchaseRequests').filter(o=>o.projectId===ctx.params.id&&!['取消','驳回'].includes(o.status)&&!o.closed);
    const needs=new Map();for(const r of rows)needs.set(r.productId,(needs.get(r.productId)||0)+r.shortage);
    const items=[...needs].map(([productId,qty])=>{
      let covered=0;
      for(const o of outstanding)for(const i of o.items.filter(i=>i.productId===productId)){
        // Received stock is already included in warehouse availability, so only unreceived demand covers a shortage.
        const received=list('purchaseRequestLinks').filter(l=>l.requestId===o.id&&l.requestLineId===i.lineId).reduce((n,l)=>{const po=get('purchases',l.purchaseId),line=po?.items.find(x=>x.lineId===l.purchaseLineId);return n+(po&&po.status!=='已作废'&&line?Math.min(l.qty,line.fulfilledQty??(po.status==='已入库'?line.qty:0)):0);},0);
        covered+=Math.max(0,i.qty-received);
      }
      return {productId,qty:Math.max(0,+(qty-covered).toFixed(4))};
    }).filter(i=>i.qty>0);
    if(!items.length)fail('缺料已有申请，请查看未完成申请');
    return saveRequest({...ctx,body:{...ctx.body,projectId:ctx.params.id,purpose:'项目缺料申请',items}},null,true);
  }),{perm:'project.edit'});
  route('POST','/api/orders/sales/save-and-ship',ctx=>request(ctx,'sales-save-and-ship',()=>{
    if(!ctx.perms.has('inv.out'))fail('保存并发货需要出库权限',403);
    const b=ctx.body, id=str(b.id,80), old=id?get('sales',id)||fail('销售订单不存在',404):null;
    if(old && b.version!==old.version)fail('订单已变化，请刷新',409);
    if(old && old.status!=='待发货' && !(old.status==='待审核' && !d.needOrderApprove('sales')))fail('只有待发货订单可保存并发货',409);
    const saved=d.saveOrder(ctx,'sales',id||null,true), full=get('sales',saved.id);
    const ship=d.orderAction({...ctx,body:{...(b.fulfillment||{}),shipKey:b.idempotencyKey}},'sales',full.id,'ship',true);
    audit(ctx,'保存并发货',full.no);return ship;
  }),{perm:'sales'});
  function salesRecord(ctx,id){const o=get('sales',id)||fail('订单不存在',404);if(!d.businessVisible(ctx,o)||!d.customerVisible(ctx,o))fail('无权查看订单',403);return o;}
  function contractPreview(ctx,id){
    const o=salesRecord(ctx,id);if(o.status==='已作废')fail('作废订单不能生成合同');
    const customer=get('customers',o.customerId)||fail('客户不存在'),tpl=ctx.body.tplId?get('contractTpls',ctx.body.tplId)||fail('模板不存在'):null;
    if(tpl && !['销售合同','通用合同'].includes(tpl.kind))fail('请选择销售或通用模板');
    const currency=o.currency||'CNY',label=currency==='CNY'?'元':currency;
    const settingsObj=getMeta('settings',{});
    const snapshot={currency,company:settingsObj.company||'',companyProfile:{company:settingsObj.company||'',invoiceTitle:settingsObj.invoiceTitle||'',taxId:contractRich.resolveContractTaxNo(settingsObj),regAddress:settingsObj.regAddress||settingsObj.address||'',regPhone:settingsObj.regPhone||settingsObj.phone||'',legalRep:settingsObj.legalRep||'',contact:settingsObj.contact||'',email:settingsObj.email||'',bankName:settingsObj.bankName||'',bankAccount:settingsObj.bankAccount||''},customer:{id:customer.id,name:customer.name,contact:customer.contact||'',phone:customer.phone||'',address:customer.address||'',regAddress:customer.regAddress||'',regPhone:customer.regPhone||'',invoiceTitle:customer.invoiceTitle||'',taxId:contractRich.resolveContractTaxNo(customer),bankName:customer.bankName||'',bankAccount:customer.bankAccount||''},orderId:o.id,orderNo:o.no,orderVersion:o.version||0,date:o.date,address:o.address||customer.address||'',deliveryTerm:String(o.deliveryTerm||'').trim(),paymentDays:Number(o.paymentDays||0),dueDate:o.dueDate||'',discount:o.discount||0,shippingFee:o.shippingFee||0,amount:d.orderTotal(o),taxSummary:o.taxSummary||null,
      items:o.items.map(i=>{const p=maskCustom(ctx,get('products',i.productId)||{});return {lineId:i.lineId,productId:i.productId,docNo:o.no,sku:p.sku||'',name:p.name||'',spec:p.spec||'',category:p.category||'',brand:p.brand||'',color:p.color||'',barcode:p.barcode||'',note:i.note||i.remark||'',unit:i.unit||p.unit||'',qty:i.uqty||i.qty,price:i.uprice??i.price,lineDiscount:i.lineDiscount||0,tax:i.tax||null,customValues:p.customValues,customFieldLabels:Object.fromEntries(fields().filter(f=>allowed(ctx,f.readPerm)).map(f=>[f.id,f.name]))};})};
    const itemsTableConfig = tpl?.layout?.itemsTable || null;
    const itemsTable = contractRich.renderContractItemsTableMarkdown(snapshot.items, { label, itemsTableConfig });
    const deliveryTerm = contractRich.resolveContractDeliveryTerm([{ no: o.no, deliveryTerm: o.deliveryTerm || '' }]);
    const matSignBlock = tpl?.layout?.signBlock?.enabled ? contractRich.materializeContractSignBlock(tpl.layout.signBlock, { kind: '销售合同', partyType: 'customer', company: settingsObj, party: customer }) : undefined;
    const previewLayout = tpl?.layout ? { ...tpl.layout, ...(matSignBlock ? { signBlock: matSignBlock } : {}) } : (matSignBlock ? { signBlock: matSignBlock } : undefined);
    if (previewLayout && !matSignBlock) delete previewLayout.signBlock;
    const itemsText = snapshot.items.map(i=>[i.name,i.spec,i.qty+' '+i.unit,i.price+' '+label,i.tax?.rateBps!=null?'税率 '+i.tax.rateBps/100+'%':'税务口径未明确'].filter(Boolean).join(' | ')).join('\n');
    const vars = contractRich.buildContractVariables({
      kind: '销售合同',
      partyType: 'customer',
      company: settingsObj,
      party: customer,
      partyName: customer.name,
      orders: [o],
      orderAddress: snapshot.address || customer.address || '',
      currency,
      amount: snapshot.amount,
      deposit: Number(o.deposit || 0),
      discount: Number(snapshot.discount || 0),
      shippingFee: snapshot.shippingFee,
      netAmount: o.taxSummary?.netCents == null ? null : o.taxSummary.netCents / 100,
      taxAmount: o.taxSummary?.taxCents == null ? null : o.taxSummary.taxCents / 100,
      remark: o.remark || o.note || '',
      deliveryTerm,
      date: ctx.body.date || d.today(),
      no: '{{合同编号}}',
      orderNo: o.no,
      itemsText,
      itemsTable,
    });
    if(tpl&&tpl.bodyFormat==='richtext'&&tpl.bodyHtml){
      const itemsTableHtml=contractRich.renderContractItemsTableHtml(snapshot.items,{label,itemsTableConfig});
      let sub;
      try{
        sub=contractRich.substituteContractHtml(tpl.bodyHtml,vars,{itemsTableHtml,items:snapshot.items,expectedItemCount:snapshot.items.length,strict:true});
      }catch(e){fail(e.message,400);}
      const content=sub.text;
      return {title:o.no+' 销售合同',sourceVersion:o.version||0,templateVersion:tpl.version||0,tplId:tpl.id,snapshot,content,contentFormat:'richtext',contentHtml:sub.html,draftSourceHtml:String(tpl.bodyHtml||''),richWarnings:sub.warnings,...(previewLayout?{layout:previewLayout}:{})};
    }
    const defaultTpl='销售合同\n甲方：{{company}}\n乙方：{{party}}\n联系电话：{{partyPhone}}\n收货地址：{{partyAddress}}\n合同编号：{{no}}\n签订日期：{{date}}\n关联订单：{{orderNo}}\n\n商品明细：\n{{itemsTable}}\n\n整单优惠：{{discount}} 元\n运费：{{shippingFee}} 元\n已收定金：{{deposit}} 元\n合同总额：{{amount}} 元\n未税金额：{{netAmount}}\n税额：{{taxAmount}}\n\n交付及其他条款：双方确认后填写。';
    const rawPlainTpl=tpl?.body?String(tpl.body):defaultTpl.replaceAll(' 元',' '+label);
    const subPlain=contractRich.substituteContractPlainText(rawPlainTpl,vars);
    const content=subPlain.content;
    if(content.length>20000)fail('合同正文超过两万字，请精简模板或拆分订单');
    const plainLayout=previewLayout?{...previewLayout}:undefined;
    if(plainLayout&&plainLayout.itemsTable)plainLayout.itemsTableIndices=subPlain.itemsTableIndices;
    return {title:o.no+' 销售合同',sourceVersion:o.version||0,templateVersion:tpl?.version||0,tplId:tpl?.id||'',snapshot,content,contentFormat:'text',draftSource:rawPlainTpl,...(plainLayout?{layout:plainLayout}:{})};
  }
  route('POST','/api/orders/sales/:id/contract-preview',ctx=>contractPreview(ctx,ctx.params.id),{perm:'sales'});
  route('POST','/api/orders/sales/:id/contracts',ctx=>request(ctx,'order-contract:'+ctx.params.id,()=>{
    const o=salesRecord(ctx,ctx.params.id);if(o.status==='已作废')fail('作废订单不能生成合同');if(ctx.body.version!==(o.version||0))fail('订单已变化，请重新预览',409);
    const existing=list('contracts').filter(c=>c.orderKind==='sales'&&c.orderId===o.id&&c.status!=='已终止'&&c.sourceSnapshot);
    if(existing.length&&!ctx.body.newRevision){const c=existing[0];if(!d.contractAccess(c,ctx))fail('无权查看已有合同',403);return maskContract(ctx,{...c,existing:true});}
    const preview=contractPreview(ctx,o.id), content=ctx.body.content??preview.content;
    const contentFormat=ctx.body.contentFormat||(preview.contentFormat==='richtext'?'richtext':'text');
    const contentHtml=contentFormat==='richtext'?(ctx.body.contentHtml??preview.contentHtml):undefined;
    const isCustomPlain=contentFormat!=='richtext'&&ctx.body.content!==undefined&&ctx.body.content!==preview.content;
    const isCustomRich=contentFormat==='richtext'&&ctx.body.contentHtml!==undefined&&ctx.body.contentHtml!==preview.contentHtml;
    let saveLayout=preview.layout?{...preview.layout}:undefined;
    if(saveLayout&&isCustomPlain){
      if(Array.isArray(ctx.body.layout?.itemsTableIndices))saveLayout.itemsTableIndices=ctx.body.layout.itemsTableIndices;
      else delete saveLayout.itemsTableIndices;
    }
    const c=d.saveContract({...ctx,body:{title:str(ctx.body.title,100)||preview.title,kind:'销售合同',partyType:'customer',partyId:o.customerId,partyName:preview.snapshot.customer.name,orderKind:'sales',orderId:o.id,amount:preview.snapshot.amount,currency:preview.snapshot.currency,date:ctx.body.date||d.today(),status:'草稿',tplId:preview.tplId,content,contentFormat,...(contentHtml!==undefined?{contentHtml}:{}),...(!isCustomPlain&&preview.draftSource?{draftSource:preview.draftSource}:{}),...(!isCustomRich&&preview.draftSourceHtml?{draftSourceHtml:preview.draftSourceHtml}:{}),...(saveLayout?{layout:saveLayout}:{})}},null,true);
    Object.assign(c,{currency:preview.snapshot.currency,sourceVersion:preview.sourceVersion,templateVersion:preview.templateVersion,sourceSnapshot:preview.snapshot,contentHash:c.contentFormat==='richtext'?hash(c.content+'\n<!--html-->\n'+(c.contentHtml||'')):hash(c.content),richWarnings:preview.richWarnings||[],generationKey:ctx.body.idempotencyKey,revision:existing.length+1,previousContractId:existing[0]?.id||'',...(o.projectId?{projectId:o.projectId}:{})});
    put('contracts',c);return c;
  }),{perm:'sales'});
  route('POST','/api/contracts/:id/refresh-from-order',ctx=>request(ctx,'contract-refresh:'+ctx.params.id,()=>{
    const c=get('contracts',ctx.params.id)||fail('合同不存在',404);if(!d.contractAccess(c,ctx))fail('无权刷新合同',403);checkVersion(c,ctx.body);if(c.status!=='草稿'||!c.sourceSnapshot)fail('只能刷新订单生成的合同草稿');
    const p=contractPreview({...ctx,body:{tplId:c.tplId}},c.orderId);
    c.content=p.content.replaceAll('{{合同编号}}',c.no);
    if(p.contentFormat==='richtext'){
      c.contentFormat='richtext';
      c.contentHtml=contractRich.replaceContractNoInHtml(p.contentHtml,c.no);
      c.richWarnings=p.richWarnings||[];
      c.draftSourceHtml=p.draftSourceHtml||'';
      delete c.draftSource;
    }else if(c.contentFormat==='richtext'){
      c.contentFormat='text';
      c.contentHtml='';
      c.draftSource=p.draftSource||'';
      delete c.draftSourceHtml;
    }else{
      c.draftSource=p.draftSource||'';
      delete c.draftSourceHtml;
    }
    if(p.layout)c.layout=p.layout;
    c.amount=p.snapshot.amount;c.currency=p.snapshot.currency;c.sourceSnapshot=p.snapshot;c.sourceVersion=p.sourceVersion;c.templateVersion=p.templateVersion;
    c.contentHash=c.contentFormat==='richtext'?hash(c.content+'\n<!--html-->\n'+(c.contentHtml||'')):hash(c.content);
    put('contracts',c);audit(ctx,'刷新合同草稿',c.no);return c;
  }),{perm:'sales'});
  function maskContract(ctx,c){if(!c.sourceSnapshot)return c;return {...c,sourceSnapshot:{...c.sourceSnapshot,items:c.sourceSnapshot.items.map(i=>({...i,customValues:Object.fromEntries(Object.entries(i.customValues||{}).filter(([id])=>{const f=fields().find(f=>f.id===id);return f&&allowed(ctx,f.readPerm);})),customFieldLabels:Object.fromEntries(Object.entries(i.customFieldLabels||{}).filter(([id])=>{const f=fields().find(f=>f.id===id);return f&&allowed(ctx,f.readPerm);}))}))}};}
  const accounting = require('./accounting').createAccounting({...d,request,checkVersion,hash});
  return { accounting, maskContract, cleanCustom, maskCustom, fields, hash, reasons, returnReasons, priceOrder:(...a)=>{try{return priceOrder(...a);}catch(e){if(e.status)throw e;fail(e.message);}}, taxPortion, money, request, checkVersion, saveRequest };
};
