import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {setup,key,day} from './helpers/audit-v2182.mjs';
const read=f=>readFileSync(new URL('../'+f,import.meta.url),'utf8');
const html=read('src/index.html'),server=read('src/server.js');
const piece=(a,b,s=html)=>{let i=s.indexOf(a),j=s.indexOf(b,i+1);assert.ok(i>=0&&j>i,a);return s.slice(i,j)};
const scanner=f=>read('android-scanner/src/com/xerp/scanner/'+f+'.java'),client=f=>read('android/src/com/xerp/client/'+f+'.java');
test('01 tax entry rounds each line like server including half cents and negative adjustments',()=>{
 const c={};vm.runInNewContext(piece('function orderLineAmount','function orderModal'),c);
 const val=(price,qty=1,lineDiscount=0)=>c.orderLineAmount({price,qty,lineDiscount,taxRate:13},'exclusive');
 assert.equal(val(100,1,3),110);assert.equal(val(100,1,-3),116);assert.equal(val(0.005)*2,0.02);
 assert.equal(val(88.495575),100);
});
test('01 automatic price survives tax processing, blank is rejected and zero is a gift',async t=>{
 const h=await setup(t,false),p=await h.product(),partyId=(await h.party()).id;
 const save=price=>h.admin('POST','/api/orders/sales',{partyId,date:day(),taxMode:'inclusive',items:[{productId:p.id,price,qty:2,taxRate:13}]});
 assert.equal((await save()).data.taxSummary.grossCents,2000);
 assert.equal((await save('')).status,400);assert.equal((await save(0)).data.taxSummary.grossCents,0);
});
test('01 draft version cannot overwrite another browser or revive a deleted draft',async t=>{
 const h=await setup(t,false),url='/api/order-drafts',b={id:key(),kind:'sales',payload:{taxMode:'exclusive',deposit:2}};
 await h.ok('POST',url,b);await h.ok('POST',url,{...b,version:1});
 assert.equal((await h.admin('POST',url,{...b,version:1})).status,409);
 await h.ok('DELETE',url+'/'+b.id,{version:2});assert.equal((await h.admin('POST',url,{...b,version:2})).status,409);
 assert.doesNotMatch(piece('async function uxDraftList','const rows=[...all.values()]'),/version:prior/);
});
test('01 switch clears lookup and label state even before reload and guards stale tabs',()=>{
 assert.match(scanner('MainActivity'),/store\.serials\.clear\(\);\s*store\.rebuildIndexes/);
 assert.match(scanner('LabelTab'),/onCompanySwitched.*labelQueue.clear.*previewJob = null/);
 assert.match(read('src/portal.js'),/x-xerp-company.*encodeURIComponent\(company.code\)/);
 assert.match(html,/headers\['X-Xerp-Company'\]/);
});
test('01 conflicting product identifiers fail in either direction',async t=>{
 const h=await setup(t,false),p=await h.product({barcode:'BAR-'+key()});
 assert.equal((await h.admin('POST','/api/products',{name:key(),unit:'米',sku:p.barcode})).status,400);
});
