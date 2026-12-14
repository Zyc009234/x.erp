import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import vm from 'node:vm';
import {setup, day, key} from './helpers/audit-v2182.mjs';

const html = readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
function part(start, end, source = html) {
  const a = source.indexOf(start), b = source.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, start);
  return source.slice(a, b);
}
const cable = {id:'p', sku:'WX', name:'网线', barcode:'6900100', unit:'米', price:6, cost:3, stock:50,
  units:[{name:'个', rate:5, barcode:'6900105'}, {name:'卷', rate:10, barcode:'6900110'}]};
const order = html.slice(html.indexOf('function orderModal('));
const stock = html.slice(html.indexOf('function docModal('));

// Execute the actual picker, seed, edit/redo and save paths. Stub unrelated fields and rendering only.
function page(p, kind, record = null, redo = false) {
  const doc = ['in','out'].includes(kind), src = doc ? stock : order;
  const fields = {'#oParty':'party','#oTaxMode':'legacy','#oDate':day(),'#dDate':day(),
    '#dType':kind === 'in' ? '采购入库' : '领料出库'};
  const messages = [], ctx = vm.createContext({
    db:{products:[p],settings:{defaultUnit:'个'},warehouses:[]}, kind,dir:kind, type0:fields['#dType'],
    byId:(xs,id)=>xs.find(x=>x.id===id), prodOf:id=>id===p.id?p:{unit:''}, esc:String, URL,
    ui:{},META:{defaultWh:'w'},co:true,sp:false,showAmt:true,productId:null,
    editDoc:redo?null:record,src:redo?record:null,o:record,C:{},srcId0:'',can:()=>true,
    ORD:{[kind]:{partyKey:'partyId'}},renderItems(){},agApplyPrice(){},priceOf:()=>6,outSalePrice:()=>6,
    toast:m=>{ messages.push(m); }, messages, whQty:()=>500,isQtyInvalid:()=>false,
    $:id=>id==='#poFlowMode'?null:{value:fields[id]??''},disc:()=>0,freight:()=>0,
    sub:i=>i.qty*i.price,sum:(xs,f)=>xs.reduce((s,i)=>s+f(i),0),structuredClone,
    document:{getElementById:()=>null},uxOrderExtra:()=>({})
  });
  const init = doc ? part('  const blank =','  const batchCol =',stock)
    : part('  const blank =','  const srcOf =',order);
  const submit = doc ? part('    const items = draft.items.filter(', "    $('#dSave').disabled",stock.slice(stock.indexOf('  const save = async andPrint')))
    : part("    const party = $('#oParty').value, date", '    if(shipping)',order);
  vm.runInContext([
    part('const defaultProdUnit =','const catMatch ='),part('const lineQty =','function parseQty('),
    part('const prodLabel =','function findProductByAgriQr'),part('const COMBO_LIMIT =','function comboMobile'),
    part('function addPicked(','function docModal('),part('function uxOrderPayload(','function uxDraftLocalKey('),
    part('function invalidOrderField(','function orderModal('),init,
    part('  const pick = (i,',"  tb.addEventListener('change'",src),
    'if (!draft.items.length) draft.items.push(blank());',
    'this.rows=draft.items; this.display=i=>unitSel(db.products[0],draft.items[i].unit,i);',
    'this.select=raw=>pick(0,resolveComboProduct(productIndex(db.products),raw,()=>true,{agri:true}));',
    'this.batch=()=>addPicked(draft,blank,pick,[db.products[0].id]);',
    'this.body=()=>{'+submit+';return body;}'
  ].join('\n'),ctx);
  return ctx;
}

