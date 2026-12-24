import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setup,day,key} from './helpers/audit-v2182.mjs';
const tomorrow=()=>{const d=new Date(day()+'T00:00:00Z');d.setUTCDate(d.getUTCDate()+30);return d.toISOString().slice(0,10);};
test('F01 drafts survive reload, stay private, reject stale writes and never affect orders, stock, finance or accounting',async t=>{
 const h=await setup(t),p=await h.product(),c=await h.party(),before=await h.data();
 const payload={partyId:c.id,items:[{productId:p.id,qty:3,price:10}],date:day(),remark:'未谈妥'};
 const draft=await h.ok('POST','/api/order-drafts',{kind:'sales',payload,title:'挂单'});
 assert.equal((await h.ok('GET','/api/order-drafts'))[0].payload.remark,'未谈妥');
 const u=await h.user(['sales','parties.all']);assert.equal((await h.ok('GET','/api/order-drafts',undefined,u.token)).length,0);
 assert.equal((await h.admin('POST','/api/order-drafts',{...draft,payload},u.token)).status,403);
 const updated=await h.ok('POST','/api/order-drafts',{...draft,payload:{...payload,remark:'续填'}});
 assert.equal((await h.admin('POST','/api/order-drafts',{...draft,payload})).status,409);
 const after=await h.data();for(const col of ['sales','finance','stockDocs','glEvents'])assert.deepEqual(after[col],before[col]);assert.equal(after.products.find(x=>x.id===p.id).stock,30);
 await h.ok('DELETE','/api/order-drafts/'+draft.id,{version:updated.version});assert.equal((await h.ok('GET','/api/order-drafts')).length,0);
});
test('F03/F14/U09 order reuse strips fulfilment, money and identifiers while preserving auxiliary units, notes and price history access',async t=>{
 const h=await setup(t,false),p=await h.product({units:[{name:'箱',rate:3}]}),c=await h.party();
 const o=await h.ok('POST','/api/orders/sales',{partyId:c.id,date:day(),items:[{productId:p.id,unit:'箱',qty:2,price:30,note:'分别包装'}]});
 await h.ok('POST',`/api/orders/sales/${o.id}/ship`,{});await h.ok('POST',`/api/orders/sales/${o.id}/pay`,{amount:20});
 const b=await h.ok('GET',`/api/orders/sales/${o.id}/copy`);assert.equal(b.items[0].qty,2);assert.equal(b.items[0].price,30);assert.equal(b.items[0].note,'分别包装');assert.equal(b.id,undefined);assert.equal(b.received,undefined);assert.equal(b.items[0].fulfilledQty,undefined);
 const copy=await h.ok('POST','/api/orders/sales',b);assert.notEqual(copy.id,o.id);assert.equal(copy.received,0);assert.equal(copy.status,'待发货');assert.equal(copy.items[0].note,'分别包装');
 const history=await h.ok('GET',`/api/order-price-history?kind=sales&partyId=${c.id}&productId=${p.id}`);assert.equal(history.length,2);assert.equal(history[0].price,30);
 const stranger=await h.user(['sales']);assert.equal((await h.admin('GET',`/api/orders/sales/${o.id}/copy`,undefined,stranger.token)).status,403);
});
test('F04/F12/U22 payment terms, credit limits, arrival dates and customer address book persist and enforce transaction boundaries',async t=>{
 const h=await setup(t,false),p=await h.product(),c=await h.ok('POST','/api/customers',{name:key(),paymentDays:30,creditLimit:100,addresses:[{label:'工地',name:'甲',phone:'123',address:'工地地址'}]});
 const b={partyId:c.id,date:day(),items:[{productId:p.id,qty:10,price:10}]},o=await h.ok('POST','/api/orders/sales',b);assert.equal(o.dueDate,tomorrow());
 const u=await h.user(['sales','parties','parties.all']);assert.equal((await h.admin('POST','/api/orders/sales',b,u.token)).status,409);
 assert.equal((await h.data()).sales.length,1);await h.ok('POST',`/api/orders/sales/${o.id}/pay`,{amount:100});await h.ok('POST','/api/orders/sales',b);
 const supplier=await h.party(true);const po=await h.ok('POST','/api/orders/purchase',{...b,partyId:supplier.id,expectedDate:tomorrow()});assert.equal(po.expectedDate,tomorrow());
 assert.equal((await h.data()).customers.find(x=>x.id===c.id).addresses[0].address,'工地地址');
 assert.equal((await h.admin('POST','/api/orders/purchase',{...b,partyId:supplier.id,expectedDate:'2020-01-01'})).status,400);
});
test('F10 quotation revision and confirmation are inventory neutral; conversion creates one ordinary order and requires unexpired confirmation',async t=>{
 const h=await setup(t,false),p=await h.product(),c=await h.party();const b={partyId:c.id,date:day(),validUntil:tomorrow(),items:[{productId:p.id,qty:2,price:10,note:'包装'}]};
 let q=await h.ok('POST','/api/quotations',b);assert.equal((await h.data()).sales.length,0);assert.equal((await h.data()).products[0].stock,30);
 q=await h.ok('PUT','/api/quotations/'+q.id,{...b,version:q.version,remark:'第二版'});assert.equal(q.revision,2);assert.equal(q.revisions.length,1);
 assert.equal((await h.admin('POST',`/api/quotations/${q.id}/actions/convert`,{version:q.version})).status,400);
 q=await h.ok('POST',`/api/quotations/${q.id}/actions/accept`,{version:q.version,confirmation:'客户签字确认'});
 const o=await h.ok('POST',`/api/quotations/${q.id}/actions/convert`,{version:q.version});assert.equal(o.status,'待发货');assert.equal(o.items[0].note,'包装');
 const stored=(await h.data()).quotations.find(x=>x.id===q.id);const replay=await h.ok('POST',`/api/quotations/${q.id}/actions/convert`,{version:stored.version});assert.equal(replay.id,o.id);assert.equal((await h.data()).sales.length,1);assert.equal((await h.data()).finance.length,0);
});
test('F15 archive blocks new orders without removing history or preventing existing shipment reversals',async t=>{
 const h=await setup(t,false),p=await h.product(),c=await h.party(),b={partyId:c.id,date:day(),items:[{productId:p.id,qty:1,price:10}]};
 const o=await h.ok('POST','/api/orders/sales',b);await h.ok('POST',`/api/catalog/products/${p.id}/archive`,{archived:true});assert.equal((await h.admin('POST','/api/orders/sales',b)).status,400);
 await h.ok('POST',`/api/orders/sales/${o.id}/ship`,{});assert.equal((await h.data()).products.find(x=>x.id===p.id).stock,29);
 const doc=(await h.data()).stockDocs.find(x=>x.srcOrderId===o.id);await h.ok('POST',`/api/stockdocs/${doc.id}/void`,{});assert.equal((await h.data()).products.find(x=>x.id===p.id).stock,30);
 await h.ok('POST',`/api/catalog/products/${p.id}/archive`,{archived:false});await h.ok('POST','/api/orders/sales',b);
 const w=await h.ok('POST','/api/warehouses',{name:key()});await h.ok('POST',`/api/catalog/warehouses/${w.id}/archive`,{archived:true});assert.equal((await h.admin('POST','/api/stockdocs',{dir:'in',type:'其他入库',wh:w.id,date:day(),items:[{productId:p.id,qty:1,price:1}]})).status,400);
});
test('F18 invoice register has truthful pending defaults, required issued numbers, direction checks, duplicate protection and edit history',async t=>{
 const h=await setup(t,false),c=await h.party(),base={dir:'out',partyId:c.id,date:day(),amount:113,taxRate:13};
 const pending=await h.ok('POST','/api/invoices',base);assert.equal(pending.status,'待开具');
 assert.equal((await h.admin('POST','/api/invoices',{...base,status:'已开具'})).status,400);
 const issued=await h.ok('PUT','/api/invoices/'+pending.id,{...pending,status:'已开具',invNo:'INVOICE-1'});assert.equal(issued.taxAmount,13);assert.equal(issued.netAmount,100);assert.equal(issued.history.length,1);
 assert.equal((await h.admin('POST','/api/invoices',{...base,status:'已开具',invNo:'INVOICE-1'})).status,409);
 assert.equal((await h.admin('PUT','/api/invoices/'+issued.id,{...issued,status:'已收票'})).status,400);
 const voided=await h.ok('PUT','/api/invoices/'+issued.id,{...issued,status:'已作废'});assert.equal((await h.admin('PUT','/api/invoices/'+issued.id,{...voided,status:'已开具'})).status,400);
});
test('F12 approved requisition conversion carries its needed date into the purchase delivery schedule',async t=>{
 const h=await setup(t,false),p=await h.product(),s=await h.party(true),u=await h.user(['purchase.request']);let r;
 // A different user must approve; use a non-admin requester, then the existing admin approval flow.
 r=await h.ok('POST','/api/purchase-requests',{purpose:'交期继承',needDate:tomorrow(),items:[{productId:p.id,qty:2}],idempotencyKey:key()},u.token);r=await h.ok('POST',`/api/purchase-requests/${r.id}/actions/submit`,{version:r.version,steps:[{approvers:['admin']}],idempotencyKey:key()},u.token);r=await h.write(`/api/purchase-requests/${r.id}/actions/approve`,{version:r.version});const po=await h.write('/api/purchase-requests/convert',{supplierId:s.id,sources:[{requestId:r.id,lineId:r.items[0].lineId,qty:2,price:5,version:r.version}]});assert.equal(po.expectedDate,tomorrow());
});
test('F04 credit exposure counts return offsets once because refunded already includes the noncash offset',async t=>{
 const h=await setup(t,false),p=await h.product(),c=await h.ok('POST','/api/customers',{name:key(),creditLimit:100});const o=await h.ok('POST','/api/orders/sales',{partyId:c.id,date:day(),items:[{productId:p.id,qty:10,price:10}]});await h.ok('POST',`/api/orders/sales/${o.id}/ship`,{});const r=await h.ok('POST','/api/orders/salesReturn',{partyId:c.id,date:day(),srcId:o.id,items:[{productId:p.id,qty:2,price:10}]});await h.ok('POST',`/api/orders/salesReturn/${r.id}/post`,{note:'复核退回'});await h.ok('POST',`/api/orders/salesReturn/${r.id}/offset`,{amount:10});const next=await h.ok('POST','/api/orders/sales',{partyId:c.id,date:day(),items:[{productId:p.id,qty:2,price:10}]});assert.equal(next.status,'待发货');
});
