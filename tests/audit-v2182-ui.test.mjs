import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const html=fs.readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
const extract=(start,end)=>{const a=html.indexOf(start),b=html.indexOf(end,a);assert.ok(a>=0&&b>a,start);return html.slice(a,b);};
test('P2-26 actual invoice party/direction handlers clear stale tax ID and counterparty data',()=>{
 const nodes=Object.fromEntries(['ivPartyName','ivTaxId','ivDir','ivPartyId','ivOrder','ivStatus'].map(k=>['#'+k,{value:'',innerHTML:''}]));
 const ctx=vm.createContext({$:s=>nodes[s],refreshOrderSearch:()=>{},showPartyInvInfo:()=>{},partyListHtml:()=>'',orderOptsFor:()=>'',statusOpts:()=>['待收票']});
 vm.runInContext(extract('  const applyParty = p => {',"  $('#ivPartyId').onchange"),ctx);
 vm.runInContext("applyParty({name:'A',taxId:'A-TAX'});applyParty({name:'B'});",ctx);assert.equal(nodes['#ivPartyName'].value,'B');assert.equal(nodes['#ivTaxId'].value,'');
 vm.runInContext(extract("  $('#ivDir').onchange = () => {",'  const showPartyInvInfo'),ctx);
 vm.runInContext("applyParty({name:'A',taxId:'A-TAX'});",ctx);nodes['#ivDir'].value='in';nodes['#ivDir'].onchange();
 assert.equal(nodes['#ivPartyName'].value,'');assert.equal(nodes['#ivTaxId'].value,'');assert.equal(nodes['#ivOrder'].value,'');
});

test('P2-33 record actions survive list replacement after filtering and pagination',()=>{
 for(const [key,attribute]of [['glVouchers','data-gl-view'],['purchaseRequests','data-pr-view']]){
  const opened=[],container={innerHTML:'page 1',contains:b=>b.inside};
  const ctx=vm.createContext({document:{getElementById:id=>{assert.equal(id,'list-'+key);return container;}}});vm.runInContext(extract('function bindRecordList(', 'function renderList('),ctx);
  ctx.bindRecordList(key,attribute,[{id:'a'},{id:'b'}],row=>opened.push(row.id));
  const click=id=>container.onclick({target:{closest:selector=>{assert.equal(selector,'['+attribute+']');return {inside:true,getAttribute:()=>id};}}});
  click('a');container.innerHTML='filtered page 2';click('b');container.innerHTML='search again';click('a');assert.deepEqual(opened,['a','b','a']);
  container.onclick({target:{closest:()=>null}});assert.equal(opened.length,3);
 }
});

test('P2-29 business date follows server timezone/clock across midnight regardless of browser clock',()=>{
 let elapsed=0;class SkewedDate extends Date{constructor(...args){super(...(args.length?args:['2031-01-01T12:00:00Z']));}}
 const ctx=vm.createContext({Date:SkewedDate,Intl,performance:{now:()=>elapsed}});vm.runInContext(extract('const pad = n =>', 'const uid ='),ctx);
 vm.runInContext("syncBusinessClock({serverTime:'2026-12-01T23:59:00Z',timeZone:'UTC'});result=today();",ctx);assert.equal(ctx.result,'2026-12-01');
 elapsed=120000;vm.runInContext('result=today();',ctx);assert.equal(ctx.result,'2026-12-02');
 vm.runInContext("syncBusinessClock({serverTime:'2026-12-01T20:00:00Z',timeZone:'Asia/Shanghai'});result=today();",ctx);assert.equal(ctx.result,'2026-12-02');
 vm.runInContext("syncBusinessClock({serverTime:'2026-12-02T01:00:00Z',timeZone:'America/Los_Angeles'});result=today();",ctx);assert.equal(ctx.result,'2026-12-01');
});

