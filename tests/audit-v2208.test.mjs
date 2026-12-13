import test from 'node:test';
import assert from 'node:assert/strict';
import {setup,key,day} from './helpers/audit-v2182.mjs';
test('2208 incomplete restore leaves stock intact and complete restore keeps accounting policy',async t=>{
 const h=await setup(t,false),p=await h.product();
 await h.ok('PUT','/api/settings',{currency:{purchase:'CNY',sales:'PHP',cnyToPhp:8},hideStockDocPrice:true});
 const b=await h.ok('GET','/api/backup');
 assert.equal((await h.admin('POST','/api/restore',{products:[],sales:[]})).status,400);
 assert.equal((await h.data()).products.find(x=>x.id===p.id).stock,30);
 await h.ok('PUT','/api/settings',{currency:{purchase:'CNY',sales:'PHP',cnyToPhp:9},hideStockDocPrice:false});
 await h.ok('POST','/api/restore',b);
 const {settings}=await h.ok('GET','/api/data');
 assert.equal(settings.currency.cnyToPhp,8);assert.equal(settings.hideStockDocPrice,true);
});
test('2208 requester cannot approve others or read customer directory',async t=>{
 const h=await setup(t,false),p=await h.product(),c=await h.party(),u=await h.user(['purchase.request']);
 const data=(await h.ok('GET','/api/data',undefined,u.token)).data;
 assert.ok(!data.customers.some(o=>o.id===c.id)&&!data.purchaseParties);
 const pr=await h.write('/api/purchase-requests',{purpose:'审批隔离',items:[{productId:p.id,qty:1}]});
 assert.equal((await h.admin('POST','/api/purchase-requests/'+pr.id+'/actions/submit',{version:pr.version,steps:[{approvers:[u.username]}],idempotencyKey:key()})).status,400);
});
test('2208 sales import and material edits require approval',async t=>{
 const h=await setup(t,false),p=await h.product(),c=await h.party();
 await h.ok('PUT','/api/settings',{orderApprove:{sales:true,purchase:true}});
 await h.ok('POST','/api/orders/sales/import',{rows:[{sku:p.sku,customer:c.name,qty:1,price:10}]});
 const sale=(await h.data()).sales[0];assert.equal(sale.status,'待审核');
 const path='/api/orders/sales/'+sale.id;
 await h.ok('POST',path+'/approve',{});
 assert.equal((await h.ok('PUT',path,{date:day(),partyId:c.id,items:[{productId:p.id,qty:2,price:10}]})).status,'待审核');
});
test('2208 invalid import rows fail and imported group numbers are durable',async t=>{
 const h=await setup(t,false),p=await h.product(),c=await h.party(),row={sku:p.sku,customer:c.name,qty:1,price:10,orderNo:'ref-8'};
 const submit=x=>h.admin('POST','/api/orders/sales/import',{rows:[{...row,...x}]});
 for(const bad of [{sku:'missing',productName:p.name},{price:-1},{price:'?'},{date:'2026-02-30'}])assert.equal((await submit(bad)).status,400);
 assert.equal((await submit({})).status,200);assert.equal((await submit({})).status,409);
});
test('2208 shipment retry checks quantity and lightweight registration supports correction',async t=>{
 const h=await setup(t,false),p=await h.product(),c=await h.party(),sale=await h.ok('POST','/api/orders/sales',{date:day(),partyId:c.id,items:[{productId:p.id,qty:4,price:10}]});
 const url='/api/orders/sales/'+sale.id,b={items:[{line:0,productId:p.id,qty:1}],shipKey:key()};
 const r=await h.ok('POST',url+'/ship',b);b.items[0].qty=2;
 assert.equal((await h.admin('POST',url+'/ship',b)).status,409);
 const doc={stockDocId:r.lastStockDocId};
 await h.ok('POST',url+'/dispatch',{...doc,trackNo:'A'});
 await h.ok('POST',url+'/dispatch',{...doc,replaceTrackNo:'A',trackNo:'B'});
 const rows=(await h.data()).sales.find(x=>x.id===sale.id).dispatchSummary.shipments;
 assert.equal(rows.find(x=>x.trackNo==='A').status,'已作废');assert.equal(rows.find(x=>x.trackNo==='B').status,'已发货');
});

import fs from 'node:fs';
import vm from 'node:vm';
test('2208 grain price defaults respect product unit, direction, zero and conversion',()=>{
 const html=fs.readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
 const price=vm.runInNewContext(html.slice(html.indexOf('function grainPriceDefault('),html.indexOf('function grainModal('))+';grainPriceDefault');
 const p={unit:'kg',cost:2,price:3};
 assert.equal(price(p,'in','元/斤'),1);
 assert.equal(price(p,'out','元/斤'),1.5);
 assert.equal(price({...p,unit:'斤'},'in','元/吨'),4000);
 assert.equal(price({...p,cost:2300,unit:'吨'},'in','元/kg'),2.3);
 assert.equal(price({...p,price:0},'out','元/kg'),0);
});

