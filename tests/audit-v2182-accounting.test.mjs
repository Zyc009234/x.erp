import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setup,day,key,balance} from './helpers/audit-v2182.mjs';

test('P1-01 direct and batched party payments settle AR/AP once; full prepayment allocation stays balanced',async t=>{
 const h=await setup(t),p=await h.product(),c=await h.party(),s=await h.party(true);
 const sale=async()=>{const o=await h.ok('POST','/api/orders/sales',{partyId:c.id,date:day(),items:[{productId:p.id,qty:1,price:10}]});await h.ok('POST',`/api/orders/sales/${o.id}/ship`,{});return o;};
 const a=await sale(),b=await sale(),d=await sale(),e=await sale();
 await h.ok('POST','/api/party-payments',{partyType:'customer',partyId:c.id,orderId:a.id,amount:10,date:day()});
 await h.ok('POST','/api/party-payments/batch',{partyType:'customer',partyId:c.id,orderIds:[b.id,d.id],amount:20,date:day()});
 const pp=await h.ok('POST','/api/party-payments',{partyType:'customer',partyId:c.id,amount:10,date:day()});
 await h.ok('POST',`/api/party-payments/${pp.id}/apply`,{orderId:e.id,amount:10});
 const po=await h.ok('POST','/api/orders/purchase',{partyId:s.id,date:day(),items:[{productId:p.id,qty:1,price:5}]});
 await h.ok('POST',`/api/orders/purchase/${po.id}/approve`,{});await h.ok('POST',`/api/orders/purchase/${po.id}/inbound`,{});
 await h.ok('POST','/api/party-payments',{partyType:'supplier',partyId:s.id,orderId:po.id,amount:5,date:day()});
 const r=await h.postAll();for(const code of ['1122','2202','2203','1123'])assert.equal(balance(r,code),0,code);
 assert.equal(r.balanceCents,0);
});

test('P1-05 cancelled generated drafts become unprocessed, block close and can be regenerated',async t=>{
 const h=await setup(t);await h.ok('POST','/api/finance',{type:'income',category:'其他收入',amount:10,date:day()});
 await h.generate();const v=(await h.vouchers())[0];
 await h.write(`/api/accounting/vouchers/${v.id}/actions/cancel`,{version:v.version});
 const r=await h.ok('GET',`/api/accounting/books/${h.book.id}/report`);assert.equal(r.unprocessed,1);
 assert.equal((await h.admin('POST',`/api/accounting/periods/${h.period.id}/close`,{version:h.period.version,idempotencyKey:key()})).status,409);
 assert.equal((await h.generate()).created,1);const next=(await h.vouchers()).find(x=>x.status==='draft');assert.notEqual(next.id,v.id);await h.post(next);
 assert.equal((await h.generate()).created,0);assert.equal((await h.write(`/api/accounting/periods/${h.period.id}/close`,{version:h.period.version})).status,'closed');
});

test('P1-04 external materials, labor and overhead settle production WIP including posted earlier revisions',async t=>{
 const h=await setup(t),raw=await h.product({stock:10,cost:5}),p=await h.product({stock:0,cost:0});
 await h.ok('PUT',`/api/products/${p.id}/bom`,{lines:[{productId:raw.id,qty:1},{name:'包装',qty:1,price:2}]});
 const o=await h.write('/api/production-orders',{productId:p.id,qty:1});
 await h.write(`/api/production-orders/${o.id}/issue`);let r=await h.postAll();assert.equal(balance(r,'5001'),700);
 await h.write(`/api/production-orders/${o.id}/complete`,{laborCents:300,overheadCents:100});
 r=await h.postAll();assert.equal(balance(r,'5001'),0);assert.equal(balance(r,'2241'),-600);assert.equal(balance(r,'1405'),600);
 assert.equal(r.balanceCents,0);assert.equal((await h.generate()).created,0);
});

test('P1-03 stocktake and standalone adjustments produce inventory GL facts exactly once',async t=>{
 const h=await setup(t),p=await h.product({stock:10,cost:5});
 await h.ok('POST',`/api/stock/${p.id}`,{mode:'in',qty:2});
 await h.ok('POST',`/api/stock/${p.id}`,{mode:'out',qty:1});
 const count=await h.ok('POST','/api/checkdocs',{productIds:[p.id],wh:'w1'});
 await h.ok('POST',`/api/checkdocs/${count.id}/post`,{lines:[{productId:p.id,counted:9}]});
 const r=await h.postAll();assert.equal(balance(r,'1405'),-500);assert.equal(balance(r,'1901'),500);
 assert.equal((await h.vouchers()).filter(v=>v.status==='posted').length,3);
 assert.equal((await h.generate()).created,0);assert.equal((await h.data()).products.find(x=>x.id===p.id).stock,9);
});

test('P1-02 advance offsets and depreciation enter GL without another bank movement',async t=>{
 const h=await setup(t);
 const a=await h.ok('POST','/api/advances',{applicant:'管理员',purpose:'测试备用金',amount:500,date:day()});
 await h.ok('POST',`/api/advances/${a.id}/approve`,{});await h.ok('POST',`/api/advances/${a.id}/pay`,{});
 const e=await h.ok('POST','/api/expenses',{applicant:'管理员',reason:'备用金报销',date:day(),advanceId:a.id,advanceOffset:300,lines:[{category:'差旅费',amount:300}]});
 await h.ok('POST',`/api/expenses/${e.id}/approve`,{});await h.ok('POST',`/api/expenses/${e.id}/pay`,{});
 await h.ok('POST','/api/fixed-assets',{name:'测试机器',origValue:1200,salvageRate:0,lifeMonths:12,buyDate:day()});
 await h.ok('POST','/api/fixed-assets/depreciate',{month:day().slice(0,7)});
 const r=await h.postAll();assert.equal(balance(r,'1221'),20000);assert.equal(balance(r,'2241'),0);assert.equal(balance(r,'1602'),-10000);
 assert.equal(balance(r,'6602'),40000);assert.equal(balance(r,'1001')+balance(r,'1002'),-50000);assert.equal(r.balanceCents,0);
});
