import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import crypto from 'node:crypto';
import {createRequire} from 'node:module';
import {start,fixture,open} from './helpers/open-api.mjs';
import {installCurrencyUI} from './helpers/currency-ui.mjs';
const require=createRequire(import.meta.url),fx=require('../src/currency.js');
const html=fs.readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
const settings={currency:{purchase:'CNY',sales:'PHP',cnyToPhp:8}};
const day=()=>new Date().toLocaleDateString('en-CA');
const uid=()=>crypto.randomUUID();
const extract=(a,b)=>{const i=html.indexOf(a),j=html.indexOf(b,i);assert.ok(i>=0&&j>i,a);return html.slice(i,j);};
function ui(st={}) {const c=vm.createContext({db:{settings:structuredClone(st)},sum:(a,f)=>a.reduce((n,x)=>n+f(x),0)});installCurrencyUI(c);vm.runInContext(extract('const orderCost =','const monthKey ='),c);return c;}
function calc(c,expr){return vm.runInContext(expr,c);}
for(const code of ['CNY','USD','EUR','HKD','JPY','GBP','KRW','SGD','AUD','PHP'])test('currency registry and browser/server formatting agree: '+code,()=>{
 const c=ui(settings);for(const n of [0,1234.56,-1234.56])assert.equal(calc(c,`money(${n},'${code}')`),fx.format(n,code));
 assert.ok(fx.format(1234.56,code).includes(fx.currencies[code][1]));
});
test('exchange validation rejects missing, zero, negative, NaN, infinite, excessive precision and unsupported pairs',()=>{
 for(const v of ['',0,-1,'NaN','Infinity','1e6','0.0000001','1000001',null])assert.throws(()=>fx.clean({...settings.currency,cnyToPhp:v}));
 assert.throws(()=>fx.clean([]));
 for(const k of [{purchase:'USD'},{sales:'CNY'}])assert.throws(()=>fx.clean({...settings.currency,...k}));
 assert.equal(fx.clean({...settings.currency,cnyToPhp:'8.123456'}).cnyToPhp,8.123456);
});
test('CNY/PHP conversion rounds signed integer cents symmetrically, preserves unit precision, rejects overflow',()=>{
 assert.equal(fx.convert(100,'CNY','PHP',settings),800);assert.equal(fx.convert(800,'PHP','CNY',settings),100);
 assert.equal(fx.convertCents(1,'PHP','CNY',{currency:{...settings.currency,cnyToPhp:2}}),1);
 assert.equal(fx.convertCents(-1,'PHP','CNY',{currency:{...settings.currency,cnyToPhp:2}}),-1);
 assert.equal(fx.unit(0.1234,'CNY','PHP',settings),0.9872);
 assert.throws(()=>fx.convertCents(Number.MAX_SAFE_INTEGER,'CNY','PHP',settings));
 assert.throws(()=>fx.convertCents(100,'USD','CNY',settings));
 assert.equal(fx.convert(123.45,'CNY','CNY',{}),123.45);
 const c=ui(settings);for(const n of [1.005,-1.005,0.01,100,1234.567])for(const [a,b]of [['CNY','PHP'],['PHP','CNY']])assert.equal(calc(c,`convertCurrency(${n},'${a}','${b}')`),fx.convert(n,a,b,settings));
});
test('rate changes recalculate cost, profit and mixed cashflow but preserve original sales and inventory values',()=>{
 const c=ui({});c.order={items:[{qty:2,cost:40,price:500}],received:200};c.orderTotal=o=>o.items[0].qty*o.items[0].price;
 assert.equal(calc(c,'orderCost(order)'),80);assert.equal(calc(c,'money(1000)'), '¥1,000.00');
 c.db.settings=structuredClone(settings);
 assert.equal(calc(c,'orderCost(order)'),640);assert.equal(calc(c,'orderGp(order)'),360);
 assert.equal(calc(c,"currencyMoney('sales')(1000)"),'₱1,000.00');assert.equal(calc(c,"currencyMoney('purchase')(1000)"),'¥1,000.00');
 assert.equal(calc(c,"financeBase({amount:800,category:'销售收款'})-financeBase({amount:40,category:'采购付款'})"),60);
 c.db.settings.currency.cnyToPhp=10;assert.equal(calc(c,'orderCost(order)'),800);assert.equal(calc(c,'orderGp(order)'),200);
 assert.equal(c.order.items[0].cost,40);assert.equal(c.order.items[0].price,500);assert.equal(c.order.received,200);
});
function printContext(st){
 const c=ui(st);Object.assign(c,{esc:v=>String(v??''),ORD:{},SLIP_KINDS:Object.fromEntries(['sales','purchase','in','out','eng'].map(k=>[k,{name:k,meta:['no','party']}])),SLIP_META:{no:'单号',party:'客户'},PRINT_FONTS:{song:'serif'},isReceiptPaper:p=>p==='pos58'||p==='pos80',hasFeat:()=>true,fmtTime:()=>day(),acctName:()=>'-',isCustomPrintCol:()=>false,colLabel:(_,x)=>x.k,fmtPrice:n=>n.toFixed(2),rmbUpper:()=> '人民币大写',receiptBarcodeSvg:()=>'<svg></svg>',slipData:(_,o)=>({...o,items:o.items,meta:{no:o.no,party:'客户'},creator:'管理员',voided:''}),printHtml:(t,h)=>c.printed=h});
 vm.runInContext(extract('const PAPERS =','\nconst isReceiptPaper'),c);vm.runInContext(extract('// 普通销售单使用紧凑版式','\nconst printFoot'),c);vm.runInContext(extract('function printStyle(','\n// 打印一份完整的 HTML'),c);
 return c;
}
const order={no:'SO1',items:[{p:{name:'商品',sku:'P1'},qty:2,price:500,amount:1000,unit:'个'}],discount:0};
const tpl={font:'song',fontSize:12,upper:true,meta:{no:true,party:true},signs:'签收',cols:[{k:'name',on:true},{k:'qty',on:true},{k:'price',on:true},{k:'amount',on:true}]};
for(const paper of ['a4','half','pos58','pos80'])for(const kind of ['sales','purchase','in'])test(`print ${kind}/${paper}: correct currency, original amounts, no hidden-price disclosure`,()=>{
 const c=printContext(settings);for(const preprint of [false,true]){
  const body=c.slipPagesHtml(kind,order,{showMoney:true,paper,tpl:{...tpl,preprint,pageRows:4}});
  assert.match(body,new RegExp('币种：'+(kind==='sales'?'PHP':'CNY')));assert.match(body,/1000\.00|1,000\.00/);
  const hidden=c.slipPagesHtml(kind,order,{showMoney:false,paper,tpl:{...tpl,preprint,pageRows:4}});assert.doesNotMatch(hidden,/1000\.00|1,000\.00/);
 }
});
test('20×20 label preview/print shares exact physical dimensions and follows selling currency, including auxiliary units',()=>{
 const c=ui(settings);Object.assign(c,{esc:v=>String(v??''),barcodeSvg:()=>'<svg></svg>'});
 vm.runInContext(extract('const LABELS =','function labelOpen()'),c);
 c.p={name:'标签商品',unit:'个',price:1234.56,sku:'A1'};c.f={price:true,spec:true};
 assert.match(calc(c,'labelHtml(p,f)'),/₱1,234.56/);assert.match(calc(c,"labelHtml(p,f,{name:'箱',rate:2,price:2000,barcode:'B1'})"),/₱2,000.00/);
 assert.equal(calc(c,"LABELS.l2020[1]"),20);assert.equal(calc(c,"LABELS.l2020[2]"),20);
 const css=calc(c,"labelStyle('l2020')");assert.match(css,/width:20mm;height:20mm/);assert.match(css,/page-break-after:always/);assert.match(css,/\.lb-bar svg\{width:100%;height:100%/);
 c.db.settings={};assert.match(calc(c,'labelHtml(p,f)'),/¥1,234.56/);
});
test('real server: CNY purchase/inventory, PHP sale/return, dynamic quotes, rate changes preserve source and posted vouchers',async t=>{
 const h=await start();t.after(()=>h.close());
 await h.ok('PUT','/api/settings',{modules:['inventory','products','sales','purchase','parties','finance'],docApprove:{in:false,out:false}});
 for(const rate of [0,-1,'','1.1234567'])assert.equal((await h.admin('PUT','/api/settings',{currency:{...settings.currency,cnyToPhp:rate}})).status,400);
 assert.equal((await h.ok('GET','/api/data')).settings.currency,undefined);
 await h.ok('PUT','/api/settings',settings);
 const c=await h.ok('POST','/api/customers',{name:'比索客户'}),su=await h.ok('POST','/api/suppliers',{name:'人民币供应商'}),p=await h.ok('POST','/api/products',{name:'双币商品',unit:'个',stock:0,cost:40,price:500});
 const po=await h.ok('POST','/api/orders/purchase',{partyId:su.id,date:day(),items:[{productId:p.id,qty:5,price:40}]});assert.equal(po.currency,'CNY');
 await h.ok('POST',`/api/orders/purchase/${po.id}/approve`,{});await h.ok('POST',`/api/orders/purchase/${po.id}/inbound`,{wh:'w1'});
 const sale=await h.ok('POST','/api/orders/sales',{partyId:c.id,date:day(),taxMode:'inclusive',items:[{productId:p.id,qty:2,price:500,taxRate:0}]});assert.equal(sale.currency,'PHP');assert.equal(sale.taxSummary.grossCents,100000);
 const shipped=await h.ok('POST',`/api/orders/sales/${sale.id}/ship`,{wh:'w1'});await h.ok('POST',`/api/orders/sales/${sale.id}/pay`,{amount:800,payKey:uid()});
 const before=await h.ok('GET','/api/data');const stored=before.data.sales.find(o=>o.id===sale.id);assert.equal(stored.items[0].cost,40);assert.equal(before.data.products.find(x=>x.id===p.id).stock,3);
 assert.equal(before.data.finance.find(x=>x.ref===sale.no).currency,'PHP');
 const write=(url,b={})=>h.ok('POST',url,{...b,idempotencyKey:uid()});
 await write('/api/price-rules',{productId:p.id,minQty:0,mode:'markup',percent:25});
 assert.equal((await h.ok('POST','/api/price-quote',{productId:p.id,customerId:c.id,qty:1,unit:'个'})).price,400);
 const book=await write('/api/accounting/books',{code:'cny',name:'人民币账簿',independentReview:false,legacyPolicy:'grossAsNet'});assert.equal(book.currency,'CNY');
 await write(`/api/accounting/books/${book.id}/periods`,{start:day(),end:day()});assert.deepEqual((await write(`/api/accounting/books/${book.id}/generate`)).errors,[]);
 const vouchers=await h.ok('GET',`/api/accounting/books/${book.id}/vouchers`),v=vouchers.find(v=>v.sourceKey==='stockDocs:'+shipped.lastStockDocId);assert.ok(v);
 assert.equal(v.lines.find(l=>l.subjectCode==='6001').creditCents,12500);assert.equal(v.lines.find(l=>l.subjectCode==='6401').debitCents,8000);assert.equal(v.exchangeRate,8);
 const approved=await write(`/api/accounting/vouchers/${v.id}/actions/approve`,{version:v.version});await write(`/api/accounting/vouchers/${v.id}/actions/post`,{version:approved.version});
 await h.ok('PUT','/api/settings',{currency:{...settings.currency,cnyToPhp:10}});
 assert.equal((await h.ok('POST','/api/price-quote',{productId:p.id,customerId:c.id,qty:1,unit:'个'})).price,500);
 const after=await h.ok('GET','/api/data');assert.deepEqual(after.data.sales.find(o=>o.id===sale.id),stored);assert.equal(after.data.products.find(x=>x.id===p.id).cost,40);assert.equal(after.data.products.find(x=>x.id===p.id).stock,3);
 const posted=(await h.ok('GET',`/api/accounting/books/${book.id}/vouchers`)).find(x=>x.id===v.id);assert.equal(posted.exchangeRate,8);assert.deepEqual(posted.lines,v.lines);
 const ret=await h.ok('POST','/api/orders/salesReturn',{partyId:c.id,date:day(),srcId:sale.id,reasonId:'rr0',items:[{productId:p.id,srcLine:0,qty:1,price:500}]});assert.equal(ret.currency,'PHP');await h.ok('POST',`/api/orders/salesReturn/${ret.id}/post`,{note:'退货验收'});
 assert.equal((await h.ok('GET','/api/data')).data.products.find(x=>x.id===p.id).cost,40);
 for(const code of Object.keys(fx.currencies)){const book2=await write('/api/accounting/books',{code:'book_'+code,name:code,currency:code});assert.equal(book2.currency,code);}
});
test('open API accepts configured PHP, rejects CNY mismatch without side effects, amounts are not converted',async t=>{
 const h=await start();t.after(()=>h.close());const f=await fixture(h,{},'crmeb');await h.ok('PUT','/api/ecommerce/sku-mappings',{shopId:f.shop.id,merchantSku:f.product.sku,productId:f.product.id,unit:f.product.unit});await h.ok('PUT','/api/settings',settings);
 const payload={shopId:f.shop.id,externalOrderId:uid(),currency:'PHP',paidAt:new Date().toISOString(),receiver:{name:'买家',phone:'12345678',address:'Manila'},items:[{lineId:'L1',merchantSku:f.product.sku,qty:2,unitPriceCents:50000}],paidAmountCents:100000};
 const bad=await open(h,f.key,'POST','/api/open/v1/sales-orders',{...payload,currency:'CNY'});assert.equal(bad.data.code,'UNSUPPORTED_CURRENCY');
 const good=await open(h,f.key,'POST','/api/open/v1/sales-orders',payload);assert.equal(good.status,201,JSON.stringify(good));const sale=(await h.ok('GET','/api/data')).data.sales.find(x=>x.id===good.data.data.saleId);assert.equal(sale.currency,'PHP');assert.equal(sale.items[0].price,500);assert.equal(good.data.data.paidAmountCents,100000);assert.equal(sale.received,0);
});
test('monthly sales profit converts CNY operating expenses and reverses return cost in PHP',()=>{
 const c=ui(settings);c.orderTotal=o=>o.total;c.so=[{total:1000,received:800,items:[{qty:2,cost:40}]}];c.sr=[{total:100,items:[{qty:1,cost:5}]}];c.po=[{total:200}];c.fin=[{type:'expense',category:'房租',amount:10},{type:'expense',category:'采购付款',amount:200}];
 vm.runInContext(extract('function monthlyOperatingStats(','function pageDailyReport()'),c);
 const row=calc(c,'monthlyOperatingStats(so,sr,po,fin)');assert.equal(row.cost,600);assert.equal(row.gp,300);assert.equal(row.exp,80);assert.equal(row.net,220);assert.equal(row.purchase,200);
 c.db.settings.currency.cnyToPhp=10;const changed=calc(c,'monthlyOperatingStats(so,sr,po,fin)');assert.equal(changed.cost,750);assert.equal(changed.exp,100);assert.equal(changed.net,50);assert.equal(row.sales,changed.sales);
});
