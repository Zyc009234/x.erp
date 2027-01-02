import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {createRequire} from 'node:module';
import {installCurrencyUI} from './helpers/currency-ui.mjs';
import {start} from './helpers/open-api.mjs';
const require=createRequire(import.meta.url),createI18n=require('../src/vendor/i18n.js');
const html=fs.readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
const catalog=JSON.parse(fs.readFileSync(new URL('../src/vendor/i18n-en.json',import.meta.url),'utf8'));
const fx={purchase:'CNY',sales:'PHP',cnyToPhp:8},path='电子产品/手机/智能手机';
const esc=v=>String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function slice(a,b){const start=html.indexOf(a),end=html.indexOf(b,start);assert.ok(start>=0&&end>start,a);return html.slice(start,end);}
function context(extra={}){
 const nodes={},messages=[],storage=new Map();
 const node=()=>({value:'',innerHTML:'',dataset:{},style:{},querySelectorAll:()=>[],addEventListener(){},focus(){}});
 const c=vm.createContext({db:{settings:{currency:structuredClone(fx)},products:[],customers:[],suppliers:[]},CATS:[],prefs:{language:'zh-CN',side:'dark'},ME:{name:'业务用户',username:'tester'},PORTAL:null,PORTAL_ADMIN:false,CLIENT_MODE:false,SERVER_ADDR:'test',NATIVE:null,
  $:s=>nodes[s]??(nodes[s]=node()),esc,ic:()=>'',can:()=>true,isAdmin:()=>true,medOn:()=>false,shipOn:()=>false,notifyCard:()=>'',pageHead:()=>'',tabs:()=>'',META:{modules:{}},ui:{setTab:'general'},FEAT_NAMES:{},A:{},
  toast:(message,type)=>messages.push({message,type}),render(){},applyTheme(){},LS:{get:(k,d)=>storage.has(k)?structuredClone(storage.get(k)):d,set:(k,v)=>storage.set(k,structuredClone(v))},...extra});
 installCurrencyUI(c);vm.runInContext(slice('const catBase =','const units ='),c);
 return {c,nodes,messages,storage};
}
const run=(c,s)=>vm.runInContext(s,c);
async function language(c,value='en'){c.XerpI18n=createI18n({catalog});await c.XerpI18n.setLanguage(value);return c.XerpI18n;}
function action(c,name){const line=html.split('\n').find(s=>s.startsWith('  '+name+': '));assert.ok(line,name);return run(c,'('+line.trim().slice(name.length+2).replace(/,$/,'')+')');}

test('merged settings render both language and FX controls; saving language retains FX and saving FX sends only its explicit payload',async()=>{
 const {c,nodes,storage}=context({current:()=>'settings',ui:{setTab:'general'},captureDirtySettingsSnapshot:()=>null,loadNetworkIpv6Setting(){}});await language(c);
 run(c,slice('function supplyPipelineCfg()', 'function supplyTagBadge('));
 run(c,slice('function pageSettings()','/* ---------- 打印模板设置 ---------- */'));c.pageSettings();
 const markup=nodes['#setBody'].innerHTML;for(const id of ['sLanguage','fxPurchase','fxSales','fxRate','fxSave'])assert.ok(markup.includes('id="'+id+'"'),id);
 assert.equal((markup.match(/id="fxPurchase"[\s\S]*?<\/select>/)[0].match(/<option /g)||[]).length,10);
 assert.equal(c.XerpI18n.text('采购人民币 / 销售菲币'),'Purchases in CNY / Sales in PHP');
 run(c,slice('function refreshI18nBusiness(','async function initInterfaceLanguage('));run(c,slice('function savePrefs()','function busy('));
 Object.assign(nodes['#sLanguage']??(nodes['#sLanguage']={}),{value:'en'});nodes['#sTheme']={value:'dark'};nodes['#sSide']={value:'light'};nodes['#sPs']={value:'20'};
 const before=structuredClone(c.db.settings.currency);await action(c,'savePrefs')();assert.equal(storage.get('prefs').language,'en');assert.equal(storage.get('prefs').theme,'dark');assert.deepEqual(c.db.settings.currency,before);
 const sent=[];c.mutate=async(...args)=>sent.push(args);nodes['#fxRate']={value:'9.25'};await action(c,'saveCurrency')();assert.equal(sent[0][0],'PUT');assert.equal(sent[0][1],'/api/settings');assert.deepEqual(JSON.parse(JSON.stringify(sent[0][2])),{currency:{purchase:'CNY',sales:'PHP',cnyToPhp:'9.25'}});assert.equal(storage.get('prefs').language,'en');
 nodes['#sLanguage'].value='zh-CN';await action(c,'savePrefs')();assert.equal(c.XerpI18n.getLanguage(),'zh-CN');assert.deepEqual(c.db.settings.currency,before);
});

