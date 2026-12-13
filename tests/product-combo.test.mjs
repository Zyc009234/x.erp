import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';

const html=readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
function slice(a,b,s=html){
  const i=s.indexOf(a),j=s.indexOf(b,i+1);
  assert.ok(i>=0 && j>i,a);
  return s.slice(i,j);
}
const product={id:'p',sku:'P001',name:'充电器',spec:'20W',brand:'苹果',category:'电子/手机/配件',
  unit:'个',barcode:'00123456',cost:4,price:8,units:[{name:'箱',rate:12,barcode:'008899'}]};
const second={id:'q',sku:'P002',name:'充电器',spec:'30W',barcode:'ABCDE',unit:'台'};
const all=[second,product,{...second,id:'x',name:'旧商品',sku:'OLD',barcode:'DISABLED',archived:true}];
const active=p=>!p.archived;
function core(products=all) {
  const ctx=vm.createContext({URL,db:{products},byId:(a,id)=>a.find(x=>x.id===id),toast(){}});
  vm.runInContext([slice('const unitByCode =','const unitValid ='),slice('const prodLabel =','function findProductByAgriQr'),
    slice('const COMBO_LIMIT =','function comboMobile'),slice('function addPicked(','function docModal(')].join('\n'),ctx);
  const idx=ctx.productIndex(products);
  return {ctx,idx,search:(raw,sku)=>ctx.comboCandidates(idx,raw,active,sku),
    resolve:(raw,opts)=>ctx.resolveComboProduct(idx,raw,active,{agri:true,...opts})};
}
for (const [field,q,expected] of [
  ['SKU',' p001 ','p'],['条码前导零','00123456','p'],['辅助条码','008899','p'],['完整标签','P001 · 充电器 20W','p'],
  ['规格','20w','p'],['品牌','苹果','p'],['父级分类','电子','p'],['第三级分类','配件','p'],
  ['跨字段','苹果 充电器 20w','p'],['多余空格',' 20w   配件  ','p'],['部分条码','123','p'],
  ['名称','充电','q'],['无结果','手机 30W',undefined],['停用','DISABLED',undefined],['无关键词','', 'q']
]) test('combo 搜索 '+field,()=>assert.equal(core().search(q).shown[0]?.id,expected));

