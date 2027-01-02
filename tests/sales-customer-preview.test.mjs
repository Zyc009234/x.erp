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
  const ctx = vm.createContext({db:{products:[],sales:[order]}, ME:{perms:[...perms]},
    partyById:()=>({name:'Buyer',phone:'SECRET'}),byId:(list,id)=>list.find(x=>x.id===id),
    can:k=>perms.has(k),canSalePrice:()=>perms.has('sales'),toast:()=>{},modalHead:()=>'',openModal:()=>{},
    $:key=>controls[key]??={},printHtml:()=>assert.fail('Unexpected print')});
  for(const name of ['esc','currencyFor','sum','itemsTotal','orderTotal','lineQty','linePrice','lineUnit']){
    vm.runInContext(source.split('\n').find(l=>l.startsWith('const '+name+' =')),ctx);
  }
  vm.runInContext(source.slice(source.indexOf('function customerSaleAllowed('),source.indexOf('function orderPrint(')),ctx);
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