for(const lang of ['zh-CN','en'])test(`merged real product picker: ${lang}, parent filter reaches level three, PHP price and protected product name both survive`,async()=>{
 const events={},container={style:{},addEventListener:(k,f)=>events[k]=f};
 const {c,nodes}=context({document:{createElement:()=>container,body:{appendChild(){}}},closePicker(){},pimg:()=>'',multiWh:()=>false,whQty:p=>p.stock});await language(c,lang);
 c.db.products=[{id:'phone',name:'销售单',sku:'P1',category:path,stock:10,unit:'台',price:1234.56},{id:'case',name:'手机壳商品',sku:'P2',category:'电子产品/手机壳/配件',stock:20,unit:'个',price:20}];
 c.XerpI18n.setBusinessValues(c.db.products.map(p=>p.name));const before=structuredClone(c.db.products);
 run(c,slice('function productPicker(','// 新商品编码建议'));let picked;c.productPicker({onPick:ids=>picked=ids});
 assert.match(nodes['#pkRows'].innerHTML,/<b data-i18n-user>销售单<\/b>/);assert.match(nodes['#pkRows'].innerHTML,/₱1,234\.56/);
 assert.match(nodes['#pkCats'].innerHTML,/data-pk-toggle="电子产品"/);assert.doesNotMatch(nodes['#pkCats'].innerHTML,/data-cat="电子产品\/手机"/);
 events.click({target:{id:'',closest:s=>s==='[data-pk-toggle]'?{dataset:{pkToggle:'电子产品'}}:null}});
 assert.match(nodes['#pkCats'].innerHTML,/data-cat="电子产品\/手机"/);
 events.click({target:{id:'',closest:s=>s==='[data-cat]'?{dataset:{cat:'电子产品/手机'}}:null}});
 assert.match(nodes['#pkRows'].innerHTML,/data-pid="phone"/);assert.doesNotMatch(nodes['#pkRows'].innerHTML,/data-pid="case"/);
 events.click({target:{id:'',closest:s=>s==='[data-pid]'?{dataset:{pid:'phone'}}:null}});nodes['#pkOk'].onclick();assert.deepEqual(Array.from(picked),['phone']);assert.deepEqual(c.db.products,before);assert.equal(c.XerpI18n.text('销售单'),'销售单');
});

