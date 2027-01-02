import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {start} from './helpers/open-api.mjs';

async function setup(t,approve=false,landedCost=5){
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
  const po=await post('orders/purchase',{date,partyId:vendor.id,landedCost,items:[{productId:product.id,unit:'件',qty:10,price:10}]});
  const receive=(qty,receiptFreight,wh)=>post('orders/purchase/'+po.id+'/receive',{date,wh,items:[{lineIndex:0,qty}],receiptFreight});
  const fee={date,carrierId:carrier.id,reference:'A1',taxPolicy:'noDeduction',settlement:'due',currency:'PHP',rate:10,amount:'100.01',method:'qty'};
  return {h,post,data,date,po,product,receive,fee,carrier};
}

for(const supplier of [false,true]) test((supplier?'Supplier':'Carrier')+' accrual, COGS, payment, closed-period refund and reversal in CNY and PHP',async t=>{
  const {h,post,data,date,po,product,receive,fee,carrier}=await setup(t);
  if(supplier)Object.assign(fee,{payee:'supplier',carrierId:po.supplierId,amountMode:'additional',currency:'CNY',amount:'10.00'});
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
    const total=book.currency==='PHP'?(supplier?10000:10001):1000;
    const role=supplier?'payable':'otherPayable';
    const amount=(v,role)=>v.lines.filter(l=>l.subjectCode===book.rules[role]).reduce((a,l)=>a+l.debitCents-l.creditCents,0);
    assert.equal(amount(accrual,role),rev?total:-total);
    assert.equal(amount(cash,role),rev?-total:total);
    assert.equal(amount(accrual,supplier?'otherPayable':'payable'),0);
    assert.equal(amount(accrual,'inventory'),(rev?-1:1)*(book.currency==='PHP'?4000:400));
    assert.equal(amount(accrual,'cogs'),(rev?-1:1)*(book.currency==='PHP'?total-4000:600));
    assert.ok(cash.lines.some(l=>l.aux.supplierId===fee.carrierId));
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
    const moves=[{purchaseId:'1',receiptFreight:{payee:'supplier'},lines:[{productId:'a',delta:6}]},{purchaseId:'1',lines:[{productId:'a',delta:1.01}]},
      ...[3.33,-3.33,2.15].map(delta=>({purchaseId:'2',receiptFreight:{},lines:[{productId:'b',delta}]}))];
    const totals=apply(rows,moves,purchases,group);
    assert.deepEqual({...totals},{base:10000,adjustment:101,supplierCost:600,carrierCost:215,landed:10916});
    assert.equal(rows[1].landed,215);
    assert.equal(rows[0].cents,10000);
  }
});

test('Partial receipt 4/10: supplier charges six, payment and refund survive backup without repricing the final six',async t=>{
  const {h,post,data,date,po,product,receive,fee}=await setup(t,false,0);
  const first=await receive(4,{pending:true});
  const bill={...fee,currency:'CNY',amount:'6',payee:'supplier',carrierId:po.supplierId,
    receiptIds:[first.doc.id],amountMode:'additional'};
  const order=async()=>(await data()).purchases.find(o=>o.id===po.id);
  const stock=async()=>(await data()).products.find(p=>p.id===product.id);
  const [r]=await post('receipt-freight',bill);
  assert.equal((await stock()).cost,11.5);
  assert.equal((await order()).supplierFreightDueCents,600);
  assert.equal((await order()).items[0].price,10);
  assert.equal((await h.admin('POST','/api/receipt-freight',bill)).status,409);
  const account=(await data()).accounts[0].id;
  const settle='receipt-freight/'+r.id+'/settle';
  const paid=await post(settle,{date,account,action:'pay'});
  assert.equal((await order()).supplierFreightDueCents,0);
  const backup=await h.ok('GET','/api/backup');
  await post('restore',backup);
  assert.equal((await order()).supplierFreightDueCents,0);
  await post(settle,{date,account,action:'refund',previousId:paid.id});
  assert.equal((await order()).supplierFreightDueCents,600);
  const last=await receive(6);
  assert.equal(last.doc.items[0].price,10);
  assert.equal((await stock()).cost,10.6);
  await post('landed-cost-adjustments/'+r.id+'/void',{date});
  assert.equal((await stock()).cost,10);
  const events=(await order()).supplierFreightEntries.sort((a,b)=>a.seq-b.seq);
  assert.equal(new Set(events.map(e=>e.seq)).size,4);
  assert.deepEqual(events.map(e=>e.cents),[600,-600,600,-600]);
});