test('combo 精确优先于前缀和包含，排序在截取之前',()=>{
  const rows=['A01','010','01'].map(sku=>({...product,sku}));
  assert.deepEqual(Array.from(core(rows).search('01').shown,p=>p.sku),['01','010','A01']);
});
test('combo 一万件只返回 60 条，末尾商品可以精确命中',()=>{
  const rows=Array.from({length:10000},(_,i)=>({id:i,name:'同名',sku:'CODE'+i,barcode:'B'+i}));
  const {search,resolve}=core(rows);
  assert.equal(search('').shown.length,60);
  assert.equal(search('同名').count,10000);
  assert.equal(resolve('B9999').p.id,9999);
  assert.equal(search('CODE9999').shown[0].id,9999);
  assert.equal(resolve('同名').candidates.length,10000);
});
test('combo 新快照即使等长也重建；追加商品也使索引失效',()=>{
  const a=[product],{ctx,idx}=core(a);
  assert.equal(ctx.productIndex(a),idx);
  a.push(second);assert.equal(ctx.productIndex(a).ids.get('q'),second);
  assert.equal(ctx.productIndex([second]).ids.get('p'),undefined);
});
test('combo 同名多规格须选择，完整标签唯一',()=>{
  const {resolve}=core();
  assert.equal(resolve('充电器').candidates.length,2);
  assert.equal(resolve('P002 · 充电器 30W').p.id,'q');
});
test('combo 主条码与他人 SKU 冲突不选第一条',()=>{
  assert.equal(core([product,{...second,sku:product.barcode}]).resolve(product.barcode).candidates.length,2);
});
test('combo 同商品两种包装不能共用同一条码自动选单位',()=>{
  assert.match(core([{...product,barcode:'008899'}]).resolve('008899').error,/多个单位/);
});
test('combo 停用商品精确命中也不可新选，历史原行可回显',()=>{
  const {resolve,ctx,idx}=core();
  assert.match(resolve('OLD').error,/不可选/);
  assert.equal(ctx.resolveComboProduct(idx,'OLD',p=>p.id==='x').p.id,'x');
});
test('combo BOM 编码输入只对编码，禁止用成品本身',()=>{
  const {resolve,ctx,idx}=core();
  assert.ok(!resolve(product.barcode,{skuOnly:true}).p);
  assert.ok(ctx.resolveComboProduct(idx,product.sku,p=>p.id!=='p').error);
});
test('combo 精确查找拒绝模糊匹配和空白',()=>{
  for(const v of ['','充电','p00','00889'])assert.ok(!core().resolve(v).p);
});
test('combo 追溯码识别辅助包装、批次和日期',()=>{
  const r=core().resolve('条码:008899;批号:2026B;生产日期:2026-11-01;有效期:2027-10-31');
  assert.equal(r.p.id,'p');assert.equal(r.code,'008899');assert.equal(r.qr.batchNo,'2026B');
  assert.equal(r.qr.prodDate,'2026-11-01');assert.equal(r.qr.expDate,'2027-10-31');
});
test('combo 农资同名规格消歧',()=>assert.equal(core().resolve('名称:充电器;规格:20W').p.id,'p'));
for(const [raw,explicit,ok] of [['新品名称',false,true],['M8001',false,false],['M8001',true,true],
  ['001234567890',true,false],['名称:未知农资;批号:08',true,false],['充电器',true,false],
  ['OLD',true,false],['',true,false],['名'.repeat(101),true,false],['P001',true,false]]) {
  test('combo 建档边界 '+raw.slice(0,12)+' explicit='+explicit,()=>{
    const {ctx,resolve}=core();assert.equal(ctx.comboCanCreate(raw,resolve(raw),explicit),ok);
  });
}
for(const [page,kind] of [['orderModal','sales'],['orderModal','purchase'],['orderModal','salesReturn'],
  ['orderModal','purchaseReturn'],['docModal','in'],['docModal','out'],['transferModal','transfer']]) {
  test('combo 连续扫码保留原合并规则与包装 '+kind,()=>{
    const {ctx,resolve}=core(),draft={items:[]};
    const source=html.slice(html.indexOf('function '+page+'('));
    Object.assign(ctx,{draft,kind,dir:kind,co:true,type0:'',renderItems(){},renderRows(){},priceOf:()=>8,
      agApplyPrice(){},unitValid:()=>false,rateOf:(_,u)=>u==='箱'?12:1,outSalePrice:()=>8,defaultUnitFor:p=>p.unit});
    vm.runInContext(source.match(/  const blank = .*?;/)[0]+'\ndraft.items.push(blank());\n'+
      slice('  const pick = (i,',"  tb.addEventListener('change'",source)+'\nthis.add=pick;',ctx);
    for(const code of ['008899','008899','00123456'])ctx.add(draft.items.length-1,resolve(code));
    assert.equal(draft.items[0].unit,'箱');
    assert.equal(draft.items[0].qty,page==='orderModal'?1:2);
    assert.equal(draft.items.filter(i=>i.productId).length,page==='orderModal'?3:2);
    assert.equal(draft.items.at(-2).unit,'个');
    if(page==='docModal'){
      ctx.add(draft.items.length-1,resolve('条码:00123456;批号:B1'));
      assert.equal(draft.items.at(-2).batchNo,'B1');
      assert.equal(draft.items.at(-2).price,4);
    }
  });
}
test('combo 批量加入不覆盖末行待建档商品',()=>{
  const {ctx}=core(),draft={items:[{productId:'',autoCreateProduct:true,productName:'待建档'}]};
  ctx.addPicked(draft,()=>({}),(i,{p})=>{draft.items[i]={productId:p.id};draft.items.push({});},['q','p']);
  assert.equal(draft.items[0].productName,'待建档');
  assert.deepEqual(draft.items.slice(1,3).map(i=>i.productId),['q','p']);
});
test('combo 本机及服务端草稿结构保留待建档名称、数量、单位和单价，仅限采购',()=>{
  const {ctx}=core();
  Object.assign(ctx,{document:{getElementById:()=>null},uxOrderExtra:()=>({}),ORD:{purchase:{partyKey:'supplierId'}},structuredClone});
  vm.runInContext(slice('function uxOrderPayload(','function uxDraftLocalKey('),ctx);
  const draft={items:[{productId:'',autoCreateProduct:true,productName:'待建档',qty:'2',unit:'盒',price:'4.55'},{}]};
  const payload=ctx.uxOrderPayload('purchase',draft);
  assert.equal(payload.items.length,1);assert.equal(ctx.uxOrderPayload('sales',draft).items.length,0);
  const [item]=ctx.uxSeed('purchase',structuredClone(payload)).items;
  assert.equal(item.productName,'待建档');assert.equal(item.uqty,2);assert.equal(item.unit,'盒');assert.equal(item.uprice,4.55);
});
for(const [id,price,expected] of [['',null,8],['cust',0,0],['cust',3,3],['cust',undefined,8]]){
  test('combo 选品价格 '+(id||'尚未选客户')+' 专属价 '+String(price),()=>{
    const {ctx}=core();
    ctx.db.customers=[{id:'cust',prices:{p:price}}];
    Object.assign(ctx,{C:{party:'customers',priceKey:'price'},rateOf:()=>1,srcOf:()=>null,party0:id,$:()=>null});
    vm.runInContext(slice('const specialPrice =','function priceManage(')+slice('const unitSalePrice =','// 300 个')+
      slice('  const partyNow =','  const spMark =')+'this.calc=priceOf;',ctx);
    assert.equal(ctx.calc(product,'个'),expected);
  });
}
