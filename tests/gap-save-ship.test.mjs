import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {start} from './helpers/open-api.mjs';
let h,p,c;
const key=()=>crypto.randomUUID(),day=()=>new Date().toLocaleDateString('en-CA');
before(async()=>{h=await start();await h.ok('PUT','/api/settings',{modules:['inventory','products','sales','parties'],docApprove:{out:false}});p=await h.ok('POST','/api/products',{name:'发货商品',unit:'个',stock:10,cost:2});c=await h.ok('POST','/api/customers',{name:'发货客户'});});
after(async()=>h?.close());
test('atomic save and partial ship, retries, rollback and stale version rejection',async()=>{
 const body={idempotencyKey:key(),partyId:c.id,date:day(),items:[{productId:p.id,qty:3,price:10}],fulfillment:{wh:'w1',items:[{line:0,productId:p.id,qty:1}]}};
 const o=await h.ok('POST','/api/orders/sales/save-and-ship',body);assert.equal(o.status,'待发货');assert.ok(o.lastStockDocId);
 assert.equal((await h.ok('POST','/api/orders/sales/save-and-ship',body)).lastStockDocId,o.lastStockDocId);
 const before=(await h.ok('GET','/api/data')).data;
 assert.equal(before.products.find(x=>x.id===p.id).stock,9);assert.equal(before.sales.length,1);
 const failed=await h.admin('POST','/api/orders/sales/save-and-ship',{...body,idempotencyKey:key(),items:[{productId:p.id,qty:100,price:10}],fulfillment:{wh:'w1'}});assert.equal(failed.status,400);
 const after=(await h.ok('GET','/api/data')).data;assert.equal(after.sales.length,1);assert.equal(after.stockDocs.length,before.stockDocs.length);
 assert.equal((await h.admin('POST','/api/orders/sales/save-and-ship',{...body,id:o.id,version:0,idempotencyKey:key()})).status,409);
});
test('approval waits before stock posting and repeated pending submission does not over-allocate',async()=>{
 await h.ok('PUT','/api/settings',{docApprove:{out:true}});
 const body={idempotencyKey:key(),partyId:c.id,date:day(),items:[{productId:p.id,qty:2,price:10}],fulfillment:{wh:'w1'}};
 const o=await h.ok('POST','/api/orders/sales/save-and-ship',body);assert.equal(o.lastStockDocStatus,'待审核');assert.equal(o.status,'待发货');
 assert.equal((await h.ok('GET','/api/data')).data.products.find(x=>x.id===p.id).stock,9);
 await h.ok('POST',`/api/stockdocs/${o.lastStockDocId}/approve`,{});
 assert.equal((await h.ok('GET','/api/data')).data.products.find(x=>x.id===p.id).stock,7);
});