test('merged English category manager retains raw path values, excludes level-three parents and rejects unsafe moves with English feedback',async()=>{
 const {c,nodes,messages}=context();await language(c);c.db.settings.categories=['电子产品','电子产品/手机',path];c.db.products=[{category:path}];
 c.NL={cat:{title:'商品分类',what:'分类',perm:'prod.edit',parent:true,rows:()=>c.db.products,list:()=>run(c,'cats()'),field:'category',thing:'商品',none:'未分类',unit:'个商品',ph:'名称',cnt:'商品数'}};
 c.tbtn=()=>'';c.modalHead=x=>x;c.openModal=s=>c.markup=s;c.toast=(message,type)=>messages.push({message:c.XerpI18n.text(message),type});c.nlSave=()=>assert.fail('invalid category write');c.confirmBox=()=>assert.fail('parent deletion must be blocked');
 for(const name of ['nlManage','nlAdd','nlRename','nlDel']){const start=html.indexOf('function '+name+'('),end=html.slice(start+1).search(/\n(?:async )?function /);run(c,html.slice(start,start+end+1));}
 c.nlManage('cat');const select=/<select[^>]+id="nlParent"[\s\S]*?<\/select>/.exec(c.markup)[0];assert.match(select,/value="电子产品\/手机"/);assert.doesNotMatch(select,/value="电子产品\/手机\/智能手机"/);assert.equal(c.XerpI18n.text('第 3 级 · 数量含全部子分类'),'Level 3 · Counts include all subcategories');
 c.$('#nlParent').value=path;nodes['#nlNew'].value='四级';c.nlAdd('cat');assert.match(messages.at(-1).message,/three levels/i);assert.doesNotMatch(messages.at(-1).message,/[\u4e00-\u9fff]/);
 nodes['#nlN0']={dataset:{old:'电子产品'},value:'设备/电子产品',focus(){}};c.nlRename('cat',0);assert.doesNotMatch(messages.at(-1).message,/[\u4e00-\u9fff]/);c.nlDel('cat',0);assert.match(messages.at(-1).message,/subcategories/i);
});

for(const lang of ['zh-CN','en'])test(`merged print and 20mm labels: ${lang} keeps CNY/PHP distinct, English amount words apply only to CNY`,async()=>{
 const printed=[],translated=[];const {c}=context({barcodeSvg:()=>'<svg></svg>',NATIVE:{print:(title,body)=>printed.push({title,body})}});const i18n=await language(c,lang);
 run(c,slice('function currencyUpper(','const PAPERS ='));run(c,slice('const LABELS =','function labelOpen()'));
 c.p={name:'用户自己的商品',sku:'A1',price:1234.56,unit:'个'};c.f={price:true};const original=structuredClone(c.p);
 const body=run(c,'labelHtml(p,f)');assert.match(body,/₱1,234\.56/);assert.match(body,/用户自己的商品/);assert.match(run(c,"labelStyle('l2020')"),/width:20mm;height:20mm/);
 assert.equal(run(c,"currencyUpper(1234.56,'PHP')"),'PHP ₱1,234.56');assert.match(run(c,"currencyUpper(1234.56,'CNY')"),lang==='en'?/one thousand two hundred thirty-four yuan/:/壹仟/);
 // The HTML translation layer is already DOM-tested by i18n-en.test.mjs. Here the real print dispatcher must invoke it before calling the native bridge.
 c.XerpI18n={...i18n,translateHTML:s=>{translated.push(s);return s;}};c.refreshI18nBusiness=()=>{};run(c,slice('function printHtml(','// 保存文件：'));
 c.printHtml('销售单',body);assert.equal(translated[0],body);assert.equal(printed[0].body,body);assert.equal(printed[0].title,lang==='en'?'Sales invoice':'销售单');assert.deepEqual(c.p,original);
 c.db.settings.currency=undefined;assert.match(run(c,'labelHtml(p,f)'),/¥1,234\.56/);
});

