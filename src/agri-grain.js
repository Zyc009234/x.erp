'use strict';
// Shared business additions use the host transaction, permissions and inventory pipeline.
const money=require('./tax-money');
const contractRich=require('./contract-richtext');
const permissions=[['field.view','查看地块地图'],['field.edit','维护地块地图'],['farm.view','查看农事记录'],['farm.edit','登记农事记录'],['farm.approve','独立确认农事记录'],['grain.view','查看粮食过磅'],['grain.create','登记粮食过磅'],['grain.pay','粮食结算收付款'],['grain.void','作废粮食过磅'],['grain.delete','永久删除作废粮食单'],['grain.approve','独立确认粮食库存'],['grain.contract','粮食购销合同']];
exports.documentLimits=col=>({maxFiles:6,maxFileBytes:(col==='contracts'?20:2)*1024*1024,maxBatchBytes:(col==='contracts'?30:12)*1024*1024});
exports.permissions=permissions;
exports.expandLegacy=ps=>{ps=Array.isArray(ps)?ps:[];let out=ps.includes('agri')&&!ps.some(k=>/^(field|farm|grain)\./.test(k))?[...ps,...permissions.filter(([k])=>!k.endsWith('.approve')&&k!=='grain.delete').map(([k])=>k)]:[...ps];for(const [child,parent]of [['field.edit','field.view'],['farm.edit','farm.view'],['farm.edit','field.view'],['farm.approve','farm.view'],['grain.create','grain.view'],['grain.pay','grain.view'],['grain.void','grain.view'],['grain.delete','grain.view'],['grain.approve','grain.view']])if(out.includes(child)&&!out.includes(parent))out.push(parent);return out;};
exports.approvalEnabled=(settings,kind)=>settings.agriApproval?.[kind]!==false;
exports.grainTerms=function(b,rawNet,p,fail){
 if(!b.grainType)return null;if(!['dry','wet'].includes(b.grainType))fail('请选择干粮或湿粮');
 const n=(v,label)=>{const x=Number(v);if(!Number.isFinite(x)||x<0)fail(label+'不正确');return x;},r3=x=>Math.round(x*1000)/1000,r4=x=>Math.round(x*10000)/10000;
 const kg={kg:1,'公斤':1,'千克':1,'斤':.5,'吨':1000},weightUnit=b.weightUnit||b.unit||p.unit;if(!kg[weightUnit]||!kg[p.unit])fail('干湿粮须采用公斤、千克、斤或吨单位');
 const moisture=n(b.moisture??0,'实测水分'),standard=n(b.stdMoisture??14,'标准水分'),impurity=n(b.impurity??0,'杂质');if(moisture>=100||standard>=100||impurity>=100)fail('水分与杂质必须小于 100%');
 const settlementWeight=r3(rawNet*(1-impurity/100)-n(b.extraDeduct??0,'扣重')+(b.dir==='out'?Number(b.deviation||0):0));if(!Number.isFinite(settlementWeight)||settlementWeight<=0)fail('结算净重必须大于零');
 const deductionPerJin=n(b.wetDeductionPerJin??.02,'每斤每水分点扣价'),dryPrice=n(b.unitPrice,'干粮基准价'),calculated=r4(dryPrice-Math.max(0,moisture-standard)*deductionPerJin*kg[weightUnit]/.5);
 const manual=b.wetUnitPrice!=null&&b.wetUnitPrice!==''?n(b.wetUnitPrice,'湿粮结算价'):null,settlementPrice=b.grainType==='wet'?(manual??calculated):dryPrice;if(settlementPrice<0)fail('湿粮扣价后为负，请核对基准价或手工折算价');
 const stockWeight=b.grainType==='wet'?r3(settlementWeight*(100-moisture)/(100-standard)):settlementWeight;if(stockWeight<=0)fail('折干库存数量必须大于零');
 return {grainType:b.grainType,wetDeductionPerJin:deductionPerJin,wetUnitPrice:manual,settlementWeight,settlementPrice,stockWeight,dryPrice,conversionFormula:b.grainType==='wet'?'结算净重 × (100－实测水分) ÷ (100－标准水分)':'干粮结算净重直接入库'};
};
exports.create=function(d){
 const {route,get,list,put,del,tx,fail,uid,str,today,audit,gap}=d;
 const has=(ctx,p)=>ctx.perms.has(p),version=(o,b)=>{if(b.version!==(o.version||0))fail('单据已变化，请刷新',409);},stamp=ctx=>({by:ctx.user.id,name:ctx.user.name,at:new Date().toISOString()});
 const spec={products:['prod.view','prod.edit'],customers:['parties','parties'],suppliers:['parties','parties'],employees:['hr','hr'],sales:['sales','sales'],purchases:['purchase','purchase'],salesReturns:['sales','sales'],purchaseReturns:['purchase','purchase'],quotations:['sales','sales'],stockDocs:['inv.view','inv.in'],transferDocs:['inv.view','inv.transfer'],checkDocs:['inv.check','inv.check'],productionOrders:['production.view','production.create'],purchaseRequests:['purchase.request','purchase.request'],finance:['finance','finance'],partyPayments:['finance','finance'],acctTransfers:['finance','finance'],accounts:['finance','finance'],invoices:['finance','finance'],expenses:['expense','expense'],advances:['expense','expense'],payrolls:['hr','hr'],attendance:['hr','hr'],leaves:['hr','hr'],grainDocs:['grain.view','grain.create'],grainReturns:['grain.view','grain.create'],fieldPlots:['field.view','field.edit'],farmLogs:['farm.view','farm.edit'],engJobs:['sales','sales'],repairOrders:['sales','sales'],shipments:['ship.view','ship.edit'],shipBills:['ship.view','ship.bill'],deliveries:['ship.view','ship.edit'],projects:['project.document','project.upload'],contracts:['sales','sales'],glVouchers:['gl.view','gl.edit']};
 function record(ctx,col,id,write=false){
  if(!spec[col])fail('该模块不支持单据附件',400);const o=get(col,id)||fail('单据不存在',404);
  if(col==='contracts'){if(!d.canSeeContract(o,ctx)||write&&!d.canEditContract(ctx,o))fail('无权操作合同',403);return o;}
  if(col==='finance'){d.financeAccess(ctx,o,write);if(write&&!has(ctx,'finance')&&!['sales','purchase','grain.pay'].some(p=>has(ctx,p)))fail('没有上传付款凭证权限',403);return o;}
  const visible=d.visibleData(ctx)[col]||[];if(!visible.some(x=>x.id===id))fail('无权查看该单据',403);
  if(col==='leaves'&&o.creatorId===ctx.user.id)return o;
  const p=spec[col][write?1:0];const alternatives={stockDocs:[o.dir==='out'?'inv.out':'inv.in'],checkDocs:['inv.view','inv.checkpost'],purchaseRequests:['purchase'],glVouchers:['finance'],expenses:['finance','exp.approve'],advances:['finance','exp.approve'],engJobs:['finance','inv.out'],repairOrders:write?['finance','inv.out']:['finance','inv.out','repair.intake'],deliveries:['sales'],customers:['sales'],suppliers:['purchase']};
  if(!has(ctx,p)&&!(alternatives[col]||[]).some(k=>has(ctx,k)))fail('无权操作该模块',403);
  if(write&&o.creatorId&&o.creatorId!==ctx.user.id&&ctx.user.role!=='admin'&&!has(ctx,'inv.others')&&!has(ctx,'finance')&&!['hr','field.edit','farm.approve','grain.approve','project.upload'].includes(p))fail('只能为本人或获授权单据上传附件',403);
  if(write&&['expenses','advances'].includes(col)&&['已作废','已付款','已还清'].includes(o.status)&&!has(ctx,'finance'))fail('该状态附件仅由财务维护',409);
  return o;
 }
 // Recheck current visibility before an idempotent replay as well as before a new write.
 function request(ctx,scope,work){
  if(scope.startsWith('document-files:'))record(ctx,ctx.params.col,ctx.params.id,true);
  if(scope==='price-rule'&&(!has(ctx,'inv.cost')||!has(ctx,'prod.edit')))fail('维护成本定价需要商品编辑和成本权限',403);
  if(['kit-save','kit-edit:'].some(p=>scope===p||scope.startsWith(p))&&!has(ctx,'prod.edit'))fail('维护套餐需要商品编辑权限',403);
  if(scope==='contract-documents'){const rows=sources(ctx,ctx.body.links),f=rows[0],kind=ctx.body.kind||(f.kind==='grain'?'粮食购销合同':f.partyType==='customer'?'销售合同':'采购合同');if(!d.canSeeContract({kind,partyType:f.partyType,partyId:f.partyId,creatorId:ctx.user.id},ctx))fail('无权创建该类型合同',403);}
  if(scope.startsWith('contract-links:')||scope.startsWith('contract-confirmation:')){const c=contractAccess(ctx,ctx.params.id);sources(ctx,ctx.body.links||c.sourceLinks||[]);}
  if(scope==='contract-layout'&&(!d.canEditTemplates(ctx)||!d.canSeeContract({kind:ctx.body.kind||'通用合同',creatorId:ctx.user.id},ctx)))fail('无权维护该类型模板',403);
  const out=gap.request(ctx,scope,work);return scope.startsWith('kit-dispatch:')?d.maskStockDoc(ctx,out):scope.startsWith('grain-approval:')?d.maskGrainDoc(ctx,out):out;
 }
 route('GET','/api/document-files/:col/:id',ctx=>{record(ctx,ctx.params.col,ctx.params.id);let canWrite=true;try{record(ctx,ctx.params.col,ctx.params.id,true);}catch{canWrite=false;}return {canWrite,...exports.documentLimits(ctx.params.col),files:list('documentFiles').filter(f=>f.col===ctx.params.col&&f.recordId===ctx.params.id)};});
 route('POST','/api/document-files/:col/:id',ctx=>request(ctx,'document-files:'+ctx.params.col+':'+ctx.params.id,()=>{
  const {col,id}=ctx.params;record(ctx,col,id,true);const quote=col==='suppliers'&&ctx.body.quote?{title:str(ctx.body.quote.title,120),date:str(ctx.body.quote.date,10),note:str(ctx.body.quote.note,300)}:null;
  if(quote&&(!quote.title||!/^\d{4}-\d{2}-\d{2}$/.test(quote.date)))fail('请填写完整信息');
  const files=ctx.body.files;if(!Array.isArray(files)||!files.length||files.length>6)fail('每次选择 1～6 个附件');if(!quote&&list('documentFiles').filter(f=>!f.quote&&f.col===col&&f.recordId===id).length+files.length>6)fail('每张单据最多 6 个附件');
  const limits=exports.documentLimits(col);let batchBytes=0;
  const out=files.map(f=>{const {buf,mime,name}=d.parseUpload(f,limits.maxFileBytes,!!quote);batchBytes+=buf.length;if(batchBytes>limits.maxBatchBytes)fail('单次附件合计不能超过 '+limits.maxBatchBytes/1024/1024+'MB，请分批上传');const id=uid(),st=stamp(ctx),o={id,col,...(quote?{quote}:{}),recordId:ctx.params.id,by:st.by,uploaderName:st.name,at:st.at,name,mime,size:buf.length};d.db.prepare('INSERT INTO images (id,mime,data) VALUES (?,?,?)').run('doc_'+id,mime,buf);put('documentFiles',o);return o;});audit(ctx,'上传单据附件',col+' '+ctx.params.id+' '+out.length+' 个');return out;
 }));
 route('GET','/api/document-files/:col/:id/:file',ctx=>{record(ctx,ctx.params.col,ctx.params.id);const f=get('documentFiles',ctx.params.file)||fail('附件不存在',404);if(f.col!==ctx.params.col||f.recordId!==ctx.params.id)fail('附件不属于单据',404);const row=d.db.prepare('SELECT mime,data FROM images WHERE id=?').get('doc_'+f.id)||fail('附件丢失',404);const dispName=encodeURIComponent(String(f.name||'attachment').replace(/[\r\n]+/g,' '));return {[d.RAW]:{type:row.mime,body:Buffer.from(row.data),headers:{'X-Content-Type-Options':'nosniff','Content-Disposition':`inline; filename*=UTF-8''${dispName}`}}};});
 route('PUT','/api/document-files/:col/:id/:file',ctx=>tx(()=>{
  record(ctx,ctx.params.col,ctx.params.id,true);
  const f=get('documentFiles',ctx.params.file)||fail('附件不存在',404);
  if(f.col!==ctx.params.col||f.recordId!==ctx.params.id)fail('附件不属于单据',404);
  let nextName=str(ctx.body?.name,120).replace(/[\\/:*?"<>|\r\n]+/g,' ').trim();
  if(!nextName)fail('请输入新的附件名称');
  const mimeExt=({'image/png':'.png','image/jpeg':'.jpg','image/webp':'.webp','application/pdf':'.pdf'})[f.mime]||'';
  const origExt=(String(f.name||'').match(/(\.[a-z0-9]{1,8})$/i)||[])[1]||mimeExt;
  if(origExt){
    const ext=nextName.match(/\.[a-z0-9]{1,8}$/i)?.[0];
    if(ext&&ext.toLowerCase()!==origExt.toLowerCase())fail('只能修改文件名，请保留原扩展名 '+origExt);
    if(!ext)nextName=nextName.slice(0,120-origExt.length)+origExt;
  }
  const oldName=f.name;
  f.name=nextName;
  put('documentFiles',f);
  audit(ctx,'重命名单据附件',oldName+' → '+f.name);
  return f;
 }));
 route('DELETE','/api/document-files/:col/:id/:file',ctx=>tx(()=>{record(ctx,ctx.params.col,ctx.params.id,true);const f=get('documentFiles',ctx.params.file)||fail('附件不存在',404);if(f.col!==ctx.params.col||f.recordId!==ctx.params.id)fail('附件不属于单据',404);del('documentFiles',f.id);d.db.prepare('DELETE FROM images WHERE id=?').run('doc_'+f.id);audit(ctx,'删除单据附件',f.name);return {ok:true};}));
 route('GET','/api/agri-approval',()=>({farm:exports.approvalEnabled(d.settings(),'farm'),grain:exports.approvalEnabled(d.settings(),'grain')}),{perm:ctx=>['field.view','farm.view','grain.view'].find(p=>has(ctx,p))||'agri'});
 route('PUT','/api/agri-approval',ctx=>tx(()=>{const b=ctx.body;if(typeof b.farm!=='boolean'||typeof b.grain!=='boolean')fail('审批开关须为布尔值');const s=d.settings();s.agriApproval={farm:b.farm,grain:b.grain};d.setMeta('settings',s);audit(ctx,'设置农业粮食审批',JSON.stringify(s.agriApproval));return s.agriApproval;}),{admin:true});
 for(const kind of ['grain','farm'])route('POST','/api/'+(kind==='grain'?'graindocs':'farm-logs')+'/:id/approval',ctx=>request(ctx,kind+'-approval:'+ctx.params.id,()=>{
  const col=kind==='grain'?'grainDocs':'farmLogs',o=get(col,ctx.params.id)||fail('记录不存在',404);version(o,ctx.body);if(['已作废','已驳回'].includes(o.status)||o.approval?.state!=='pending')fail('该记录不在待确认状态',409);if(o.creatorId===ctx.user.id)fail('须由其他审批人员独立确认',403);
  const action=ctx.body.action;if(!['approve','reject'].includes(action))fail('请选择确认或驳回');if(action==='reject'&&!str(ctx.body.reason,500))fail('驳回须填写原因');
  if(kind==='grain'){
   const sd=get('stockDocs',o.stockDocId)||fail('库存来源缺失',409);d.approveStockDoc({...ctx,agBusinessConfirm:true},sd.id,action==='approve',true);
   if(action==='approve'&&o.deferredPayment?.amount>0)d.payGrainDoc({...ctx,body:o.deferredPayment,agBusinessConfirm:true},o.id,true);
  }else if(action==='approve'&&o.payrollRequested){
   if(!has(ctx,'hr'))fail('同步工资还需人事权限',403);const emp=get('employees',o.laborEmpId)||fail('员工不存在');const att={id:uid(),empId:emp.id,empName:emp.name,dept:emp.dept||'',date:o.date,days:0,bonus:o.laborCost,overtime:0,fine:0,laborHours:o.laborCount*o.laborHours,farmLogId:o.id,note:'农事用工：'+o.task,creator:ctx.user.name,createdAt:new Date().toISOString()};put('attendance',att);o.attendanceId=att.id;
  }
  const fresh=kind==='grain'?get(col,o.id):o;fresh.approval={...o.approval,state:action==='approve'?'approved':'rejected',reason:str(ctx.body.reason,500),...stamp(ctx)};fresh.status=action==='approve'?(kind==='grain'?'正常':'已确认'):'已驳回';fresh.version=(fresh.version||0)+1;delete fresh.deferredPayment;put(col,fresh);audit(ctx,kind==='grain'?'粮食审批':'农事审批',fresh.no||fresh.task);return kind==='grain'?d.maskGrainDoc(ctx,fresh):fresh;
 }),{perm:kind+'.approve'});
 route('POST','/api/farm-logs/batch',ctx=>request(ctx,'farm-batch',()=>{
  const b=ctx.body,ids=Array.isArray(b.plotIds)?[...new Set(b.plotIds)]:b.plotId?[b.plotId]:[];if(!ids.length)return {records:[d.createFarmLog(ctx,true)],count:1};if(ids.length>500)fail('每批最多 500 块地块');const groups=new Map();for(const id of ids){const p=get('fieldPlots',id)||fail('地块不存在');const key=JSON.stringify([p.project||'',p.crop||'']);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(p);}
  const batches=[...groups.values()],weights=batches.map(ps=>Math.max(1,Math.round(ps.reduce((n,p)=>n+(p.areaMu||0),0)*100))),cost=money.cents(Math.max(0,Math.round(Number(b.laborCount||0)))*Math.round(Math.max(0,Number(b.laborHours||0))*100)/100*Math.round(Math.max(0,Number(b.laborRate||0))*100)/100),costs=money.split(cost,weights),hours=money.split(Math.round(Number(b.laborHours||0)*100),weights),batchId=uid();
  const materials=Array.isArray(b.materials)?b.materials:b.stockDocId?(record(ctx,'stockDocs',b.stockDocId).items||[]).map(i=>({...i,name:get('products',i.productId)?.name||''})):[];
  const records=batches.map((plots,k)=>d.createFarmLog({...ctx,agFarmBatch:true,body:{...b,plotIds:plots.map(p=>p.id),project:plots[0].project||'',crop:plots[0].crop||'',laborHours:hours[k]/100,laborCostOverride:costs[k]/100,batchId,materials:materials.map(m=>({...m,qty:money.split(Math.round(Number(m.qty||0)*100),weights)[k]/100}))}},true));return {batchId,records,count:records.length};
 }),{perm:'farm.edit'});
 function pricing(ctx,productId,partyId,quantity,unit){
  const p=get('products',productId)||fail('商品不存在',404),c=get('customers',partyId)||fail('客户不存在',404);if(!d.canSeeCustomer(c,ctx))fail('无权访问客户',403);if(p.archived)fail('商品已停用');const l=d.unitQty(p,{qty:quantity,unit});
  const rules=list('priceRules').filter(r=>r.enabled&&r.productId===p.id&&(!r.level||r.level===c.level)&&l.qty>=r.minQty).sort((a,b)=>Number(!!b.level)-Number(!!a.level)||b.minQty-a.minQty);const rule=rules[0];if(!rule)return {matched:false};
  const fx=require('./currency'),cost=fx.unit(p.cost,'CNY',fx.sales(d.settings()),d.settings());
  const price=rule.mode==='margin'?cost/(1-rule.percent/100):cost*(1+rule.percent/100),scaled=Math.round(price*(l.rate||1)*10000)/10000;if(!Number.isSafeInteger(Math.round(scaled*10000)))fail('定价超出精确范围');return {matched:true,price:scaled,unit:l.unit,level:c.level||'',ruleId:rule.id};
 }
 route('GET','/api/price-rules',ctx=>{if(!has(ctx,'inv.cost')||!has(ctx,'prod.edit'))fail('维护成本定价需要商品编辑和成本权限',403);return list('priceRules');},{perm:'sales'});
 route('POST','/api/price-rules',ctx=>request(ctx,'price-rule',()=>{if(!has(ctx,'inv.cost')||!has(ctx,'prod.edit'))fail('需要商品编辑和成本权限',403);const b=ctx.body,p=get('products',b.productId)||fail('请选择商品'),n=Number(b.percent),q=Number(b.minQty||0);if(!['margin','markup'].includes(b.mode)||!Number.isFinite(n)||n<0||(b.mode==='margin'?n>=100:n>10000)||!Number.isFinite(q)||q<0||!Number.isSafeInteger(Math.round(q*10000)))fail('数量或利润率不正确（毛利率须小于 100%）');const o={id:uid(),productId:p.id,level:str(b.level,60),minQty:q,mode:b.mode,percent:n,enabled:true,version:1};if(list('priceRules').some(r=>r.enabled&&r.productId===o.productId&&r.level===o.level&&r.minQty===q))fail('同商品、客户等级和数量阶梯重复');put('priceRules',o);audit(ctx,'设置价格阶梯',p.name);return o;}),{perm:'sales'});
 route('DELETE','/api/price-rules/:id',ctx=>tx(()=>{if(!has(ctx,'inv.cost')||!has(ctx,'prod.edit'))fail('需要商品编辑和成本权限',403);const o=get('priceRules',ctx.params.id)||fail('规则不存在');o.enabled=false;o.version++;put('priceRules',o);return o;}),{perm:'sales'});
 route('POST','/api/price-quote',ctx=>pricing(ctx,ctx.body.productId,ctx.body.customerId,ctx.body.qty,ctx.body.unit),{perm:'sales'});
 function source(ctx,link){
  const col={sales:'sales',purchase:'purchases',grain:'grainDocs',stock:'stockDocs',quotation:'quotations'}[link.kind];if(!col)fail('不支持的合同来源');const o=record(ctx,col,link.id);if(link.kind==='stock'&&o.dir==='in'&&!has(ctx,'inv.cost'))fail('入库单生成合同需要查看成本权限',403);if(o.status==='已作废')fail('作废来源不能关联合同');if(link.kind==='quotation'&&['已取消','已拒绝'].includes(o.status))fail('取消或已拒绝的报价单不能生成合同',409);let partyType,partyId,partyName,amount,items=o.items||[];
  if(link.kind==='stock'){
   if(o.status!=='正常')fail('后补合同仅能使用已生效出入库单');const c={sales:'sales',purchase:'purchases',grain:'grainDocs'}[o.srcOrderKind],parent=c&&get(c,o.srcOrderId);partyType=parent?.customerId?'customer':parent?.supplierId?'supplier':parent?.partyType||(o.dir==='out'?'customer':'supplier');partyId=parent?.customerId||parent?.supplierId||parent?.partyId||o.customerId||o.supplierId||'';partyName=get(partyType==='customer'?'customers':'suppliers',partyId)?.name||parent?.farmerName||o.party||'';amount=items.reduce((n,i)=>n+(i.tax?.grossCents??money.amount(i.qty,o.dir==='out'?(i.sale??0):i.price))+(i.tax?.freightGrossCents||0),0)/100;
  }else if(link.kind==='grain'){partyType=o.partyType||(o.dir==='out'?'customer':'supplier');partyId=o.partyId||'';partyName=o.farmerName;amount=o.totalAmount;items=[{productId:o.productId,qty:o.netWeight,unit:o.weightUnit||o.unit,price:o.unitPrice}];}
  else if(link.kind==='quotation'){partyType='customer';partyId=o.customerId;partyName=get('customers',partyId)?.name||'';amount=d.orderTotal(o);}
  else{partyType=link.kind==='sales'?'customer':'supplier';partyId=o.customerId||o.supplierId;partyName=get(partyType==='customer'?'customers':'suppliers',partyId)?.name||'';amount=d.orderTotal(o);}
  if(partyType==='customer'&&partyId&&!d.canSeeCustomer(get('customers',partyId),ctx))fail('无权访问来源客户',403);
  const currency=link.kind==='sales'||link.kind==='purchase'?o.currency||'CNY':link.kind==='quotation'?o.currency||d.settings().currency?.sales||'CNY':link.kind==='stock'?(o.currency||(o.srcOrderKind==='sales'?get('sales',o.srcOrderId)?.currency:o.srcOrderKind==='purchase'?get('purchases',o.srcOrderId)?.currency:null)||'CNY'):'CNY';
  return {currency,kind:link.kind,id:o.id,no:o.no,date:o.date,version:o.version||0,partyType,partyId,partyName,amount,status:o.status,...(link.kind==='sales'?{deliveryTerm:o.deliveryTerm||''}:{}),items:items.map(i=>{const prod=get('products',i.productId)||{};return {productId:i.productId,sku:prod.sku||i.sku||'',name:prod.name||i.name||'',spec:prod.spec||i.spec||'',category:prod.category||'',brand:prod.brand||'',color:prod.color||'',barcode:prod.barcode||'',note:link.kind==='grain'?'':(i.note||i.remark||''),unit:i.unit||prod.unit||'',qty:i.uqty??i.qty,price:link.kind==='stock'&&o.dir==='out'?(i.usale??(i.sale||0)*(i.rate||1)):i.uprice??i.price,amount:i.tax?.grossCents!=null?i.tax.grossCents/100:((i.qty||0)*(link.kind==='stock'&&o.dir==='out'?(i.sale??0):(i.price??0))-(i.lineDiscount||0))};})};
 }
 function sources(ctx,links){if(!Array.isArray(links)||!links.length||links.length>100||new Set(links.map(l=>l.kind+':'+l.id)).size!==links.length)fail('请选择 1～100 张不同来源单');const rows=links.map(l=>source(ctx,l)),f=rows[0];for(const l of links.filter(x=>x.kind==='stock')){const sd=get('stockDocs',l.id);if(links.some(x=>x.id===sd.srcOrderId&&x.kind!=="stock"))fail('不能同时选择原单及其出入库单，避免金额重复');}if(rows.some(r=>r.partyType!==f.partyType||r.partyId!==f.partyId||r.partyName!==f.partyName))fail('合并合同必须为同一往来单位');if(rows.some(r=>r.currency!==f.currency))fail('合同来源币种不同，请分开签订');return rows;}
 const amount=rows=>rows.reduce((n,r)=>n+money.cents(r.amount),0)/100;
 const contractAccess=(ctx,id)=>{const c=get('contracts',id)||fail('合同不存在',404);if(!d.canSeeContract(c,ctx)||!d.canEditContract(ctx,c))fail('无权维护合同',403);return c;};
 route('POST','/api/contracts/from-documents',ctx=>request(ctx,'contract-documents',()=>{
  const rows=sources(ctx,ctx.body.links),f=rows[0],kind=ctx.body.kind||(f.kind==='grain'?'粮食购销合同':f.partyType==='customer'?'销售合同':'采购合同'),tpl=ctx.body.tplId?get('contractTpls',ctx.body.tplId)||fail('模板不存在'):null;if(!['通用合同','粮食购销合同',f.partyType==='customer'?'销售合同':'采购合同'].includes(kind))fail('合同类型与业务往来方向不一致');if(tpl&&!['通用合同',kind].includes(tpl.kind))fail('模板类型与合同不一致');
  // Only bind tax during rendering. Keep stored source links and snapshot hashes unchanged.
  const stockTotals=new Map();
  const allItems=rows.flatMap(r=>{
    const col={sales:'sales',purchase:'purchases',stock:'stockDocs'}[r.kind];
    const doc=col ? record(ctx,col,r.id) : null;
    const lines=doc?.items;
    const parentCol=r.kind==='stock' && {sales:'sales',purchase:'purchases'}[doc.srcOrderKind];
    const sourceItems=parentCol && lines.some(i=>i.tax && !Object.hasOwn(i.tax,'inputUnitRate'))
      ? get(parentCol,doc.srcOrderId)?.items : null;
    if(r.kind==='stock'){
      let netCents=0,taxCents=0,freight=0,known=true;
      for(const {tax:t} of lines){
        const fee=t?.freightGrossCents||0;
        freight+=fee;
        if(!t || ![t.netCents,t.taxCents,t.grossCents].every(Number.isSafeInteger) ||
           t.netCents+t.taxCents!==t.grossCents || (fee && !Number.isSafeInteger(t.freightNetCents))){
          known=false;
          continue;
        }
        const netFee=fee?t.freightNetCents:0;
        netCents+=t.netCents+netFee;
        taxCents+=t.taxCents+fee-netFee;
      }
      stockTotals.set(r.id,{freight,netCents:known?netCents:null,taxCents:known?taxCents:null});
    }
    return r.items.map((item,index)=>{
      const line=lines?.[index], tax=line?.tax;
      if(r.kind!=='stock')return {...item,docNo:r.no,tax};
      // Stock sale/cost may already reflect discounts or inventory valuation.
      const grossUnit=money.stockContractGrossUnit(line,sourceItems);
      return {...item,docNo:r.no,tax,grossUnit};
    });
  });
  const itemsTableConfig=tpl?.layout?.itemsTable||null;
  const itemsTable=contractRich.renderContractItemsTableMarkdown(allItems,{label:f.currency,showDocNo:true,itemsTableConfig,legacyPlainDocNo:!itemsTableConfig});
  const partyRec=f.partyId?get(f.partyType==='supplier'?'suppliers':'customers',f.partyId):null;
  const firstSrcCol={sales:'sales',purchase:'purchases',grain:'grainDocs',stock:'stockDocs',quotation:'quotations'}[f.kind];
  const firstSrc=firstSrcCol?get(firstSrcCol,f.id):null;
  const totalShip=rows.reduce((s,r)=>{const c2={sales:'sales',purchase:'purchases',quotation:'quotations'}[r.kind];const o2=c2?get(c2,r.id):null;return s+(r.kind==='stock'?stockTotals.get(r.id).freight/100:Number(o2?.shippingFee||0));},0);
  const totalDeposit=rows.reduce((s,r)=>{const c2={sales:'sales',purchase:'purchases'}[r.kind];const o2=c2?get(c2,r.id):null;return s+Number(o2?.deposit||0);},0);
  const totalDisc=rows.reduce((s,r)=>{const c2={sales:'sales',purchase:'purchases'}[r.kind];const o2=c2?get(c2,r.id):null;return s+Number(o2?.discount||0);},0);
  const summaries=rows.map(r=>{
    if(r.kind==='stock')return stockTotals.get(r.id);
    const col={sales:'sales',purchase:'purchases'}[r.kind];
    return col?get(col,r.id)?.taxSummary:null;
  });
  const sumTax=key=>summaries.every(t=>Number.isSafeInteger(t?.[key]))?
    summaries.reduce((sum,t)=>sum+t[key],0)/100:null;
  const netSum=sumTax('netCents'),taxSum=sumTax('taxCents');
  const salesRows=rows.filter(r=>r.kind==='sales');
  const deliveryTerm=contractRich.resolveContractDeliveryTerm(salesRows);
  const sourceOrders=rows.map(r=>{const c2={sales:'sales',purchase:'purchases',quotation:'quotations'}[r.kind];return c2?get(c2,r.id):null;}).filter(Boolean);
  const itemsText=rows.map(r=>r.no+'\n'+r.items.map(i=>i.name+' '+i.qty+' '+i.unit).join('\n')).join('\n\n');
  const vars=contractRich.buildContractVariables({
    kind,
    partyType:f.partyType,
    company:d.settings(),
    party:partyRec||{name:f.partyName},
    partyName:f.partyName,
    orders:sourceOrders,
    orderAddress:firstSrc?.address||partyRec?.address||'',
    currency:f.currency,
    amount:amount(rows),
    shippingFee:totalShip,
    deposit:totalDeposit,
    discount:totalDisc,
    netAmount:netSum,
    taxAmount:taxSum,
    remark:firstSrc?.remark||firstSrc?.note||'',
    deliveryTerm,
    date:ctx.body.date||today(),
    no:'{{合同编号}}',
    orderNo:rows.map(r=>r.no).join('、'),
    itemsText,
    itemsTable,
  });
  const matSignBlock=tpl?.layout?.signBlock?.enabled?contractRich.materializeContractSignBlock(tpl.layout.signBlock,{kind,partyType:f.partyType,company:d.settings(),party:partyRec||{name:f.partyName}}):undefined;
  const snapLayout=tpl?.layout?{...tpl.layout,...(matSignBlock?{signBlock:matSignBlock}:{})}:(matSignBlock?{signBlock:matSignBlock}:undefined);
  const substVars=s=>String(s||'').replace(/\{\{(\w+)\}\}/g,(x,k)=>vars[k]??x);
  const useRichTpl=!!(tpl&&tpl.bodyFormat==='richtext'&&tpl.bodyHtml);
  let text,saveExtra={};
  if(useRichTpl&&ctx.body.contentFormat!=='text'){
    const itemsTableHtml=contractRich.renderContractItemsTableHtml(allItems,{label:f.currency,showDocNo:true,itemsTableConfig});
    let sub;
    try{
      sub=contractRich.substituteContractHtml(tpl.bodyHtml,vars,{itemsTableHtml,items:allItems,expectedItemCount:allItems.length,strict:true});
    }catch(e){fail(e.message,400);}
    text=ctx.body.content??sub.text;
    saveExtra={contentFormat:'richtext',contentHtml:ctx.body.contentHtml??sub.html,...(ctx.body.contentHtml==null?{draftSourceHtml:String(tpl.bodyHtml||'')}:{}),richWarnings:sub.warnings||[]};
  }else{
    const rawPlainTpl=tpl?.body||'{{company}}\n{{party}}\n关联单据：{{orderNo}}\n\n{{itemsTable}}\n\n金额：{{amount}}';
    const subPlain=contractRich.substituteContractPlainText(rawPlainTpl,vars);
    text=subPlain.content;
    if(snapLayout&&snapLayout.itemsTable)snapLayout.itemsTableIndices=subPlain.itemsTableIndices;
    if(ctx.body.contentFormat==='richtext'&&ctx.body.contentHtml!=null){
      saveExtra={contentFormat:'richtext',contentHtml:ctx.body.contentHtml};
    }else if(ctx.body.content===undefined){
      saveExtra={draftSource:rawPlainTpl};
    }
  }
  const finalLayout=snapLayout?{...snapLayout}:undefined;
  if(finalLayout&&ctx.body.contentFormat!=='richtext'&&ctx.body.content!==undefined&&ctx.body.content!==text){
    if(Array.isArray(ctx.body.layout?.itemsTableIndices))finalLayout.itemsTableIndices=ctx.body.layout.itemsTableIndices;
    else delete finalLayout.itemsTableIndices;
  }
  const c=d.saveContract({...ctx,body:{title:str(ctx.body.title,100)||f.partyName+' '+kind,kind,partyType:f.partyType,partyId:f.partyId,partyName:f.partyName,amount:amount(rows),currency:f.currency,date:vars.date,status:'草稿',content:ctx.body.content??text,tplId:tpl?.id||'',...(finalLayout?{layout:finalLayout}:{}),...saveExtra}},null,true);
  if(tpl&&Array.isArray(tpl.sections)&&tpl.sections.length){
    const secSub=contractRich.substituteContractPlainSections(tpl.sections,vars);
    c.sections=secSub.sections;
    if(tpl.layout)c.layout={fontSize:tpl.layout.fontSize||14,columns:[1,2,3].includes(Number(tpl.layout.columns))?Number(tpl.layout.columns):1,headerTitle:tpl.layout.headerTitle||'',...(tpl.layout.itemsTable?{itemsTable:structuredClone(tpl.layout.itemsTable),itemsTableIndices:secSub.itemsTableIndices}:{}),...(matSignBlock?{signBlock:structuredClone(matSignBlock)}:{})};
  }
  c.currency=f.currency;c.timing=ctx.body.timing==='before'?'before':'after';c.sourceLinks=rows;c.sourceVersions=rows.map(r=>r.version);c.contractSnapshotHash=gap.hash(rows);put('contracts',c);for(const r of rows)if(r.kind==='quotation'){const q=get('quotations',r.id);if(q){q.contractIds=[...new Set([...(q.contractIds||[]),c.id])];put('quotations',q);}}return c;
 }));
 route('POST','/api/contracts/:id/link-documents',ctx=>request(ctx,'contract-links:'+ctx.params.id,()=>{const c=contractAccess(ctx,ctx.params.id);version(c,ctx.body);if(['已完成','已终止'].includes(c.status))fail('合同已结束，不能关联');const rows=sources(ctx,ctx.body.links);if(c.currency&&c.currency!==rows[0].currency)fail('合同币种不一致');c.currency=rows[0].currency;if(!c.partyType&&!c.partyId&&rows[0].partyName===c.partyName){c.partyType=rows[0].partyType;c.partyId=rows[0].partyId;}if(rows.some(r=>r.partyType!==c.partyType||r.partyId!==(c.partyId||'')||r.partyName!==c.partyName))fail('来源与合同往来单位不一致');c.sourceLinks=[...(c.sourceLinks||[])];for(const r of rows)if(!c.sourceLinks.some(x=>x.kind===r.kind&&x.id===r.id))c.sourceLinks.push(r);if(c.sourceLinks.length>100)fail('每份合同最多关联 100 张单据');sources(ctx,c.sourceLinks);put('contracts',c);for(const r of rows)if(r.kind==='quotation'){const q=get('quotations',r.id);if(q){q.contractIds=[...new Set([...(q.contractIds||[]),c.id])];put('quotations',q);}}audit(ctx,'关联合同单据',c.no);return c;}));
 route('POST','/api/contracts/:id/confirmations',ctx=>request(ctx,'contract-confirmation:'+ctx.params.id,()=>{
  const c=contractAccess(ctx,ctx.params.id);version(c,ctx.body);if(c.status==='已终止')fail('已终止合同不能确认');const rows=sources(ctx,ctx.body.links||c.sourceLinks||[]);if(c.currency&&c.currency!==rows[0].currency)fail('合同币种不一致');if(rows.some(r=>r.partyType!==c.partyType||r.partyId!==(c.partyId||'')||r.partyName!==c.partyName))fail('确认来源与合同单位不一致');
  for(const r of rows){if(r.kind==='quotation')fail('报价单未实际履约，业务确认单仅能使用已履约生效的业务单据',409);const original=get({sales:'sales',purchase:'purchases',grain:'grainDocs',stock:'stockDocs'}[r.kind],r.id);if(r.kind==='stock'&&original.status!=='正常'||r.kind==='grain'&&(original.status!=='正常'||original.approval?.state==='pending'||get('stockDocs',original.stockDocId)?.status!=='正常')||['sales','purchase'].includes(r.kind)&&!['已发货','已完成','已入库'].includes(original.status))fail('确认单仅能使用已履约生效的业务单据');}
  const hash=gap.hash(rows),old=list('contractConfirmations').find(x=>x.contractId===c.id&&x.snapshotHash===hash);if(old)return old;const o={id:uid(),no:d.nextNo({col:'contractConfirmations',prefix:'QR'}),contractId:c.id,currency:rows[0].currency,contractNo:c.no,partyName:c.partyName,date:today(),sources:rows,amount:amount(rows),snapshotHash:hash,contractVersion:c.version,contractContent:c.content,...stamp(ctx)};put('contractConfirmations',o);audit(ctx,'生成业务确认单',o.no);return o;
 }));
 route('GET','/api/contracts/:id/confirmations',ctx=>{const c=get('contracts',ctx.params.id)||fail('合同不存在');if(!d.canSeeContract(c,ctx))fail('无权查看',403);return list('contractConfirmations').filter(o=>o.contractId===c.id);});
 route('POST','/api/contract-layouts',ctx=>request(ctx,'contract-layout',()=>{
  if(!d.canEditTemplates(ctx))fail('无权维护合同模板',403);
  const b=ctx.body;
  const old=b.id?get('contractTpls',b.id)||fail('模板不存在',404):null;if(old)version(old,b);
  const kind=str(b.kind,30)||'通用合同';if(!d.canSeeContract({kind,creatorId:ctx.user.id},ctx))fail('无权维护此类型模板',403);
  const rawLayout=b.layout&&typeof b.layout==='object'?b.layout:{};
  const fontSize=Math.min(24,Math.max(10,Math.round(Number(rawLayout.fontSize||b.fontSize)||14)));
  const colN=Number(rawLayout.columns||b.columns);
  const columns=[1,2,3].includes(colN)?colN:1;
  const headerTitle=str(rawLayout.headerTitle??b.headerTitle,80);
  const rawItemsTable='itemsTable' in rawLayout?rawLayout.itemsTable:b.itemsTableConfig;
  let itemsTable;
  if(rawItemsTable!==undefined&&rawItemsTable!==null){
   try{itemsTable=contractRich.sanitizeContractItemsTableConfig(rawItemsTable,{strict:true});}catch(e){fail(e.message,400);}
  }
  const rawSignBlock='signBlock' in rawLayout?rawLayout.signBlock:b.signBlock;
  let signBlock;
  if(rawSignBlock!==undefined&&rawSignBlock!==null){
   try{signBlock=contractRich.sanitizeContractSignBlock(rawSignBlock,{strict:true});}catch(e){fail(e.message,400);}
  }
  const layout={fontSize,columns,headerTitle,...(itemsTable?{itemsTable}:{}),...(signBlock?{signBlock}:{})};
  if(b.bodyFormat==='richtext'){
   let cleaned;try{cleaned=contractRich.sanitizeContractHtml(b.bodyHtml||'',{strict:true});contractRich.validateContractDetailRows(cleaned.html);}catch(e){fail(e.message,400);}
   if(!cleaned.html.trim())fail('合同富文本模板内容不能为空');
   const body=cleaned.text.slice(0,20000);
   const o={...old,id:old?.id||uid(),name:str(b.name,60)||fail('请输入模板名'),kind,body,bodyFormat:'richtext',bodyHtml:cleaned.html,richWarnings:cleaned.warnings,sections:[],layout,version:(old?.version||0)+1,createdAt:old?.createdAt||new Date().toISOString()};
   put('contractTpls',o);audit(ctx,'保存可视化合同模板',o.name);return o;
  }
  if(!Array.isArray(b.sections)||!b.sections.length||b.sections.length>40)fail('模板需 1～40 个内容块');const sections=b.sections.map(s=>({heading:str(s.heading,100),text:str(s.text,2000),columns:[1,2,3].includes(Number(s.columns))?Number(s.columns):0})),body=sections.map(s=>s.heading+'\n'+s.text).join('\n\n');if(body.length>20000)fail('模板总长不得超过两万字');
  const o={...old,id:old?.id||uid(),name:str(b.name,60)||fail('请输入模板名'),kind,body,bodyFormat:'text',bodyHtml:'',richWarnings:[],sections,layout,version:(old?.version||0)+1,createdAt:old?.createdAt||new Date().toISOString()};
  put('contractTpls',o);audit(ctx,'保存可视化合同模板',o.name);return o;
 }));
 route('GET','/api/kits',()=>list('kits'),{perm:'inv.out'});
 route('POST','/api/kits',ctx=>request(ctx,'kit-save',()=>{
  if(!has(ctx,'prod.edit'))fail('维护套餐需要商品编辑权限',403);const b=ctx.body,items=Array.isArray(b.items)?b.items:[];if(!items.length||items.length>100)fail('套餐需 1～100 个商品');const lines=items.map(i=>{const p=get('products',i.productId)||fail('商品不存在');if(p.archived)fail('停用商品不能加入套餐');return {productId:p.id,...d.unitQty(p,i)};});const o={id:uid(),name:str(b.name,80)||fail('请输入套餐名称'),items:lines,enabled:true,version:1};put('kits',o);audit(ctx,'保存固定套餐',o.name);return o;
 }),{perm:'inv.out'});
 route('PUT','/api/kits/:id',ctx=>request(ctx,'kit-edit:'+ctx.params.id,()=>{if(!has(ctx,'prod.edit'))fail('需要商品编辑权限',403);const o=get('kits',ctx.params.id)||fail('套餐不存在');version(o,ctx.body);if(typeof ctx.body.enabled!=='boolean')fail('请选择套餐启用状态');o.enabled=ctx.body.enabled;o.version++;put('kits',o);return o;}),{perm:'inv.out'});
 route('POST','/api/kits/:id/dispatch',ctx=>request(ctx,'kit-dispatch:'+ctx.params.id,()=>{
  const kit=get('kits',ctx.params.id)||fail('套餐不存在',404);version(kit,ctx.body);if(!kit.enabled)fail('套餐已停用');const count=Number(ctx.body.count);if(!Number.isSafeInteger(count)||count<=0||count>100000)fail('套餐份数需为正整数');const items=kit.items.map((i,k)=>({productId:i.productId,unit:i.unit,qty:(i.uqty??i.qty)*count,serials:ctx.body.serials?.[k],sale:ctx.body.prices?.[k]??get('products',i.productId)?.price??0}));const sd=d.saveStockDoc({...ctx,body:{date:ctx.body.date||today(),wh:ctx.body.wh,dir:'out',type:'销售出库',customerId:ctx.body.customerId,items,remark:'套餐：'+kit.name+' × '+count,autoCreateSale:!!ctx.body.autoCreateSale}},true);const raw=get('stockDocs',sd.id);raw.kitSnapshot={id:kit.id,name:kit.name,version:kit.version,count,items:kit.items};put('stockDocs',raw);audit(ctx,'按套餐出库',kit.name+' × '+count);return d.maskStockDoc(ctx,raw);
 }),{perm:'inv.out'});
 return {record,pricing};
};