test('Supplier bill split across orders, independent carriage by same vendor and mixed vendor rejection',async t=>{
  const {h,post,data,date,po,product,receive,fee,carrier}=await setup(t);
  const bill={...fee,currency:'CNY',amount:6,payee:'supplier',carrierId:po.supplierId,amountMode:'additional'};
  const first=await receive(4,bill);
  const other=async id=>{
    const o=await post('orders/purchase',{date,partyId:id,items:[{productId:product.id,unit:'件',qty:2,price:10}]});
    return (await post('orders/purchase/'+o.id+'/receive',{date,items:[{lineIndex:0,qty:2}]})).doc;
  };
  const second=await other(po.supplierId),different=await other(carrier.id);
  const shared={...bill,amount:'1.01',reference:'A2',receiptIds:[first.doc.id,second.id]};
  for(const body of [{...shared,receiptIds:[first.doc.id,different.id]},{...shared,currency:'PHP'},{...shared,amountMode:''}]){
    assert.equal((await h.admin('POST','/api/receipt-freight',body)).status,400);
  }
  const rows=await post('receipt-freight',shared);
  assert.deepEqual(rows.map(a=>a.receiptFreight.shareOriginalCents),[67,34]);
  const separate=await post('receipt-freight',{...shared,reference:'B1',payee:'carrier',currency:'PHP',amount:'10.01'});
  assert.equal(separate.reduce((n,a)=>n+a.receiptFreight.shareOriginalCents,0),1001);
  const result=(await data()).purchases.find(o=>o.id===po.id);
  assert.equal(result.supplierFreightDueCents,667);
  assert.equal(result.landedCost,5);
  assert.equal(result.taxSummary.grossCents,10500);
  const src=fs.readFileSync('src/index.html','utf8');
  const group=vm.runInNewContext(src.slice(src.indexOf('function supplierFreightBills('),src.indexOf('function supplierFreightPanel('))+';supplierFreightBills');
  const bills=group((await data()).purchases,po.supplierId);
  assert.equal(bills.length,2);
  const common=bills.find(b=>b.reference==='A2');
  assert.equal(common.cents,101);
  assert.equal(common.shares.size,2);
  const account=(await data()).accounts[0].id;
  const pay={account,date,partyId:po.supplierId,orders:[],amount:1.01,bills:[{id:common.id,amount:1.01}]};
  const url='party-payments/with-freight';
  assert.equal((await h.admin('POST','/api/'+url,{...pay,bills:rows.map(r=>({id:r.id,amount:1.01})),amount:2.02,idempotencyKey:crypto.randomUUID()})).status,409);
  const transfer=await post(url,{...pay,idempotencyKey:crypto.randomUUID()});
  assert.equal(transfer.financeIds.length,1);
  const due=async()=>(await data()).purchases.reduce((n,o)=>n+(o.supplierFreightDueCents||0),0);
  assert.equal(await due(),600);
  const previousId=group((await data()).purchases,po.supplierId).find(b=>b.reference==='A2').previousId;
  await post('receipt-freight/'+rows[1].id+'/settle',{date,account,action:'refund',previousId});
  assert.equal(await due(),701);
});

