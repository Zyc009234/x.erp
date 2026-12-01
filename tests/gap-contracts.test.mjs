import {test,before,after} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {start} from './helpers/open-api.mjs';
let h,p,c,o;
const key=()=>crypto.randomUUID(),day=()=>new Date().toLocaleDateString('en-CA');
before(async()=>{h=await start();await h.ok('PUT','/api/settings',{modules:['inventory','products','sales','parties','finance']});p=await h.ok('POST','/api/products',{name:'合同商品',spec:'S1',unit:'个',stock:10,cost:2});c=await h.ok('POST','/api/customers',{name:'合同客户',address:'上海',contact:'甲'});o=await h.ok('POST','/api/orders/sales',{partyId:c.id,date:day(),taxMode:'inclusive',items:[{productId:p.id,qty:2,price:113,taxRate:13}],shippingFee:5,shippingTaxRate:0});});
after(async()=>h?.close());
test('server snapshots, draft generation, template variables and duplicate protection',async()=>{
 const preview=await h.ok('POST',`/api/orders/sales/${o.id}/contract-preview`,{});assert.match(preview.content,/合同商品/);assert.match(preview.content,/231.00/);assert.equal(preview.snapshot.items[0].tax.netCents,20000);
 const body={idempotencyKey:key(),version:o.version,amount:1};const ct=await h.ok('POST',`/api/orders/sales/${o.id}/contracts`,body);
 assert.equal(ct.sourceSnapshot.items[0].unit,'个');assert.equal(ct.status,'草稿');assert.equal(ct.amount,231);assert.ok(ct.content.includes(ct.no));
 assert.equal((await h.ok('POST',`/api/orders/sales/${o.id}/contracts`,body)).id,ct.id);
 assert.equal((await h.ok('POST',`/api/orders/sales/${o.id}/contracts`,{...body,idempotencyKey:key()})).id,ct.id);
 await h.ok('PUT','/api/products/'+p.id,{name:'已改名'});
 const frozen=(await h.ok('GET','/api/data')).data.contracts.find(x=>x.id===ct.id);assert.equal(frozen.sourceSnapshot.items[0].name,'合同商品');
 const refreshed=await h.ok('POST',`/api/contracts/${ct.id}/refresh-from-order`,{idempotencyKey:key(),version:ct.version});assert.equal(refreshed.sourceSnapshot.items[0].name,'已改名');
 const tpl=await h.ok('POST','/api/contract-tpls',{name:'销售模板',kind:'销售合同',body:'{{orderNo}} {{amount}} {{items}} 税额 {{taxAmount}} 编号 {{no}}'});
 const rev=await h.ok('POST',`/api/orders/sales/${o.id}/contracts`,{idempotencyKey:key(),version:o.version,tplId:tpl.id,newRevision:true});assert.equal(rev.previousContractId,ct.id);assert.match(rev.content,/税额 26.00/);
});
test('cancelled orders cannot generate, versions and customer scopes are checked',async()=>{
 assert.equal((await h.admin('POST',`/api/orders/sales/${o.id}/contracts`,{idempotencyKey:key(),version:0})).status,409);
 const role=await h.ok('POST','/api/roles',{name:'其他销售',perms:['sales','prod.view']});await h.ok('POST','/api/users',{username:'outsider',name:'其他销售',password:'testing123',roleId:role.id});const token=(await h.ok('POST','/api/login',{username:'outsider',password:'testing123'},null)).token;
 assert.equal((await h.admin('POST',`/api/orders/sales/${o.id}/contract-preview`,{},token)).status,403);
 await h.ok('POST',`/api/orders/sales/${o.id}/cancel`,{});
 assert.equal((await h.admin('POST',`/api/orders/sales/${o.id}/contracts`,{idempotencyKey:key(),version:(await h.ok('GET','/api/data')).data.sales.find(x=>x.id===o.id).version})).status,400);
});
