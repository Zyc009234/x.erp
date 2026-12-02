import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setup,day,key} from './helpers/audit-v2182.mjs';
const png='data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a4ioAAAAASUVORK5CYII=';
async function imageStatus(h,url,token){const r=await fetch(h.base+url,{headers:{Authorization:'Bearer '+token}});await r.arrayBuffer();return r.status;}

test('P1-11 ordinary sales/purchase fulfillment requires inventory permission and cannot move stock otherwise',async t=>{
 const h=await setup(t,false),p=await h.product();
 for(const kind of ['sales','purchase']){
  const c=await h.party(kind==='purchase'),o=await h.ok('POST',`/api/orders/${kind}`,{partyId:c.id,date:day(),items:[{productId:p.id,qty:1,price:10}]});
  if(kind==='purchase')await h.ok('POST',`/api/orders/${kind}/${o.id}/approve`,{});
  const u=await h.user([kind,'parties.all']),path=`/api/orders/${kind}/${o.id}/${kind==='sales'?'ship':'inbound'}`;
  const before=(await h.data()).products.find(x=>x.id===p.id).stock;assert.equal((await h.admin('POST',path,{},u.token)).status,403);
  assert.equal((await h.data()).products.find(x=>x.id===p.id).stock,before);
  const full=await h.user([kind,'parties.all',kind==='sales'?'inv.out':'inv.in']);await h.ok('POST',path,{},full.token);
 }
});

test('P1-17 inventory-cost permission alone cannot reveal project costs through bulk data',async t=>{
 const h=await setup(t,false),u=await h.user(['project.view','project.approve','inv.cost','inv.view','inv.others','sales','parties.all']),p=await h.product(),c=await h.party();
 let project=await h.write('/api/projects',{name:key(),managerId:u.id});
 project=await h.write(`/api/projects/${project.id}/actions/submit`,{version:project.version});
 project=await h.ok('POST',`/api/projects/${project.id}/actions/approve`,{version:project.version,idempotencyKey:key()},u.token);
 const sale=await h.ok('POST','/api/orders/sales',{projectId:project.id,partyId:c.id,date:day(),items:[{productId:p.id,qty:1,price:10}]});await h.ok('POST',`/api/orders/sales/${sale.id}/ship`,{});
 const d=(await h.ok('GET','/api/data',undefined,u.token)).data;
 assert.equal(d.sales.find(o=>o.id===sale.id).items[0].cost,undefined);
 const docs=d.stockDocs.filter(o=>o.projectId===project.id),logs=d.stockLogs.filter(o=>o.projectId===project.id);assert.ok(docs.length&&logs.length);
 for(const doc of docs)for(const i of doc.items){assert.equal(i.price,undefined);assert.equal(i.costCents,undefined);}
 for(const l of logs)for(const k of ['cost','costAfter','costCents'])assert.equal(l[k],undefined);
 assert.equal(d.products.find(x=>x.id===p.id).cost,5);
 assert.equal((await h.data()).sales.find(o=>o.id===sale.id).items[0].cost,5);
});

test('P1-16 existing-contract generation, retry and edits recheck custom-field read permissions',async t=>{
 const h=await setup(t,false),f=await h.ok('POST','/api/product-fields',{code:'secret',name:'内部字段',readPerm:'finance'}),p=await h.product({customValues:{[f.id]:'机密'}}),c=await h.party();
 const o=await h.ok('POST','/api/orders/sales',{partyId:c.id,date:day(),items:[{productId:p.id,qty:1,price:10}]});
 const ct=await h.write(`/api/orders/sales/${o.id}/contracts`,{version:o.version});assert.equal(ct.sourceSnapshot.items[0].customValues[f.id],'机密');
 const u=await h.user(['sales','parties.all']),body={idempotencyKey:key(),version:o.version};
 for(let n=0;n<2;n++){const r=await h.ok('POST',`/api/orders/sales/${o.id}/contracts`,body,u.token);assert.equal(r.id,ct.id);assert.equal(r.sourceSnapshot.items[0].customValues[f.id],undefined);assert.equal(r.sourceSnapshot.items[0].customFieldLabels[f.id],undefined);}
 const edit=await h.ok('PUT',`/api/contracts/${ct.id}`,{...ct,version:ct.version,title:'仅改标题'},u.token);assert.equal(edit.sourceSnapshot.items[0].customValues[f.id],undefined);
 assert.equal((await h.data()).contracts.find(x=>x.id===ct.id).sourceSnapshot.items[0].customValues[f.id],'机密');
});

test('P1-15 correcting a return reason never returns hidden cost while retaining the stored cost',async t=>{
 const h=await setup(t,false),p=await h.product({cost:7}),u=await h.user(['sales','parties','prod.view']);
 const c=await h.ok('POST','/api/customers',{name:key()},u.token);
 const r=await h.ok('POST','/api/orders/salesReturn',{partyId:c.id,date:day(),reasonId:'rr0',items:[{productId:p.id,qty:1,price:10}]},u.token);
 assert.equal(r.items[0].cost,undefined);
 const corrected=await h.ok('POST',`/api/returns/salesReturn/${r.id}/reason`,{version:r.version,reasonId:'rr2',correctionNote:'复核'},u.token);
 assert.equal(corrected.items[0].cost,undefined);assert.equal(corrected.reasonCorrections.length,1);
 assert.equal((await h.data()).salesReturns.find(o=>o.id===r.id).items[0].cost,7);
});

