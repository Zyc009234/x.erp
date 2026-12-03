import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setup,day,key} from './helpers/audit-v2182.mjs';
async function order(h,c,p,amount=100){return h.ok('POST','/api/orders/sales',{partyId:c.id,date:day(),items:[{productId:p.id,qty:1,price:amount}]});}
test('F02 business batch reports per-order failures, preserves approval and inventory rules and safely replays successful items',async t=>{
 const h=await setup(t,false),p=await h.product(),c=await h.party(),a=await order(h,c,p),b=await order(h,c,p);
 const body={kind:'sales',action:'ship',ids:[a.id,'missing',b.id],idempotencyKey:key()};
 const r=await h.ok('POST','/api/order-batches',body);assert.equal(r.success,2);assert.equal(r.failed,1);assert.equal(r.results[1].statusCode,404);
 assert.equal((await h.data()).products.find(x=>x.id===p.id).stock,28);await h.ok('POST','/api/order-batches',body);assert.equal((await h.data()).stockDocs.length,2);
 const clerk=await h.user(['sales','parties.all']);const next=await order(h,c,p);const denied=await h.ok('POST','/api/order-batches',{...body,ids:[next.id],idempotencyKey:key()},clerk.token);assert.equal(denied.failed,1);assert.equal((await h.data()).products.find(x=>x.id===p.id).stock,28);
});
test('F05 mixed receipt posts each account once, records cash change without booking it as revenue, and rolls back invalid parts',async t=>{
 const h=await setup(t,false),p=await h.product(),c=await h.party(),o=await order(h,c,p),accounts=(await h.data()).accounts,cash=accounts.find(x=>x.kind==='现金'),bank=accounts.find(x=>x.kind!=='现金');
 const payload={date:day(),payments:[{account:cash.id,amount:40,tendered:50},{account:bank.id,amount:60}],idempotencyKey:key()};
 const r=await h.ok('POST',`/api/mixed-payments/sales/${o.id}`,payload);assert.equal(r.changeCents,1000);assert.equal(r.received,100);
 await h.ok('POST',`/api/mixed-payments/sales/${o.id}`,payload);const flows=(await h.data()).finance;assert.equal(flows.length,2);assert.equal(flows.reduce((s,f)=>s+f.amount,0),100);
 const other=await order(h,c,p);const bad=await h.admin('POST',`/api/mixed-payments/sales/${other.id}`,{...payload,payments:[{account:cash.id,amount:40},{account:bank.id,amount:60,tendered:70}],idempotencyKey:key()});assert.equal(bad.status,400);assert.equal((await h.data()).finance.length,2);assert.equal((await h.data()).sales.find(x=>x.id===other.id).received,0);
});
test('F06 statement import is ledger-neutral, deduplicates channel IDs and matches exact account/type/value without consuming a flow twice',async t=>{
 const h=await setup(t,false),p=await h.product(),c=await h.party(),a=await order(h,c,p);await h.ok('POST',`/api/orders/sales/${a.id}/pay`,{amount:100});
 const f=(await h.data()).finance[0],payload={account:f.account,rows:[{externalId:'channel-1',date:day(),type:'income',amount:100}],idempotencyKey:key()};
 let s=await h.ok('POST','/api/bank-statements',payload);assert.equal((await h.data()).finance.length,1);assert.equal((await h.admin('POST','/api/bank-statements',{...payload,idempotencyKey:key()})).status,409);
 assert.equal((await h.ok('GET','/api/bank-statements/'+s.id)).rows[0].candidates[0].id,f.id);
 s=await h.ok('POST',`/api/bank-statements/${s.id}/match`,{version:s.version,rowId:s.rows[0].id,financeIds:[f.id],idempotencyKey:key()});assert.equal(s.rows[0].status,'已勾对');
 const second=await h.ok('POST','/api/bank-statements',{...payload,rows:[{...payload.rows[0],externalId:'channel-2'}],idempotencyKey:key()});assert.equal((await h.admin('POST',`/api/bank-statements/${second.id}/match`,{version:second.version,rowId:second.rows[0].id,financeIds:[f.id],idempotencyKey:key()})).status,409);
 const u=await h.user(['sales']);assert.equal((await h.admin('GET','/api/bank-statements/'+s.id,undefined,u.token)).status,403);
});
test('U17 user-selected per-order allocations conserve cents and reject mismatched totals without partial settlement',async t=>{
 const h=await setup(t,false),p=await h.product(),c=await h.party(),a=await order(h,c,p),b=await order(h,c,p);
 const payload={partyType:'customer',partyId:c.id,orderIds:[a.id,b.id],date:day(),amount:75,allocations:[{orderId:a.id,amount:25},{orderId:b.id,amount:50}]};
 const r=await h.ok('POST','/api/party-payments/batch',payload);assert.equal(r.appliedOrders.find(x=>x.orderId===a.id).amount,25);assert.equal(r.appliedOrders.find(x=>x.orderId===b.id).amount,50);
 assert.equal((await h.admin('POST','/api/party-payments/batch',{...payload,amount:74})).status,400);assert.equal((await h.data()).finance.length,1);
});
test('F06 reconciliation detects later edits to matched business receipts and requires rechecking instead of showing a stale success',async t=>{
 const h=await setup(t,false),p=await h.product(),c=await h.party(),o=await order(h,c,p);await h.ok('POST',`/api/orders/sales/${o.id}/pay`,{amount:100});const f=(await h.data()).finance[0];let s=await h.write('/api/bank-statements',{account:f.account,rows:[{externalId:'mutable-flow',date:day(),type:'income',amount:100}]});s=await h.write(`/api/bank-statements/${s.id}/match`,{version:s.version,rowId:s.rows[0].id,financeIds:[f.id]});await h.ok('PUT',`/api/orders/sales/${o.id}/pays/${f.id}`,{amount:90,date:day(),account:f.account});assert.match((await h.ok('GET','/api/bank-statements/'+s.id)).rows[0].status,/待复核/);assert.match((await h.data()).bankStatements[0].rows[0].status,/待复核/);
});