for(const kind of ['sales','purchase','in','out']) {
  test('P1-01 '+kind+' 选择器、扫码和批量选品保留真实单位',()=>{
    const p={...cable,saleUnit:'卷',buyUnit:'已移除'};
    const a=page(p,kind);
    a.select('网线');
    assert.equal(a.body().items[0].unit,kind==='sales'?'卷':'米');
    a.select('6900100');
    assert.equal(a.body().items[0].unit,'米');
    a.select('6900105');
    assert.equal(a.body().items[0].unit,'个');
    const b=page(p,kind);
    b.batch();
    assert.equal(b.body().items[0].unit,kind==='sales'?'卷':'米');
  });
  test('P1-01 '+kind+' 回填缺单位按米，真实包装保留；保存时再兜底',()=>{
    const p={...cable,buyUnit:'卷',saleUnit:'卷'};
    const a=page(p,kind,{items:[{productId:p.id,qty:2,price:6},{productId:p.id,qty:10,unit:'个',rate:5,uqty:2,price:6}]});
    assert.equal(a.rows[0].unit,'米');
    assert.match(a.display(0),/value="米" selected/);
    assert.match(a.display(1),/value="个" selected/);
    a.rows[0].unit='  ';
    const [first,second]=a.body().items;
    assert.equal(first.unit,'米');
    assert.equal(first.qty,2);
    assert.equal(second.unit,'个');
    assert.equal(second.qty,2);
  });
  test('P1-01 '+kind+' 档案外单位不能伪装成基本单位提交',()=>{
    const p={...cable,units:[]};
    const a=page(p,kind,{items:[{productId:p.id,qty:2,price:6,unit:'旧包'}]});
    assert.match(a.display(0),/旧包.*重新选择/);
    assert.equal(a.body(),undefined);
    assert.match(a.messages[0],/第 1 行.*网线.*旧包.*米.*重新选择/);
    a.select('WX');
    assert.equal(a.body().items[0].unit,'米');
  });
}
for(const kind of ['sales','purchase']) {
  test('P1-01 '+kind+' 草稿恢复不把空单位替换成默认包装',()=>{
    const p={...cable,buyUnit:'卷',saleUnit:'卷'};
    const ctx=page(p,kind);
    const seed=ctx.uxSeed(kind,{items:[{productId:p.id,unit:'',qty:2,price:6},{productId:p.id,unit:'卷',qty:3,price:60}]});
    const [a,b]=page(p,kind,seed).body().items;
    assert.equal(a.unit,'米');assert.equal(a.qty,2);
    assert.equal(b.unit,'卷');assert.equal(b.qty,3);assert.equal(b.price,60);
  });
}


for(const kind of ['in','out']) {
  test('P1-01 '+kind+' 重开出入库单（redo）缺单位按基本单位，有效包装照常保留',()=>{
    const p={...cable,buyUnit:'卷',saleUnit:'卷'};
    const a=page(p,kind,{type:kind==='in'?'采购入库':'领料出库',wh:'w',items:[{productId:p.id,qty:3,price:3},{productId:p.id,qty:20,unit:'卷',rate:10,uqty:2,price:3}]},true);
    assert.equal(a.rows[0].unit,'米');
    assert.equal(a.rows[1].unit,'卷');
    const [first,second]=a.body().items;
    assert.equal(first.unit,'米');assert.equal(first.qty,3);
    assert.equal(second.unit,'卷');assert.equal(second.qty,2);
  });
}

test('P1-01 orderModal 弹窗标题：编辑带单号，复制/草稿恢复显示新建且不出现 undefined',()=>{
  const headExpr = part('  const isEdit =', '  <div class="m-body">', order);
  const renderTitle = (id, o) => {
    let title = '';
    const ctx = vm.createContext({
      id, o, C: { title: '采购订单' },
      modalHead: t => { title = t; return t; },
      openModal: () => {}
    });
    vm.runInContext(headExpr + '`);', ctx);
    return title;
  };
  assert.equal(renderTitle('po1', { id: 'po1', no: 'CG20261213001' }), '编辑采购订单 · CG20261213001');
  assert.equal(renderTitle(null, { partyId: 'sup1', items: [] }), '新建采购订单');
  assert.equal(renderTitle('', { partyId: 'sup1', items: [] }), '新建采购订单');
  assert.equal(renderTitle(null, null), '新建采购订单');
  assert.doesNotMatch(renderTitle(null, { partyId: 'sup1', items: [] }), /undefined/);
});

