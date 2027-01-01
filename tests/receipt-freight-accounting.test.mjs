import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {start} from './helpers/open-api.mjs';

async function setup(t,approve=false){
  const h=await start();
  t.after(()=>h.close());
  const post=(path,b={})=>h.ok('POST','/api/'+path,b);
  const data=async()=>(await h.ok('GET','/api/data')).data;
  await h.ok('PUT','/api/settings',{modules:['inventory','products','sales','purchase','parties','finance','reports'],
    currency:{purchase:'CNY',sales:'PHP',rate:10},orderApprove:{sales:false,purchase:false},docApprove:{in:approve,out:false}});
  const vendor=await post('suppliers',{name:'示例供货商'});
  const carrier=await post('suppliers',{name:'示例运输公司'});
  const product=await post('products',{name:'箱',sku:'FRT',unit:'件',supplierPrice:10,price:30});
  const date=new Date().toISOString().slice(0,10);
  const po=await post('orders/purchase',{date,partyId:vendor.id,landedCost:5,items:[{productId:product.id,unit:'件',qty:10,price:10}]});
  const receive=(qty,receiptFreight,wh)=>post('orders/purchase/'+po.id+'/receive',{date,wh,items:[{lineIndex:0,qty}],receiptFreight});
  const fee={date,carrierId:carrier.id,reference:'A1',taxPolicy:'noDeduction',settlement:'due',currency:'PHP',rate:10,amount:'100.01',method:'qty'};
  return {h,post,data,date,po,product,receive,fee,carrier};
}

test('Carrier accrual, COGS, payment, closed-period refund and reversal in CNY and PHP',async t=>{
  const {h,post,data,date,po,product,receive,fee,carrier}=await setup(t);
  const next=new Date(Date.parse(date)+86400000).toISOString().slice(0,10);
  const gl=(path,b={})=>post('accounting/'+path,{...b,idempotencyKey:crypto.randomUUID()});
  const books=[];
  for(const currency of ['CNY','PHP']){
    const book=await gl('books',{code:currency,name:currency,currency,startDate:date,independentReview:false,legacyPolicy:'grossAsNet'});
    const path='books/'+book.id;
    const period=await gl(path+'/periods',{start:date,end:date});
    await gl(path+'/periods',{start:next,end:next});
    books.push({book,path,period});
  }
  const {doc}=await receive(10,{pending:true});
  const buyer=await post('customers',{name:'示例买家'});
  const sale=await post('orders/sales',{date,partyId:buyer.id,items:[{productId:product.id,qty:6,unit:'件',price:30}]});
  await post('orders/sales/'+sale.id+'/ship',{date});
  const [r]=await post('receipt-freight',{...fee,receiptIds:[doc.id]});
  assert.deepEqual([r.inventoryDelta,r.cogsDelta],[4,6]);
  const account=(await data()).accounts[0].id;
  const settle='receipt-freight/'+r.id+'/settle',cancel='landed-cost-adjustments/'+r.id+'/void';
  const paid=await post(settle,{action:'pay',date,account});
  assert.equal((await h.admin('POST','/api/'+settle,{action:'pay',date,account})).status,409);
  assert.equal((await h.admin('POST','/api/'+cancel,{date})).status,409);
  async function generate({path,book},adj,fin,rev){
    const g=await gl(path+'/generate');
    assert.deepEqual(g.errors,[]);
    const vs=await h.ok('GET','/api/accounting/'+path+'/vouchers');
    const accrual=vs.find(v=>v.sourceKey==='landedCostAdjustments:'+adj.id);
    const cash=vs.find(v=>v.sourceKey==='finance:'+fin.id);
    const total=book.currency==='PHP'?10001:1000;
    const amount=(v,role)=>v.lines.filter(l=>l.subjectCode===book.rules[role]).reduce((a,l)=>a+l.debitCents-l.creditCents,0);
    assert.equal(amount(accrual,'otherPayable'),rev?total:-total);
    assert.equal(amount(cash,'otherPayable'),rev?-total:total);
    assert.equal(amount(accrual,'payable'),0);
    assert.equal(amount(accrual,'inventory'),(rev?-1:1)*(book.currency==='PHP'?4000:400));
    assert.equal(amount(accrual,'cogs'),(rev?-1:1)*(book.currency==='PHP'?6001:600));
    assert.ok(cash.lines.some(l=>l.aux.supplierId===carrier.id));
    for(const v of vs.filter(v=>v.status==='draft')){
      const approved=await gl('vouchers/'+v.id+'/actions/approve',{version:v.version});
      await gl('vouchers/'+v.id+'/actions/post',{version:approved.version});
    }
    assert.equal((await gl(path+'/generate')).created,0);
  }
  for(const row of books){
    await generate(row,r,paid,false);
    await gl('periods/'+row.period.id+'/close',{version:row.period.version});
  }
  const refund={action:'refund',account,previousId:paid.id};
  assert.equal((await h.admin('POST','/api/'+settle,{...refund,date})).status,409);
  const returned=await post(settle,{...refund,date:next});
  assert.equal((await h.admin('POST','/api/'+cancel,{date})).status,409);
  const {reversal}=await post(cancel,{date:next});
  for(const row of books)await generate(row,reversal,returned,true);
  const db=await data();
  assert.equal(db.purchases.find(o=>o.id===po.id).receiptFreightState,'pending');
  assert.equal(db.products.find(o=>o.id===product.id).cost,10.5);
});

