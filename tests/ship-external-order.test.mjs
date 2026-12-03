import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { start, fixture, open } from './helpers/open-api.mjs';
let h, f, sql;
const receiver = { name:'买家',phone:'13800000000',province:'浙江',city:'杭州',district:'西湖',address:'示例地址' };
before(async()=>{h=await start();sql=new DatabaseSync(path.join(h.dir,'erp.db'));sql.exec('PRAGMA busy_timeout=5000');});
beforeEach(async()=>{await h.ok('POST','/api/clear',{password:'open-test-123'});f=await fixture(h,{},'crmeb');await h.ok('PUT','/api/settings',{overTolerancePct:50});});
after(async()=>{sql?.close();await h?.close();});
async function external(items){
 const rows=items||[{lineId:'L1',merchantSku:f.product.sku,qty:5,unitPriceCents:1000}];
 const r=await open(h,f.key,'POST','/api/open/v1/sales-orders',{shopId:f.shop.id,externalOrderId:crypto.randomUUID(),currency:'CNY',paidAt:'2026-12-01T10:00:00+08:00',receiver,items:rows,paidAmountCents:rows.reduce((s,l)=>s+l.qty*l.unitPriceCents,0)});
 assert.equal(r.status,201,JSON.stringify(r));return (await data()).sales.find(x=>x.id===r.data.data.saleId);
}
const data=async()=> (await h.ok('GET','/api/data')).data;
const item=(qty,line=0,unit='个')=>({line,productId:f.product.id,unit,qty});
const ship=(o,body)=>h.ok('POST',`/api/orders/sales/${o.id}/ship`,body);
const send=(o,body)=>h.admin('POST',`/api/orders/sales/${o.id}/ship`,body);
async function state(){const d=await data();return {products:d.products,docs:d.stockDocs,sales:d.sales,logs:d.stockLogs,reservations:sql.prepare('SELECT * FROM open_reservations ORDER BY id').all()};}
async function rejected(o,body,status=409,pattern=/超量/){const before=await state(),r=await send(o,body);assert.equal(r.status,status,JSON.stringify(r));assert.match(r.data.error,pattern);assert.deepEqual(await state(),before);}

