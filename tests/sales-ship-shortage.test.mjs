import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setup,key,day} from './helpers/audit-v2182.mjs';
async function fixture(t,{stock=10,qty=6,approve=false}={}){
 const h=await setup(t,false);await h.ok('PUT','/api/settings',{docApprove:{in:false,out:approve}});
 const p=await h.product({stock}),seller=await h.user(['sales','parties','purchase.request','prod.view']);
 const c=await h.ok('POST','/api/customers',{name:key()},seller.token);
 const sale=await h.ok('POST','/api/orders/sales',{partyId:c.id,date:day(),items:[{productId:p.id,qty,price:10}]},seller.token);
 const wh=(await h.data()).warehouses[0].id;
 const ship=(q,track='')=>h.ok('POST',`/api/orders/sales/${sale.id}/ship`,{wh,items:[{line:0,productId:p.id,qty:q}],...(track?{lightTrackNo:track,shipKey:key()}: {})});
 const preview=()=>h.ok('GET',`/api/orders/sales/${sale.id}/shortages?wh=${wh}`,undefined,seller.token);
 const request=(items,extra={},token=seller.token)=>h.ok('POST',`/api/orders/sales/${sale.id}/purchase-requests`,{wh,purpose:'销售缺货',idempotencyKey:key(),items,...extra},token);
 return {h,p,c,seller,sale,wh,ship,preview,request};
}

test('light dispatch needs no shipping module/carrier/region/weight, remains normalized and is visible to sales without inventory data',async t=>{
 const {h,p,seller,sale,wh}=await fixture(t);
 const worker=await h.user(['sales','inv.out','parties.all']);
 const body={wh,lightTrackNo:' sf 1234 ',shipKey:key(),items:[{line:0,productId:p.id,qty:2}]};
 const shipped=await h.ok('POST',`/api/orders/sales/${sale.id}/ship`,body,worker.token);
 await h.ok('POST',`/api/orders/sales/${sale.id}/ship`,body,worker.token);
 const data=(await h.ok('GET','/api/data',undefined,seller.token)).data,o=data.sales.find(x=>x.id===sale.id);
 assert.deepEqual(data.stockDocs,[]);assert.deepEqual(data.shipments,[]);assert.deepEqual(data.shipBills,[]);
 assert.equal(o.status,'待发货');assert.equal(o.dispatchSummary.docs.length,1);assert.equal(o.dispatchSummary.shipments.length,1);
 assert.equal(o.dispatchSummary.shipments[0].trackNo,'SF1234');assert.equal(o.dispatchSummary.shipments[0].status,'已发货');
 assert.deepEqual(Object.keys(o.dispatchSummary.docs[0]).sort(),['date','id','no','status']);
 assert.deepEqual(Object.keys(o.dispatchSummary.shipments[0]).sort(),['date','status','stockDocId','trackNo']);
 assert.equal(o.dispatchSummary.docs[0].id,shipped.lastStockDocId);assert.equal((await h.data()).products.find(x=>x.id===p.id).stock,8);
 assert.equal((await h.admin('POST',`/api/orders/sales/${sale.id}/ship`,{wh},seller.token)).status,403);
 assert.equal((await h.admin('POST','/api/shipments',{packages:[{trackNo:'X'}]},seller.token)).status,403);
});

test('partial shipments keep separate tracking numbers and warehouse access does not disclose other-customer summaries',async t=>{
 const f=await fixture(t);await f.ship(2,'one');await f.ship(4,'two');
 const data=(await f.h.ok('GET','/api/data',undefined,f.seller.token)).data;
 const o=data.sales.find(x=>x.id===f.sale.id);assert.equal(o.dispatchSummary.docs.length,2);assert.deepEqual(o.dispatchSummary.shipments.map(x=>x.trackNo).sort(),['ONE','TWO']);
 const stranger=await f.h.user(['sales','purchase.request']);const hidden=(await f.h.ok('GET','/api/data',undefined,stranger.token)).data;
 assert.ok(!hidden.sales.some(x=>x.id===f.sale.id));assert.equal((await f.h.admin('POST',`/api/orders/sales/${f.sale.id}/dispatch`,{stockDocId:o.dispatchSummary.docs[0].id,trackNo:'steal'},stranger.token)).status,403);
});

