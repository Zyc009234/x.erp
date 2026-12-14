import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import vm from 'node:vm';
import { start } from './helpers/open-api.mjs';
const m=createRequire(import.meta.url)('../src/tax-money.js');
let h,p,c,su;
const day=()=>new Date().toLocaleDateString('en-CA');
before(async()=>{h=await start();await h.ok('PUT','/api/settings',{modules:['inventory','products','sales','purchase','parties','finance'],docApprove:{in:false,out:false}});p=await h.ok('POST','/api/products',{name:'税价商品',unit:'个',stock:100,cost:1,price:113});c=await h.ok('POST','/api/customers',{name:'税客户'});su=await h.ok('POST','/api/suppliers',{name:'税供应商'});});
after(async()=>h?.close());
test('decimal tax arithmetic, residual allocation and browser script syntax',()=>{
 assert.equal(m.amount('3','0.335'),101);assert.deepEqual(m.split(2,[1,1,1]),[1,1,0]);assert.equal(m.parts(11300,1300).netCents,10000);
 const html=fs.readFileSync(new URL('../src/index.html',import.meta.url),'utf8');for(const match of html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g))new vm.Script(match[1]);
});
test('mixed tax rates, discounts and net input preserve gross settlement',async()=>{
 const o=await h.ok('POST','/api/orders/sales',{partyId:c.id,date:day(),taxMode:'exclusive',discount:3,items:[{productId:p.id,qty:1,price:100,taxRate:13},{productId:p.id,qty:1,price:100,taxRate:9}]});
 assert.equal(o.taxSummary.grossCents,21900);assert.equal(o.items[0].price,113);assert.equal(o.taxSummary.netCents+o.taxSummary.taxCents,21900);assert.equal(o.items.reduce((a,i)=>a+i.tax.discountCents,0),300);
 assert.equal((await h.admin('POST','/api/orders/sales',{partyId:c.id,date:day(),taxMode:'exclusive',items:[{productId:p.id,qty:1,price:100,taxRate:101}]})).status,400);
});
test('partial purchase receipts use deductible inventory value and retain tax cents',async()=>{
 const o=await h.ok('POST','/api/orders/purchase',{partyId:su.id,date:day(),taxMode:'inclusive',discount:0.01,items:[{productId:p.id,qty:3,price:113,taxRate:13,deductible:true}]});
 await h.ok('POST',`/api/orders/purchase/${o.id}/approve`,{});
 for(let k=0;k<3;k++)await h.ok('POST',`/api/orders/purchase/${o.id}/inbound`,{wh:'w1',items:[{line:0,productId:p.id,qty:1}]});
 const docs=(await h.ok('GET','/api/data')).data.stockDocs.filter(d=>d.srcOrderId===o.id);
 assert.equal(docs.reduce((a,d)=>a+d.items[0].tax.grossCents,0),o.items[0].tax.grossCents);
 assert.equal(docs.reduce((a,d)=>a+d.items[0].tax.inventoryCents,0),o.items[0].tax.netCents);
 assert.equal(Math.round(docs.reduce((a,d)=>a+d.items[0].price,0)*100),o.items[0].tax.netCents);
 const edit=await h.admin('PUT',`/api/orders/purchase/${o.id}`,{partyId:su.id,date:day(),taxMode:'inclusive',items:[{productId:p.id,qty:3,price:113,taxRate:9}]});assert.equal(edit.status,409);
});
test('taxed returns inherit original line and absorb final rounding',async()=>{
 const o=await h.ok('POST','/api/orders/sales',{partyId:c.id,date:day(),taxMode:'inclusive',discount:0.01,items:[{productId:p.id,qty:3,price:113,taxRate:13}]});
 await h.ok('POST',`/api/orders/sales/${o.id}/ship`,{wh:'w1'});
 const rs=[];for(let k=0;k<3;k++)rs.push(await h.ok('POST','/api/orders/salesReturn',{partyId:c.id,date:day(),srcId:o.id,reasonId:'rr0',items:[{productId:p.id,srcLine:0,qty:1,price:113}]}));
 assert.equal(rs.reduce((a,r)=>a+r.taxSummary.grossCents,0),o.taxSummary.grossCents);
 assert.equal(rs.reduce((a,r)=>a+r.taxSummary.taxCents,0),o.taxSummary.taxCents);
 const legacy=await h.ok('POST','/api/orders/sales',{partyId:c.id,date:day(),items:[{productId:p.id,qty:1,price:113}]});assert.equal(legacy.pricingVersion,undefined);
});
test('freight penny and deductible slices conserve all amounts across three deliveries',async()=>{
 const o=await h.ok('POST','/api/orders/sales',{partyId:c.id,date:day(),taxMode:'inclusive',shippingFee:0.01,shippingTaxRate:0,items:[{productId:p.id,qty:3,price:113,taxRate:13}]});
 for(let k=0;k<3;k++)await h.ok('POST',`/api/orders/sales/${o.id}/ship`,{wh:'w1',items:[{productId:p.id,qty:1}]});
 const docs=(await h.ok('GET','/api/data')).data.stockDocs.filter(d=>d.srcOrderId===o.id);
 assert.equal(docs.reduce((a,d)=>a+d.items[0].tax.freightGrossCents,0),1);
 assert.equal(docs.reduce((a,d)=>a+d.items[0].tax.freightNetCents,0),1);
 for(const d of docs)assert.equal(d.items[0].tax.grossCents,d.items[0].tax.netCents+d.items[0].tax.taxCents);
});
test('invoice mismatch is visible without rewriting order tax snapshots',async()=>{
 const o=await h.ok('POST','/api/orders/sales',{partyId:c.id,date:day(),taxMode:'inclusive',items:[{productId:p.id,qty:2,price:113,taxRate:13}]});
 const first=await h.ok('POST','/api/invoices',{partyId:c.id,dir:'out',date:day(),amount:113,taxRate:13,status:'已开具',invNo:'REG13',orderKind:'sales',orderId:o.id});assert.equal(first.orderTaxCheck.status,'partial');
 const second=await h.ok('POST','/api/invoices',{partyId:c.id,dir:'out',date:day(),amount:113,taxRate:9,status:'已开具',invNo:'REG9',orderKind:'sales',orderId:o.id});assert.equal(second.orderTaxCheck.status,'difference');
 assert.equal((await h.ok('GET','/api/data')).data.sales.find(x=>x.id===o.id).taxSummary.taxCents,2600);
});
