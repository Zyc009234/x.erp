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

test('P1-04 capitalized approved expenses reclassify their expense instead of accruing another payable',async t=>{
 const h=await setup(t),reviewer=await h.user(['project.view','project.all','project.approve','project.cost','project.costapprove','inv.cost','finance']);
 let project=await h.write('/api/projects',{name:key(),managerId:reviewer.id});project=await h.write(`/api/projects/${project.id}/actions/submit`,{version:project.version});await h.ok('POST',`/api/projects/${project.id}/actions/approve`,{version:project.version,idempotencyKey:key()},reviewer.token);
 const raw=await h.product(),finished=await h.product({stock:0,cost:0});await h.ok('PUT',`/api/products/${finished.id}/bom`,{lines:[{productId:raw.id,qty:1}]});const o=await h.write(`/api/projects/${project.id}/production-orders`,{productId:finished.id,qty:1});
 const e=await h.ok('POST','/api/expenses',{applicant:'管理员',date:day(),reason:'制造费',lines:[{category:'制造费',amount:3}]});await h.ok('POST',`/api/expenses/${e.id}/approve`,{});
 const allocation=await h.write(`/api/projects/${project.id}/allocations`,{sourceId:e.id,sourceLine:0,category:'overhead',amountCents:300,productionOrderId:o.id,basis:'生产费用'});
 await h.ok('POST',`/api/projects/${project.id}/allocations/${allocation.id}/approve`,{idempotencyKey:key()},reviewer.token);
 await h.write(`/api/production-orders/${o.id}/issue`);await h.write(`/api/production-orders/${o.id}/complete`);
 let r=await h.postAll();assert.equal(balance(r,'5001'),0);assert.equal(balance(r,'6602'),0);assert.equal(balance(r,'2241'),-300);assert.equal(balance(r,'1405'),300);
 await h.write(`/api/projects/${project.id}/production-orders/${o.id}/cancel`,{reason:'撤销生产'});
 r=await h.postAll();assert.equal(balance(r,'5001'),0);assert.equal(balance(r,'6602'),300);assert.equal(balance(r,'2241'),-300);assert.equal(balance(r,'1405'),0);
});

test('P2-32 direct order receipts/payments preserve required customer and supplier auxiliaries',async t=>{
 const h=await setup(t),p=await h.product(),c=await h.party(),s=await h.party(true);
 const subjects=await h.ok('GET',`/api/accounting/books/${h.book.id}/subjects`);
 for(const [code,aux]of [['1122','customerId'],['2202','supplierId']]){const subject=subjects.find(x=>x.code===code);await h.write(`/api/accounting/books/${h.book.id}/subjects`,{...subject,requiredAux:[aux]});}
 for(const [kind,party]of [['sales',c],['purchase',s]]){
  const o=await h.ok('POST',`/api/orders/${kind}`,{partyId:party.id,date:day(),items:[{productId:p.id,qty:1,price:10}]});
  if(kind==='purchase')await h.ok('POST',`/api/orders/${kind}/${o.id}/approve`,{});
  await h.ok('POST',`/api/orders/${kind}/${o.id}/${kind==='sales'?'ship':'inbound'}`,{});await h.ok('POST',`/api/orders/${kind}/${o.id}/pay`,{amount:10});
 }
 const r=await h.postAll();assert.equal(balance(r,'1122'),0);assert.equal(balance(r,'2202'),0);
 for(const l of r.detail){if(l.subjectCode==='1122')assert.equal(l.aux.customerId,c.id);if(l.subjectCode==='2202')assert.equal(l.aux.supplierId,s.id);}
});

test('P2-31 explicit default account mapping removes only that override and generates with the default again',async t=>{
 const h=await setup(t),account=(await h.data()).accounts.find(a=>a.kind!=='现金');assert.ok(account);
 let b=await h.ok('PUT',`/api/accounting/books/${h.book.id}`,{version:h.book.version,idempotencyKey:key(),accountMap:{[account.id]:'1001'}});assert.equal(b.accountMap[account.id],'1001');
 b=await h.ok('PUT',`/api/accounting/books/${b.id}`,{version:b.version,idempotencyKey:key(),accountMap:{[account.id]:null}});assert.equal(b.accountMap[account.id],undefined);
 await h.ok('POST','/api/finance',{date:day(),type:'income',category:'其他收入',amount:10,account:account.id});
 const r=await h.postAll();assert.equal(balance(r,'1002'),1000);assert.equal(balance(r,'1001'),0);
});

test('P2-18 cancelling a reversal releases only its original voucher and permits another reversal',async t=>{
 const h=await setup(t);
 const v=await h.write(`/api/accounting/books/${h.book.id}/vouchers`,{date:day(),lines:[{subjectCode:'1001',debitCents:100},{subjectCode:'4001',creditCents:100}]});
 const posted=await h.post(v),reverse=await h.write(`/api/accounting/vouchers/${v.id}/actions/reverse`,{version:posted.version,reason:'更正',date:day()});
 await h.write(`/api/accounting/vouchers/${reverse.id}/actions/cancel`,{version:reverse.version});
 const original=(await h.vouchers()).find(x=>x.id===v.id);assert.equal(original.reversedBy,undefined);
 const next=await h.write(`/api/accounting/vouchers/${v.id}/actions/reverse`,{version:original.version,reason:'重新冲回',date:day()});
 assert.notEqual(next.id,reverse.id);await h.post(next);assert.equal(balance(await h.ok('GET',`/api/accounting/books/${h.book.id}/report`),'1001'),0);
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

test('P2-35 subject filtering preserves its real balance and reports the whole-book trial balance separately',async t=>{
 const h=await setup(t),v=await h.write(`/api/accounting/books/${h.book.id}/vouchers`,{date:day(),lines:[{subjectCode:'1001',debitCents:12345},{subjectCode:'4001',creditCents:12345}]});await h.post(v);
 const r=await h.ok('GET',`/api/accounting/books/${h.book.id}/report?subjectCode=1001&from=${day()}&to=${day()}`);
 assert.equal(r.rows.length,1);assert.equal(r.balanceCents,12345);assert.equal(r.trialBalanceCents,0);assert.equal(r.debitCents,12345);
});