for(const platform of ['shopee','lazada','tiktok'])test(`merged real ${platform} import modal uses sales currency and retains raw platform/rows across English preview and commit`,async()=>{
 const nodes={},sent=[],batch={id:'batch',canCommit:true,counts:{ready:1,existing:0,unmatched:0,conflict:0},orders:[{orderId:'ORDER-1',status:'ready',totalCents:12300,lines:[],errors:[],warnings:[]}]};
 const {c}=context({document:{querySelectorAll:()=>[]},whs:()=>[],byId:(xs,id)=>xs.find(x=>x.id===id),modalHead:x=>x,
  api:async(method,url,body)=>{sent.push({method,url,body});if(url==='/api/ecommerce/shops')return[{id:'shop',platform,name:'业务店铺',enabled:1}];if(url.includes('/sku-mappings'))return[];if(url.includes('/orders?'))return{orders:[],total:0};if(url.endsWith('/preview'))return batch;if(url.endsWith('/commit'))return{created:1,skipped:0};throw Error(url);},
  $:s=>nodes[s.slice(1)],openModal:markup=>{for(const k of Object.keys(nodes))delete nodes[k];for(const [,id]of markup.matchAll(/\bid="([^"]+)"/g))nodes[id]={value:'',innerHTML:'',style:{},querySelectorAll:()=>[]};for(const id of ['ecPlatform','ecShop']){const select=markup.match(new RegExp('<select id="'+id+'">([\\s\\S]+?)</select>'))[1];nodes[id].value=select.match(/<option value="([^"]*)" selected>/)?.[1]||'';}c.markup=markup;}});await language(c);
 run(c,slice('function ecommerceSheetToRows(','function pageOrders('));const rows=[{orderId:'ORDER-1',lineId:'L1',price:123,qty:1}],before=structuredClone(rows);
 await c.ecommerceImportOpen({platform,rows,fileName:'用户文件.csv'});assert.equal(nodes.ecPlatform.value,platform);assert.match(c.markup,/抖音小店（抖店）/);assert.match(c.markup,platform==='shopee'?/Shopee 原生英文多币种明细/:/原始导出尚无经过真实样表验证的默认映射/);
 await nodes.ecPreview.onclick();assert.match(nodes.ecPreviewResult.innerHTML,/₱123\.00/);assert.doesNotMatch(nodes.ecPreviewResult.innerHTML,/¥123\.00/);assert.deepEqual(sent.find(x=>x.url.endsWith('/preview')).body.rows,before);assert.equal(sent.find(x=>x.url.endsWith('/preview')).body.platform,platform);
 await nodes.ecCommit.onclick();assert.ok(sent.some(x=>x.url==='/api/ecommerce/imports/batch/commit'));assert.deepEqual(rows,before);
 c.db.settings.currency=undefined;await c.ecommerceImportOpen({platform,rows});await nodes.ecPreview.onclick();assert.match(nodes.ecPreviewResult.innerHTML,/¥123\.00/);
});

test('merged real HTTP flow: new platforms import PHP sales for level-three products; rename and shipment keep money, currency and inventory consistent',async t=>{
 const h=await start();t.after(()=>h.close());await h.ok('PUT','/api/settings',{modules:['inventory','products','sales','parties','finance'],currency:fx,docApprove:{in:false,out:false}});
 await h.ok('PUT','/api/categories',{list:[path]});const p=await h.ok('POST','/api/products',{sku:'COMBO',name:'组合测试商品',category:path,stock:30,cost:40,price:500,unit:'个'}),customer=await h.ok('POST','/api/customers',{name:'组合测试客户'});
 for(const platform of ['shopee','lazada','tiktok']){
  const shop=await h.ok('POST','/api/ecommerce/shops',{platform,externalShopId:'SAME',name:platform,customerId:customer.id,warehouseId:'w1'});
  const rows=[{orderId:'SAME',lineId:'L1',merchantSku:'COMBO',qty:2,price:500,paidAmount:1000,status:'待发货',afterSale:'无售后',paidAt:'2026-01-02',receiverName:'业务买家',receiverPhone:'13800000000',address:'业务收货地址'}];
  const batch=await h.ok('POST','/api/ecommerce/imports/preview',{platform,shopId:shop.id,rows});assert.equal(batch.orders[0].totalCents,100000);assert.equal(batch.canCommit,true);
  await h.ok('POST',`/api/ecommerce/imports/${batch.id}/commit`,{confirmedCurrency:batch.currency});const sale=(await h.ok('GET','/api/data')).data.sales.find(o=>o.ecommerceSource.platform===platform);assert.equal(sale.currency,'PHP');assert.equal(sale.items[0].price,500);assert.equal(sale.received,0);
  await h.ok('POST',`/api/orders/sales/${sale.id}/ship`,{wh:'w1'});
 }
 await h.ok('PUT','/api/categories',{rename:{from:'电子产品/手机',to:'电子产品/移动设备'}});const d=await h.ok('GET','/api/data');assert.equal(d.data.products[0].category,'电子产品/移动设备/智能手机');assert.equal(d.data.products[0].stock,24);assert.equal(d.data.products[0].cost,40);assert.equal(d.data.sales.length,3);assert.equal(d.data.finance.length,0);assert.equal((await h.admin('PUT',`/api/products/${p.id}`,{category:'a/b/c/d'})).status,400);
});

