import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setup,day,key} from './helpers/audit-v2182.mjs';
test('F07 staged dispatch conserves company inventory; partial receipt, returns, loss, stale and replay operations are exact',async t=>{
 const h=await setup(t,false),p=await h.product(),w=await h.ok('POST','/api/warehouses',{name:key()}),from=(await h.data()).warehouses.find(w=>w.isDefault)?.id||(await h.ok('GET','/api/data')).meta.defaultWh;
 let o=await h.write('/api/staged-transfers',{from,to:w.id,date:day(),items:[{productId:p.id,qty:10}]});assert.equal((await h.data()).products[0].stock,30);
 o=await h.write(`/api/staged-transfers/${o.id}/dispatch`,{version:o.version});let d=await h.data(),pp=d.products.find(x=>x.id===p.id);assert.equal(pp.stock,30);assert.equal(pp.wh[from],20);assert.equal(pp.wh[o.transitWh],10);
 const b={version:o.version,lines:[{line:0,qty:4}],idempotencyKey:key()};o=await h.ok('POST',`/api/staged-transfers/${o.id}/receive`,b);await h.ok('POST',`/api/staged-transfers/${o.id}/receive`,b);assert.equal((await h.data()).products[0].wh[w.id],4);
 assert.equal((await h.admin('POST',`/api/staged-transfers/${o.id}/receive`,{version:o.version,lines:[{line:0,qty:7}],idempotencyKey:key()})).status,400);
 o=await h.write(`/api/staged-transfers/${o.id}/return`,{version:o.version,lines:[{line:0,qty:5}],reason:'短收退回'});o=await h.write(`/api/staged-transfers/${o.id}/loss`,{version:o.version,lines:[{line:0,qty:1}],reason:'运输破损'});assert.equal(o.status,'已完成');pp=(await h.data()).products[0];assert.equal(pp.stock,29);assert.equal(pp.wh[from],25);assert.equal(pp.wh[o.transitWh],0);
});
test('F08 batch and serial spreadsheet stock import uses actual tracking records and fails atomically on duplicate serials',async t=>{
 const h=await setup(t,false),p=await h.product({stock:0,batch:true}),sn=await h.product({stock:0,serial:true}),row={doc:key(),date:day(),dir:'in',sku:p.sku,qty:3,price:4,batchNo:'B1',prodDate:day()};
 await h.ok('POST','/api/stockdocs/import',{rows:[row,{...row,doc:key(),sku:sn.sku,qty:2,serials:'S1;S2'}]});const d=await h.data();assert.equal(d.batches.find(x=>x.productId===p.id).no,'B1');assert.equal(d.serials.filter(x=>x.productId===sn.id).length,2);
 assert.equal((await h.admin('POST','/api/stockdocs/import',{rows:[{...row,doc:key()},{...row,doc:key(),sku:sn.sku,qty:2,serials:'S1;S3'}]})).status,400);assert.equal((await h.data()).products.find(x=>x.id===p.id).stock,3);
});
test('F16/F17/U16 task subset, assignment, blind mask, spreadsheet units, independent recount and changed-count invalidation',async t=>{
 const h=await setup(t,false),p=await h.product({units:[{name:'箱',rate:3}]}),other=await h.product(),counter=await h.user(['inv.check']),reviewer=await h.user(['inv.checkpost']);
 let o=await h.ok('POST','/api/checkdocs',{productIds:[p.id],blind:true,reviewRequired:true,assignments:{[p.id]:counter.id}});assert.equal(o.lines.length,1);
 let blind=(await h.ok('GET','/api/data',undefined,counter.token)).data.checkDocs[0];assert.equal(blind.lines[0].book,undefined);
 assert.equal((await h.admin('POST',`/api/check-tasks/${o.id}/import`,{version:o.version,rows:[{code:other.sku,counted:20}]},counter.token)).status,400);
 o=await h.ok('POST',`/api/check-tasks/${o.id}/import`,{version:o.version,rows:[{code:p.sku,unit:'箱',counted:9}]},counter.token);assert.equal((await h.data()).products[0].stock,30);
 assert.equal((await h.admin('POST',`/api/checkdocs/${o.id}/post`,{})).status,400);
 const self=await h.user(['inv.check','inv.checkpost','inv.others']);let selfTask=await h.ok('POST','/api/checkdocs',{productIds:[other.id],reviewRequired:true});selfTask=await h.ok('PUT',`/api/checkdocs/${selfTask.id}`,{lines:[{productId:other.id,counted:29}]},self.token);assert.equal((await h.admin('POST',`/api/check-tasks/${selfTask.id}/review`,{version:selfTask.version,lines:[{productId:other.id,counted:29}]},self.token)).status,403);
 o=await h.ok('POST',`/api/check-tasks/${o.id}/review`,{version:o.version,lines:[{productId:p.id,counted:28,reason:'复核漏一件'}]},reviewer.token);o=await h.ok('POST',`/api/check-tasks/${o.id}/import`,{version:o.version,rows:[{code:p.sku,counted:27}]},counter.token);assert.equal((await h.admin('POST',`/api/checkdocs/${o.id}/post`,{},reviewer.token)).status,400);o=await h.ok('POST',`/api/check-tasks/${o.id}/review`,{version:o.version,lines:[{productId:p.id,counted:28,reason:'重新点数确认'}]},reviewer.token);await h.ok('POST',`/api/checkdocs/${o.id}/post`,{},reviewer.token);assert.equal((await h.data()).products.find(x=>x.id===p.id).stock,28);
});
test('F13 landed freight splits cents over partial receipts, capitalizes without double tax and balances vouchers',async t=>{
 const h=await setup(t),p=await h.product({stock:0}),q=await h.product({stock:0}),s=await h.party(true);
 let o=await h.ok('POST','/api/orders/purchase',{partyId:s.id,date:day(),taxMode:'inclusive',landedCost:.05,landedMethod:'qty',items:[{productId:p.id,qty:3,price:11.3,taxRate:13,deductible:true},{productId:q.id,qty:2,price:11.3,taxRate:13,deductible:true}]});assert.equal(o.taxSummary.grossCents,5655);assert.equal(o.items.reduce((n,i)=>n+i.tax.landedCents,0),5);
 await h.ok('POST',`/api/orders/purchase/${o.id}/approve`,{});await h.ok('POST',`/api/orders/purchase/${o.id}/inbound`,{items:[{line:0,productId:p.id,qty:1}]});await h.ok('POST',`/api/orders/purchase/${o.id}/inbound`,{});
 const docs=(await h.data()).stockDocs;assert.equal(docs.reduce((n,d)=>n+d.items.reduce((v,i)=>v+i.tax.inventoryCents,0),0),5005);assert.equal(docs.reduce((n,d)=>n+d.items.reduce((v,i)=>v+i.tax.grossCents,0),0),5655);assert.equal((await h.generate()).errors.length,0);
});
test('F20 replenishment transfer reuses validation, permissions and idempotency rather than over-moving stock',async t=>{
 const h=await setup(t,false),p=await h.product(),w=await h.ok('POST','/api/warehouses',{name:key()}),from=(await h.ok('GET','/api/data')).meta.defaultWh,b={from,to:w.id,items:[{productId:p.id,qty:5}],idempotencyKey:key()};
 await h.ok('POST','/api/replenishment/transfers',b);await h.ok('POST','/api/replenishment/transfers',b);assert.equal((await h.data()).products[0].wh[w.id],5);
});
test('F07 in-transit batch and serial identity survives partial receiving and returning without changing company quantity or cost',async t=>{
 const h=await setup(t,false),p=await h.product({stock:0,batch:true}),q=await h.product({stock:0,serial:true}),w=await h.ok('POST','/api/warehouses',{name:key()}),from=(await h.ok('GET','/api/data')).meta.defaultWh;
 await h.ok('POST','/api/stockdocs',{dir:'in',type:'其他入库',date:day(),wh:from,items:[{productId:p.id,qty:3,price:4,batchNo:'B-identity'},{productId:q.id,qty:2,price:5,serials:['TRANSIT-S1','TRANSIT-S2']}]});let o=await h.write('/api/staged-transfers',{date:day(),from,to:w.id,items:[{productId:p.id,qty:3},{productId:q.id,qty:2,serials:['TRANSIT-S1','TRANSIT-S2']}]});o=await h.write(`/api/staged-transfers/${o.id}/dispatch`,{version:o.version});o=await h.write(`/api/staged-transfers/${o.id}/receive`,{version:o.version,lines:[{line:0,qty:1},{line:1,qty:1,serials:['TRANSIT-S1']}]});o=await h.write(`/api/staged-transfers/${o.id}/return`,{version:o.version,reason:'余货退回',lines:[{line:0,qty:2},{line:1,qty:1,serials:['TRANSIT-S2']}]});assert.equal(o.status,'已完成');const d=await h.data();assert.equal(d.products.find(x=>x.id===p.id).stock,3);assert.equal(d.products.find(x=>x.id===p.id).cost,4);assert.equal(d.serials.find(x=>x.sn==='TRANSIT-S1').wh,w.id);assert.equal(d.serials.find(x=>x.sn==='TRANSIT-S2').wh,from);assert.equal(d.batches.filter(x=>x.productId===p.id&&x.wh===w.id&&x.no==='B-identity').reduce((n,b)=>n+b.qty,0),1);
});