const esc=value=>String(value??'').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;');
test('P2-36 invoice and contract selection includes older than 200/80 orders and searches without losing the selected association',()=>{
 const sales=Array.from({length:250},(_,i)=>({id:'s'+i,no:'ORDER'+i,status:'待发货'}));
 const ctx=vm.createContext({db:{sales,salesReturns:[],purchases:[],purchaseReturns:[],grainDocs:[]},d0:{},esc,partyName:()=>'',money:()=>'',orderTotal:()=>1});
 vm.runInContext(extract('  const orderOptsFor = dir => {','  const statusOpts = dir =>')+"result=orderOptsFor('out');",ctx);assert.match(ctx.result,/sales\|s249/);
 vm.runInContext(extract('    const orderOpts = [','    if (c && c.orderId')+'result=orderOpts;',ctx);assert.ok(ctx.result.some(x=>x[0]==='sales|s249'));
 let input;const select={value:'a',options:[{value:'',textContent:'不关联'},{value:'a',textContent:'已选单'},{value:'b',textContent:'旧单249'},{value:'c',textContent:'其他'}],before:e=>input=e};
 const c=vm.createContext({esc,document:{getElementById:()=>select,createElement:()=>({setAttribute(){}})}});vm.runInContext(extract('function searchableSelect(','function invModal('),c);const refresh=c.searchableSelect('ivOrder');
 input.value='249';input.oninput();assert.match(select.innerHTML,/旧单249/);assert.match(select.innerHTML,/已选单/);assert.doesNotMatch(select.innerHTML,/其他/);assert.equal(select.value,'a');
 select.options=[{value:'x',textContent:'新方向采购单'}];refresh();select.value='';input.value='采购';input.oninput();assert.match(select.innerHTML,/采购单/);assert.doesNotMatch(select.innerHTML,/旧单/);
});

test('P2-40 dirty forms require discard confirmation; cancellation keeps edits, pristine and confirmed closes work',()=>{
 let value='original',closed=0,allow=false,prompts=0;
 const m={_dirtyBase:null,querySelector:()=>({}),querySelectorAll:()=>[{id:'field',name:'name',value,type:'text'}]};
 const ctx=vm.createContext({$:()=>m,closeModal:()=>closed++,confirm:()=>{prompts++;return allow;}});vm.runInContext(extract('function modalFormState(','function closeModal()'),ctx);
 m._dirtyBase=ctx.modalFormState(m);assert.equal(ctx.requestCloseModal(),true);assert.equal(prompts,0);
 value='edited';assert.equal(ctx.requestCloseModal(),false);assert.equal(closed,1);assert.equal(value,'edited');allow=true;assert.equal(ctx.requestCloseModal(),true);assert.equal(closed,2);assert.equal(prompts,2);
 value='original';assert.equal(ctx.requestCloseModal(),true);assert.equal(prompts,2);
 const listeners={};vm.runInContext(extract("$('#mask').addEventListener('mousedown'", "$('#gsearch').addEventListener"),vm.createContext({$:()=>({addEventListener:(k,f)=>listeners[k]=f}),document:{addEventListener:(k,f)=>listeners[k]=f},requestCloseModal:()=>closed++,closePicker:()=>false}));
 listeners.mousedown({target:{id:'mask'}});listeners.keydown({key:'Escape'});assert.equal(closed,5);
 const native=vm.createContext({window:{},$:()=>({classList:{contains:()=>true}}),closePicker:()=>false,requestCloseModal:()=>closed++});vm.runInContext(extract('  window.__xerpBack = () => {',"  $('#lBtn').insertAdjacentHTML('afterend'"),native);assert.equal(native.window.__xerpBack(),true);assert.equal(closed,6);
});

test('P3-44 multiselect shows named checkboxes, retains disabled original choices and reads arrays without option codes',()=>{
 const ctx=vm.createContext({esc});vm.runInContext(extract('function fieldHtml(','function formModal('),ctx);
 const field={n:'cf_m',l:'适用场景',type:'multiselect',opts:[['a','室内'],['old','户外（已停用，保留原值）']]};
 const out=ctx.fieldHtml(field,{cf_m:['old']});assert.match(out,/type="checkbox" name="cf_m" value="old" checked/);assert.match(out,/户外/);assert.doesNotMatch(out,/逗号|编码/);
 const checkboxes=[{value:'a',checked:true},{value:'old',checked:false}],el=checkboxes[0];ctx.document={querySelector:()=>el,querySelectorAll:()=>checkboxes};
 assert.deepEqual(JSON.parse(JSON.stringify(ctx.readForm([field]))),{cf_m:['a']});checkboxes[0].checked=false;assert.deepEqual(JSON.parse(JSON.stringify(ctx.readForm([field]))),{cf_m:[]});
});

