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
test('02 opening balance cannot be deleted; approval rejects a changed warehouse book',async t=>{
 const h=await setup(t,false),p=await h.product(),id=p.id;
 assert.equal((await h.admin('DELETE','/api/products/'+id)).status,409);
 const o=await h.ok('POST','/api/checkdocs',{productIds:[id]});
 await h.write('/api/stockdocs',{dir:'in',type:'其他入库',date:day(),items:[{productId:id,qty:3}]});
 const post=books=>h.admin('POST','/api/checkdocs/'+o.id+'/post',{version:o.version,lines:[{productId:id,counted:30}],books});
 assert.equal((await post({[id]:30})).status,409);assert.equal((await h.data()).products[0].stock,33);
 assert.equal((await post({[id]:33})).status,200);
});
test('02 serial kit has a per-line serial input and posts exactly the serial supplied',async t=>{
 const h=await setup(t,false),p=await h.product({stock:0,serial:true}),id=p.id;
 await h.write('/api/stockdocs',{dir:'in',type:'其他入库',date:day(),items:[{productId:id,qty:2,serials:['SX1','SX2']}]});
 const kit=await h.write('/api/kits',{name:key(),items:[{productId:id,qty:1}]});
 const sd=await h.write('/api/kits/'+kit.id+'/dispatch',{version:kit.version,count:1,serials:{0:['SX2']}});
 assert.deepEqual(sd.items[0].serials,['SX2']);assert.match(html,/textarea data-ag-kit-sn/);
});
test('02 repair stale removal cannot return another part and empty issue is voided',async t=>{
 const h=await setup(t,false);await h.ok('PUT','/api/settings',{modules:['inventory','sales','products','repairs']});
 const p=await h.product(),q=await h.product();
 const o=await h.ok('POST','/api/repairs',{deviceName:'A',parts:[p,q].map(x=>({productId:x.id,qty:1}))});
 const path='/api/repairs/'+o.id;
 const a=await h.ok('PUT',path,{partsVersion:0,removePartIndex:0});
 assert.equal((await h.admin('PUT',path,{partsVersion:0,removePartIndex:0})).status,409);
 await h.ok('PUT',path,{partsVersion:a.partsVersion,removePartIndex:0});
 const d=await h.data();assert.equal(d.stockDocs.find(x=>x.id===o.stockDocId).status,'已作废');assert.ok(d.products.every(x=>x.stock===30));
});
test('02 Android count and product entry respect task blind flag and four decimals',()=>{
 assert.match(scanner('StocktakeTab'),/activeDoc != null && activeDoc.blind/);
 assert.match(client('ScanActivity'),/isNull\("book"\)/);assert.match(scanner('ThumbNumpadDialog'),/dot > 4/);
 assert.match(scanner('ProductEditorSheet'),/u0.price = existing.units/);
 assert.doesNotMatch(scanner('ProductEditorSheet'),/Math.round\(qVal\)/);
 assert.match(scanner('StockMoveTab'),/cartWh.equals/);assert.match(client('MainActivity'),/void scanDocument/);
});
test('03 settlement excess against original weight and payment dates stay separate',()=>{
 const doc={id:'g',partyId:'c',date:'2026-01-01',dir:'out',status:'正常',no:'G',totalAmount:90,paid:90};
 const c={db:{customers:[{id:'c',name:'A'}],grainDocs:[doc],grainConfirmations:[{id:'c1',outDocId:'g',date:doc.date,confirmType:'station',status:'已审核',totalAmount:100}],grainSettlements:[{id:'s',no:'S',dir:'out',docIds:['g'],date:doc.date,confirmationIds:['c1'],status:'已结算',paid:100,totalAmount:100,appliedByDoc:{g:90},settlementDifference:10}],finance:[{category:'粮食销售',ref:'S',amount:100,date:'2026-02-05'}]},sum:(a,f)=>a.reduce((n,x)=>n+f(x),0)};
 vm.runInNewContext('let grainCache;'+piece('function grainSplit','function grainPartyEntries')+piece('function statementIdentity','function statementData'),c);
 assert.equal(c.grainLedger().kpi.receivable,0);
 c.db={...c.db,grainSettlements:c.db.grainSettlements.map(s=>({...s,confirmationIds:undefined}))};
 assert.equal(c.grainLedger().kpi.receivable,0);
 assert.equal(c.grainStatement('A','2026-01-01','2026-01-31').paid,0);
 assert.equal(c.grainStatement('A','2026-02-01','2026-02-28').paid,100);
});
test('03 stock date statement splits deliveries and counts deposits once',()=>{
 const c={db:{sales:[{id:'s',customerId:'c',no:'S',items:[{productId:'p',qty:5,price:10}]}],salesReturns:[],customers:[{id:'c',name:'A'}],suppliers:[],stockDocs:[2,3].map((qty,i)=>({date:'2026-0'+(i+1)+'-01',dir:'out',status:'正常',srcOrderId:'s',items:[{productId:'p',qty}]})),finance:[{date:'2026-01-01',category:'销售定金',ref:'S',amount:5}]},
 ORD:{sales:{db:'sales',partyKey:'customerId'},salesReturn:{db:'salesReturns',partyKey:'customerId'}},sum:(a,f)=>a.reduce((n,x)=>n+f(x),0),orderTotal:()=>50,normPartyName:()=>'',can:()=>true,currencyFor:()=>'CNY',acctName:()=>''};
 vm.runInNewContext(piece('function statementIdentity','function pageStatement'),c);
 const a=c.statementData('A','2026-02-01','2026-02-28','sale','stock').acc[0];assert.equal(a.open,15);assert.equal(a.close,45);
});
test('03 preview uses the source currency and pending invoices do not count',async t=>{
 const h=await setup(t,false);await h.ok('PUT','/api/settings',{currency:{purchase:'CNY',sales:'PHP',cnyToPhp:8}});
 const partyId=(await h.party()).id,p=await h.product();
 const sale=await h.write('/api/orders/sales',{partyId,date:day(),taxMode:'inclusive',items:[{productId:p.id,qty:1,price:113,taxRate:13}]});
 const preview=await h.ok('POST','/api/orders/sales/'+sale.id+'/contract-preview',{});
 assert.match(preview.content,/113.00 PHP/);
 const inv=await h.ok('POST','/api/invoices',{orderKind:'sales',orderId:sale.id,partyId,dir:'out',date:day(),amount:113,taxRate:13});
 assert.equal(inv.orderTaxCheck.invoicedCents,0);
});
import {DatabaseSync} from 'node:sqlite';
import {createRequire} from 'node:module';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
test('04 incomplete local attachment never enters restore list; same day retry works',async t=>{
 const h=await setup(t,false),db=new DatabaseSync(path.join(h.dir,'erp.db'));
 const cols=db.prepare('PRAGMA table_info(project_file_objects)').all().map(x=>x.name);
 assert.ok(cols.includes('data'));
 const rec={id:key(),sha256:'0'.repeat(64),size:10};
 const vals=cols.map(k=>k==='data'?JSON.stringify(rec):k==='id'?rec.id:'');
 db.prepare('INSERT INTO project_file_objects ('+cols.join(',')+') VALUES ('+cols.map(()=>'?').join(',')+')').run(...vals);
 assert.notEqual((await h.admin('POST','/api/local-backups',{})).status,200);
 assert.deepEqual(await h.ok('GET','/api/local-backups'),[]);
 db.prepare('DELETE FROM project_file_objects WHERE id=?').run(rec.id);db.close();
 assert.equal((await h.ok('POST','/api/local-backups',{})).length,1);
});
test('04 explicit password overrides foreign remembered key and rejects damage',()=>{
 const c={Buffer,crypto,CLOUD_MAGIC:Buffer.from('XERPCLOUD1'),config:{cloud:{salt:'01'.repeat(16)}},fail:m=>{throw Error(m)}};
 vm.runInNewContext(piece('function cloudKey','function cloudSnapshot',server),c);
 const data=c.cloudEncrypt(Buffer.from('1234567890abcdef'),'old-1234');
 c.config.cloud={key:Buffer.alloc(32).toString('base64'),salt:'02'.repeat(16)};
 assert.throws(()=>c.cloudDecrypt(data,''),/密码/);
 assert.equal(c.cloudDecrypt(data,'old-1234').toString(),'1234567890abcdef');
 data[60]^=1;assert.throws(()=>c.cloudDecrypt(data,'old-1234'),/无法解密/);
});
test('04 invalid dates, self approval, identifier reuse and separate HR reviewer',async t=>{
 const h=await setup(t,false),other=await h.user(['hr']);
 const body={reason:'test',startDate:day(),endDate:day(),days:1};
 for(const bad of [{days:2},{endDate:'2026-02-30'}])assert.equal((await h.admin('POST','/api/leaves',{...body,...bad})).status,400);
 const a=await h.ok('POST','/api/leaves',body);
 assert.equal((await h.admin('POST','/api/leaves/'+a.id+'/approve',{})).status,403);
 await h.ok('DELETE','/api/leaves/'+a.id,{});const b=await h.ok('POST','/api/leaves',body);
 assert.notEqual(b.no,a.no);
 assert.equal((await h.ok('POST','/api/leaves/'+b.id+'/approve',{},other.token)).status,'已批准');
});
test('04 portal decodes fragmented UTF-8 and API rejects a status 200 HTML fallback',async()=>{
 const portal=read('src/portal.js'),c={Buffer},req=new (createRequire(import.meta.url)('node:events').EventEmitter)();
 vm.runInNewContext(piece('function body(req)','const companyById',portal),c);
 const pending=c.body(req);for(const byte of Buffer.from('{"a":"网线"}'))req.emit('data',Buffer.from([byte]));req.emit('end');
 assert.equal((await pending).a,'网线');
 Object.assign(c,{busy(){},LS:{get(){}},fetch:async()=>({status:200,ok:true,json(){throw Error('html')}})});
 vm.runInNewContext(piece('async function api(','async function reload('),c);await assert.rejects(c.api('POST','/api/orders',{}),/核对/);
});
test('05 Android back closes party before order, skips underlying form',()=>{
 const party={querySelector:()=>true,closeParty:()=>closed++};let closed=0;
 const ctx={window:{},$:k=>k==='#oPartyBox'?party:null,closePicker:()=>false};
 vm.runInNewContext(piece('  window.__xerpBack = () => {',"  $('#lBtn').insertAdjacentHTML('afterend'"),ctx);
 assert.equal(ctx.window.__xerpBack(),true);assert.equal(closed,1);
});
test('05 invalid line focuses actual control with name and ordinal even after blank rows',()=>{
 let found=false,notice,selector;
 const item={productId:'p'},ctx={prodOf:()=>({name:'网线'}),toast:m=>notice=m,$:()=>({querySelector:s=>{selector=s;return {focus:()=>found=true}}})};
 vm.runInNewContext(piece('function invalidOrderField','function orderLineAmount'),ctx);
 ctx.invalidOrderField([{},item],item,'price','请填写单价');
 assert.equal(found,true);assert.match(selector,/data-i="1".*price/);assert.match(notice,/第 2 行.*网线.*填写单价/);
});
test('05 export streams off UI thread, print view is released and only main-frame status fails connection',()=>{
 const main=client('MainActivity');
 assert.match(main,/REQ_SAVE\) \{[\s\S]*?new Thread\([\s\S]*?openOutputStream/);
 assert.match(main,/delegate.onFinish\(\).*releasePrintView/);
 assert.match(main,/onReceivedHttpError[\s\S]*?!req.isForMainFrame\(\)/);
 assert.doesNotMatch(html,/抹零：—/);assert.match(scanner('MainActivity'),/photo.onSnapshot\(null,null,msg\)/);
});

test('01 remote draft cleanup leaves another editing session intact',async()=>{
 const cache={a:{edit:'tab2',version:2,updatedAt:'two'}},c={LS:{get:()=>cache,set:()=>true},api:async()=>{}};
 vm.runInNewContext(piece('async function uxOrderSaved','async function uxDraftList'),c);
 const done=edit=>c.uxOrderSaved({id:'o'},'sales',{localKey:'k',draftId:'a',localEdit:edit,draftVersion:1,resumeStamp:'one'});
 await done('tab1');assert.equal(cache.a.edit,'tab2');
 await done('tab2');assert.equal(cache.a,undefined);
});
test('02 a later repair issue retains the original date and returns the right line',async t=>{
 const h=await setup(t,false);await h.ok('PUT','/api/settings',{modules:['inventory','sales','products','repairs']});
 const p=await h.product(),date=new Date(Date.now()-86400000).toLocaleDateString('en-CA');
 const old=await h.ok('POST','/api/repairs',{date,deviceName:'A',parts:[{productId:p.id,qty:2}]});
 const url='/api/repairs/'+old.id;
 const now=await h.ok('PUT',url,{partsVersion:0,addParts:[{productId:p.id,qty:3}]});
 assert.notEqual(now.stockDocId,old.stockDocId);
 const doc=(d,id)=>d.stockDocs.find(x=>x.id===id);
 let d=await h.data();assert.equal(doc(d,old.stockDocId).date,date);assert.equal(doc(d,old.stockDocId).items.length,1);
 assert.equal(doc(d,now.stockDocId).date,day());
 await h.ok('PUT',url,{partsVersion:now.partsVersion,removePartIndex:0});
 d=await h.data();assert.equal(doc(d,old.stockDocId).status,'已作废');assert.equal(doc(d,now.stockDocId).items[0].qty,3);
 assert.equal(d.products.find(x=>x.id===p.id).stock,27);
});
test('02 staged receipt and return retain the two original batches for one product',async t=>{
 const h=await setup(t,false),p=await h.product({stock:0,batch:true}),w=await h.ok('POST','/api/warehouses',{name:key()}),from=(await h.ok('GET','/api/data')).meta.defaultWh;
 const item={productId:p.id,qty:2,price:4};
 await h.write('/api/stockdocs',{dir:'in',type:'其他入库',date:day(),wh:from,items:['AA','BB'].map(batchNo=>({...item,batchNo}))});
 let o=await h.write('/api/staged-transfers',{date:day(),from,to:w.id,items:[{productId:p.id,qty:4}]});
 const step=async(action,qty)=>o=await h.write('/api/staged-transfers/'+o.id+'/'+action,{version:o.version,reason:'return',lines:qty?[{line:0,qty}]:[]});
 await step('dispatch');await step('receive',3);await step('return',1);
 const batches=(await h.data()).batches.filter(x=>x.productId===p.id&&x.qty>0);
 const qty=(wh,no)=>batches.filter(x=>x.wh===wh&&x.no===no).reduce((s,x)=>s+x.qty,0);
 assert.equal(qty(from,'AA')+qty(w.id,'AA'),2);assert.equal(qty(from,'BB')+qty(w.id,'BB'),2);
 assert.equal(qty(w.id,'AA')+qty(w.id,'BB'),3);
});
