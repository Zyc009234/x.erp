import {test} from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import path from 'node:path';
import {setup,day,key} from './helpers/audit-v2182.mjs';

test('P1-06 same-product sales/purchase lines preserve their own fulfilled and pending quantities',async t=>{
 const h=await setup(t,false),p=await h.product();
 for(const kind of ['sales','purchase']){
  const party=await h.party(kind==='purchase');
  const o=await h.ok('POST',`/api/orders/${kind}`,{partyId:party.id,date:day(),taxMode:'inclusive',items:[{productId:p.id,qty:1,price:10,taxRate:0},{productId:p.id,qty:1,price:20,taxRate:0}]});
  if(kind==='purchase')await h.ok('POST',`/api/orders/purchase/${o.id}/approve`,{});
  const action=kind==='sales'?'ship':'inbound';
  let r=await h.ok('POST',`/api/orders/${kind}/${o.id}/${action}`,{items:[{line:1,productId:p.id,qty:1}]});
  assert.deepEqual(r.items.map(i=>i.fulfilledQty),[0,1]);
  r=await h.ok('POST',`/api/orders/${kind}/${o.id}/${action}`,{});assert.deepEqual(r.items.map(i=>i.fulfilledQty),[1,1]);
  assert.equal(r.status,kind==='sales'?'已发货':'已入库');
 }
 await h.ok('PUT','/api/settings',{docApprove:{out:true,in:false}});
 const c=await h.party(),o=await h.ok('POST','/api/orders/sales',{partyId:c.id,date:day(),items:[{productId:p.id,qty:1,price:10},{productId:p.id,qty:1,price:20}]});
 let r=await h.ok('POST',`/api/orders/sales/${o.id}/ship`,{items:[{line:1,productId:p.id,qty:1}]});assert.deepEqual(r.items.map(i=>i.pendingQty||0),[0,1]);
 r=await h.ok('POST',`/api/orders/sales/${o.id}/ship`,{});const d=(await h.data()).stockDocs.find(d=>d.id===r.lastStockDocId);assert.equal(d.items[0].sourceLine,0);
});

for(const legacy of [false,true])test(`P1-10 engineering void restores exact consumed batches and dates (${legacy?'legacy recovery':'new snapshot'})`,async t=>{
 const h=await setup(t,false),p=await h.product({stock:0,batch:true}),expiry=String(new Date().getFullYear()+2);
 for(const [no,date] of [['EA',expiry+'-01-01'],['EB',expiry+'-02-01']])await h.ok('POST','/api/stockdocs',{dir:'in',type:'其他入库',items:[{productId:p.id,qty:2,price:5,batchNo:no,prodDate:'2020-01-01',expDate:date}]});
 const before=(await h.data()).batches.filter(b=>b.productId===p.id).map(({no,prodDate,expDate,qty})=>({no,prodDate,expDate,qty})).sort((a,b)=>a.no.localeCompare(b.no));
 const e=await h.ok('POST','/api/engjobs',{name:'工程批次回归',date:day(),items:[{productId:p.id,qty:3,price:10}]});
 assert.equal(e.items[0].batches.length,2);
 // Simulate a pre-fix engineering record without allocation snapshots. Its original receipt snapshots still exist.
 if(legacy){const db=new DatabaseSync(path.join(h.dir,'erp.db'));
 for(const [col,id]of [['engJobs',e.id],['stockDocs',e.stockDocId]]){const row=JSON.parse(db.prepare('SELECT data FROM docs WHERE col=? AND id=?').get(col,id).data);for(const item of row.items)delete item.batches;db.prepare('UPDATE docs SET data=? WHERE col=? AND id=?').run(JSON.stringify(row),col,id);}db.close();}
 await h.ok('POST',`/api/engjobs/${e.id}/void`,{reason:'回归'});
 const after=(await h.data()).batches.filter(b=>b.productId===p.id).map(({no,prodDate,expDate,qty})=>({no,prodDate,expDate,qty})).sort((a,b)=>a.no.localeCompare(b.no));assert.deepEqual(after,before);
});

test('P1-09 repeated scanner requests return the original stock/transfer document without moving twice',async t=>{
 const h=await setup(t,false),p=await h.product(),w=await h.ok('POST','/api/warehouses',{name:'重试仓'});
 for(const body of [{dir:'in',type:'其他入库'},{dir:'out',type:'其他出库'},{from:'w1',to:w.id}]){
  const path=body.from?'/api/transfers':'/api/stockdocs',payload={...body,items:[{productId:p.id,qty:2}],idempotencyKey:key()};
  const first=await h.ok('POST',path,payload),before=(await h.data()).products.find(x=>x.id===p.id);
  const retried=await h.ok('POST',path,payload);assert.equal(retried.id,first.id);
  const after=(await h.data()).products.find(x=>x.id===p.id);assert.deepEqual(after.wh,before.wh);assert.equal(after.stock,before.stock);
  assert.equal((await h.admin('POST',path,{...payload,items:[{productId:p.id,qty:3}]})).status,409);
 }
});