test('No ledger: pending approval, zero, reversal, reconfirmation and independent original target',async t=>{
  const {post,data,date,po,receive,fee}=await setup(t,true);
  const order=async()=>(await data()).purchases.find(o=>o.id===po.id);
  const {doc}=await receive(4,{pending:true});
  assert.equal(doc.status,'待审核');
  assert.equal((await order()).receiptFreightState,'pending');
  await post('stockdocs/'+doc.id+'/approve');
  const bill={...fee,receiptIds:[doc.id]};
  const [zero]=await post('receipt-freight',{...bill,amount:0});
  assert.equal((await order()).receiptFreightState,'confirmed');
  await post('landed-cost-adjustments/'+zero.id+'/void',{date});
  assert.equal((await order()).receiptFreightState,'pending');
  const [actual]=await post('receipt-freight',{...bill,settlement:'paid',account:(await data()).accounts[0].id});
  assert.ok(actual.paymentId);
  const second=await receive(6,{pending:true});
  await post('stockdocs/'+second.doc.id+'/approve');
  assert.equal((await order()).receiptFreightState,'pending');
  const legacy=await post('landed-cost-adjustments',{purchaseId:po.id,date,actualFreight:7});
  assert.equal(legacy.delta,2);
  assert.equal((await order()).confirmedFreightTargetCents,700);
  await post('landed-cost-adjustments/'+legacy.id+'/void',{date});
  assert.equal((await order()).confirmedFreightTargetCents,500);
});

test('Two warehouses, one carrier bill, debit only selected receipts and restore pending after reversal',async t=>{
  const {h,post,data,date,po,receive,fee}=await setup(t);
  const wh=await post('warehouses',{name:'第二仓',isStore:true});
  const a=await receive(4,{pending:true});
  const b=await receive(6,{pending:true},wh.id);
  const bill={...fee,receiptIds:[a.doc.id,b.doc.id]};
  const [x,y]=await post('receipt-freight',bill);
  assert.deepEqual([x.wh,y.wh],[a.doc.wh,wh.id]);
  assert.deepEqual([x.inventoryDelta,y.inventoryDelta],[4,6]);
  assert.deepEqual([x.receiptFreight.phpCents,y.receiptFreight.phpCents],[4000,6001]);
  const order=async()=>(await data()).purchases.find(o=>o.id===po.id);
  assert.equal((await order()).receiptFreightState,'confirmed');
  const account=(await data()).accounts[0].id;
  const pay=await post('receipt-freight/'+x.id+'/settle',{action:'pay',date,account});
  assert.equal(pay.payments.length,2);
  const entries=(await data()).finance.filter(f=>pay.payments.includes(f.id));
  assert.deepEqual(entries.map(f=>f.baseCents).sort(),[400,600]);
  assert.equal(entries.reduce((n,f)=>n+Math.round(100*f.amount),0),10001);
  await post('receipt-freight/'+y.id+'/settle',{action:'refund',date,account,previousId:pay.id});
  await post('landed-cost-adjustments/'+x.id+'/void',{date});
  assert.equal((await order()).receiptFreightState,'pending');
  assert.equal((await h.admin('POST','/api/receipt-freight',{...bill,carrierId:po.supplierId})).status,400);
});

test('Report and export use signed movements in the posting period, including purchases from earlier months',()=>{
  const html=fs.readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
  const script=html.slice(html.indexOf('function applyFreightMovements('),html.indexOf('function uxProcurementReport('));
  const apply=vm.runInNewContext(script+';applyFreightMovements');
  for (const group of ['supplier','product']) {
    const rows=[{id:'a',cents:10000}];
    const purchases=[{id:'1',supplierId:'a'},{id:'2',supplierId:'b'}];
    const moves=[{purchaseId:'1',lines:[{productId:'a',delta:1.01}]},
      ...[3.33,-3.33,2.15].map(delta=>({purchaseId:'2',receiptFreight:{},lines:[{productId:'b',delta}]}))];
    const totals=apply(rows,moves,purchases,group);
    assert.deepEqual({...totals},{base:10000,adjustment:101,carrierCost:215,landed:10316});
    assert.equal(rows[1].landed,215);
    assert.equal(rows[0].cents,10000);
  }
});
