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
