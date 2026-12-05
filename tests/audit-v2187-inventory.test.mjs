import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setup,day} from './helpers/audit-v2182.mjs';
const init=async t=>{const h=await setup(t,false);await h.ok('PUT','/api/settings',{agriApproval:{farm:false,grain:false},modules:['inventory','products','sales','purchase','parties','finance','hr','agri','repairs','bom']});return h;};
const product=async(h,p)=>(await h.data()).products.find(x=>x.id===p.id);
const grain=(h,p,b={})=>h.ok('POST','/api/graindocs',{productId:p.id,farmerName:'粮农',grossWeight:10,unitPrice:5,...b});
test('P1-03/04/05 freedom assembly accumulates duplicate rows, conserves actual cost, and reverses both documents',async t=>{
 const h=await init(t),p=await h.product({stock:30,cost:5}),target=await h.product({stock:0});
 const r=await h.ok('POST','/api/inventory/assemble',{targetProductId:target.id,targetQty:1,components:[{productId:p.id,qty:1,price:100},{productId:p.id,qty:2,price:100}]});
 assert.equal((await product(h,p)).stock,27);assert.equal(r.totalCost,15);assert.equal((await product(h,target)).cost,15);
 const docs=(await h.data()).stockDocs.filter(x=>[r.outDocNo,r.inDocNo].includes(x.no));assert.ok(docs.every(x=>x.bomGroup===docs[0].bomGroup));
 await h.ok('POST','/api/stockdocs/'+docs.find(x=>x.dir==='out').id+'/void',{});assert.equal((await product(h,p)).stock,30);assert.equal((await product(h,target)).stock,0);
 const a=await h.product({stock:0,cost:10}),b=await h.product({stock:0,cost:10}),c=await h.product({stock:1,cost:100});
 await h.ok('POST','/api/inventory/assemble',{mode:'disassemble',targetProductId:c.id,targetQty:1,components:[{productId:a.id,qty:1,price:10},{productId:b.id,qty:1,price:10}]});
 assert.equal((await product(h,a)).stock*(await product(h,a)).cost+(await product(h,b)).stock*(await product(h,b)).cost,100);
});
test('P1-06/P2-08 free assembly honors approval, unit and backdate rules and never leaks cost',async t=>{
 const h=await init(t),p=await h.product(),target=await h.product({stock:0}),u=await h.user(['inv.in','inv.out']);const body={targetProductId:target.id,targetQty:1,components:[{productId:p.id,qty:1}]};
 await h.ok('PUT','/api/settings',{docApprove:{in:true,out:true}});assert.equal((await h.admin('POST','/api/inventory/assemble',body,u.token)).status,409);
 await h.ok('PUT','/api/settings',{docApprove:{in:false,out:false}});assert.equal((await h.admin('POST','/api/inventory/assemble',{...body,targetQty:.5})).status,400);
 assert.equal((await h.admin('POST','/api/inventory/assemble',{...body,date:'2020-01-01'},u.token)).status,403);
 const r=await h.ok('POST','/api/inventory/assemble',body,u.token);assert.equal(r.unitCost,undefined);assert.equal(r.totalCost,undefined);
});
test('P1-07 grain kg/斤/吨 conversion preserves physical quantity and inventory value',async t=>{
 const h=await init(t),p=await h.product({unit:'吨',stock:2,cost:2000,dec:true});const g=await grain(h,p,{grossWeight:1000,weightUnit:'kg',unitPrice:2});
 assert.equal(g.stockQty,1);assert.equal((await product(h,p)).stock,3);assert.equal((await product(h,p)).cost,2000);
 await h.ok('POST','/api/graindocs/'+g.id+'/void',{});assert.equal((await product(h,p)).stock,2);
 const unknown=await h.product({unit:'箱'});assert.equal((await h.admin('POST','/api/graindocs',{productId:unknown.id,farmerName:'农户',grossWeight:100,unitPrice:2,weightUnit:'kg'})).status,400);
});
test('P1-08/09 pending grain edits never post stock and linked stock document cannot detach/delete',async t=>{
 const h=await init(t),p=await h.product({stock:30});await h.ok('PUT','/api/settings',{docApprove:{in:true,out:true}});const g=await grain(h,p);
 await h.ok('PUT','/api/graindocs/'+g.id,{grossWeight:20});assert.equal((await product(h,p)).stock,30);let d=(await h.data()).stockDocs.find(x=>x.id===g.stockDocId);assert.equal(d.items[0].qty,20);assert.equal(d.status,'待审核');
 for(const method of ['PUT','DELETE'])assert.equal((await h.admin(method,'/api/stockdocs/'+d.id,{})).status,409);
 await h.ok('POST','/api/stockdocs/'+d.id+'/approve',{});assert.equal((await product(h,p)).stock,50);await h.ok('POST','/api/graindocs/'+g.id+'/void',{});assert.equal((await product(h,p)).stock,30);
});
test('P1-08 posted grain reprice updates stock valuation/document; consumed receipts cannot be rewritten',async t=>{
 const h=await init(t),p=await h.product({stock:0});const g=await grain(h,p);await h.ok('PUT','/api/graindocs/'+g.id,{unitPrice:8});assert.equal((await product(h,p)).cost,8);assert.equal((await h.data()).stockDocs.find(x=>x.id===g.stockDocId).items[0].price,8);
 await h.ok('POST','/api/stockdocs',{dir:'out',type:'其他出库',items:[{productId:p.id,qty:1}]});assert.equal((await h.admin('PUT','/api/graindocs/'+g.id,{grossWeight:20})).status,409);
});
test('P1-10 grain receipt/sale reversals preserve exact original batches',async t=>{
 const h=await init(t),p=await h.product({stock:1,batch:true});const before=(await h.data()).batches.filter(b=>b.productId===p.id).map(({no,qty,expDate})=>({no,qty,expDate}));
 const g=await grain(h,p);await h.ok('POST','/api/graindocs/'+g.id+'/void',{});assert.deepEqual((await h.data()).batches.filter(b=>b.productId===p.id).map(({no,qty,expDate})=>({no,qty,expDate})),before);
 const out=await grain(h,p,{dir:'out',grossWeight:1});await h.ok('POST','/api/graindocs/'+out.id+'/void',{});assert.deepEqual((await h.data()).batches.filter(b=>b.productId===p.id).map(({no,qty,expDate})=>({no,qty,expDate})),before);
});
test('P1-11 grain point-price edits recompute from original base price, even after repeated edits',async t=>{
 const h=await init(t),p=await h.product({unit:'kg',stock:0,dec:true});const g=await grain(h,p,{grossWeight:100,unitPrice:3,calcMode:'price',moisture:20,stdMoisture:14,moisturePricePerPt:.1});assert.equal(g.totalAmount,240);
 const e=await h.ok('PUT','/api/graindocs/'+g.id,{moisture:14});assert.equal(e.totalAmount,300);assert.equal(e.unitPrice,3);assert.equal((await product(h,p)).cost,3);
 const x=await h.ok('PUT','/api/graindocs/'+g.id,{moisture:20});assert.equal(x.totalAmount,240);
});
test('P2-13 automatic and preferred expired batches cannot ship; valid/scrap batches remain usable',async t=>{
 const h=await init(t),p=await h.product({stock:0,batch:true}),c=await h.party();await h.ok('POST','/api/stockdocs',{dir:'in',type:'其他入库',items:[{productId:p.id,qty:2,price:5,batchNo:'old',expDate:'2020-01-01'}]});
 const o=await h.ok('POST','/api/orders/sales',{partyId:c.id,date:day(),items:[{productId:p.id,qty:1,price:10}]});assert.equal((await h.admin('POST','/api/orders/sales/'+o.id+'/ship',{})).status,409);assert.equal((await product(h,p)).stock,2);
 await h.ok('POST','/api/stockdocs',{dir:'out',type:'报损出库',items:[{productId:p.id,qty:1}]});assert.equal((await product(h,p)).stock,1);
 for(const no of ['validA','validB'])await h.ok('POST','/api/stockdocs',{dir:'in',type:'其他入库',items:[{productId:p.id,qty:2,price:5,batchNo:no,expDate:String(new Date().getFullYear()+2)+'-01-01'}]});
 const preferred=(await h.data()).batches.find(b=>b.productId===p.id && b.no==='validA');const doc=await h.ok('POST','/api/stockdocs',{dir:'out',type:'销售出库',items:[{productId:p.id,qty:3,preferBatch:preferred.id}]});assert.equal(doc.items[0].batches.find(b=>b.no==='validA').qty,2);assert.equal(doc.items[0].batches.find(b=>b.no==='validB').qty,1);assert.equal((await product(h,p)).stock,2);
});