test('pending dispatch is saved without stock movement, approval/void updates its visible status and releases the tracking number',async t=>{
 const f=await fixture(t,{approve:true});const r=await f.ship(2,'pending');
 let data=(await f.h.ok('GET','/api/data',undefined,f.seller.token)).data;
 assert.equal(data.sales[0].dispatchSummary.shipments[0].status,'待审核');assert.equal(data.products[0].stock,10);
 await f.h.ok('POST',`/api/stockdocs/${r.lastStockDocId}/approve`,{});
 data=(await f.h.ok('GET','/api/data',undefined,f.seller.token)).data;assert.equal(data.sales[0].dispatchSummary.shipments[0].status,'已发货');assert.equal(data.products[0].stock,8);
 await f.h.ok('POST',`/api/stockdocs/${r.lastStockDocId}/void`,{});
 data=(await f.h.ok('GET','/api/data',undefined,f.seller.token)).data;assert.equal(data.sales[0].dispatchSummary.shipments[0].status,'已作废');assert.equal(data.products[0].stock,10);
 await f.ship(2,'pending');
});

test('invalid/duplicate tracking rolls back new stock movement; an already-shipped order supports safe record-only retry',async t=>{
 const f=await fixture(t);const first=await f.ship(2,'unique');
 const before=await f.h.data();
 for(const lightTrackNo of ['unique','bad\u0001code','x'.repeat(41)]){
  const r=await f.h.admin('POST',`/api/orders/sales/${f.sale.id}/ship`,{wh:f.wh,lightTrackNo,items:[{line:0,productId:f.p.id,qty:1}]});assert.ok(r.status>=400);
 }
 const after=await f.h.data();assert.equal(after.stockDocs.length,before.stockDocs.length);assert.equal(after.products[0].stock,before.products[0].stock);
 const r=await f.ship(4);const b={stockDocId:r.lastStockDocId,trackNo:'add-later'};
 const saved=await f.h.ok('POST',`/api/orders/sales/${f.sale.id}/dispatch`,b,f.seller.token);
 assert.deepEqual(await f.h.ok('POST',`/api/orders/sales/${f.sale.id}/dispatch`,b,f.seller.token),saved);
 assert.equal((await f.h.data()).products[0].stock,4);
 assert.equal((await f.h.admin('POST',`/api/orders/sales/${f.sale.id}/dispatch`,{stockDocId:'missing',trackNo:'bad'},f.seller.token)).status,400);
 assert.ok(first.lastStockDocId);
});

test('ordinary paid-freight registration remains unchanged and lightweight numbers do not enter freight bills',async t=>{
 const f=await fixture(t);await f.ship(1,'light');
 await f.h.ok('PUT','/api/settings',{modules:['inventory','products','sales','purchase','parties','finance','shipping']});
 const c=await f.h.ok('POST','/api/carriers',{name:'快递',enabled:true,zones:[{name:'全国',provinces:[],first:1,firstFee:5,addStep:1,addFee:1}]});
 const ships=await f.h.ok('POST','/api/shipments',{carrierId:c.id,srcType:'sales',srcId:f.sale.id,address:'北京市朝阳区',packages:[{trackNo:'freight',weight:1}]});
 assert.equal(ships[0].trackNo,'FREIGHT');assert.equal(ships[0].estFee,5);
 const data=await f.h.data();assert.deepEqual(data.shipments.map(s=>s.trackNo),['FREIGHT']);
});

test('sales shortage generates a linked draft with server quantities; no inventory or payable changes, repeat click is idempotent',async t=>{
 const f=await fixture(t,{stock:2,qty:6});const preview=await f.preview();assert.equal(preview.items[0].qty,4);
 const before=await f.h.data(),idempotencyKey=key();
 const pr=await f.request(preview.items,{idempotencyKey});assert.equal(pr.status,'草稿');assert.equal(pr.salesSource.orderId,f.sale.id);assert.equal(pr.wh,f.wh);assert.equal(pr.items[0].sourceLineId,f.sale.items[0].lineId);
 assert.equal(pr.items[0].estimatedPrice,null);assert.equal((await f.request(preview.items,{idempotencyKey})).id,pr.id);
 assert.equal((await f.preview()).items.length,0);
 const duplicate=await f.h.admin('POST',`/api/orders/sales/${f.sale.id}/purchase-requests`,{wh:f.wh,purpose:'重复',idempotencyKey:key(),items:preview.items},f.seller.token);assert.equal(duplicate.status,409);
 const after=await f.h.data();assert.deepEqual(after.products,before.products);assert.deepEqual(after.purchases,before.purchases);assert.deepEqual(after.finance,before.finance);
});

