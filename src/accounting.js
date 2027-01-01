'use strict';
// Local company books share business facts, never inventory balances. Events and vouchers are durable.
exports.createAccounting = function(d) {
  const {route, get, list, put, del, uid, fail, str, audit, today, isDate, nextNo, request, checkVersion, hash} = d;
  const m = require('./tax-money'),fx=require('./currency');
  const settings=()=>d.getMeta('settings',{});
  const converted=(cents,from,to)=>fx.convertCents(cents,from,to,settings());
  const kinds=['landedCostAdjustments','stockDocs','stockLogs','productionOrders','finance','expenses','partyPayments','acctTransfers'];
  const defaults={cash:['1001','库存现金'],bank:['1002','银行存款'],receivable:['1122','应收账款'],prepay:['1123','预付账款'],advance:['1221','备用金'],inventory:['1405','库存商品'],accumDep:['1602','累计折旧'],payable:['2202','应付账款'],preReceipt:['2203','预收账款'],otherPayable:['2241','其他应付款'],inputTax:['222101','进项税额'],outputTax:['222102','销项税额'],equity:['4001','期初权益'],wip:['5001','生产成本'],revenue:['6001','销售收入'],cogs:['6401','销售成本'],expense:['6602','管理费用']};
  // Existing books acquire only the new mapping; their configured subjects and historical vouchers stay intact.
  defaults.inventoryVariance=['1901','待处理财产损溢'];
  for(const book of list('glBooks'))for(const role of ['accumDep','inventoryVariance'])if(!book.rules[role]){
    const [code,name]=defaults[role];
    d.tx(()=>{if(!list('glSubjects').some(s=>s.bookId===book.id&&s.code===code))put('glSubjects',{id:uid(),bookId:book.id,code,name,role,enabled:true,parentCode:'',requiredAux:[],version:1});book.rules[role]=code;book.version++;put('glBooks',book);});
  }
  const perm = action => ctx => ctx.perms.has('finance')?'finance':'gl.'+action;
  const bookOf=id=>get('glBooks',id)||fail('核算账簿不存在',404);
  const subjects=id=>list('glSubjects').filter(s=>s.bookId===id);
  function date(v){if(!isDate(v)||!Number.isFinite(Date.parse(v+'T00:00:00Z'))||new Date(v+'T00:00:00Z').toISOString().slice(0,10)!==v)fail('日期不正确');return v;}
  function linesOf(book,raw){
    if(!Array.isArray(raw)||raw.length<2||raw.length>1000)fail('凭证需 2～1000 条分录');
    const out=raw.map(x=>{
      const subject=subjects(book.id).find(s=>s.code===x.subjectCode&&s.enabled)||fail('科目不存在或已停用：'+x.subjectCode);
      if(subjects(book.id).some(s=>s.parentCode===subject.code&&s.enabled))fail('只能使用末级科目');
      const debit=Number(x.debitCents||0),credit=Number(x.creditCents||0);
      if(!Number.isSafeInteger(debit)||!Number.isSafeInteger(credit)||debit<0||credit<0||!(debit>0^credit>0))fail('分录借贷只能一侧为正，金额须为整数分');
      const aux={};for(const key of ['customerId','supplierId','projectId','department','warehouseId','accountId'])if(x.aux?.[key])aux[key]=str(x.aux[key],80);
      for(const key of subject.requiredAux||[])if(!aux[key])fail('科目 '+subject.code+' 缺少辅助核算 '+key);
      for(const [key,col] of [['customerId','customers'],['supplierId','suppliers'],['projectId','projects'],['warehouseId','warehouses'],['accountId','accounts']])if(aux[key]&&!get(col,aux[key]))fail('辅助核算对象不存在：'+key);
      return {id:uid(),subjectCode:subject.code,subjectName:subject.name,debitCents:debit,creditCents:credit,summary:str(x.summary,200),aux};
    });
    const dr=out.reduce((a,x)=>a+BigInt(x.debitCents),0n),cr=out.reduce((a,x)=>a+BigInt(x.creditCents),0n);if(dr!==cr||dr>BigInt(Number.MAX_SAFE_INTEGER))fail('凭证借贷不平衡或金额超限');return out;
  }
  function periodFor(bookId,documentDate,adjust=false){
    const periods=list('glPeriods').filter(p=>p.bookId===bookId),exact=periods.find(p=>p.start<=documentDate&&p.end>=documentDate);
    if(exact?.status==='open')return {period:exact,date:documentDate};
    if(adjust){const current=periods.find(p=>p.status==='open'&&p.start<=today()&&p.end>=today());if(current)return {period:current,date:today()};}
    fail('没有对应开放期间；请先创建期间或在当前开放期间调整',409);
  }
  function makeVoucher(ctx,book,b){
    if(b.date<book.startDate)fail('凭证日期早于账簿启用日期');
    const p=periodFor(book.id,date(b.date),!!b.adjust);
    const v={id:uid(),bookId:book.id,periodId:p.period.id,date:p.date,originalDate:b.originalDate||b.date,no:nextNo({col:'glVouchers',prefix:'JV'}),kind:b.kind||'manual',sourceKey:b.sourceKey||'',sourceEventId:b.sourceEventId||'',ruleVersion:book.version,
      exchangeRate:b.eventRate??settings().currency?.cnyToPhp??null,currency:book.currency,lines:linesOf(book,b.lines),summary:str(b.summary,200),status:'draft',version:1,creatorId:ctx.user.id,at:new Date().toISOString(),...(b.reversesId?{reversesId:b.reversesId}:{})};
    put('glVouchers',v);return v;
  }
  const GENERAL_EXTRAS=[
    ['1101','交易性金融资产',''],
    ['1601','固定资产',''],
    ['1701','无形资产',''],
    ['1702','累计摊销','accumAmort'],
    ['6601','销售费用','expense'],
    ['6603','财务费用','expense'],
  ];
  const SMALL_EXTRAS=[
    ['1101','短期投资',''],
    ['1601','固定资产',''],
    ['1701','无形资产',''],
    ['1702','累计摊销','accumAmort'],
    ['5601','销售费用','expense'],
    ['5603','财务费用','expense'],
  ];
  route('GET','/api/accounting/books',()=>list('glBooks'),{perm:perm('view')});
  route('POST','/api/accounting/books',ctx=>request(ctx,'gl-book',()=>{
    const b=ctx.body,code=str(b.code,30),name=str(b.name,80);if(!/^[A-Za-z0-9_-]{1,30}$/.test(code)||!name||list('glBooks').some(x=>x.code===code))fail('账簿编码重复或名称不正确');
    if(b.currency&&!fx.currencies[b.currency])fail('账簿币种不支持');
    const standard=b.standard==='general'?'general':'small';
    const book={id:uid(),code,name,standard,currency:b.currency||'CNY',startDate:date(b.startDate||today()),independentReview:b.independentReview!==false,legacyPolicy:b.legacyPolicy==='grossAsNet'?'grossAsNet':'review',enabled:true,version:1,rules:Object.fromEntries(Object.entries(defaults).map(([k,v])=>[k,v[0]])),categoryMap:{},accountMap:{},openingBalances:{}};
    put('glBooks',book);backfillSources();
    const seeded=new Set();
    for(const [role,[sc,sn]] of Object.entries(defaults)){seeded.add(sc);put('glSubjects',{id:uid(),bookId:book.id,code:sc,name:sn,role,enabled:true,parentCode:'',requiredAux:[],version:1});}
    for(const [sc,sn,role] of (standard==='general'?GENERAL_EXTRAS:SMALL_EXTRAS)){if(!seeded.has(sc)){seeded.add(sc);put('glSubjects',{id:uid(),bookId:book.id,code:sc,name:sn,role,enabled:true,parentCode:'',requiredAux:[],version:1});}}
    audit(ctx,'建立核算账簿',`${name}（${standard==='general'?'企业会计准则':'小企业会计准则'}）`);return book;
  }),{perm:perm('edit')});
  route('DELETE','/api/accounting/books/:id',ctx=>d.tx(()=>{
    const book=bookOf(ctx.params.id);
    if(list('glBooks').length<=1)fail('至少保留一个核算账簿',409);
    if(list('glVouchers').some(v=>v.bookId===book.id&&v.status==='posted'))fail('账簿存在已记账凭证，不能删除',409);
    for(const v of list('glVouchers').filter(x=>x.bookId===book.id))del('glVouchers',v.id);
    for(const p of list('glPeriods').filter(x=>x.bookId===book.id))del('glPeriods',p.id);
    for(const s of list('glSubjects').filter(x=>x.bookId===book.id))del('glSubjects',s.id);
    for(const m of list('glMappings').filter(x=>x.bookId===book.id))del('glMappings',m.id);
    del('glBooks',book.id);
    audit(ctx,'删除核算账簿',book.code+' '+book.name);
    return {ok:true};
  }),{perm:perm('edit')});
  route('GET','/api/accounting/books/:id/opening-balances',ctx=>{
    const book=bookOf(ctx.params.id),obs=book.openingBalances&&typeof book.openingBalances==='object'?book.openingBalances:{};
    const items=subjects(book.id).sort((a,b)=>a.code.localeCompare(b.code)).map(s=>{const row=obs[s.code]||{};return {subjectCode:s.code,subjectName:s.name,debitCents:Math.max(0,Math.round(Number(row.debitCents)||0)),creditCents:Math.max(0,Math.round(Number(row.creditCents)||0))};});
    const totalDebitCents=items.reduce((a,x)=>a+x.debitCents,0),totalCreditCents=items.reduce((a,x)=>a+x.creditCents,0),diffCents=totalDebitCents-totalCreditCents;
    return {bookId:book.id,items,totalDebitCents,totalCreditCents,diffCents,balanced:diffCents===0};
  },{perm:perm('view')});
  route('PUT','/api/accounting/books/:id/opening-balances',ctx=>request(ctx,'gl-opening:'+ctx.params.id,()=>{
    const book=bookOf(ctx.params.id),rows=Array.isArray(ctx.body?.items)?ctx.body.items:fail('请提供期初余额列表');
    if(list('glPeriods').some(p=>p.bookId===book.id&&p.status==='closed'))fail('该账簿存在已结账期间，期初余额已锁定不可修改；如需调整请先由管理员按倒序反结账',409);
    const valid=new Set(subjects(book.id).map(s=>s.code));
    const next={};let totalDebitCents=0,totalCreditCents=0;
    for(const r of rows){
      if(!r||!valid.has(r.subjectCode))continue;
      const dr=Math.round(Number(r.debitCents)||0),cr=Math.round(Number(r.creditCents)||0);
      if(!Number.isSafeInteger(dr)||!Number.isSafeInteger(cr)||dr<0||cr<0)fail('期初余额必须为非负整数分');
      if(dr>0&&cr>0)fail(`科目 ${r.subjectCode} 期初不能同时填写借方和贷方`);
      if(dr===0&&cr===0)continue;
      next[r.subjectCode]={debitCents:dr,creditCents:cr};totalDebitCents+=dr;totalCreditCents+=cr;
    }
    book.openingBalances=next;book.version++;put('glBooks',book);
    audit(ctx,'设置期初余额',`${book.code} 借${totalDebitCents/100} 贷${totalCreditCents/100}`);
    return {bookId:book.id,totalDebitCents,totalCreditCents,diffCents:totalDebitCents-totalCreditCents,balanced:totalDebitCents===totalCreditCents,saved:Object.keys(next).length};
  }),{perm:perm('edit')});
  route('PUT','/api/accounting/books/:id',ctx=>request(ctx,'gl-book-edit:'+ctx.params.id,()=>{
    const book=bookOf(ctx.params.id),b=ctx.body;checkVersion(book,b);
    for(const k of ['rules','categoryMap','accountMap'])if(b[k]!=null){if(typeof b[k]!=='object'||Array.isArray(b[k]))fail('映射格式不正确');const next={...book[k]};for(const [id,code]of Object.entries(b[k])){if(k==='accountMap'&&(code===null||code===''))delete next[id];else next[id]=code;}for(const code of Object.values(next))if(!subjects(book.id).some(s=>s.code===code&&s.enabled))fail('映射科目不存在');book[k]=next;}
    if(b.name)book.name=str(b.name,80);if(b.legacyPolicy)book.legacyPolicy=b.legacyPolicy==='grossAsNet'?'grossAsNet':'review';if(b.independentReview!=null)book.independentReview=!!b.independentReview;
    book.version++;put('glBooks',book);audit(ctx,'修改账簿规则',book.code);return book;
  }),{perm:perm('edit')});
  route('GET','/api/accounting/books/:id/subjects',ctx=>subjects(bookOf(ctx.params.id).id),{perm:perm('view')});
  route('POST','/api/accounting/books/:id/subjects',ctx=>request(ctx,'gl-subject:'+ctx.params.id,()=>{
    const book=bookOf(ctx.params.id),b=ctx.body,old=b.id?get('glSubjects',b.id)||fail('科目不存在'):null;if(old){if(old.bookId!==book.id)fail('账簿不匹配',403);checkVersion(old,b);}
    const code=old?.code||str(b.code,30);if(!/^\d{3,20}$/.test(code)||!str(b.name,80)||subjects(book.id).some(s=>s.id!==old?.id&&s.code===code))fail('科目编码或名称错误');
    const used=list('glVouchers').some(v=>v.bookId===book.id&&v.lines.some(l=>l.subjectCode===code));if(old&&used&&(b.parentCode!==undefined&&b.parentCode!==old.parentCode||b.requiredAux&&hash(b.requiredAux)!==hash(old.requiredAux)))fail('已使用科目不可改变核算结构');
    const parentCode=str(b.parentCode??old?.parentCode,30);if(parentCode&&(parentCode===code||!code.startsWith(parentCode)||!subjects(book.id).some(s=>s.code===parentCode)))fail('上级科目错误');
    if(parentCode&&list('glVouchers').some(v=>v.bookId===book.id&&v.status!=='cancelled'&&v.lines.some(l=>l.subjectCode===parentCode)))fail('上级科目已用于凭证（含停用状态），不能改为非末级科目');
    const requiredAux=b.requiredAux||old?.requiredAux||[];if(!Array.isArray(requiredAux)||requiredAux.some(k=>!['customerId','supplierId','projectId','department','warehouseId','accountId'].includes(k)))fail('辅助核算配置错误');
    const s={id:old?.id||uid(),bookId:book.id,code,name:str(b.name,80),role:old?.role||'',parentCode,requiredAux,enabled:b.enabled!==false,version:(old?.version||0)+1};put('glSubjects',s);return s;
  }),{perm:perm('edit')});
  route('PUT','/api/accounting/subjects/:id',ctx=>request(ctx,'gl-subject-edit:'+ctx.params.id,()=>{
    const old=get('glSubjects',ctx.params.id)||fail('科目不存在',404),book=bookOf(old.bookId),b=ctx.body||{};checkVersion(old,b);
    const name=b.name!==undefined?str(b.name,80):old.name;if(!name)fail('科目名称不能为空');
    const used=list('glVouchers').some(v=>v.bookId===book.id&&v.lines.some(l=>l.subjectCode===old.code));
    if(used&&((b.parentCode!==undefined&&str(b.parentCode,30)!==(old.parentCode||''))||(b.requiredAux!==undefined&&hash(b.requiredAux)!==hash(old.requiredAux||[]))))fail('已使用科目不可改变核算结构');
    const parentCode=b.parentCode!==undefined?str(b.parentCode,30):(old.parentCode||'');
    if(parentCode&&(parentCode===old.code||!old.code.startsWith(parentCode)||!subjects(book.id).some(s=>s.code===parentCode)))fail('上级科目错误');
    if(parentCode&&list('glVouchers').some(v=>v.bookId===book.id&&v.status!=='cancelled'&&v.lines.some(l=>l.subjectCode===parentCode)))fail('上级科目已用于凭证（含停用状态），不能改为非末级科目');
    const requiredAux=b.requiredAux!==undefined?b.requiredAux:(old.requiredAux||[]);
    if(!Array.isArray(requiredAux)||requiredAux.some(k=>!['customerId','supplierId','projectId','department','warehouseId','accountId'].includes(k)))fail('辅助核算配置错误');
    const enabled=b.enabled!==undefined?!!b.enabled:old.enabled!==false;
    if(enabled&&!old.enabled&&subjects(book.id).some(c=>c.parentCode===old.code)&&list('glVouchers').some(v=>v.bookId===book.id&&v.status!=='cancelled'&&v.lines.some(l=>l.subjectCode===old.code)))fail('该科目已有历史凭证且存在子科目，不能重新启用为非末级科目',409);
    const s={...old,name,parentCode,requiredAux,enabled,version:(old.version||0)+1};put('glSubjects',s);audit(ctx,'编辑科目',`${s.code} ${s.name}`);return s;
  }),{perm:perm('edit')});
  route('POST','/api/accounting/subjects/batch-toggle',ctx=>request(ctx,'gl-subject-batch',()=>{
    const b=ctx.body||{},book=bookOf(b.bookId),ids=Array.isArray(b.ids)?[...new Set(b.ids.map(x=>str(x,64)).filter(Boolean))]:[],enabled=!!b.enabled;
    if(!ids.length)fail('请先选择要操作的科目');
    let updated=0;
    for(const id of ids){
      const s=get('glSubjects',id);if(!s||s.bookId!==book.id)continue;
      if(s.enabled===enabled)continue;
      if(enabled&&subjects(book.id).some(c=>c.parentCode===s.code)&&list('glVouchers').some(v=>v.bookId===book.id&&v.status!=='cancelled'&&v.lines.some(l=>l.subjectCode===s.code)))fail(`科目 ${s.code} 已有历史凭证且存在子科目，不能重新启用`,409);
      s.enabled=enabled;s.version=(s.version||0)+1;put('glSubjects',s);updated++;
    }
    audit(ctx,enabled?'批量启用科目':'批量停用科目',`${book.code} ${updated}项`);
    return {ok:true,updated,enabled};
  }),{perm:perm('edit')});
  route('GET','/api/accounting/books/:id/periods',ctx=>list('glPeriods').filter(p=>p.bookId===bookOf(ctx.params.id).id),{perm:perm('view')});
  route('POST','/api/accounting/books/:id/periods',ctx=>request(ctx,'gl-period:'+ctx.params.id,()=>{
    const book=bookOf(ctx.params.id),start=date(ctx.body.start),end=date(ctx.body.end);if(end<start||list('glPeriods').some(p=>p.bookId===book.id&&p.start<=end&&p.end>=start))fail('期间重叠或日期错误');
    const p={id:uid(),bookId:book.id,start,end,status:'open',version:1};put('glPeriods',p);return p;
  }),{perm:perm('close')});
  route('GET','/api/accounting/books/:id/vouchers',ctx=>list('glVouchers').filter(v=>v.bookId===bookOf(ctx.params.id).id),{perm:perm('view')});
  route('POST','/api/accounting/books/:id/vouchers',ctx=>request(ctx,'gl-voucher:'+ctx.params.id,()=>{
    const book=bookOf(ctx.params.id),b=ctx.body;if(b.kind==='opening'&&list('glVouchers').some(v=>v.bookId===book.id&&v.status!=='cancelled'))fail('期初仅可在账簿启用时录入');
    return makeVoucher(ctx,book,{date:b.date,lines:b.lines,kind:b.kind==='opening'?'opening':'manual',summary:b.summary});
  }),{perm:perm('edit')});
  route('PUT','/api/accounting/vouchers/:id',ctx=>request(ctx,'gl-voucher-edit:'+ctx.params.id,()=>{
    const v=get('glVouchers',ctx.params.id)||fail('凭证不存在',404),book=bookOf(v.bookId),b=ctx.body;checkVersion(v,b);
    if(v.status!=='draft'||v.sourceKey)fail('只能修改手工凭证草稿');
    const p=periodFor(book.id,date(b.date));v.periodId=p.period.id;v.date=p.date;v.lines=linesOf(book,b.lines);v.summary=str(b.summary,200);v.lastEditorId=ctx.user.id;v.version++;put('glVouchers',v);audit(ctx,'修改凭证草稿',v.no);return v;
  }),{perm:perm('edit')});
  route('DELETE','/api/accounting/vouchers/:id',ctx=>d.tx(()=>{
    const v=get('glVouchers',ctx.params.id)||fail('凭证不存在',404),b=ctx.body||{};
    if(b.version!=null&&v.version!==b.version)fail('凭证已变更，请刷新后重试',409);
    if(v.reversesId||v.kind==='reversal')fail('反向冲回凭证草稿不能直接删除，请走作废流程以解除原凭证关联',409);
    if(v.status!=='draft'||v.sourceKey)fail('只能删除普通手工凭证草稿，已审核/已记账/业务生成凭证请走反审核或冲回流程',409);
    d.del('glVouchers',v.id);audit(ctx,'删除凭证草稿',v.no);return {ok:true,id:v.id,no:v.no};
  }),{perm:perm('edit')});
  route('GET','/api/accounting/vouchers/:id/source',ctx=>{
    const v=get('glVouchers',ctx.params.id)||fail('凭证不存在',404);
    return {voucherNo:v.no,sourceKey:v.sourceKey,event:v.sourceEventId?get('glEvents',v.sourceEventId):null,reversesId:v.reversesId||''};
  },{perm:perm('view')});
  route('POST','/api/accounting/vouchers/:id/actions/:action',ctx=>request(ctx,'gl-voucher-action:'+ctx.params.id+':'+ctx.params.action,()=>{
    const v=get('glVouchers',ctx.params.id)||fail('凭证不存在',404),book=bookOf(v.bookId),b=ctx.body,a=ctx.params.action;checkVersion(v,b);
    const addTrail=(action,note='')=>{v.auditTrail=[...(v.auditTrail||[]),{action,by:ctx.user.name,byId:ctx.user.id,at:new Date().toISOString(),...(note?{note}:{}) }].slice(-50);};
    if(a==='reverse'){
      if(v.status!=='posted'||v.reversedBy)fail('只能冲回尚未冲回的已记账凭证');if(!str(b.reason,500))fail('请填写冲回原因');
      const r=makeVoucher(ctx,book,{date:b.date||today(),originalDate:v.date,kind:'reversal',reversesId:v.id,sourceKey:v.sourceKey,sourceEventId:v.sourceEventId,summary:str(b.reason,200),adjust:true,lines:v.lines.map(l=>({...l,debitCents:l.creditCents,creditCents:l.debitCents}))});v.reversedBy=r.id;addTrail('reverse',str(b.reason,120));v.version++;put('glVouchers',v);return r;
    }
    if(a==='approve'){if(v.status!=='draft')fail('只有草稿可审核');if(book.independentReview&&(v.creatorId===ctx.user.id||v.lastEditorId===ctx.user.id))fail('请由其他审核人审核（制单人及最后修改人不能自行审核）',403);linesOf(book,v.lines);v.status='approved';v.approverId=ctx.user.id;addTrail('approve');}
    else if(a==='unapprove'){if(v.status!=='approved')fail('只有已审核凭证可反审核',409);const period=get('glPeriods',v.periodId);if(period?.status==='closed')fail('所在会计期间已结账，不能反审核',409);v.status='draft';delete v.approverId;addTrail('unapprove',str(b.reason,120));}
    else if(a==='post'){if(v.sourceKey&&!v.reversesId){const latest=list('glEvents').filter(e=>e.sourceKey===v.sourceKey).sort((a,b)=>b.revision-a.revision)[0];if(latest&&latest.id!==v.sourceEventId)fail('来源已变化，请重新生成凭证',409);}if(v.status!=='approved')fail('先审核后记账');periodFor(book.id,v.date);linesOf(book,v.lines);v.status='posted';v.postedBy=ctx.user.id;v.postedAt=new Date().toISOString();addTrail('post');}
    else if(a==='unpost'){
      if(v.status!=='posted')fail('只有已记账凭证可反记账',409);
      if(v.reversedBy)fail('该凭证已生成反向冲回凭证，不能直接反记账',409);
      const period=get('glPeriods',v.periodId);if(!period||period.status!=='open')fail('所在会计期间已结账，请先由管理员按倒序反结账后再反记账',409);
      v.status='draft';delete v.postedBy;delete v.postedAt;delete v.approverId;addTrail('unpost',str(b.reason,120));
    }
    else if(a==='cancel'){
      if(!['draft','approved'].includes(v.status))fail('已记账不可作废，请冲回');v.status='cancelled';addTrail('cancel',str(b.reason,120));
      if(v.sourceEventId&&!v.reversesId){const mapping=get('glMappings',hash([book.id,v.sourceEventId]));if(mapping?.voucherId===v.id){mapping.status='pending';mapping.voucherId='';put('glMappings',mapping);}}
      if(v.reversesId){const original=get('glVouchers',v.reversesId);if(original?.reversedBy===v.id){delete original.reversedBy;original.version++;put('glVouchers',original);}}
    }
    else fail('未知凭证操作');
    v.version++;put('glVouchers',v);audit(ctx,'凭证'+a,v.no);return v;
  }),{perm:ctx=>perm(ctx.params.action==='approve'||ctx.params.action==='unapprove'?'audit':ctx.params.action==='post'||ctx.params.action==='unpost'?'post':'edit')(ctx)});
  function legacyReturnSale(o,i,index){
    const r=get('salesReturns',o.srcOrderId),l=(i.sourceLineId?r?.items.find(x=>x.lineId===i.sourceLineId):null)||r?.items[index];
    return l?l.price-(l.lineDiscount||0)/l.qty:undefined;
  }
  function legacyFreight(o){
    if(o.srcOrderKind!=='sales'||o.status!=='正常'||o.items.every(i=>i.tax))return null;
    const order=get('sales',o.srcOrderId);if(!order?.shippingFee)return null;
    const docs=list('stockDocs').filter(x=>x.srcOrderId===o.srcOrderId&&x.srcOrderKind==='sales'&&x.status==='正常').reverse();
    const n=docs.findIndex(x=>x.id===o.id);if(n<0)docs.push(o);
    const index=n<0?docs.length-1:n,total=order.items.reduce((a,i)=>a+i.qty,0),used=docs.slice(0,index).flatMap(d=>d.items).reduce((a,i)=>a+i.qty,0),qty=o.items.reduce((a,i)=>a+i.qty,0);
    const take=c=>m.portion(c,Math.min(total,used+qty),total)-m.portion(c,Math.min(total,used),total);
    return {gross:take(m.cents(order.shippingFee)),net:order.shippingTax?.netCents==null?null:take(order.shippingTax.netCents)};
  }
  // Apply an order deposit only against goods actually shipped. Allocate in stable
  // document order, so partial shipments never clear more than the cash received.
  function depositApplication(doc) {
    if (doc.srcOrderKind !== 'sales' || doc.status !== '正常') return 0;
    const order = get('sales', doc.srcOrderId); if (!order) return 0;
    const deposit = list('finance').filter(f => f.category === '销售定金' && f.ref === order.no).reduce((n,f) => n + m.cents(f.amount), 0);
    if (!deposit) return 0;
    const docs = list('stockDocs').filter(x => x.srcOrderKind === 'sales' && x.srcOrderId === order.id && x.status === '正常').reverse();
    let prior = 0;
    for (const x of docs) {
      const gross = x.items.reduce((n,i) => n + (i.tax?.grossCents ?? m.amount(i.qty, i.sale ?? order.items[i.sourceLine]?.price ?? 0)) + (i.tax?.freightGrossCents || 0), 0) + (legacyFreight(x)?.gross || 0);
      if (x.id === doc.id) return Math.max(0, Math.min(deposit, prior + gross) - Math.min(deposit, prior));
      prior += gross;
    }
    return 0;
  }
  function snapshot(col,o){
    if(col==='stockLogs')return {col,id:o.id,date:o.date,active:!o.voided&&o.qty!==0,qty:o.qty,cost:o.cost||0,wh:o.wh,projectId:o.projectId||'',kind:o.kind};
    if(col==='productionOrders')return {col,id:o.id,no:o.no,date:o.completedDate||o.issueDate||o.date,active:['生产中','已完成'].includes(o.status),projectId:o.projectId||'',wh:o.issueWh,extraCents:(o.costs?.externalCents||0)+(o.costs?.laborCents||0)+(o.costs?.overheadCents||0),expenseAllocatedCents:o.costs?.expenseAllocatedCents||0};
    if(col==='stockDocs')return {depositAppliedCents:depositApplication(o),col,id:o.id,no:o.no,date:o.date,active:o.status==='正常',dir:o.dir,type:o.type,misentryReversal:!!(o.misentryCorrection&&o.misentryCorrection.mode==='source_reversal_draft'),srcOrderKind:o.srcOrderKind||'',srcOrderId:o.srcOrderId||'',projectId:o.projectId||'',wh:o.wh,productionOrderId:o.productionOrderId||'',items:o.items.map((i,k)=>({productId:i.productId,qty:i.qty,price:i.price,sale:i.sale??(o.srcOrderKind==='salesReturn'?legacyReturnSale(o,i,k):undefined),sourceLine:i.sourceLine,tax:i.tax||null})),sourceParty:(()=>{const col={sales:'sales',purchase:'purchases',salesReturn:'salesReturns',purchaseReturn:'purchaseReturns'}[o.srcOrderKind];const source=col?get(col,o.srcOrderId):null;return source?{customerId:source.customerId,supplierId:source.supplierId}:{};})(),legacyFreight:legacyFreight(o),order:o.srcOrderKind==='sales'?get('sales',o.srcOrderId):null};
    if(col==='finance')return {currency:fx.finance(settings(),o),col,id:o.id,date:o.date,active:o.amount>0,nonCash:!!o.nonCash,amount:o.amount,type:o.type,category:o.category,account:o.account,method:o.method,ref:o.partyType?'':o.ref,partyType:o.partyType||'',partyId:o.partyId||'',exp:o.exp||'',advanceId:o.exp?get('expenses',o.exp)?.advanceId||'':'',sourceParty:(()=>{for(const [col,category,key]of [['sales','销售定金','customerId'],['sales','销售收款','customerId'],['salesReturns','销售退款','customerId'],['purchases','采购付款','supplierId'],['purchaseReturns','采购退款','supplierId']])if(o.category===category&&o.ref){const source=list(col).find(x=>x.no===o.ref);if(source)return {[key]:source[key]};}return {};})()};
    if(col==='expenses')return {col,id:o.id,no:o.no,date:o.date,active:['已批准','部分付款','已付款'].includes(o.status),amount:o.amount,lines:o.lines};
    if(col==='partyPayments'){
      const allocs=Array.isArray(o.appliedOrders)&&o.appliedOrders.length
        ? o.appliedOrders
        : (o.appliedOrderId?[{targetType:'order',orderId:o.appliedOrderId,amount:o.amount,date:o.date}]:[]);
      const openingAmount=allocs.filter(a=>a&&a.targetType==='opening').reduce((s,a)=>s+(+a.amount||0),0);
      const orderAmount=allocs.filter(a=>!a||a.targetType!=='opening').reduce((s,a)=>s+(+a.amount||0),0);
      const allocDates=allocs.map(a=>String(a?.date||'').slice(0,10)).filter(Boolean).sort();
      const effDate=String(o.lastAllocDate||'').slice(0,10)||(allocDates.length?allocDates[allocDates.length-1]:'')||o.date;
      const cur=o.currency||(o.partyType==='customer'?fx.sales(settings()):'CNY');
      return {currency:cur,col,id:o.id,date:effDate>=o.date?effDate:o.date,paymentDate:o.date,active:true,partyType:o.partyType,partyId:o.partyId,amount:+(orderAmount+openingAmount).toFixed(2),orderAmount:+orderAmount.toFixed(2),openingAmount:+openingAmount.toFixed(2)};
    }
    if(col==='acctTransfers')return {col,id:o.id,date:o.date,active:true,from:o.from,to:o.to,amount:o.amount};
  }
  function partyPaymentEventList(o){
    const payDate=String(o.date||'').slice(0,10);
    if(Array.isArray(o.allocEvents)&&o.allocEvents.length){
      return o.allocEvents.map((ev,idx)=>{
        const evDt=String(ev?.date||payDate).slice(0,10);
        return {
          id:String(ev?.id||'evt-'+idx),
          action:ev?.action==='unapply'?'unapply':'apply',
          targetType:ev?.targetType==='opening'?'opening':'order',
          amount:Math.max(0,+(Number(ev?.amount)||0).toFixed(2)),
          date:(evDt&&payDate&&evDt>=payDate)?evDt:(payDate||evDt),
        };
      }).filter(ev=>ev.amount>0.0001);
    }
    const allocs=Array.isArray(o.appliedOrders)&&o.appliedOrders.length
      ? o.appliedOrders
      : (o.appliedOrderId?[{id:'legacy-0',targetType:'order',orderId:o.appliedOrderId,amount:o.amount,date:payDate}]:[]);
    return allocs.map((a,idx)=>{
      const aDt=String(a?.date||payDate).slice(0,10);
      return {
        id:String(a?.id||'legacy-'+idx),
        action:'apply',
        targetType:a?.targetType==='opening'?'opening':'order',
        amount:Math.max(0,+(Number(a?.amount)||0).toFixed(2)),
        date:(aDt&&payDate&&aDt>=payDate)?aDt:(payDate||aDt),
      };
    }).filter(ev=>ev.amount>0.0001);
  }
  function partyPaymentEventSnapshot(o,ev){
    const cur=o.currency||(o.partyType==='customer'?fx.sales(settings()):'CNY');
    return {
      currency:cur,col:'partyPayments',id:o.id,eventId:ev.id,
      action:ev.action,targetType:ev.targetType,
      date:ev.date,paymentDate:o.date,
      active:!o.voided&&ev.amount>0.0001,
      partyType:o.partyType,partyId:o.partyId,
      amount:ev.amount,
      openingAmount:ev.targetType==='opening'?ev.amount:0,
      orderAmount:ev.targetType==='opening'?0:ev.amount,
      exchangeRate:o.exchangeRate??null,
    };
  }
  function emitGlEvent(sourceKey,s,latest){
    const prior=latest?latest.get(sourceKey):list('glEvents').filter(e=>e.sourceKey===sourceKey).sort((a,b)=>b.revision-a.revision)[0];
    const digest=hash(s);
    if(prior?.hash===digest||!prior&&!s.active)return;
    const evRec={id:uid(),sourceKey,revision:(prior?.revision||0)+1,hash:digest,date:s.date,snapshot:s,at:new Date().toISOString()};
    put('glEvents',evRec);
    if(latest)latest.set(sourceKey,evRec);
  }
  function capture(col,o,latest){
    if(!kinds.includes(col)||d.restoring()||!list('glBooks').length)return;
    // Carrier accruals and settlements are immutable facts. Changing the status
    // of a bill must never revise its original accrual, even after closing.
    if(col==='landedCostAdjustments' || (col==='finance' && o.freightSettlement)){
      const fee=col==='finance'?o.freightSettlement:o.receiptFreight;
      if(!fee?.carrierId)return;
      const cash=col==='finance', base=cash?o.baseCents:Math.abs(m.cents(o.delta));
      if(!base)return;
      emitGlEvent(col+':'+o.id,{col,id:o.id,no:cash?o.ref:o.no,date:o.date,active:true,
        carrierId:fee.carrierId,groupId:fee.groupId,base,php:fee.phpCents,
        ...(fee.payee==='supplier'?{supplierFreight:true}:{}),
        reverse:cash?o.type==='income':!!o.isReversal,
        ...(cash?{account:o.account}:{wh:o.wh,inventory:Math.abs(m.cents(o.inventoryDelta))})},latest);
      return;
    }
    if(col==='partyPayments'){
      const evs=partyPaymentEventList(o);
      for(const ev of evs){
        const s=partyPaymentEventSnapshot(o,ev);
        s.eventCurrency=s.currency;
        s.eventRate=o.exchangeRate??settings().currency?.cnyToPhp??null;
        emitGlEvent(`partyPayments:${o.id}:evt:${ev.id}`,s,latest);
      }
      return;
    }
    // Ordinary stock logs already have stockDocs events. Only standalone adjustments originate here.
    if(col==='stockLogs'&&!['手工入库','手工出库','盘点调整','盘盈','盘亏'].includes(o.kind))return;
    const s=snapshot(col,o);if(s.order){const x=s.order;s.order={id:x.id,no:x.no,currency:x.currency,customerId:x.customerId,shippingFee:x.shippingFee,shippingTax:x.shippingTax,items:x.items.map(i=>({qty:i.qty,price:i.price,lineDiscount:i.lineDiscount,tax:i.tax})),discount:x.discount};}
    const sourceKey=col+':'+o.id,prior=latest?latest.get(sourceKey):list('glEvents').filter(e=>e.sourceKey===sourceKey).sort((a,b)=>b.revision-a.revision)[0];
    const digest=hash(s);
    if(prior?.hash===digest||!prior&&!s.active)return;
    // Lock currency and rate at the business event, outside the revision hash.
    const parent=col==='stockDocs'&&o.srcOrderKind==='salesReturn'?get('salesReturns',o.srcOrderId):s.order;
    const salesDoc=col==='stockDocs'&&['sales','salesReturn'].includes(o.srcOrderKind);
    s.eventCurrency=parent?.currency||s.currency||(salesDoc?fx.sales(settings()):'CNY');
    s.eventRate=o.exchangeRate??parent?.exchangeRate??settings().currency?.cnyToPhp??null;
    if(salesDoc&&!parent?.currency&&settings().currency&&!settings().legacySalesPHP)s.reviewCurrency=true;
    if(col==='stockDocs'&&o.srcOrderKind==='outsource'&&o.dir==='in')s.feeCents=m.cents(get('outsourceOrders',o.srcOrderId)?.totalFee||0);
    const evRec={id:uid(),sourceKey,revision:(prior?.revision||0)+1,hash:digest,date:s.date,snapshot:s,at:new Date().toISOString()};
    put('glEvents',evRec);
    if(latest)latest.set(sourceKey,evRec);
  }
  function backfillSources(){
    const latest=new Map();
    for(const e of list('glEvents'))if(!latest.has(e.sourceKey)||latest.get(e.sourceKey).revision<e.revision)latest.set(e.sourceKey,e);
    for(const col of kinds)for(const o of list(col))capture(col,o,latest);
  }
  function beforeDelete(col,id){
    if(!kinds.includes(col))return;
    const baseKey=col+':'+id;
    const hasPosted=col==='partyPayments'
      ? list('glVouchers').some(v=>v.status==='posted'&&(v.sourceKey===baseKey||String(v.sourceKey||'').startsWith(baseKey+':')))
      : list('glVouchers').some(v=>v.sourceKey===baseKey&&v.status==='posted');
    if(hasPosted)fail('来源已有已记账凭证，不能删除，请走冲回流程',409);
  }
  function removed(col,old){
    if(!old||!kinds.includes(col))return;
    if(col==='partyPayments'){
      if(d.restoring()||!list('glBooks').length)return;
      const keys=new Set();
      for(const ev of partyPaymentEventList(old))keys.add(`partyPayments:${old.id}:evt:${ev.id}`);
      const baseKey=`partyPayments:${old.id}`;
      for(const e of list('glEvents'))if(e.sourceKey===baseKey||String(e.sourceKey||'').startsWith(baseKey+':'))keys.add(e.sourceKey);
      for(const k of keys){
        const cur=old.currency||(old.partyType==='customer'?fx.sales(settings()):'CNY');
        emitGlEvent(k,{currency:cur,col:'partyPayments',id:old.id,date:old.date,active:false,partyType:old.partyType,partyId:old.partyId,amount:0,openingAmount:0,orderAmount:0});
      }
      return;
    }
    capture(col,{...old,status:'已作废',voided:true,nonCash:true,amount:0,appliedOrders:[]});
  }
  function desired(book,s){
    if(!s.active)return [];
    if(s.reviewCurrency&&!settings().legacySalesPHP)fail('历史销售未标币种，请先在系统设置核对');
    if(!s.eventCurrency&&settings().currency&&s.col==='stockDocs'&&['sales','salesReturn'].includes(s.srcOrderKind)&&!s.order?.currency)
      fail('历史出入库事件缺少币种快照，请人工复核后处理');
    const converted=(cents,from,to)=>fx.convertCents(cents,from,to,settings(),s.eventRate||s.exchangeRate||0);
    const out=[],aux={...s.sourceParty,...(s.projectId?{projectId:s.projectId}:{}),...(s.wh?{warehouseId:s.wh}:{}),...(s.order?.customerId?{customerId:s.order.customerId}:{}),...(s.partyType==='customer'?{customerId:s.partyId}:s.partyType==='supplier'?{supplierId:s.partyId}:{})};
    const row=(role,debit,credit,a=aux,code,currency='CNY')=>{debit=converted(debit,currency,book.currency);credit=converted(credit,currency,book.currency);if(!debit&&!credit)return;out.push({subjectCode:code||book.rules[role]||fail('未配置核算科目：'+role),debitCents:debit,creditCents:credit,aux:a,summary:s.no||s.category||s.col});};
    const bank=(id)=>book.accountMap[id]||book.rules[get('accounts',id)?.kind==='现金'?'cash':'bank'];
    if(s.carrierId && (s.col==='landedCostAdjustments'||s.col==='finance')){
      const amount=book.currency==='PHP'?s.php:s.base;
      if(!Number.isSafeInteger(amount))fail('缺少物流费用发生日 PHP 汇率，请人工复核');
      const emit=(role,dr,cr,dimensions,code)=>row(role,s.reverse?cr:dr,s.reverse?dr:cr,dimensions,code,book.currency);
      const party={supplierId:s.carrierId};
      const liability=s.supplierFreight?'payable':'otherPayable';
      if(s.col==='finance'){
        emit(liability,amount,0,party);
        emit('bank',0,amount,{accountId:s.account},bank(s.account));
      }else{
        const [inventory,cogs]=m.split(amount,[s.inventory,s.base-s.inventory]);
        emit('inventory',inventory,0,aux);
        emit('cogs',cogs,0,aux);
        emit(liability,0,amount,party);
      }
      return out;
    }
    if(s.col==='productionOrders'){
      const capitalized=s.expenseAllocatedCents||0;if(capitalized>s.extraCents)fail('生产费用资本化金额超过额外成本');
      row('wip',s.extraCents,0);row('expense',0,capitalized);row('otherPayable',0,s.extraCents-capitalized);
    }else if(s.col==='stockLogs'){
      const amount=m.amount(Math.abs(s.qty),s.cost);
      row(s.qty>0?'inventory':'inventoryVariance',amount,0);row(s.qty>0?'inventoryVariance':'inventory',0,amount);
    }else if(s.col==='stockDocs'){
      const sale=['sales','salesReturn'].includes(s.srcOrderKind),purchase=['purchase','purchaseReturn'].includes(s.srcOrderKind),reverse=s.srcOrderKind.endsWith('Return');
      for(const i of s.items){
        const cost=m.amount(i.qty,i.price),tax=i.tax;
        if(sale||purchase){
          if(!tax&&book.legacyPolicy!=='grossAsNet'||tax?.netCents==null&&tax&&book.legacyPolicy!=='grossAsNet')fail('来源税务口径未明确，需核对税价或明确历史核算策略');
          const line=s.order?.items[i.sourceLine],gross=tax?.grossCents??(sale?m.amount(i.qty,i.sale??line?.price??0):cost),net=tax?.netCents??gross,taxAmt=gross-net;
          if(sale){const currency=s.order?.currency||s.eventCurrency||'CNY',cg=converted(gross,currency,book.currency),cn=converted(net,currency,book.currency),cc=converted(cost,'CNY',book.currency);const emit=(r,dr,cr)=>row(r,reverse?cr:dr,reverse?dr:cr,aux,undefined,book.currency);emit('receivable',cg,0);emit('revenue',0,cn);emit('outputTax',0,cg-cn);emit('cogs',cc,0);emit('inventory',0,cc);if(!reverse&&tax?.freightGrossCents){const fg=converted(tax.freightGrossCents,currency,book.currency),fn=converted(tax.freightNetCents??(book.legacyPolicy==='grossAsNet'?tax.freightGrossCents:fail('运费税务口径未明确')),currency,book.currency);emit('receivable',fg,0);emit('revenue',0,fn);emit('outputTax',0,fg-fn);}}
          else{const deductible=converted(tax?.deductibleCents||0,'CNY',book.currency),cg=converted(gross,'CNY',book.currency),inventory=cg-deductible;const emit=(r,dr,cr)=>row(r,reverse?cr:dr,reverse?dr:cr,aux,undefined,book.currency);emit('inventory',inventory,0);emit('inputTax',deductible,0);emit('payable',0,cg);}
         }else if(s.srcOrderKind==='repair'){
          row('cogs',cost,0);row('inventory',0,cost);
        }else if(s.srcOrderKind==='outsource'||['外协发料','外协入库'].includes(s.type)){
          if(s.dir==='out'){row('wip',cost,0);row('inventory',0,cost);}
          else{
            if(s.feeCents==null)fail('历史外协缺少加工费快照，请人工核对');
            const total=converted(cost,'CNY',book.currency),fee=converted(s.feeCents,'CNY',book.currency);
            row('inventory',total,0,aux,null,book.currency);row('wip',0,total-fee,aux,null,book.currency);row('payable',0,fee,aux,null,book.currency);
          }
        }else if(s.srcOrderKind==='grain'&&s.dir==='in'){
          row('inventory',cost,0);row('payable',0,cost);
        }else if(s.productionOrderId||s.type==='领料出库'||s.type==='生产入库'){row(s.dir==='out'?'wip':'inventory',cost,0);row(s.dir==='out'?'inventory':'wip',0,cost);}
        else if(s.misentryReversal||s.type==='误录冲销'){row('equity',cost,0);row('inventory',0,cost);}
        else{row(s.dir==='in'?'inventory':'expense',cost,0);row(s.dir==='in'?'equity':'inventory',0,cost);}
      }
      if(s.srcOrderKind==='sales'&&s.order?.shippingFee&&!s.items.every(i=>i.tax)){
        const gross=s.legacyFreight?.gross??0,net=s.legacyFreight?.net??(book.legacyPolicy==='grossAsNet'?gross:fail('运费税务口径未明确'));
        const currency=s.order?.currency||s.eventCurrency||'CNY',cg=converted(gross,currency,book.currency),cn=converted(net,currency,book.currency);row('receivable',cg,0,aux,undefined,book.currency);row('revenue',0,cn,aux,undefined,book.currency);row('outputTax',0,cg-cn,aux,undefined,book.currency);
      }
      if (s.depositAppliedCents) {
        const currency = s.order?.currency||s.eventCurrency||'CNY';
        row('preReceipt', s.depositAppliedCents, 0, aux, undefined, currency);
        row('receivable', 0, s.depositAppliedCents, aux, undefined, currency);
      }
    }else if(s.col==='finance'){
      const amount=converted(m.cents(s.amount),s.currency||fx.finance(settings(),s),book.currency),incoming=s.type==='income';
      const bookRow=(role,dr,cr,a=aux,code)=>row(role,dr,cr,a,code,book.currency);
      if(s.nonCash){
        if(s.category==='固定资产折旧'){bookRow('expense',amount,0);bookRow('accumDep',0,amount);}
        else if(s.exp&&s.advanceId){bookRow('otherPayable',amount,0);bookRow('advance',0,amount);}
        else fail('非现金流水缺少明确的核算来源');
        return out;
      }
      bookRow('bank',incoming?amount:0,incoming?0:amount,{accountId:s.account},bank(s.account));
      // Party-payment cash and its allocation are separate facts, even when collected against an order.
      let role=['农产品收购','外协加工费'].includes(s.category)?'payable':s.category==='销售定金'?'preReceipt':s.partyType==='customer'?'preReceipt':s.partyType==='supplier'?'prepay':s.category==='销售收款'?'receivable':s.category==='销售退款'?'receivable':s.category==='采购付款'?'payable':s.category==='采购退款'?'payable':s.exp?'otherPayable':s.category==='备用金发放'?'advance':incoming?'revenue':'expense';
      bookRow(role,incoming?0:amount,incoming?amount:0,aux,book.categoryMap[s.category]);
    }else if(s.col==='expenses'){
      const amount=m.cents(s.amount);row('expense',amount,0);row('otherPayable',0,amount);
    }else if(s.col==='partyPayments'){
      const amount=m.cents(s.amount),currency=s.currency||(s.partyType==='customer'?fx.sales(settings()):'CNY');
      const isUnapply=s.action==='unapply';
      if(!isUnapply&&(s.openingAmount||0)>0.001){
        const role=s.partyType==='supplier'?'payable':'receivable';
        const subCode=book.rules[role]||fail('未配置核算科目：'+role);
        const side=s.partyType==='supplier'?'credit':'debit';
        const openCents=bookSubjectOpeningCents(book,subCode,side);
        if(openCents<=0)fail(`账簿「${book.name}」未录入${s.partyType==='supplier'?'应付账款':'应收账款'}（${subCode}）期初余额，请先在总账期初余额中核对录入后再生成期初核销凭证（系统不会自动补录期初）`);
        const cumOpenCents=cumulativeOpeningWriteoffCents(book,s.partyType);
        if(cumOpenCents>openCents)fail(`账簿「${book.name}」${s.partyType==='supplier'?'应付账款':'应收账款'}（${subCode}）期初余额不足（已录入 ${(openCents/100).toFixed(2)}，累计期初核销 ${(cumOpenCents/100).toFixed(2)}），请先核对总账期初余额`);
      }
      if(isUnapply){
        row(s.partyType==='supplier'?'prepay':'receivable',amount,0,aux,undefined,currency);
        row(s.partyType==='supplier'?'payable':'preReceipt',0,amount,aux,undefined,currency);
      }else{
        row(s.partyType==='supplier'?'payable':'preReceipt',amount,0,aux,undefined,currency);
        row(s.partyType==='supplier'?'prepay':'receivable',0,amount,aux,undefined,currency);
      }
    }else if(s.col==='acctTransfers'){
      const amount=m.cents(s.amount);row('bank',amount,0,{accountId:s.to},bank(s.to));row('bank',0,amount,{accountId:s.from},bank(s.from));
    }
    return out;
  }
  function deltaLines(want,posted){
    const map=new Map();for(const [rows,sign]of [[want,1],[posted,-1]])for(const l of rows){const aux=Object.fromEntries(Object.entries(l.aux||{}).sort(([a],[b])=>a.localeCompare(b))),key=JSON.stringify([l.subjectCode,aux]),r=map.get(key)||{subjectCode:l.subjectCode,aux,amount:0};r.amount+=sign*(l.debitCents-l.creditCents);map.set(key,r);}
    return [...map.values()].filter(r=>r.amount).map(r=>({subjectCode:r.subjectCode,aux:r.aux,debitCents:Math.max(0,r.amount),creditCents:Math.max(0,-r.amount)}));
  }
  route('GET','/api/accounting/books/:id/exceptions',ctx=>list('glMappings').filter(x=>x.bookId===bookOf(ctx.params.id).id&&x.status==='error'),{perm:perm('view')});
  route('POST','/api/accounting/books/:id/generate',ctx=>request(ctx,'gl-generate:'+ctx.params.id,()=>{
    const book=bookOf(ctx.params.id);
    if(!['CNY','PHP'].includes(book.currency))fail('此账簿币种仅支持手工凭证，自动核算请选择 CNY 或 PHP 账簿');
    backfillSources();
    const events=list('glEvents').filter(e=>e.date>=book.startDate).sort((a,b)=>a.date.localeCompare(b.date)||a.at.localeCompare(b.at)||a.revision-b.revision),result={created:0,skipped:0,errors:[]};
    const latest=new Map(),bySource=new Map();
    for(const e of events)latest.set(e.sourceKey,Math.max(latest.get(e.sourceKey)||0,e.revision));
    for(const v of list('glVouchers'))if(v.bookId===book.id){if(!bySource.has(v.sourceKey))bySource.set(v.sourceKey,[]);bySource.get(v.sourceKey).push(v);}
    // Track legacy posted partyPayments:<id> vouchers so upgraded per-event keys never double-post historical entries.
    const legacyCoveredByMapping=new Map();
    for(const mRec of list('glMappings')){
      if(mRec.bookId!==book.id||mRec.status!=='done'||!(mRec.legacyCoveredCents>0))continue;
      const hit=String(mRec.sourceKey||'').match(/^partyPayments:([^:]+):evt:/);
      if(hit)legacyCoveredByMapping.set(hit[1],(legacyCoveredByMapping.get(hit[1])||0)+Math.round(Number(mRec.legacyCoveredCents)||0));
    }
    const legacyPool=new Map();
    for(const [sk,vs] of bySource.entries()){
      const mLeg=String(sk||'').match(/^partyPayments:([^:]+)$/);
      if(!mLeg)continue;
      const ppId=mLeg[1];
      const postedVs=vs.filter(v=>v.status==='posted');
      if(!postedVs.length)continue;
      const ppRec=get('partyPayments',ppId);
      const targetRole=ppRec?.partyType==='supplier'?'payable':'preReceipt';
      const targetCode=book.rules?.[targetRole]||'';
      let netDr=0;
      for(const pv of postedVs)for(const l of pv.lines||[]){if(!targetCode||l.subjectCode===targetCode)netDr+=(l.debitCents-l.creditCents);}
      const alreadyCredited=legacyCoveredByMapping.get(ppId)||0;
      const remLegacy=netDr-alreadyCredited;
      if(remLegacy>0)legacyPool.set(ppId,{remCents:remLegacy,voucherId:postedVs[0].id});
    }
    for(const e of events){
      const id=hash([book.id,e.id]),old=get('glMappings',id);
      if(latest.get(e.sourceKey)>e.revision){if(old?.status!=='done')put('glMappings',{id,bookId:book.id,eventId:e.id,sourceKey:e.sourceKey,status:'superseded'});continue;}
      if(old?.status==='done'){result.skipped++;continue;}
      // Skip legacy umbrella partyPayments:<id> event when per-event keys already exist for that payment.
      const mLegBase=String(e.sourceKey||'').match(/^partyPayments:([^:]+)$/);
      if(mLegBase&&events.some(x=>x.sourceKey.startsWith(`partyPayments:${mLegBase[1]}:evt:`))){
        put('glMappings',{id,bookId:book.id,eventId:e.id,sourceKey:e.sourceKey,status:'superseded'});
        continue;
      }
      d.db.exec('SAVEPOINT gl_generate_event');
      try{
        let want=desired(book,e.snapshot);
        let legacyCoveredCents=0, legacyRefVoucherId='';
        const mEvt=String(e.sourceKey||'').match(/^partyPayments:([^:]+):evt:/);
        if(mEvt&&e.snapshot.active&&e.snapshot.action!=='unapply'){
          const pool=legacyPool.get(mEvt[1]);
          if(pool&&pool.remCents>0&&want.length){
            const evCents=want.reduce((mx,l)=>Math.max(mx,l.debitCents,l.creditCents),0);
            const cover=Math.min(pool.remCents,evCents);
            if(cover>0){
              legacyCoveredCents=cover;
              legacyRefVoucherId=pool.voucherId;
              if(cover>=evCents){
                want=[];
              }else{
                const remCents=evCents-cover;
                want=want.map(l=>({...l,debitCents:l.debitCents>0?remCents:0,creditCents:l.creditCents>0?remCents:0})).filter(l=>l.debitCents>0||l.creditCents>0);
              }
            }
          }
        }
        const posted=(bySource.get(e.sourceKey)||[]).filter(v=>v.status==='posted').flatMap(v=>v.lines),lines=deltaLines(want,posted);
        // Superseded unposted revisions cannot later be posted after a corrected source.
        for(const v of (bySource.get(e.sourceKey)||[]).filter(v=>!v.reversesId&&['draft','approved'].includes(v.status))){v.status='cancelled';v.version++;put('glVouchers',v);}
        let voucher;if(lines.length)voucher=makeVoucher(ctx,book,{date:e.date,originalDate:e.date,eventRate:e.snapshot.eventRate,adjust:true,kind:e.snapshot.active?'business':'adjustment',sourceKey:e.sourceKey,sourceEventId:e.id,summary:e.sourceKey,lines});
        if(legacyCoveredCents>0&&mEvt){const pool=legacyPool.get(mEvt[1]);if(pool)pool.remCents=Math.max(0,pool.remCents-legacyCoveredCents);}
        put('glMappings',{id,bookId:book.id,eventId:e.id,sourceKey:e.sourceKey,status:'done',voucherId:voucher?.id||legacyRefVoucherId||'',ruleVersion:book.version,...(legacyCoveredCents>0?{legacyCoveredCents}:{})});
        d.db.exec('RELEASE gl_generate_event');result.created+=voucher?1:0;
      }catch(error){
        d.db.exec('ROLLBACK TO gl_generate_event; RELEASE gl_generate_event');
        put('glMappings',{id,bookId:book.id,eventId:e.id,sourceKey:e.sourceKey,status:'error',message:error.message});result.errors.push({eventId:e.id,sourceKey:e.sourceKey,message:error.message});}
    }
    audit(ctx,'生成业务凭证',book.code);return result;
  }),{perm:perm('edit')});
  route('GET','/api/accounting/books/:id/report',ctx=>report(bookOf(ctx.params.id),ctx.query),{perm:perm('view')});
  function report(book,q){
    const from=q.get('from')||'',to=q.get('to')||'',code=q.get('subjectCode')||'';if(from)date(from);if(to)date(to);if(from&&to&&from>to)fail('期间不正确');
    let trialBalanceCents=0;const out=new Map(),detail=[];
    const obs=book.openingBalances&&typeof book.openingBalances==='object'?book.openingBalances:{};
    const subMapForOb=new Map(subjects(book.id).map(s=>[s.code,s.name]));
    for(const [sc,ob] of Object.entries(obs)){
      const net=(Math.round(Number(ob?.debitCents)||0))-(Math.round(Number(ob?.creditCents)||0));
      trialBalanceCents+=net;
      if(net===0||(code&&sc!==code))continue;
      out.set(sc,{subjectCode:sc,subjectName:subMapForOb.get(sc)||sc,openingCents:net,debitCents:0,creditCents:0,balanceCents:net});
    }
    for(const v of list('glVouchers').filter(v=>v.bookId===book.id&&v.status==='posted'&&(!to||v.date<=to)).sort((a,b)=>a.date.localeCompare(b.date)||a.no.localeCompare(b.no)))for(const l of v.lines){trialBalanceCents+=l.debitCents-l.creditCents;if(code&&l.subjectCode!==code)continue;const r=out.get(l.subjectCode)||{subjectCode:l.subjectCode,subjectName:l.subjectName,openingCents:0,debitCents:0,creditCents:0,balanceCents:0};if(from&&v.date<from)r.openingCents+=l.debitCents-l.creditCents;else{r.debitCents+=l.debitCents;r.creditCents+=l.creditCents;detail.push({...l,voucherId:v.id,voucherNo:v.no,date:v.date,sourceKey:v.sourceKey});}r.balanceCents=r.openingCents+r.debitCents-r.creditCents;out.set(l.subjectCode,r);}
    const rows=[...out.values()].sort((a,b)=>a.subjectCode.localeCompare(b.subjectCode)),pending=list('glVouchers').filter(v=>v.bookId===book.id&&['draft','approved'].includes(v.status)).length,errors=list('glMappings').filter(x=>x.bookId===book.id&&x.status==='error').length;
    const unprocessed=list('glEvents').filter(e=>e.date>=book.startDate&&(!get('glMappings',hash([book.id,e.id]))||get('glMappings',hash([book.id,e.id])).status==='pending')).length;
    return {unprocessed,trialBalanceCents,bookId:book.id,currency:book.currency,from,to,rows,detail,debitCents:rows.reduce((a,r)=>a+r.debitCents,0),creditCents:rows.reduce((a,r)=>a+r.creditCents,0),balanceCents:rows.reduce((a,r)=>a+r.balanceCents,0),pending,errors};
  }
  route('GET','/api/accounting/books/:id/statements',ctx=>statements(bookOf(ctx.params.id),ctx.query),{perm:perm('view')});
  function statements(book,q){
    const r=report(book,q),subMap=new Map(subjects(book.id).map(s=>[s.code,s]));
    const isSmall=book.standard==='small';
    const roleOf=code=>subMap.get(code)?.role||'';
    const isRev=c=>roleOf(c)==='revenue'||(!roleOf(c)&&(isSmall?/^5[013]|^6[013]/.test(c):/^6[013]/.test(c)));
    const isCost=c=>roleOf(c)==='cogs'||(!roleOf(c)&&(isSmall?/^54|^64/.test(c):/^64/.test(c)));
    const isExp=c=>roleOf(c)==='expense'||(!roleOf(c)&&(isSmall?/^5[678]|^6[678]/.test(c):/^6[678]/.test(c)));
    const isLiab=c=>['payable','preReceipt','otherPayable','inputTax','outputTax'].includes(roleOf(c))||(!roleOf(c)&&/^2/.test(c));
    const isEq=c=>roleOf(c)==='equity'||(!roleOf(c)&&/^[34]/.test(c));
    const isAsset=c=>['cash','bank','receivable','prepay','advance','inventory','accumDep','accumAmort','inventoryVariance','wip'].includes(roleOf(c))||(!roleOf(c)&&!isRev(c)&&!isCost(c)&&!isExp(c)&&!isLiab(c)&&!isEq(c)&&(isSmall?/^1/.test(c):/^[15]/.test(c)));
    const pick=(pred,fn)=>r.rows.filter(x=>pred(x.subjectCode)).map(x=>({code:x.subjectCode,name:x.subjectName,amountCents:fn(x)})).filter(x=>x.amountCents!==0);
    // 1. 利润表（本期发生额：收入贷-借，成本/费用借-贷）
    const revItems=pick(isRev,x=>x.creditCents-x.debitCents);
    const costItems=pick(isCost,x=>x.debitCents-x.creditCents);
    const expItems=pick(isExp,x=>x.debitCents-x.creditCents);
    const revenueCents=revItems.reduce((a,x)=>a+x.amountCents,0),costCents=costItems.reduce((a,x)=>a+x.amountCents,0),expenseCents=expItems.reduce((a,x)=>a+x.amountCents,0);
    const grossProfitCents=revenueCents-costCents,netProfitCents=grossProfitCents-expenseCents;
    // 2. 资产负债表（期末余额：资产借-贷，负债/权益贷-借，未分配利润=累计损益）
    const assets=pick(isAsset,x=>x.balanceCents);
    const liabilities=pick(isLiab,x=>-x.balanceCents);
    const equities=pick(isEq,x=>-x.balanceCents);
    const retainedCents=r.rows.filter(x=>isRev(x.subjectCode)||isCost(x.subjectCode)||isExp(x.subjectCode)).reduce((a,x)=>a-x.balanceCents,0);
    if(retainedCents!==0)equities.push({code:'4104',name:'未分配利润（本期及累计损益）',amountCents:retainedCents});
    const totalAssetsCents=assets.reduce((a,x)=>a+x.amountCents,0),totalLiabilitiesCents=liabilities.reduce((a,x)=>a+x.amountCents,0),totalEquityCents=equities.reduce((a,x)=>a+x.amountCents,0);
    // 3. 现金流量表（按已记账凭证中 1001/1002 货币资金科目发生额归类）
    const cashCodes=new Set(subjects(book.id).filter(s=>['cash','bank'].includes(s.role)||s.code.startsWith('1001')||s.code.startsWith('1002')).map(s=>s.code));
    const from=r.from,to=r.to;
    let openingCashCents=0,opInCents=0,opOutCents=0,invInCents=0,invOutCents=0,finInCents=0,finOutCents=0;
    const obsCash=book.openingBalances&&typeof book.openingBalances==='object'?book.openingBalances:{};
    for(const [sc,ob] of Object.entries(obsCash)){
      if(!cashCodes.has(sc))continue;
      openingCashCents+=(Math.round(Number(ob?.debitCents)||0))-(Math.round(Number(ob?.creditCents)||0));
    }
    for(const v of list('glVouchers').filter(v=>v.bookId===book.id&&v.status==='posted'&&(!to||v.date<=to))){
      const cashLines=v.lines.filter(l=>cashCodes.has(l.subjectCode));if(!cashLines.length)continue;
      const netCash=cashLines.reduce((a,l)=>a+l.debitCents-l.creditCents,0);
      if(from&&v.date<from){openingCashCents+=netCash;continue;}
      const others=v.lines.filter(l=>!cashCodes.has(l.subjectCode));
      if(!others.length)continue;
      // Only distribute the actual cash portion. Internal cash transfers cancel.
      const buckets=[0,0,0];
      for(const l of others){
        const k=l.subjectCode.startsWith('16')?1:isEq(l.subjectCode)||l.subjectCode.startsWith('20')?2:0;
        buckets[k]+=l.creditCents-l.debitCents;
      }
      for(const sign of [1,-1]){
        const amounts=buckets.map(n=>Math.max(0,n*sign)),sum=amounts.reduce((n,x)=>n+x,0);
        if(!sum)continue;
        const amount=Math.min(sum,cashLines.reduce((n,l)=>n+(sign>0?l.debitCents:l.creditCents),0));
        const paired=Math.min(amount-Math.max(0,sign*netCash),
          cashLines.reduce((n,l)=>n+(sign>0?l.creditCents:l.debitCents),0),
          buckets.reduce((n,x)=>n+Math.max(0,-x*sign),0));
        const actual=Math.max(0,sign*netCash)+Math.max(0,paired);
        const op=Math.round(actual*amounts[0]/sum),inv=Math.round(actual*(amounts[0]+amounts[1])/sum)-op;
        if(sign>0){opInCents+=op;invInCents+=inv;finInCents+=actual-op-inv;}
        else{opOutCents+=op;invOutCents+=inv;finOutCents+=actual-op-inv;}
      }
    }
    const netCashIncreaseCents=(opInCents-opOutCents)+(invInCents-invOutCents)+(finInCents-finOutCents);
    return {
      bookId:book.id,bookName:book.name,currency:book.currency,from,to,
      income:{revItems,costItems,expItems,revenueCents,costCents,grossProfitCents,expenseCents,netProfitCents},
      balance:{assets,liabilities,equities,totalAssetsCents,totalLiabilitiesCents,totalEquityCents,balanced:totalAssetsCents===totalLiabilitiesCents+totalEquityCents},
      cashflow:{openingCashCents,opInCents,opOutCents,opNetCents:opInCents-opOutCents,invInCents,invOutCents,invNetCents:invInCents-invOutCents,finInCents,finOutCents,finNetCents:finInCents-finOutCents,netCashIncreaseCents,endingCashCents:openingCashCents+netCashIncreaseCents}
    };
  }
  route('POST','/api/accounting/periods/:id/close',ctx=>request(ctx,'gl-close:'+ctx.params.id,()=>{
    const p=get('glPeriods',ctx.params.id)||fail('期间不存在',404),book=bookOf(p.bookId);checkVersion(p,ctx.body);if(p.status!=='open')fail('期间已关闭');
    if(list('glVouchers').some(v=>v.bookId===book.id&&v.periodId===p.id&&['draft','approved'].includes(v.status)))fail('期间存在未记账凭证',409);
    for(const e of list('glEvents').filter(e=>e.date>=book.startDate&&e.date<=p.end)){const map=get('glMappings',hash([book.id,e.id]));if(!map||!['done','superseded'].includes(map.status))fail('存在待生成或异常业务事件',409);}
    const r=report(book,new URLSearchParams({to:p.end}));if(r.balanceCents!==0)fail('试算不平衡',409);
    p.status='closed';p.version++;p.closedBy=ctx.user.id;p.closedAt=new Date().toISOString();put('glPeriods',p);audit(ctx,'期间结账',book.code+' '+p.end);return p;
  }),{perm:perm('close')});
  route('POST','/api/accounting/periods/:id/unclose',ctx=>request(ctx,'gl-unclose:'+ctx.params.id,()=>{
    if(ctx.user.role!=='admin')fail('反结账仅限管理员操作',403);
    const p=get('glPeriods',ctx.params.id)||fail('期间不存在',404),book=bookOf(p.bookId);checkVersion(p,ctx.body);
    if(p.status!=='closed')fail('当前期间未结账，无需反结账',409);
    const laterClosed=list('glPeriods').find(x=>x.bookId===book.id&&x.status==='closed'&&x.start>p.end);
    if(laterClosed)fail(`请按倒序反结账：后续期间 ${laterClosed.start}～${laterClosed.end} 仍处于已结账状态`,409);
    p.status='open';p.version++;p.reopenedBy=ctx.user.id;p.reopenedAt=new Date().toISOString();put('glPeriods',p);
    audit(ctx,'期间反结账',`${book.code} ${p.start}～${p.end}${ctx.body?.reason?' · '+str(ctx.body.reason,120):''}`);return p;
  }),{admin:true});
  function assertDateNotInClosedPeriod(docDate, label = '业务日期') {
    const dt = date(docDate);
    const books = list('glBooks').filter(b => b.enabled !== false);
    if (!books.length) return;
    const allPeriods = list('glPeriods');
    for (const book of books) {
      const closed = allPeriods.find(p => p.bookId === book.id && p.status === 'closed' && p.start <= dt && p.end >= dt);
      if (closed) {
        fail(`所选${label}（${dt}）所在会计期间（${closed.start} 至 ${closed.end}，账簿「${book.name}」）已结账关闭，禁止回填历史期间；请选择开放期间日期`, 409);
      }
    }
  }
  function bookSubjectOpeningCents(book,subjectCode,side){
    const obs=book.openingBalances&&typeof book.openingBalances==='object'?book.openingBalances:{};
    const ob=obs[subjectCode]||{};
    let dr=Math.round(Number(ob.debitCents)||0),cr=Math.round(Number(ob.creditCents)||0);
    for(const v of list('glVouchers')){
      if(v.bookId!==book.id||v.status!=='posted'||v.kind!=='opening')continue;
      for(const l of v.lines||[]){
        if(l.subjectCode!==subjectCode)continue;
        dr+=Math.round(Number(l.debitCents)||0);
        cr+=Math.round(Number(l.creditCents)||0);
      }
    }
    return side==='credit'?(cr-dr):(dr-cr);
  }
  function cumulativeOpeningWriteoffCents(book,partyType){
    let total=0;
    for(const p of list('partyPayments')){
      if(p.partyType!==partyType)continue;
      const allocs=Array.isArray(p.appliedOrders)?p.appliedOrders:[];
      const openAmt=allocs.filter(a=>a&&a.targetType==='opening').reduce((s,a)=>s+(+a.amount||0),0);
      if(openAmt<=0.001)continue;
      const pCur=p.currency||(partyType==='customer'?fx.sales(settings()):'CNY');
      try{total+=fx.convertCents(m.cents(openAmt),pCur,book.currency,settings(),p.exchangeRate||0);}
      catch{total+=m.cents(openAmt);}
    }
    return total;
  }
  function openingGlWarnings(partyType){
    const books=list('glBooks').filter(b=>b.enabled!==false);
    if(!books.length)return [];
    const role=partyType==='supplier'?'payable':'receivable';
    const side=partyType==='supplier'?'credit':'debit';
    const label=partyType==='supplier'?'应付账款':'应收账款';
    const out=[];
    for(const book of books){
      const subCode=book.rules?.[role]||'';
      if(!subCode){out.push(`总账账簿「${book.name}」未配置${label}对应科目，生成凭证前请先检查科目映射。`);continue;}
      const openCents=bookSubjectOpeningCents(book,subCode,side);
      const cumCents=cumulativeOpeningWriteoffCents(book,partyType);
      if(openCents<=0){
        out.push(`总账账簿「${book.name}」尚未录入${label}（${subCode}）期初余额；系统不会自动补录期初或造凭证，请核对后再生成凭证。`);
      }else if(cumCents>openCents){
        out.push(`总账账簿「${book.name}」${label}（${subCode}）期初余额（${(openCents/100).toFixed(2)}）小于累计期初核销额（${(cumCents/100).toFixed(2)}），请先核对总账期初。`);
      }
    }
    return out;
  }
  function isDateInClosedPeriod(docDate){
    if(!docDate)return false;
    const dt=date(docDate);
    const books=list('glBooks').filter(b=>b.enabled!==false);
    if(!books.length)return false;
    const allPeriods=list('glPeriods');
    for(const book of books){
      if(allPeriods.some(p=>p.bookId===book.id&&p.status==='closed'&&p.start<=dt&&p.end>=dt))return true;
    }
    return false;
  }
  function validateRestore(){for(const v of list('glVouchers')){const book=bookOf(v.bookId);const period=get('glPeriods',v.periodId);if(!period||period.bookId!==book.id||v.date<period.start||v.date>period.end)fail('备份凭证期间关联无效');const dr=v.lines.reduce((a,l)=>a+BigInt(l.debitCents),0n),cr=v.lines.reduce((a,l)=>a+BigInt(l.creditCents),0n);if(dr!==cr||v.lines.some(l=>!Number.isSafeInteger(l.debitCents)||!Number.isSafeInteger(l.creditCents)||l.debitCents<0||l.creditCents<0||!(l.debitCents>0^l.creditCents>0)||!subjects(book.id).some(s=>s.code===l.subjectCode)))fail('备份凭证借贷或科目无效');}}
  if(list('glBooks').length)d.tx(backfillSources);
  return {capture,beforeDelete,removed,validateRestore,assertDateNotInClosedPeriod,isDateInClosedPeriod,openingGlWarnings,bookSubjectOpeningCents};
};
