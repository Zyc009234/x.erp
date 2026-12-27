import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const html=fs.readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
const block=(a,b)=>html.slice(html.indexOf(a),html.indexOf(b,html.indexOf(a)+1));
const source=[block('const unitByCode =','const unitValid ='),block('const prodLabel =','function findProductByAgriQr'),
  block('const COMBO_LIMIT =','/* ---------- 选择商品：左边')].join('\n');
const products=[{id:'a',sku:'A100',name:'苹果',unit:'个',barcode:'0123456',price:12,stock:5},
  {id:'b',sku:'B200',name:'桃子',unit:'箱',barcode:'0456789',price:50,stock:40}];

// Exercise production listeners with explicit event ordering and a controllable viewport.
function node(){
  const handlers=new Map();
  return {style:{},dataset:{},attrs:{},value:'',defaultValue:'',isConnected:true,children:[],
    classList:{add(){},remove(){},toggle(){}},addEventListener(k,f){handlers.set(k,f)},
    removeEventListener(k){handlers.delete(k)},setAttribute(k,v){this.attrs[k]=v},removeAttribute(k){delete this.attrs[k]},
    send(type,extra={}){handlers.get(type)?.({target:this,preventDefault(){},stopPropagation(){},...extra})},
    dispatchEvent(e){this.send(e.type)},focus(){},select(){},scrollIntoView(){},replaceChildren(){this.children=[]},remove(){this.isConnected=false},
    getBoundingClientRect:()=>({top:500,bottom:535,width:200,left:790}),closest(sel){return sel.startsWith('input')?this:null},
    set innerHTML(v){this.markup=v;this.children=[...v.matchAll(/id="(quickOpt\d+)"/g)].map(m=>({...node(),id:m[1]}))},
    get innerHTML(){return this.markup},handlers};
}
function mount({mobile=false,create=false,parties=false,permissions=false}={}){
  const panel=node(),input=node(),list=node(),hint=node(),query=mobile?node():input,section=node();
  const document=node(),window=node(),view=node(),errors=[],calls=[],items=[{productId:'old'}];
  input.dataset={i:'0',k:'product'};input.value=input.defaultValue='原值';
  panel.contains=el=>[panel,list,query,hint].includes(el);
  panel.querySelector=k=>({'input':query,'.quick-options':list,'.quick-msg':hint,section})[k];
  document.createElement=()=>{panel.isConnected=true;return panel};
  document.body={appendChild(){},classList:node().classList};
  input.querySelector=()=>input;
  Object.assign(view,{width:mobile?390:1024,height:mobile?800:600,offsetLeft:0,offsetTop:0});
  window.visualViewport=view;window.matchMedia=()=>({matches:mobile});
  const ctx=vm.createContext({document,window,ME:{id:'u'},PORTAL_COMPANY:{code:'one'},NATIVE:mobile?{scan(id){ctx.lastScanReqId=id}}:null,
    _beginNativeScan(){const id='combo_test_req_1';if(ctx.NATIVE&&ctx.NATIVE.scan)ctx.NATIVE.scan(id);return {id}},
    db:{products},can:k=>k==='prod.edit'?create:permissions,canSalePrice:()=>permissions,whQty:p=>p.stock,num:String,money:n=>'PRICE'+n,salesCurrency:()=>'',esc:String,
    toast:m=>errors.push(m),MutationObserver:class {observe(){}disconnect(){}},setTimeout,clearTimeout,URL,Event});
  vm.runInContext(source,ctx);
  if(parties)ctx.mountPartyNameCombo(input,['甲公司','乙部门'],()=>calls.push(input.value));
  else ctx.mountProductCombo(input,{getItems:()=>items,apply:(i,r)=>calls.push({i,...r}),create,agri:true,prices:true});
  input.send('focusin');input.send('click');
  const type=raw=>{query.value=raw;if(mobile)query.oninput({});else input.send('input')};
  const key=(key='Enter',extra={})=>document.send('keydown',{target:query,key,...extra});
  const click=i=>panel.onclick({target:{closest:s=>s==='[data-option]'?{dataset:{option:String(i)}}:null}});
  return {input,items,query,view,section,panel,ctx,list,document,calls,hint,type,key,click,errors};
}