test('P1-01 后端端到端：PCS 商品与「个」作为包装单位的商品，编辑/复制/入出库均按真实单位核算', async t => {
  const h = await setup(t, false);
  const sup = await h.party(true), cust = await h.party(false);
  const pcs = await h.product({ sku:'TZ-PLP737', name:'TZ-PLP737', unit:'PCS', stock:20, cost:10, price:15 });
  const wire = await h.product({ sku:'WX-01', name:'网线', unit:'米', stock:50, cost:3, price:6, units:[{name:'个', rate:5}, {name:'卷', rate:10}] });

  // 1) 采购单（基本单位 PCS + 包装单位 卷）创建后编辑（模拟页面回填并保存）
  const po = await h.ok('POST', '/api/orders/purchase', {
    partyId: sup.id, date: day(), items: [
      { productId: pcs.id, qty: 4, price: 10 },
      { productId: wire.id, qty: 2, unit: '卷', price: 30 }
    ]
  });
  assert.equal(po.items[0].unit, undefined);
  assert.equal(po.items[1].unit, '卷');
  assert.equal(po.items[1].qty, 20);

  // 编辑保存：基本单位行回填 PCS、包装单位行保留 卷
  const poEdit = await h.ok('PUT', `/api/orders/purchase/${po.id}`, {
    version: po.version, partyId: sup.id, date: day(), items: [
      { productId: pcs.id, unit: 'PCS', qty: 6, price: 10 },
      { productId: wire.id, unit: '卷', qty: 2, price: 30 }
    ]
  });
  assert.equal(poEdit.items[0].qty, 6);
  assert.equal(poEdit.items[1].qty, 20);

  // 2) 复制订单接口 + uxSeed 还原后提交销售单，确保不把「个」当默认单位误按 rate=5 扣库存
  const so = await h.ok('POST', '/api/orders/sales', {
    partyId: cust.id, date: day(), items: [{ productId: wire.id, qty: 3, price: 6 }]
  });
  const copied = await h.ok('GET', `/api/orders/sales/${so.id}/copy`);
  const copyCtx = page({ ...wire, buyUnit: '卷', saleUnit: '卷' }, 'sales');
  const seeded = copyCtx.uxSeed('sales', copied);
  const copyBody = page({ ...wire, buyUnit: '卷', saleUnit: '卷' }, 'sales', seeded).body();
  assert.equal(copyBody.items[0].unit, '米');
  assert.equal(copyBody.items[0].qty, 3);

  // 3) 出库单：基本单位「米」出库 3，库存应从 50 变为 47（而非被默认「个」按 3×5=15 扣成 35）
  const outDoc = await h.write('/api/stockdocs', {
    dir: 'out', type: '领料出库', date: day(), party: '车间',
    items: [{ productId: wire.id, unit: '米', qty: 3 }]
  });
  assert.equal(outDoc.items[0].qty, 3);
  const afterWire = (await h.data()).products.find(x => x.id === wire.id);
  assert.equal(afterWire.stock, 47);
});