test('P1-08 taxed sales and purchase returns reject another product source line before any mutation',async t=>{
 const h=await setup(t,false),a=await h.product(),b=await h.product();
 for(const kind of ['sales','purchase']){
  const c=await h.party(kind==='purchase');
  const o=await h.ok('POST',`/api/orders/${kind}`,{partyId:c.id,date:day(),taxMode:'inclusive',items:[{productId:a.id,qty:1,price:10,taxRate:0},{productId:b.id,qty:1,price:100,taxRate:13}]});
  if(kind==='purchase')await h.ok('POST',`/api/orders/${kind}/${o.id}/approve`,{});
  await h.ok('POST',`/api/orders/${kind}/${o.id}/${kind==='sales'?'ship':'inbound'}`,{});
  const body={partyId:c.id,date:day(),srcId:o.id,reasonId:'rr0',items:[{productId:a.id,qty:1,price:10,srcLine:1}]};
  assert.equal((await h.admin('POST',`/api/orders/${kind}Return`,body)).status,400);
  const r=await h.ok('POST',`/api/orders/${kind}Return`,{...body,items:[{...body.items[0],srcLine:0}]});
  assert.equal(r.taxSummary.grossCents,1000);assert.equal(r.items[0].sourceLineId,o.items[0].lineId);
 }
});

test('P1-07 duplicate fulfillment references cannot overdraw a tax line; same-document split conserves cents',async t=>{
 const h=await setup(t,false),p=await h.product(),s=await h.party(true);
 const order=async(items,discount=0)=>{const o=await h.ok('POST','/api/orders/purchase',{partyId:s.id,date:day(),taxMode:'inclusive',discount,items});await h.ok('POST',`/api/orders/purchase/${o.id}/approve`,{});return o;};
 const o=await order([{productId:p.id,qty:1,price:100,taxRate:0},{productId:p.id,qty:1,price:1,taxRate:0}]);
 const before=(await h.data()).products.find(x=>x.id===p.id).stock;
 const bad=await h.admin('POST','/api/stockdocs',{dir:'in',type:'采购入库',srcOrderKind:'purchase',srcOrderId:o.id,items:[{productId:p.id,qty:1,sourceLine:0},{productId:p.id,qty:1,sourceLine:0}]});
 assert.equal(bad.status,400);assert.equal((await h.data()).products.find(x=>x.id===p.id).stock,before);
 const tiny=await order([{productId:p.id,qty:2,price:0.01,taxRate:0}],0.01);
 const doc=await h.ok('POST','/api/stockdocs',{dir:'in',type:'采购入库',srcOrderKind:'purchase',srcOrderId:tiny.id,items:[{productId:p.id,qty:1,sourceLine:0},{productId:p.id,qty:1,sourceLine:0}]});
 assert.equal(doc.items.reduce((n,i)=>n+i.tax.grossCents,0),1);assert.equal(doc.items.reduce((n,i)=>n+i.tax.inventoryCents,0),1);
});


test('P1-06 direct stock documents preserve the chosen duplicate product line and its purchase price, including cumulative limits',async t=>{
 const h=await setup(t,false),p=await h.product(),s=await h.party(true),o=await h.ok('POST','/api/orders/purchase',{partyId:s.id,date:day(),items:[{productId:p.id,qty:2,price:5},{productId:p.id,qty:2,price:20}]});await h.ok('POST',`/api/orders/purchase/${o.id}/approve`,{});
 const input={dir:'in',type:'采购入库',srcOrderKind:'purchase',srcOrderId:o.id};
 assert.equal((await h.admin('POST','/api/stockdocs',{...input,items:[{productId:p.id,qty:1}]})).status,400,'ambiguous duplicate line cannot silently select the first price');
 const d=await h.ok('POST','/api/stockdocs',{...input,items:[{productId:p.id,qty:1,sourceLineId:o.items[1].lineId}]});assert.equal(d.items[0].price,20);assert.equal(d.items[0].sourceLine,1);
 assert.equal((await h.admin('POST','/api/stockdocs',{...input,items:[{productId:p.id,qty:2,sourceLine:1}]})).status,400);
 const current=(await h.data()).purchases.find(x=>x.id===o.id);assert.deepEqual(current.items.map(i=>i.fulfilledQty),[0,1]);
});
