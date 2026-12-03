import {test} from 'node:test';import assert from 'node:assert/strict';import {setup,day,key} from './helpers/audit-v2182.mjs';
test('F11 exchange links actual return and new sale, waits for stock, offsets without cash and collects only the difference',async t=>{
 const h=await setup(t),p=await h.product(),q=await h.product(),c=await h.party();const source=await h.ok('POST','/api/orders/sales',{partyId:c.id,date:day(),items:[{productId:p.id,qty:1,price:100}]});await h.ok('POST',`/api/orders/sales/${source.id}/ship`,{});await h.ok('POST',`/api/orders/sales/${source.id}/pay`,{amount:100});
 const reason=(await h.data()).returnReasons[0];const b={sourceId:source.id,returnPayload:{items:[{productId:p.id,qty:1,price:100,returnReasonId:reason.id}]},salePayload:{items:[{productId:q.id,qty:1,price:120}]},idempotencyKey:key()};let e=await h.ok('POST','/api/exchanges',b);assert.equal((await h.ok('POST','/api/exchanges',b)).saleId,e.saleId);
 assert.equal((await h.admin('POST',`/api/exchanges/${e.id}/settle`,{version:e.version,idempotencyKey:key()})).status,400);
 await h.ok('POST',`/api/orders/salesReturn/${e.returnId}/post`,{note:'换货回库'});await h.ok('POST',`/api/orders/sales/${e.saleId}/ship`,{});
 e=await h.write(`/api/exchanges/${e.id}/settle`,{version:e.version});assert.equal(e.difference,20);assert.equal(e.offset,100);assert.equal((await h.data()).finance.length,1);
 await h.ok('POST',`/api/orders/sales/${e.saleId}/pay`,{amount:20});assert.equal((await h.ok('GET',`/api/exchanges/${e.id}`)).difference,0);assert.equal((await h.generate()).errors.length,0);
});
test('U23 local backups are admin-only, safe filename scoped and restoration clears sessions while restoring actual data',async t=>{
 const h=await setup(t,false),p=await h.product();const files=await h.ok('POST','/api/local-backups',{});assert.ok(files.length>0);const f=files[0],u=await h.user(['finance']);assert.equal((await h.admin('GET','/api/local-backups',undefined,u.token)).status,403);assert.equal((await h.admin('POST',`/api/local-backups/${f.name}/restore`,{confirm:'wrong'})).status,400);
 await h.ok('PUT','/api/products/'+p.id,{...p,name:'changed'});await h.ok('POST',`/api/local-backups/${f.name}/restore`,{confirm:f.name});assert.equal((await h.admin('GET','/api/data')).status,401);h.token=(await h.ok('POST','/api/login',{username:'admin',password:'open-test-123'},null)).token;assert.equal((await h.data()).products.find(x=>x.id===p.id)?.name===p.name,true);
});
