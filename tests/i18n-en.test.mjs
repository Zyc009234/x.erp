import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {createRequire} from 'node:module';
import {start} from './helpers/open-api.mjs';
const require=createRequire(import.meta.url),create=require('../src/vendor/i18n.js');
const catalog=JSON.parse(fs.readFileSync(new URL('../src/vendor/i18n-en.json',import.meta.url),'utf8'));
const html=fs.readFileSync(new URL('../src/index.html',import.meta.url),'utf8');
const storage=initial=>{const data=new Map(initial?Object.entries(initial):[]);return {getItem:k=>data.get(k)??null,setItem:(k,v)=>data.set(k,v),data};};
for(const [cn,en]of [['库存管理','Inventory'],['商品管理','Products'],['销售管理','Sales'],['采购管理','Purchasing'],['客户管理','Customers'],['供应商管理','Suppliers'],['统计报表','Reports'],['系统设置','Settings'],['保存偏好','Save preferences'],['新建销售订单','New sales order'],['新建采购订单','New purchase order'],['销售单','Sales invoice'],['采购单','Purchase order'],['合计','Total'],['毛利','Gross profit'],['打印','Print'],['打印模板','Print templates'],['日期','Date'],['金额','Amount'],['入库单','Stock receipt'],['出库单','Stock issue'],['工程结算单','Engineering settlement']])test('reviewed English UI vocabulary: '+cn,async()=>{
 const api=create({catalog});assert.equal(api.text(cn),cn);await api.setLanguage('en');assert.equal(api.text(cn),en);await api.setLanguage('zh-CN');assert.equal(api.text(cn),cn);
});
test('default Chinese makes no fetch; switching persists only the local language preference and reload restores English',async()=>{
 const st=storage({erp_prefs:JSON.stringify({theme:'dark',pageSize:20})});let loads=0;const api=create({storage:st,loadCatalog:async()=>{loads++;return catalog;}});await api.init();assert.equal(loads,0);assert.equal(api.getLanguage(),'zh-CN');await api.setLanguage('en');assert.equal(loads,1);assert.deepEqual(JSON.parse(st.getItem('erp_prefs')),{theme:'dark',pageSize:20,language:'en'});await api.setLanguage('en');assert.equal(loads,1);
 const reloaded=create({storage:st,catalog});await reloaded.init();assert.equal(reloaded.getLanguage(),'en');await reloaded.setLanguage('zh-CN');assert.equal(JSON.parse(st.getItem('erp_prefs')).language,'zh-CN');
});
test('a missing catalog does not overwrite a working language preference; no business text is sent to the loader',async()=>{
 const st=storage();let args;const api=create({storage:st,loadCatalog:async(...a)=>{args=a;throw Error('offline');}});api.setBusinessValues(['客户张三','私有备注']);await assert.rejects(()=>api.setLanguage('en'),/offline/);assert.equal(api.getLanguage(),'zh-CN');assert.equal(st.getItem('erp_prefs'),null);assert.deepEqual(args,[]);await assert.rejects(()=>api.setLanguage('fr'),/Unsupported/);
});
test('names, company, remarks and mixed messages are preserved while labels and errors translate safely',async()=>{
 const api=create({catalog});api.setBusinessValues(['张三','客户自定义备注','销售单']);await api.setLanguage('en');assert.equal(api.text('客户自定义备注'),'客户自定义备注');assert.equal(api.text('销售单'),'销售单');assert.match(api.text('客户：张三'),/Customer.*张三/);assert.equal(api.text('销售单',{protect:false}),'Sales invoice');assert.equal(api.text('<img src=x onerror=alert(1)>'),'<img src=x onerror=alert(1)>');
});
function fakeDOM(){
 class Element{
  constructor(tag,attrs={}){this.nodeType=1;this.tagName=tag.toUpperCase();this.attrs={...attrs};this.children=[];this.parentElement=null;this.isConnected=true;}
  append(node){node.parentElement=this;this.children.push(node);return node;}
  hasAttribute(k){return Object.hasOwn(this.attrs,k);}getAttribute(k){return this.attrs[k]??null;}setAttribute(k,v){this.attrs[k]=String(v);}
  get value(){return this.attrs.value??this.children.map(n=>n.nodeValue||'').join('');}
  closest(selector){let n=this;while(n){const tags=selector.split(',').map(s=>s.trim().toUpperCase());if(tags.includes(n.tagName)||selector.includes('[data-i18n-user]')&&n.hasAttribute('data-i18n-user')||selector.includes('[translate="no"]')&&n.attrs.translate==='no'||selector.includes('[contenteditable="true"]')&&n.attrs.contenteditable==='true')return n;n=n.parentElement;}return null;}
  querySelectorAll(){return this.children.flatMap(n=>n.nodeType===1?[n,...n.querySelectorAll('*')]:[]);}
 }
 const Text=value=>({nodeType:3,nodeValue:value,parentElement:null,isConnected:true});
 const body=new Element('body'),documentElement={lang:'zh-CN'};
 const document={body,documentElement,createTreeWalker(root){const list=[];const visit=n=>{for(const c of n.children||[]){if(c.nodeType===3)list.push(c);else visit(c);}};visit(root);let i=0;return{nextNode:()=>list[i++]};}};
 return {Element,Text,body,document};
}
test('DOM translation covers dynamic controls and placeholders, preserves implicit select values, restores Chinese without touching input values',async()=>{
 const d=fakeDOM(),button=d.body.append(new d.Element('button')),text=button.append(d.Text('保存'));
 const input=d.body.append(new d.Element('input',{value:'客户张三',placeholder:'商品名称',title:'搜索'}));
 const option=d.body.append(new d.Element('option')),optionText=option.append(d.Text('待发货'));
 const protectedElement=d.body.append(new d.Element('b',{'data-i18n-user':''})),protectedText=protectedElement.append(d.Text('销售单'));
 const code=d.body.append(new d.Element('code')),codeText=code.append(d.Text('保存'));
 const api=create({catalog,document:d.document});await api.setLanguage('en');assert.equal(text.nodeValue,'Save');assert.equal(input.attrs.placeholder,'Product name');assert.equal(input.attrs.title,'Search');assert.equal(input.attrs.value,'客户张三');assert.equal(option.value,'待发货');assert.equal(optionText.nodeValue,'Awaiting shipment');assert.equal(protectedText.nodeValue,'销售单');assert.equal(codeText.nodeValue,'保存');assert.equal(d.document.documentElement.lang,'en');
 text.nodeValue='取消';api.translateRoot(button);assert.equal(text.nodeValue,'Cancel');await api.setLanguage('zh-CN');assert.equal(text.nodeValue,'取消');assert.equal(optionText.nodeValue,'待发货');assert.equal(input.attrs.placeholder,'商品名称');assert.equal(input.attrs.value,'客户张三');
});
test('English chart legends and amount-in-words are local and do not change monetary input',async()=>{
 const api=create({catalog});await api.setLanguage('en');const cfg={data:{labels:['本月'],datasets:[{label:'销售额',data:[4218.6]}]}};api.translateChart(cfg);assert.equal(cfg.data.labels[0],'This month');assert.equal(cfg.data.datasets[0].label,'Sales revenue');assert.equal(cfg.data.datasets[0].data[0],4218.6);assert.equal(api.amountWords(3600),'three thousand six hundred yuan only');assert.equal(api.amountWords(-12.34),'minus twelve yuan and thirty-four cent(s)');
});
test('catalog is local, complete for original application terms, nonempty English and script-free',()=>{
 assert.ok(Object.keys(catalog).length>8000);for(const [k,v]of Object.entries(catalog)){assert.equal(typeof v,'string',k);assert.ok(v.trim(),k);assert.doesNotMatch(v,/[\u4e00-\u9fff]/,k);assert.doesNotMatch(v,/<script/i,k);}
 assert.match(html,/id="sLanguage"/);assert.match(html,/language:'zh-CN'/);assert.match(html,/await setInterfaceLanguage\(\$\('#sLanguage'\)\.value\)/);assert.match(html,/html=globalThis.XerpI18n.translateHTML\(html\)/);assert.ok(html.indexOf('translateHTML(html)')<html.indexOf('return NATIVE.print(title, html)'));
 const script=html.match(/<script>([\s\S]*?)<\/script>/)[1];new vm.Script(script);
});
test('bundled server serves English resources with correct MIME, no-cache, and no arbitrary file exposure',async t=>{
 const h=await start();t.after(()=>h.close());for(const [name,mime]of [['i18n.js','javascript'],['i18n-en.json','application/json']]){const r=await fetch(h.base+'/vendor/'+name);assert.equal(r.status,200);assert.match(r.headers.get('content-type'),new RegExp(mime));assert.equal(r.headers.get('cache-control'),'no-cache');const text=await r.text();assert.ok(text.length>1000);}
 assert.equal((await fetch(h.base+'/vendor/does-not-exist.json')).status,404);assert.equal((await fetch(h.base+'/vendor/../server.js')).status,404);
});
test('assembled labels translate from catalog pieces; business-name substrings do not break system role labels',async()=>{
 const api=create({catalog});api.setBusinessValues(['管理员','张三(客户)']);await api.setLanguage('en');assert.equal(api.text('保存订单'),'Save order');assert.match(api.text('账号：admin · 系统管理员'),/System administrator/i);assert.doesNotMatch(api.text('账号：admin · 系统管理员'),/管理员/);assert.match(api.text('客户：张三(客户)'),/张三\(客户\)/);assert.equal(api.text('价格阶梯'),'Price tiers');assert.equal(api.text('多单生成合同'),'Create contract from orders');assert.equal(api.text('收款进度'),'Payment progress');
});
test('every Chinese source fragment has a bundled English catalog entry, including strings near image MIME wildcards',()=>{
 const src=new URL('../src/',import.meta.url);for(const file of ['index.html',...fs.readdirSync(src).filter(f=>f.endsWith('.js'))])for(const match of fs.readFileSync(new URL(file,src),'utf8').matchAll(/[\u4e00-\u9fff]+/g))assert.ok(Object.hasOwn(catalog,match[0]),file+': '+match[0]);
});
