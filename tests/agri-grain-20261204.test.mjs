import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {setup,key,day} from './helpers/audit-v2182.mjs';
const require=createRequire(import.meta.url),AG=require('../src/agri-grain.js');
const init=async t=>{const h=await setup(t,false);await h.ok('PUT','/api/settings',{modules:['inventory','products','sales','purchase','parties','finance','hr','agri','projects']});h.post=(url,b={},tok=h.token)=>h.ok('POST',url,{...b,idempotencyKey:key()},tok);h.bad=(url,b={},tok=h.token)=>h.admin('POST',url,{...b,idempotencyKey:key()},tok);h.stock=async p=>(await h.data()).products.find(x=>x.id===p.id);return h;};
const gr=(h,p,b={})=>h.ok('POST','/api/graindocs',{productId:p.id,farmerName:'粮农',grossWeight:100,unitPrice:3,weightUnit:'kg',grainType:'dry',...b});
const approve=(h,g,u,action='approve')=>h.post('/api/graindocs/'+g.id+'/approval',{version:g.version,action,reason:action==='reject'?'重量有误':''},u.token);
const image={name:'票据.png',data:'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j8ZkAAAAASUVORK5CYII='};
const pdf={name:'合同.pdf',data:'data:application/pdf;base64,'+Buffer.from('%PDF-1.4\n%%EOF').toString('base64')};
const order=(h,p,c,b={})=>h.post('/api/orders/sales',{partyId:c.id,date:day(),items:[{productId:p.id,qty:2,price:10}],...b});
const contract=(h,links,b={})=>h.post('/api/contracts/from-documents',{links,...b});