test('combo UI 八处原生候选全部移除，原有客户 ID 选择器和多选入口保留',()=>{
  assert.doesNotMatch(html,/\b(oProdList|dProdList|tProdList|bProdList|bSkuList|spList|dPartyList|stNames)\b/);
  assert.equal([...html.matchAll(/<input [^>]*data-combo="/g)].length,8);
  assert.match(html,/mountPartyCombo\(\{ box: \$\('#oPartyBox'/);
  for(const id of ['oPick','dPick','tPick'])assert.ok(html.includes("$('#"+id+"').onclick = () => productPicker("));
});
test('combo UI 桌面右下角输入向上展开，列表不越界',()=>{
  const {panel,key}=mount();
  assert.equal(panel.style.transform,'translateY(-100%)');
  assert.ok(parseFloat(panel.style.left)+parseFloat(panel.style.width)<=1024);key('Escape');
});
test('combo UI 手机键盘缩短可视区域并改变偏移，收起后还原',()=>{
  const {view,panel,section,key}=mount({mobile:true});
  assert.equal(section.style.height,'80%');
  view.height=320;view.offsetTop=80;view.send('resize');
  assert.equal(panel.style.top,'80px');assert.equal(panel.style.height,'320px');assert.equal(section.style.height,'100%');
  view.height=800;view.send('resize');assert.equal(section.style.height,'80%');key('Escape');
  assert.equal(view.handlers.size,0);
});
test('combo UI 手机搜索框打开即可输入',()=>{
  const {query,key}=mount({mobile:true});assert.equal(query.inputMode,'text');
  query.blur=()=>{};query.onpointerdown();assert.equal(query.inputMode,'text');key('Escape');
});
test('combo UI 点击直接按 ID 选一次，关闭后卸载监听',()=>{
  const {click,calls,document,panel}=mount();
  click(1);click(1);assert.equal(calls.length,1);assert.equal(calls[0].p.id,'b');
  assert.equal(document.handlers.size,0);assert.equal(panel.isConnected,false);
});
test('combo UI 滚动或系统取消触摸不选商品，下一次轻点仍可选',()=>{
  const {list,click,calls}=mount({mobile:true});
  const down=()=>list.onpointerdown({pointerType:'touch',clientX:3,clientY:15});
  down();list.onpointermove({clientX:3,clientY:66});list.onpointerup();click(0);
  down();list.onpointercancel();click(1);assert.equal(calls.length,0);
  down();list.onpointerup();click(0);assert.equal(calls.length,1);
});
for (const how of ['Escape','外部','遮罩','返回键'])test('combo UI 取消方式 '+how+' 保留已选行',()=>{
  const {input,type,key,ctx,document,panel,calls}=mount({mobile:!['Escape','外部'].includes(how)});
  type('部分输入');
  if(how==='Escape')key('Escape');
  if(how==='外部')document.send('pointerdown',{target:node()});
  if(how==='遮罩')panel.onclick({target:panel});
  if(how==='返回键')assert.equal(ctx.closeSearchCombo(),true);
  assert.equal(calls.length,0);assert.equal(input.value,'原值');assert.equal(panel.isConnected,false);
});
test('combo UI 方向键上下循环、可见高亮及回车',()=>{
  const {key,calls,input}=mount();key('ArrowUp');assert.equal(input.attrs['aria-activedescendant'],'quickOpt1');
  key('ArrowDown');key();assert.equal(calls[0].p.id,'a');
});
test('combo UI 中文输入法确认及长按回车不提交',()=>{
  const {type,key,calls}=mount();type('苹果');key('Enter',{isComposing:true});key('Enter',{keyCode:229});key('Enter',{repeat:true});
  assert.equal(calls.length,0);key();assert.equal(calls.length,1);
});
test('combo UI 回车优先完整条码，随后 change 不重复加入',()=>{
  const {type,key,calls,input}=mount();type('0456789');key();input.send('change');
  assert.equal(calls.length,1);assert.equal(calls[0].p.id,'b');
});
test('combo UI Tab 接受完整编码，失配不改原值',()=>{
  const a=mount();a.type('A100');a.key('Tab');assert.equal(a.calls[0].p.id,'a');
  const b=mount();b.type('未知');b.key('Tab');assert.equal(b.calls.length,0);assert.equal(b.input.value,'未知');assert.ok(b.hint.textContent);b.key('Escape');assert.equal(b.input.value,'原值');
});
test('combo UI 未知条码和未匹配追溯码不作为商品名称，回车仍可建正常商品',()=>{
  const {type,key,calls,hint}=mount({create:true});
  for (const s of ['99','999912345678','名称:未知;批号:123','https://example.org/abc']){type(s);key();assert.ok(hint.textContent);assert.equal(calls.length,0)}
  type('新材料');key();assert.equal(calls[0].create,true);assert.equal(calls[0].raw,'新材料');
});
test('combo UI 无权限无建档按钮、无库存价格及无匹配反馈',()=>{
  const {type,key,list,calls,hint}=mount();
  assert.doesNotMatch(list.innerHTML,/PRICE|5 个/);type('未录商品');key();
  assert.equal(calls.length,0);assert.ok(hint.textContent);assert.doesNotMatch(list.innerHTML,/建档/);key('Escape');
});
test('combo UI 有权限显示库存与销售币种价格',()=>{
  const {list,key}=mount({permissions:true});assert.match(list.innerHTML,/5 个/);assert.match(list.innerHTML,/PRICE12/);key('Escape');
});
test('combo UI 删除原行或切换公司后回调作废',()=>{
  const a=mount();a.items.splice(0,1,{});a.click(0);assert.equal(a.calls.length,0);assert.equal(a.errors.length,1);
  const b=mount();b.ctx.PORTAL_COMPANY.code='other';b.click(0);assert.equal(b.calls.length,0);
});
test('combo UI 插入新行后仍然选中原行',()=>{
  const {items,calls,click}=mount();items.unshift({});click(0);assert.equal(calls[0].i,1);
});
test('combo UI 往来单位点击回填、手输回车查询、失焦保留自由输入',()=>{
  const a=mount({parties:true});a.click(1);assert.equal(a.input.value,'乙部门');
  const b=mount({parties:true});b.type('领用部门');b.key();assert.deepEqual(b.calls,['领用部门']);
  const c=mount({parties:true});c.type('供应商甲');c.document.send('pointerdown',{target:node()});assert.equal(c.input.value,'供应商甲');
});
test('combo UI 摄像头回调精确命中、关闭后迟到数据丢弃',()=>{
  const a=mount({mobile:true});vm.runInContext("activeCombo.scan();pendingComboScan.receive('A100')",a.ctx);
  assert.equal(a.ctx.lastScanReqId,'combo_test_req_1');
  assert.equal(a.calls.length,1);
  const b=mount({mobile:true});vm.runInContext("activeCombo.scan();activeCombo.close();pendingComboScan.receive('B200')",b.ctx);
  assert.equal(b.calls.length,0);assert.equal(b.errors.length,1);
});
test('combo UI 输入中刷新或更换同一明细商品，不接受过期选择',()=>{
  const {items,calls,click,errors}=mount();
  items[0].productId='replaced';click(0);
  assert.equal(calls.length,0);assert.equal(errors.length,1);
});
test('combo UI 快速键入完整码可跳过 70ms 防抖，模糊码不能默认确认第一件',()=>{
  const a=mount();a.type('0123');a.key();assert.equal(a.calls.length,0);
  a.key('ArrowDown');a.key();assert.equal(a.calls[0].p.id,'a');
  const b=mount();b.type('B200');b.key();assert.equal(b.calls[0].p.id,'b');
});
test('combo UI 老商品报价返回时，即使客户、单位数量都相同也不会改写新商品价格',async()=>{
  let respond;
  const customer={value:'c'},ctx=vm.createContext({$:()=>customer,api:()=>new Promise(r=>respond=r)});
  vm.runInContext(html.split('\n').find(s=>s.startsWith('async function agApplyPrice(')),ctx);
  const item={productId:'a',qty:1,unit:'个',price:5};
  const pending=ctx.agApplyPrice('sales',item,()=>assert.fail('stale quote'));
  item.productId='b';item.price=8;respond({matched:true,price:42});await pending;
  assert.equal(item.price,8);assert.equal(item.agQuotePending,false);
});