test('One bank transfer clears goods and supplier freight once, with independent refund',async t=>{
  const {h,post,data,date,po,receive,fee}=await setup(t,false,0);
  const gl=(path,b={})=>post('accounting/'+path,{...b,idempotencyKey:crypto.randomUUID()});
  const book=await gl('books',{code:'CNY',name:'CNY',currency:'CNY',startDate:date,independentReview:false,legacyPolicy:'grossAsNet'});
  const path='books/'+book.id;
  await gl(path+'/periods',{start:date,end:date});
  await receive(4,{...fee,currency:'CNY',amount:6,payee:'supplier',carrierId:po.supplierId,amountMode:'additional'});
  const order=async()=>(await data()).purchases.find(o=>o.id===po.id);
  const bill=async()=>(await order()).supplierFreightEntries.find(e=>e.bill).bill;
  const account=(await data()).accounts[0].id;
  const body={partyId:po.supplierId,date,account,amount:106,orders:[{orderId:po.id,amount:100}],
    bills:[{id:(await bill()).id,amount:6,previousId:''}],idempotencyKey:crypto.randomUUID()};
  const url='party-payments/with-freight';
  assert.equal((await h.admin('POST','/api/'+url,{...body,amount:107,idempotencyKey:crypto.randomUUID()})).status,400);
  assert.equal((await order()).paid||0,0);
  assert.equal((await order()).supplierFreightDueCents,600);
  const result=await post(url,body);
  assert.deepEqual((await post(url,body)).financeIds,result.financeIds);
  assert.equal(result.financeIds.length,2);
  const html=fs.readFileSync('src/index.html','utf8');
  const payRows=vm.runInNewContext(html.slice(html.indexOf('const PAY_CATS ='),html.indexOf('function pagePays('))+';payRows',{
    db:await data(),ORD:{purchase:{db:'purchases',partyKey:'supplierId'},purchaseReturn:{db:'purchaseReturns',partyKey:'supplierId'}},
    partyById:()=>({name:'示例供货商'}),partyName:()=>'示例供货商'
  });
  const paymentsReport=payRows('purchase').filter(r=>r.partyId===po.supplierId);
  assert.equal(paymentsReport.reduce((n,r)=>n+r.sign*r.f.amount,0),106);
  assert.equal((await order()).paid,100);
  assert.equal((await order()).supplierFreightDueCents,0);
  const stmt=await post('bank-statements',{account,idempotencyKey:crypto.randomUUID(),rows:[{externalId:'transfer',date,type:'expense',amount:106}]});
  const matched=await post('bank-statements/'+stmt.id+'/match',{rowId:stmt.rows[0].id,version:stmt.version,financeIds:result.financeIds,idempotencyKey:crypto.randomUUID()});
  assert.equal(matched.rows[0].status,'已勾对');
  assert.deepEqual((await gl(path+'/generate')).errors,[]);
  const vs=await h.ok('GET','/api/accounting/'+path+'/vouchers');
  const payments=vs.filter(v=>result.financeIds.includes(v.sourceKey.split(':')[1]));
  assert.equal(payments.length,2);
  assert.equal(payments.flatMap(v=>v.lines).reduce((s,l)=>s+l.creditCents,0),10600);
  const paid=await bill();
  await post('receipt-freight/'+paid.id+'/settle',{date,account,action:'refund',previousId:paid.previousId});
  assert.equal((await order()).supplierFreightDueCents,600);
  assert.equal((await order()).paid,100);
  const only={...body,amount:6,orders:[],idempotencyKey:crypto.randomUUID()};
  assert.equal((await h.admin('POST','/api/'+url,only)).status,409);
  only.bills[0].previousId=(await bill()).previousId;
  await post(url,{...only,idempotencyKey:crypto.randomUUID()});
  assert.equal((await order()).supplierFreightDueCents,0);
});

test('Ordinary supplier payment leaves only freight payable, survives restore, clears without advance',async t=>{
  const {h,post,data,date,po,receive,fee}=await setup(t,false,0);
  await receive(4,{...fee,currency:'CNY',amount:6,payee:'supplier',carrierId:po.supplierId,amountMode:'additional'});
  const account=(await data()).accounts[0].id;
  const base={partyId:po.supplierId,account,date};
  await post('party-payments',{...base,partyType:'supplier',orderId:po.id,amount:100});
  await post('restore',await h.ok('GET','/api/backup'));
  const order=async()=>(await data()).purchases.find(o=>o.id===po.id);
  assert.equal((await order()).paid,100);
  assert.equal((await order()).supplierFreightDueCents,600);
  const {id,previousId}=(await order()).supplierFreightEntries[0].bill;
  await post('party-payments/with-freight',{...base,orders:[],bills:[{id,previousId,amount:6}],amount:6,idempotencyKey:crypto.randomUUID()});
  assert.equal((await order()).supplierFreightDueCents,0);
  assert.equal((await data()).partyPayments.length,1);
  assert.equal((await data()).finance.reduce((s,f)=>s+f.amount,0),106);
});

