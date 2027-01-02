'use strict';

// A statement is a versioned comparison. It never creates a payable or a stock move.
const fields=['batch','tracking','box','pieces','kg','cbm','volumeCharge','weightCharge','charge','amount','currency','price','average','provided','minimum','collected'];
const decimal=(v,scale=9)=>v==null||v===''?null:
  new RegExp('^\\d{1,10}(?:\\.\\d{1,'+scale+'})?$').test(v)?Number(v):NaN;
const round=n=>Number(n.toFixed(9));
function sum(rows,key){
  return rows.length && rows.every(r=>r[key]!=null)?round(rows.reduce((n,r)=>n+r[key],0)):null;
}
function actuals(c,parcels){
  return parcels.map(p=>{
    const verify=c.verifiedMap?.[p.id],last=p.routeSteps?.at(-1);
    const received=verify&&!verify.invalidated&&(verify.verified||verify.shortage)?verify.verifiedPieces:
      last?.status==='confirmed'&&last.piecesExplicit?last.pieces:null;
    const boxes=(p.boxes||[]).map(b=>({id:b.id,seq:b.seq,original:b.original,checks:b.checks,
      ...(b.checks.at(-1)||b.original),pcs:1,parcelId:p.id,
      received:verify?.receivedBoxIds&&!verify.invalidated?Number(verify.receivedBoxIds.includes(b.id)):null}));
    return {id:p.id,tracking:p.trackingNo||p.waybillNo||p.id,waybill:p.waybillNo,po:p.purchaseOrderNo,
      supplier:p.supplierName,goods:p.itemSummary,status:p.status,pcs:p.totalPieces,received,
      signed:last?.status==='confirmed'?last.receivedAt:'',boxes,kg:sum(boxes,'kg'),cbm:sum(boxes,'cbm')};
  });
}
// Charge once per contract unit. Monetary rounding uses integer nano-units x micro-price.
function charge(groups,rule){
  const {basis,minimum,precision,rounding}=rule;
  if(!groups.length||groups.some(g=>g[basis]==null))return {quantity:null};
  let units=0n;
  const divisor=10n**BigInt(9-precision);
  for(const g of groups){
    const value=basis==='cbm'?Math.max(minimum,g.cbm):g[basis];
    const n=BigInt(Math.round(value*1e9));
    units+=((n+(rounding==='up'?divisor-1n:divisor/2n))/divisor)*divisor;
  }
  return {quantity:Number(units)/1e9};
}
function compare(c,parcels,input,fail){
  const {headers,rows,map,rule:r,overrides={}}=input;
  const bad=()=>fail('请核对账单格式和计费规则',400);
  if(!Array.isArray(headers)||!headers.length||headers.length>80||!Array.isArray(rows)||!rows.length||rows.length>1000||
     !Array.isArray(input.numbers)||input.numbers.length!==rows.length||input.numbers.some(n=>!Number.isInteger(n)||n<2||n>1050)||
     !map||!r||!overrides||![headers,...rows].every(a=>Array.isArray(a)&&a.length<=headers.length&&a.every(v=>typeof v==='string'&&v.length<=500))||
     JSON.stringify(input).length>1500000||!Object.keys(map).every(k=>fields.includes(k)&&Number.isInteger(map[k])&&map[k]>=0&&map[k]<headers.length)||
     !['kg','cbm','pcs'].includes(r.basis)||!['box','parcel','batch'].includes(r.level)||!['up','nearest'].includes(r.rounding)||
     !Number.isInteger(r.precision)||r.precision<0||r.precision>9||!/^[A-Z]{3}$/.test(r.currency)||!r.carrierId||
     ![r.mode,r.carrierId,input.sheet,input.reference].every(v=>typeof v==='string'&&v.length<=100)||!input.reference.trim())bad();
  if(new Set(Object.values(map)).size!==Object.keys(map).length)bad();
  const rule={...r};
  for(const key of ['minimum','price','kgTol','cbmTol','amountTol']){
    rule[key]=decimal(r[key],key==='price'?6:9);
    if(!Number.isFinite(rule[key])||rule[key]>1e6&&key!=='price')bad();
  }
  const members=actuals(c,parcels);
  if(!members.length||!Number.isFinite(rule.price)||rule.price>99999999)bad();
  const boxes=members.flatMap(p=>p.boxes);
  const batch={id:c.id,pcs:sum(members,'pcs'),kg:sum(members,'kg'),cbm:sum(members,'cbm'),received:sum(members,'received')};
  // Round cumulative amounts in shipment order. Detail cents then add to the batch exactly.
  let cumulative=0n,previous=0n;
  const groups=rule.level==='batch'?[batch]:rule.level==='parcel'?members:boxes.length===batch.pcs?boxes:[];
  for(const unit of groups){
    const {quantity}=charge([unit],rule);
    if(quantity>1000000)bad();
    unit.quantity=quantity;
    if(quantity==null){unit.expected=null;continue;}
    cumulative+=BigInt(Math.round(quantity*1e9))*BigInt(Math.round(rule.price*1e6));
    const cents=(cumulative+5000000000000n)/10000000000000n;
    unit.expected=Number(cents-previous)/100;
    previous=cents;
  }
  if(rule.level==='box')for(const p of members){
    p.quantity=sum(p.boxes,'quantity');
    p.expected=sum(p.boxes,'expected');
  }
  const total={quantity:sum(groups,'quantity'),expected:sum(groups,'expected')};
  if(total.expected>9999999999.99)bad();
  const index=new Map();
  function add(key,item){
    if(!key)return;
    if(!index.has(key))index.set(key,new Set());
    index.get(key).add(item);
  }
  for(const p of members){
    for(const key of [p.id,p.tracking,p.waybill])add(key,p);
    for(const b of p.boxes)add(b.id,b);
  }
  const usage=new Map();
  let expanded=0;
  const lines=rows.map((raw,i)=>{
    const read=k=>String(raw[map[k]]??'').trim();
    const billed={};
    for(const key of fields.slice(3))if(key!=='currency')billed[key]=decimal(read(key));
    const reason=String(input.excluded?.[i]??'').trim();
    if(reason.length>200)bad();
    if(reason)return {i,targets:[],billed:{},delta:{},excluded:reason,issues:['排除原因 '+reason]};
    const unitCharge=rule.basis==='cbm'?billed.volumeCharge:rule.basis==='kg'?billed.weightCharge:null;
    if(billed.charge==null)billed.charge=unitCharge;
    const issues=[];
    const manual=String(overrides[i]??'').trim();
    if(manual.length>4000)bad();
    const tracking=read('tracking'),batchNo=read('batch'),boxNo=read('box');
    const batchMatch=[c.id,c.code,c.masterTrackingNo].filter(Boolean).includes(batchNo);
    const targets=[];
    const unique=key=>index.get(key)?.size===1?[...index.get(key)][0]:null;
    const tokens=(manual||boxNo||tracking).split(/[;；|]/).map(k=>k.trim());
    if(tokens.length>1000)bad();
    if(!manual&&batchNo&&!batchMatch)issues.push('批次不符');
    for(const key of tokens){
      const parent=tracking?unique(tracking):null;
      let item=unique(key);
      if(manual&&key===c.id)item=batch;
      if(!manual&&boxNo){
        if(parent?.boxes&&/^\d+$/.test(key)&&!item)item=parent.boxes.find(b=>b.seq===Number(key));
        if(!item?.parcelId||(tracking&&item.parcelId!==parent?.id))item=null;
      }else if(!manual&&tracking&&!item?.boxes)item=null;
      if(!manual&&!tracking&&!boxNo&&batchMatch)item=batch;
      if(!item){issues.push('待匹配');break;}
      targets.push(item);
    }
    if(new Set(targets).size!==targets.length||targets.includes(batch)&&targets.length!==1){targets.length=0;issues.push('重复匹配');}
    const atoms=targets.flatMap(t=>t===batch?members:[t]).flatMap(t=>t.boxes?.length?t.boxes:[t]);
    expanded+=atoms.length;
    if(expanded>100000)bad();
    const ids=atoms.map(t=>t.id);
    if((issues.length||!ids.length||new Set(ids).size!==ids.length)&&!issues.includes('待匹配'))issues.push('待匹配');
    if(!issues.length)for(const id of ids)usage.set(id,(usage.get(id)||0)+1);
    const pcs=sum(atoms,'pcs'),kg=sum(atoms,'kg'),cbm=sum(atoms,'cbm');
    const covered=new Set(ids);
    const whole=members.filter(p=>targets.includes(batch)||targets.includes(p)||p.boxes.length&&p.boxes.every(b=>covered.has(b.id)));
    const received=sum(whole,'pcs')===pcs?sum(whole,'received'):sum(atoms,'received');
    const groups=rule.level==='box'?(atoms.every(t=>t.parcelId)?atoms:[]):
      rule.level==='parcel'?(sum(whole,'pcs')===pcs?whole:[]):pcs===batch.pcs?[batch]:[];
    const calc={quantity:sum(groups,'quantity'),expected:sum(groups,'expected')};
    if(calc.expected==null)issues.push('待核');
    if(Object.values(billed).some(Number.isNaN)||read('currency')&&read('currency').toUpperCase()!==rule.currency)issues.push('金额或币种待核');
    for(const k of Object.keys(billed))if(Number.isNaN(billed[k]))billed[k]=null;
    if(manual)issues.push('人工匹配');
    if(billed.price!=null&&billed.price!==rule.price)issues.push('单价差异');
    if(billed.minimum!=null&&rule.basis==='cbm'&&billed.minimum!==rule.minimum)issues.push('最低计费体积');
    if(billed.provided!=null&&cbm!=null&&Math.abs(round(billed.provided-cbm))>rule.cbmTol)issues.push('客户提供体积');
    return {i,targets:targets.map(t=>t.id),ids,billed,pcs,kg,cbm,received,...calc,issues};
  });
  for(const line of lines){
    if(line.excluded)continue;
    const {ids,billed,issues}=line;
    if(ids.some(id=>usage.get(id)>1))issues.push('重复匹配');
    line.blocked=issues.some(s=>['待匹配','批次不符','重复匹配','金额或币种待核'].includes(s));
    if(line.blocked){
      for(const k of ['pcs','kg','cbm','received','expected','quantity'])line[k]=null;
    }
    if(line.received==null)issues.push('实收待核');
    else if(line.received!==line.pcs)issues.push('实收件数差异');
    line.delta={};
    for(const [key,ours,tol,label] of [['kg',line.kg,rule.kgTol,'重量'],['cbm',line.cbm,rule.cbmTol,'体积'],['pieces',line.pcs,0,'件数'],
      ['charge',line.quantity,rule.basis==='cbm'?rule.cbmTol:rule.basis==='kg'?rule.kgTol:0,'计费量'],['amount',line.expected,rule.amountTol,'金额']]){
      const diff=ours==null||billed[key]==null?null:round(billed[key]-ours);
      line.delta[key]=diff;
      if(diff===null||Math.abs(diff)>tol)issues.push(label+(diff===null?'待核':'差异'));
    }
    delete line.ids;
  }
  const uncovered=members.flatMap(p=>p.boxes.length?p.boxes:[p]).filter(t=>!usage.has(t.id)).map(t=>t.id);

  const billed=lines.some(l=>l.blocked)?null:sum(lines.filter(l=>!l.excluded).map(l=>l.billed),'amount');
  return {members,batch,lines,uncovered,rule,...total,billed,
    difference:billed==null||total.expected==null?null:round(billed-total.expected),
    blocked:!!uncovered.length||lines.some(l=>l.blocked)};
}
module.exports={compare};