test('approval defaults on, separate approver posts inventory and deferred settlement exactly once',async t=>{
 const h=await init(t),p=await h.product({unit:'kg',stock:0}),u=await h.user(['grain.approve']);
 assert.deepEqual(await h.ok('GET','/api/agri-approval'),{farm:true,grain:true});
 const acct=(await h.data()).accounts[0],g=await gr(h,p,{payNow:100,account:acct.id});
 assert.equal(g.status,'待确认');assert.equal((await h.stock(p)).stock,0);assert.equal(g.paid,0);assert.equal((await h.data()).finance.length,0);
 assert.equal((await h.bad('/api/graindocs/'+g.id+'/approval',{version:g.version,action:'approve'})).status,403);
 assert.equal((await h.bad('/api/stockdocs/'+g.stockDocId+'/approve',{})).status,409);
 assert.equal((await h.bad('/api/graindocs/'+g.id+'/pay',{amount:100,account:acct.id})).status,409);
 const done=await approve(h,g,u);assert.equal(done.status,'正常');assert.equal(done.paid,100);assert.equal((await h.stock(p)).stock,100);assert.equal((await h.data()).finance.length,1);
 assert.equal((await h.bad('/api/graindocs/'+g.id+'/approval',{version:done.version,action:'approve'},u.token)).status,409);assert.equal((await h.stock(p)).stock,100);
});
test('grain rejection and void cannot later approve, edit and resubmit preserves default-on behavior',async t=>{
 const h=await init(t),p=await h.product({unit:'kg',stock:0}),u=await h.user(['grain.approve']),g=await gr(h,p);
 const no=await approve(h,g,u,'reject');assert.equal(no.status,'已驳回');assert.equal((await h.stock(p)).stock,0);
 const edit=await h.ok('PUT','/api/graindocs/'+g.id,{grossWeight:80});assert.equal(edit.approval.state,'pending');
 await approve(h,edit,u);assert.equal((await h.stock(p)).stock,80);
 const pending=await gr(h,p);await h.ok('POST','/api/graindocs/'+pending.id+'/void',{});
 assert.notEqual((await h.bad('/api/graindocs/'+pending.id+'/approval',{version:pending.version,action:'approve'},u.token)).status,200);assert.equal((await h.stock(p)).stock,80);
});
test('wet grain .02 per jin per excess moisture point, dry quantity and cost preserve value',async t=>{
 const h=await init(t),p=await h.product({unit:'kg',stock:0}),u=await h.user(['grain.approve']);
 const g=await gr(h,p,{grainType:'wet',moisture:20,stdMoisture:14});
 assert.equal(g.wetDeductionPerJin,.02);assert.equal(g.unitPrice,2.76);assert.equal(g.netWeight,100);assert.equal(g.totalAmount,276);assert.equal(g.stockQty,93.023);
 await approve(h,g,u);const x=await h.stock(p);assert.equal(x.stock,93.023);assert.ok(Math.abs(x.cost*x.stock-276)<.02);
 const manual=await gr(h,p,{grainType:'wet',moisture:20,wetUnitPrice:2.5,wetDeductionPerJin:.03});assert.equal(manual.totalAmount,250);assert.equal(manual.stockQty,93.023);
 const edit=await h.ok('PUT','/api/graindocs/'+manual.id,{moisture:18});assert.equal(edit.unitPrice,2.5);
 const dry=await gr(h,p,{grainType:'dry',moisture:20});assert.equal(dry.stockQty,100);assert.equal(dry.unitPrice,3);
});
test('wet unit conversion, invalid input, explicit approval-off and old untyped payload remain supported',async t=>{
 const h=await init(t),p=await h.product({unit:'kg',stock:0});await h.ok('PUT','/api/agri-approval',{farm:false,grain:false});
 const g=await gr(h,p,{weightUnit:'斤',grossWeight:200,grainType:'wet',unitPrice:1.5,moisture:20});assert.equal(g.totalAmount,276);assert.equal(g.stockQty,93.0235);assert.equal(g.status,'正常');
 for(const b of [{grainType:'x'},{moisture:100},{impurity:100},{unitPrice:.01,grainType:'wet',moisture:40},{wetDeductionPerJin:-1,grainType:'wet'}])assert.equal((await h.admin('POST','/api/graindocs',{productId:p.id,farmerName:'农户',grossWeight:100,unitPrice:3,weightUnit:'kg',...b})).status,400);
 const old=await gr(h,p,{grainType:undefined});assert.equal(old.status,'正常');
 const out=await gr(h,p,{dir:'out',grossWeight:10});assert.equal(out.status,'正常');assert.ok((await h.stock(p)).stock>0);
});
test('granular roles isolate fields, farm, grain, settlement and contracts; legacy agri does not grant approval',async t=>{
 const h=await init(t),p=await h.product({unit:'kg'}),field=await h.user(['field.view']),farm=await h.user(['farm.edit']),grain=await h.user(['grain.create']),pay=await h.user(['grain.pay']),legacy=await h.user(['agri']);
 assert.equal((await h.admin('POST','/api/graindocs',{productId:p.id,farmerName:'农',grossWeight:10,unitPrice:3},field.token)).status,403);
 assert.equal((await h.admin('POST','/api/farm-logs',{task:'播种'},grain.token)).status,403);
 assert.equal((await h.admin('POST','/api/field-plots',{name:'地块'},farm.token)).status,403);
 assert.equal((await h.admin('POST','/api/graindocs',{productId:p.id,farmerName:'农',grossWeight:10,unitPrice:3},pay.token)).status,403);
 const g=await h.ok('POST','/api/graindocs',{productId:p.id,farmerName:'农',grossWeight:10,unitPrice:3},grain.token);
 assert.equal((await h.bad('/api/graindocs/'+g.id+'/approval',{version:g.version,action:'approve'},legacy.token)).status,403);
 const df=(await h.ok('GET','/api/data',undefined,field.token)).data;assert.equal(df.grainDocs.length,0);assert.ok(!df.products.some(x=>x.id===p.id));
});
test('farm confirmation gates wages, and mixed-project batch conserves labor cost without mixing projects',async t=>{
 const h=await init(t),a=await h.ok('POST','/api/field-plots',{name:'稻田',project:'A',crop:'水稻',areaMu:1}),b=await h.ok('POST','/api/field-plots',{name:'麦田',project:'B',crop:'小麦',areaMu:2}),e=await h.ok('POST','/api/employees',{name:'临工',status:'临工'}),u=await h.user(['farm.approve','hr']);
 const r=await h.post('/api/farm-logs/batch',{plotIds:[a.id,b.id],task:'喷药',laborCount:2,laborHours:3,laborRate:10,laborEmpId:e.id,syncPayroll:true});assert.equal(r.count,2);assert.equal(r.records.reduce((n,x)=>n+x.laborCost,0),60);assert.deepEqual(r.records.map(x=>x.project),['A','B']);assert.equal((await h.data()).attendance.length,0);
 for(const f of r.records){assert.equal((await h.bad('/api/farm-logs/'+f.id+'/approval',{version:f.version,action:'approve'})).status,403);await h.post('/api/farm-logs/'+f.id+'/approval',{version:f.version,action:'approve'},u.token);}
 assert.equal((await h.data()).attendance.reduce((n,x)=>n+x.bonus,0),60);
 const empty=await h.post('/api/farm-logs/batch',{task:'检查农机'});assert.equal(empty.count,1);assert.equal(empty.records[0].status,'待确认');
});
test('common attachments support multiple images and PDF, authenticated original, cap, atomic validation and delete',async t=>{
 const h=await init(t),p=await h.product(),base='/api/document-files/products/'+p.id,b={files:[image,image,pdf],idempotencyKey:key()};
 const files=await h.ok('POST',base,b);assert.equal(files.length,3);assert.deepEqual(await h.ok('POST',base,b),files);assert.equal((await h.ok('GET',base)).files.length,3);
 const view=await fetch(h.base+base+'/'+files[0].id,{headers:{Authorization:'Bearer '+h.token}});assert.equal(view.status,200);assert.equal(view.headers.get('content-type'),'image/png');assert.ok((await view.arrayBuffer()).byteLength>0);
 assert.equal((await fetch(h.base+base+'/'+files[0].id)).status,401);
 assert.equal((await h.bad(base,{files:[image,{name:'假PDF',data:'data:application/pdf;base64,YmFk'}]})).status,400);assert.equal((await h.ok('GET',base)).files.length,3);
 await h.post(base,{files:[image,image,image]});assert.equal((await h.bad(base,{files:[image]})).status,400);await h.ok('DELETE',base+'/'+files[0].id);assert.equal((await h.ok('GET',base)).files.length,5);
});
test('attachment access follows record visibility and write rights without arbitrary-parent bypass',async t=>{
 const h=await init(t),p=await h.product(),q=await h.product(),reader=await h.user(['prod.view']),none=await h.user(['grain.view']),base='/api/document-files/products/'+p.id,f=(await h.post(base,{files:[image]}))[0];
 assert.equal((await h.ok('GET',base,undefined,reader.token)).canWrite,false);assert.equal((await h.bad(base,{files:[image]},reader.token)).status,403);
 assert.equal((await h.admin('GET',base,undefined,none.token)).status,403);assert.equal((await h.admin('GET','/api/document-files/products/'+q.id+'/'+f.id)).status,404);assert.equal((await h.admin('GET','/api/document-files/users/'+p.id)).status,400);
});
test('price tiers use base quantity, customer level, live cost, margin or markup, never disclose cost',async t=>{
 const h=await init(t),p=await h.product({cost:6,units:[{name:'箱',rate:10}]}),c=await h.ok('POST','/api/customers',{name:'VIP',level:'VIP'}),u=await h.user(['sales','parties.all']);
 await h.post('/api/price-rules',{productId:p.id,minQty:0,mode:'markup',percent:50});const rule=await h.post('/api/price-rules',{productId:p.id,level:'VIP',minQty:20,mode:'margin',percent:50});
 const low=await h.post('/api/price-quote',{productId:p.id,customerId:c.id,qty:1,unit:'箱'});assert.equal(low.price,90);
 const high=await h.post('/api/price-quote',{productId:p.id,customerId:c.id,qty:2,unit:'箱'},u.token);assert.equal(high.price,120);assert.equal(high.cost,undefined);assert.equal(high.percent,undefined);
 assert.equal((await h.admin('GET','/api/price-rules',undefined,u.token)).status,403);assert.equal((await h.bad('/api/price-rules',{productId:p.id,mode:'margin',percent:100})).status,400);
 await h.ok('DELETE','/api/price-rules/'+rule.id);assert.equal((await h.post('/api/price-quote',{productId:p.id,customerId:c.id,qty:2,unit:'箱'})).price,90);
});
test('sales save uses matched tier when price omitted, respects manual price and ordinary fallback',async t=>{
 const h=await init(t),p=await h.product({cost:5,price:8}),c=await h.party();await h.post('/api/price-rules',{productId:p.id,mode:'markup',percent:100});
 const a=await order(h,p,c,{items:[{productId:p.id,qty:2}]});assert.equal(a.items[0].price,10);
 const b=await order(h,p,c,{items:[{productId:p.id,qty:2,price:7}]});assert.equal(b.items[0].price,7);
 const q=await h.product({price:9}),o=await order(h,q,c,{items:[{productId:q.id,qty:1}]});assert.equal(o.items[0].price,9);
});
test('single or multiple same-customer orders create contract; cross-customer and duplicate sources rejected',async t=>{
 const h=await init(t),p=await h.product(),c=await h.party(),d=await h.party(),a=await order(h,p,c),b=await order(h,p,c),x=await order(h,p,d);
 const one=await contract(h,[{kind:'sales',id:a.id}]);assert.equal(one.amount,20);assert.equal(one.sourceLinks.length,1);
 const many=await contract(h,[{kind:'sales',id:a.id},{kind:'sales',id:b.id}]);assert.equal(many.amount,40);assert.equal(many.partyId,c.id);
 assert.equal((await h.bad('/api/contracts/from-documents',{links:[{kind:'sales',id:a.id},{kind:'sales',id:x.id}]})).status,400);
 assert.equal((await h.bad('/api/contracts/from-documents',{links:[{kind:'sales',id:a.id},{kind:'sales',id:a.id}]})).status,400);
 assert.equal((await h.bad('/api/contracts/from-documents',{links:[{kind:'sales',id:a.id}],kind:'采购合同'})).status,400);
});
test('visual template, pre-contract linking, immutable fulfilled confirmation and pending-source rejection',async t=>{
 const h=await init(t),p=await h.product(),c=await h.party(),a=await order(h,p,c),tpl=await h.post('/api/contract-layouts',{name:'可视化模板',kind:'销售合同',sections:[{heading:'双方',text:'{{company}} 与 {{party}}'},{heading:'条款',text:'{{items}} 合计 {{amount}}'}]});
 let pre=await h.post('/api/contracts',{title:'预签',kind:'销售合同',partyType:'customer',partyId:c.id,amount:20,status:'草稿',timing:'before',content:'约定'});assert.equal(pre.timing,'before');
 pre=await h.post('/api/contracts/'+pre.id+'/link-documents',{version:pre.version,links:[{kind:'sales',id:a.id}]});
 assert.equal((await h.bad('/api/contracts/'+pre.id+'/confirmations',{version:pre.version})).status,400);
 const generated=await contract(h,[{kind:'sales',id:a.id}],{tplId:tpl.id});assert.match(generated.content,/合计 20.00/);assert.ok(!generated.content.includes('{{party}}'));
 await h.ok('POST','/api/orders/sales/'+a.id+'/ship',{});pre=(await h.data()).contracts.find(x=>x.id===pre.id);
 const x=await h.post('/api/contracts/'+pre.id+'/confirmations',{version:pre.version});assert.equal(x.amount,20);assert.equal(x.contractContent,'约定');assert.equal((await h.post('/api/contracts/'+pre.id+'/confirmations',{version:pre.version})).id,x.id);assert.equal((await h.stock(p)).stock,28);
 assert.equal((await h.ok('GET','/api/contracts/'+pre.id+'/confirmations')).length,1);assert.equal((await h.admin('DELETE','/api/contracts/'+pre.id)).status,409);
});
test('stock after-contracts and outside-system contracts accept documents, forbid origin+stock double count',async t=>{
 const h=await init(t),p=await h.product(),c=await h.party(),a=await order(h,p,c);await h.ok('POST','/api/orders/sales/'+a.id+'/ship',{});
 const sd=(await h.data()).stockDocs.find(x=>x.srcOrderId===a.id),ct=await contract(h,[{kind:'stock',id:sd.id}]);assert.equal(ct.amount,20);assert.equal(ct.sourceLinks[0].items[0].price,10);assert.equal(ct.timing,'after');
 assert.equal((await h.bad('/api/contracts/from-documents',{links:[{kind:'sales',id:a.id},{kind:'stock',id:sd.id}]})).status,400);
 const out=await h.post('/api/contracts',{title:'场外租赁',kind:'通用合同',partyName:'外部出租方',amount:100,status:'草稿',timing:'external',content:'租赁约定'});assert.equal(out.timing,'external');assert.equal((await h.post('/api/document-files/contracts/'+out.id,{files:[pdf]})).length,1);
});
test('grain purchase/sales contracts use actual party, wait for stock fulfillment before confirmation',async t=>{
 const h=await init(t),p=await h.product({unit:'kg',stock:0}),u=await h.user(['grain.approve']),g=await gr(h,p),ct=await contract(h,[{kind:'grain',id:g.id}]);assert.equal(ct.kind,'粮食购销合同');assert.equal(ct.amount,300);
 assert.equal((await h.bad('/api/contracts/'+ct.id+'/confirmations',{version:ct.version})).status,400);await approve(h,g,u);
 assert.equal((await h.post('/api/contracts/'+ct.id+'/confirmations',{version:ct.version})).amount,300);
});
test('kit dispatch expands fixed components, uses canonical inventory, idempotency and atomic shortage',async t=>{
 const h=await init(t),p=await h.product({stock:30,cost:5}),q=await h.product({stock:4,cost:3}),kit=await h.post('/api/kits',{name:'药品组合',items:[{productId:p.id,qty:2},{productId:q.id,qty:1}]}),b={version:kit.version,count:2,idempotencyKey:key()};
 const sd=await h.ok('POST','/api/kits/'+kit.id+'/dispatch',b);assert.equal(sd.kitSnapshot.count,2);assert.equal((await h.stock(p)).stock,26);assert.equal((await h.stock(q)).stock,2);assert.equal((await h.ok('POST','/api/kits/'+kit.id+'/dispatch',b)).id,sd.id);assert.equal((await h.stock(p)).stock,26);
 assert.equal((await h.bad('/api/kits/'+kit.id+'/dispatch',{version:kit.version,count:3})).status,400);assert.equal((await h.stock(p)).stock,26);
 await h.ok('POST','/api/stockdocs/'+sd.id+'/void',{});assert.equal((await h.stock(p)).stock,30);assert.equal((await h.stock(q)).stock,4);
});
test('kit approval, multi-units, stopped kits and serial cardinality keep original stock rules',async t=>{
 const h=await init(t),p=await h.product({units:[{name:'盒',rate:3}]}),kit=await h.post('/api/kits',{name:'盒装套餐',items:[{productId:p.id,qty:2,unit:'盒'}]});
 await h.ok('PUT','/api/settings',{docApprove:{out:true,in:false}});const sd=await h.post('/api/kits/'+kit.id+'/dispatch',{version:kit.version,count:2});assert.equal(sd.status,'待审核');assert.equal((await h.stock(p)).stock,30);await h.ok('POST','/api/stockdocs/'+sd.id+'/approve',{});assert.equal((await h.stock(p)).stock,18);
 await h.ok('PUT','/api/kits/'+kit.id,{version:kit.version,enabled:false,idempotencyKey:key()});assert.notEqual((await h.bad('/api/kits/'+kit.id+'/dispatch',{version:kit.version,count:1})).status,200);
});
test('default helper requires explicit false, legacy expansion never introduces approval',()=>{
 assert.equal(AG.approvalEnabled({},'grain'),true);assert.equal(AG.approvalEnabled({agriApproval:{grain:false}},'grain'),false);assert.ok(AG.expandLegacy(['agri']).includes('grain.pay'));assert.ok(!AG.expandLegacy(['agri']).includes('grain.approve'));assert.ok(AG.expandLegacy(['farm.edit']).includes('field.view'));
});