test('Parcel quotes, station undo and actual receipt use one freight source',async t=>{
  const {h,post,data,po,carrier,date}=await setup(t,false,0);
  await h.ok('PUT','/api/inbound-parcels/config',{enabled:true,supplierShipmentEnabled:true});
  const st=await post('inbound-parcels/stations',{name:'A'});
  const route=await post('inbound-parcels/routes',{name:'A',stationIds:[st.id]});
  const leg={reference:'START',amount:'6',currency:'CNY',payee:'supplier'};
  const p=await post('inbound-parcels',{trackingNo:'A123',routeId:route.id,purchaseOrderId:po.id,leg});
  const url='inbound-parcels/'+p.id;
  const step={stationId:st.id,receiver:'A',leg:{...leg,reference:'STOP',amount:''}};
  await post(url+'/confirm',step);
  const fees=async()=>(await data()).parcelFees;
  assert.equal((await fees()).length,2);
  assert.equal((await data()).finance.length,0);
  assert.equal((await data()).stockDocs.length,0);
  await post(url+'/undo-step',{reason:'test'});
  assert.equal((await fees()).length,1);
  await post(url+'/confirm',{...step,leg:{...step.leg,amount:'0'}});
  const legs=await fees();
  const body={date,items:[{lineIndex:0,qty:4}],legs,confirmLegs:true,receiptFreight:{pending:true}};
  const path='orders/purchase/'+po.id+'/receive';
  const {doc}=await post(path,body);
  assert.equal((await data()).purchases[0].receiptFreightState,"pending");
  assert.equal((await data()).purchases[0].supplierFreightDueCents,600);
  assert.ok((await fees()).every(x=>x.posted));
  assert.equal((await h.admin('POST','/api/'+path,body)).status,409);
  assert.equal((await data()).stockDocs.length,1);
  await post('restore',await h.ok('GET','/api/backup'));
  assert.ok((await fees()).every(x=>x.posted));
});

test('Shared transit charge, edit, group reversal and repost only to explicitly selected receipts',async t=>{
  const {h,post,data,po,carrier,date,product,receive}=await setup(t);
  await h.ok('PUT','/api/inbound-parcels/config',{enabled:true,supplierShipmentEnabled:true});
  await post('inbound-parcels/stations',{name:'A'});
  const leg={reference:'TRANSIT',amount:'',currency:'CNY',payee:'carrier'};
  const p=await post('inbound-parcels',{trackingNo:'ABC1',purchaseOrderId:po.id,leg});
  const read=async()=>(await data()).parcelFees[0];
  const update=async amount=>h.ok('PUT','/api/inbound-parcels/'+p.id,{legEdits:[{...await read(),amount}]});
  await update('1.01');
  const other=await post('orders/purchase',{date,partyId:po.supplierId,items:[{productId:product.id,unit:'件',qty:2,price:10}]});
  const a=await receive(4),b=await post('orders/purchase/'+other.id+'/receive',{date,items:[{lineIndex:0,qty:2}]});
  const body={date,receiptIds:[a.doc.id,b.doc.id],confirmLegs:true,legs:[{...await read(),carrierId:carrier.id}]};
  const path='receipt-freight/legs';
  assert.equal((await h.admin('POST','/api/'+path,{...body,receiptIds:[b.doc.id]})).status,409);
  await post(path,body);
  const rows=await h.ok('GET','/api/landed-cost-adjustments');
  assert.deepEqual(rows.map(r=>r.delta).sort(),[0.34,0.67]);
  assert.equal((await data()).finance.length,0);
  assert.equal((await h.admin('POST','/api/'+path,body)).status,409);
  await post('landed-cost-adjustments/'+rows[0].id+'/void',{date});
  assert.equal((await read()).posted,false);
  await update('2.01');
  assert.equal((await h.admin('POST','/api/'+path,body)).status,409);
  await post(path,{...body,legs:[{...await read(),carrierId:carrier.id}]});
  assert.equal((await read()).posted,true);
});