import {DatabaseSync} from 'node:sqlite';
test('2208 failed generation keeps previous draft and retry replaces it only once',async t=>{
 const h=await setup(t);
 await h.ok('POST','/api/finance',{type:'income',category:'其他收入',amount:10,date:day()});
 assert.equal((await h.generate()).created,1);
 const [first]=await h.vouchers(),db=new DatabaseSync(h.dir+'/erp.db');
 try{
   db.exec("UPDATE docs SET data=json_set(data,'$.amount',12) WHERE col='finance';CREATE TRIGGER fail_new BEFORE INSERT ON docs WHEN NEW.col='glVouchers' AND NOT EXISTS(SELECT 1 FROM docs WHERE id=NEW.id AND col=NEW.col) BEGIN SELECT RAISE(ABORT,'test_write_failed'); END;");
   const failed=await h.generate();assert.match(failed.errors[0].message,/test_write_failed/);
   assert.equal((await h.vouchers()).find(v=>v.id===first.id).status,'draft');
   db.exec('DROP TRIGGER fail_new');
   assert.equal((await h.generate()).created,1);
   const vs=await h.vouchers();
   assert.equal(vs.filter(v=>v.status==='draft').length,1);
   assert.equal(vs.find(v=>v.id===first.id).status,'cancelled');
   assert.equal((await h.generate()).created,0);
 }finally{db.close();}
});
test('2208 first PHP activation requires checking old unmarked sales, leaves records untouched and stamps imports',async t=>{
 const h=await setup(t,false),p=await h.product(),c=await h.party();
 const row={sku:p.sku,customer:c.name,qty:2,price:50};
 await h.ok('POST','/api/orders/sales/import',{rows:[row]});
 const backup=async()=> (await h.ok('GET','/api/backup')).data.sales;
 const before=await backup(),currency={purchase:'CNY',sales:'PHP',cnyToPhp:8};
 assert.equal((await h.admin('PUT','/api/settings',{currency})).status,409);
 await h.ok('PUT','/api/settings',{currency,confirmLegacySalesPHP:true});
 assert.deepEqual(await backup(),before);
 await h.ok('POST','/api/orders/sales/import',{rows:[{...row,qty:3}]});
 const sale=(await backup()).find(o=>o.id!==before[0].id);
 assert.equal(sale.currency,'PHP');assert.equal(sale.exchangeRate,8);
 await h.ok('PUT','/api/settings',{currency:{...currency,cnyToPhp:10}});
 assert.equal((await backup()).find(o=>o.id===sale.id).exchangeRate,8);
});
import {inspectBackup} from '../tools/audit-v2208.mjs';
test('2208 offline audit flags duplicate and invalid sources without changing backup',async t=>{
 const h=await setup(t,false),b=await h.ok('GET','/api/backup');
 b.data.grainSettlements=[1,2].map(id=>({id,dir:'in',docIds:['missing'],totalAmount:10,paid:20}));
 b.data.sales.push({id:'old',items:[{productId:'missing'}]});
 const original=structuredClone(b),r=inspectBackup(b);
 assert.deepEqual(b,original);
 for(const reason of ['同方向重复结算来源','未标销售币种','明细商品缺失','过磅来源失效或尚未审批'])assert.ok(r.findings.some(o=>o.reason===reason),reason);
 assert.throws(()=>inspectBackup({}));
});
test('2208 partial driver payment cannot be edited or deleted and batch pays only balance',async t=>{
 const h=await setup(t,false),path='/api/grain-transports';
 await h.ok('PUT','/api/settings',{modules:['agri','inventory','products','finance']});
 const tr=await h.ok('POST',path,{plateNo:'测A001',feeMode:'按趟',unitFee:125});
 const u=path+'/'+tr.id;
 await h.ok('POST',u+'/approve',{});
 assert.equal((await h.ok('POST',u+'/pay',{amount:40})).remainingAmount,85);
 assert.equal((await h.admin('PUT',u,{unitFee:100})).status,409);
 assert.ok((await h.admin('DELETE',u)).status>=400);
 assert.equal((await h.ok('POST',path+'/batch-pay',{ids:[tr.id,tr.id]})).totalPaid,85);
 assert.ok((await h.admin('POST',u+'/pay',{amount:1})).status>=400);
 const data=await h.data();
 assert.equal(data.finance.filter(f=>f.ref===tr.no).reduce((total,f)=>total+f.amount,0),125);
});