test('approver can see another creator pending grain; failed settlement rolls back stock approval atomically',async t=>{
 const h=await init(t),p=await h.product({unit:'kg',stock:0}),u=await h.user(['grain.approve']),account=await h.ok('POST','/api/accounts',{name:'临时结算户',kind:'现金'}),g=await gr(h,p,{payNow:10,account:account.id});
 assert.ok((await h.ok('GET','/api/data',undefined,u.token)).data.grainDocs.some(x=>x.id===g.id));
 await h.ok('DELETE','/api/accounts/'+account.id);assert.equal((await h.bad('/api/graindocs/'+g.id+'/approval',{version:g.version,action:'approve'},u.token)).status,400);
 assert.equal((await h.stock(p)).stock,0);const d=await h.data();assert.equal(d.stockDocs.find(x=>x.id===g.stockDocId).status,'待审核');assert.equal(d.grainDocs.find(x=>x.id===g.id).approval.state,'pending');assert.equal(d.finance.length,0);
});
test('pending grain outbound rechecks current warehouse stock and approval is atomic on shortage',async t=>{
 const h=await init(t),p=await h.product({unit:'kg',stock:100}),u=await h.user(['grain.approve']),g=await gr(h,p,{dir:'out',grossWeight:80});
 await h.ok('POST','/api/stockdocs',{dir:'out',type:'其他出库',items:[{productId:p.id,qty:30}]});assert.equal((await h.bad('/api/graindocs/'+g.id+'/approval',{version:g.version,action:'approve'},u.token)).status,400);assert.equal((await h.stock(p)).stock,70);assert.equal((await h.data()).grainDocs.find(x=>x.id===g.id).status,'待确认');
});
test('farm rejection never pays; paid payroll month blocks confirmation and leaves pending state intact',async t=>{
 const h=await init(t),e=await h.ok('POST','/api/employees',{name:'临工',status:'临工'}),u=await h.user(['farm.approve','hr']),body={task:'浇水',laborCount:1,laborHours:1,laborRate:10,laborEmpId:e.id,syncPayroll:true},f=await h.ok('POST','/api/farm-logs',body);
 await h.post('/api/farm-logs/'+f.id+'/approval',{version:f.version,action:'reject',reason:'工时不符'},u.token);assert.equal((await h.data()).attendance.length,0);
 const a=await h.ok('POST','/api/farm-logs',body),pay=await h.ok('POST','/api/payrolls/generate',{month:day().slice(0,7)});await h.ok('POST','/api/payrolls/'+pay.id+'/pay',{});
 assert.equal((await h.bad('/api/farm-logs/'+a.id+'/approval',{version:a.version,action:'approve'},u.token)).status,409);assert.equal((await h.data()).farmLogs.find(x=>x.id===a.id).status,'待确认');
});
test('pre-contract entered with just counterparty name binds once to same-party business and cannot double count',async t=>{
 const h=await init(t),p=await h.product(),c=await h.party(),o=await order(h,p,c);let pre=await h.post('/api/contracts',{title:'先签合同',kind:'销售合同',partyName:c.name,amount:20,timing:'before'});
 pre=await h.post('/api/contracts/'+pre.id+'/link-documents',{version:pre.version,links:[{kind:'sales',id:o.id}]});assert.equal(pre.partyId,c.id);await h.ok('POST','/api/orders/sales/'+o.id+'/ship',{});const sd=(await h.data()).stockDocs.find(x=>x.srcOrderId===o.id);
 assert.equal((await h.bad('/api/contracts/'+pre.id+'/link-documents',{version:pre.version,links:[{kind:'stock',id:sd.id}]})).status,400);
});
test('kit serial numbers require exact component count, cannot deduct twice and obey target warehouse',async t=>{
 const h=await init(t),p=await h.product({serial:true,stock:0}),w=await h.ok('POST','/api/warehouses',{name:'药品仓'});
 await h.ok('POST','/api/stockdocs',{dir:'in',type:'其他入库',wh:w.id,items:[{productId:p.id,qty:2,price:5,serials:['MED-01','MED-02']}]});const k=await h.post('/api/kits',{name:'逐件药品套餐',items:[{productId:p.id,qty:2}]});
 assert.equal((await h.bad('/api/kits/'+k.id+'/dispatch',{version:k.version,count:1,wh:w.id,serials:{0:['MED-01']}})).status,400);assert.equal((await h.stock(p)).stock,2);
 const x=await h.post('/api/kits/'+k.id+'/dispatch',{version:k.version,count:1,wh:w.id,serials:{0:['MED-01','MED-02']}});assert.equal(x.wh,w.id);assert.equal((await h.stock(p)).stock,0);
});
test('new attachment, pricing, kit and contract confirmation records survive JSON backup/restore',async t=>{
 const h=await init(t),p=await h.product(),c=await h.party(),o=await order(h,p,c);await h.post('/api/document-files/sales/'+o.id,{files:[image]});await h.post('/api/price-rules',{productId:p.id,mode:'markup',percent:20});await h.post('/api/kits',{name:'备份组合',items:[{productId:p.id,qty:1}]});const ct=await contract(h,[{kind:'sales',id:o.id}]);await h.ok('POST','/api/orders/sales/'+o.id+'/ship',{});await h.post('/api/contracts/'+ct.id+'/confirmations',{version:ct.version});
 const backup=await h.ok('GET','/api/backup');for(const col of ['documentFiles','priceRules','kits','contractConfirmations'])assert.equal(backup.data[col].length,1,col);await h.ok('POST','/api/restore',backup);h.token=(await h.ok('POST','/api/login',{username:'admin',password:'open-test-123'},null)).token;
 assert.equal((await h.ok('GET','/api/document-files/sales/'+o.id)).files.length,1);const f=(await h.ok('GET','/api/document-files/sales/'+o.id)).files[0];assert.equal((await fetch(h.base+'/api/document-files/sales/'+o.id+'/'+f.id,{headers:{Authorization:'Bearer '+h.token}})).status,200);assert.equal((await h.ok('GET','/api/kits')).length,1);assert.equal((await h.ok('GET','/api/contracts/'+ct.id+'/confirmations')).length,1);
});
test('accounting voucher module uses its view/edit permissions for attachments',async t=>{
 const h=await setup(t,true),book=h.book,v=await h.write('/api/accounting/books/'+book.id+'/vouchers',{date:day(),summary:'单据附件',lines:[{subjectCode:'1001',debitCents:1000},{subjectCode:'4001',creditCents:1000}]});
 const f=await h.write('/api/document-files/glVouchers/'+v.id,{files:[image]});assert.equal(f.length,1);const u=await h.user(['gl.view']);assert.equal((await h.ok('GET','/api/document-files/glVouchers/'+v.id,undefined,u.token)).canWrite,false);assert.equal((await h.admin('POST','/api/document-files/glVouchers/'+v.id,{files:[image],idempotencyKey:key()},u.token)).status,403);
});
test('price fallback uses requested unit and existing negotiated customer prices',async t=>{
 const h=await init(t),p=await h.product({price:10,units:[{name:'箱',rate:3,price:25}]}),c=await h.party();const a=await order(h,p,c,{items:[{productId:p.id,unit:'箱',qty:1}]});assert.equal(a.items[0].uprice,25);await h.ok('PUT','/api/prices/customers/'+c.id,{prices:{[p.id]:7}});const b=await order(h,p,c,{items:[{productId:p.id,unit:'箱',qty:1}]});assert.equal(b.items[0].uprice,21);
});
test('upgrade expands old agri roles without granting approval, retains posted stock and defaults new records to pending',async t=>{
 const {start}=await import('./helpers/open-api.mjs'),{DatabaseSync}=await import('node:sqlite');const h=await init(t),p=await h.product({unit:'kg',stock:0});await h.ok('PUT','/api/agri-approval',{farm:false,grain:false});const old=await gr(h,p);const role=await h.ok('POST','/api/roles',{name:'旧农业角色',perms:['agri']});await h.close(false);const db=new DatabaseSync(h.dir+'/erp.db');db.prepare('UPDATE roles SET perms=? WHERE id=?').run('["agri"]',role.id);const settings=JSON.parse(db.prepare("SELECT value FROM meta WHERE key='settings'").get().value);delete settings.agriApproval;db.prepare("UPDATE meta SET value=? WHERE key='settings'").run(JSON.stringify(settings));db.prepare("DELETE FROM meta WHERE key='agriGranular20261204'").run();db.close();const next=await start('server',{dir:h.dir});t.after(()=>next.close(false));const d=(await next.ok('GET','/api/data')).data;assert.equal(d.products.find(x=>x.id===p.id).stock,100);assert.equal(d.grainDocs.find(x=>x.id===old.id).status,'正常');assert.deepEqual(await next.ok('GET','/api/agri-approval'),{farm:true,grain:true});const r=(await next.ok('GET','/api/roles')).find(r=>r.id===role.id);assert.ok(r.perms.includes('grain.pay'));assert.ok(!r.perms.includes('grain.approve'));const g=await gr(next,p);assert.equal(g.status,'待确认');assert.equal((await next.ok('GET','/api/data')).data.products.find(x=>x.id===p.id).stock,100);
});
test('idempotent attachment replay rechecks revoked write permission before returning cached metadata',async t=>{
 const h=await init(t),p=await h.product(),u=await h.user(['prod.view','prod.edit']),base='/api/document-files/products/'+p.id,b={files:[image],idempotencyKey:key()};
 assert.equal((await h.ok('POST',base,b,u.token)).length,1);const role=(await h.ok('GET','/api/roles')).find(r=>r.name===u.username);await h.ok('PUT','/api/roles/'+role.id,{name:role.name,perms:['prod.view']});assert.equal((await h.admin('POST',base,b,u.token)).status,403);assert.equal((await h.ok('GET',base,undefined,u.token)).files.length,1);
});