test('Order picker keeps quantities through category changes, deselection and clear',()=>{
 const events={},mask={style:{},addEventListener:(key,fn)=>events[key]=fn};
 const {c,nodes}=context({document:{createElement:()=>mask,body:{appendChild(){}}},closePicker(){},pimg:()=>'',multiWh:()=>false,
   rateOf:()=>1,defaultUnitFor:p=>p.unit,byId:(rows,id)=>rows.find(r=>r.id===id)});
 c.db.products=['AA','BB'].map(id=>({id,name:id,category:id,unit:'kg',dec:true,stock:1}));
 run(c,slice('function validPickerQty(','// 新商品编码建议'));
 let picked;
 c.productPicker({orderKind:'purchase',onPick:(ids,map)=>picked=ids.map(id=>[id,map.get(id)])});
 const input=(pid,value)=>events.input({target:{value,matches:()=>true,closest:()=>({dataset:{pid},classList:{add(){}},querySelector:()=>({})})}});
 const click=(key,data)=>events.click({target:{dataset:{},closest:s=>s===key?{dataset:data}:null}});
 input('AA','1.25');click('[data-cat]',{cat:'BB'});input('BB','3');click('[data-cat]',{cat:'AA'});
 assert.match(nodes['#pkRows'].innerHTML,/value="1.25"/);
 click('[data-pid]',{pid:'AA'});click('[data-pid]',{pid:'AA'});
 assert.match(nodes['#pkRows'].innerHTML,/value="1"/);
 events.click({target:{id:'pkClear',closest:()=>null}});
 assert.equal(nodes['#pkOk'].disabled,true);
 input('AA','7');click('[data-pid]',{pid:'AA'});click('[data-pid]',{pid:'AA'});
 events.dblclick({target:{closest:s=>s==='[data-pid]'?{dataset:{pid:'AA'}}:null}});
 assert.equal(JSON.stringify(picked),'[["AA","7"]]');
 c.productPicker({orderKind:'purchase',onPick:(ids,map)=>picked=ids.map(id=>[id,map.get(id)])});
 input('AA','2.5');nodes['#pkOk'].onclick();assert.equal(JSON.stringify(picked),'[["AA","2.5"]]');
});

test('Tracking settings switch panels without clearing provider fields',()=>{
 const {c,nodes}=context();
 c.$('#kd100Customer').value='synthetic';
 run(c,slice("    if($('#ipTqProvider')){","    if ($('#kd100SaveBtn'))"));
 for(const value of ['manual','kuaidi100','kdn','manual']){
   nodes['#ipTqProvider'].value=value;nodes['#ipTqProvider'].onchange();
   assert.equal(nodes['#ipManualInfo'].hidden,value!=='manual');
   assert.equal(nodes['#ipKd100Panel'].hidden,value!=='kuaidi100');
   assert.equal(nodes['#ipKdnInfo'].hidden,value!=='kdn');
   assert.equal(nodes['#ipQueryPolicy'].hidden,value==='manual');
   assert.equal(nodes['#kd100Customer'].value,'synthetic');
 }
});