test('P1-01 后端端到端：待建档行匹配已有商品不把默认「个」当包装，失效单位给出行号与解决指引', async t => {
  const h = await setup(t, false);
  const sup = await h.party(true);
  const wire = await h.product({ sku:'WX-02', name:'超五类网线', unit:'米', stock:10, cost:3, price:6, units:[{name:'个', rate:5}] });
  const pcs = await h.product({ sku:'KUKE-BLP837', name:'KUKE-BLP837', unit:'PCS', stock:10, cost:8, price:12 });

  // 1) 采购单待建档行匹配已有唯一同名商品「超五类网线」，尽管携带默认建议 unit:'个'，仍按基本单位「米」(qty=2) 建单，而非 2×5=10
  const po = await h.ok('POST', '/api/orders/purchase', {
    partyId: sup.id, date: day(), items: [
      { autoCreateProduct: true, productName: '超五类网线', unit: '个', qty: 2, price: 3 }
    ]
  });
  assert.equal(po.items[0].productId, wire.id);
  assert.equal(po.items[0].qty, 2);
  assert.equal(po.items[0].rate, undefined);

  // 2) 入库单待建档行匹配已有唯一同名商品，同样按基本单位入库 +2（库存 10 → 12，不是 10+10=20）
  const inDoc = await h.write('/api/stockdocs', {
    dir: 'in', type: '采购入库', date: day(), party: sup.name,
    items: [{ autoCreateProduct: true, productName: '超五类网线', unit: '个', qty: 2, price: 3 }]
  });
  assert.equal(inDoc.items[0].qty, 2);
  const afterWire = (await h.data()).products.find(x => x.id === wire.id);
  assert.equal(afterWire.stock, 12);

  // 3) 失效单位报错带行号、商品名、基本单位及操作指引
  const bad = await h.admin('POST', '/api/orders/purchase', {
    partyId: sup.id, date: day(), items: [
      { productId: wire.id, unit: '米', qty: 1, price: 3 },
      { productId: pcs.id, unit: '个', qty: 1, price: 8 }
    ]
  });
  assert.equal(bad.status, 400);
  assert.match(bad.data.error, /第 2 行「KUKE-BLP837」没有单位「个」，基本单位为「PCS」/);
  assert.match(bad.data.error, /商品管理 → 编辑 → 包装规格与条码/);
});