test('shortage is recomputed for warehouse, changed stock, duplicate source/product spoof and unprivileged users',async t=>{
 const f=await fixture(t,{stock:2,qty:6}),preview=await f.preview();
 const bads=[[{...preview.items[0],qty:5}],[{...preview.items[0],sourceLineId:'wrong'}],[preview.items[0],preview.items[0]]];
 for(const items of bads){const r=await f.h.admin('POST',`/api/orders/sales/${f.sale.id}/purchase-requests`,{wh:f.wh,purpose:'非法',idempotencyKey:key(),items},f.seller.token);assert.equal(r.status,409);}
 const outsider=await f.h.user(['sales','purchase.request']);assert.equal((await f.h.admin('GET',`/api/orders/sales/${f.sale.id}/shortages?wh=${f.wh}`,undefined,outsider.token)).status,403);
 const salesOnly=await f.h.user(['sales','parties.all']);assert.equal((await f.h.admin('GET',`/api/orders/sales/${f.sale.id}/shortages?wh=${f.wh}`,undefined,salesOnly.token)).status,403);
 const wh=await f.h.ok('POST','/api/warehouses',{name:'空仓'});assert.equal((await f.h.ok('GET',`/api/orders/sales/${f.sale.id}/shortages?wh=${wh.id}`,undefined,f.seller.token)).items[0].qty,6);
 await f.h.ok('POST','/api/stockdocs',{dir:'in',type:'其他入库',wh:f.wh,items:[{productId:f.p.id,qty:4,price:5}]});
 assert.equal((await f.preview()).items.length,0);assert.equal((await f.h.admin('POST',`/api/orders/sales/${f.sale.id}/purchase-requests`,{wh:f.wh,purpose:'过期',idempotencyKey:key(),items:preview.items},f.seller.token)).status,409);
});

test('partial and pending fulfillment are excluded; pending stock is not double allocated to remaining demand',async t=>{
 const f=await fixture(t,{stock:10,qty:12,approve:true});await f.ship(4);
 let preview=await f.preview();assert.equal(preview.items[0].qty,2);
 const docs=(await f.h.data()).stockDocs;await f.h.ok('POST',`/api/stockdocs/${docs[0].id}/approve`,{});
 preview=await f.preview();assert.equal(preview.items[0].qty,2);
 await f.request(preview.items);assert.equal((await f.preview()).items.length,0);
});

test('existing request edits retain source links, cancellation releases demand, and existing approval/conversion is reused',async t=>{
 const f=await fixture(t,{stock:0,qty:6}),preview=await f.preview();
 let pr=await f.request([{...preview.items[0],qty:4}]);assert.equal((await f.preview()).items[0].qty,2);
 pr=await f.h.ok('PUT','/api/purchase-requests/'+pr.id,{purpose:'调整',version:pr.version,idempotencyKey:key(),items:[{...pr.items[0],qty:3}]},f.seller.token);
 assert.equal(pr.items[0].sourceLineId,preview.items[0].sourceLineId);assert.equal((await f.preview()).items[0].qty,3);
 assert.equal((await f.h.admin('POST',`/api/purchase-requests/${pr.id}/actions/submit`,{version:pr.version,idempotencyKey:key(),steps:[{approvers:[f.seller.username]}]},f.seller.token)).status,400);
 const submitted=await f.h.ok('POST',`/api/purchase-requests/${pr.id}/actions/submit`,{version:pr.version,idempotencyKey:key(),steps:[{approvers:['admin']}]},f.seller.token);
 const approved=await f.h.ok('POST',`/api/purchase-requests/${pr.id}/actions/approve`,{version:submitted.version,idempotencyKey:key()});
 const su=await f.h.party(true);const po=await f.h.write('/api/purchase-requests/convert',{supplierId:su.id,sources:[{requestId:pr.id,lineId:pr.items[0].lineId,version:approved.version,qty:3,price:5}]});assert.equal(po.status,'待审核');
 assert.equal((await f.preview()).items[0].qty,3);
 const rest=await f.request((await f.preview()).items);await f.h.write(`/api/purchase-requests/${rest.id}/actions/cancel`,{version:rest.version});assert.equal((await f.preview()).items[0].qty,3);
});

test('cancelled/completed sales and wrong stock-document associations cannot create request or dispatch records',async t=>{
 const f=await fixture(t,{stock:0,qty:3}),items=(await f.preview()).items;await f.h.ok('POST',`/api/orders/sales/${f.sale.id}/cancel`,{},f.seller.token);
 assert.equal((await f.h.admin('POST',`/api/orders/sales/${f.sale.id}/purchase-requests`,{wh:f.wh,purpose:'过期',idempotencyKey:key(),items},f.seller.token)).status,409);
 const p=await f.h.product(),other=await f.h.ok('POST','/api/orders/sales',{partyId:f.c.id,date:day(),items:[{productId:p.id,qty:2,price:10}]});const r=await f.h.ok('POST',`/api/orders/sales/${other.id}/ship`,{});
 assert.equal((await f.h.admin('POST',`/api/orders/sales/${f.sale.id}/dispatch`,{stockDocId:r.lastStockDocId,trackNo:'bad'})).status,409);
});

