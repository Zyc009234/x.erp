import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setup,day,key} from './helpers/audit-v2182.mjs';
async function approved(h,items,extra={}){
 const u=await h.user(['purchase.request.approve',...(extra.projectId?['project.view','project.all']:[])]);let r=await h.write('/api/purchase-requests',{purpose:'审计采购',date:day(),items,...extra});
 r=await h.write(`/api/purchase-requests/${r.id}/actions/submit`,{version:r.version,steps:[{name:'审核',approvers:[u.username]}]});
 return h.ok('POST',`/api/purchase-requests/${r.id}/actions/approve`,{version:r.version,idempotencyKey:key()},u.token);
}
test('P2-19 deleting a voided purchase never resurrects request allocation and reconversion remains possible',async t=>{
 const h=await setup(t,false),p=await h.product(),s=await h.party(true),r=await approved(h,[{productId:p.id,qty:2,estimatedPrice:5}]);
 const convert=()=>h.write('/api/purchase-requests/convert',{supplierId:s.id,sources:[{requestId:r.id,lineId:r.items[0].lineId,version:r.version,qty:2}]});
 const po=await convert();await h.ok('POST',`/api/orders/purchase/${po.id}/cancel`,{});
 assert.equal((await h.ok('GET',`/api/purchase-requests/${r.id}`)).items[0].remainingQty,2);
 await h.ok('DELETE',`/api/orders/purchase/${po.id}`,{});
 assert.equal((await h.ok('GET',`/api/purchase-requests/${r.id}`)).items[0].remainingQty,2);
 const next=await convert();assert.notEqual(next.id,po.id);assert.equal((await h.ok('GET',`/api/purchase-requests/${r.id}`)).items[0].allocatedQty,2);
});

test('P2-22 ineligible approvers are absent from eligible people and cannot lock a submitted request',async t=>{
 const h=await setup(t,false),p=await h.product(),u=await h.user(['prod.view']),good=await h.user(['purchase.request.approve']);
 const people=await h.ok('GET','/api/people');assert.equal(people.find(x=>x.id===u.id).purchaseRequestApprover,false);assert.equal(people.find(x=>x.id===good.id).purchaseRequestApprover,true);
 const r=await h.write('/api/purchase-requests',{purpose:'权限回归',items:[{productId:p.id,qty:1}]});
 const submit=who=>h.admin('POST',`/api/purchase-requests/${r.id}/actions/submit`,{version:r.version,steps:[{approvers:[who]}],idempotencyKey:key()});
 assert.equal((await submit(u.username)).status,400);assert.equal((await h.ok('GET',`/api/purchase-requests/${r.id}`)).status,'草稿');
 const next=await submit(good.username);assert.equal(next.status,200);assert.equal((await h.ok('POST',`/api/purchase-requests/${r.id}/actions/approve`,{version:next.data.version,idempotencyKey:key()},good.token)).status,'批准');
});

test('P2-21 conversion preserves gram precision and falls back to base units for partial integer boxes',async t=>{
 const h=await setup(t,false),s=await h.party(true),p=await h.product({unit:'千克',dec:true,units:[{name:'克',rate:0.001}]});
 let r=await approved(h,[{productId:p.id,qty:2,unit:'克',estimatedPrice:2,taxMode:'inclusive',taxRate:0}]);
 const convert=(r,qty)=>h.write('/api/purchase-requests/convert',{supplierId:s.id,sources:[{requestId:r.id,lineId:r.items[0].lineId,version:r.version,qty}]});
 let po=await convert(r,0.001);assert.equal(po.items[0].qty,0.001);assert.equal(po.items[0].unit,'克');assert.equal(po.items[0].uqty,1);assert.equal(po.taxSummary.grossCents,200);
 const box=await h.product({units:[{name:'箱',rate:12}]});r=await approved(h,[{productId:box.id,qty:1,unit:'箱',estimatedPrice:120}]);
 po=await convert(r,6);assert.equal(po.items[0].qty,6);assert.equal(po.items[0].price,10);assert.equal((await h.ok('GET',`/api/purchase-requests/${r.id}`)).items[0].remainingQty,6);
});

test('P2-20 project shortages aggregate warehouses before subtracting existing requests once',async t=>{
 const h=await setup(t,false),u=await h.user(['project.view','project.approve','project.all']),raw=await h.product({stock:0}),finished=await h.product({stock:0}),w=await h.ok('POST','/api/warehouses',{name:'缺料仓'});
 await h.ok('PUT',`/api/products/${finished.id}/bom`,{lines:[{productId:raw.id,qty:10}]});
 let p=await h.write('/api/projects',{name:key()});p=await h.write(`/api/projects/${p.id}/actions/submit`,{version:p.version});p=await h.ok('POST',`/api/projects/${p.id}/actions/approve`,{version:p.version,idempotencyKey:key()},u.token);
 for(const wh of ['w1',w.id])await h.write(`/api/projects/${p.id}/production-orders`,{productId:finished.id,qty:1,issueWh:wh,receiptWh:wh});
 await h.write('/api/purchase-requests',{purpose:'已有申请',projectId:p.id,items:[{productId:raw.id,qty:10}]});
 const r=await h.write(`/api/projects/${p.id}/purchase-requests`);assert.equal(r.items.length,1);assert.equal(r.items[0].qty,10);
 assert.equal((await h.admin('POST',`/api/projects/${p.id}/purchase-requests`,{idempotencyKey:key()})).status,400);
});

test('P2-20 received request quantities do not cover project shortages a second time through stock and request coverage',async t=>{
 const h=await setup(t,false),u=await h.user(['project.view','project.approve','project.all']),raw=await h.product({stock:0}),finished=await h.product({stock:0}),w=await h.ok('POST','/api/warehouses',{name:'缺料仓2'}),supplier=await h.party(true);
 await h.ok('PUT',`/api/products/${finished.id}/bom`,{lines:[{productId:raw.id,qty:10}]});
 let p=await h.write('/api/projects',{name:key()});p=await h.write(`/api/projects/${p.id}/actions/submit`,{version:p.version});p=await h.ok('POST',`/api/projects/${p.id}/actions/approve`,{version:p.version,idempotencyKey:key()},u.token);
 for(const wh of ['w1',w.id])await h.write(`/api/projects/${p.id}/production-orders`,{productId:finished.id,qty:1,issueWh:wh,receiptWh:wh});
 const req=await approved(h,[{productId:raw.id,qty:10,estimatedPrice:5}],{projectId:p.id});const po=await h.write('/api/purchase-requests/convert',{supplierId:supplier.id,sources:[{requestId:req.id,lineId:req.items[0].lineId,version:req.version,qty:10}]});await h.ok('POST',`/api/orders/purchase/${po.id}/approve`,{});await h.ok('POST',`/api/orders/purchase/${po.id}/inbound`,{wh:'w1'});
 const next=await h.write(`/api/projects/${p.id}/purchase-requests`);assert.equal(next.items.length,1);assert.equal(next.items[0].qty,10);
 assert.equal((await h.admin('POST',`/api/projects/${p.id}/purchase-requests`,{idempotencyKey:key()})).status,400);
});
