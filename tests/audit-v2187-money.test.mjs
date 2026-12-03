import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setup,day,balance} from './helpers/audit-v2182.mjs';
const sale=async(h,p,c,extra={})=>h.ok('POST','/api/orders/sales',{partyId:c.id,date:day(),items:[{productId:p.id,qty:1,price:100,taxRate:13}],taxMode:'inclusive',...extra});
for(const legacy of [false,true])test(`P1-01 settlement discount reconciles tax, AR and full/partial refunds (${legacy?'legacy':'taxed'})`,async t=>{
 const h=await setup(t),p=await h.product(),c=await h.party();const o=await sale(h,p,c,legacy?{taxMode:'legacy',items:[{productId:p.id,qty:2,price:50}]}:{items:[{productId:p.id,qty:2,price:50,taxRate:13}]});
 await h.ok('POST',`/api/orders/sales/${o.id}/ship`,{});await h.postAll();
 const paid=await h.ok('POST',`/api/orders/sales/${o.id}/pay`,{amount:99,discount:1,payKey:'receipt-a'});assert.equal(paid.taxSummary.grossCents,9900);assert.equal(paid.items.reduce((n,i)=>n+i.tax.grossCents,0),9900);
 if(!legacy)assert.equal(paid.taxSummary.netCents+paid.taxSummary.taxCents,9900);
 const report=await h.postAll();assert.equal(balance(report,'1122'),0);
 const again=await h.ok('POST',`/api/orders/sales/${o.id}/pay`,{amount:99,discount:1,payKey:'receipt-a'});assert.equal(again.discount,1);assert.equal(again.received,99);assert.equal((await h.admin('POST',`/api/orders/sales/${o.id}/pay`,{amount:98,discount:2,payKey:'receipt-a'})).status,409);
 let returned=0;for(let i=0;i<2;i++){const r=await h.ok('POST','/api/orders/salesReturn',{partyId:c.id,date:day(),srcId:o.id,reasonId:'rr0',items:[{productId:p.id,qty:1,price:100,srcLine:0}]});returned+=r.taxSummary.grossCents;await h.ok('POST',`/api/orders/salesReturn/${r.id}/post`,{note:'验收入库'});await h.ok('POST',`/api/orders/salesReturn/${r.id}/pay`,{amount:r.taxSummary.grossCents/100});}
 assert.equal(returned,9900);assert.equal((await h.postAll()).trialBalanceCents,0);
});
test('P1-01 discount respects pending slices, existing returns and posted purchase inventory costs',async t=>{
 const h=await setup(t,false),p=await h.product(),c=await h.party();const o=await sale(h,p,c,{items:[{productId:p.id,qty:3,price:100,taxRate:13}]});
 await h.ok('POST',`/api/orders/sales/${o.id}/ship`,{items:[{line:0,productId:p.id,qty:1}]});await h.ok('PUT','/api/settings',{docApprove:{out:true,in:false}});await h.ok('POST',`/api/orders/sales/${o.id}/ship`,{items:[{line:0,productId:p.id,qty:1}]});
 await h.ok('POST',`/api/orders/sales/${o.id}/pay`,{amount:1,discount:.01});const docs=(await h.data()).stockDocs.filter(d=>d.srcOrderId===o.id);assert.equal(docs.reduce((n,d)=>n+d.items[0].tax.grossCents,0),19999);
 const pending=docs.find(d=>d.status==='待审核');await h.ok('POST','/api/stockdocs/'+pending.id+'/approve',{});await h.ok('POST',`/api/orders/sales/${o.id}/ship`,{});
 const ret=await h.ok('POST','/api/orders/salesReturn',{partyId:c.id,date:day(),srcId:o.id,reasonId:'rr0',items:[{productId:p.id,qty:1,price:100}]});assert.ok(ret);assert.equal((await h.admin('POST',`/api/orders/sales/${o.id}/pay`,{amount:1,discount:1})).status,409);
 const supplier=await h.party(true),po=await h.ok('POST','/api/orders/purchase',{partyId:supplier.id,date:day(),items:[{productId:p.id,qty:1,price:100}]});await h.ok('POST',`/api/orders/purchase/${po.id}/pay`,{amount:1,discount:1});await h.ok('POST',`/api/orders/purchase/${po.id}/approve`,{});await h.ok('POST',`/api/orders/purchase/${po.id}/inbound`,{});
 assert.equal((await h.admin('POST',`/api/orders/purchase/${po.id}/pay`,{amount:1,discount:1})).status,409);assert.equal((await h.data()).purchases.find(x=>x.id===po.id).discount,1);
});
test('P1-02 posted legacy repricing updates stock sale/tax snapshots and AR without moving inventory',async t=>{
 const h=await setup(t),p=await h.product(),c=await h.party(),body={partyId:c.id,date:day(),items:[{productId:p.id,qty:1,price:100}]};const o=await sale(h,p,c,{...body,taxMode:'legacy'});await h.ok('POST',`/api/orders/sales/${o.id}/ship`,{});await h.postAll();
 const before=(await h.data()).products.find(x=>x.id===p.id).stock;
 await h.ok('PUT',`/api/orders/sales/${o.id}`,{...body,discount:1,items:[{productId:p.id,qty:1,price:200}],remark:'同步改价'});
 const doc=(await h.data()).stockDocs.find(x=>x.srcOrderId===o.id);assert.equal(doc.items[0].sale,199);assert.equal(doc.items[0].tax.grossCents,19900);assert.equal(balance(await h.postAll(),'1122'),19900);assert.equal((await h.data()).products.find(x=>x.id===p.id).stock,before);
});
test('P1-01/02 auxiliary-unit sales repricing and discounts conserve cents without repeating-decimal failures',async t=>{
 const h=await setup(t),p=await h.product({units:[{name:'箱',rate:3}]}),c=await h.party();const body={partyId:c.id,date:day(),items:[{productId:p.id,qty:2,unit:'箱',price:100}]};const o=await h.ok('POST','/api/orders/sales',body);await h.ok('POST',`/api/orders/sales/${o.id}/ship`,{});
 await h.ok('PUT',`/api/orders/sales/${o.id}`,{...body,discount:1});assert.equal(balance(await h.postAll(),'1122'),19900);
 await h.ok('POST',`/api/orders/sales/${o.id}/pay`,{amount:198,discount:1});assert.equal(balance(await h.postAll(),'1122'),0);
});
test('P1-20 return posting enforces inventory direction and approval permissions atomically',async t=>{
 const h=await setup(t,false),p=await h.product(),c=await h.party(),u=await h.user(['sales','parties.all']),r=await h.ok('POST','/api/orders/salesReturn',{partyId:c.id,date:day(),reasonId:'rr0',items:[{productId:p.id,qty:1,price:10}]});
 assert.equal((await h.admin('POST',`/api/orders/salesReturn/${r.id}/post`,{note:'退货'},u.token)).status,403);
 const stock=(await h.data()).products.find(x=>x.id===p.id).stock;await h.ok('PUT','/api/settings',{docApprove:{in:true,out:true}});const receiver=await h.user(['sales','parties.all','inv.in']);assert.equal((await h.admin('POST',`/api/orders/salesReturn/${r.id}/post`,{note:'退货'},receiver.token)).status,403);assert.equal((await h.data()).products.find(x=>x.id===p.id).stock,stock);
 await h.ok('POST',`/api/orders/salesReturn/${r.id}/post`,{note:'审核退货'});assert.equal((await h.data()).products.find(x=>x.id===p.id).stock,stock+1);
});
for(const kind of ['sales','purchase'])test(`P2-01 partial ${kind} returns use actual fulfilled line quantity`,async t=>{
 const h=await setup(t,false),p=await h.product(),c=await h.party(kind==='purchase'),o=await h.ok('POST',`/api/orders/${kind}`,{partyId:c.id,date:day(),taxMode:'inclusive',items:[{productId:p.id,qty:2,price:100,taxRate:13}]});if(kind==='purchase')await h.ok('POST',`/api/orders/${kind}/${o.id}/approve`,{});
 const body={partyId:c.id,date:day(),srcId:o.id,reasonId:'rr0',items:[{productId:p.id,qty:1,price:100,srcLine:0}]};assert.equal((await h.admin('POST',`/api/orders/${kind}Return`,body)).status,400);
 await h.ok('POST',`/api/orders/${kind}/${o.id}/${kind==='sales'?'ship':'inbound'}`,{items:[{line:0,productId:p.id,qty:1}]});await h.ok('POST',`/api/orders/${kind}Return`,body);assert.equal((await h.admin('POST',`/api/orders/${kind}Return`,body)).status,400);
});