// Exercise real server responses through the same edit, copy and draft hydration used in the page.
for (const kind of ['sales','purchase']) {
  test('P1-01 '+kind+' 真实基本单位单据编辑、复制、暂存、重提，包装行保留倍率', async t => {
    const h=await setup(t,false), party=await h.party(kind==='purchase');
    const p=await h.product({name:'网线',unit:'米',units:cable.units,buyUnit:'卷',saleUnit:'卷'});
    const path='/api/orders/'+kind;
    const original=await h.write(path,{date:day(),partyId:party.id,items:[
      {productId:p.id,qty:2,price:6},{productId:p.id,unit:'个',qty:2,price:30}
    ]});
    assert.equal(original.items[0].unit,undefined);
    const edit=page(p,kind,original);
    const update=await h.ok('PUT',path+'/'+original.id,{...edit.body(),partyId:party.id,remark:'仅改备注'});
    assert.equal(update.remark,'仅改备注');
    assert.deepEqual(update.items.map(i=>i.qty),[2,10]);
    const copy=await h.ok('GET',path+'/'+original.id+'/copy');
    const seed=edit.uxSeed(kind,copy);
    const cp=page(p,kind,seed);
    const draft=cp.uxOrderPayload(kind,{items:cp.rows});
    const saved=await h.ok('POST','/api/order-drafts',{kind,payload:draft});
    const remote=(await h.ok('GET','/api/order-drafts')).find(x=>x.id===saved.id);
    const again=page(p,kind,cp.uxSeed(kind,remote.payload)).body();
    assert.deepEqual(Array.from(again.items,i=>i.unit),['米','个']);
    const created=await h.write(path,{...again,partyId:party.id});
    assert.notEqual(created.id,original.id);
    assert.deepEqual(created.items.map(i=>i.qty),[2,10]);
    assert.equal(created.items[1].rate,5);
    assert.equal(created.items[1].uqty,2);
  });
}
for (const dir of ['in','out']) {
  test('P1-01 '+dir+' 真实待审库存单修改、过账、作废重开，仓存与包装换算一致', async t => {
    const h=await setup(t,false);
    await h.ok('PUT','/api/settings',{docApprove:{in:true,out:true}});
    const p=await h.product({name:'网线',unit:'米',stock:50,units:cable.units});
    const wh=(await h.data()).warehouses[0].id;
    const balance=async()=>(await h.data()).products.find(v=>v.id===p.id).stock;
    const path='/api/stockdocs';
    const doc=await h.write(path,{dir,wh,date:day(),type:dir==='in'?'采购入库':'领料出库',
      items:[{productId:p.id,qty:2,price:3},{productId:p.id,unit:'卷',qty:2,price:30}]});
    assert.equal(doc.status,'待审核');
    const body=page(p,dir,doc).body();
    const edited=await h.ok('PUT',path+'/'+doc.id,{...body,wh});
    assert.deepEqual(edited.items.map(i=>i.qty),[2,20]);
    assert.equal(await balance(),50);
    await h.write(path+'/'+doc.id+'/approve');
    const expected=dir==='in'?72:28;
    assert.equal(await balance(),expected);
    await h.write(path+'/'+doc.id+'/void',{reason:'核对重开'});
    assert.equal(await balance(),50);
    const old=(await h.data()).stockDocs.find(v=>v.id===doc.id);
    const redo=page(p,dir,old,true).body();
    assert.deepEqual(Array.from(redo.items,i=>i.unit),['米','卷']);
    const second=await h.write(path,{...redo,wh});
    await h.write(path+'/'+second.id+'/approve');
    assert.equal(await balance(),expected);
  });
}
test('P1-01 网线无“个”包装，待建档命中唯一商品与真正新商品分开处理',async t=>{
  const h=await setup(t,false), supplier=await h.party(true);
  const p=await h.product({name:'网线',unit:'米',stock:1});
  for (const kind of ['purchase','in']) {
    const ui=page(p,kind);
    ui.db.settings.defaultUnit='件';
    vm.runInContext("pick(0,{raw:'网线'});pick(1,{raw:'新商品'+kind});if(kind==='purchase')draft.items.forEach(i=>i.price=3);",ui);
    const b=ui.body();
    const saved=kind==='purchase'?await h.write('/api/orders/purchase',{...b,partyId:supplier.id})
      :await h.write('/api/stockdocs',{...b,wh:(await h.data()).warehouses[0].id});
    assert.equal(saved.items[0].productId,p.id);
    assert.equal(saved.items[0].qty,1);
    const data=await h.data();
    assert.equal(data.products.filter(x=>x.name==='网线').length,1);
    assert.equal(data.products.find(x=>x.id===saved.items[1].productId).unit,'件');
  }
  assert.equal((await h.data()).products.find(x=>x.id===p.id).stock,2);
});
test('P1-01 失效包装前有空行时提示实际行号，缺少基本单位时禁止提交',()=>{
  for(const kind of ['sales','purchase','in','out']){
    const ctx=page(cable,kind);
    ctx.rows.push({productId:cable.id,unit:'失效卷',qty:2,price:4});
    assert.equal(ctx.body(),undefined);
    assert.match(ctx.messages.at(-1),/第 2 行「网线」.*失效卷.*米.*数量和单价/);
    const invalid=page({...cable,unit:'',units:[]},kind);
    invalid.select('网线');
    assert.equal(invalid.body(),undefined);
    assert.match(invalid.messages.at(-1),/网线.*商品管理.*基本单位/);
  }
});
test('P1-01 出入库接口收到明确失效包装要阻止整单，不可悄悄按米换算',async t=>{
  const h=await setup(t,false), p=await h.product({name:'网线',unit:'米',stock:20});
  for(const dir of ['in','out']){
    const r=await h.admin('POST','/api/stockdocs',{dir,date:day(),type:dir==='in'?'采购入库':'领料出库',
      items:[{productId:p.id,qty:1},{productId:p.id,unit:'个',qty:2}],idempotencyKey:key()});
    assert.equal(r.status,400);
    assert.match(r.data.error,/第 2 行「网线」.*个.*米.*重新选择商品.*包装规格与条码/);
    const data=await h.data();
    assert.equal(data.products.find(x=>x.id===p.id).stock,20);
    assert.equal(data.stockDocs.length,0);
  }
});