test('15 waybills, measurements, one consolidation and freight payment',async t=>{
  const {h,post,data,po,carrier,date,receive}=await setup(t,false,0);
  await h.ok('PUT','/api/inbound-parcels/config',{enabled:true,supplierShipmentEnabled:true});
  await post('inbound-parcels/stations',{name:'A'});
  const parcelIds=[];
  for(let i=0;i<15;i++){
    const p=await post('inbound-parcels',{trackingNo:'PACK'+i,purchaseOrderId:po.id,boxes:[
      {length:30,width:40,height:20,kg:5},{length:10,width:40,height:20,kg:2}]});
    parcelIds.push(p.id);
    assert.equal(p.totalPieces,2);
    if(!i){
      const box=await post('inbound-parcels/'+p.id+'/measure',{boxId:p.boxes[0].id,length:31,width:40,height:20,kg:6});
      assert.equal(box.original.length,30);
      assert.equal(box.checks[0].length,31);
    }
  }
  const c=await post('inbound-parcels/consolidations',{parcelIds,masterTrackingNo:'MASTER'});
  const path='inbound-parcels/consolidations/'+c.id;
  await post(path+'/freight',{mode:'Air',price:'2',basis:'kg',leg:{payee:'carrier',amount:'212',currency:'CNY',reference:'AIR1'},carrierId:carrier.id});
  const leg=(await data()).parcelFees[0];
  assert.equal(leg.batchId,c.id);
  assert.equal((await data()).finance.length,0);
  assert.equal((await h.admin('POST','/api/'+path+'/split',{parcelIds:[parcelIds[0]]})).status,409);
  const {doc}=await receive(4);
  await post('receipt-freight/legs',{date,receiptIds:[doc.id],legs:[leg],confirmLegs:true});
  const [adj]=await h.ok('GET','/api/landed-cost-adjustments');
  assert.equal(adj.inventoryDelta,212);
  await post('receipt-freight/'+adj.id+'/settle',{date,account:(await data()).accounts[0].id,action:'pay'});
  assert.equal((await data()).finance[0].freightSettlement.batchId,c.id);
  assert.equal((await data()).finance[0].amount,212);
});
test('Supplier document versions are independent of purchase prices',async t=>{
  const {h,post,data,po,date}=await setup(t);
  const path='document-files/suppliers/'+po.supplierId;
  for(let i=0;i<2;i++)await post(path,{idempotencyKey:crypto.randomUUID(),quote:{date,title:'V'+i},files:[{name:'offer.pdf',data:'data:application/pdf;base64,JVBERi0xLjQK'}]});
  await post('restore',await h.ok('GET','/api/backup'));
  const {files}=await h.ok('GET','/api/'+path);
  assert.equal(files.length,2);
  assert.equal((await data()).purchases[0].items[0].price,10);
  await h.ok('DELETE','/api/'+path+'/'+files[0].id);
  assert.equal((await h.ok('GET','/api/'+path)).files.length,1);
});

test('Route correction propagates, wrong row retained, confirmed route locked',async t=>{
  const {h,post,data,po,date}=await setup(t);
  await h.ok('PUT','/api/inbound-parcels/config',{enabled:true,supplierShipmentEnabled:true});
  const st=async name=>post('inbound-parcels/stations',{name});
  const route=async name=>post('inbound-parcels/routes',{name,stationIds:[(await st(name)).id]});
  const a=await route('A'),b=await route('B');
  const packages=['A1','A2'].map(trackingNo=>({trackingNo,routeId:a.id,pieces:1}));
  const s=await post('supplier-shipments',{purchaseOrderId:po.id,shipDate:date,items:[{poLineIndex:0,shippedQty:4}],packages});
  const path='/api/supplier-shipments/'+s.id;
  packages[0].routeId=b.id;
  packages[1].voidRow=s.parcelIds[1];
  await h.ok('PUT',path,{packages});
  const parcels=(await data()).inboundParcels;
  const p=parcels.find(p=>p.id===s.parcelIds[0]);
  assert.equal(p.routeId,b.id);
  assert.equal(parcels.find(p=>p.id===s.parcelIds[1]).status,'已撤回');
  await post('inbound-parcels/'+p.id+'/confirm',{stationId:p.routeSteps[0].stationId,receiver:'A'});
  assert.equal((await h.admin('PUT',path,{packages:[{...packages[0],routeId:a.id}]})).status,409);
});

