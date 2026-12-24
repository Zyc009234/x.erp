import {installCurrencyUI} from './helpers/currency-ui.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {setup,day} from './helpers/audit-v2182.mjs';
const html=fs.readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
function source(name){const start=html.search(new RegExp('^(?:async )?function '+name+'\\(','m'));assert.ok(start>=0,name);const rest=html.slice(start),next=rest.slice(1).search(/\n(?:function |async function |const [A-Za-z]|let [A-Za-z]|\/\* =)/);return next<0?rest:rest.slice(0,next+1);}
const extract=(a,b)=>html.slice(html.indexOf(a),html.indexOf(b,html.indexOf(a)));
const esc=x=>String(x??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const sum=(xs,f)=>xs.reduce((n,x)=>n+Number(f(x)||0),0),byId=(xs,id)=>xs.find(x=>x.id===id),money=n=>'¥'+Number(n).toFixed(2);
const product={id:'p',name:'现档案名称',sku:'P01',spec:'4平方',unit:'米',cost:98765.43,units:[{name:'卷',rate:100}]};
const job=()=>({id:'e',no:'GC20261204001',name:'水电安装<script>',date:'2026-12-04',wh:'w',customerId:'c',partyName:'甲方<客户>',creator:'制单人',status:'施工中',note:'现场完工后验收',stockDocNo:'CK001',items:[{productId:'p',productName:'铜芯电线快照',qty:200,price:2,unit:'卷',rate:100,uqty:2,uprice:200,amount:400,cost:999999}],labors:[{name:'安装人工',days:2,rate:300,amount:550,note:'包干价<确认>'}],miscs:[{name:'运输费',amount:50,note:'含装卸'}],matTotal:400,laborTotal:550,miscTotal:50,totalAmount:1000,discount:80,paid:300,payLogs:[{date:'2026-12-04',account:'现金',paid:300,discount:80,note:'首款<确认>',operator:'经办人'}]});
function context(extra={}){
 const c={esc,sum,byId,money,ORD:{},db:{settings:{company:'测试公司'},products:[product],customers:[{id:'c',name:'现客户',phone:'13800000000',contact:'李工',address:'工地地址'}],engJobs:[]},ME:{name:'打印员'},prefs:{},META:{defaultWh:'w'},prodOf:id=>id==='p'?product:{},lineQty:i=>i.uqty??i.qty,lineUnit:(i,p)=>i.unit||p.unit||'',linePrice:i=>i.uprice??i.price,whName:()=> '工程仓',multiWh:()=>true,can:()=>true,hasFeat:()=>true,fmtTime:()=> '2026-12-04 10:00',receiptBarcodeSvg:()=>'<svg>条码</svg>',batchText:()=>'',snText:()=>'',fmtPrice:n=>Number(n).toFixed(2),customDefs:()=>[],printHtml:(title,markup)=>c.printed={title,markup},...extra};vm.createContext(c);installCurrencyUI(c);
 vm.runInContext(extract('const PAPERS =','\nconst isReceiptPaper'),c);
 vm.runInContext(extract('const isReceiptPaper','\nconst C39'),c);
 vm.runInContext(extract('const SLIP_COLS =','// 当前生效的模板'),c);
 vm.runInContext(source('rmbUpper')+'\n'+source('slipTpl')+'\n'+source('engSlipItems')+'\n'+source('engSettlementHtml')+'\n'+source('slipData'),c);
 vm.runInContext(extract('// 普通销售单使用紧凑版式','\nconst printFoot'),c);
 vm.runInContext(extract('function preprintPageMetrics(','\n// 打印一份完整的 HTML'),c);
 return c;
}
const rows=markup=>[...markup.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].filter(x=>x[1].includes('data-col='));

test('engineering renderer prints stored material, labor and misc values including negotiated amounts, never inventory cost',()=>{
 const c=context(),o=job(),d=c.slipData('eng',o);assert.equal(d.items.length,3);assert.equal(d.items[0].qty,2);assert.equal(d.items[0].unit,'卷');assert.equal(d.items[0].price,200);assert.equal(d.items[0].amount,400);assert.equal(d.items[1].amount,550);assert.equal(d.items[1].price,300);assert.equal(d.items[0].p.name,'铜芯电线快照');
 const out=c.slipPagesHtml('eng',o,{showMoney:true,tpl:c.slipTpl('eng'),paper:'a4'});for(const text of ['工程结算单','GC20261204001','工程名称','水电安装&lt;script&gt;','甲方&lt;客户&gt;','工程仓','铜芯电线快照','安装人工','运输费','包干价&lt;确认&gt;','材料金额','¥400.00','¥550.00','¥50.00','工程总额','¥1000.00','优惠／抹零','¥80.00','应收净额','¥920.00','累计实收','¥300.00','待收余额','¥620.00','玖佰贰拾元整','现场完工后验收','CK001','收款记录','首款&lt;确认&gt;','经办人'])assert.ok(out.includes(text),text);assert.doesNotMatch(out,/<script>|999999|98765\.43/);assert.equal(rows(out).length,3);const totalRow=[...out.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].find(r=>r[1].includes('pp-lbl">合计'));assert.ok(totalRow);assert.doesNotMatch(totalRow[1],/<b>5<\/b>/);
});
test('engineering ordinary prints use stock-paper style with real rows only on A4 and needle half sheet',()=>{
 const c=context(),o=job();for(const paper of ['a4','a4l','half','full','a5']){const tpl=c.slipTpl('eng'),out=c.slipPagesHtml('eng',o,{showMoney:true,tpl,paper,minRows:12});assert.equal(rows(out).length,3,paper);assert.doesNotMatch(out,/<tr>(?:<td[^>]*>&nbsp;<\/td>)+<\/tr>/);c.printFrame(o.no,out,paper,tpl);assert.match(c.printed.markup,/border:1px solid #000/);assert.match(c.printed.markup,/SimSun/);assert.ok(c.printed.markup.includes('工程结算单'));}
});
test('engineering empty materials and fee-only documents print actual charges, missing legacy fields fall back safely',()=>{
 const c=context(),o={...job(),items:[],matTotal:0,totalAmount:600};let out=c.slipRender('eng',o,{showMoney:true,tpl:c.slipTpl('eng')});assert.equal(rows(out).length,2);assert.match(out,/安装人工/);assert.match(out,/运输费/);assert.doesNotMatch(out,/undefined|NaN|铜芯电线快照/);
 const legacy={id:'old',no:'GC-OLD',name:'历史工程',date:'2026-12-04',status:'已完工',items:[{productId:'missing',name:'历史材料',qty:2,price:3}],labors:[],miscs:[]};out=c.slipRender('eng',legacy,{showMoney:true,tpl:c.slipTpl('eng')});assert.match(out,/历史材料/);assert.match(out,/¥6.00/);assert.doesNotMatch(out,/undefined|NaN/);
});
test('engineering hide-money removes charge amounts, uppercase totals and receipt payment records across paper types',()=>{
 const c=context(),o=job();for(const paper of ['a4','half','pos58','pos80']){const out=c.slipPagesHtml('eng',o,{showMoney:false,tpl:c.slipTpl('eng'),paper});assert.match(out,/安装人工/);assert.match(out,/运输费/);assert.doesNotMatch(out,/data-col="(?:price|amount)"|¥|550\.00|400\.00|920\.00|玖佰贰拾|收款记录|首款/);}
});
test('engineering receipt and voided jobs retain all charge types, status and settlement balance',()=>{
 const c=context(),o={...job(),status:'已作废'};for(const paper of ['pos58','pos80','a4','half']){const out=c.slipPagesHtml('eng',o,{showMoney:true,tpl:c.slipTpl('eng'),paper});for(const text of ['作废','安装人工','运输费','应收净额','¥920.00','待收余额','¥620.00'])assert.ok(out.includes(text),paper+': '+text);assert.doesNotMatch(out,/NaN|undefined/);if(paper.startsWith('pos')){assert.match(out,/明细项数<\/span><span>3/);assert.doesNotMatch(out,/合计数量/);}}
});
test('engineering preprint pagination includes fees once and prints full settlement only on final page',()=>{
 const c=context(),o=job(),tpl={...c.slipTpl('eng'),preprint:true,pageRows:2},out=c.slipPagesHtml('eng',o,{showMoney:true,tpl,paper:'half'}),pages=out.split('<div class="page">').slice(1);assert.equal(pages.length,2);assert.equal(pages[0].includes('铜芯电线快照'),true);assert.equal(pages[0].includes('安装人工'),true);assert.equal(pages[1].includes('运输费'),true);assert.equal((out.match(/安装人工/g)||[]).length,1);assert.equal((out.match(/工程总额/g)||[]).length,1);assert.equal(pages[0].includes('eng-settlement'),false);assert.equal(pages[1].includes('¥920.00'),true);assert.deepEqual(pages.map(p=>rows(p).length),[2,2]);
});
test('engineering template columns/title are independent of outbound templates and sample has real engineering shape',()=>{
 const c=context();c.db.settings.printTpl={out:{title:'出库原模板'},eng:{title:'安装结算',cols:[{k:'name',on:true,label:'项目名称'},{k:'amount',on:true}]}};const out=c.slipRender('eng',job(),{showMoney:true,tpl:c.slipTpl('eng')});assert.match(out,/安装结算/);assert.match(out,/项目名称/);assert.doesNotMatch(out,/出库原模板/);vm.runInContext(source('sampleDoc'),c);c.today=()=> '2026-12-04';const sample=c.sampleDoc('eng');assert.match(sample.no,/^GC/);assert.ok(sample.labors.length);assert.ok(sample.miscs.length);
});
test('engineering list and detail expose print only with inv.print; detail uses shared preview and preference controls',()=>{
 const nodes=new Map(),node=s=>{if(!nodes.has(s))nodes.set(s,{innerHTML:'',addEventListener(){}});return nodes.get(s);};let allowed=true,modal='',cfg;const c=context({$:node,closeModal(){},openModal:x=>modal=x,modalHead:s=>s,badge:s=>esc(s),ic:()=>'',tplPickHtml:()=>'<select id="engTpl"></select>',can:()=>allowed,pageHead:()=>'',kpi:()=>'',toolbar:()=>'',moneyK:money,mountList:(_k,x)=>cfg=x,LS:{set(){}}});c.db.engJobs=[job()];vm.runInContext(source('pageEngJobs')+'\n'+source('engView'),c);c.pageEngJobs();assert.match(cfg.columns.at(-1).r(job()),/data-act="engPrint"/);c.engView('e');assert.match(modal,/data-act="engPrint"/);assert.match(modal,/id="engPaper"/);assert.match(modal,/id="engMoney"/);assert.match(modal,/运输费/);allowed=false;c.pageEngJobs();assert.doesNotMatch(cfg.columns.at(-1).r(job()),/engPrint/);c.engView('e');assert.doesNotMatch(modal,/data-act="engPrint"/);
});
test('engineering print action honors selected paper/template, count and money visibility and stops on denied or failed request',async()=>{
 const o=job(),calls=[],nodes={'#engPaper':{value:'half'},'#engTpl':{value:'chosen'},'#engPrintCount':{}},c=context({$:s=>nodes[s]||null,api:async(...a)=>{calls.push(a);return {printCount:2};},printFoot:(_k,n)=>'PRINT '+n,toast:m=>calls.push(m)});c.db.engJobs=[o];const actualTpl=c.slipTpl;c.slipTpl=(kind,id)=>{assert.equal(kind,'eng');assert.equal(id,'chosen');return actualTpl(kind);};vm.runInContext(source('engPrint'),c);await c.engPrint('e');assert.equal(calls[0][1],'/api/engjobs/e/print');assert.equal(o.printCount,2);assert.equal(nodes['#engPrintCount'].textContent,'已打印 2 次');assert.match(c.printed.markup,/PRINT 2/);assert.match(c.printed.markup,/待收余额/);c.prefs.slipMoney=false;await c.engPrint('e');assert.doesNotMatch(c.printed.markup,/¥620\.00|待收余额/);
 c.printed=null;c.api=async()=>{throw Error('无权打印');};await c.engPrint('e');assert.equal(c.printed,null);c.can=()=>false;const n=calls.length;await c.engPrint('e');assert.equal(calls.length,n+1);assert.equal(c.printed,null);
});
const init=async t=>{const h=await setup(t,false);await h.ok('PUT','/api/settings',{modules:['inventory','products','sales','purchase','parties','finance','engineering']});return h;};
test('engineering print endpoint increments only its own counter, audits and leaves stock, finance and fulfillment unchanged',async t=>{
 const h=await init(t),p=await h.product(),o=await h.ok('POST','/api/engjobs',{name:'安装工程',items:[{productId:p.id,qty:2,price:10}],labors:[{name:'人工',days:1,rate:20}],miscs:[{name:'运输',amount:5}]}),before=await h.data();const a=await h.ok('POST','/api/engjobs/'+o.id+'/print',{}),b=await h.ok('POST','/api/engjobs/'+o.id+'/print',{});assert.equal(a.printCount,1);assert.equal(b.printCount,2);const after=await h.data();for(const col of ['products','stockDocs','stockLogs','finance'])assert.deepEqual(after[col],before[col],col);assert.equal(after.engJobs.find(x=>x.id===o.id).totalAmount,o.totalAmount);assert.equal(after.engJobs.find(x=>x.id===o.id).status,'施工中');assert.ok((await h.ok('GET','/api/audit')).some(x=>x.action==='打印工程结算单'));
 await h.ok('POST','/api/engjobs/'+o.id+'/void',{});assert.equal((await h.ok('POST','/api/engjobs/'+o.id+'/print',{})).printCount,3);assert.equal((await h.admin('POST','/api/engjobs/missing/print',{})).status,404);
});
test('engineering print permission, customer scope and record visibility cannot be bypassed by knowing GC id',async t=>{
 const h=await init(t),owner=await h.user(['sales','inv.print']),other=await h.user(['sales','inv.print']),noPrint=await h.user(['sales']),printOnly=await h.user(['inv.print']),o=await h.ok('POST','/api/engjobs',{name:'私有工程',labors:[{name:'工',days:1,rate:10}]},owner.token),n=await h.ok('POST','/api/engjobs',{name:'无打印权',miscs:[{name:'杂费',amount:5}]},noPrint.token);
 assert.equal((await h.ok('POST','/api/engjobs/'+o.id+'/print',{},owner.token)).printCount,1);for(const [id,user]of [[o.id,other],[o.id,printOnly],[n.id,noPrint]])assert.equal((await h.admin('POST','/api/engjobs/'+id+'/print',{},user.token)).status,403);assert.equal((await h.admin('POST','/api/engjobs/'+o.id+'/print',{},null)).status,401);assert.equal((await h.data()).engJobs.find(x=>x.id===o.id).printCount,1);
});
test('engineering print templates save/reload through existing template API without changing outbound settings',async t=>{
 const h=await init(t),tpl={title:'工程结算明细',font:'song',paper:'half',meta:{no:true,project:true,party:true},cols:[{k:'category',on:true},{k:'name',on:true},{k:'amount',on:true}]};await h.ok('PUT','/api/settings/print',{kind:'out',tpl:{...tpl,title:'出库模板'}});await h.ok('PUT','/api/settings/print',{kind:'eng',tpl});const d=await h.data();assert.equal(d.settings,undefined);const data=await h.ok('GET','/api/data');assert.equal(data.settings.printTpl.eng.title,'工程结算明细');assert.equal(data.settings.printTpl.eng.paper,'half');assert.equal(data.settings.printTpl.out.title,'出库模板');
});