test('contract attachments accept exactly 20MiB through both entry points, reject oversize and retain six-file cap',async t=>{
 const h=await init(t),ct=await h.post('/api/contracts',{title:'大合同扫描件',kind:'通用合同',partyName:'合同对方',timing:'external'}),legacy='/api/contracts/'+ct.id+'/files',common='/api/document-files/contracts/'+ct.id,MiB=1024*1024;
 const file=size=>{const bytes=Buffer.alloc(size,32);bytes.write('%PDF-1.4\n');bytes.write('\n%%EOF',size-6);return {name:'扫描合同.pdf',data:'data:application/pdf;base64,'+bytes.toString('base64')};},large=file(20*MiB);
 const old=await h.ok('POST',legacy,large);assert.equal(old.files[0].size,20*MiB);const fresh=await h.post(common,{files:[large]});assert.equal(fresh[0].size,20*MiB);
 const metadata=await h.ok('GET',common);assert.equal(metadata.maxFileBytes,20*MiB);assert.equal(metadata.maxBatchBytes,30*MiB);assert.equal(metadata.maxFiles,6);
 const response=await fetch(h.base+common+'/'+fresh[0].id,{headers:{Authorization:'Bearer '+h.token}});assert.equal(response.status,200);assert.equal(response.headers.get('content-type'),'application/pdf');const bytes=Buffer.from(await response.arrayBuffer());assert.equal(bytes.length,20*MiB);assert.equal(bytes.subarray(-6).toString(),'\n%%EOF');
 const oversized=file(20*MiB+1);for(const [url,body] of [[legacy,oversized],[common,{files:[oversized]}]]){const r=await h.bad(url,body);assert.equal(r.status,400);assert.match(r.data.error,/20 MB/);}assert.equal((await h.ok('GET',common)).files.length,1);
 const p=await h.product(),other=await h.bad('/api/document-files/products/'+p.id,{files:[file(2*MiB+1)]});assert.equal(other.status,400);assert.match(other.data.error,/2 MB/);
 for(let i=1;i<6;i++)await h.ok('POST',legacy,pdf);assert.equal((await h.admin('POST',legacy,pdf)).status,400);await h.post(common,{files:[pdf,pdf,pdf,pdf,pdf]});assert.equal((await h.bad(common,{files:[pdf]})).status,400);
});
test('contract multi-file request caps decoded total at 30MiB and rolls back the whole oversized batch',async t=>{
 const h=await init(t),ct=await h.post('/api/contracts',{title:'批量合同',kind:'通用合同',partyName:'合同对方'}),base='/api/document-files/contracts/'+ct.id,bytes=Buffer.alloc(16*1024*1024,32);bytes.write('%PDF-1.4\n');const f={name:'16MB.pdf',data:'data:application/pdf;base64,'+bytes.toString('base64')};
 const r=await h.bad(base,{files:[f,f]});assert.equal(r.status,400);assert.match(r.data.error,/30MB/);assert.equal((await h.ok('GET',base)).files.length,0);
});
