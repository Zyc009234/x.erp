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
