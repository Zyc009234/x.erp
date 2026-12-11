import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {installCurrencyUI} from './helpers/currency-ui.mjs';
const html=fs.readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
const server=fs.readFileSync(new URL('../src/server.js',import.meta.url),'utf8');
function fn(text,name,next){const a=text.indexOf('function '+name+'('),b=text.indexOf('function '+next+'(',a+1);assert.ok(a>=0&&b>a);return text.slice(a,b).replace(/async\s*$/,'');}
const esc=x=>String(x??'');
function modal({track=' sf 100 ',pending=false,fail=false,stock=10,request=false}={}){
 const nodes={'#ofWh':{value:'w'},'#ofOk':{},'#ofDelivMode':{value:'express'},'#ofTrackNo':{value:track},'#ofExpressBox':{style:{}},'#ofWorkerBox':{style:{}},'[data-of-qty="0"]':{value:'2'}},calls=[],messages=[];let markup='';
 const p={id:'p',name:'商品',unit:'个'},o={id:'s',no:'SO',items:[{productId:'p',qty:5}]};
 const ctx={db:{products:[p],customers:[],employees:[],settings:{}},byId:(xs,id)=>xs.find(x=>x.id===id),lineLeftQty:()=>5,lineDoneQty:()=>0,linePendingQty:()=>0,rateOf:()=>1,multiWh:()=>true,whOpts:()=>'<option>w</option>',pickFulfillWh:()=> 'w',openModal:s=>markup=s,modalHead:()=>'',esc,inUnit:x=>x,whQty:()=>stock,can:k=>k==='inv.out'||request&&k==='purchase.request',ic:()=>'',docApproveOn:()=>pending,$:s=>nodes[s],document:{querySelector:s=>nodes[s]},whName:()=> '主仓库',confirmBox:(_m,go)=>ctx.confirmShortage=go,salesShortageRequest:(...args)=>ctx.shortageCall=args,safeUUID:()=> 'stable-test-key',toast:(...m)=>messages.push(m),mutate:async(method,url,body)=>{calls.push({method,url,body});return fail?null:{lastStockDocId:'doc',lastStockDocStatus:pending?'待审核':'正常'};},api:()=>{throw Error('must not call paid-freight API');}};
 vm.createContext(ctx);installCurrencyUI(ctx);vm.runInContext(fn(html,'orderFulfillModal','orderAct'),ctx);ctx.orderFulfillModal('sales',o);
 return {ctx,nodes,calls,messages,markup};
}
test('actual fulfillment UI offers one lightweight express option without carrier/shipping setup, posts one atomic request',async()=>{
 const f=modal();assert.equal((f.markup.match(/value="express"/g)||[]).length,1);assert.match(f.markup,/主快递单号/);assert.doesNotMatch(f.markup,/id="ofCarrier"|id="ofWeight"|id="ofSubTracks"/);
 f.nodes['#ofDelivMode'].onchange();assert.equal(f.nodes['#ofExpressBox'].style.display,'');assert.equal(f.nodes['#ofWorkerBox'].style.display,'none');
 await f.nodes['#ofOk'].onclick();assert.equal(f.calls.length,1);assert.equal(f.calls[0].url,'/api/orders/sales/s/ship');assert.equal(f.calls[0].body.lightTrackNo,'sf 100');assert.equal(f.calls[0].body.shipKey,'stable-test-key');
});
test('blank track is rejected; retry after an uncertain failure keeps the same shipment key; pending request retains tracking',async()=>{
 const blank=modal({track:' '});await blank.nodes['#ofOk'].onclick();assert.equal(blank.calls.length,0);assert.match(blank.messages[0][0],/快递单号/);
 const f=modal({fail:true});await f.nodes['#ofOk'].onclick();await f.nodes['#ofOk'].onclick();assert.equal(f.calls.length,2);assert.equal(f.calls[0].body.shipKey,f.calls[1].body.shipKey);assert.equal(f.nodes['#ofOk'].disabled,false);
 const pending=modal({pending:true});await pending.nodes['#ofOk'].onclick();assert.equal(pending.calls[0].body.lightTrackNo,'sf 100');
});
test('actual detail block shows partial/pending dispatch summaries without shipping permissions or freight data',()=>{
 const ctx={can:k=>k==='sales',shipOn:()=>false,esc,badge:esc};vm.createContext(ctx);vm.runInContext(fn(html,'shipBlock','deliveryBlock'),ctx);
 const markup=ctx.shipBlock('sales',{dispatchSummary:{docs:[{id:'d',status:'待审核'}],shipments:[{trackNo:'SF100',date:'2026-12-11',status:'待审核',estFee:999}]}},true);
 assert.match(markup,/SF100/);assert.match(markup,/2026-12-11/);assert.match(markup,/待审核/);assert.match(markup,/登记快递单号/);assert.doesNotMatch(markup,/999|运费|计费重/);
 assert.ok(html.includes("${kind === 'sales' ? shipBlock('sales', o, o.status !== '已作废') : ''}"));
});
test('sales-shortage action requests server preview and passes source/warehouse into the existing request editor',async()=>{
 const calls=[],edits=[];const ctx={db:{sales:[{id:'s'}]},byId:(xs,id)=>xs.find(x=>x.id===id),can:k=>k==='purchase.request',api:async(m,u)=>{calls.push([m,u]);return {orderNo:'SO1',items:[{productId:'p',sourceLineId:'l',qty:4}]};},purchaseRequestEdit:(...a)=>edits.push(a),URLSearchParams,toast:()=>{}};
 vm.createContext(ctx);vm.runInContext(fn(html,'salesShortageRequest','pagePurchaseRequests'),ctx);await ctx.salesShortageRequest('s','w');
 assert.equal(calls[0][0],'GET');assert.match(calls[0][1],/\/s\/shortages\?wh=w$/);assert.equal(edits[0][1][0].qty,4);assert.equal(edits[0][2].wh,'w');assert.equal(edits[0][2].orderId,'s');
});
test('existing request editor submits source line IDs through the new sales endpoint, and keeps ordinary requests on the old endpoint',async()=>{
 for(const source of [null,{orderId:'s',orderNo:'SO',wh:'w'}]){
  let config;const calls=[],nodes={'#mform':{dataset:{},insertAdjacentHTML(){}},'#prAdd':{},'#prLines':{querySelectorAll:()=>[row]}},values={'data-pr-product':'p','data-pr-qty':'3','data-pr-unit':'个','data-pr-price':'','data-pr-taxmode':'legacy','data-pr-taxrate':'','data-pr-note':''};
  const row={querySelector:s=>({value:values[s.slice(1,-1)]||'',checked:false})};
  const ctx={db:{products:[{id:'p',unit:'个',name:'商品'}],projects:[]},formModal:c=>config=c,esc,prodOf:()=>({unit:'个'}),today:()=> '2026-12-11',whName:()=> '主仓',safeUUID:()=> 'request-key',$:s=>nodes[s],$$:()=>[],mutate:async(...args)=>{calls.push(args);return {id:'pr'};}};
  vm.createContext(ctx);vm.runInContext(fn(html,'purchaseRequestEdit','purchaseRequestView'),ctx);ctx.purchaseRequestEdit(null,[{productId:'p',sourceLineId:'l',qty:4}],source);
  await config.onSubmit({purpose:'缺货'});assert.equal(calls[0][1],source?'/api/orders/sales/s/purchase-requests':'/api/purchase-requests');assert.equal(calls[0][2].items[0].sourceLineId,source?'l':undefined);
  if(source){assert.equal(calls[0][2].wh,'w');assert.equal(nodes['#prAdd'].hidden,true);}
 }
});
test('shortage allocation counts reserved pending stock once and uses a base-unit pool across duplicate product lines',()=>{
 const p={id:'p',unit:'个'},sale={id:'s',status:'待发货',items:[{productId:'p',lineId:'a'},{productId:'p',lineId:'b'}]},doc={wh:'w',dir:'out',status:'待审核',srcOrderKind:'sales',srcOrderId:'other',items:[{productId:'p',qty:4}]};
 const ctx={pmBusinessAccess(){},uxSaleVisible:()=>true,get:(col,id)=>col==='warehouses'?{id}:p,list:()=>[doc],fail:(s)=>{throw Error(s);},orderLineRemaining:()=>[4,4],whQty:()=>10,round4:n=>Math.round(n*1e4)/1e4,sum:(xs,fn)=>xs.reduce((a,x)=>a+fn(x),0),openApi:{fulfillmentPolicy:()=>null,reserved:(_p,_w,owner)=>owner?.id==='other'?0:4}};
 vm.createContext(ctx);vm.runInContext(fn(server,'salesShortageDemand','createShipments'),ctx);
 const items=ctx.salesShortageDemand({perms:new Set(['sales'])},sale,'w');assert.equal(items.length,1);assert.equal(items[0].sourceLineId,'b');assert.equal(items[0].qty,2);
});