for(const basis of ['kg','cbm','pcs','amount'])test('Consolidation split and multi-order allocation by '+basis,async t=>{
  const {h,post,data,po,carrier,date,receive,product}=await setup(t,false,0);
  await h.ok('PUT','/api/inbound-parcels/config',{enabled:true,supplierShipmentEnabled:true});
  await post('inbound-parcels/stations',{name:'A'});
  const other=await post('orders/purchase',{date,partyId:po.supplierId,items:[{productId:product.id,unit:'件',qty:2,price:10}]});
  const parcelIds=[];
  for(const [i,o] of [po,other].entries()){
    const boxes=[{length:10*(i+1),width:20,height:30,kg:2-i,fee:1}];
    const body={purchaseOrderId:o.id,trackingNo:'TRACK'+i,boxes,leg:{reference:'BOX'+i,payee:'supplier',amount:'1',currency:'CNY'}};
    assert.equal((await h.admin('POST','/api/inbound-parcels',body)).status,400);
    body.leg.amount='';
    parcelIds.push((await post('inbound-parcels',body)).id);
  }
  const c=await post('inbound-parcels/consolidations',{parcelIds,masterTrackingNo:'M'});
  const path='inbound-parcels/consolidations/'+c.id;
  await post(path+'/split',{parcelIds:parcelIds.slice(1)});
  await post(path+'/add-parcels',{parcelIds:parcelIds.slice(1)});
  await post(path+'/freight',{price:'2',basis,leg:{payee:'carrier',amount:'1.01',currency:'CNY',reference:'BATCH'},carrierId:carrier.id});
  const leg=(await data()).parcelFees.find(f=>f.batchId===c.id);
  const a=await receive(1),b=await receive(3);
  const d=await post('orders/purchase/'+other.id+'/receive',{date,items:[{lineIndex:0,qty:2}]});
  await post('receipt-freight/legs',{date,receiptIds:[a.doc.id,b.doc.id,d.doc.id],legs:[leg],confirmLegs:true});
  const rows=await h.ok('GET','/api/landed-cost-adjustments');
  assert.equal(rows.reduce((n,r)=>n+r.receiptFreight.shareOriginalCents,0),101);
  assert.equal(rows.find(r=>r.purchaseId===other.id).receiptFreight.shareOriginalCents,{kg:34,cbm:67,pcs:50,amount:34}[basis]);
});

test('withdrawn parcel archive preserves history, checks role and rechecks business links',async t=>{
  const {h,post,po,date,data,receive}=await setup(t,false,0);
  await h.ok('PUT','/api/inbound-parcels/config',{enabled:true,supplierShipmentEnabled:true});
  const station=await post('inbound-parcels/stations',{name:'A'});
  const ship=trackingNo=>post('supplier-shipments',{purchaseOrderId:po.id,shipDate:date,
    items:[{poLineIndex:0,shippedQty:4}],packages:[{trackingNo,pieces:2}]});
  const withdraw=s=>post('supplier-shipments/'+s.id+'/withdraw',{reason:'重复'});
  const s=await ship('TRACK01'), id=s.parcelIds[0], url='/api/inbound-parcels/'+id+'/archive';
  const body={action:'archive',confirmed:true};
  assert.equal((await h.admin('POST',url,body)).status,409);
  await withdraw(s);
  assert.equal((await h.admin('POST',url,{action:'archive'})).status,409);
  const role=await post('roles',{name:'跟单',perms:['purchase','inv.view']});
  const user={username:'parceluser',password:'SynthUser!2026'};
  await post('users',{...user,name:'跟单员',roleId:role.id});
  const login=async()=>(await h.ok('POST','/api/login',user,null)).token;
  assert.equal((await h.admin('POST',url,body,await login())).status,403);
  await h.ok('PUT','/api/roles/'+role.id,{name:'跟单',perms:['purchase','inv.view','parcel.archive']});
  await h.ok('POST',url,body,await login());
  assert.equal((await h.admin('POST',url,body)).status,409);
  assert.ok(!(await data()).inboundParcels.some(p=>p.id===id));
  const archived=(await h.ok('GET','/api/inbound-parcels?archived=1')).items.find(p=>p.id===id);
  assert.equal(archived.logs.at(-1).action,'archive');
  await h.ok('POST',url,{action:'restore',confirmed:true});
  const restored=(await data()).inboundParcels.find(p=>p.id===id);
  assert.equal(restored.status,'已撤回');
  assert.equal(restored.logs.at(-1).action,'restore');
  const signed=await ship('TRACK02'), path='inbound-parcels/'+signed.parcelIds[0];
  await post(path+'/confirm',{stationId:station.id,receiver:'测试'});
  await post(path+'/undo-step',{reason:'误签'});
  await withdraw(signed);
  assert.equal((await h.admin('POST','/api/'+path+'/archive',body)).status,409);
  await receive(2);
  assert.equal((await h.admin('POST',url,body)).status,409);
});