test('合法电商数量允许旧客户端 allowOver:true，不依赖全局 50% 容差；策略只读不落库',async()=>{
 const o=await external();assert.deepEqual(o.fulfillmentPolicy,{external:true,warehouseId:f.warehouse.id,overTolerancePct:0,frozen:false});
 const raw=JSON.parse(sql.prepare("SELECT data FROM docs WHERE col='sales' AND id=?").get(o.id).data);assert.equal(raw.fulfillmentPolicy,undefined);
 const r=await ship(o,{wh:f.warehouse.id,items:[item(5)],allowOver:true});assert.equal(r.status,'已发货');const s=await state();assert.equal(s.products.find(p=>p.id===f.product.id).stock,495);assert.equal(s.docs.length,1);assert.equal(s.reservations[0].remaining,0);
});
test('真实超量在 allowOver=true/false/缺省及仅超来源行时都拒绝，库存和预占原样',async()=>{
 const o=await external();for(const flag of [true,false,undefined])await rejected(o,{wh:f.warehouse.id,items:[item(6)],...(flag===undefined?{}:{allowOver:flag})});
 const multi=await external([{lineId:'A',merchantSku:f.product.sku,qty:2,unitPriceCents:1000},{lineId:'B',merchantSku:f.product.sku,qty:3,unitPriceCents:1000}]);await rejected(multi,{items:[item(3,0)],allowOver:true});
 await rejected(multi,{items:[item(2,0),item(1,0)],allowOver:true});
});
test('分批发货保留剩余量和预占，累计真实超量拒绝，发完才结束',async()=>{
 const o=await external();const a=await ship(o,{items:[item(2)],allowOver:true});assert.equal(a.status,'待发货');assert.equal(a.items[0].fulfilledQty,2);assert.equal((await state()).reservations[0].remaining,3);
 await rejected(o,{items:[item(4)],allowOver:false});const b=await ship(o,{items:[item(3)],allowOver:true});assert.equal(b.status,'已发货');assert.equal((await state()).docs.length,2);assert.equal((await state()).products.find(p=>p.id===f.product.id).stock,495);
});
test('仅传仓库先发全部可执行量；已有部分出库时只发剩余量',async()=>{
 const a=await external();assert.equal((await ship(a,{wh:f.warehouse.id})).status,'已发货');const b=await external();await ship(b,{items:[item(2)],allowOver:true});const last=await ship(b,{wh:f.warehouse.id});assert.equal(last.status,'已发货');const d=(await data()).stockDocs.find(x=>x.id===last.lastStockDocId);assert.equal(d.items[0].qty,3);
});
test('换仓库即使该仓有足够库存也拒绝，不消耗原仓预占',async()=>{
 const o=await external(),w=await h.ok('POST','/api/warehouses',{name:'其他仓'});await h.ok('POST','/api/stockdocs',{dir:'in',type:'其他入库',wh:w.id,items:[{productId:f.product.id,qty:10,price:2}]});await rejected(o,{wh:w.id,items:[item(1)],allowOver:true},409,/预占仓库/);
});
test('普通销售、采购和仅文件导入标记的销售仍沿用原容差与仓库选择',async()=>{
 const w=await h.ok('POST','/api/warehouses',{name:'普通仓'});await h.ok('POST','/api/stockdocs',{dir:'in',type:'其他入库',wh:w.id,items:[{productId:f.product.id,qty:10,price:2}]});
 for(const fileMarker of [false,true]){
  const o=await h.ok('POST','/api/orders/sales',{partyId:f.customer.id,date:new Date().toISOString().slice(0,10),items:[{productId:f.product.id,qty:2,price:10}]});
  if(fileMarker){const raw=JSON.parse(sql.prepare("SELECT data FROM docs WHERE col='sales' AND id=?").get(o.id).data);raw.ecommerceOrderId='file-only';raw.wh=f.warehouse.id;sql.prepare("UPDATE docs SET data=? WHERE col='sales' AND id=?").run(JSON.stringify(raw),o.id);}
  assert.equal((await data()).sales.find(x=>x.id===o.id).fulfillmentPolicy,undefined);assert.equal((await ship(o,{wh:w.id,items:[item(3)],allowOver:true})).status,'已发货');
 }
 const supplier=await h.ok('POST','/api/suppliers',{name:'供应商'}),p=await h.ok('POST','/api/orders/purchase',{partyId:supplier.id,date:new Date().toISOString().slice(0,10),items:[{productId:f.product.id,qty:2,price:2}]});await h.ok('POST',`/api/orders/purchase/${p.id}/approve`,{});assert.equal((await h.ok('POST',`/api/orders/purchase/${p.id}/inbound`,{wh:w.id,items:[item(3)],allowOver:true})).status,'已入库');
});
test('全部出库后新请求不再扣库，已有 shipKey 重放只返回原出库单',async()=>{
 const o=await external(),body={items:[item(5)],allowOver:true,shipKey:'one-shipment'};const first=await ship(o,body),before=await state();assert.equal((await ship(o,body)).lastStockDocId,first.lastStockDocId);assert.deepEqual(await state(),before);
 const r=await send(o,{wh:f.warehouse.id,items:[item(1)],allowOver:true});assert.equal(r.status,400);assert.deepEqual(await state(),before);
});
test('作废销售单和冻结来源禁止发货，且不恢复被释放的预占',async()=>{
 const cancelled=await external();await h.ok('POST',`/api/orders/sales/${cancelled.id}/cancel`,{});await rejected(cancelled,{items:[item(1)],allowOver:true},400,/状态|操作/);
 const frozen=await external();sql.prepare("UPDATE open_orders SET state='frozen' WHERE sale_id=?").run(frozen.id);await rejected(frozen,{items:[item(1)],allowOver:true},409,/冻结/);
});
test('待审数量占用额度，修改排除自身、其他待审量仍累计；审核只扣一次',async()=>{
 const o=await external();await h.ok('PUT','/api/settings',{docApprove:{out:true,in:false}});
 const a=await ship(o,{items:[item(2)],allowOver:true}),b=await ship(o,{items:[item(2)],allowOver:true});assert.equal(a.lastStockDocStatus,'待审核');assert.equal((await state()).products.find(p=>p.id===f.product.id).stock,500);await rejected(o,{items:[item(2)],allowOver:true});
 const doc=(await data()).stockDocs.find(x=>x.id===a.lastStockDocId);await h.ok('PUT',`/api/stockdocs/${doc.id}`,{dir:'out',type:'销售出库',wh:doc.wh,srcOrderId:o.id,srcOrderKind:'sales',allowOver:true,items:[{productId:f.product.id,sourceLine:0,qty:3,sale:10}]});
 await h.ok('POST',`/api/stockdocs/${a.lastStockDocId}/approve`,{});await h.ok('POST',`/api/stockdocs/${b.lastStockDocId}/approve`,{});const s=await state();assert.equal(s.products.find(p=>p.id===f.product.id).stock,495);assert.equal(s.sales.find(x=>x.id===o.id).status,'已发货');
});
test('待审期间冻结或作废来源，审核被拒绝且事务回滚',async()=>{
 for(const freeze of [true,false]){
  const o=await external();await h.ok('PUT','/api/settings',{docApprove:{out:true,in:false}});const pending=await ship(o,{items:[item(2)],allowOver:true});
  if(freeze)sql.prepare("UPDATE open_orders SET state='frozen' WHERE sale_id=?").run(o.id);else {const raw=JSON.parse(sql.prepare("SELECT data FROM docs WHERE col='sales' AND id=?").get(o.id).data);raw.status='已作废';sql.prepare("UPDATE docs SET data=? WHERE col='sales' AND id=?").run(JSON.stringify(raw),o.id);}
  const before=await state();assert.equal((await h.admin('POST',`/api/stockdocs/${pending.lastStockDocId}/approve`,{})).status,409);assert.deepEqual(await state(),before);
 }
});
test('作废已出库单原路恢复库存和预占，后续可按恢复后的余量重新发货',async()=>{
 const o=await external(),first=await ship(o,{items:[item(2)],allowOver:true});await h.ok('POST',`/api/stockdocs/${first.lastStockDocId}/void`,{reason:'撤回'});const s=await state();assert.equal(s.products.find(p=>p.id===f.product.id).stock,500);assert.equal(s.reservations[0].remaining,5);assert.equal((await ship(o,{wh:f.warehouse.id,allowOver:true})).status,'已发货');
});
test('直接库存开单及修改待审单使用同一电商守卫和数量政策',async()=>{
 const o=await external(),body={dir:'out',type:'销售出库',wh:f.warehouse.id,srcOrderId:o.id,srcOrderKind:'sales',allowOver:true};
 const before=await state();assert.equal((await h.admin('POST','/api/stockdocs',{...body,items:[{productId:f.product.id,sourceLine:0,qty:6}]})).status,409);assert.deepEqual(await state(),before);
 const doc=await h.ok('POST','/api/stockdocs',{...body,items:[{productId:f.product.id,sourceLineId:o.items[0].lineId,qty:2,sale:10}]});assert.equal(doc.status,'正常');assert.equal((await data()).products.find(p=>p.id===f.product.id).stock,498);
});
test('辅助单位按基本数量判断，不因单位名称或同商品拆行绕过上限',async()=>{
 await h.ok('PUT','/api/ecommerce/sku-mappings',{shopId:f.shop.id,externalSkuId:'BOX',productId:f.product.id,unit:'箱'});
 const o=await external([{lineId:'box',externalSkuId:'BOX',qty:2,unitPriceCents:3000}]);await ship(o,{items:[item(1,0,'箱')],allowOver:true});await rejected(o,{items:[item(4)],allowOver:true});assert.equal((await ship(o,{items:[item(3)],allowOver:true})).status,'已发货');
});
test('非默认预占仓发货不传 wh 时自动回退到预占仓',async()=>{
 const o=await external();
 const r=await h.ok('POST',`/api/orders/sales/${o.id}/ship`,{items:[item(2)],allowOver:true});
 assert.equal(r.wh,f.warehouse.id);
 assert.equal((await state()).reservations[0].remaining,3);
});
