import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {readFileSync} from 'node:fs';

const source = readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
function fixture() {
  const order = {id:'1',no:'SO-1',date:'2027-01-02',status:'已完成',currency:'USD',
    remark:'PRIVATE',approveNote:'SECRET',imgs:['PRIVATE'],account:'SECRET',
    items:[{name:'Valve',qty:2,price:100,unit:'kg',cost:777,lineDiscount:20,note:'SECRET'}],
    discount:10,shippingFee:5,received:0};
  const perms = new Set(['sales','inv.print']);
  const controls = {};
  const ctx = vm.createContext({salesCurrency:()=>'CNY',db:{products:[],sales:[order]}, ME:{perms:[...perms]},
    partyById:()=>({name:'Buyer',phone:'SECRET'}),byId:(list,id)=>list.find(x=>x.id===id),
    can:k=>perms.has(k),canSalePrice:()=>perms.has('sales'),toast:()=>{},modalHead:()=>'',openModal:()=>{},
    $:key=>controls[key]??={},printHtml:()=>assert.fail('Unexpected print')});
  for(const name of ['esc','currencyFor','sum','itemsTotal','orderTotal','lineQty','linePrice','lineUnit']){
    vm.runInContext(source.split('\n').find(l=>l.startsWith('const '+name+' =')),ctx);
  }
  vm.runInContext(source.slice(source.indexOf('function customerSaleAllowed('),source.indexOf('function orderPrint(')),ctx);
  vm.runInContext(source.slice(source.indexOf("const lineDoneQty ="),source.indexOf("const orderHasDocs =")),ctx);
  vm.runInContext(source.split("\n").find(l=>l.startsWith("const isSalesKind =")),ctx);
  return {order,ctx,perms,controls,render:()=>ctx.customerSaleSheet(order).body};
}

test('Customer sheet separates fulfillment, receipts and return credit and omits private fields',()=>{
  const {order,render}=fixture();
  const original=structuredClone(order);
  assert.match(render(),/已完成 · 未结清.*未收<\/span> <b>175.00/s);
  assert.doesNotMatch(render(),/SECRET|PRIVATE|成本|毛利|777|账户|审批|附件/);
  assert.deepEqual(order,original);
  Object.assign(order,{received:70,offset:20});
  assert.match(render(),/部分结清.*已收<\/span> <b>50.00.*退货冲抵<\/span> <b>20.00.*未收<\/span> <b>105.00/s);
  order.received=175;
  assert.match(render(),/已结清.*未收<\/span> <b>0.00/s);
  order.status='待审核';
  assert.match(render(),/未生效/);
  assert.doesNotMatch(render(),/待审核|未收/);
  order.status='已作废';
  assert.match(render(),/已作废/);
  assert.doesNotMatch(render(),/未收|已结清/);
});

test('Tax snapshot and currency stay in order units',()=>{
  const {order,render}=fixture();
  order.currency='CNY';
  order.items[0].tax={grossCents:17000,discountCents:1000};
  order.taxSummary={grossCents:17500,taxCents:2013};
  assert.match(render(),/CNY.*180.00.*其中税额.*20.13.*175.00/s);
});

test('Preview and print recheck the current order and permissions',()=>{
  const {ctx,order,controls,perms}=fixture();
  assert.ok(ctx.customerSaleAllowed(order));
  ctx.previewCustomerSale('1');
  for(const perm of ['inv.print','sales']){
    perms.delete(perm);
    assert.equal(ctx.customerSaleAllowed(order),false);
    controls['#customerSalePrint'].onclick();
    perms.add(perm);
  }
  order._priceMasked=true;
  assert.equal(ctx.customerSaleAllowed(order),false);
  controls['#customerSalePrint'].onclick();
  ctx.db.sales=[];
  controls['#customerSalePrint'].onclick();
});

test('Fractional cents reconcile and fulfillment follows the order detail',()=>{
  const {order,render}=fixture();
  Object.assign(order,{status:'待发货',discount:0,shippingFee:0,items:[1,0,0].map(fulfilledQty=>({qty:1,price:0.333,fulfilledQty}))});
  assert.match(render(),/部分发货.*0\.33<\/td>.*0\.34<\/td>.*0\.33<\/td>.*未收<\/span> <b>1.00/s);
  Object.assign(order,{status:'已发货',earlyClosed:true,discount:0.1});
  order.items.forEach(i=>i.lineClosed=true);
  assert.match(render(),/已提前完结.*整单优惠.*0\.03.*未收<\/span> <b>0.30/s);
});

test('HTTP sales order with fractional-cent prices reconciles in the customer sheet', async t=>{
  const {start}=await import('./helpers/open-api.mjs');
  const h=await start();
  t.after(()=>h.close());
  await h.ok('PUT','/api/settings',{modules:['sales','products','parties','inventory'],orderApprove:{sales:false}});
  const wh=(await h.ok('GET','/api/data')).data.warehouses[0].id;
  const party=await h.ok('POST','/api/customers',{name:'Sample'});
  const items=[];
  for(let n=0;n<3;n++){
    const product=await h.ok('POST','/api/products',{sku:'TEST-'+n,name:'Test '+n,unit:'件',price:0.333});
    items.push({productId:product.id,qty:1,price:0.333,unit:'件'});
  }
  const sale=await h.ok('POST','/api/orders/sales',{wh,partyId:party.id,date:'2027-01-02',items});
  const {ctx}=fixture();
  const body=ctx.customerSaleSheet(sale).body;
  assert.match(body,/0\.33<\/td>.*0\.34<\/td>.*0\.33<\/td>.*未收<\/span> <b>1.00/s);
});

test('Spanish customer sheet uses localized controls and fulfillment labels',()=>{
  const es=JSON.parse(readFileSync(new URL('../src/vendor/i18n-es.json',import.meta.url),'utf8'));
  const {ctx,order}=fixture();
  ctx.XerpI18n={getLanguage:()=> 'es',text:key=>es[key]||key};
  Object.assign(order,{received:175,earlyClosed:true});
  const sheet=ctx.customerSaleSheet(order);
  assert.equal(sheet.back,'Volver');
  assert.match(sheet.body,/Cierre anticipado.*Pagado en su totalidad/s);
});