test('P1-14 stock tax snapshots follow cost/sale-price permissions, including warehouse-created receipt responses',async t=>{
 const h=await setup(t,false),p=await h.product(),s=await h.party(true),c=await h.party();
 const wh=await h.user(['inv.view','inv.others','inv.in','inv.out']);
 const po=await h.ok('POST','/api/orders/purchase',{partyId:s.id,date:day(),taxMode:'inclusive',items:[{productId:p.id,qty:1,price:113,taxRate:13,deductible:true}]});await h.ok('POST',`/api/orders/purchase/${po.id}/approve`,{});
 const receipt=await h.ok('POST','/api/stockdocs',{dir:'in',type:'采购入库',srcOrderKind:'purchase',srcOrderId:po.id,items:[{productId:p.id,qty:1,sourceLine:0}]},wh.token);assert.equal(receipt.items[0].tax,undefined);assert.equal(receipt.items[0].price,undefined);
 const so=await h.ok('POST','/api/orders/sales',{partyId:c.id,date:day(),taxMode:'inclusive',items:[{productId:p.id,qty:1,price:113,taxRate:13}]});await h.ok('POST',`/api/orders/sales/${so.id}/ship`,{});
 const d=(await h.ok('GET','/api/data',undefined,wh.token)).data;for(const doc of d.stockDocs)for(const i of doc.items){assert.equal(i.tax,undefined);assert.equal(i.price,undefined);assert.equal(i.sale,undefined);}
 const seller=await h.user(['sales','parties.all','inv.view','inv.others']);const allowed=(await h.ok('GET','/api/data',undefined,seller.token)).data.stockDocs.find(d=>d.srcOrderId===so.id);
 assert.equal(allowed.items[0].tax.grossCents,11300);assert.equal(allowed.items[0].price,undefined);
});

test('P1-13 sales staff can maintain their receipt attachments but cannot read/write another customer receipt',async t=>{
 const h=await setup(t,false),p=await h.product(),u=await h.user(['sales','parties','prod.view']);
 const sale=async(token)=>{const c=await h.ok('POST','/api/customers',{name:key()},token);const o=await h.ok('POST','/api/orders/sales',{partyId:c.id,date:day(),items:[{productId:p.id,qty:1,price:10}]},token);return h.ok('POST',`/api/orders/sales/${o.id}/pay`,{amount:10},token);};
 const own=await sale(u.token),other=await sale(h.token),a=await h.ok('POST',`/api/finance/${own.lastFinanceId}/images`,{data:png},u.token),b=await h.ok('POST',`/api/finance/${other.lastFinanceId}/images`,{data:png});
 assert.equal(await imageStatus(h,`/api/finance/${own.lastFinanceId}/images/${a.key}`,u.token),200);
 assert.equal(await imageStatus(h,`/api/finance/${other.lastFinanceId}/images/${b.key}`,u.token),403);
 assert.equal((await h.admin('POST',`/api/finance/${other.lastFinanceId}/images`,{data:png},u.token)).status,403);
 assert.equal((await h.admin('DELETE',`/api/finance/${other.lastFinanceId}/images/${b.key}`,{},u.token)).status,403);
 assert.equal(await imageStatus(h,`/api/finance/${other.lastFinanceId}/images/${b.key}`,h.token),200);
 await h.ok('DELETE',`/api/finance/${own.lastFinanceId}/images/${a.key}`,{},u.token);
});

test('P1-12 product image endpoint cannot read purchase, payment, expense or finance attachments',async t=>{
 const h=await setup(t,false),p=await h.product(),u=await h.user(['prod.view']),s=await h.party(true);
 await h.ok('PUT',`/api/products/${p.id}/image`,{data:png});assert.equal(await imageStatus(h,`/api/products/${p.id}/image`,u.token),200);
 const po=await h.ok('POST','/api/orders/purchase',{partyId:s.id,date:day(),items:[{productId:p.id,qty:1,price:5}]});
 const pi=await h.ok('POST',`/api/orders/purchase/${po.id}/images`,{data:png});
 const f=await h.ok('POST','/api/finance',{date:day(),type:'expense',category:'其他支出',amount:1});const fi=await h.ok('POST',`/api/finance/${f.id}/images`,{data:png});
 const e=await h.ok('POST','/api/expenses',{date:day(),applicant:'管理员',reason:'凭证',lines:[{category:'差旅费',amount:1}]});
 const ei=await h.ok('POST',`/api/expenses/${e.id}/images`,{data:png});await h.ok('POST',`/api/expenses/${e.id}/approve`,{});await h.ok('POST',`/api/expenses/${e.id}/pay`,{});
 const py=await h.ok('POST',`/api/expenses/${e.id}/payimages`,{data:png});
 for(const id of [`po_${po.id}_${pi.key}`,`fin_${f.id}_${fi.key}`,`bx_${e.id}_${ei.imgs[0]}`,`py_${e.id}_${py.payImgs[0]}`])assert.equal(await imageStatus(h,`/api/products/${id}/image`,u.token),404,id);
});
