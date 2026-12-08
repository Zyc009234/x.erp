import {installCurrencyUI} from './helpers/currency-ui.mjs';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const html=fs.readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
function extract(a,b){const i=html.indexOf(a),j=html.indexOf(b,i);assert.ok(i>=0&&j>i,a);return html.slice(i,j);}
function form(external=true,{pending=false,fail=false,kind='sales',fileOnly=false}={}){
 const p={id:'p',name:'测试商品',unit:'个',stock:50},o={id:'o',no:'SO',items:[{productId:'p',qty:5}],...(external?{fulfillmentPolicy:{external:true,warehouseId:'reserved',overTolerancePct:0}}:{}),...(fileOnly?{ecommerceOrderId:'file',wh:'reserved'}:{})};
 const nodes={'#ofWh':{value:''},'#ofOk':{},'[data-of-qty="0"]':{value:'2'}},calls=[],messages=[];let rendered='',closed=0;
 const ctx=vm.createContext({db:{products:[p],customers:[],employees:[],carriers:[],settings:{overTolerancePct:50}},byId:(xs,id)=>xs.find(x=>x.id===id),lineLeftQty:()=>5,lineDoneQty:()=>0,linePendingQty:()=>0,rateOf:()=>1,whs:()=>[{id:'reserved'},{id:'other'}],pickFulfillWh:()=> 'other',multiWh:()=>true,whOpts:w=>`<option value="${w}" selected>${w}</option>`,openModal:markup=>{rendered=markup;nodes['#ofWh'].value=/option value="([^"]+)" selected/.exec(markup)[1];},modalHead:()=>'',esc:v=>String(v??''),inUnit:v=>v,whQty:()=>50,shipOn:()=>false,can:()=>false,ic:()=>'',docApproveOn:()=>pending,$:s=>nodes[s],document:{querySelector:s=>nodes[s]},toast:(...args)=>messages.push(args),api:async(method,url,body)=>{calls.push({method,url,body});if(fail)throw Error('订单已冻结');return {id:'o',lastStockDocId:'doc',lastStockDocStatus:pending?'待审核':'正常'};},reload:async()=>{},render:()=>{},closeModal:()=>closed++});
 installCurrencyUI(ctx);
 vm.runInContext(extract('async function mutate(', 'function isQtyInvalid(')+extract('function orderFulfillModal(','function orderAct('),ctx);ctx.orderFulfillModal(kind,o);
 return {ctx,nodes,calls,messages,rendered,closed:()=>closed};
}
test('分批发货按钮按后端策略发送 false 并锁仓；合法提交关闭窗口',async()=>{
 const f=form();assert.match(f.rendered,/id="ofWh" disabled/);assert.match(f.rendered,/不允许超量/);assert.doesNotMatch(f.rendered,/允许超量容差 50/);
 await f.nodes['#ofOk'].onclick();assert.equal(f.calls.length,1);assert.equal(f.calls[0].url,'/api/orders/sales/o/ship');assert.equal(f.calls[0].body.allowOver,false);assert.equal(f.calls[0].body.wh,'reserved');assert.equal(f.calls[0].body.items[0].qty,2);assert.equal(f.closed(),1);
});
test('电商窗口前端零容差；接口失败保留窗口，不继续登记物流或配送',async()=>{
 const f=form();f.nodes['[data-of-qty="0"]'].value='6';await f.nodes['#ofOk'].onclick();assert.equal(f.calls.length,0);assert.equal(f.closed(),0);assert.match(f.messages[0][0],/允许上限/);
 const failed=form(true,{fail:true});await failed.nodes['#ofOk'].onclick();assert.equal(failed.calls.length,1);assert.equal(failed.closed(),0);assert.equal(failed.nodes['[data-of-qty="0"]'].value,'2');
});
test('普通销售、文件导入和采购窗口保留容差及仓库选择；待审成功也关闭窗口',async()=>{
 for(const options of [{},{fileOnly:true},{kind:'purchase'},{pending:true}]){
  const f=form(false,options);assert.doesNotMatch(f.rendered,/id="ofWh" disabled/);assert.match(f.rendered,/允许超量容差 50/);f.nodes['[data-of-qty="0"]'].value='6';await f.nodes['#ofOk'].onclick();assert.equal(f.calls[0].body.allowOver,true);assert.equal(f.closed(),1);
 }
});
test('库存开单请求实际构造式按关联订单区分 allowOver，不误限制采购和文件导入',()=>{
 const start=html.indexOf('    const body = {dir, type:',html.indexOf('  const save = async andPrint => {')),end=html.indexOf("    $('#dSave').disabled",start);assert.ok(start>0&&end>start);
 for(const [kind,external]of [['sales',true],['sales',false],['purchase',true]]){
  const source={id:'o',...(external?{fulfillmentPolicy:{external:true}}:{ecommerceOrderId:'file'})};const ctx=vm.createContext({dir:'out',srcKind:kind,db:{sales:[source],products:[{id:'p',serial:false}]},draft:{srcOrderId:'o',srcOrderKind:kind,wh:'reserved'},items:[{productId:'p',qty:2,sourceLine:0}],byId:(xs,id)=>xs.find(x=>x.id===id),autoCreateSale:false,co:false,showAmt:false,$:()=>({value:'销售出库'})});
  vm.runInContext(html.slice(start,end)+'result=body;',ctx);assert.equal(ctx.result.allowOver,!(kind==='sales'&&external));assert.equal(ctx.result.items[0].sourceLine,0);
 }
});
test('库存来源选择锁定原预占仓库，清除关联后恢复仓库选择',()=>{
 const select={value:'other'},source={id:'o',fulfillmentPolicy:{external:true,warehouseId:'reserved'}},draft={srcOrderId:'o',wh:'other'};
 const ctx=vm.createContext({srcKind:'sales',draft,db:{sales:[source]},byId:(xs,id)=>xs.find(x=>x.id===id),$:()=>select});vm.runInContext(extract('  const syncSourceWarehouse = () => {',"  if ($('#dType')) $('#dType').onchange")+'syncSourceWarehouse();',ctx);assert.equal(select.disabled,true);assert.equal(select.value,'reserved');assert.equal(draft.wh,'reserved');draft.srcOrderId='';vm.runInContext('syncSourceWarehouse();',ctx);assert.equal(select.disabled,false);
});