test('delegated sales-shortage button ignores the DOM element passed as its second argument',()=>{
 const match=/salesShortageRequest:(id=>salesShortageRequest\(id\))/.exec(html);assert.ok(match);const calls=[],ctx={salesShortageRequest:(...args)=>calls.push(args)};vm.createContext(ctx);vm.runInContext('handler='+match[1],ctx);ctx.handler('sale-id',{tagName:'BUTTON'});assert.deepEqual(calls,[['sale-id']]);
});

test('existing freight-authorized detail keeps its original carrier, fee and shipment-detail link alongside lightweight records',()=>{
 const paid={id:'paid',trackNo:'PAID',carrierId:'c',province:'北京',chargeWeight:2,estFee:8,status:'待对账'};
 const ctx={shipOn:()=>true,can:()=>true,shipsOf:()=>[paid],esc,badge:esc,ic:()=>'',carrierLabel:()=> '原快递公司',money:esc,shipFee:s=>s.estFee,SHIP_STATUS:{}};
 vm.createContext(ctx);vm.runInContext(fn(html,'shipBlock','deliveryBlock'),ctx);
 const markup=ctx.shipBlock('sales',{id:'s',dispatchSummary:{docs:[{status:'正常'}],shipments:[{trackNo:'PAID',date:'2026-12-11',status:'已登记'},{trackNo:'LIGHT',date:'2026-12-11',status:'已发货'}]}},true);
 assert.match(markup,/data-act="shipView" data-id="paid"/);assert.match(markup,/原快递公司/);assert.match(markup,/<td class="num">8 <span class="sub-t">估/);assert.match(markup,/LIGHT/);assert.equal((markup.match(/>PAID</g)||[]).length,1);
});

test('actual stock-shortage confirmation opens the purchase-request flow for the selected warehouse and performs no dispatch',async()=>{
 const f=modal({stock:0,request:true});await f.nodes['#ofOk'].onclick();assert.equal(f.calls.length,0);assert.match(f.messages[0][0],/库存不足/);assert.equal(typeof f.ctx.confirmShortage,'function');f.ctx.confirmShortage();assert.deepEqual(f.ctx.shortageCall,['s','w']);
});