test('a purchase payment blocks archival of a withdrawn waybill',async t=>{
  const {h,post,po,date}=await setup(t,false,0);
  await h.ok('PUT','/api/inbound-parcels/config',{enabled:true,supplierShipmentEnabled:true});
  await post('inbound-parcels/stations',{name:'A'});
  const s=await post('supplier-shipments',{purchaseOrderId:po.id,shipDate:date,
    items:[{poLineIndex:0,shippedQty:2}],packages:[{trackingNo:'PAID01',pieces:1}]});
  await post('supplier-shipments/'+s.id+'/withdraw',{reason:'重复'});
  await post('orders/purchase/'+po.id+'/pay',{date,amount:10});
  const r=await h.admin('POST','/api/inbound-parcels/'+s.parcelIds[0]+'/archive',{action:'archive',confirmed:true});
  assert.equal(r.status,409);
  assert.match(r.data.error,/付款/);
});

test('ledger consolidation rechecks selection atomically and preserves receipt history and finance',async t=>{
  const {h,post,data}=await setup(t,false,0);
  await h.ok('PUT','/api/inbound-parcels/config',{enabled:true,supplierShipmentEnabled:true});
  const a=await post('inbound-parcels/stations',{name:'A'});
  const b=await post('inbound-parcels/stations',{name:'B'});
  const create=trackingNo=>post('inbound-parcels',{trackingNo,totalPieces:2,stationIds:[a.id,b.id]});
  const parcels=[await create('LEDGER01'),await create('LEDGER02'),await create('LEDGER03')];
  const [one,two,three]=parcels;
  const path='inbound-parcels/consolidations';
  const request=rows=>({parcelIds:rows.map(p=>p.id),ledgerReview:rows.map(({id,status,totalPieces,createdAt,trackingNo,waybillNo,plateNo})=>
    ({id,status,totalPieces,createdAt,trackingNo,waybillNo,plateNo}))});
  const reject=async rows=>assert.ok((await h.admin('POST','/api/'+path,request(rows))).status>=400);
  await reject([one,one]);
  await reject([one,{...two,id:'missing'}]);
  await post(path,{parcelIds:[three.id],masterTrackingNo:'OLD'});
  await reject([one,three]);
  await post('inbound-parcels/'+one.id+'/confirm',{stationId:a.id,receiver:'测试'});
  await reject([two,one]);
  const before=await data();
  const rows=before.inboundParcels.filter(p=>p.id===one.id||p.id===two.id);
  assert.ok(rows.every(p=>!p.consolidationId));
  assert.equal(rows.find(p=>p.id===one.id).status,'在途');
  const cons=await post(path,{...request(rows),masterTrackingNo:'NEW'});
  assert.equal(cons.parcelIds.length,2);
  await reject(rows);
  const after=await data();
  for(const p of rows){
    const updated=after.inboundParcels.find(x=>x.id===p.id);
    assert.equal(updated.consolidationId,cons.id);
    assert.equal(updated.status,p.status);
    assert.deepEqual(updated.routeSteps,p.routeSteps);
    assert.deepEqual(updated.logs.slice(0,p.logs.length),p.logs);
  }
  for(const k of ['stockDocs','stockLogs','finance','partyPayments','landedCostAdjustments','parcelFees'])
    assert.deepEqual(before[k],after[k]);
});