test('same ship key rejects changed payload, and pending rejection does not leave an active tracking number',async t=>{
 const f=await fixture(t,{approve:true}),body={wh:f.wh,lightTrackNo:'RETRY',shipKey:key(),items:[{line:0,productId:f.p.id,qty:2}]};
 const first=await f.h.ok('POST',`/api/orders/sales/${f.sale.id}/ship`,body);
 const conflict=await f.h.admin('POST',`/api/orders/sales/${f.sale.id}/ship`,{...body,items:[{...body.items[0],qty:3}]});assert.equal(conflict.status,409);
 assert.equal((await f.h.data()).stockDocs.length,1);
 await f.h.ok('POST',`/api/stockdocs/${first.lastStockDocId}/reject`,{reason:'重新安排'});
 let summary=(await f.h.ok('GET','/api/data',undefined,f.seller.token)).data.sales[0].dispatchSummary;assert.equal(summary.shipments[0].status,'已驳回');
 await f.ship(2,'RETRY');assert.equal((await f.h.data()).products[0].stock,10);
});

test('same product on multiple sales lines and auxiliary units allocate available stock once and retain exact source lines',async t=>{
 const f=await fixture(t,{stock:2,qty:6});await f.h.ok('PUT','/api/products/'+f.p.id,{units:[{name:'箱',rate:3}]});
 const o=await f.h.ok('POST','/api/orders/sales',{partyId:f.c.id,date:day(),items:[{productId:f.p.id,unit:'箱',qty:2,price:30},{productId:f.p.id,qty:3,price:12}]},f.seller.token);
 const preview=await f.h.ok('GET',`/api/orders/sales/${o.id}/shortages?wh=${f.wh}`,undefined,f.seller.token);
 assert.deepEqual(preview.items.map(i=>i.qty),[4,3]);assert.equal(new Set(preview.items.map(i=>i.sourceLineId)).size,2);
 const pr=await f.h.ok('POST',`/api/orders/sales/${o.id}/purchase-requests`,{wh:f.wh,purpose:'多行',idempotencyKey:key(),items:[{...preview.items[0],unit:'箱',qty:1}]},f.seller.token);
 assert.equal(pr.items[0].qty,3);assert.equal(pr.items[0].uqty,1);
 const again=await f.h.ok('GET',`/api/orders/sales/${o.id}/shortages?wh=${f.wh}`,undefined,f.seller.token);assert.deepEqual(again.items.map(i=>i.qty),[1,3]);
});

test('received purchase stock and outstanding requests are not double counted; reduced sales block stale conversion',async t=>{
 const f=await fixture(t,{stock:0,qty:6}),pr=await f.request((await f.preview()).items);
 const submitted=await f.h.ok('POST',`/api/purchase-requests/${pr.id}/actions/submit`,{version:pr.version,idempotencyKey:key(),steps:[{approvers:['admin']}]},f.seller.token);
 const approved=await f.h.write(`/api/purchase-requests/${pr.id}/actions/approve`,{version:submitted.version});
 const su=await f.h.party(true),po=await f.h.write('/api/purchase-requests/convert',{supplierId:su.id,sources:[{requestId:pr.id,lineId:pr.items[0].lineId,version:approved.version,qty:3,price:5}]});
 await f.h.ok('POST',`/api/orders/purchase/${po.id}/approve`,{});await f.h.ok('POST',`/api/orders/purchase/${po.id}/inbound`,{wh:f.wh});
 assert.equal((await f.preview()).items.length,0);
 await f.h.ok('PUT',`/api/orders/sales/${f.sale.id}`,{partyId:f.c.id,date:day(),items:[{lineId:f.sale.items[0].lineId,productId:f.p.id,qty:3,price:10}]},f.seller.token);
 const r=await f.h.admin('POST','/api/purchase-requests/convert',{supplierId:su.id,idempotencyKey:key(),sources:[{requestId:pr.id,lineId:pr.items[0].lineId,version:approved.version,qty:3}]});assert.equal(r.status,409);
});

test('request editing compares source identity independent of JSON property order while rejecting a different warehouse',async t=>{
 const f=await fixture(t,{stock:0,qty:5}),pr=await f.request((await f.preview()).items);
 const body={version:pr.version,idempotencyKey:key(),purpose:'修改用途',salesSource:{wh:pr.salesSource.wh,orderId:pr.salesSource.orderId},items:pr.items};
 const saved=await f.h.ok('PUT','/api/purchase-requests/'+pr.id,body,f.seller.token);assert.equal(saved.salesSource.orderId,f.sale.id);
 assert.equal((await f.h.admin('PUT','/api/purchase-requests/'+pr.id,{...body,version:saved.version,idempotencyKey:key(),salesSource:{...body.salesSource,wh:'another'}},f.seller.token)).status,409);
});