test('P3-42 voucher review displays line summaries and all auxiliary names with escaping',()=>{
 let rendered='';const node={onclick:null,append(){}};
 const ctx=vm.createContext({esc,db:{customers:[{id:'c',name:'客户A'}],suppliers:[{id:'s',name:'供应商B'}],projects:[{id:'p',name:'项目C'}],accounts:[{id:'a',name:'银行D'}],warehouses:[{id:'w',name:'仓库E'}]},openModal:x=>rendered=x,modalHead:()=>'',money:x=>x,$:()=>node,glCan:()=>false});
 vm.runInContext(extract('function glAuxText(','async function glVoucherEdit(')+extract('function glVoucherView(','async function generateSalesContract('),ctx);
 ctx.glVoucherView({no:'JV',date:'2026-12-01',summary:'',status:'draft',lines:[{subjectCode:'1122',subjectName:'应收',debitCents:100,creditCents:0,summary:'行摘要<script>',aux:{customerId:'c',supplierId:'s',projectId:'p',accountId:'a',warehouseId:'w',department:'财务部'}}]});
 for(const name of ['客户A','供应商B','项目C','银行D','仓库E','财务部'])assert.ok(rendered.includes(name));assert.match(rendered,/行摘要&lt;script&gt;/);assert.doesNotMatch(rendered,/<script>/);
});

test('P3-45 batch voucher actions retain only failed selections, preserve versions and continue successful items',async()=>{
 const rows=[{id:'a',no:'A',status:'draft',version:1},{id:'b',no:'B',status:'draft',version:3},{id:'c',no:'C',status:'posted',version:5}],state={sel:new Set(['a','b','c'])},calls=[];let refresh=0;
 const ctx=vm.createContext({crypto:{randomUUID:()=>String(calls.length)},getState:()=>state,pageAccounting:async()=>refresh++,toast(){},api:async(method,url,body)=>{calls.push({method,url,body});if(url.includes('/b/'))throw Error('制单与审核不能为同一人');return {...rows[0],status:'approved',version:2};}});
 vm.runInContext(extract('async function glBulkAction(','function glVoucherView('),ctx);
 await assert.rejects(ctx.glBulkAction('approve',['a','b','c'],rows),/完成 1 张，失败 2 张/);assert.deepEqual([...state.sel],['b','c']);assert.equal(calls.length,2);assert.equal(calls[1].body.version,3);assert.equal(refresh,1);assert.equal(rows[0].status,'approved');
});

test('P3-46 generated or existing contracts navigate to their exact contract instead of only showing a toast',async()=>{
 for(const existing of [true,false]){
  let form,route;const ui={};const ctx=vm.createContext({db:{sales:[{id:'s',version:2}],contractTpls:[]},ui,crypto:{randomUUID:()=> 'key'},byId:(xs,id)=>xs.find(x=>x.id===id),api:async()=>({title:'合同'}),formModal:x=>form=x,$:()=>({}),mutate:async()=>({id:'contract-target',existing}),go:x=>route=x});
  vm.runInContext(extract('async function generateSalesContract(','async function pagePurchaseRequests('),ctx);await ctx.generateSalesContract('s');await form.onSubmit({newRevision:''});assert.equal(ui.ctOpenId,'contract-target');assert.equal(ui.ctTab,'list');assert.equal(route,'contracts');
 }
});

test('P3-43 configured multistage purchase request flow submits directly without forcing a single approver dialog',async()=>{
 const calls=[],ctx=vm.createContext({db:{settings:{purchaseRequestFlow:[{name:'主管',approvers:['a']},{name:'财务',approvers:['b','c'],mode:'any'}]}},crypto:{randomUUID:()=> 'key'},mutate:async(...args)=>calls.push(args),loadPeople:()=>{throw Error('must not reopen setup');},formModal:()=>{throw Error('must not force single approver');}});
 vm.runInContext(extract('async function purchaseRequestSubmit(','function purchaseRequestConvert('),ctx);await ctx.purchaseRequestSubmit({id:'request',version:4});assert.equal(calls[0][1],'/api/purchase-requests/request/actions/submit');assert.equal(calls[0][2].version,4);assert.equal(calls[0][2].steps,undefined);
});


test('P1-06 stock-document source import and save carry stable line identity through the real row builder',()=>{
 let drawn=0;const order={id:'o',no:'PO',items:[{lineId:'first',productId:'p',qty:2,price:5},{lineId:'second',productId:'p',qty:2,price:20}]},draft={items:[]};
 const ctx=vm.createContext({db:{purchases:[order],products:[{id:'p',unit:'个',dec:false}]},srcKind:'purchase',dir:'in',draft,$:()=>({}),byId:(xs,id)=>xs.find(x=>x.id===id),partyName:()=>'',itemsTotal:()=>50,lineLeftQty:(_,o,i)=>i.qty,rateOf:()=>1,blank:()=>({}),renderItems:()=>drawn++});
 vm.runInContext(extract('  const fillSource = id => {',"  if ($('#dType')) $('#dType').onchange")+"fillSource('o');",ctx);assert.equal(drawn,1);assert.deepEqual(draft.items.map(i=>[i.sourceLine,i.sourceLineId,i.price]),[[0,'first',5],[1,'second',20]]);
});
