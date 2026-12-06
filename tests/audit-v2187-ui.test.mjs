import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const html=fs.readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
const extract=(start,end)=>{const a=html.indexOf(start),b=html.indexOf(end,a);assert.ok(a>=0&&b>a,start);return html.slice(a,b);};
const esc=x=>String(x??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('"','&quot;');
test('P2-09/10 payment UI preserves partial amount and reuses identical receipt key after a lost response',async()=>{
 const nodes=Object.fromEntries(['opAmt','opDisc','opRound','opDate','opAcct','opNote','opSummary','opImgs','opImgPrev','opSave'].map(id=>['#'+id,{value:'',textContent:'',disabled:false}]));Object.assign(nodes['#opAmt'],{value:'100'});const calls=[];
 const ctx=vm.createContext({$:s=>nodes[s],kind:'sales',o:{no:'SO'},C:{payWord:'收款',src:false},url:'/api/orders/sales/s',unpaidOf:()=>100,crypto:{},uid:()=> 'lan-receipt-key',money:String,modalHead:()=>'',openModal(){},today:()=> '2026-12-02',acctOpts:()=>[],acctDefault:()=>'',esc,ic:()=>'',toast(){},api:async(m,u,b)=>{calls.push(b);if(calls.length===1)throw Error('response lost');return{};},reload:async()=>{},closeModal(){},render(){}});
 const code=extract('    const unpaid = unpaidOf(kind, o);','\n}\n\n/* ================= 页面：物流运费');await vm.runInContext('(async()=>{'+code.slice(0,code.lastIndexOf('\n  }'))+'})()',ctx);
 nodes['#opAmt'].value='30';nodes['#opAmt'].oninput();nodes['#opDisc'].value='1';nodes['#opDisc'].oninput();assert.equal(nodes['#opAmt'].value,'30');nodes['#opRound'].onclick();assert.equal(nodes['#opAmt'].value,'30');nodes['#opDisc'].value='1';nodes['#opDisc'].oninput();await nodes['#opSave'].onclick();await nodes['#opSave'].onclick();assert.equal(calls.length,2);assert.equal(calls[0].amount,30);assert.equal(calls[0].payKey,calls[1].payKey);assert.equal(calls[0].discount,1);
});
test('P2-03 self leave form offers no other employees, payroll or approval controls',()=>{
 let form,list;const body={innerHTML:'',addEventListener(){}},button={};const ctx=vm.createContext({db:{employees:[{id:'e',name:'其他人'}],leaves:[{id:'l',creatorId:'me',empName:'本人',status:'待审批'}]},ME:{id:'me',name:'本人'},toolbar:()=>'',ic:()=>'',mountList:(k,v)=>list=v,can:()=>false,esc,badge:String,$:()=>button,formModal:f=>form=f,today:()=> '2026-12-02',mutate(){}});
 vm.runInContext(extract('function renderLeaves(','function pageEmployees()'),ctx);ctx.renderLeaves(body,true);button.onclick();assert.ok(form.fields.some(x=>x.n==='empName'));assert.ok(!form.fields.some(x=>x.n==='empId'));assert.doesNotMatch(list.columns.at(-1).r(list.rows()[0]),/批准|驳回/);assert.match(html,/id:'myLeaves'.*mod:'hr'/);
});
test('P2-06/P3-06 repair quantities use auxiliary units and negative-stock purchase is explicit and opt-in',()=>{
 const ctx=vm.createContext({o:{parts:[{productId:'p',name:'配件',qty:24,uqty:2,unit:'箱',price:60,amount:120}]},editable:false,esc,money:String,db:{products:[]},byId:()=>({})});vm.runInContext(extract('  const partsHtml =','  const logsHtml =')+'result=partsHtml;',ctx);assert.match(ctx.result,/<td>箱<\/td><td class="num">2<\/td>/);assert.doesNotMatch(ctx.result,/<td>箱<\/td><td class="num">24<\/td>/);assert.match(html,/id="rpAutoPo">允许负库存领料/);assert.doesNotMatch(html,/id="rpAutoPo" checked/);
});
test('P3-02 drawing action buttons match owner and independent reviewer rules; rejected owner can correct',async()=>{
 const versions=[{id:'own-draft',documentId:'d',fileId:'f',creatorId:'me',status:'草稿',revision:'A'},{id:'other-draft',documentId:'d',fileId:'f',creatorId:'other',status:'草稿',revision:'B'},{id:'own-review',documentId:'d',fileId:'f',creatorId:'me',status:'待审核',revision:'C'},{id:'other-review',documentId:'d',fileId:'f',creatorId:'other',status:'待审核',revision:'D'},{id:'rejected',documentId:'d',fileId:'f',creatorId:'me',status:'已驳回',revision:'E',rejectReason:'尺寸错误'}];const node={innerHTML:''};const ctx=vm.createContext({can:()=>true,ME:{id:'me'},api:async()=>({versions,documents:[{id:'d',title:'图'}],files:[{id:'f',name:'图.pdf',ext:'pdf'}]}),pmPageEpoch:1,pmSelected:'p',LS:{get:()=> 'token'},$:s=>s==='#pmExtras'?node:null,esc,pmUploadDialog(){}});vm.runInContext(extract('async function pmDocumentView(','function pmUploadDialog('),ctx);await ctx.pmDocumentView({project:{id:'p'}},1,'token');
 const row=id=>node.innerHTML.split('<tr>').find(x=>x.includes('data-pm-doc="'+id+'"'));assert.match(row('own-draft'),/data-mode="submit"/);assert.doesNotMatch(row('other-draft'),/data-mode="submit"/);assert.doesNotMatch(row('own-review'),/data-mode="publish"/);assert.match(row('other-review'),/data-mode="publish"/);assert.match(row('rejected'),/data-mode="revise"/);assert.match(row('rejected'),/尺寸错误/);
});
test('P3-03 calendar has direct dated entry and event detail actions with preserved selected date',()=>{
 const nodes={};const body={innerHTML:''},ui={calMonth:'2026-12'},logs=[{id:'l',date:'2026-12-02',task:'播种',plotName:'东地',crop:'稻',owner:'张三',areaMu:2}],calls=[];
 const ctx=vm.createContext({db:{farmLogs:logs,fieldPlots:[]},ui,ME:{},$:s=>nodes[s]??(nodes[s]={}),uniq:x=>[...new Set(x)],sum:(xs,f)=>xs.reduce((a,x)=>a+f(x),0),today:()=> '2026-12-02',monthKey:()=> '2026-12',esc,num:String,money:String,kpi:()=>'',ic:()=>'',modalHead:String,openModal:x=>calls.push(x),render:()=>vm.runInContext('farmLogEditor=(ids,date)=>calls.push(date)',ctx),calls});vm.runInContext(extract('let farmLogEditor=null;','function renderGrainSettle('),ctx);ctx.renderAgriCalendar(body);
 assert.match(body.innerHTML,/data-cal-day="2026-12-02"/);assert.match(body.innerHTML,/data-cal-log="l"/);ctx.farmLogOnDate('2026-12-20');assert.equal(calls.at(-1),'2026-12-20');ctx.farmLogDetail('l');assert.match(calls.at(-1),/播种/);
});
test('P3-04 farm material association offers more than 60 historical docs and attaches searchable select',()=>{
 const code=extract('    const outDocs =','    const tempEmps =');const docs=Array.from({length:85},(_,i)=>({id:String(i),dir:'out',status:'正常'})),ctx=vm.createContext({db:{stockDocs:docs}});vm.runInContext(code+'result=outDocs;',ctx);assert.equal(ctx.result.length,85);assert.match(html,/searchableSelect\('flStockDoc'\)/);
});
test('P3-05 printed sales receipt account follows actual batch payment allocations and excludes unrelated orders',()=>{
 const ctx=vm.createContext({full:{id:'sale-a',no:'SO-A'},db:{partyPayments:[{financeId:'f',appliedOrders:[{orderId:'sale-a',amount:10},{orderId:'sale-b',amount:10}]}],finance:[{id:'f',type:'income',ref:'SO-A、SO-B',account:'bank'},{id:'other',type:'income',ref:'SO-C',account:'wrong'}]},acctName:f=>f.account});vm.runInContext(extract('  const allocated =','  const configured=')+'result=accounts;',ctx);assert.equal(ctx.result,'bank');
});

test('P2-01 partial-return form keeps selected source and only fills actually fulfilled same-product lines',()=>{
 const order={id:'s',no:'SO',date:'2026-12-02',customerId:'c',status:'待发货',items:[{productId:'p',qty:2,fulfilledQty:0,price:10},{productId:'p',qty:2,fulfilledQty:1,price:20}]};
 const ctx=vm.createContext({db:{sales:[order],salesReturns:[],stockDocs:[]},S0:{db:'sales',partyKey:'customerId'},C:{db:'salesReturns',src:'sales',srcOk:['已发货','已完成']},draft:{items:[],srcId:'s'},o:null,order,lineDoneQty:(kind,s,i)=>i.fulfilledQty||0,prodOf:()=>({unit:'个'}),money:String,orderTotal:()=>60});
 vm.runInContext(extract('  const leftOf = s => {','  if (!o && srcOf())')+'fillFromSrc(order);result=draft.items;',ctx);assert.equal(ctx.result.length,1);assert.equal(ctx.result[0].srcLine,1);assert.equal(ctx.result[0].qty,1);
 vm.runInContext(extract('  const srcOpts = pid =>','  openModal(`${modalHead((o ?')+"result=srcOpts('c');",ctx);assert.match(ctx.result,/value="s" selected/);
});
