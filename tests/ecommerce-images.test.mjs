import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { start } from './helpers/open-api.mjs';

let h, shop, product;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xerp-ec-images-'));
const log = path.join(dir, 'requests');
const requests = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean);
const cdn = 'https://cdn.test/';
const data = async () => (await h.ok('GET','/api/data')).data;
const getProduct = async () => (await data()).products.find(p=>p.id===product.id);
const line = (url, extra={}) => ({orderId:'order',lineId:'line',merchantSku:'TEST',status:'待发货',paidAt:'2026-01-01',
  afterSale:'无售后',receiverName:'测试',receiverPhone:'0000',address:'测试地址',currency:'CNY',qty:1,price:10,paidAmount:10,图片链接:url,...extra});
const preview = (rows, token) => h.ok('POST','/api/ecommerce/imports/preview',{shopId:shop.id,rows},token);
const commit = (batch, updateImages=false, token) => h.ok('POST','/api/ecommerce/imports/'+batch.id+'/commit',{updateImages},token);
const imagePath = () => '/api/products/'+product.id+'/image';
const manual = () => h.ok('PUT',imagePath(),{data:'data:image/jpeg;base64,/9j/AA=='});
before(async()=>{
  h=await start('server',{env:{NODE_OPTIONS:'--require "'+path.join(import.meta.dirname,'helpers/ecommerce-image-transport.cjs')+'"',TEST_IMAGE_LOG:log}});
});
after(async()=>{await h?.close();fs.rmSync(dir,{recursive:true,force:true});});
beforeEach(async()=>{
  fs.writeFileSync(log,'');
  await h.ok('POST','/api/clear',{password:'open-test-123'});
  await h.ok('PUT','/api/settings',{modules:['products','sales','inventory','parties']});
  product=await h.ok('POST','/api/products',{name:'Test',sku:'TEST',unit:'件',price:10});
  const c=await h.ok('POST','/api/customers',{name:'Test'});
  shop=await h.ok('POST','/api/ecommerce/shops',{name:'Test',platform:'shopee',externalShopId:'shop',customerId:c.id,warehouseId:(await data()).warehouses[0].id});
});
test('按已确认的 SKU 映射在提交后保存本地图，空行跳过，跨订单、行和重复提交仅下载一次',async()=>{
  await h.ok('PUT','/api/ecommerce/sku-mappings',{shopId:shop.id,productId:product.id,merchantSku:'STORE'});
  const batch=await preview([line('',{lineId:'zz',paidAmount:30}),line(cdn+'ok',{lineId:'z',merchantSku:'STORE',paidAmount:30}),
    line(cdn+'other',{lineId:'a',paidAmount:30}),line(cdn+'other',{orderId:'other'})]);
  assert.equal(batch.canCommit,true);assert.deepEqual(requests(),[]);
  const result=await commit(batch);
  assert.equal(result.created,2);assert.equal(result.images.length,1);
  assert.equal(result.images[0].status,'saved');assert.equal(result.images[0].row,3);
  assert.deepEqual(await commit(batch,true),result);assert.deepEqual(requests(),['ok']);
  const p=await getProduct();assert.ok(p.img);assert.equal(p.imgSourceBatch,undefined);
  const response=await fetch(h.base+imagePath(),{headers:{Authorization:'Bearer '+h.token}});
  assert.equal(response.headers.get('content-type'),'image/png');assert.equal(Buffer.from(await response.arrayBuffer()).readUInt32BE(),0x89504e47);
});
test('已有图默认跳过，重新预览勾选更新可换图，链接变化不影响订单去重',async()=>{
  const {img}=await manual();
  const skipped=await commit(await preview([line(cdn+'skip')]));
  assert.equal(skipped.images[0].status,'skipped');assert.equal((await getProduct()).img,img);assert.deepEqual(requests(),[]);
  const result=await commit(await preview([line(cdn+'next')]),true);
  assert.equal(result.skipped,1);assert.equal(result.images[0].status,'saved');assert.notEqual((await getProduct()).img,img);
  assert.deepEqual(requests(),['next','ok']);assert.equal((await data()).sales.length,1);
});
test('下载失败、格式错误、声明或实际超限均保留原图、批次链接和商品查询入口',async()=>{
  const {img}=await manual();
  for(const [file,re] of [['denied',/403/],['oversize',/800 KB/],['stream',/800 KB/],['html',/WebP/]]){
    const url=cdn+file,batch=await preview([line(url,{orderId:file})]),result=await commit(batch,true);
    assert.equal(result.created,1);assert.equal(result.images[0].status,'failed');assert.match(result.images[0].reason,re);
    assert.equal(result.images[0].url,url);assert.equal((await getProduct()).img,img);
    assert.equal((await h.ok('GET',imagePath()+'-source')).url,url);
    assert.deepEqual((await h.ok('GET','/api/ecommerce/imports/'+batch.id+'?resultOnly=1')).result,result);
  }
  await manual();assert.equal((await h.ok('GET',imagePath()+'-source')).url,'');
});
test('空白链接无操作，无效地址、私网解析及跳转均不发内网请求，不影响订单',async()=>{
  assert.equal((await commit(await preview([line('   ') ]))).images,undefined);
  for(const url of ['invalid','file:///bad','https://127.0.0.1/x','https://user:pass@cdn.test/secret','https://private.test/direct',cdn+'redirect']){
    const result=await commit(await preview([line(url)]));
    assert.equal(result.skipped,1);assert.equal(result.images[0].status,'failed');assert.equal(result.images[0].url,url);
  }
  assert.deepEqual(requests(),['redirect']);assert.ok(!(await getProduct()).img);
});
test('仅销售权限不能写入图片或读取商品失败链接，未匹配订单不能触发下载',async()=>{
  const role=await h.ok('POST','/api/roles',{name:'导入',perms:['sales','parties.all']});
  await h.ok('POST','/api/users',{name:'测试',username:'sales',roleId:role.id,password:'test-pass-123'});
  const {token}=await h.ok('POST','/api/login',{username:'sales',password:'test-pass-123'},null);
  const result=await commit(await preview([line(cdn+'ok')],token),true,token);
  assert.equal(result.created,1);assert.equal(result.images[0].status,'skipped');
  assert.equal((await h.admin('GET',imagePath()+'-source',undefined,token)).status,403);
  const bad=await preview([line(cdn+'bad',{orderId:'missing',merchantSku:'UNKNOWN'})]);
  assert.equal((await h.admin('POST','/api/ecommerce/imports/'+bad.id+'/commit',{})).status,400);
  assert.deepEqual(requests(),[]);
});
test('下载期间手动换图，提交结果不能覆盖新图',async()=>{
  const pending=commit(await preview([line(cdn+'slow')]),true);
  for(let i=0;i<100&&!requests().length;i++)await new Promise(r=>setTimeout(r,10));
  const {img}=await manual();
  assert.equal((await pending).images[0].status,'skipped');assert.equal((await getProduct()).img,img);
});

test('慢图片不阻塞开单，查询批次获得最终结果，处理中重复确认不会重复下载',async()=>{
  const batch=await preview([line(cdn+'poll')]);
  const started=await commit(batch);
  assert.equal(started.created,1);
  assert.equal(started.images[0].status,'pending');
  assert.equal((await data()).sales.length,1);
  await commit(batch);
  let result=started;
  for(let i=0;i<50&&result.images[0].status==='pending';i++){
    await new Promise(resolve=>setTimeout(resolve,50));
    result=(await h.ok('GET','/api/ecommerce/imports/'+batch.id+'?resultOnly=1')).result;
  }
  assert.equal(result.images[0].status,'saved');
  assert.deepEqual(requests(),['poll']);
  assert.deepEqual(await commit(batch),result);
});
