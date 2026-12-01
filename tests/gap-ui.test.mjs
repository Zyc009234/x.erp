import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const html=fs.readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
test('actual order row renderer exposes editable taxes, deductible purchase tax and return reasons',()=>{
 const start=html.indexOf('  const renderItems = focusLast => {',html.indexOf('function orderModal(')),end=html.indexOf('  // 默认单价：',start);
 assert.ok(start>0&&end>start);
 for(const kind of ['sales','purchase','salesReturn','purchaseReturn']){
  const row={productId:'p',qty:2,price:113,lineDiscount:0,taxRate:13,taxCategory:'normal',deductible:true,reasonId:'rr0'};
  const ctx={kind,C:{src:kind.endsWith('Return')},draft:{items:[row]},db:{products:[{id:'p',name:'测试',unit:'个',stock:5}]},tb:{innerHTML:''},srcOf:()=>null,leftOf:()=>({}),byId:(xs,id)=>xs.find(x=>x.id===id),esc:x=>String(x??''),prodLabel:p=>p.name,unitSel:()=>'<select></select>',stockText:()=>'',inUnit:x=>x,spMark:()=>'',sub:i=>i.qty*i.price,reasonOptions:()=>'<option value="rr0">质量问题</option>',ic:()=>'',updTotal:()=>{}};
  vm.createContext(ctx);vm.runInContext(html.slice(start,end)+'\nrenderItems(false);',ctx);
  assert.match(ctx.tb.innerHTML,/data-k="taxRate" value="13"/);
  assert.equal(ctx.tb.innerHTML.includes('data-k="deductible"'),kind.startsWith('purchase'));
  assert.equal(ctx.tb.innerHTML.includes('data-k="reasonId"'),kind.endsWith('Return'));
 }
});

test('shared selector helper returns iterable controls for all new forms',()=>{
 const line=html.split('\n').find(l=>l.startsWith('const $$ = '));assert.ok(line);
 const ctx={document:{querySelectorAll:()=>({0:{value:'a'},1:{value:'b'},length:2})}};vm.createContext(ctx);vm.runInContext(line+'\nresult=$$("input").map(x=>x.value).join(",");',ctx);assert.equal(ctx.result,'a,b');
});