test('P1-01 保存并发货的订单和出库请求单位一致，2 米扣 2 米，2 个扣 10 米',async t=>{
  const h=await setup(t,false), c=await h.party(), p=await h.product({name:'网线',unit:'米',stock:50,units:cable.units});
  const wh=(await h.data()).warehouses[0].id;
  let expected=50;
  for (const [unit,delta] of [['',2],['个',10]]) {
    const ui=page(p,'sales');
    Object.assign(ui.rows[0],{productId:p.id,qty:2,price:6,unit});
    const prev=ui.$;
    let sent;
    Object.assign(ui,{$:id=>id==='#oParty'?{value:c.id}:id==='#oShipWh'?{value:wh}:prev(id),
      $$:()=>[{dataset:{oshipQty:'0',oshipProduct:p.id},value:'2'}],snList:()=>[],shipping:true,
      safeUUID:key,shipRequest:null,options:{},uxOrderSaved(){},
      mutate(method,url,payload){sent={method,url,payload};return Promise.resolve({});}});
    vm.runInContext('(()=>{'+part("    const party = $('#oParty').value, date","    const b = $('#oSave');",order)+'})()',ui);
    const {method,url,payload}=sent;
    assert.equal(payload.items[0].unit,unit||'米');
    assert.equal(payload.fulfillment.items[0].unit,payload.items[0].unit);
    await h.ok(method,url,payload);
    expected-=delta;
    assert.equal((await h.data()).products.find(x=>x.id===p.id).stock,expected);
  }
});
test('P1-01 默认单位为件时，PCS 和米仍按各自档案保存，草稿失效包装需重选',()=>{
  for(const kind of ['sales','purchase','in','out']) {
    const p={...cable,unit:'PCS',units:[]};
    const ui=page(p,kind);
    ui.db.settings.defaultUnit='件';
    Object.assign(ui.rows[0],{productId:p.id,qty:1,price:6,unit:''});
    assert.equal(ui.body().items[0].unit,'PCS');
    if(kind==='sales'||kind==='purchase'){
      const seed=ui.uxSeed(kind,{items:[{productId:p.id,qty:2,price:3,unit:'旧包装'}]});
      const resume=page(p,kind,seed);
      assert.equal(resume.body(),undefined);
      assert.match(resume.messages[0],/第 1 行.*旧包装.*PCS/);
      resume.select('WX');
      assert.equal(resume.body().items[0].unit,'PCS');
    }
  }
});

test('P1-01 待建档命中没有基本单位的旧商品，提示补齐而不替用户选个',async t=>{
  const h=await setup(t,false);
  assert.equal((await h.admin('POST','/api/products',{name:'旧网线',unit:'',stock:0})).status,400);
  const broken=await h.product({name:'旧网线',unit:'米',stock:0});
  // Seed a legacy row directly in this test's isolated database.
  const {DatabaseSync}=await import('node:sqlite');
  const fixture=new DatabaseSync(h.dir+'/erp.db');
  fixture.prepare("UPDATE docs SET data=json_set(data,'$.unit','') WHERE col='products' AND id=?").run(broken.id);
  fixture.close();
  const r=await h.admin('POST','/api/stockdocs',{dir:'in',type:'采购入库',date:day(),idempotencyKey:key(),
    items:[{autoCreateProduct:true,productName:broken.name,unit:'个',qty:2,price:1}]});
  assert.equal(r.status,400);
  assert.match(r.data.error,/第 1 行「旧网线」缺少基本单位.*商品管理.*补齐后重新选择/);
  const data=await h.data();
  assert.equal(data.products.length,1);
  assert.equal(data.products[0].stock,0);
});

test('P1-01 改选已有商品清除待建档建议值，销售与采购退货共用原单基本单位',()=>{
  for(const kind of ['purchase','in']) {
    const ui=page(cable,kind);
    vm.runInContext("pick(0,{raw:'待建档'})",ui);
    assert.equal(ui.rows[0].autoCreateProduct,true);
    assert.equal(ui.rows[0].unit,'个');
    ui.select('6900100');
    const [row]=ui.body().items;
    assert.equal(row.unit,'米');
    assert.equal(row.productId,cable.id);
    assert.equal(row.autoCreateProduct,undefined);
  }
  for(const kind of ['salesReturn','purchaseReturn']){
    const ui=page(cable,kind,{items:[{productId:cable.id,qty:2,price:6}]});
    assert.equal(ui.body().items[0].unit,'米');
    ui.select('6900110');
    assert.equal(ui.body().items[0].unit,'卷');
  }
});
