import test from 'node:test';
import assert from 'node:assert/strict';
import {setup,day,key} from './helpers/audit-v2182.mjs';

function pending(name,extra={}) {
  return {autoCreateProduct:true,productName:name,unit:'个',price:5,qty:2,...extra};
}
const stock=(wh,items)=>({dir:'in',type:'采购入库',date:day(),wh,items,idempotencyKey:key()});
for (const purchase of [false,true]) {
  const path=purchase?'/api/orders/purchase':'/api/stockdocs';
  async function body(h,items) {
    return purchase?{partyId:(await h.party(true)).id,date:day(),items,idempotencyKey:key()}:stock((await h.data()).warehouses[0].id,items);
  }
  test('combo '+path+' 两个同名规格冲突返回 409，前一行自动建档及库存完全回滚',async t=>{
    const h=await setup(t,false);
    for (const spec of ['红','蓝']) await h.product({name:'同名',spec});
    const data=await h.data();
    const r=await h.admin('POST',path,await body(h,[pending('不能残留'),pending('同名')]));
    assert.equal(r.status,409,JSON.stringify(r.data));
    assert.match(r.data.error,/同名/);
    const after=await h.data();
    assert.deepEqual(after.products,data.products);
    for(const col of ['purchases','stockDocs','stockLogs']) assert.equal(after[col].length,data[col].length);
  });
  test('combo '+path+' 指定规格仅复用匹配的商品',async t=>{
    const h=await setup(t,false);
    const red=await h.product({name:'同名',spec:'红'}), blue=await h.product({name:'同名',spec:'蓝'});
    const doc=await h.ok('POST',path,await body(h,[pending('同名',{spec:'蓝'})]));
    assert.equal(doc.items[0].productId,blue.id);
    const state=await h.data();
    assert.equal(state.products.length,2);
    assert.equal(state.products.find(p=>p.id===red.id).stock,30);
    assert.equal(state.products.find(p=>p.id===blue.id).stock,purchase?30:32);
  });
  test('combo '+path+' 正式保存才建档，同名单据两行共享新档案',async t=>{
    const h=await setup(t,false),payload=await body(h,[pending('新商品'),pending('新商品')]);
    const doc=await h.ok('POST',path,payload);
    const {products}=await h.data();
    assert.equal(products.length,1);
    assert.equal(doc.items[0].productId,products[0].id);
    assert.equal(doc.items[1].productId,products[0].id);
    assert.equal(products[0].stock,purchase?0:4);
  });
  test('combo '+path+' 无编辑权限不能伪造自动建档请求',async t=>{
    const h=await setup(t,false);
    const actor=await h.user(['inv.view','inv.in','purchase','parties']);
    const r=await h.admin('POST',path,await body(h,[pending('禁止建档')]),actor.token);
    assert.equal(r.status,403);
    assert.match(r.data.error,/编辑商品/);
    assert.equal((await h.data()).products.length,0);
  });
}
test('combo 暂存和删除采购草稿不建档，取回名称、数量和单价',async t=>{
  const h=await setup(t,false);
  const payload={items:[pending('草稿商品')]};
  const d=await h.ok('POST','/api/order-drafts',{kind:'purchase',payload});
  const rows=await h.ok('GET','/api/order-drafts');
  assert.deepEqual(rows.find(x=>x.id===d.id).payload,payload);
  await h.ok('DELETE','/api/order-drafts/'+d.id,{version:d.version});
  assert.equal((await h.data()).products.length,0);
});
test('combo 出库、销售都不能用待建档字段增加商品',async t=>{
  const h=await setup(t,false),items=[pending('禁止建档')];
  for(const [path,b] of [['/api/orders/sales',{partyId:(await h.party()).id,date:day(),items}],
    ['/api/stockdocs',{...stock((await h.data()).warehouses[0].id,items),dir:'out',type:'销售出库'}]]){
    const r=await h.admin('POST',path,b);
    assert.equal(r.status,400,JSON.stringify(r));
  }
  assert.equal((await h.data()).products.length,0);
});
